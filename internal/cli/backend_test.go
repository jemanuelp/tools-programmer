//go:build linux

package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBackendPreviewDoesNotCreateConfiguration(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, ".local", "share"))
	t.Setenv("PATH", t.TempDir()) // No service manager in the fixture.
	before, err := os.ReadDir(home)
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	code := Run(context.Background(), []string{"backend", "install", "--preview"}, &out, nil)
	var result struct{ Data backendPreview }
	if code != 0 || json.Unmarshal(out.Bytes(), &result) != nil {
		t.Fatalf("preview: exit %d, output %s", code, &out)
	}
	if result.Data.Ready || result.Data.Changed || result.Data.Address != "127.0.0.1:4096" {
		t.Fatalf("unexpected plan: %+v", result.Data)
	}
	after, err := os.ReadDir(home)
	if err != nil || len(before) != len(after) {
		t.Fatalf("preview wrote to fixture home: %v, %v", after, err)
	}
}

func TestBackendPreviewDetectsCollisions(t *testing.T) {
	home := t.TempDir()
	config := filepath.Join(home, "config")
	bin := filepath.Join(home, "bin")
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", config)
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, "data"))
	t.Setenv("PATH", bin)
	for path, contents := range map[string]string{
		filepath.Join(config, "systemd", "user", "opencode-stable.service"): "existing",
		filepath.Join(home, "data", "opencode", "opencode.db"):              "fixture",
		filepath.Join(home, ".opencode", "bin", "opencode"):                 "#!/bin/sh\nexit 1\n",
		filepath.Join(bin, "ss"):                                            "#!/bin/sh\nprintf 'listener\\n'\n",
		filepath.Join(bin, "systemctl"):                                     "#!/bin/sh\n[ \"$*\" = '--user show openchamber.service -p ActiveState --value' ] || exit 2\nprintf 'active\\n'\n",
	} {
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(contents), 0700); err != nil {
			t.Fatal(err)
		}
	}
	r, err := previewBackend(context.Background())
	problems := strings.Join(r.Blockers, "\n")
	if err != nil || r.Ready || !strings.Contains(problems, "Destination exists") || !strings.Contains(problems, "Port 4096 is already in use") {
		t.Fatalf("unexpected preflight: %+v, %v", r, err)
	}
	content, err := os.ReadFile(r.Destinations[0])
	if err != nil || string(content) != "existing" {
		t.Fatalf("destination changed: %q, %v", content, err)
	}
}

func TestBackendPreviewRejectsUnsafeShutdown(t *testing.T) {
	home := t.TempDir()
	bin := filepath.Join(home, "bin")
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, "config"))
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, "data"))
	t.Setenv("PATH", bin)
	for name, script := range map[string]string{
		"ss":   "#!/bin/sh\nexit 0\n",
		"lsof": "#!/bin/sh\nexit 1\n",
		"systemctl": `#!/bin/sh
case "$*" in
  '--user show openchamber.service -p ActiveState --value') printf 'active\n' ;;
  '--user show openchamber.service -p KillMode --value') printf 'process\n' ;;
  *) exit 2 ;;
esac
`,
	} {
		if err := os.MkdirAll(bin, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(bin, name), []byte(script), 0700); err != nil {
			t.Fatal(err)
		}
	}
	var out bytes.Buffer
	code := Run(context.Background(), []string{"backend", "install", "--preview"}, &out, nil)
	var result struct{ Data backendPreview }
	if err := json.Unmarshal(out.Bytes(), &result); err != nil || code != 0 || result.Data.Ready ||
		!strings.Contains(strings.Join(result.Data.Blockers, "\n"), "OpenChamber must use control-group shutdown") {
		t.Fatalf("unsafe shutdown was not reported by preview: exit %d, output %s", code, &out)
	}
}

func TestBackendTerminalRequiresIndependentCgroup(t *testing.T) {
	const group = "/user.slice/user@1000.service/app.slice/openchamber.service"
	for _, tc := range []struct {
		name, membership, service string
		allowed                   bool
	}{
		{"service itself", "0::" + group + "\n", group, false},
		{"service descendant", "0::" + group + "/terminal\n", group, false},
		{"separate scope", "0::/user.slice/session-5.scope\n", group, true},
		{"shared prefix only", "0::" + group + "-other.scope\n", group, true},
		{"legacy systemd hierarchy", "2:name=systemd:" + group + "\n", group, false},
		{"missing systemd hierarchy", "3:cpu:/other\n", group, false},
		{"unknown service group", "0::/other\n", "", false},
		{"hidden service group", "0::/other\n", "/", false},
		{"hidden process group", "0::/\n", group, false},
		{"duplicate hierarchy", "0::/other\n0::" + group + "\n", group, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := verifyBackendTerminalCgroup(tc.membership, tc.service)
			if (err == nil) != tc.allowed {
				t.Fatalf("allowed=%v, error=%v", tc.allowed, err)
			}
		})
	}
}

