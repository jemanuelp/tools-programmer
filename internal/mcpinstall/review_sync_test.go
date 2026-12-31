package mcpinstall

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"tools-programmer/internal/core"
)

func reviewSyncProfile(t *testing.T) (string, string) {
	t.Helper()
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
