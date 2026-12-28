package mcpinstall

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"

	"github.com/tailscale/hujson"
)

type ReviewClientBinding struct {
	Checkout      string    `json:"checkout"`
	Project       string    `json:"project"`
	Repository    string    `json:"repository"`
	Executable    string    `json:"executable"`
	StorageSocket string    `json:"storageSocket"`
	GitHubCLI     ReviewCLI `json:"githubCLI"`
}

type ReviewCLI struct {
	Executable string `json:"executable"`
	Login      string `json:"login"`
	ConfigDir  string `json:"configDir,omitempty"`
}

func member(object hujson.Value, name string) *hujson.Value {
	o, ok := object.Value.(*hujson.Object)
	if !ok {
		return nil
	}
	for i := range o.Members {
		m := &o.Members[i]
		if m.Name.Value.(hujson.Literal).String() == name {
			return &m.Value
		}
	}
	return nil
}

func decodeMember(node *hujson.Value, dest any) error {
	if node == nil {
		return errors.New("missing review configuration field")
	}
	p := node.Clone()
	p.Standardize()
	return json.Unmarshal(p.Pack(), dest)
}

func reviewProjects(source []byte, pkg string) (*hujson.Value, error) {
	doc, err := parseConfig(source)
	if err != nil {
		return nil, err
	}
	plugins := member(doc, "plugins")
	if plugins == nil {
		return nil, errors.New("missing global OpenCode plugins")
	}
	array, ok := plugins.Value.(*hujson.Array)
	if !ok {
		return nil, errors.New("invalid global OpenCode plugins")
	}
	var found *hujson.Value
	for _, v := range array.Elements {
		var name string
		field := member(v, "package")
		if field == nil {
			field = &v
		}
		if decodeMember(field, &name) != nil {
			continue
		}
		base := filepath.Base(name)
		if name != pkg && base != "review-opencode-owned-plugin" && base != "review-chat-shared-plugin" {
			continue
		}
		if name != pkg || found != nil {
			return nil, errors.New("ambiguous installed review plugin")
		}
		options := member(v, "options")
		var installed bool
		if options == nil || decodeMember(member(*options, "installedEntry"), &installed) != nil || !installed {
			return nil, errors.New("expected an installed global review plugin")
		}
		found = member(*options, "projects")
		if found == nil {
			return nil, errors.New("expected a global review project list")
		}
		if _, ok := found.Value.(*hujson.Array); !ok {
			return nil, errors.New("invalid global review project list")
		}
		for _, key := range []string{"checkout", "project", "repository", "executable", "storageSocket", "githubCLI"} {
			if member(*options, key) != nil {
				return nil, errors.New("global and single-project options cannot be combined")
			}
		}
	}
	if found == nil {
		return nil, errors.New("pinned global review plugin not found")
	}
	return found, nil
}

func reviewProjectConflict(projects *hujson.Value, b ReviewClientBinding) (bool, error) {
	matched := false
	for _, node := range projects.Value.(*hujson.Array).Elements {
		var current ReviewClientBinding
		if err := decodeMember(&node, &current); err != nil {
			return false, errors.New("invalid existing review project binding")
		}
		if current == b && !matched {
			matched = true
			continue
		}
		if strings.EqualFold(current.Project, b.Project) || current.Checkout == b.Checkout ||
			strings.EqualFold(current.Repository, b.Repository) || current.StorageSocket == b.StorageSocket {
			return false, errors.New("existing review project conflicts with the approved binding")
		}
	}
	return matched, nil
}

// AppendReviewProject inserts only the new array item, preserving all existing
// JSONC bytes. It does not publish the resulting candidate.
func AppendReviewProject(source []byte, pkg string, b ReviewClientBinding) ([]byte, error) {
	node, err := reviewProjects(source, pkg)
	if err != nil {
		return nil, err
	}
	if found, err := reviewProjectConflict(node, b); err != nil || found {
		return nil, errors.New("review project already configured or conflicts")
	}
	item, err := json.Marshal(b)
	if err != nil {
		return nil, err
	}
	values := node.Value.(*hujson.Array).Elements
	pos := node.StartOffset + 1
	if len(values) > 0 {
		pos = values[len(values)-1].EndOffset
		item = append([]byte(","), item...)
	}
	next := append(append(append([]byte{}, source[:pos]...), item...), source[pos:]...)
	if err := VerifyReviewProject(next, pkg, b); err != nil {
		return nil, err
	}
	return next, nil
}

func VerifyReviewProject(source []byte, pkg string, b ReviewClientBinding) error {
	node, err := reviewProjects(source, pkg)
	if err != nil {
		return err
	}
	if found, err := reviewProjectConflict(node, b); err != nil || !found {
		return errors.New("exact OpenCode review project binding not found")
	}
	return nil
}
