package cli

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"tools-programmer/internal/core"
	"tools-programmer/internal/reviewonboarding"
	"tools-programmer/internal/store"
)

// The laboratory wires real SQLite and Unix HTTP, but neither installs a unit
// nor uses any system account, live config, credential, or external service.
type disposableOnboarding struct {
	t      *testing.T
	server *http.Server
	exe    string
}

type disposableBinding struct {
	Checkout   string            `json:"checkout"`
	Project    string            `json:"project"`
	Repository string            `json:"repository"`
	Executable string            `json:"executable"`
	Socket     string            `json:"storageSocket"`
	GitHubCLI  map[string]string `json:"githubCLI"`
}

type disposableConfig struct {
	Unrelated bool `json:"unrelated"`
	Plugins   []struct {
		Package string `json:"package"`
		Options struct {
			Installed bool                `json:"installedEntry"`
			Projects  []disposableBinding `json:"projects"`
		} `json:"options"`
	} `json:"plugins"`
}

func (f *disposableOnboarding) Register(ctx context.Context, b reviewonboarding.Binding) error {
	db, err := store.Open(b.Database)
	if err != nil {
		return err
	}
	defer db.Close()
	_, err = db.AddProject(core.Project{Name: b.Project, Repo: "github.com/" + b.Repository,
		ExpectedGitHub: b.Login, GitName: "Fixture", GitEmail: "fixture@example.invalid"})
	return err
}

