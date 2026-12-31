package mcpinstall

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"tools-programmer/internal/core"
)

func reviewSyncProfile(t *testing.T) (string, string) {
	t.Helper()
	requirePOSIXReviewProfile(t)
	home := t.TempDir()
	config := filepath.Join(home, "config")
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", config)
	for _, variable := range []string{"OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCODE_CLI_CONFIG_CONTENT"} {
		t.Setenv(variable, "")
	}
	dir := filepath.Join(config, "opencode")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	return dir, filepath.Join(home, "absent", "history.db")
}

func requirePOSIXReviewProfile(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("review configuration writes are unsupported on Windows")
	}
}

func TestSyncOpenCodeReviewsRejectsWindowsWithoutWriting(t *testing.T) {
	home := t.TempDir()
	config := filepath.Join(home, "config")
	server := filepath.Join(home, "server")
	db := filepath.Join(home, "state", "history.db")
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", config)
	t.Setenv("OPENCODE_CONFIG_DIR", server)
	// The platform error takes precedence over any profile-specific checks.
	t.Setenv("OPENCODE_CONFIG", filepath.Join(home, "override.json"))
	syncReviews := func(db string) (ReviewSyncResult, error) {
		return syncOpenCodeReviews(db, "windows")
	}
	if runtime.GOOS == "windows" {
		syncReviews = SyncOpenCodeReviews
	}
	result, err := syncReviews(db)
	var failure *core.Error
	if !errors.As(err, &failure) || failure.Code != "unsupported_platform" || len(result.Updated) != 0 {
		t.Fatalf("expected platform rejection with no updates: %+v, %v", result, err)
	}
	if entries, err := os.ReadDir(home); err != nil || len(entries) != 0 {
		t.Fatalf("setup touched the unsupported profile: %v (%v)", entries, err)
	}
}

func requireReviewConfigConflict(t *testing.T, err error) {
	t.Helper()
	var failure *core.Error
	if !errors.As(err, &failure) || failure.Code != "config_conflict" {
		t.Fatalf("expected configuration conflict, got %v", err)
	}
}

func TestSyncOpenCodeReviewsInstallsOnceWithoutOpeningHistory(t *testing.T) {
	dir, db := reviewSyncProfile(t)
	config := filepath.Join(dir, "opencode.jsonc")
	terminal := filepath.Join(dir, "cli.json")
	source := []byte("{\n  // keep this comment\n  \"plugins\": [\"existing-plugin\",],\n  \"model\": \"provider/model\",\n}\n")
	if err := os.WriteFile(config, source, 0600); err != nil {
		t.Fatal(err)
	}
	sibling := filepath.Join(filepath.Dir(config), "opencode.json")
	unrelated := []byte(`{"plugins":["another-unrelated-plugin"]}`)
	if err := os.WriteFile(sibling, unrelated, 0600); err != nil {
		t.Fatal(err)
	}
	for i := range 2 {
		result, err := SyncOpenCodeReviews(db)
		if err != nil || len(result.Updated) != 2-2*i {
			t.Fatalf("run %d: %+v (%v)", i, result, err)
		}
	}
	for path, expected := range map[string][]byte{config: []byte(`"model": "provider/model"`), terminal: []byte(`"terminalFormSync":true`)} {
		data, err := os.ReadFile(path)
		if err != nil || !bytes.Contains(data, expected) || bytes.Count(data, []byte("review-opencode-owned-plugin")) != 1 {
			t.Fatalf("unexpected config %s: %s (%v)", path, data, err)
		}
		if path == config && (!bytes.Contains(data, []byte("// keep this comment")) || !bytes.Contains(data, []byte(`"existing-plugin"`))) {
			t.Fatal("unrelated configuration was changed")
		}
	}
	if _, err := os.Lstat(filepath.Dir(db)); !os.IsNotExist(err) {
		t.Fatalf("installation created state: %v", err)
	}
	if content, err := os.ReadFile(sibling); err != nil || !bytes.Equal(content, unrelated) {
		t.Fatalf("unchanged sibling settings: %s (%v)", content, err)
	}
	installed, err := os.ReadFile(config)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sibling, installed, 0600); err != nil {
		t.Fatal(err)
	}
	_, err = SyncOpenCodeReviews(db)
	requireReviewConfigConflict(t, err)
}

func TestSyncOpenCodeReviewsPreservesAnExistingManagedBinding(t *testing.T) {
	dir, db := reviewSyncProfile(t)
	terminal := filepath.Join(dir, "cli.json")
	binding := []byte(`{"plugins":[{"package":"/managed/review-opencode-owned-plugin","options":{"checkouts":["/managed/repo"],"terminalFormSync":true}}]}`)
	if err := os.WriteFile(terminal, binding, 0600); err != nil {
		t.Fatal(err)
	}
	_, err := SyncOpenCodeReviews(db)
	requireReviewConfigConflict(t, err)
	if data, err := os.ReadFile(terminal); err != nil || !bytes.Equal(data, binding) {
		t.Fatal("managed configuration changed")
	}
	for _, name := range []string{"opencode.jsonc", "tools-programmer-reviews"} {
		if _, err := os.Lstat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			t.Fatalf("wrote %s before conflict: %v", name, err)
		}
	}
}

