// Package reviewonboarding coordinates an explicitly configured local helper.
// It does not install systemd units or provide an administrative command runner.
package reviewonboarding

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"tools-programmer/internal/core"
)

type Binding struct {
	Project    string `json:"project"`
	Repository string `json:"repository"`
	Login      string `json:"login"`
	Checkout   string `json:"checkout"`
	Socket     string `json:"storage_socket"`
	Database   string `json:"database"`
	Config     string `json:"opencode_config"`
	ConfigSHA  string `json:"config_sha256,omitempty"`
	Plugin     string `json:"plugin,omitempty"`
	Client     string `json:"client,omitempty"`
	GitHubCLI  string `json:"github_cli,omitempty"`
	Profile    string `json:"github_profile,omitempty"`
	GitName    string `json:"git_name,omitempty"`
	GitEmail   string `json:"git_email,omitempty"`
}

type Plan struct {
	ID      string  `json:"plan_id"`
	Binding Binding `json:"binding"`
}

type Status struct {
	ID        string `json:"plan_id"`
	State     string `json:"state"`
	Step      string `json:"step,omitempty"`
	Completed string `json:"completed,omitempty"`
	Verified  bool   `json:"verified"`
}

// Steps is supplied only by the helper, never by the MCP caller. Probe and
// Verify are read-only. The caller-visible tool does not grant approval.
type Steps interface {
	Register(context.Context, Binding) error
	Provision(context.Context, Binding) error
	Probe(context.Context, Binding) error
	Configure(context.Context, Binding) error
	Verify(context.Context, Binding) error
}

type preflightSteps interface {
	Preflight(context.Context, Binding) error
}

type scopeReservation interface {
	Reserve(Binding, string) (release func() error, err error)
}

type Coordinator struct {
	db       *sql.DB
	projects map[string]Plan
	plans    map[string]Plan
	steps    Steps
}

var repositoryName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.-]+$`)
var loginName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,38}$`)
var planID = regexp.MustCompile(`^[a-f0-9]{64}$`)

func validBinding(b Binding) bool {
	if !core.ValidName(b.Project) || !repositoryName.MatchString(b.Repository) ||
		strings.HasSuffix(b.Repository, "/.") || strings.HasSuffix(b.Repository, "/..") ||
		!loginName.MatchString(b.Login) {
		return false
	}
	for _, path := range []string{b.Checkout, b.Socket, b.Database, b.Config} {
		if !filepath.IsAbs(path) || filepath.Clean(path) != path || strings.ContainsRune(path, 0) {
			return false
		}
	}
	return b.Database != b.Config && b.Socket != b.Database && b.Socket != b.Config
}

// ConfiguredPlan binds an operator-supplied configuration to its exact approval ID.
func ConfiguredPlan(b Binding) (Plan, error) {
	return configuredPlan(b, "review-onboarding/v1\x00")
}

// FleetConfiguredPlan binds operator approval to the authorized client UID.
func FleetConfiguredPlan(b Binding, clientUID int) (Plan, error) {
	if clientUID <= 0 {
		return Plan{}, errors.New("invalid review client UID")
	}
	return configuredPlan(b, fmt.Sprintf("review-onboarding/fleet/v1\x00%d\x00", clientUID))
}

func configuredPlan(b Binding, domain string) (Plan, error) {
	if !validBinding(b) {
		return Plan{}, errors.New("invalid configured onboarding binding")
	}
	encoded, err := json.Marshal(b)
	if err != nil {
		return Plan{}, err
	}
	id := fmt.Sprintf("%x", sha256.Sum256(append([]byte(domain), encoded...)))
	return Plan{ID: id, Binding: b}, nil
}

// NewCoordinator uses a separate helper-owned ledger, not the review database.
func NewCoordinator(db *sql.DB, bindings []Binding, steps Steps) (*Coordinator, error) {
	return newCoordinator(db, bindings, steps, ConfiguredPlan)
}

// NewFleetCoordinator serves one project and uses UID-bound plan identities.
func NewFleetCoordinator(db *sql.DB, b Binding, clientUID int, steps Steps) (*Coordinator, error) {
	return newCoordinator(db, []Binding{b}, steps, func(binding Binding) (Plan, error) {
		return FleetConfiguredPlan(binding, clientUID)
	})
}