func (f *disposableOnboarding) Provision(_ context.Context, b reviewonboarding.Binding) error {
	listener, err := net.Listen("unix", b.Socket)
	if err != nil {
		return err
	}
	f.server = &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/storage/list" {
			http.NotFound(w, r)
			return
		}
		db, err := store.OpenReadOnly(b.Database)
		if err != nil {
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
			return
		}
		defer db.Close()
		if err := db.RequireNativeReviewSchema(r.Context()); err != nil {
			http.Error(w, "unavailable", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"status":"stored","data":[]}`)
	})}
	f.t.Cleanup(func() { f.server.Close() })
	go func() { _ = f.server.Serve(listener) }()
	return nil
}

func (f *disposableOnboarding) Probe(ctx context.Context, b reviewonboarding.Binding) error {
	transport := &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", b.Socket)
	}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://localhost/storage/list", nil)
	if err != nil {
		return err
	}
	response, err := (&http.Client{Transport: transport}).Do(req)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	var got struct {
		Status string   `json:"status"`
		Data   []string `json:"data"`
	}
	if response.StatusCode != http.StatusOK || json.NewDecoder(response.Body).Decode(&got) != nil || got.Status != "stored" || len(got.Data) != 0 {
		return errors.New("fixture storage probe failed")
	}
	return nil
}

func (f *disposableOnboarding) Configure(_ context.Context, b reviewonboarding.Binding) error {
	raw, err := os.ReadFile(b.Config)
	if err != nil {
		return err
	}
	var config disposableConfig
	if err := json.Unmarshal(raw, &config); err != nil {
		return err
	}
	if len(config.Plugins) != 1 || !config.Plugins[0].Options.Installed {
		return errors.New("fixture plugin not configured")
	}
	for _, bound := range config.Plugins[0].Options.Projects {
		if bound.Project == b.Project {
			return errors.New("fixture binding already exists")
		}
	}
	config.Plugins[0].Options.Projects = append(config.Plugins[0].Options.Projects, disposableBinding{
		Checkout: b.Checkout, Project: b.Project, Repository: b.Repository, Executable: f.exe,
		Socket: b.Socket, GitHubCLI: map[string]string{"login": b.Login, "executable": "/fixture/gh"},
	})
	next, err := json.Marshal(config)
	if err != nil {
		return err
	}
	return os.WriteFile(b.Config, next, 0600)
}

func (f *disposableOnboarding) Verify(ctx context.Context, b reviewonboarding.Binding) error {
	raw, err := os.ReadFile(b.Config)
	if err != nil {
		return err
	}
	var config disposableConfig
	if err := json.Unmarshal(raw, &config); err != nil || len(config.Plugins) != 1 {
		return errors.New("fixture configuration not verified")
	}
	for _, p := range config.Plugins[0].Options.Projects {
		if p.Project == b.Project && p.Repository == b.Repository && p.Checkout == b.Checkout &&
			p.Socket == b.Socket && p.Executable == f.exe && p.GitHubCLI["login"] == b.Login {
			return f.Probe(ctx, b)
		}
	}
	return errors.New("fixture configuration not verified")
}

func TestBinaryReviewOnboardingUsesSeparateApprovalAndDisposableStorage(t *testing.T) {
	bin := os.Getenv("TOOLS_PROGRAMMER_TEST_BINARY")
	if bin == "" || runtime.GOOS == "windows" {
		t.Skip("set TOOLS_PROGRAMMER_TEST_BINARY and use a Unix host")
	}
	// Keep Unix socket paths short even when the test name is long.
	root, err := os.MkdirTemp("", "tp-onb-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		t.Fatal(err)
	}
	b := reviewonboarding.Binding{
		Project: "fixture", Repository: "lab/fixture", Login: "fixture-user", Checkout: filepath.Join(root, "checkout"),
		Socket: filepath.Join(root, "storage.sock"), Database: filepath.Join(root, "history.db"),
		Config: filepath.Join(root, "opencode.json"),
	}
	if err := os.Mkdir(b.Checkout, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(b.Config, []byte(`{"unrelated":true,"plugins":[{"package":"/fixture/plugin","options":{"installedEntry":true,"projects":[{"project":"previous"}]}}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	base := filepath.Join(root, "mcp.db")
	local, err := store.Open(base)
	if err != nil {
		t.Fatal(err)
	}
	local.Close()
	ledger, err := sql.Open("sqlite", filepath.Join(root, "authority.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ledger.Close() })
	helper, err := reviewonboarding.NewCoordinator(ledger, []reviewonboarding.Binding{b}, &disposableOnboarding{t: t, exe: bin})
	if err != nil {
		t.Fatal(err)
	}
	socket := filepath.Join(root, "helper.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: reviewonboarding.Handler(helper)}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { server.Close() })

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	client := mcp.NewClient(&mcp.Implementation{Name: "onboarding-test", Version: "1"}, nil)
	connect := func(flags ...string) *mcp.ClientSession {
		t.Helper()
		args := append([]string{"--db", base, "mcp", "serve"}, flags...)
		cmd := exec.Command(bin, args...)
		cmd.Env = []string{"HOME=" + root}
		session, err := client.Connect(ctx, &mcp.CommandTransport{Command: cmd, TerminateDuration: time.Second}, nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { session.Close() })
		return session
	}
	disabled := connect()
	list, err := disabled.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, tool := range list.Tools {
		if tool.Name == "plan_review_project" || tool.Name == "apply_review_project" || tool.Name == "review_project_status" {
			t.Fatalf("onboarding tool available without explicit socket: %s", tool.Name)
		}
	}
	session := connect("--review-onboarding-socket", socket)
	call := func(name string, args map[string]any, wantError bool, output any) {
		t.Helper()
		result, err := session.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
		if err != nil || result.IsError != wantError {
			t.Fatalf("%s error=%v result=%+v", name, err, result)
		}
		if output != nil {
			data, err := json.Marshal(result.StructuredContent)
			var payload struct{ Data json.RawMessage }
			if err != nil || json.Unmarshal(data, &payload) != nil || json.Unmarshal(payload.Data, output) != nil {
				t.Fatalf("cannot decode %s output: %s", name, data)
			}
		}
	}
	var p reviewonboarding.Plan
	call("plan_review_project", map[string]any{"project": "fixture"}, false, &p)
	if p.Binding != b || p.ID == "" {
		t.Fatalf("unexpected plan: %+v", p)
	}
	id := map[string]any{"plan_id": p.ID}
	call("apply_review_project", map[string]any{"plan_id": p.ID, "approved": true}, true, nil)
	call("apply_review_project", id, true, nil)
	if _, err := os.Stat(b.Database); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("plan or denied apply changed review storage: %v", err)
	}
	if err := helper.Approve(ctx, p.ID); err != nil {
		t.Fatal(err)
	}
	var applied, verified reviewonboarding.Status
	call("apply_review_project", id, false, &applied)
	call("review_project_status", id, false, &verified)
	if applied.State != "complete" || !applied.Verified || verified != applied {
		t.Fatalf("onboarding not verified: %+v %+v", applied, verified)
	}
	raw, err := os.ReadFile(b.Config)
	var config disposableConfig
	if err != nil || json.Unmarshal(raw, &config) != nil || !config.Unrelated || len(config.Plugins) != 1 ||
		len(config.Plugins[0].Options.Projects) != 2 || config.Plugins[0].Options.Projects[0].Project != "previous" {
		t.Fatalf("unrelated local setting lost: %s %v", raw, err)
	}
	call("apply_review_project", id, false, &verified)
	if verified != applied {
		t.Fatalf("completed apply replayed: %+v", verified)
	}
}
