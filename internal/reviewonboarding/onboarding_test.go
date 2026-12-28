package reviewonboarding

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"

	_ "modernc.org/sqlite"
)

type fakeSteps struct {
	calls []string
	fail  string
}

func (f *fakeSteps) step(name string) error {
	f.calls = append(f.calls, name)
	if name == f.fail {
		return errors.New("private fixture detail")
	}
	return nil
}
func (f *fakeSteps) Register(context.Context, Binding) error  { return f.step("register") }
func (f *fakeSteps) Provision(context.Context, Binding) error { return f.step("provision") }
func (f *fakeSteps) Probe(context.Context, Binding) error     { return f.step("probe") }
func (f *fakeSteps) Configure(context.Context, Binding) error { return f.step("configure") }
func (f *fakeSteps) Verify(context.Context, Binding) error    { return f.step("verify") }

func fixture(t *testing.T) (*Coordinator, *sql.DB, Binding, *fakeSteps) {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(root, "authority.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	b := Binding{
		Project: "fixture", Repository: "lab/fixture", Login: "fixture-user",
		Checkout: filepath.Join(root, "checkout"), Socket: filepath.Join(root, "service.sock"),
		Database: filepath.Join(root, "history.db"), Config: filepath.Join(root, "opencode.json"),
	}
	if err := os.Mkdir(b.Checkout, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(b.Config, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	steps := &fakeSteps{}
	c, err := NewCoordinator(db, []Binding{b}, steps)
	if err != nil {
		t.Fatal(err)
	}
	return c, db, b, steps
}

func TestExactApprovalRequiredAndUncertainApplyCannotReplay(t *testing.T) {
	ctx := context.Background()
	c, db, b, steps := fixture(t)
	plan, err := c.Plan(ctx, b.Project)
	if err != nil || plan.Binding != b {
		t.Fatalf("plan: %+v %v", plan, err)
	}
	if _, err := c.Apply(ctx, plan.ID); err == nil || len(steps.calls) != 0 {
		t.Fatalf("unapproved plan acted: %v %v", err, steps.calls)
	}
	if err := c.Approve(ctx, plan.ID); err != nil {
		t.Fatal(err)
	}
	steps.fail = "provision"
	status, err := c.Apply(ctx, plan.ID)
	if err != nil || status.State != "uncertain" || status.Step != "provision" || status.Completed != "register" {
		t.Fatalf("uncertain result: %+v %v", status, err)
	}
	reopened, err := NewCoordinator(db, []Binding{b}, steps)
	if err != nil {
		t.Fatal(err)
	}
	again, err := reopened.Apply(ctx, plan.ID)
	if err != nil || again != status || !reflect.DeepEqual(steps.calls, []string{"register", "provision"}) {
		t.Fatalf("replay: %+v %v %v", again, err, steps.calls)
	}
}

func TestApplyVerifiesServiceBeforeConfigAndStatusOnlyReads(t *testing.T) {
	ctx := context.Background()
	c, _, b, steps := fixture(t)
	p, err := c.Plan(ctx, b.Project)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Approve(ctx, p.ID); err != nil {
		t.Fatal(err)
	}
	got, err := c.Apply(ctx, p.ID)
	if err != nil || got.State != "complete" || !got.Verified {
		t.Fatalf("apply: %+v %v", got, err)
	}
	steps.fail = "verify"
	got, err = c.Status(ctx, p.ID)
	if err != nil || got.State != "complete" || got.Verified {
		t.Fatalf("status: %+v %v", got, err)
	}
	want := []string{"register", "provision", "probe", "configure", "verify", "verify"}
	if !reflect.DeepEqual(steps.calls, want) {
		t.Fatalf("calls: %v; want %v", steps.calls, want)
	}
}

type pausedSteps struct {
	*fakeSteps
	begun  chan struct{}
	resume chan struct{}
}

func (s *pausedSteps) Register(ctx context.Context, b Binding) error {
	close(s.begun)
	<-s.resume
	return s.fakeSteps.Register(ctx, b)
}

func TestOneApplyClaimAndOldApprovalCannotAuthorizeAChangedBinding(t *testing.T) {
	ctx := context.Background()
	_, db, b, f := fixture(t)
	wait := &pausedSteps{f, make(chan struct{}), make(chan struct{})}
	c, err := NewCoordinator(db, []Binding{b}, wait)
	if err != nil {
		t.Fatal(err)
	}
	p, err := c.Plan(ctx, b.Project)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Approve(ctx, p.ID); err != nil {
		t.Fatal(err)
	}
	changed := b
	changed.Login = "different-user"
	newCatalog, err := NewCoordinator(db, []Binding{changed}, f)
	if err != nil {
		t.Fatal(err)
	}
	newPlan, err := newCatalog.Plan(ctx, b.Project)
	if err != nil || newPlan.ID == p.ID {
		t.Fatalf("changed binding: %+v %v", newPlan, err)
	}
	if _, err := newCatalog.Apply(ctx, p.ID); err == nil {
		t.Fatal("changed catalog reused old approval")
	}
	if _, err := newCatalog.Apply(ctx, newPlan.ID); err == nil {
		t.Fatal("new plan applied without approval")
	}

	done := make(chan error, 1)
	go func() {
		s, err := c.Apply(ctx, p.ID)
		if err == nil && s.State != "complete" {
			err = errors.New("first apply did not complete")
		}
		done <- err
	}()
	select {
	case <-wait.begun:
	case err := <-done:
		t.Fatalf("first apply never claimed: %v", err)
	}
	duplicate, err := c.Apply(ctx, p.ID)
	close(wait.resume)
	if err != nil || duplicate.State != "applying" || duplicate.Step != "register" {
		t.Fatalf("duplicate apply: %+v %v", duplicate, err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(f.calls, []string{"register", "provision", "probe", "configure", "verify"}) {
		t.Fatalf("steps executed more than once: %v", f.calls)
	}
}

func TestConfigurationAliasCannotReuseAnApprovedScope(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symbolic links may require Windows developer mode")
	}
	ctx := context.Background()
	c, _, b, f := fixture(t)
	plan, err := c.Plan(ctx, b.Project)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Approve(ctx, plan.ID); err != nil {
		t.Fatal(err)
	}
	target := b.Config + ".elsewhere"
	if err := os.Rename(b.Config, target); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, b.Config); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Apply(ctx, plan.ID); err == nil || len(f.calls) != 0 {
		t.Fatalf("aliased configuration was applied: %v %v", err, f.calls)
	}
}
