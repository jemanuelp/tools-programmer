package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"tools-programmer/internal/core"
)

const backendSudo = "/usr/bin/sudo"
const backendPrivilegedLsof = "/usr/bin/lsof"

type backendInspect func(context.Context, string) ([]string, error)

func runBackend(ctx context.Context, _ string, args []string, _ io.Reader, _ io.Writer) (any, error) {
	fs := flag.NewFlagSet("backend install", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	preview := fs.Bool("preview", false, "")
	privileged := fs.Bool("sudo-lsof", false, "")
	backupDir := fs.String("backup-dir", "", "")
	if fs.Parse(args) != nil || fs.NArg() != 0 || !*preview {
		return nil, core.Fail("invalid_input", "use backend install --preview")
	}
	validBackupDir := true
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "backup-dir" {
			validBackupDir = filepath.IsAbs(*backupDir) && filepath.Clean(*backupDir) == *backupDir
		}
	})
	if !validBackupDir {
		return nil, core.Fail("invalid_input", "--backup-dir must be a clean absolute path")
	}
	if *privileged && os.Geteuid() == 0 {
		return nil, core.Fail("invalid_input", "run tools-programmer as your normal user, not with sudo")
	}
	return previewBackendAt(ctx, *backupDir, *privileged)
}

func backendCommand(ctx context.Context, command string, duration time.Duration, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, duration)
	defer cancel()
	return exec.CommandContext(ctx, command, args...).Output()
}

func backendProperty(ctx context.Context, unit, property string) (string, error) {
	out, err := backendCommand(ctx, "systemctl", 5*time.Second, "--user", "show", unit, "-p", property, "--value")
	return strings.TrimSpace(string(out)), err
}
func requireIndependentBackendTerminal(ctx context.Context) error {
	service, err := backendProperty(ctx, frontendUnit, "ControlGroup")
	if err != nil {
		return core.Fail("terminal_unverified", "could not verify the OpenChamber service cgroup; no changes made")
	}
	membership, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		return core.Fail("terminal_unverified", "could not read this terminal's process cgroup; no changes made")
	}
	return verifyBackendTerminalCgroup(string(membership), service)
}

func verifyBackendTerminalCgroup(membership, service string) error {
	unknown := func() error {
		return core.Fail("terminal_unverified", "could not verify terminal isolation from OpenChamber; no changes made")
	}
	visibleGroup := func(path string) bool {
		return filepath.IsAbs(path) && path != "/" && filepath.Clean(path) == path
	}
	if !visibleGroup(service) {
		return unknown()
	}
	var unified, legacy string
	for _, line := range strings.Split(strings.TrimSuffix(membership, "\n"), "\n") {
		fields := strings.SplitN(line, ":", 3)
		if len(fields) != 3 {
			return unknown()
		}
		switch {
		case fields[0] == "0" && fields[1] == "":
			if unified != "" || fields[2] == "" {
				return unknown()
			}
			unified = fields[2]
		case slices.Contains(strings.Split(fields[1], ","), "name=systemd"):
			if legacy != "" || fields[2] == "" {
				return unknown()
			}
			legacy = fields[2]
		}
	}
	// Hybrid installations may expose an additional unified line; systemd
	// manages the named hierarchy when that hierarchy exists.
	self := legacy
	if self == "" {
		self = unified
	}
	if !visibleGroup(self) {
		return unknown()
	}
	if self == service || strings.HasPrefix(self, service+"/") {
		return core.Fail("terminal_required", "this process is inside the OpenChamber service cgroup; use an independent interactive terminal")
	}
	return nil
}
func backendPrerequisiteBlockers(ctx context.Context, privileged bool) []string {
	var blockers []string
	if privileged {
		for _, path := range []string{backendSudo, backendPrivilegedLsof} {
			if info, err := os.Stat(path); err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0111 == 0 {
				blockers = append(blockers, "--sudo-lsof requires system sudo and lsof executables")
				break
			}
		}
	} else if _, err := exec.LookPath("lsof"); err != nil {
		blockers = append(blockers, "lsof is required to check database users")
	}
	if kill, err := backendProperty(ctx, frontendUnit, "KillMode"); err != nil || kill != "control-group" {
		blockers = append(blockers, "OpenChamber must use control-group shutdown")
	}
	if drop, err := backendProperty(ctx, frontendUnit, "DropInPaths"); err != nil || drop != "" {
		blockers = append(blockers, "existing OpenChamber overrides cannot be migrated or could not be checked")
	}
	if loaded, err := backendProperty(ctx, backendUnit, "LoadState"); err != nil || loaded != "not-found" {
		blockers = append(blockers, "the stable unit name is already in use or unavailable")
	}
	return blockers
}
func backendDatabaseInspector(privileged bool) backendInspect {
	if privileged {
		return func(ctx context.Context, db string) ([]string, error) {
			return scanBackendDatabaseUsers(ctx, db, backendSudo, []string{"-n", "--", backendPrivilegedLsof})
		}
	}
	return func(ctx context.Context, db string) ([]string, error) {
		return scanBackendDatabaseUsers(ctx, db, "lsof", nil)
	}
}

