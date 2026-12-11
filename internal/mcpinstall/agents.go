package mcpinstall

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"sort"

	"github.com/tailscale/hujson"
	bundle "tools-programmer"
	"tools-programmer/internal/core"
)

type AgentEntry struct {
	ID     string `json:"id"`
	Action string `json:"action"`
}

type AgentInstallResult struct {
	Pack        string       `json:"pack"`
	Version     string       `json:"version"`
	Destination string       `json:"destination"`
	Preview     bool         `json:"preview"`
	Changed     bool         `json:"changed"`
	Entries     []AgentEntry `json:"entries"`
}

type configEdit struct {
	start, end int
	value      []byte
}

func InstallAgents(name string, preview, allowReplace bool) (AgentInstallResult, error) {
	var manifest struct {
		Name, Version string
		Agents        map[string]json.RawMessage
	}
	if json.Unmarshal(bundle.ReviewPack(), &manifest) != nil || manifest.Version == "" || len(manifest.Agents) != 8 {
		return AgentInstallResult{}, core.Fail("agent_pack_invalid", "embedded review pack is invalid")
	}
	if name != manifest.Name {
		return AgentInstallResult{}, core.Fail("invalid_input", "unknown agent pack; available pack: v1fintech")
	}
	dir, err := userConfigDirectory()
	if err != nil {
		return AgentInstallResult{}, err
	}
	path := filepath.Join(dir, "opencode.json")
	r := AgentInstallResult{Pack: name, Version: manifest.Version, Destination: path, Preview: preview}
	if err := checkPath(path, false, false); err != nil {
		return r, err
	}
	// Do not write a shadow config if OpenCode could load a different global file.
	for _, other := range []string{"opencode.jsonc", "config.json"} {
		if _, err := os.Lstat(filepath.Join(dir, other)); !errors.Is(err, os.ErrNotExist) {
			if err != nil {
				return r, core.Fail("config_io", "cannot inspect alternate OpenCode configuration")
			}
			return r, core.Fail("config_conflict", "alternate global OpenCode configuration exists; leave it intact and resolve configuration selection explicitly")
		}
	}
	original, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return r, core.Fail("config_io", "cannot read OpenCode configuration")
	}
	source := original
	if source == nil {
		source = []byte("{}\n")
	}
	content, entries, err := planAgentEdits(source, manifest.Agents, allowReplace)
	r.Entries = entries
	if err != nil || preview || content == nil {
		return r, err
	}
	if err := replace(path, original, content); err != nil {
		return r, err
	}
	r.Changed = true
	return r, nil
}

func planAgentEdits(source []byte, definitions map[string]json.RawMessage, allowReplace bool) ([]byte, []AgentEntry, error) {
	document, err := parseConfig(source)
	if err != nil {
		return nil, nil, err
	}
	container := document
	exists := false
	var existing, legacy *hujson.Object
	for _, member := range document.Value.(*hujson.Object).Members {
		switch member.Name.Value.(hujson.Literal).String() {
		case "agents":
			exists, container = true, member.Value
			existing, _ = member.Value.Value.(*hujson.Object)
		case "agent":
			legacy, _ = member.Value.Value.(*hujson.Object)
		}
	}
	if exists && existing == nil {
		return nil, nil, core.Fail("config_invalid", "agents must be an object; no file was changed")
	}
	current := map[string]hujson.Value{}
	if existing != nil {
		for _, m := range existing.Members {
			current[m.Name.Value.(hujson.Literal).String()] = m.Value
		}
	}
	if legacy != nil {
		for _, m := range legacy.Members {
			if _, owned := definitions[m.Name.Value.(hujson.Literal).String()]; owned {
				return nil, nil, core.Fail("config_conflict", "pack ID exists in legacy agent configuration; no file was changed")
			}
		}
	}
	keys := make([]string, 0, len(definitions))
	for key := range definitions {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	var entries []AgentEntry
	var edits []configEdit
	fresh := map[string]json.RawMessage{}
	conflict := false
	for _, key := range keys {
		def := definitions[key]
		action := "add"
		if value, found := current[key]; found {
			copy := value.Clone()
			copy.Standardize()
			var a, b any
			_ = json.Unmarshal(copy.Pack(), &a)
			_ = json.Unmarshal(def, &b)
			switch {
			case reflect.DeepEqual(a, b):
				action = "unchanged"
			case allowReplace:
				action = "replace"
				edits = append(edits, configEdit{value.StartOffset, value.EndOffset, def})
			default:
				action, conflict = "conflict", true
			}
		} else {
			fresh[key] = def
		}
		entries = append(entries, AgentEntry{ID: key, Action: action})
	}
	if conflict {
		return nil, entries, core.Fail("config_conflict", "existing review agents differ; preview changes and pass --replace only to explicitly replace them")
	}
	if len(fresh) != 0 {
		object := container.Value.(*hujson.Object)
		at, prefix := container.StartOffset+1, ""
		if n := len(object.Members); n > 0 {
			at, prefix = object.Members[n-1].Value.EndOffset, ","
		}
		data, err := json.MarshalIndent(fresh, "  ", "  ")
		if err != nil {
			return nil, nil, err
		}
		if exists {
			data = data[1 : len(data)-1]
		} else {
			data = append([]byte("\n  \"agents\": "), data...)
			data = append(data, '\n')
		}
		edits = append(edits, configEdit{at, at, append([]byte(prefix), data...)})
	}
	if len(edits) == 0 {
		return nil, entries, nil
	}
	sort.SliceStable(edits, func(i, j int) bool { return edits[i].start > edits[j].start })
	content := append([]byte(nil), source...)
	for _, edit := range edits {
		content = slices.Concat(content[:edit.start], edit.value, content[edit.end:])
	}
	if _, err := parseConfig(content); err != nil {
		return nil, entries, err
	}
	return content, entries, nil
}
