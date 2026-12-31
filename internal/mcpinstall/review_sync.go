package mcpinstall

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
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

// SyncOpenCodeReviews installs only the user-scoped review integration, not
// OpenCode itself, the database, or any managed review service.
func SyncOpenCodeReviews(database string) (ReviewSyncResult, error) {
	r := ReviewSyncResult{Database: database, Updated: []string{}}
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
					if _, err := reviewConfig(source, root, "", e.options, false); err != nil {
						return r, err
					}
				}
			}
		}
		// Preflight both destinations before staging or publishing either file.
		if _, err = reviewConfig(e.source, root, filepath.Join(root, reviewPackage), e.options, true); err != nil {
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
	for _, i := range []int{1, 0} {
		e := edits[i]
		content, err := reviewConfig(e.source, root, r.Package, e.options, true)
		if err != nil {
			return r, err
		}
		if bytes.Equal(content, e.source) {
			continue
		}
		if err := replace(e.path, e.source, content); err != nil {
			return r, err
		}
		r.Updated = append(r.Updated, e.path)
	}
	return r, nil
}

func reviewConfig(source []byte, root, pkg string, options map[string]any, allowExisting bool) ([]byte, error) {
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
				strings.HasPrefix(name, "tools-programmer-review-"):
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

func spliceReviewConfig(source []byte, start, end int, entry []byte) ([]byte, error) {
	out := append(append(append([]byte{}, source[:start]...), entry...), source[end:]...)
	_, err := parseConfig(out)
	return out, err
}
