package cli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"tools-programmer/internal/core"
	"tools-programmer/internal/reviewonboarding"
)

type reviewFleetEntry struct {
	Binding   reviewonboarding.Binding `json:"binding"`
	State     string                   `json:"state_directory"`
	ClientUID int                      `json:"client_uid"`
}

type reviewFleetRegistry struct {
	Socket   string             `json:"helper_socket"`
	Projects []reviewFleetEntry `json:"projects"`
}

// Linux pathname sockets reserve the last byte of sun_path for the terminator.
const fleetSocketPathMaxBytes = 107

var errFleetSocketPathTooLong = errors.New("review fleet socket path exceeds 107 bytes")

func fleetPathWithin(path, root string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func readReviewFleet(path string) (reviewFleetRegistry, error) {
	var registry reviewFleetRegistry
	invalid := errors.New("invalid review helper registry")
	raw, err := helperRead(path, 256<<10)
	if err != nil || !trustedHelperDirectory(filepath.Dir(path)) {
		return registry, invalid
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&registry) != nil || decoder.Decode(new(any)) != io.EOF ||
		!helperAbsolute(registry.Socket) || !trustedHelperDirectory(filepath.Dir(registry.Socket)) ||
		len(registry.Projects) == 0 || len(registry.Projects) > 128 || path == registry.Socket {
		return registry, invalid
	}
	if len(registry.Socket) > fleetSocketPathMaxBytes {
		return registry, errFleetSocketPathTooLong
	}
	if path == fleetSocketLock(registry.Socket) {
		return registry, invalid
	}
	files := map[string]bool{path: true, registry.Socket: true, fleetSocketLock(registry.Socket): true}
	projects, repos := map[string]bool{}, map[string]bool{}
	for i, entry := range registry.Projects {
		b := entry.Binding
		if len(b.Socket) > fleetSocketPathMaxBytes {
			return registry, errFleetSocketPathTooLong
		}
		project, repo := strings.ToLower(b.Project), strings.ToLower(b.Repository)
		if _, err := reviewonboarding.FleetConfiguredPlan(b, entry.ClientUID); err != nil || projects[project] || repos[repo] {
			return registry, invalid
		}
		projects[project], repos[repo] = true, true
		digest, err := hex.DecodeString(b.ConfigSHA)
		actual, pathErr := filepath.EvalSymlinks(b.Checkout)
		info, statErr := os.Stat(b.Checkout)
		if err != nil || len(digest) != sha256.Size || b.GitName == "" || b.GitEmail == "" ||
			entry.ClientUID <= 0 || entry.ClientUID == os.Geteuid() || pathErr != nil || actual != b.Checkout ||
			statErr != nil || !info.IsDir() || !privateDirectory(entry.State) || !trustedHelperDirectory(entry.State) ||
			filepath.Dir(b.Database) != entry.State || !trustedHelperDirectory(filepath.Dir(b.Socket)) ||
			!trustedHelperDirectory(filepath.Dir(b.Config)) || !helperAbsolute(b.Plugin) ||
			filepath.Base(b.Plugin) != "review-opencode-owned-plugin" ||
			!helperAbsolute(b.Client) || !helperAbsolute(b.GitHubCLI) ||
			(b.Profile != "" && !helperAbsolute(b.Profile)) {
			return registry, invalid
		}
		if _, err := helperReadMode(b.Config, 1<<20, 0037); err != nil {
			return registry, invalid
		}
		for _, other := range registry.Projects[:i] {
			if fleetPathWithin(b.Checkout, other.Binding.Checkout) || fleetPathWithin(other.Binding.Checkout, b.Checkout) ||
				fleetPathWithin(entry.State, other.State) || fleetPathWithin(other.State, entry.State) {
				return registry, invalid
			}
		}
		ledger, backup := filepath.Join(entry.State, "onboarding.db"), filepath.Join(entry.State, "opencode.before.json")
		for _, file := range []string{b.Config, b.Config + ".review-onboarding.lock", b.Socket, fleetSocketLock(b.Socket), b.Database, ledger, backup,
			b.Database + "-wal", b.Database + "-shm", b.Database + "-journal", ledger + "-wal", ledger + "-shm", ledger + "-journal"} {
			if files[file] {
				return registry, invalid
			}
			files[file] = true
		}
	}
	// Public socket/config paths and checkouts cannot cross a private state
	// directory or place a mutable helper artifact inside a checkout.
	for _, entry := range registry.Projects {
		if fleetPathWithin(registry.Socket, entry.State) {
			return registry, invalid
		}
		for _, other := range registry.Projects {
			if fleetPathWithin(other.Binding.Socket, entry.State) || fleetPathWithin(other.Binding.Config, entry.State) ||
				fleetPathWithin(other.Binding.Checkout, entry.State) || fleetPathWithin(entry.State, other.Binding.Checkout) {
				return registry, invalid
			}
		}
		for file := range files {
			if fleetPathWithin(file, entry.Binding.Checkout) {
				return registry, invalid
			}
		}
	}
	return registry, nil
}

type reviewFleetProject struct {
	entry       reviewFleetEntry
	plan        reviewonboarding.Plan
	coordinator *reviewonboarding.Coordinator
	steps       *localReviewSteps
	db          *sql.DB
}

func openFleetProject(entry reviewFleetEntry) (*reviewFleetProject, error) {
	ledger := filepath.Join(entry.State, "onboarding.db")
	if _, err := os.Lstat(ledger); errors.Is(err, os.ErrNotExist) {
		if err := helperCreate(ledger, nil); err != nil && !errors.Is(err, os.ErrExist) {
			return nil, errors.New("could not initialize private onboarding ledger")
		}
	}
	info, err := os.Lstat(ledger)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || !helperOwned(info) {
		return nil, errors.New("unsafe onboarding ledger")
	}
	db, err := sql.Open("sqlite", (&url.URL{Scheme: "file", Path: ledger}).String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	steps := &localReviewSteps{state: entry.State, clientUID: entry.ClientUID}
	plan, err := reviewonboarding.FleetConfiguredPlan(entry.Binding, entry.ClientUID)
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	coordinator, err := reviewonboarding.NewFleetCoordinator(db, entry.Binding, entry.ClientUID, steps)
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	return &reviewFleetProject{entry: entry, plan: plan, coordinator: coordinator, steps: steps, db: db}, nil
}

func (p *reviewFleetProject) close() {
	if p.steps.storage != nil {
		_ = p.steps.storage.Close()
	}
	if p.steps.storageUnlock != nil {
		p.steps.storageUnlock()
	}
	_ = p.db.Close()
}

type reviewFleetSnapshot struct {
	byProject map[string]*reviewFleetProject
	byPlan    map[string]*reviewFleetProject
}

type reviewFleet struct {
	socket  string
	current atomic.Pointer[reviewFleetSnapshot]
}

// replace is serialized by the daemon signal loop. The catalog is published
// only after full validation and preparation; existing projects are immutable.
func (f *reviewFleet) replace(ctx context.Context, registry reviewFleetRegistry) (err error) {
	if registry.Socket != f.socket {
		return errors.New("reload cannot change the control socket")
	}
	old := f.current.Load()
	if old != nil {
		wanted := make(map[string]reviewFleetEntry, len(registry.Projects))
		for _, entry := range registry.Projects {
			wanted[entry.Binding.Project] = entry
		}
		for name, project := range old.byProject {
			if wanted[name] != project.entry {
				return errors.New("reload cannot remove or change an existing project")
			}
		}
	}
	next := &reviewFleetSnapshot{byProject: map[string]*reviewFleetProject{}, byPlan: map[string]*reviewFleetProject{}}
	var added []*reviewFleetProject
	defer func() {
		if err != nil {
			for _, project := range added {
				project.close()
			}
		}
	}()
	for _, entry := range registry.Projects {
		var project *reviewFleetProject
		if old != nil {
			project = old.byProject[entry.Binding.Project]
		}
		if project == nil {
			var openErr error
			project, openErr = openFleetProject(entry)
			if openErr != nil {
				return openErr
			}
			added = append(added, project)
			if err := project.coordinator.RestoreCompleted(ctx, project.plan); err != nil {
				return err
			}
			status, statusErr := project.coordinator.Status(ctx, project.plan.ID)
			if statusErr != nil {
				return statusErr
			}
			if status.State == "complete" && !status.Verified {
				return errors.New("could not verify restored project")
			}
		}
		next.byProject[entry.Binding.Project] = project
		next.byPlan[project.plan.ID] = project
	}
	f.current.Store(next)
	return nil
}

func fleetAuthorized(ctx context.Context, p *reviewFleetProject) bool {
	uid, _ := ctx.Value(onboardingPeerKey{}).(int)
	return p != nil && uid > 0 && uid != os.Geteuid() && uid == p.entry.ClientUID
}

var errFleetDenied = errors.New("review project or plan unavailable to this client")

func (f *reviewFleet) Plan(ctx context.Context, name string) (reviewonboarding.Plan, error) {
	p := f.current.Load().byProject[name]
	if !fleetAuthorized(ctx, p) {
		return reviewonboarding.Plan{}, errFleetDenied
	}
	return p.coordinator.Plan(ctx, name)
}

func (f *reviewFleet) Apply(ctx context.Context, id string) (reviewonboarding.Status, error) {
	p := f.current.Load().byPlan[id]
	if !fleetAuthorized(ctx, p) {
		return reviewonboarding.Status{}, errFleetDenied
	}
	return p.coordinator.Apply(ctx, id)
}

func (f *reviewFleet) Status(ctx context.Context, id string) (reviewonboarding.Status, error) {
	p := f.current.Load().byPlan[id]
	if !fleetAuthorized(ctx, p) {
		return reviewonboarding.Status{}, errFleetDenied
	}
	return p.coordinator.Status(ctx, id)
}

func runReviewFleet(ctx context.Context, action, path, planID string) (any, error) {
	registry, err := readReviewFleet(path)
	if err != nil {
		if errors.Is(err, errFleetSocketPathTooLong) {
			return nil, core.Fail("review_onboarding", errFleetSocketPathTooLong.Error())
		}
		return nil, core.Fail("review_onboarding", "invalid review helper registry")
	}
	if action == "approve" {
		for _, entry := range registry.Projects {
			plan, err := reviewonboarding.FleetConfiguredPlan(entry.Binding, entry.ClientUID)
			if err != nil || plan.ID != planID {
				continue
			}
			project, err := openFleetProject(entry)
			if err != nil {
				return nil, core.Fail("review_onboarding", "onboarding ledger unavailable")
			}
			defer project.close()
			if err := project.coordinator.Approve(ctx, planID); err != nil {
				break
			}
			return project.coordinator.Status(ctx, planID)
		}
		return nil, core.Fail("review_onboarding", "exact plan approval refused")
	}

	reload := make(chan os.Signal, 1)
	signal.Notify(reload, syscall.SIGHUP)
	defer signal.Stop(reload)
	listener, unlock, err := fleetListen(registry.Socket)
	if err != nil {
		return nil, core.Fail("review_onboarding", "could not start review registry control socket")
	}
	defer unlock()
	defer listener.Close()
	fleet := &reviewFleet{socket: registry.Socket}
	if err := fleet.replace(ctx, registry); err != nil {
		return nil, core.Fail("review_onboarding", "could not restore review registry")
	}
	server := &http.Server{ConnContext: helperPeerContext, Handler: reviewonboarding.Handler(fleet),
		ReadTimeout: 10 * time.Second, WriteTimeout: 50 * time.Second}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	for {
		select {
		case <-ctx.Done():
			deadline, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			err := server.Shutdown(deadline)
			cancel()
			if err != nil {
				_ = server.Close()
				return nil, core.Fail("review_onboarding", "registry shutdown incomplete; reconcile any pending operations")
			}
			for _, project := range fleet.current.Load().byProject {
				project.close()
			}
			return map[string]string{"state": "stopped"}, nil
		case <-reload:
			next, err := readReviewFleet(path)
			if err == nil {
				err = fleet.replace(ctx, next)
			}
			if err != nil {
				_, _ = io.WriteString(os.Stderr, "review registry reload refused; keeping the previous catalog\n")
			} else {
				_, _ = io.WriteString(os.Stderr, "review registry reloaded\n")
			}
		case <-done:
			// Unexpected control listener failure stops the process. Do not
			// release a reservation for an apply whose outcome is unknown.
			_ = server.Close()
			return nil, core.Fail("review_onboarding", "review registry control listener stopped")
		}
	}
}
