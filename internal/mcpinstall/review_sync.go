package mcpinstall

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"

	"github.com/tailscale/hujson"
	bundle "tools-programmer"
	"tools-programmer/internal/core"
)

const reviewPackage = "review-opencode-owned-plugin"

type ReviewSyncResult struct {
	Package  string   `json:"package"`
	Database string   `json:"database"`
	Updated  []string `json:"updated"`
}

type reviewConfigEdit struct {
	path             string
	original, update []byte
}

// SyncOpenCodeReviews installs only the user-scoped review integration, not
// OpenCode itself, the database, or any managed review service.
func SyncOpenCodeReviews(database string) (ReviewSyncResult, error) {
	return syncOpenCodeReviews(database, runtime.GOOS)
}

func syncOpenCodeReviews(database, platform string) (ReviewSyncResult, error) {
	r := ReviewSyncResult{Database: database, Updated: []string{}}
	// Staging and rollback rely on POSIX permission checks. Windows
	// permission bits do not describe the ACLs that protect these files.
	if platform == "windows" {
		return r, core.Fail("unsupported_platform", "automatic OpenCode V2 review setup is not supported on Windows; use a supported non-Windows environment. No review configuration was changed")
	}
	for _, variable := range []string{"OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCODE_CLI_CONFIG_CONTENT"} {
		if os.Getenv(variable) != "" {
			return r, core.Fail("config_manual", "run setup without "+variable+" or use a separate OpenCode profile; no review configuration was changed")
		}
	}
	serverDir, err := configDirectory()
	if err != nil {
		return r, err
	}
	terminalDir, err := userConfigDirectory()
	if err != nil {
		return r, err
	}
	executable, err := os.Executable()
	if err != nil || !filepath.IsAbs(executable) {
		return r, core.Fail("integration_unavailable", "cannot resolve the installed Tools Programmer executable")
	}
	root := filepath.Join(serverDir, "tools-programmer-reviews")
	type edit struct {
		path    string
		source  []byte
		options map[string]any
	}
	edits := []edit{
		{options: map[string]any{"discoverProjects": true, "discoveredReviewStorage": map[string]any{"executable": executable, "db": database}}},
		{options: map[string]any{"discoverProjects": true, "terminalFormSync": true}},
	}
	for i, choices := range [][]string{
		{filepath.Join(serverDir, "opencode.jsonc"), filepath.Join(serverDir, "opencode.json"), filepath.Join(serverDir, "config.json")},
		{filepath.Join(terminalDir, "cli.json"), filepath.Join(terminalDir, "tui.json")},
	} {
		e := &edits[i]
		e.path = choices[0]
		for _, path := range choices {
			if _, err := os.Lstat(path); err == nil {
				if filepath.Base(path) == "config.json" || filepath.Base(path) == "tui.json" {
					return r, core.Fail("config_manual", "open the profile with OpenCode V2 to migrate legacy settings before installing reviews")
				}
				e.path = path
				break
			} else if !errors.Is(err, os.ErrNotExist) {
				return r, core.Fail("config_io", "cannot inspect OpenCode review configuration")
			}
		}
		e.source, err = integrationRead(e.path, true)
		if err != nil {
			return r, err
		}
		// OpenCode can load both modern server files. Check the sibling even
		// though it is not the destination for this install.
		if i == 0 {
			for _, path := range choices[:2] {
				if path == e.path {
					continue
				}
				source, err := integrationRead(path, true)
				if err != nil {
					return r, err
				}
				if source != nil {
					if _, err := reviewConfig(source, path, root, "", e.options, false); err != nil {
						return r, err
					}
				}
			}
		}
		// Preflight both destinations before staging or publishing either file.
		if _, err = reviewConfig(e.source, e.path, root, filepath.Join(root, reviewPackage), e.options, true); err != nil {
			return r, err
		}
	}
	if err := checkPath(root, true, true); err != nil {
		return r, err
	}
	r.Package, err = stageReviewPlugin(root, bundle.OpenCodeReviewFiles, "opencode-review", reviewPackage)
	if err != nil {
		return r, err
	}
	// Publish terminal first so a new server entry never precedes its selector.
	var writes []reviewConfigEdit
	for _, i := range []int{1, 0} {
		e := edits[i]
		content, err := reviewConfig(e.source, e.path, root, r.Package, e.options, true)
		if err != nil {
			return r, err
		}
		if bytes.Equal(content, e.source) {
			continue
		}
		writes = append(writes, reviewConfigEdit{path: e.path, original: e.source, update: content})
	}
	err = publishReviewConfigs(&r, writes)
	return r, err
}

func publishReviewConfigs(result *ReviewSyncResult, writes []reviewConfigEdit) error {
	for i, edit := range writes {
		if err := replace(edit.path, edit.original, edit.update); err != nil {
			if i == 0 {
				return err
			}
			// There are at most two writes, with the terminal first. Restore
			// it only if it still contains the bytes written by this install.
			if undoErr := writes[0].undo(); undoErr != nil {
				return core.Fail("config_partial", "server configuration was not installed and terminal configuration could not be restored safely; inspect cli.json before retrying ("+err.Error()+"; "+undoErr.Error()+")")
			}
			result.Updated = result.Updated[:0]
			return err
		}
		result.Updated = append(result.Updated, edit.path)
	}
	return nil
}

