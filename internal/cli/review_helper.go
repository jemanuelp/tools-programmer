package cli

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"tools-programmer/internal/core"
	"tools-programmer/internal/gitidentity"
	"tools-programmer/internal/mcpinstall"
	"tools-programmer/internal/reviewonboarding"
	"tools-programmer/internal/store"
)

type reviewHelperManifest struct {
	Binding   reviewonboarding.Binding `json:"binding"`
	State     string                   `json:"state_directory"`
	Socket    string                   `json:"helper_socket"`
	ClientUID int                      `json:"client_uid"`
}

type localReviewSteps struct {
	state         string
	storage       *http.Server
	clientUID     int // Zero preserves the legacy manifest's storage transport.
	storageUnlock func()
}

type onboardingPeerKey struct{}

func helperPeerContext(ctx context.Context, conn net.Conn) context.Context {
	return context.WithValue(ctx, onboardingPeerKey{}, helperPeerUID(conn))
}

func storagePeerGuard(handler http.Handler, clientUID int) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		uid, _ := r.Context().Value(onboardingPeerKey{}).(int)
		// The unprivileged operator probes the socket before publishing a config.
		if uid <= 0 || (uid != clientUID && uid != os.Geteuid()) {
			http.Error(w, "review storage client identity not authorized", http.StatusForbidden)
			return
		}
		handler.ServeHTTP(w, r)
	})
}

func onboardingServer(backend reviewonboarding.Backend, clientUID int) *http.Server {
	handler := reviewonboarding.Handler(backend)
	return &http.Server{
		ConnContext: helperPeerContext,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			uid, ok := r.Context().Value(onboardingPeerKey{}).(int)
			if !ok || uid != clientUID || uid <= 0 || uid == os.Geteuid() {
				http.Error(w, "onboarding client identity not authorized", http.StatusForbidden)
				return
			}
			handler.ServeHTTP(w, r)
		}),
		ReadTimeout: 10 * time.Second, WriteTimeout: 50 * time.Second,
	}
}

func helperRead(path string, limit int64) ([]byte, error) {
	return helperReadMode(path, limit, 0077)
}

