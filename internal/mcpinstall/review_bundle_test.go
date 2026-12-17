package mcpinstall

import (
	"os"
	"path/filepath"
	"testing"
)

func TestStageSharedReviewPlugin(t *testing.T) {
	root := t.TempDir()
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	pkg, err := StageSharedReviewPlugin(root)
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{filepath.Join(pkg, "index.mjs"), filepath.Join(pkg, "package.json"), filepath.Join(pkg, "..", "review-chat-mcp.mjs"), filepath.Join(pkg, "..", "review-chat-shared.mjs")} {
		if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0600 {
			t.Fatalf("asset not private or absent: %s: %v", path, err)
		}
	}
	if again, err := StageSharedReviewPlugin(root); err != nil || again != pkg {
		t.Fatalf("repeat: %s %v", again, err)
	}
	index := filepath.Join(pkg, "index.mjs")
	if err := os.WriteFile(index, []byte("modified"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := StageSharedReviewPlugin(root); err == nil {
		t.Fatal("modified bundle accepted")
	}
	if b, err := os.ReadFile(index); err != nil || string(b) != "modified" {
		t.Fatalf("modified bundle was not preserved: %v", err)
	}
}
