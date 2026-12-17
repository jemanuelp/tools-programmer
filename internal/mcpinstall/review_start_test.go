package mcpinstall

import (
	"reflect"
	"strings"
	"testing"
)

func TestStartSharedReviewService(t *testing.T) {
	for _, provisioned := range []bool{false, true} {
		var calls []string
		err := startSharedReviewService(func(args ...string) (string, error) {
			calls = append(calls, strings.Join(args, " "))
			if args[0] == "enable" {
				return "", nil
			}
			if !provisioned {
				return "not-found", nil
			}
			return map[string]string{"LoadState": "loaded", "User": "tools-review", "UnitFileState": "enabled", "ActiveState": "active"}[args[3]], nil
		})
		want := []string{"show tools-review.service -p LoadState --value"}
		if provisioned {
			want = append(want, "show tools-review.service -p User --value", "enable --now tools-review.service",
				"show tools-review.service -p UnitFileState --value", "show tools-review.service -p ActiveState --value")
		}
		if (err == nil) != provisioned || !reflect.DeepEqual(calls, want) {
			t.Fatalf("provisioned=%t calls=%v error=%v", provisioned, calls, err)
		}
	}
}