func helperReadMode(path string, limit int64, forbidden os.FileMode) ([]byte, error) {
	if !helperAbsolute(path) {
		return nil, errors.New("expected a clean absolute file path")
	}
	actual, err := filepath.EvalSymlinks(path)
	if err != nil || actual != path {
		return nil, errors.New("expected a canonical file")
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&forbidden != 0 || info.Size() > limit || !helperOwned(info) {
		return nil, errors.New("expected a bounded private regular file")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || int64(len(data)) > limit {
		return nil, errors.New("file exceeds size bound or could not be read")
	}
	return data, nil
}

func helperOwned(info os.FileInfo) bool {
	uid, ok := helperOwner(info)
	return ok && uid == os.Geteuid()
}

// All ancestors must be controlled by root or the helper, never the MCP
// account. A trusted sticky ancestor (e.g. /tmp) protects its owned child.
func trustedHelperDirectory(path string) bool {
	actual, err := filepath.EvalSymlinks(path)
	if err != nil || actual != path || !helperAbsolute(path) {
		return false
	}
	first := true
	for {
		info, err := os.Lstat(path)
		if err != nil || !info.IsDir() {
			return false
		}
		uid, ok := helperOwner(info)
		if !ok || (first && uid != os.Geteuid()) || (uid != 0 && uid != os.Geteuid()) ||
			(info.Mode().Perm()&0022 != 0 && (first || info.Mode()&os.ModeSticky == 0)) {
			return false
		}
		parent := filepath.Dir(path)
		if parent == path {
			return true
		}
		path, first = parent, false
	}
}

func helperAbsolute(path string) bool {
	return filepath.IsAbs(path) && filepath.Clean(path) == path && !strings.ContainsRune(path, 0)
}

func privateDirectory(path string) bool {
	actual, err := filepath.EvalSymlinks(path)
	if err != nil || actual != path || !helperAbsolute(path) {
		return false
	}
	info, err := os.Stat(path)
	return err == nil && info.IsDir() && info.Mode().Perm()&0077 == 0
}

func helperCreate(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	return errors.Join(err, f.Sync(), f.Close())
}

func helperProject(b reviewonboarding.Binding) core.Project {
	return core.Project{Name: b.Project, Repo: "github.com/" + b.Repository, Path: b.Checkout,
		ExpectedGitHub: b.Login, GitName: b.GitName, GitEmail: b.GitEmail}
}

func helperClient(b reviewonboarding.Binding) mcpinstall.ReviewClientBinding {
	return mcpinstall.ReviewClientBinding{Checkout: b.Checkout, Project: b.Project, Repository: b.Repository,
		Executable: b.Client, StorageSocket: b.Socket,
		GitHubCLI: mcpinstall.ReviewCLI{Executable: b.GitHubCLI, Login: b.Login, ConfigDir: b.Profile}}
}

func reviewedConfig(b reviewonboarding.Binding) ([]byte, []byte, error) {
	source, err := helperReadMode(b.Config, 1<<20, 0037)
	if err != nil || fmt.Sprintf("%x", sha256.Sum256(source)) != b.ConfigSHA {
		return nil, nil, errors.New("OpenCode configuration does not match the reviewed bytes")
	}
	next, err := mcpinstall.AppendReviewProject(source, b.Plugin, helperClient(b))
	return source, next, err
}

func (s *localReviewSteps) Preflight(ctx context.Context, b reviewonboarding.Binding) error {
	result, err := gitidentity.CheckAt(ctx, helperProject(b), b.Checkout)
	if err != nil || !result.Matches {
		return errors.New("checkout repository or declared Git identity could not be verified")
	}
	if _, _, err := reviewedConfig(b); err != nil {
		return err
	}
	for _, p := range []string{b.Database, b.Socket} {
		if _, err := os.Lstat(p); !errors.Is(err, os.ErrNotExist) {
			return errors.New("new review storage paths must not exist")
		}
	}
	return nil
}

func (s *localReviewSteps) Register(ctx context.Context, b reviewonboarding.Binding) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := helperCreate(b.Database, nil); err != nil {
		return err
	}
	db, err := store.Open(b.Database)
	if err != nil {
		return err
	}
	defer db.Close()
	_, err = db.AddProjectContext(ctx, helperProject(b))
	return err
}

func localReviewStorage(b reviewonboarding.Binding) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		action, ok := strings.CutPrefix(r.URL.Path, "/storage/")
		if r.Method != http.MethodPost || r.URL.RawQuery != "" || r.Header.Get("Content-Type") != "application/json" ||
			!ok || (action != "submit" && action != "record" && action != "read" && action != "list") {
			http.NotFound(w, r)
			return
		}
		var envelope struct {
			Session string          `json:"session"`
			Payload json.RawMessage `json:"payload"`
		}
		var payload nativeReviewRequest
		body := http.MaxBytesReader(w, r.Body, (1<<20)+8192)
		d := json.NewDecoder(body)
		d.DisallowUnknownFields()
		if d.Decode(&envelope) != nil || d.Decode(new(any)) != io.EOF ||
			!nativeSessionID.MatchString(envelope.Session) || json.Unmarshal(envelope.Payload, &payload) != nil ||
			(action == "list" && payload.Session != envelope.Session) ||
			(action != "list" && (payload.Binding.Session != envelope.Session || payload.Binding.Project != b.Project ||
				!strings.HasPrefix(strings.ToLower(payload.Binding.Issue), strings.ToLower(b.Repository)+"#"))) {
			http.Error(w, "invalid review storage scope", http.StatusBadRequest)
			return
		}
		data, err := runNativeReview(r.Context(), b.Database, []string{action}, bytes.NewReader(envelope.Payload))
		if err != nil {
			var typed *core.Error
			if action == "record" && errors.As(err, &typed) && typed.Code == "native_review_report_rejected" {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusUnprocessableEntity)
				_, _ = io.WriteString(w, `{"reason":"native_review_report_rejected"}`)
				return
			}
			http.Error(w, "review storage unavailable", http.StatusConflict)
			return
		}
		if bindings, ok := data.([]json.RawMessage); action == "list" && ok {
			scoped := make([]json.RawMessage, 0, len(bindings))
			for _, raw := range bindings {
				var binding nativeReviewBinding
				if json.Unmarshal(raw, &binding) != nil {
					http.Error(w, "review storage unavailable", http.StatusConflict)
					return
				}
				if binding.Project == b.Project && strings.HasPrefix(strings.ToLower(binding.Issue), strings.ToLower(b.Repository)+"#") {
					scoped = append(scoped, raw)
				}
			}
			data = scoped
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "stored", "data": data})
	}
}

func helperListen(path string) (*net.UnixListener, error) {
	if !helperAbsolute(path) || !trustedHelperDirectory(filepath.Dir(path)) {
		return nil, errors.New("socket requires a trusted operator-owned directory")
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0660); err != nil {
		listener.Close()
		return nil, err
	}
	return listener, nil
}