func scanBackendDatabaseUsers(ctx context.Context, db, program string, prefix []string) ([]string, error) {
	args := []string{"-Fp", "--", db}
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		if _, err := os.Lstat(db + suffix); err == nil {
			args = append(args, db+suffix)
		} else if !errors.Is(err, os.ErrNotExist) {
			return nil, errors.New("could not determine which SQLite sidecar files to inspect")
		}
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var stderr bytes.Buffer
	cmd := exec.CommandContext(ctx, program, append(slices.Clone(prefix), args...)...)
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	// Output may be incomplete even when lsof exits successfully with PIDs.
	// Do not echo raw diagnostics: they may contain unrelated filesystem paths.
	if len(bytes.TrimSpace(stderr.Bytes())) != 0 {
		if len(prefix) != 0 {
			return nil, errors.New("privileged SQLite inspection failed or reported diagnostics; run sudo -v in the same terminal and check the read-only preview")
		}
		return nil, errors.New("lsof could not reliably inspect SQLite file users; it reported diagnostics")
	}
	if err != nil {
		var exit *exec.ExitError
		if ctx.Err() == nil && errors.As(err, &exit) && exit.ExitCode() == 1 && len(out) == 0 {
			return nil, nil
		}
		return nil, errors.New("lsof could not complete SQLite file inspection")
	}
	var pids []string
	for _, record := range strings.Fields(string(out)) {
		pid, found := strings.CutPrefix(record, "p")
		if n, err := strconv.Atoi(pid); !found || err != nil || n <= 0 {
			return nil, errors.New("invalid lsof output")
		}
		pids = append(pids, pid)
	}
	sort.Strings(pids)
	if len(pids) == 0 {
		return nil, errors.New("lsof reported success without SQLite file-user records")
	}
	return slices.Compact(pids), nil
}
func waitForBackend(ctx context.Context, check func(context.Context) bool) error {
	t := time.NewTicker(300 * time.Millisecond)
	defer t.Stop()
	for ctx.Err() == nil {
		if check(ctx) {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-t.C:
		}
	}
	return ctx.Err()
}

func verifyBackendHistory(ctx context.Context, base, password string, s backendSession, ids []string) error {
	transport := &http.Transport{} // No environment proxy or credential forwarding.
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 4 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	path := base + "/api/session/" + url.PathEscape(s.id)
	get := func(endpoint, cursor string, auth bool, dst any) (int, error) {
		q := url.Values{"location[directory]": {s.directory}}
		if endpoint != path {
			q.Set("limit", "100")
			if cursor != "" {
				q.Set("cursor", cursor)
			}
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint+"?"+q.Encode(), nil)
		if err != nil {
			return 0, err
		}
		if auth {
			req.SetBasicAuth("opencode", password)
		}
		res, err := client.Do(req)
		if err != nil {
			return 0, err
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK || dst == nil {
			return res.StatusCode, nil
		}
		return res.StatusCode, json.NewDecoder(io.LimitReader(res.Body, 64<<20)).Decode(dst)
	}
	type sessionResponse struct {
		Data struct {
			ID, Directory string
			Location      struct{ Directory string }
		}
	}
	var current sessionResponse
	if err := waitForBackend(ctx, func(context.Context) bool {
		current = sessionResponse{}
		status, err := get(path, "", true, &current)
		return status == http.StatusOK && err == nil
	}); err != nil {
		return errors.New("authenticated OpenCode did not become ready")
	}
	if status, err := get(path, "", false, nil); err != nil || status != http.StatusUnauthorized {
		return errors.New("OpenCode did not reject the anonymous request with HTTP 401")
	}
	dir := current.Data.Directory
	if dir == "" {
		dir = current.Data.Location.Directory
	}
	if current.Data.ID != s.id || dir != s.directory {
		return errors.New("OpenCode session identity or directory mismatch")
	}
	expected := make(map[string]bool, len(ids))
	for _, id := range ids {
		expected[id] = true
	}
	cursor := ""
	seen := map[string]bool{}
	for range len(ids) + 1 {
		var page struct {
			Data []struct {
				ID            string
				Info, Message struct{ ID string }
			}
			Cursor struct{ Next string }
		}
		status, err := get(path+"/message", cursor, true, &page)
		switch {
		case status != 0 && status != http.StatusOK:
			return fmt.Errorf("could not read authenticated message history: HTTP %d", status)
		case err != nil && status == http.StatusOK:
			return errors.New("could not read authenticated message history: invalid response body")
		case err != nil:
			return errors.New("could not read authenticated message history: request did not complete")
		}
		for _, message := range page.Data {
			id := message.ID
			if id == "" {
				id = message.Info.ID
			}
			if id == "" {
				id = message.Message.ID
			}
			if !expected[id] {
				return errors.New("message history has an unexpected or duplicate ID")
			}
			delete(expected, id)
		}
		cursor = page.Cursor.Next
		if cursor == "" && len(expected) == 0 {
			return nil
		}
		if cursor == "" || seen[cursor] {
			break
		}
		seen[cursor] = true
	}
	return errors.New("message history does not match the verified SQLite backup")
}
