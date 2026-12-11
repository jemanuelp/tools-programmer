package mcpinstall

import (
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func agentConfig(t *testing.T) string {
	t.Helper()
	t.Setenv("OPENCODE_CONFIG_DIR", filepath.Join(t.TempDir(), "non-global"))
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	return filepath.Join(os.Getenv("XDG_CONFIG_HOME"), "opencode", "opencode.json")
}

func writeAgentConfig(t *testing.T, path, data string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
}

func assertAgentConfig(t *testing.T, path string, want []byte) {
	t.Helper()
	got, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("unexpected config change: %v", err)
	}
}

func TestAgentInstallPreviewCreationAndIdempotence(t *testing.T) {
	path := agentConfig(t)
	preview, err := InstallAgents("v1fintech", true, false)
	if err != nil || preview.Destination != path || preview.Version == "" || len(preview.Entries) != 8 || preview.Changed {
		t.Fatalf("preview = %+v, %v", preview, err)
	}
	if _, err := os.Stat(filepath.Dir(path)); !os.IsNotExist(err) {
		t.Fatalf("preview performed writes: %v", err)
	}
	created, err := InstallAgents("v1fintech", false, false)
	if err != nil || !created.Changed || len(created.Entries) != 8 {
		t.Fatalf("install = %+v, %v", created, err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	second, err := InstallAgents("v1fintech", false, false)
	if err != nil || second.Changed {
		t.Fatalf("reinstall = %+v, %v", second, err)
	}
	assertAgentConfig(t, path, data)
}

func TestAgentInstallConflictAndExplicitReplacePreserveUnrelatedBytes(t *testing.T) {
	path := agentConfig(t)
	original := "{\n  // Keep this comment\n  \"agents\": {\"review/risk\": {\"description\":\"custom\"}, \"custom\": {\"mode\":\"primary\"}},\n  \"agent\": {\"old\": {\"mode\":\"subagent\"}},\n  \"number\": 9007199254740993,\n}\n"
	writeAgentConfig(t, path, original)
	for _, preview := range []bool{true, false} {
		r, err := InstallAgents("v1fintech", preview, false)
		if err == nil || r.Changed || len(r.Entries) != 8 {
			t.Fatalf("conflict = %+v, %v", r, err)
		}
		assertAgentConfig(t, path, []byte(original))
	}
	r, err := InstallAgents("v1fintech", false, true)
	if err != nil || !r.Changed {
		t.Fatalf("replace = %+v, %v", r, err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, needle := range []string{"// Keep this comment", `"custom": {"mode":"primary"}`, `"agent": {"old": {"mode":"subagent"}}`, `"number": 9007199254740993`} {
		if !strings.Contains(string(data), needle) {
			t.Errorf("missing original bytes: %s", needle)
		}
	}
}

func TestAgentInstallLeavesInvalidOrShadowedFileIntact(t *testing.T) {
	for _, original := range []string{`{"agents":[]}`, `{"agents":{},"agents":{}}`, `{"agents":`, `{"agent":{"review/risk":{}}}`} {
		path := agentConfig(t)
		writeAgentConfig(t, path, original)
		if _, err := InstallAgents("v1fintech", false, true); err == nil {
			t.Errorf("accepted %s", original)
		}
		assertAgentConfig(t, path, []byte(original))
	}
	path := agentConfig(t)
	writeAgentConfig(t, path, "{}")
	writeAgentConfig(t, path+"c", "{}")
	if _, err := InstallAgents("v1fintech", false, true); err == nil {
		t.Fatal("overrode an alternate config")
	}
	assertAgentConfig(t, path, []byte("{}"))
	assertAgentConfig(t, path+"c", []byte("{}"))
}

func TestAgentConfigReplaceRefusesConcurrentChange(t *testing.T) {
	path := agentConfig(t)
	writeAgentConfig(t, path, `{"changed":true}`)
	if err := replace(path, []byte("{}"), []byte(`{"new":true}`)); err == nil {
		t.Fatal("unexpected write")
	}
	assertAgentConfig(t, path, []byte(`{"changed":true}`))
}

func TestAgentInstallWriteFailurePreservesFile(t *testing.T) {
	if os.Geteuid() == 0 || runtime.GOOS == "windows" {
		t.Skip("requires POSIX directory write permission enforcement")
	}
	path := agentConfig(t)
	writeAgentConfig(t, path, "{}")
	dir := filepath.Dir(path)
	if err := os.Chmod(dir, 0500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0700) })
	if _, err := InstallAgents("v1fintech", false, false); err == nil {
		t.Fatal("unexpected write")
	}
	assertAgentConfig(t, path, []byte("{}"))
}
