package mcpinstall

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	bundle "tools-programmer"
	"tools-programmer/internal/core"
)

// StageSharedReviewPlugin stages only the embedded client plugin, never the
// system unit or credentials. root must already exist and be private.
func StageSharedReviewPlugin(root string) (string, error) {
	return stageReviewPlugin(root, bundle.SharedReviewFiles, "shared-review", "review-chat-shared-plugin")
}

func stageReviewPlugin(root string, assets embedReviewFiles, name, packageName string) (string, error) {
	if !filepath.IsAbs(root) || filepath.Clean(root) != root {
		return "", core.Fail("invalid_input", "expected an absolute clean staging directory")
	}
	if err := checkPath(root, true, false); err != nil {
		return "", err
	}
	info, err := os.Stat(root)
	if err != nil || info.Mode().Perm() != 0700 {
		return "", core.Fail("config_io", "staging directory must exist with mode 0700")
	}
	const prefix = "integrations/opencode/"
	files := map[string][]byte{}
	hash := sha256.New()
	err = fs.WalkDir(assets, strings.TrimSuffix(prefix, "/"), func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := assets.ReadFile(path)
		if err == nil {
			fmt.Fprintf(hash, "%s:%x\n", path, sha256.Sum256(b))
			files[strings.TrimPrefix(path, prefix)] = b
		}
		return err
	})
	if err != nil {
		return "", core.Fail("integration_unavailable", "embedded review plugin unavailable")
	}
	target := filepath.Join(root, fmt.Sprintf("%s-%x", name, hash.Sum(nil)))
	pkg := filepath.Join(target, packageName)
	if err := os.Mkdir(target, 0700); err != nil {
		if !os.IsExist(err) {
			return "", core.Fail("config_io", "could not create review plugin bundle")
		}
		for name, want := range files {
			path := filepath.Join(target, name)
			got, err := integrationRead(path, false)
			if err != nil || !bytes.Equal(got, want) {
				return "", integrationDrift()
			}
			info, err := os.Lstat(path)
			if err != nil || info.Mode().Perm() != 0600 {
				return "", integrationDrift()
			}
		}
		return pkg, nil
	}
	ok := false
	defer func() {
		if !ok {
			for name := range files {
				_ = os.Remove(filepath.Join(target, name))
			}
			_ = os.Remove(pkg)
			_ = os.Remove(target)
		}
	}()
	if err := os.Mkdir(pkg, 0700); err != nil {
		return "", core.Fail("config_io", "could not create review plugin package")
	}
	for name, b := range files {
		f, err := os.OpenFile(filepath.Join(target, name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return "", core.Fail("config_io", "could not create review plugin asset")
		}
		_, writeErr := f.Write(b)
		closeErr := f.Close()
		if writeErr != nil || closeErr != nil {
			return "", core.Fail("config_io", "could not write review plugin asset")
		}
	}
	ok = true
	return pkg, nil
}

type embedReviewFiles interface {
	fs.FS
	fs.ReadFileFS
}
