package mcpinstall

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/tailscale/hujson"
	bundle "tools-programmer"
	"tools-programmer/internal/core"
)

var reviewRepository = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.-]+$`)

// PrepareOpenCodeReviewConfig stages an immutable plugin and replaces one
// explicitly named legacy entry in a new candidate. It never applies it.
func PrepareOpenCodeReviewConfig(input, output, staging, legacy, checkout, project, repository, socket string) (string, error) {
	for _, path := range []string{input, output, staging, legacy, checkout, socket} {
		if !filepath.IsAbs(path) || filepath.Clean(path) != path || strings.ContainsRune(path, 0) {
			return "", core.Fail("invalid_input", "expected clean absolute configuration, staging, plugin, checkout and socket paths")
		}
	}
	if filepath.Base(legacy) != "review-chat-shared-plugin" || strings.TrimSpace(project) == "" ||
		!reviewRepository.MatchString(repository) {
		return "", core.Fail("invalid_input", "expected the exact installed shared review package, project and OWNER/REPO")
	}
	source, err := integrationRead(input, false)
	if err != nil {
		return "", err
	}
	entryStart, entryEnd, err := installedReviewEntry(source, legacy)
	if err != nil {
		return "", err
	}
	if _, err := os.Lstat(output); !os.IsNotExist(err) {
		return "", core.Fail("config_io", "review configuration candidate already exists or is unavailable")
	}
	executable, err := os.Executable()
	if err != nil {
		return "", core.Fail("integration_unavailable", "cannot resolve Tools Programmer executable")
	}
	pkg, err := stageReviewPlugin(staging, bundle.OpenCodeReviewFiles, "opencode-review", "review-opencode-owned-plugin")
	if err != nil {
		return "", err
	}
	entry, err := json.Marshal(map[string]any{"package": pkg, "options": map[string]any{
		"checkout": checkout, "project": project, "repository": repository, "executable": executable, "storageSocket": socket,
		"installedEntry": true,
	}})
	if err != nil {
		return "", err
	}
	content := append(append(append([]byte{}, source[:entryStart]...), entry...), source[entryEnd:]...)
	if _, err := parseConfig(content); err != nil {
		return "", err
	}
	return pkg, writeReviewConfigCandidate(output, content)
}

func installedReviewEntry(source []byte, legacy string) (int, int, error) {
	doc, err := parseConfig(source)
	if err != nil {
		return 0, 0, err
	}
	start, end := -1, -1
	for _, member := range doc.Value.(*hujson.Object).Members {
		if member.Name.Value.(hujson.Literal).String() != "plugins" {
			continue
		}
		array, ok := member.Value.Value.(*hujson.Array)
		if !ok {
			return 0, 0, core.Fail("config_invalid", "existing V2 plugins value must be an array")
		}
		for _, elem := range array.Elements {
			plain := elem.Clone()
			plain.Standardize()
			var item any
			if err := json.Unmarshal(plain.Pack(), &item); err != nil {
				return 0, 0, core.Fail("config_invalid", "invalid V2 plugin entry")
			}
			if obj, ok := item.(map[string]any); ok {
				item = obj["package"]
			}
			pkg, _ := item.(string)
			switch filepath.Base(filepath.Clean(pkg)) {
			case "review-chat-shared-plugin", "review-opencode-owned-plugin":
				if pkg != legacy || start >= 0 {
					return 0, 0, core.Fail("config_conflict", "review plugin selection is ambiguous")
				}
				start, end = elem.StartOffset, elem.EndOffset
			}
		}
	}
	if start < 0 {
		return 0, 0, core.Fail("config_conflict", "selected installed review package is not in this configuration")
	}
	return start, end, nil
}
