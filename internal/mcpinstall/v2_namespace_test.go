package mcpinstall

import (
	"errors"
	"reflect"
	"testing"
)

func TestV2NamespaceOptions(t *testing.T) {
	const token = "0123456789abcdef0123456789abcdef"
	t.Run("missing namespace provisioned once without changing input", func(t *testing.T) {
		input := map[string]any{"binary": "/test/binary", "database": "/test/history.db"}
		before := map[string]any{"binary": "/test/binary", "database": "/test/history.db"}
		calls := 0
		generate := func() (string, error) { calls++; return token, nil }
		first, err := v2NamespaceOptions(input, generate)
		if err != nil || first["runtimeNamespace"] != token || !reflect.DeepEqual(input, before) {
			t.Fatalf("first provisioning: result=%v err=%v input=%v", first, err, input)
		}
		second, err := v2NamespaceOptions(first, generate)
		if err != nil || !reflect.DeepEqual(first, second) || calls != 1 {
			t.Fatalf("idempotence: result=%v err=%v calls=%d", second, err, calls)
		}
	})
	for _, value := range []any{nil, "", "short", "ABCDEF0123456789ABCDEF0123456789AB", 42} {
		t.Run("invalid existing value", func(t *testing.T) {
			input := map[string]any{"runtimeNamespace": value}
			_, err := v2NamespaceOptions(input, func() (string, error) { t.Fatal("must not regenerate"); return "", nil })
			if err == nil || !reflect.DeepEqual(input["runtimeNamespace"], value) {
				t.Fatal("invalid namespace must be rejected without replacement")
			}
		})
	}
	t.Run("generation failure preserves input", func(t *testing.T) {
		input := map[string]any{"binary": "/test/binary"}
		if _, err := v2NamespaceOptions(input, func() (string, error) { return "", errors.New("unavailable") }); err == nil {
			t.Fatal("expected unavailable generation")
		}
		if len(input) != 1 {
			t.Fatal("input modified")
		}
	})
	t.Run("production namespace format", func(t *testing.T) {
		token, err := newV2Namespace()
		if err != nil || !validV2Namespace(token) {
			t.Fatal("invalid generated namespace")
		}
	})
}
