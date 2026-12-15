package mcpinstall

import (
	"context"
	"os/exec"
	"strings"
	"time"

	"tools-programmer/internal/core"
)

// StartSharedReviewService enables only a previously provisioned system unit.
// It does not provision credentials or modify OpenCode configuration.
func StartSharedReviewService(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	return startSharedReviewService(func(args ...string) (string, error) {
		out, err := exec.CommandContext(ctx, "/usr/bin/systemctl", args...).Output()
		return strings.TrimSpace(string(out)), err
	})
}

func startSharedReviewService(run func(...string) (string, error)) error {
	const unit = "tools-review.service"
	for _, check := range []struct{ property, expected string }{
		{"LoadState", "loaded"}, {"User", "tools-review"},
	} {
		got, err := run("show", unit, "-p", check.property, "--value")
		if err != nil || got != check.expected {
			return core.Fail("review_service_unavailable", "expected a provisioned tools-review system unit; no change requested")
		}
	}
	if _, err := run("enable", "--now", unit); err != nil {
		return core.Fail("review_service_unverified", "could not confirm enable/start; inspect service state before retrying")
	}
	for _, check := range []struct{ property, expected string }{
		{"UnitFileState", "enabled"}, {"ActiveState", "active"},
	} {
		got, err := run("show", unit, "-p", check.property, "--value")
		if err != nil || got != check.expected {
			return core.Fail("review_service_unverified", "could not confirm service enabled and active; inspect service state before retrying")
		}
	}
	return nil
}