func newCoordinator(db *sql.DB, bindings []Binding, steps Steps, plan func(Binding) (Plan, error)) (*Coordinator, error) {
	if db == nil || steps == nil {
		return nil, errors.New("onboarding requires a private helper ledger and steps")
	}
	c := &Coordinator{db, map[string]Plan{}, map[string]Plan{}, steps}
	seen := map[string]bool{}
	for _, b := range bindings {
		p, err := plan(b)
		if err != nil {
			return nil, err
		}
		for _, key := range []string{"project:" + strings.ToLower(b.Project), "checkout:" + b.Checkout,
			"repo:" + strings.ToLower(b.Repository), "socket:" + b.Socket, "db:" + b.Database} {
			if seen[key] {
				return nil, errors.New("duplicate configured onboarding scope")
			}
			seen[key] = true
		}
		c.projects[b.Project], c.plans[p.ID] = p, p
	}
	_, err := db.Exec(`CREATE TABLE IF NOT EXISTS review_onboarding (
		id TEXT PRIMARY KEY, project TEXT NOT NULL UNIQUE, config_path TEXT NOT NULL,
		state TEXT NOT NULL, step TEXT NOT NULL DEFAULT '', completed TEXT NOT NULL DEFAULT ''
	)`)
	return c, err
}

func checkCheckout(path string) error {
	actual, err := filepath.EvalSymlinks(path)
	if err != nil || actual != path {
		return errors.New("onboarding checkout must exist at its configured canonical path")
	}
	info, err := os.Stat(actual)
	if err != nil || !info.IsDir() {
		return errors.New("onboarding checkout must be a directory")
	}
	return nil
}

func checkScope(b Binding) error {
	if err := checkCheckout(b.Checkout); err != nil {
		return err
	}
	if actual, err := filepath.EvalSymlinks(b.Config); err != nil || actual != b.Config {
		return errors.New("onboarding requires an existing canonical configuration")
	}
	if info, err := os.Stat(b.Config); err != nil || !info.Mode().IsRegular() {
		return errors.New("onboarding configuration must be a regular file")
	}
	for _, target := range []string{b.Database, b.Socket} {
		if err := checkCheckout(filepath.Dir(target)); err != nil {
			return errors.New("onboarding storage needs an existing canonical parent")
		}
		if info, err := os.Lstat(target); err == nil && info.Mode()&os.ModeSymlink != 0 {
			return errors.New("onboarding storage must not be a symbolic link")
		} else if err != nil && !errors.Is(err, os.ErrNotExist) {
			return errors.New("onboarding storage scope could not be verified")
		}
	}
	return nil
}

func (c *Coordinator) Plan(ctx context.Context, project string) (Plan, error) {
	p, ok := c.projects[project]
	if !ok {
		return Plan{}, errors.New("onboarding project is not configured")
	}
	if err := checkScope(p.Binding); err != nil {
		return Plan{}, err
	}
	s, err := c.load(ctx, p.ID)
	if err != nil {
		return Plan{}, err
	}
	if checker, ok := c.steps.(preflightSteps); ok && (s.State == "approval_required" || s.State == "approved") {
		if err := checker.Preflight(ctx, p.Binding); err != nil {
			return Plan{}, err
		}
	}
	return p, nil
}

// Approve is an administrator-side operation. The transport never exposes it.
func (c *Coordinator) Approve(ctx context.Context, id string) error {
	p, ok := c.plans[id]
	if !ok {
		return errors.New("onboarding plan does not match the current binding")
	}
	if _, err := c.Plan(ctx, p.Binding.Project); err != nil {
		return err
	}
	_, err := c.db.ExecContext(ctx, `INSERT INTO review_onboarding(id,project,config_path,state)
		VALUES(?,?,?,'approved') ON CONFLICT(id) DO NOTHING`, id, p.Binding.Project, p.Binding.Config)
	return err
}

func (c *Coordinator) load(ctx context.Context, id string) (Status, error) {
	if !planID.MatchString(id) {
		return Status{}, errors.New("invalid onboarding plan ID")
	}
	s := Status{ID: id}
	err := c.db.QueryRowContext(ctx, `SELECT state,step,completed FROM review_onboarding WHERE id=?`, id).
		Scan(&s.State, &s.Step, &s.Completed)
	if errors.Is(err, sql.ErrNoRows) {
		if _, ok := c.plans[id]; !ok {
			return Status{}, errors.New("onboarding plan not found")
		}
		s.State = "approval_required"
		err = nil
	}
	return s, err
}

