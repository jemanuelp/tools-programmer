package cli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"tools-programmer/internal/mcpinstall"
	"tools-programmer/internal/reviewonboarding"
	"tools-programmer/internal/store"
)

func TestReviewHelperDoesNotReplaceConfigurationDuringAnotherUpdate(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(root, "opencode.json")
	pkg := filepath.Join(root, "review-opencode-owned-plugin")
	source := []byte(fmt.Sprintf(`{"plugins":[{"package":%q,"options":{"installedEntry":true,"projects":[]}}]}`, pkg))
	if err := os.WriteFile(config, source, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(config+".review-onboarding.lock", []byte("another update"), 0600); err != nil {
		t.Fatal(err)
	}
	b := reviewonboarding.Binding{Config: config, ConfigSHA: fmt.Sprintf("%x", sha256.Sum256(source)),
		Project: "fixture", Plugin: pkg, Repository: "lab/fixture"}
	if _, err := (&localReviewSteps{state: root}).Reserve(b, "competing-plan"); err == nil {
		t.Fatal("configuration changed despite a competing update")
	}
	actual, err := os.ReadFile(config)
	if err != nil || !bytes.Equal(actual, source) {
		t.Fatalf("configuration changed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "opencode.before.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected backup: %v", err)
	}
}

type reservedFixtureSteps struct {
	*localReviewSteps
	writes int
}

func (s *reservedFixtureSteps) Preflight(context.Context, reviewonboarding.Binding) error { return nil }
func (s *reservedFixtureSteps) Register(context.Context, reviewonboarding.Binding) error {
	s.writes++
	return errors.New("registration outcome unknown")
}

func TestReviewHelpersWithSeparateLedgersShareUncertainReservation(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("requires Linux ownership checks")
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(root, "opencode.json")
	if err := os.WriteFile(config, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	makePlan := func(project string) (*reviewonboarding.Coordinator, reviewonboarding.Plan, *reservedFixtureSteps) {
		t.Helper()
		db, err := sql.Open("sqlite", filepath.Join(root, project+".ledger"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { db.Close() })
		steps := &reservedFixtureSteps{localReviewSteps: &localReviewSteps{state: root}}
		b := reviewonboarding.Binding{Project: project, Repository: "lab/" + project, Login: project, Checkout: root, Config: config,
			Database: filepath.Join(root, project+".db"), Socket: filepath.Join(root, project+".sock")}
		c, err := reviewonboarding.NewCoordinator(db, []reviewonboarding.Binding{b}, steps)
		if err != nil {
			t.Fatal(err)
		}
		p, err := c.Plan(ctx, project)
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Approve(ctx, p.ID); err != nil {
			t.Fatal(err)
		}
		return c, p, steps
	}
	alpha, a, alphaSteps := makePlan("alpha")
	beta, b, betaSteps := makePlan("beta")
	if state, err := alpha.Apply(ctx, a.ID); err != nil || state.State != "uncertain" || alphaSteps.writes != 1 {
		t.Fatalf("first operation: %+v, %v", state, err)
	}
	if _, err := beta.Apply(ctx, b.ID); err == nil || betaSteps.writes != 0 {
		t.Fatalf("second helper passed reservation: %v, writes=%d", err, betaSteps.writes)
	}
	lock, err := os.ReadFile(config + ".review-onboarding.lock")
	if err != nil || string(lock) != a.ID+"\n" {
		t.Fatalf("uncertainty reservation not retained: %v", err)
	}
}

func TestOperatorHelperOnboardsAndRestoresProject(t *testing.T) {
	binary := os.Getenv("TOOLS_PROGRAMMER_TEST_BINARY")
	if testing.Short() || binary == "" || runtime.GOOS != "linux" || os.Getuid() <= 0 {
		t.Skip("requires the built binary and an unprivileged Linux user")
	}
	git, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	root, err := os.MkdirTemp("", "tp-helper-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	env := []string{"HOME=" + root, "PATH=" + filepath.Dir(git), "GIT_CONFIG_NOSYSTEM=1"}
	checkout := filepath.Join(root, "checkout")
	runGit := func(args ...string) {
		cmd := exec.CommandContext(ctx, git, args...)
		cmd.Env = env
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("fixture git %s: %s %v", args[0], out, err)
		}
	}
	runGit("init", "-q", checkout)
	runGit("-C", checkout, "config", "user.name", "Fixture")
	runGit("-C", checkout, "config", "user.email", "fixture@example.invalid")
	runGit("-C", checkout, "remote", "add", "origin", "https://github.com/lab/fixture.git")
	pkg := filepath.Join(root, "review-opencode-owned-plugin")
	source := []byte(fmt.Sprintf("{\n // retain comment\n \"plugins\":[{\"package\":%q,\"options\":{\"installedEntry\":true,\"projects\":[]}}],\n}\n", pkg))
	b := reviewonboarding.Binding{
		Project: "fixture", Repository: "lab/fixture", Login: "fixture-user", Checkout: checkout,
		Socket: filepath.Join(root, "review.sock"), Database: filepath.Join(root, "review.db"),
		Config: filepath.Join(root, "opencode.json"), ConfigSHA: fmt.Sprintf("%x", sha256.Sum256(source)),
		Plugin: pkg, Client: binary, GitHubCLI: "/fixture/gh", GitName: "Fixture", GitEmail: "fixture@example.invalid",
	}
	if err := os.WriteFile(b.Config, source, 0600); err != nil {
		t.Fatal(err)
	}
	manifest := filepath.Join(root, "manifest.json")
	config := reviewHelperManifest{Binding: b, State: root, Socket: filepath.Join(root, "helper.sock"), ClientUID: os.Getuid() + 1}
	raw, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manifest, raw, 0600); err != nil {
		t.Fatal(err)
	}
	sameUser := config
	sameUser.ClientUID = os.Getuid()
	untrusted, err := json.Marshal(sameUser)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manifest, untrusted, 0600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, binary, "review-onboarding", "serve", "--manifest", manifest)
	cmd.Env = env
	if out, err := cmd.CombinedOutput(); err == nil || !bytes.Contains(out, []byte("invalid operator manifest")) {
		t.Fatalf("same-UID deployment not refused: %s %v", out, err)
	}
	if _, err := os.Stat(filepath.Join(root, "onboarding.db")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("invalid manifest created a ledger: %v", err)
	}
	if err := os.WriteFile(manifest, raw, 0600); err != nil {
		t.Fatal(err)
	}
	start := func() (func(), *reviewonboarding.Client) {
		t.Helper()
		ledger := filepath.Join(root, "onboarding.db")
		if err := helperCreate(ledger, nil); err != nil && !errors.Is(err, os.ErrExist) {
			t.Fatal(err)
		}
		db, err := sql.Open("sqlite", ledger)
		if err != nil {
			t.Fatal(err)
		}
		db.SetMaxOpenConns(1)
		steps := &localReviewSteps{state: root}
		c, err := reviewonboarding.NewCoordinator(db, []reviewonboarding.Binding{b}, steps)
		if err != nil {
			t.Fatal(err)
		}
		p, err := c.Plan(ctx, b.Project)
		if err != nil {
			t.Fatal(err)
		}
		if err := c.RestoreCompleted(ctx, p); err != nil {
			t.Fatal(err)
		}
		listener, err := helperListen(config.Socket)
		if err != nil {
			t.Fatal(err)
		}
		server := onboardingServer(c, config.ClientUID)
		// Exercise the real peer gate first, before simulating the dedicated
		// client UID for the positive path on this unprivileged test runner.
		done := make(chan struct{})
		control, err := reviewonboarding.NewClient(config.Socket)
		if err != nil {
			t.Fatal(err)
		}
		go func() { defer close(done); _ = server.Serve(listener) }()
		if _, err := control.Plan(ctx, b.Project); err == nil {
			t.Fatal("same-UID client crossed the operator boundary")
		}
		_ = server.Close()
		<-done
		listener, err = helperListen(config.Socket)
		if err != nil {
			t.Fatal(err)
		}
		server = onboardingServer(c, config.ClientUID)
		server.ConnContext = func(ctx context.Context, _ net.Conn) context.Context {
			return context.WithValue(ctx, onboardingPeerKey{}, config.ClientUID)
		}
		done = make(chan struct{})
		go func() { defer close(done); _ = server.Serve(listener) }()
		stopped := false
		stop := func() {
			if stopped {
				return
			}
			stopped = true
			_ = server.Shutdown(ctx)
			<-done
			if steps.storage != nil {
				_ = steps.storage.Close()
			}
			_ = db.Close()
		}
		t.Cleanup(stop)
		return stop, control
	}
	stopHelper, _ := start()
	mcpDB := filepath.Join(root, "mcp.db")
	local, err := store.Open(mcpDB)
	if err != nil {
		t.Fatal(err)
	}
	local.Close()
	mcpProcess := exec.CommandContext(ctx, binary, "--db", mcpDB, "mcp", "serve", "--review-onboarding-socket", config.Socket)
	mcpProcess.Env = env
	mcpClient := mcp.NewClient(&mcp.Implementation{Name: "onboarding-probe", Version: "1"}, nil)
	tools, err := mcpClient.Connect(ctx, &mcp.CommandTransport{Command: mcpProcess, TerminateDuration: time.Second}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tools.Close()
	onboard := func(name string, args map[string]any, reject bool, out any) {
		t.Helper()
		reply, err := tools.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
		if err != nil || reply.IsError != reject {
			t.Fatalf("%s rejected=%v: %v %v", name, reject, err, reply)
		}
		if out != nil {
			raw, err := json.Marshal(reply.StructuredContent)
			var envelope struct{ Data json.RawMessage }
			if err != nil || json.Unmarshal(raw, &envelope) != nil || json.Unmarshal(envelope.Data, out) != nil {
				t.Fatalf("%s returned invalid data", name)
			}
		}
	}
	var plan reviewonboarding.Plan
	onboard("plan_review_project", map[string]any{"project": b.Project}, false, &plan)
	if plan.Binding != b {
		t.Fatalf("plan: %+v", plan)
	}
	onboard("apply_review_project", map[string]any{"plan_id": plan.ID}, true, nil)
	if _, err := os.Stat(b.Database); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected review database: %v", err)
	}
	approve := exec.CommandContext(ctx, binary, "review-onboarding", "approve", "--manifest", manifest, "--plan-id", plan.ID)
	approve.Env = env
	if out, err := approve.CombinedOutput(); err != nil {
		t.Fatalf("approve: %s %v", out, err)
	}
	var state reviewonboarding.Status
	onboard("apply_review_project", map[string]any{"plan_id": plan.ID}, false, &state)
	if state.State != "complete" || !state.Verified {
		t.Fatalf("apply: %+v", state)
	}
	configured, err := os.ReadFile(b.Config)
	if err != nil || mcpinstall.VerifyReviewProject(configured, pkg, helperClient(b)) != nil {
		t.Fatalf("invalid installed config: %v", err)
	}
	backup, err := os.ReadFile(filepath.Join(root, "opencode.before.json"))
	if err != nil || !bytes.Equal(backup, source) {
		t.Fatalf("backup differs: %v", err)
	}

	stopHelper()
	stopRestarted, control := start()
	state, err = control.Status(ctx, plan.ID)
	if err != nil || state.State != "complete" || !state.Verified {
		t.Fatalf("restore: %+v %v", state, err)
	}
	// Exercise the real native storage MCP, including a foreign-project write
	// and real submit/record/read against the restarted helper.
	worker := exec.CommandContext(ctx, binary, "mcp", "review-storage", b.Socket, "ses_fixture")
	worker.Env = env
	client := mcp.NewClient(&mcp.Implementation{Name: "review-helper-probe", Version: "1"}, nil)
	session, err := client.Connect(ctx, &mcp.CommandTransport{Command: worker, TerminateDuration: time.Second}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	call := func(action string, payload map[string]any, reject bool) {
		t.Helper()
		result, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "review_storage_" + action,
			Arguments: map[string]any{"payload": payload}})
		if err != nil || result.IsError != reject {
			t.Fatalf("%s rejected=%v: %v %v", action, reject, err, result)
		}
	}
	binding := map[string]any{"session": "ses_fixture", "run": "frm_fixture", "project": "wrong",
		"pr": 1, "issue": "lab/fixture#1", "effective_base_sha": fmt.Sprintf("%040x", 1),
		"candidate_sha": fmt.Sprintf("%040x", 2), "criteria_revision": "fixture-r1"}
	call("submit", map[string]any{"binding": binding, "reviewers": []string{"review/test"}}, true)
	binding["project"] = b.Project
	call("submit", map[string]any{"binding": binding, "reviewers": []string{"review/test"}}, false)
	report := map[string]any{"version": 1, "project": b.Project, "pr": 1, "issue": binding["issue"],
		"effective_base_sha": binding["effective_base_sha"], "candidate_sha": binding["candidate_sha"],
		"criteria_revision": binding["criteria_revision"],
		"criteria":          []map[string]any{{"id": "C1", "status": "met", "evidence": []string{"fixture"}, "checks": []string{}}}}
	call("record", map[string]any{"binding": binding, "reviewer": "review/test", "report": report}, false)
	call("read", map[string]any{"binding": binding}, false)
	db, err := store.OpenReadOnly(b.Database)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var results int
	if err := db.DB.QueryRow(`SELECT count(*) FROM native_review_results WHERE session='ses_fixture' AND reviewer='review/test'`).Scan(&results); err != nil || results != 1 {
		t.Fatalf("real review result not persisted: %d %v", results, err)
	}
	stopRestarted()
}
