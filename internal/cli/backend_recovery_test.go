//go:build linux

package cli

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBackendRecoveryRefusesReplacementWithMatchingBytes(t *testing.T) {
	root := t.TempDir()
	state := filepath.Join(root, "migration")
	if err := os.Mkdir(state, 0700); err != nil {
		t.Fatal(err)
	}
	var fingerprints [3][32]byte
	for i, name := range []string{"unit", "drop", "backend.env"} {
		data := []byte(name)
		fingerprints[i] = sha256.Sum256(data)
		if err := writeBackendFile(filepath.Join(state, name), data); err != nil {
			t.Fatal(err)
		}
	}
	manifest, err := json.Marshal(fingerprints)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeBackendFile(filepath.Join(state, "manifest.json"), manifest); err != nil {
		t.Fatal(err)
	}
	unit, drop := filepath.Join(root, "stable.service"), filepath.Join(root, "drop.conf")
	if err := writeBackendFile(drop, []byte("drop")); err != nil {
		t.Fatal(err)
	}
	p := backendPreview{Destinations: []string{unit, drop, state}}
	rt := backendRuntime{control: func(context.Context, ...string) error {
		t.Fatal("unowned service file must block recovery before service changes")
		return nil
	}}
	if err := uninstallBackend(context.Background(), p, rt); err == nil || !strings.Contains(err.Error(), "unowned or modified") {
		t.Fatalf("unexpected ownership result: %v", err)
	}
	if body, err := os.ReadFile(drop); err != nil || string(body) != "drop" {
		t.Fatalf("replacement file was not preserved: %q, %v", body, err)
	}
}
