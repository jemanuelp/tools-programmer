//go:build linux

package cli

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestBackendPreviewRejectsExplicitEmptySelectors(t *testing.T) {
	root := t.TempDir()
	t.Setenv("HOME", root)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(root, "config"))
	t.Setenv("XDG_DATA_HOME", filepath.Join(root, "data"))
	t.Setenv("PATH", root)

	for _, option := range []string{"--session", "--directory"} {
		t.Run(option, func(t *testing.T) {
			var out, stderr bytes.Buffer
			code := RunWithIO(context.Background(),
				[]string{"backend", "install", "--preview", option, ""},
				io.NopCloser(strings.NewReader("")), &out, &stderr, nil)
			var result envelope
			err := json.Unmarshal(out.Bytes(), &result)
			if err != nil || code != 1 || result.Error == nil ||
				result.Error.Code != "invalid_input" ||
				result.Error.Message != "--preview does not accept session or project arguments" ||
				stderr.Len() != 0 {
				t.Fatalf("exit=%d stdout=%s stderr=%s", code, &out, &stderr)
			}
			entries, err := os.ReadDir(root)
			if err != nil || len(entries) != 0 {
				t.Fatalf("preview changed isolated home: entries=%v error=%v", entries, err)
			}
		})
	}
}

func TestBackendCutoverLifecycle(t *testing.T) {
	for _, scenario := range []string{"rollback", "reconnect", "uninstall", "modified", "auth-expired"} {
		t.Run(scenario, func(t *testing.T) {
			fails := scenario == "rollback" || scenario == "reconnect" || scenario == "auth-expired"
			root := t.TempDir()
			dbPath := filepath.Join(root, "opencode.db")
			db, err := sql.Open("sqlite", dbPath)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if _, err := db.Exec(`CREATE TABLE session_v2(id, directory);
CREATE TABLE session_message(id, session_id);
INSERT INTO session_v2 VALUES ('ses_test', '/project');
INSERT INTO session_message VALUES ('original', 'ses_test');`); err != nil {
				t.Fatal(err)
			}
			p := backendPreview{Database: dbPath, Address: "127.0.0.1:4096",
				Destinations: []string{filepath.Join(root, "stable.service"), filepath.Join(root, "drop.conf"), filepath.Join(root, "state")}}
			if scenario == "uninstall" {
				backupRoot := filepath.Join(root, "backup-target")
				if err := os.Mkdir(backupRoot, 0700); err != nil {
					t.Fatal(err)
				}
				handle, err := os.Open(backupRoot)
				if err != nil {
					t.Fatal(err)
				}
				defer handle.Close()
				p.BackupRoot, p.backupHandle = backupRoot, handle
			}
			var calls []string
			f := backendRuntime{
				control: func(_ context.Context, args ...string) error {
					calls = append(calls, strings.Join(args, " "))
					return nil
				},
				quiescent: func(context.Context) error { return nil },
				verify: func(_ context.Context, _ string, _ backendSession, ids []string) error {
					if !slices.Equal(ids, []string{"original"}) {
						t.Fatalf("backup IDs: %v", ids)
					}
					if _, err := db.Exec(`INSERT INTO session_message VALUES ('after-backup', 'ses_test')`); err != nil {
						t.Fatal(err)
					}
					if scenario == "rollback" {
						return errors.New("simulated history verification failure")
					}
					return nil
				},
				connected: func(context.Context) error {
					if scenario == "reconnect" {
						return errors.New("simulated frontend connection failure")
					}
					return nil
				},
			}
			if scenario == "auth-expired" {
				f.afterBackup = func(context.Context) error {
					if _, err := db.Exec(`INSERT INTO session_message VALUES ('after-backup', 'ses_test')`); err != nil {
						t.Fatal(err)
					}
					return errors.New("simulated sudo refresh failure")
				}
			}
			ctx := context.Background()
			r, err := installBackend(ctx, root, filepath.Join(root, "opencode"), p, backendSession{"ses_test", "/project"}, f)
			if (err != nil) != fails || r.Backup == "" {
				t.Fatalf("install result: %+v, %v", r, err)
			}
			if scenario == "uninstall" && filepath.Dir(filepath.Dir(r.Backup)) != p.BackupRoot {
				t.Fatalf("backup was not written on the selected path: %s", r.Backup)
			}
			count := func(path string) int {
				t.Helper()
				conn, err := sql.Open("sqlite", "file:"+path+"?mode=ro")
				if err != nil {
					t.Fatal(err)
				}
				defer conn.Close()
				var n int
				if err := conn.QueryRow(`SELECT count(*) FROM session_message`).Scan(&n); err != nil {
					t.Fatal(err)
				}
				return n
			}
			if !fails {
				calls = nil
				if scenario == "modified" {
					if err := os.WriteFile(p.Destinations[1], []byte("customized"), 0600); err != nil {
						t.Fatal(err)
					}
				}
				err = uninstallBackend(ctx, p, f)
				if scenario == "modified" {
					data, readErr := os.ReadFile(p.Destinations[1])
					if err == nil || len(calls) != 0 || readErr != nil || string(data) != "customized" {
						t.Fatalf("changed drop-in was not preserved: %v %v %q %v", err, calls, data, readErr)
					}
					return
				}
				if err != nil {
					t.Fatal(err)
				}
			} else if !r.RolledBack {
				t.Fatal("rollback not reported")
			}
			if scenario == "auth-expired" && slices.Contains(calls, "start opencode-stable.service") {
				t.Fatalf("stable service started despite authentication failure: %v", calls)
			}
			if scenario == "reconnect" && !slices.Equal(calls, []string{
				"stop openchamber.service", "daemon-reload", "start opencode-stable.service",
				"daemon-reload", "start openchamber.service", "stop openchamber.service",
				"stop opencode-stable.service", "daemon-reload", "start openchamber.service",
			}) {
				t.Fatalf("unexpected recovery sequence: %v", calls)
			}
			if len(calls) == 0 || calls[len(calls)-1] != "start openchamber.service" {
				t.Fatalf("old service was not restarted: %v", calls)
			}
			for _, path := range p.Destinations[:2] {
				if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("owned file remains: %s (%v)", path, err)
				}
			}
			if live, backup := count(dbPath), count(r.Backup); live != 2 || backup != 1 {
				t.Fatalf("unexpected rows: live %d, backup %d", live, backup)
			}
		})
	}
}

