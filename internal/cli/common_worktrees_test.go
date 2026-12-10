package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"tools-programmer/internal/store"
)

const removeRepositoryBinding = `ALTER TABLE projects DROP COLUMN common_git_dir;
ALTER TABLE checkout_rebindings DROP COLUMN common_git_dir_before;
ALTER TABLE checkout_rebindings DROP COLUMN common_git_dir_after;`

func TestRepositoryBindingAllowsFutureWorktrees(t *testing.T) {
	if testing.Short() {
		t.Skip("Git subprocess fixture")
	}
	const origin = "https://github.com/example/demo"
	root := gitFixture(t, t.TempDir(), origin)
	other := gitFixture(t, t.TempDir(), origin)
	git := func(args ...string) {
		t.Helper()
		if out, err := exec.Command("git", append([]string{"-C", root}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %s: %v", args, out, err)
		}
	}
	git("commit", "--allow-empty", "-m", "fixture")
	bound := filepath.Join(t.TempDir(), "bound")
	sibling := filepath.Join(t.TempDir(), "sibling")
	git("worktree", "add", "-b", "bound", bound)
	db := filepath.Join(t.TempDir(), "private", "state.db")
	run := func(t *testing.T, want int, evidence string, args ...string) {
		t.Helper()
		var out bytes.Buffer
		code := Run(context.Background(), append([]string{"--db", db, "project"}, args...), &out, forbiddenRunner{t})
		if code != want || !strings.Contains(out.String(), evidence) {
			t.Fatalf("%v: exit %d, want %d with %q: %s", args, code, want, evidence, out.String())
		}
	}
	run(t, 0, "", "add", "--name", "demo", "--repo", "example/demo", "--path", bound, "--github-login", "reviewer", "--git-name", "Review User", "--git-email", "review@example.com")
	run(t, 0, "", "authorize-checkout", "--project", "demo", "--path", other, "--authorized")
	s, err := store.Open(db)
	if err != nil {
		t.Fatal(err)
	}
	base, head := strings.Repeat("a", 40), strings.Repeat("b", 40)
	body := json.RawMessage(`{"version":1,"project":"demo","criteria_revision":"old"}`)
	report, err := s.InsertReviewReport(context.Background(), "demo", 73, base, head, body)
	if err != nil {
		s.Close()
		t.Fatal(err)
	}
	_, err = s.DB.Exec(removeRepositoryBinding + "PRAGMA user_version=9")
	s.Close()
	if err != nil {
		t.Fatal(err)
	}
	run(t, 0, "", "list")
	t.Run("legacy authorization retained across migration", func(t *testing.T) {
		t.Chdir(other)
		run(t, 0, `"matches": true`, "check", "--project", "demo")
	})
	run(t, 0, "", "rebind-checkout", "--project", "demo", "--path", bound)
	run(t, 1, "checkout_policy", "authorize-checkout", "--project", "demo", "--path", other, "--authorized")
	git("worktree", "remove", bound)
	git("worktree", "add", "-b", "sibling", sibling)
	t.Run("future worktree", func(t *testing.T) {
		t.Chdir(sibling)
		run(t, 0, `"matches": true`, "check", "--project", "demo")
	})
	t.Run("previously allowed clone", func(t *testing.T) {
		t.Chdir(other)
		run(t, 1, "checkout_mismatch", "check", "--project", "demo")
	})
	t.Run("legacy activity mapping can be revoked", func(t *testing.T) {
		checkActivity := func(want string) {
			t.Helper()
			var out bytes.Buffer
			args := []string{"--db", db, "activity", "context", "--runtime", "test", "--session", "session", "--directory", other}
			code := Run(context.Background(), args, &out, forbiddenRunner{t})
			if code != 0 || !strings.Contains(out.String(), `"project_resolution": "`+want+`"`) {
				t.Fatalf("activity resolution: exit %d, want %q: %s", code, want, out.String())
			}
		}
		checkActivity("matched")
		run(t, 1, "authorization_required", "revoke-checkout", "--project", "demo", "--path", other)
		checkActivity("matched")
		run(t, 0, `"action": "revoked"`, "revoke-checkout", "--project", "demo", "--path", other, "--authorized")
		checkActivity("unavailable")
		t.Chdir(sibling)
		run(t, 0, `"matches": true`, "check", "--project", "demo")
	})
	t.Run("effective committer", func(t *testing.T) {
		t.Chdir(sibling)
		t.Setenv("GIT_COMMITTER_EMAIL", "other@example.com")
		run(t, 1, "identity_mismatch", "check", "--project", "demo")
	})
	s, err = store.OpenReadOnly(db)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	reports, err := s.ReviewReports(context.Background(), "demo", 73, base, head)
	if err != nil || len(reports) != 1 || reports[0].ID != report.ID || !bytes.Equal(reports[0].Report, body) {
		t.Fatalf("v9 report lost or changed: %+v (%v)", reports, err)
	}
}
