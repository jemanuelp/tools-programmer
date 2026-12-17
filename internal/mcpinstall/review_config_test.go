package mcpinstall

import (
	"bytes"
	"path/filepath"
	"regexp"
	"testing"
)

func TestSharedReviewConfigCreatesMissingPluginsArray(t *testing.T) {
	dir := t.TempDir()
	pkg, socket, executable := filepath.Join(dir, "plugin"), filepath.Join(dir, "chat.sock"), filepath.Join(dir, "tools-programmer")
	for _, tc := range []struct {
		name, source string
		invalid      bool
	}{
		{name: "empty object", source: "{}"},
		{name: "comments and trailing comma", source: "{\n // keep me\n \"permission\": {\"*\":\"ask\"},\n}\n// suffix"},
		{name: "existing non-array", source: `{"plugins":{}}`, invalid: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out, err := sharedReviewConfig([]byte(tc.source), pkg, socket, executable)
			if tc.invalid {
				if err == nil || out != nil {
					t.Fatalf("expected conflict with existing plugins value: %s, %v", out, err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			addition := regexp.MustCompile(",?\n  \"plugins\": \\[\\{[^\\n]+\\}\\]")
			if !addition.Match(out) || !bytes.Equal(addition.ReplaceAll(out, nil), []byte(tc.source)) {
				t.Fatalf("unexpected JSONC mutation: %s", out)
			}
			again, err := sharedReviewConfig(out, pkg, socket, executable)
			if err != nil || !bytes.Equal(again, out) {
				t.Fatalf("repeat did not preserve output: %v", err)
			}
		})
	}
}

func TestSharedReviewConfigAddsOnlyOwnedEntry(t *testing.T) {
	dir := t.TempDir()
	pkg, socket := filepath.Join(dir, "review-plugin"), filepath.Join(dir, "chat.sock")
	executable := filepath.Join(dir, "tools-programmer")
	source := []byte("{\n // Keep the user's settings.\n \"plugins\": [{\"package\":\"custom-plugin\"},],\n \"agent\": {\"custom\": {}},\n \"mcp\": {\"example\": {}},\n}\n")
	out, err := sharedReviewConfig(source, pkg, socket, executable)
	if err != nil {
		t.Fatal(err)
	}
	for _, fragment := range [][]byte{[]byte("// Keep the user's settings."), []byte(`{"package":"custom-plugin"}`), []byte(`"agent": {"custom": {}}`), []byte(`"mcp": {"example": {}}`)} {
		if !bytes.Contains(out, fragment) {
			t.Fatalf("lost configuration fragment %s", fragment)
		}
	}
	if !bytes.Contains(out, []byte(pkg)) || !bytes.Contains(out, []byte(socket)) {
		t.Fatal("shared review entry missing")
	}
	again, err := sharedReviewConfig(out, pkg, socket, executable)
	if err != nil || !bytes.Equal(again, out) {
		t.Fatalf("repeat must preserve bytes: %v", err)
	}
	if _, err := sharedReviewConfig(out, pkg, filepath.Join(dir, "other.sock"), executable); err == nil {
		t.Fatal("overwriting plugin options must be refused")
	}
}