func TestSyncOpenCodeReviewsRejectsManagedServerBindingInSiblingConfig(t *testing.T) {
	dir, db := reviewSyncProfile(t)
	sources := map[string][]byte{
		"opencode.jsonc": []byte("{ // unrelated settings\n\"plugins\":[]\n}\n"),
		"opencode.json":  []byte(`{"plugins":[{"package":"/managed/review-opencode-owned-plugin","options":{"project":"managed","checkout":"/managed/repo"}}]}`),
	}
	for file, content := range sources {
		if err := os.WriteFile(filepath.Join(dir, file), content, 0600); err != nil {
			t.Fatal(err)
		}
	}
	_, err := SyncOpenCodeReviews(db)
	requireReviewConfigConflict(t, err)
	for file, before := range sources {
		if data, err := os.ReadFile(filepath.Join(dir, file)); err != nil || !bytes.Equal(data, before) {
			t.Fatalf("modified %s before conflict: %v", file, err)
		}
	}
	for _, file := range []string{"cli.json", "tools-programmer-reviews"} {
		if _, err := os.Lstat(filepath.Join(dir, file)); !os.IsNotExist(err) {
			t.Fatalf("created %s before conflict: %v", file, err)
		}
	}
}

func TestSyncOpenCodeReviewsRefusesRenamedLocalReviewPackage(t *testing.T) {
	for _, kind := range []string{"absolute", "relative", "file URL"} {
		t.Run(kind, func(t *testing.T) {
			dir, db := reviewSyncProfile(t)
			plugin := filepath.Join(dir, "team review")
			if err := os.Mkdir(plugin, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(plugin, "package.json"), []byte(`{"name":"tools-programmer-review-opencode-owned"}`), 0600); err != nil {
				t.Fatal(err)
			}
			reference := plugin
			switch kind {
			case "relative":
				reference = "./team review"
			case "file URL":
				slashed := filepath.ToSlash(plugin)
				if filepath.VolumeName(plugin) != "" {
					slashed = "/" + slashed
				}
				reference = (&url.URL{Scheme: "file", Path: slashed}).String()
			}
			source, err := json.Marshal(map[string]any{"plugins": []any{map[string]any{
				"package": reference,
				"options": map[string]string{"checkout": dir, "project": "managed"},
			}}})
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(dir, "opencode.jsonc")
			if err := os.WriteFile(path, source, 0600); err != nil {
				t.Fatal(err)
			}
			_, err = SyncOpenCodeReviews(db)
			requireReviewConfigConflict(t, err)
			if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, source) {
				t.Fatalf("managed configuration changed: %v", err)
			}
			for _, name := range []string{"cli.json", "tools-programmer-reviews"} {
				if _, err := os.Lstat(filepath.Join(dir, name)); !os.IsNotExist(err) {
					t.Fatalf("created %s before conflict: %v", name, err)
				}
			}
		})
	}
}

func TestPublishReviewConfigsRestoresTerminalAfterServerWriteFails(t *testing.T) {
	requirePOSIXReviewProfile(t)
	for _, tc := range []struct {
		name     string
		original []byte
	}{
		{name: "new terminal config"},
		{name: "existing terminal config", original: []byte("{\"theme\":\"example\"}\n")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			terminal := filepath.Join(dir, "cli.json")
			if tc.original != nil {
				if err := os.WriteFile(terminal, tc.original, 0600); err != nil {
					t.Fatal(err)
				}
			}
			blocked := filepath.Join(dir, "not-a-directory")
			if err := os.WriteFile(blocked, []byte("untouched"), 0600); err != nil {
				t.Fatal(err)
			}
			server := filepath.Join(blocked, "opencode.jsonc")
			result := ReviewSyncResult{}
			err := publishReviewConfigs(&result, []reviewConfigEdit{
				{path: terminal, original: tc.original, update: []byte(`{"plugins":[]}`)},
				{path: server, update: []byte(`{"plugins":[]}`)},
			})
			var failure *core.Error
			if !errors.As(err, &failure) || failure.Code != "config_path" || len(result.Updated) != 0 {
				t.Fatalf("expected server path failure with no remaining changes: %+v, %v", result, err)
			}
			got, err := os.ReadFile(terminal)
			if tc.original == nil && !os.IsNotExist(err) {
				t.Fatalf("new terminal config was not removed: %v", err)
			}
			if tc.original != nil && (err != nil || !bytes.Equal(got, tc.original)) {
				t.Fatalf("terminal config was not restored: %q, %v", got, err)
			}
		})
	}
}

func TestReviewConfigUndoPreservesLaterEdits(t *testing.T) {
	requirePOSIXReviewProfile(t)
	path := filepath.Join(t.TempDir(), "cli.json")
	later := []byte(`{"theme":"changed"}`)
	if err := os.WriteFile(path, later, 0600); err != nil {
		t.Fatal(err)
	}
	edit := reviewConfigEdit{path: path, update: []byte(`{"plugins":[]}`)}
	requireReviewConfigConflict(t, edit.undo())
	if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, later) {
		t.Fatalf("later terminal edit changed: %q, %v", got, err)
	}
}
