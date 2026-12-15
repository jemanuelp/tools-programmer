//go:build linux

package cli

import (
	"context"
	"encoding/json"
	"fmt"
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