func (c *Coordinator) Status(ctx context.Context, id string) (Status, error) {
	s, err := c.load(ctx, id)
	if p, ok := c.plans[id]; err == nil && ok && s.State == "complete" {
		s.Verified = checkScope(p.Binding) == nil && c.steps.Verify(ctx, p.Binding) == nil
	}
	return s, err
}

func (c *Coordinator) Apply(ctx context.Context, id string) (Status, error) {
	p, ok := c.plans[id]
	if !ok {
		return Status{}, errors.New("onboarding plan does not match the current binding")
	}
	if err := checkScope(p.Binding); err != nil {
		return Status{}, err
	}
	current, err := c.load(ctx, id)
	if err != nil {
		return Status{}, err
	}
	if current.State == "approval_required" {
		return Status{}, errors.New("onboarding plan requires separate administrator approval")
	}
	if current.State != "approved" {
		return c.Status(ctx, id)
	}
	release := func() error { return nil }
	if reserver, ok := c.steps.(scopeReservation); ok {
		release, err = reserver.Reserve(p.Binding, id)
		if err != nil {
			return Status{}, err
		}
	}
	if checker, ok := c.steps.(preflightSteps); ok {
		if err := checker.Preflight(ctx, p.Binding); err != nil {
			return Status{}, errors.Join(err, release())
		}
	}
	claim, err := c.db.ExecContext(ctx, `UPDATE review_onboarding SET state='applying'
		WHERE id=? AND state='approved' AND NOT EXISTS (
		  SELECT 1 FROM review_onboarding WHERE config_path=? AND state IN ('applying','uncertain')
		)`, id, p.Binding.Config)
	if err != nil {
		return Status{}, err
	}
	n, err := claim.RowsAffected()
	if err != nil {
		return Status{}, err
	}
	if n != 1 {
		if err := release(); err != nil {
			return Status{}, err
		}
		status, err := c.Status(ctx, id)
		if err == nil && status.State == "approved" {
			return Status{}, errors.New("another onboarding operation for this configuration needs reconciliation")
		}
		return status, err
	}
	for _, phase := range []struct {
		name string
		run  func(context.Context, Binding) error
	}{
		{"register", c.steps.Register}, {"provision", c.steps.Provision},
		{"probe", c.steps.Probe}, {"configure", c.steps.Configure}, {"verify", c.steps.Verify},
	} {
		if _, err := c.db.ExecContext(ctx, `UPDATE review_onboarding SET step=? WHERE id=?`, phase.name, id); err != nil {
			return Status{}, err
		}
		if err := phase.run(ctx, p.Binding); err != nil {
			// Cancellation or lost acknowledgement must never unlock another attempt.
			if ctx.Err() != nil {
				return Status{}, ctx.Err()
			}
			if _, err := c.db.ExecContext(ctx, `UPDATE review_onboarding SET state='uncertain' WHERE id=?`, id); err != nil {
				return Status{}, err
			}
			return c.load(ctx, id)
		}
		if _, err := c.db.ExecContext(ctx, `UPDATE review_onboarding SET completed=? WHERE id=?`, phase.name, id); err != nil {
			return Status{}, err
		}
	}
	_, err = c.db.ExecContext(ctx, `UPDATE review_onboarding SET state='complete',step='' WHERE id=?`, id)
	if err != nil {
		return Status{}, err
	}
	return Status{ID: id, State: "complete", Completed: "verify", Verified: true}, release()
}

// RestoreCompleted restores only the disposable process resource (a listener),
// never the database registration or the OpenCode edit.
func (c *Coordinator) RestoreCompleted(ctx context.Context, p Plan) error {
	if current, ok := c.plans[p.ID]; !ok || current != p {
		return errors.New("onboarding plan does not match the current binding")
	}
	state, err := c.load(ctx, p.ID)
	if err != nil || state.State != "complete" {
		return err
	}
	if err := checkScope(p.Binding); err != nil {
		return err
	}
	return c.steps.Provision(ctx, p.Binding)
}