func (edit reviewConfigEdit) undo() error {
	if edit.original != nil {
		return replace(edit.path, edit.update, edit.original)
	}
	if err := checkPath(edit.path, false, false); err != nil {
		return err
	}
	dir, err := os.OpenRoot(filepath.Dir(edit.path))
	if err != nil {
		return core.Fail("config_io", "cannot open terminal configuration directory")
	}
	defer dir.Close()
	name := filepath.Base(edit.path)
	info, err := dir.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 {
		return core.Fail("config_conflict", "terminal configuration changed during installation")
	}
	current, err := dir.ReadFile(name)
	if err != nil || !bytes.Equal(current, edit.update) {
		return core.Fail("config_conflict", "terminal configuration changed during installation")
	}
	if err := dir.Remove(name); err != nil && !errors.Is(err, os.ErrNotExist) {
		return core.Fail("config_io", "cannot remove the new terminal configuration")
	}
	return nil
}

func reviewConfig(source []byte, configPath, root, pkg string, options map[string]any, allowExisting bool) ([]byte, error) {
	if source == nil {
		source = []byte("{}\n")
	}
	doc, err := parseConfig(source)
	if err != nil {
		return nil, err
	}
	entry, err := json.Marshal(map[string]any{"package": pkg, "options": options})
	if err != nil {
		return nil, err
	}
	obj := doc.Value.(*hujson.Object)
	at, prefix := doc.StartOffset+1, ""
	if n := len(obj.Members); n > 0 {
		at, prefix = obj.Members[n-1].Value.EndOffset, ","
	}
	for _, member := range obj.Members {
		if member.Name.Value.(hujson.Literal).String() == "plugin" {
			return nil, core.Fail("config_manual", "legacy plugin configuration requires migration to OpenCode V2")
		}
	}
	for _, member := range obj.Members {
		if member.Name.Value.(hujson.Literal).String() != "plugins" {
			continue
		}
		array, ok := member.Value.Value.(*hujson.Array)
		if !ok {
			return nil, core.Fail("config_invalid", "OpenCode plugins must be an array")
		}
		start, end := -1, -1
		existing := ""
		for _, elem := range array.Elements {
			plain := elem.Clone()
			plain.Standardize()
			var value any
			if err := json.Unmarshal(plain.Pack(), &value); err != nil {
				return nil, err
			}
			name, _ := value.(string)
			fields, object := value.(map[string]any)
			if object {
				name, _ = fields["package"].(string)
			}
			switch {
			case filepath.Base(filepath.Clean(name)) == reviewPackage,
				filepath.Base(filepath.Clean(name)) == "review-chat-shared-plugin",
				strings.HasPrefix(name, "tools-programmer-review-"),
				isLocalReviewPackage(name, configPath):
				dir := filepath.Dir(name)
				digest, versioned := strings.CutPrefix(filepath.Base(dir), "opencode-review-")
				if !allowExisting || start >= 0 || filepath.Dir(dir) != root || !versioned || !digestPattern.MatchString(digest) ||
					filepath.Base(name) != reviewPackage || len(fields) != 2 || !reflect.DeepEqual(fields["options"], options) {
					return nil, core.Fail("config_conflict", "existing Tools Programmer review binding or options were preserved; use a separate OpenCode profile or reconcile the entries explicitly")
				}
				start, end = elem.StartOffset, elem.EndOffset
				existing = name
			}
		}
		if start >= 0 {
			if existing == pkg {
				return source, nil
			}
			return spliceReviewConfig(source, start, end, entry)
		}
		at, prefix = member.Value.StartOffset+1, ""
		if n := len(array.Elements); n > 0 {
			at, prefix = array.Elements[n-1].EndOffset, ","
		}
		return spliceReviewConfig(source, at, at, append([]byte(prefix+"\n    "), entry...))
	}
	return spliceReviewConfig(source, at, at, []byte(prefix+"\n  \"plugins\": ["+string(entry)+"]"))
}

func isLocalReviewPackage(reference, configPath string) bool {
	path := reference
	if uri, err := url.Parse(reference); err == nil && uri.Scheme == "file" {
		if uri.Opaque != "" || uri.User != nil || (uri.Host != "" && !strings.EqualFold(uri.Host, "localhost")) {
			return false
		}
		path = filepath.FromSlash(uri.Path)
		if drivePath, ok := strings.CutPrefix(path, string(filepath.Separator)); ok && filepath.VolumeName(drivePath) != "" {
			path = drivePath
		}
	}
	if !filepath.IsAbs(path) {
		slashed := filepath.ToSlash(path)
		if !strings.HasPrefix(slashed, "./") && !strings.HasPrefix(slashed, "../") {
			return false // A package specifier is not a local directory.
		}
		path = filepath.Join(filepath.Dir(configPath), path)
	}
	// Identify renamed local copies without importing their modules or
	// resolving an npm package. Manifests are untrusted and bounded.
	const maxManifest = 1 << 20
	manifest := filepath.Join(path, "package.json")
	info, err := os.Stat(manifest)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxManifest {
		return false
	}
	file, err := os.Open(manifest)
	if err != nil {
		return false
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, maxManifest+1))
	var metadata struct{ Name string }
	if err != nil || len(raw) > maxManifest || json.Unmarshal(raw, &metadata) != nil {
		return false
	}
	return metadata.Name == "tools-programmer-review-opencode-owned" || metadata.Name == "tools-programmer-review-chat-shared"
}

func spliceReviewConfig(source []byte, start, end int, entry []byte) ([]byte, error) {
	out := append(append(append([]byte{}, source[:start]...), entry...), source[end:]...)
	_, err := parseConfig(out)
	return out, err
}
