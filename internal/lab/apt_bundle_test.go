package lab

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestStageAPTBundleOnlyCopiesPinnedBytes(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name        string
		inSource    bool
		payload     string
		wantInvalid bool
	}{
		{name: "verified artifact", payload: "pinned artifact"},
		{name: "unexpected digest", payload: "different bytes", wantInvalid: true},
		{name: "artifact inside source tree", inSource: true, payload: "pinned artifact", wantInvalid: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root, build := t.TempDir(), t.TempDir()
			inputDir := t.TempDir()
			if tc.inSource {
				inputDir = root
			}
			input := filepath.Join(inputDir, "artifact.tar.gz")
			if err := os.WriteFile(input, []byte(tc.payload), 0600); err != nil {
				t.Fatal(err)
			}
			err := stageAPTBundle(root, input, build, fmt.Sprintf("%x", sha256.Sum256([]byte("pinned artifact"))))
			blob, readErr := os.ReadFile(filepath.Join(build, "snapshot.tar.gz"))
			if tc.wantInvalid {
				if !errors.Is(err, errAPTBundle) || !errors.Is(readErr, os.ErrNotExist) {
					t.Fatalf("invalid bundle: err=%v, file read error=%v", err, readErr)
				}
				return
			}
			if err != nil || readErr != nil || string(blob) != tc.payload {
				t.Fatalf("verified bundle: err=%v, read error=%v, content=%q", err, readErr, blob)
			}
		})
	}
}

func TestPrepareAPTCtxIsOptIn(t *testing.T) {
	t.Parallel()
	base := prepareBuildArgs("fixture-image", "/fixture/source", "")
	if slices.Contains(base, "--build-context") || slices.Contains(base, "--build-arg") {
		t.Fatalf("default prepare changed: %v", base)
	}
	offline := prepareBuildArgs("fixture-image", "/fixture/source", "/fixture/bundle")
	if !slices.Contains(offline, "lab-apt-bundle=/fixture/bundle") ||
		!slices.Contains(offline, "LAB_APT_STAGE=lab-apt-offline") ||
		offline[len(offline)-1] != "/fixture/source" {
		t.Fatalf("explicit bundle args: %v", offline)
	}
}
