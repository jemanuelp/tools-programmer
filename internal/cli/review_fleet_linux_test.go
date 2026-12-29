//go:build linux

package cli

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"tools-programmer/internal/reviewonboarding"
)

func TestReviewHelperRegistryRejectsInvalidCatalogBeforeWrites(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("review helper refuses root")
	}
	root := t.TempDir()
	control := filepath.Join(root, "control.sock")
	registry := filepath.Join(root, "registry.json")
	if err := os.WriteFile(registry, []byte(`{"helper_socket":`+`"`+control+`","projects":[]}`), 0600); err != nil {
		t.Fatal(err)
	}
	_, err := runReviewHelper(context.Background(), "serve", []string{"--registry", registry})
	if err == nil || !strings.Contains(err.Error(), "invalid review helper registry") {
		t.Fatalf("want registry validation error, got %v", err)
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 1 || entries[0].Name() != "registry.json" {
		t.Fatalf("invalid catalog changed fixture: %v, %v", entries, err)
	}
}

func TestReviewFleetKeepsExistingProjectsAndScopesControl(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("review helper refuses root")
	}
	ctx := context.Background()
	root := t.TempDir()
	path, socket := filepath.Join(root, "registry.json"), filepath.Join(root, "control.sock")
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	write := func(file string, data []byte) {
		t.Helper()
		if err := os.WriteFile(file, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	entry := func(name string, uid int) reviewFleetEntry {
		t.Helper()
		dir := filepath.Join(root, name)
		state := filepath.Join(dir, "private")
		if err := os.MkdirAll(state, 0700); err != nil {
			t.Fatal(err)
		}
		checkout, config, plugin := filepath.Join(dir, "checkout"), filepath.Join(dir, "opencode.json"), filepath.Join(dir, "review-opencode-owned-plugin")
		git := func(args ...string) {
			cmd := exec.CommandContext(ctx, gitBin, args...)
			cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + dir, "GIT_CONFIG_NOSYSTEM=1"}
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("setup fixture: %v: %s", err, out)
			}
		}
		git("init", "-q", checkout)
		git("-C", checkout, "remote", "add", "origin", "https://github.com/example/"+name+".git")
		git("-C", checkout, "config", "user.name", "Fixture")
		git("-C", checkout, "config", "user.email", "fixture@example.invalid")
		configBytes := []byte(fmt.Sprintf(`{"plugins":[{"package":%q,"options":{"installedEntry":true,"projects":[]}}]}`, plugin))
		write(config, configBytes)
		return reviewFleetEntry{State: state, ClientUID: uid,
			Binding: reviewonboarding.Binding{Project: name, Repository: "example/" + name, Login: "fixture",
				Checkout: checkout, Socket: filepath.Join(dir, "storage.sock"), Database: filepath.Join(state, "history.db"),
				Config: config, ConfigSHA: fmt.Sprintf("%x", sha256.Sum256(configBytes)), Plugin: plugin,
				Client: "/fixture/cli", GitHubCLI: "/fixture/gh", GitName: "Fixture", GitEmail: "fixture@example.invalid"}}
	}
	alpha, beta := entry("alpha", os.Geteuid()+1), entry("beta", os.Geteuid()+2)
	put := func(entries ...reviewFleetEntry) (reviewFleetRegistry, error) {
		t.Helper()
		raw, err := json.Marshal(reviewFleetRegistry{Socket: socket, Projects: entries})
		if err != nil {
			t.Fatal(err)
		}
		write(path, raw)
		return readReviewFleet(path)
	}
	fleet := &reviewFleet{socket: socket}
	first, err := put(alpha)
	if err != nil {
		t.Fatal(err)
	}
	if err := fleet.replace(ctx, first); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		for _, project := range fleet.current.Load().byProject {
			project.close()
		}
	})
	asAlpha := context.WithValue(ctx, onboardingPeerKey{}, alpha.ClientUID)
	asBeta := context.WithValue(ctx, onboardingPeerKey{}, beta.ClientUID)
	a, err := fleet.Plan(asAlpha, "alpha")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fleet.Apply(asAlpha, a.ID); err == nil {
		t.Fatal("unapproved plan applied")
	}
	if _, err := runReviewHelper(ctx, "approve", []string{"--registry", path, "--plan-id", a.ID}); err != nil {
		t.Fatal(err)
	}
	if status, err := fleet.Apply(asAlpha, a.ID); err != nil || status.State != "complete" || !status.Verified {
		t.Fatalf("alpha not applied: %+v %v", status, err)
	}
	previous, err := os.Stat(alpha.Binding.Socket)
	if err != nil {
		t.Fatal(err)
	}
	sameConfig := beta
	sameConfig.Binding.Config = alpha.Binding.Config
	if _, err := put(alpha, sameConfig); err == nil {
		t.Fatal("shared config was accepted")
	}
	modified := alpha
	modified.ClientUID = beta.ClientUID
	next, err := put(modified, beta)
	if err != nil {
		t.Fatal(err)
	}
	if err := fleet.replace(ctx, next); err == nil {
		t.Fatal("active peer UID changed on reload")
	}
	if _, err := fleet.Plan(asBeta, "beta"); err == nil {
		t.Fatal("rejected catalog partially published")
	}
	next, err = put(alpha, beta)
	if err != nil {
		t.Fatal(err)
	}
	if err := fleet.replace(ctx, next); err != nil {
		t.Fatal(err)
	}
	current, err := os.Stat(alpha.Binding.Socket)
	if err != nil || !os.SameFile(previous, current) {
		t.Fatalf("alpha listener changed: %v", err)
	}
	if _, err := fleet.Plan(asBeta, "alpha"); err == nil {
		t.Fatal("foreign project exposed")
	}
	if _, err := fleet.Status(asBeta, a.ID); err == nil {
		t.Fatal("foreign plan state exposed")
	}
	if _, err := fleet.Apply(asBeta, a.ID); err == nil {
		t.Fatal("foreign plan applied")
	}
	if _, err := fleet.Plan(ctx, "alpha"); err == nil {
		t.Fatal("missing peer identity admitted")
	}
	if status, err := fleet.Status(asAlpha, a.ID); err != nil || !status.Verified {
		t.Fatalf("active alpha changed: %+v %v", status, err)
	}
	if b, err := fleet.Plan(asBeta, "beta"); err != nil || b.Binding.Project != "beta" {
		t.Fatalf("beta not enrolled: %+v %v", b, err)
	}
}