func (s *localReviewSteps) Provision(ctx context.Context, b reviewonboarding.Binding) error {
	db, err := store.OpenReadOnly(b.Database)
	if err != nil {
		return err
	}
	project, err := db.Project(b.Project)
	ready := db.RequireNativeReviewSchema(ctx)
	db.Close()
	want := helperProject(b)
	if err != nil || ready != nil || !strings.EqualFold(project.Repo, want.Repo) || project.Path != want.Path ||
		project.ExpectedGitHub != want.ExpectedGitHub || project.GitName != want.GitName || project.GitEmail != want.GitEmail {
		return errors.New("exact project database is unavailable")
	}
	var listener *net.UnixListener
	if s.clientUID > 0 {
		listener, s.storageUnlock, err = fleetListen(b.Socket)
	} else {
		listener, err = helperListen(b.Socket)
	}
	if err != nil {
		return err
	}
	server := &http.Server{Handler: localReviewStorage(b), ReadTimeout: 10 * time.Second, WriteTimeout: 15 * time.Second}
	if s.clientUID > 0 {
		server.ConnContext = helperPeerContext
		server.Handler = storagePeerGuard(server.Handler, s.clientUID)
	}
	s.storage = server
	go func() { _ = server.Serve(listener) }()
	return nil
}

func (s *localReviewSteps) Probe(ctx context.Context, b reviewonboarding.Binding) error {
	transport := &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", b.Socket)
	}}
	defer transport.CloseIdleConnections()
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return err
	}
	session := "ses_" + hex.EncodeToString(random[:])
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://localhost/storage/list",
		strings.NewReader(fmt.Sprintf(`{"session":%q,"payload":{"session":%q}}`, session, session)))
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", "application/json")
	client := http.Client{Transport: transport, Timeout: 3 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	var reply struct {
		Status string            `json:"status"`
		Data   []json.RawMessage `json:"data"`
	}
	if response.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(response.Body, 4096)).Decode(&reply) != nil ||
		reply.Status != "stored" || reply.Data == nil || len(reply.Data) != 0 {
		return errors.New("storage readback was not confirmed")
	}
	return nil
}

func (s *localReviewSteps) Reserve(b reviewonboarding.Binding, id string) (func() error, error) {
	if !trustedHelperDirectory(filepath.Dir(b.Config)) {
		return nil, errors.New("configuration directory must be operator-owned")
	}
	lock := b.Config + ".review-onboarding.lock"
	if err := helperCreate(lock, []byte(id+"\n")); err != nil {
		return nil, errors.New("another configuration update needs reconciliation")
	}
	if err := syncHelperDirectory(filepath.Dir(lock)); err != nil {
		return nil, err
	}
	return func() error {
		if err := os.Remove(lock); err != nil {
			return err
		}
		return syncHelperDirectory(filepath.Dir(lock))
	}, nil
}

func syncHelperDirectory(path string) error {
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	return errors.Join(dir.Sync(), dir.Close())
}

