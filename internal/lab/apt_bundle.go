package lab

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
)

const aptBundleSHA256 = "ceb66b932db4c903b849c3c269a36e6d61be499f283833686e1d8f6df34098d7"
const maxAPTBundleBytes = 32 << 20

var errAPTBundle = errors.New("invalid pinned APT bundle")

// stageAPTBundle copies only authenticated bytes into their own build context.
// The archive must not be part of the source snapshot.
func stageAPTBundle(root, input, outputDir, expected string) error {
	root, err := filepath.Abs(root)
	if err != nil {
		return errAPTBundle
	}
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		return errAPTBundle
	}
	input, err = filepath.Abs(input)
	if err != nil {
		return errAPTBundle
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(input))
	if err != nil {
		return errAPTBundle
	}
	input = filepath.Join(parent, filepath.Base(input))
	rel, err := filepath.Rel(root, input)
	if err != nil || filepath.IsLocal(rel) {
		return errAPTBundle
	}
	initial, err := os.Lstat(input)
	if err != nil || !initial.Mode().IsRegular() || initial.Size() > maxAPTBundleBytes {
		return errAPTBundle
	}
	f, err := os.Open(input)
	if err != nil {
		return errAPTBundle
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(initial, opened) {
		return errAPTBundle
	}
	data, err := io.ReadAll(io.LimitReader(f, maxAPTBundleBytes+1))
	if err != nil || len(data) > maxAPTBundleBytes {
		return errAPTBundle
	}
	hash := sha256.Sum256(data)
	if hex.EncodeToString(hash[:]) != expected {
		return errAPTBundle
	}
	return os.WriteFile(filepath.Join(outputDir, "snapshot.tar.gz"), data, 0600)
}

func prepareBuildArgs(image, source, bundleDir string) []string {
	args := []string{"build", "--progress=plain", "--platform=linux/amd64", "--tag", image, "--file", filepath.Join(source, "lab", "Dockerfile")}
	if bundleDir != "" {
		args = append(args, "--build-context", "lab-apt-bundle="+bundleDir, "--build-arg", "LAB_APT_STAGE=lab-apt-offline")
	}
	return append(args, source)
}
