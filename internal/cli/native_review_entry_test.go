package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestPrepareOpenCodeReviewReplacesOnlySelectedInstalledPlugin(t *testing.T) {
	root := t.TempDir()
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	input, output := filepath.Join(root, "active.jsonc"), filepath.Join(root, "candidate.jsonc")
	legacy := filepath.Join(root, "review-chat-shared-plugin")
	socket := filepath.Join(root, "review.sock")
	source := []byte(`{
  // Keep the existing OpenCode configuration.
  "plugins": [
    "unrelated",
    {"package":` + string(mustJSON(t, legacy)) + `,"options":{"socketPath":"/tmp/review.sock"}},
  ],
}`)
	if err := os.WriteFile(input, source, 0600); err != nil {
		t.Fatal(err)
	}
	args := []string{"integration", "prepare-review-opencode", input, output, root,
		legacy, root, "demo", "owner/repo", socket}
	var out bytes.Buffer
	if code := RunWithIO(context.Background(), args, nil, &out, io.Discard, nil); code != 0 {
		t.Fatalf("exit %d: %s", code, out.String())
	}
	got, err := os.ReadFile(output)
	if err != nil {
		t.Fatal(err)
	}
	for _, expected := range [][]byte{[]byte("// Keep the existing"), []byte(`"unrelated"`),
		[]byte("review-opencode-owned-plugin"), []byte(`"repository":"owner/repo"`), []byte(`"storageSocket":`)} {
		if !bytes.Contains(got, expected) {
			t.Errorf("candidate missing %s", expected)
		}
	}
	if bytes.Contains(got, []byte(legacy)) || bytes.Contains(got, []byte("socketPath")) || bytes.Contains(got, []byte(`"database"`)) {
		t.Fatal("candidate still routes to the old service")
	}
	active, err := os.ReadFile(input)
	if err != nil || !bytes.Equal(active, source) {
		t.Fatal("active configuration was changed")
	}
	if _, err := os.Stat(socket); !os.IsNotExist(err) {
		t.Fatal("preparation created a socket unexpectedly")
	}
	var reply struct{ Data struct{ Plugin string } }
	if err := json.Unmarshal(out.Bytes(), &reply); err != nil || reply.Data.Plugin == "" {
		t.Fatalf("missing staged plugin: %s", out.String())
	}
	for _, file := range []string{"index.mjs", "package.json", "../review-opencode-owned.mjs", "../review-chat-shared.mjs"} {
		if info, err := os.Stat(filepath.Join(reply.Data.Plugin, file)); err != nil || info.Mode().Perm() != 0600 {
			t.Errorf("missing private asset %s: %v", file, err)
		}
	}
	out.Reset()
	if code := RunWithIO(context.Background(), args, nil, &out, io.Discard, nil); code == 0 {
		t.Fatal("existing candidate was overwritten")
	}
	if after, err := os.ReadFile(output); err != nil || !bytes.Equal(after, got) {
		t.Fatal("existing candidate was not preserved")
	}
}

func mustJSON(t *testing.T, value any) []byte {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return encoded
}
