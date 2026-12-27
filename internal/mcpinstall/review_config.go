package mcpinstall

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"

	"github.com/tailscale/hujson"
	"tools-programmer/internal/core"
)

// PrepareSharedReviewConfig creates a private candidate without modifying the input.
func PrepareSharedReviewConfig(input, output, pkg, socket string) error {
	if !filepath.IsAbs(input) || !filepath.IsAbs(output) || filepath.Clean(output) != output {
		return core.Fail("invalid_input", "absolute input and output paths are required")
	}
	source, err := integrationRead(input, false)
	if err != nil {
		return err
	}
	executable, err := os.Executable()
	if err != nil {
		return core.Fail("integration_unavailable", "cannot resolve review MCP executable")
	}
	content, err := sharedReviewConfig(source, pkg, socket, executable)
	if err != nil {
		return err
	}
	return writeReviewConfigCandidate(output, content)
}

func writeReviewConfigCandidate(output string, content []byte) error {
	if err := checkPath(filepath.Dir(output), true, false); err != nil {
		return err
	}
	f, err := os.OpenFile(output, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return core.Fail("config_io", "could not exclusively create the review configuration candidate")
	}
	_, writeErr := f.Write(content)
	closeErr := f.Close()
	if writeErr != nil || closeErr != nil {
		_ = os.Remove(output)
		return core.Fail("config_io", "could not write the review configuration candidate")
	}
	return nil
}

// sharedReviewConfig builds an additive OpenCode V2 configuration candidate.
// It does not publish a plugin, read credentials, or change a running service.
func sharedReviewConfig(source []byte, pkg, socket, executable string) ([]byte, error) {
	for _, path := range []string{pkg, socket, executable} {
		if !filepath.IsAbs(path) || filepath.Clean(path) != path || strings.ContainsRune(path, 0) {
			return nil, core.Fail("invalid_input", "absolute clean plugin and socket paths are required")
		}
	}
	doc, err := parseConfig(source)
	if err != nil {
		return nil, err
	}
	members := doc.Value.(*hujson.Object).Members
	options := map[string]any{"socketPath": socket, "executable": executable}
	entry := map[string]any{"package": pkg, "options": options}
	encoded, _ := json.Marshal(entry)
	for _, member := range members {
		if member.Name.Value.(hujson.Literal).String() != "plugins" {
			continue
		}
		array, ok := member.Value.Value.(*hujson.Array)
		if !ok {
			return nil, core.Fail("config_invalid", "existing V2 plugins value must be an array")
		}
		matches := 0
		for _, elem := range array.Elements {
			elem = elem.Clone()
			elem.Standardize()
			var item any
			if err := json.Unmarshal(elem.Pack(), &item); err != nil {
				return nil, core.Fail("config_invalid", "invalid V2 plugin entry")
			}
			obj, _ := item.(map[string]any)
			p, _ := obj["package"].(string)
			literal, _ := item.(string)
			if p == pkg || literal == pkg {
				matches++
				if matches > 1 || !reflect.DeepEqual(obj, entry) {
					return nil, core.Fail("config_conflict", "shared review plugin is already configured differently")
				}
			}
		}
		if matches == 1 {
			return source, nil
		}
		at, prefix := member.Value.StartOffset+1, ""
		if n := len(array.Elements); n > 0 {
			at, prefix = array.Elements[n-1].EndOffset, ","
		}
		out := append([]byte{}, source[:at]...)
		out = append(out, prefix+"\n    "...)
		out = append(out, encoded...)
		out = append(out, source[at:]...)
		if _, err := parseConfig(out); err != nil {
			return nil, err
		}
		return out, nil
	}
	// Insert before suffix trivia so existing comments and trailing commas survive.
	at, prefix := doc.StartOffset+1, ""
	if n := len(members); n > 0 {
		at, prefix = members[n-1].Value.EndOffset, ","
	}
	out := append([]byte{}, source[:at]...)
	out = append(out, prefix+"\n  \"plugins\": ["...)
	out = append(out, encoded...)
	out = append(out, ']')
	out = append(out, source[at:]...)
	if _, err := parseConfig(out); err != nil {
		return nil, err
	}
	return out, nil
}