func (s *localReviewSteps) Configure(ctx context.Context, b reviewonboarding.Binding) error {
	source, next, err := reviewedConfig(b)
	if err != nil {
		return err
	}
	if err := helperCreate(filepath.Join(s.state, "opencode.before.json"), source); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(b.Config), ".review-onboarding-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(next)
	if err := errors.Join(err, f.Chmod(0640), f.Sync(), f.Close()); err != nil {
		return err
	}
	current, err := helperReadMode(b.Config, 1<<20, 0037)
	if err != nil || !bytes.Equal(current, source) {
		return errors.New("OpenCode configuration changed while preparing the update")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := os.Rename(f.Name(), b.Config); err != nil {
		return err
	}
	return syncHelperDirectory(filepath.Dir(b.Config))
}

func (s *localReviewSteps) Verify(ctx context.Context, b reviewonboarding.Binding) error {
	raw, err := helperReadMode(b.Config, 1<<20, 0037)
	if err != nil {
		return err
	}
	if err := mcpinstall.VerifyReviewProject(raw, b.Plugin, helperClient(b)); err != nil {
		return err
	}
	return s.Probe(ctx, b)
}

func runReviewHelper(ctx context.Context, action string, args []string) (any, error) {
	f := flag.NewFlagSet("review-onboarding "+action, flag.ContinueOnError)
	f.SetOutput(io.Discard)
	manifest := f.String("manifest", "", "private operator manifest")
	registry := f.String("registry", "", "private multiproject operator registry")
	id := f.String("plan-id", "", "exact separate operator approval")
	if f.Parse(args) != nil || f.NArg() != 0 || (*manifest == "") == (*registry == "") ||
		(action == "approve") != (*id != "") || os.Getuid() <= 0 || os.Getuid() != os.Geteuid() {
		return nil, core.Fail("invalid_input", "expected an unprivileged review-onboarding serve or approve command; see --help")
	}
	if *registry != "" {
		return runReviewFleet(ctx, action, *registry, *id)
	}
	raw, err := helperRead(*manifest, 16<<10)
	if err != nil {
		return nil, core.Fail("review_onboarding", "operator manifest unavailable")
	}
	var config reviewHelperManifest
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if d.Decode(&config) != nil || d.Decode(new(any)) != io.EOF || config.ClientUID <= 0 || config.ClientUID == os.Getuid() ||
		!trustedHelperDirectory(filepath.Dir(*manifest)) || !privateDirectory(config.State) || !trustedHelperDirectory(config.State) {
		return nil, core.Fail("review_onboarding", "invalid operator manifest or private state directory")
	}
	b := config.Binding
	digest, err := hex.DecodeString(b.ConfigSHA)
	if err != nil || len(digest) != sha256.Size || b.GitName == "" || b.GitEmail == "" ||
		!helperAbsolute(b.Plugin) || filepath.Base(b.Plugin) != "review-opencode-owned-plugin" ||
		!helperAbsolute(b.Client) || !helperAbsolute(b.GitHubCLI) ||
		(b.Profile != "" && !helperAbsolute(b.Profile)) || !helperAbsolute(config.Socket) ||
		!trustedHelperDirectory(filepath.Dir(config.Socket)) || !trustedHelperDirectory(filepath.Dir(b.Socket)) ||
		!trustedHelperDirectory(filepath.Dir(b.Config)) ||
		!privateDirectory(filepath.Dir(b.Database)) || !trustedHelperDirectory(filepath.Dir(b.Database)) {
		return nil, core.Fail("review_onboarding", "incomplete operator binding")
	}
	ledger := filepath.Join(config.State, "onboarding.db")
	backup := filepath.Join(config.State, "opencode.before.json")
	touched := map[string]bool{}
	for _, path := range []string{*manifest, ledger, backup, config.Socket, b.Socket, b.Database, b.Config, b.Config + ".review-onboarding.lock"} {
		if touched[path] {
			return nil, core.Fail("review_onboarding", "operator paths must not overlap")
		}
		touched[path] = true
	}
	if _, err := os.Lstat(ledger); errors.Is(err, os.ErrNotExist) {
		if err := helperCreate(ledger, nil); err != nil {
			return nil, core.Fail("review_onboarding", "could not initialize private onboarding ledger")
		}
	}
	// The ledger can grow; check its metadata rather than reading its bytes.
	info, err := os.Lstat(ledger)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || !helperOwned(info) {
		return nil, core.Fail("review_onboarding", "unsafe onboarding ledger")
	}
	db, err := sql.Open("sqlite", (&url.URL{Scheme: "file", Path: ledger}).String())
	if err != nil {
		return nil, core.Fail("review_onboarding", "onboarding ledger unavailable")
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	steps := &localReviewSteps{state: config.State}
	coordinator, err := reviewonboarding.NewCoordinator(db, []reviewonboarding.Binding{b}, steps)
	if err != nil {
		return nil, core.Fail("review_onboarding", "onboarding coordinator unavailable")
	}
	if action == "approve" {
		if err := coordinator.Approve(ctx, *id); err != nil {
			return nil, core.Fail("review_onboarding", "exact plan approval refused")
		}
		return coordinator.Status(ctx, *id)
	}

	// Bind the control socket before restoring storage so only one helper for
	// this configured socket can operate, including during restart.
	listener, err := helperListen(config.Socket)
	if err != nil {
		return nil, core.Fail("review_onboarding", "could not start onboarding helper socket")
	}
	defer listener.Close()
	if plan, err := coordinator.Plan(ctx, b.Project); err == nil {
		if err := coordinator.RestoreCompleted(ctx, plan); err != nil {
			return nil, core.Fail("review_onboarding", "completed storage service could not be restored")
		}
	}
	server := onboardingServer(coordinator, config.ClientUID)
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	select {
	case <-ctx.Done():
		deadline, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := server.Shutdown(deadline); err != nil {
			_ = server.Close()
			// An in-flight write remains claimed in the ledger; do not touch
			// its listener or state concurrently with the canceled handler.
			return nil, core.Fail("review_onboarding", "helper shutdown incomplete; reconcile pending state")
		}
	case err := <-done:
		if err != nil {
			return nil, core.Fail("review_onboarding", "onboarding helper stopped")
		}
	}
	if steps.storage != nil {
		_ = steps.storage.Close()
	}
	return map[string]string{"state": "stopped"}, nil
}
