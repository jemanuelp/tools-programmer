package mcpinstall

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"testing"
)

// S9: malformed persisted/generated namespaces cannot modify existing options.
func TestIndependentV2Namespace(t *testing.T) {
	const token = "0123456789abcdef0123456789abcdef"
	digest := func(input map[string]any) [32]byte {
		raw, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		return sha256.Sum256(raw)
	}
	for _, suffix := range []string{"\n", "\r", "\r\n", "\u2028", "\u2029"} {
		input := map[string]any{"runtimeNamespace": token + suffix, "unrelated": "keep"}
		before := digest(input)
		result, err := v2NamespaceOptions(input, func() (string, error) {
			t.Fatal("regenerated existing namespace")
			return token, nil
		})
		if result != nil || err == nil || err.Error() != "existing tracking namespace requires explicit resolution" || digest(input) != before {
			t.Fatalf("rejected existing: result=%v err=%v", result, err)
		}
	}
	for _, tc := range []struct {
		value   string
		err     error
		message string
	}{
		{"short", nil, "generated tracking namespace is invalid"},
		{token + "\n", nil, "generated tracking namespace is invalid"},
		{"", errors.New("private detail"), "tracking namespace generation unavailable"},
	} {
		input := map[string]any{"unrelated": "keep"}
		before := digest(input)
		result, err := v2NamespaceOptions(input, func() (string, error) { return tc.value, tc.err })
		if result != nil || err == nil || err.Error() != tc.message || digest(input) != before {
			t.Fatalf("rejected generation: result=%v err=%v", result, err)
		}
	}
	input := map[string]any{"runtimeNamespace": token}
	before := digest(input)
	result, err := v2NamespaceOptions(input, func() (string, error) {
		t.Fatal("regenerated stable namespace")
		return "", nil
	})
	if err != nil || result["runtimeNamespace"] != token || digest(input) != before {
		t.Fatalf("preservation: %v %v", result, err)
	}
	result["runtimeNamespace"] = "changed"
	if digest(input) != before {
		t.Fatal("returned options alias input")
	}
}