func TestBackendPrivilegedInspectionDoesNotIgnoreDiagnostics(t *testing.T) {
	root := t.TempDir()
	db := filepath.Join(root, "opencode.db")
	if err := os.WriteFile(db+"-wal", nil, 0600); err != nil {
		t.Fatal(err)
	}
	sudo := filepath.Join(root, "fake-sudo")
	script := `#!/bin/sh
[ "$#" -eq 7 ] &&
[ "$1" = "-n" ] && [ "$2" = "--" ] && [ "$3" = "/usr/bin/lsof" ] &&
[ "$4" = "-Fp" ] && [ "$5" = "--" ] &&
[ "$6" = "$TEST_DB" ] && [ "$7" = "$TEST_DB-wal" ] || exit 99
if [ "$TEST_LSOF_DENIED" = "yes" ]; then
  printf 'sudo: private diagnostic\n' >&2
  exit 1
fi
printf 'p123\n'
`
	if err := os.WriteFile(sudo, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TEST_DB", db)
	pids, err := scanBackendDatabaseUsers(context.Background(), db, sudo, []string{"-n", "--", backendPrivilegedLsof})
	if err != nil || !slices.Equal(pids, []string{"123"}) {
		t.Fatalf("privileged inspection: %v %v", pids, err)
	}
	t.Setenv("TEST_LSOF_DENIED", "yes")
	pids, err = scanBackendDatabaseUsers(context.Background(), db, sudo, []string{"-n", "--", backendPrivilegedLsof})
	if len(pids) != 0 || err == nil || !strings.Contains(err.Error(), "privileged SQLite inspection failed") ||
		strings.Contains(err.Error(), "private diagnostic") {
		t.Fatalf("privileged refusal: %v %v", pids, err)
	}
}

func TestBackendMutatorsRequireInteractiveTerminal(t *testing.T) {
	for _, args := range [][]string{
		{"backend", "install", "--session", "ses_test", "--directory", "/project"},
		{"backend", "install", "--session", "ses_test", "--directory", "/project", "--sudo-lsof"},
		{"backend", "uninstall"},
	} {
		var out bytes.Buffer
		code := RunWithIO(context.Background(), args, io.NopCloser(strings.NewReader("MIGRATE\n")), &out, io.Discard, nil)
		if code != 1 || !strings.Contains(out.String(), `"terminal_required"`) {
			t.Fatalf("%v: exit %d %s", args, code, &out)
		}
	}
}

func TestBackendHistoryRequiresAuthenticationAndExactPages(t *testing.T) {
	for _, scenario := range []string{"exact", "anonymous", "extra"} {
		t.Run(scenario, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				user, pw, auth := r.BasicAuth()
				if (!auth || user != "opencode" || pw != "fixture") && scenario != "anonymous" {
					w.WriteHeader(http.StatusUnauthorized)
					return
				}
				if r.URL.Query().Get("location[directory]") != "/project" {
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				switch r.URL.Path {
				case "/api/session/ses_test":
					fmt.Fprint(w, `{"data":{"id":"ses_test","location":{"directory":"/project"}}}`)
				case "/api/session/ses_test/message":
					switch r.URL.Query().Get("cursor") {
					case "":
						fmt.Fprint(w, `{"data":[{"info":{"id":"one"}}],"cursor":{"next":"page2"}}`)
					case "page2":
						if scenario == "extra" {
							fmt.Fprint(w, `{"data":[{"message":{"id":"two"}},{"info":{"id":"extra"}}]}`)
						} else {
							fmt.Fprint(w, `{"data":[{"message":{"id":"two"}}]}`)
						}
					}
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer server.Close()
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			err := verifyBackendHistory(ctx, server.URL, "fixture", backendSession{"ses_test", "/project"}, []string{"one", "two"})
			if (err == nil) != (scenario == "exact") {
				t.Fatalf("history result: %v", err)
			}
		})
	}
}

func TestBackendHistoryChecksEveryIDInLongSession(t *testing.T) {
	const count = 287
	ids := make([]string, count)
	for i := range ids {
		ids[i] = fmt.Sprintf("msg_%04d", i)
	}
	for _, scenario := range []string{"complete", "missing last ID", "HTTP rejection"} {
		t.Run(scenario, func(t *testing.T) {
			var requested []string
			var mu sync.Mutex
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				user, password, ok := r.BasicAuth()
				if !ok || user != "opencode" || password != "fixture" {
					w.WriteHeader(http.StatusUnauthorized)
					return
				}
				if r.URL.Path == "/api/session/ses_test" {
					fmt.Fprint(w, `{"data":{"id":"ses_test","directory":"/project"}}`)
					return
				}
				q := r.URL.Query()
				if r.URL.Path != "/api/session/ses_test/message" || q.Get("location[directory]") != "/project" {
					w.WriteHeader(http.StatusNotFound)
					return
				}
				if q.Get("limit") != "100" || scenario == "HTTP rejection" {
					http.Error(w, "private upstream diagnostics", http.StatusBadRequest)
					return
				}
				cursor := q.Get("cursor")
				mu.Lock()
				requested = append(requested, cursor)
				mu.Unlock()
				start := 0
				if cursor != "" {
					n, err := strconv.Atoi(cursor)
					if err != nil || (n != 100 && n != 200 && n != count) {
						w.WriteHeader(http.StatusBadRequest)
						return
					}
					start = n
				}
				end := min(start+100, count)
				next := ""
				if end != count {
					next = strconv.Itoa(end)
				} else if start != count {
					// A real OpenCode response can offer one final cursor even
					// after a short page; the following response is empty.
					next = strconv.Itoa(count)
					if scenario == "missing last ID" {
						end--
					}
				}
				data := make([]map[string]any, 0, end-start)
				for _, id := range ids[start:end] {
					data = append(data, map[string]any{"id": id})
				}
				json.NewEncoder(w).Encode(map[string]any{"data": data, "cursor": map[string]string{"next": next}})
			}))
			defer server.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			err := verifyBackendHistory(ctx, server.URL, "fixture", backendSession{"ses_test", "/project"}, ids)
			switch scenario {
			case "complete":
				if err != nil {
					t.Fatal(err)
				}
			case "missing last ID":
				if err == nil || err.Error() != "message history does not match the verified SQLite backup" {
					t.Fatalf("incomplete history: %v", err)
				}
			case "HTTP rejection":
				if err == nil || err.Error() != "could not read authenticated message history: HTTP 400" {
					t.Fatalf("unexpected HTTP diagnostic: %v", err)
				}
				return
			}
			mu.Lock()
			defer mu.Unlock()
			if !slices.Equal(requested, []string{"", "100", "200", "287"}) {
				t.Fatalf("did not read all pages in order: %v", requested)
			}
		})
	}
}