func TestBackendPreviewRejectsBackupOnDatabaseFilesystem(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, "config"))
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, "data"))
	t.Setenv("PATH", t.TempDir())
	db := filepath.Join(home, "data", "opencode", "opencode.db")
	target := filepath.Join(home, "unmounted", "backups")
	for _, dir := range []string{filepath.Dir(db), target} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(db, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	code := Run(context.Background(), []string{"backend", "install", "--preview", "--backup-dir", target}, &out, nil)
	var result struct{ Data backendPreview }
	if err := json.Unmarshal(out.Bytes(), &result); err != nil || code != 0 || result.Data.Ready ||
		!strings.Contains(strings.Join(result.Data.Blockers, "\n"), "separate mounted filesystem") {
		t.Fatalf("unexpected preview: exit=%d, %s", code, &out)
	}
	if files, err := os.ReadDir(target); err != nil || len(files) != 0 {
		t.Fatalf("preview wrote to backup directory: %v %v", files, err)
	}
}

func TestBackendPreviewBlocksOnIncompleteSQLiteInspection(t *testing.T) {
	for _, tc := range []struct {
		name, stdout, stderr, exit string
		blocked                    bool
	}{
		{"clean empty", "", "", "1", false},
		{"clean with active users", "p123", "", "0", false},
		{"warning with no matches", "", "caution: mount unavailable", "1", true},
		{"warning with a match", "p123", "caution: mount unavailable", "0", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			home := t.TempDir()
			bin := filepath.Join(home, "bin")
			data := filepath.Join(home, "data")
			t.Setenv("HOME", home)
			t.Setenv("PATH", bin)
			t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, "config"))
			t.Setenv("XDG_DATA_HOME", data)
			for _, dir := range []string{bin, filepath.Join(data, "opencode"), filepath.Join(home, ".opencode", "bin")} {
				if err := os.MkdirAll(dir, 0700); err != nil {
					t.Fatal(err)
				}
			}
			for path, body := range map[string]string{
				filepath.Join(data, "opencode", "opencode.db"):      "fixture",
				filepath.Join(home, ".opencode", "bin", "opencode"): "#!/bin/sh\nexit 99\n",
				filepath.Join(bin, "ss"):                            "#!/bin/sh\nexit 0\n",
				filepath.Join(bin, "systemctl"): `#!/bin/sh
case "$*" in
  '--user show openchamber.service -p ActiveState --value') printf 'active\n' ;;
  '--user show openchamber.service -p KillMode --value') printf 'control-group\n' ;;
  '--user show openchamber.service -p DropInPaths --value') exit 0 ;;
  '--user show opencode-stable.service -p LoadState --value') printf 'not-found\n' ;;
  *) exit 99 ;;
esac
`,
				filepath.Join(bin, "lsof"): "#!/bin/sh\n" +
					"printf '%s' '" + tc.stdout + "'\nprintf '%s' '" + tc.stderr + "' >&2\nexit " + tc.exit + "\n",
			} {
				if err := os.WriteFile(path, []byte(body), 0700); err != nil {
					t.Fatal(err)
				}
			}
			var out bytes.Buffer
			code := Run(context.Background(), []string{"backend", "install", "--preview"}, &out, nil)
			var result struct{ Data backendPreview }
			err := json.Unmarshal(out.Bytes(), &result)
			reported := strings.Contains(strings.Join(result.Data.Blockers, "\n"), "lsof could not reliably inspect")
			if code != 0 || err != nil || reported != tc.blocked || strings.Contains(out.String(), "mount unavailable") {
				t.Fatalf("unexpected preview: exit=%d %s", code, &out)
			}
			if !tc.blocked && !result.Data.Ready {
				if len(result.Data.Blockers) == 1 && strings.Contains(result.Data.Blockers[0], "headroom") {
					t.Skip("temporary filesystem lacks the backup headroom required by preflight")
				}
				t.Fatalf("clean preview unexpectedly blocked: %v", result.Data.Blockers)
			}
			if tc.blocked && result.Data.Ready {
				t.Fatal("incomplete inspection did not block readiness")
			}
		})
	}
}
