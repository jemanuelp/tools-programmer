package cli

import (
	"bufio"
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
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"
	"tools-programmer/internal/core"
)

var backendSessionID = regexp.MustCompile(`^ses_[a-zA-Z0-9]+$`)

const backendSudo = "/usr/bin/sudo"
const backendPrivilegedLsof = "/usr/bin/lsof"

type backendInspect func(context.Context, string) ([]string, error)

func runBackend(ctx context.Context, command string, args []string, in io.Reader, stderr io.Writer) (any, error) {
	var session backendSession
	var backupDir string
	var privileged bool
	if command == "backend install" {
		fs := flag.NewFlagSet(command, flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		preview := fs.Bool("preview", false, "")
		fs.BoolVar(&privileged, "sudo-lsof", false, "")
		fs.StringVar(&backupDir, "backup-dir", "", "")
		fs.StringVar(&session.id, "session", "", "")
		fs.StringVar(&session.directory, "directory", "", "")
		if fs.Parse(args) != nil || fs.NArg() != 0 {
			return nil, core.Fail("invalid_input", "invalid backend install flags")
		}
		validBackupDir := true
		hasSessionSelector := false
		fs.Visit(func(f *flag.Flag) {
			switch f.Name {
			case "backup-dir":
				validBackupDir = filepath.IsAbs(backupDir) && filepath.Clean(backupDir) == backupDir
			case "session", "directory":
				hasSessionSelector = true
			}
		})
		if !validBackupDir {
			return nil, core.Fail("invalid_input", "--backup-dir must be a clean absolute path")
		}
		if privileged && os.Geteuid() == 0 {
			return nil, core.Fail("invalid_input", "run tools-programmer as your normal user, not with sudo")
		}
		if *preview {
			if hasSessionSelector {
				return nil, core.Fail("invalid_input", "--preview does not accept session or project arguments")
			}
			return previewBackendAt(ctx, backupDir, privileged)
		}
		if !backendSessionID.MatchString(session.id) || !filepath.IsAbs(session.directory) {
			return nil, core.Fail("invalid_input", "use --session ID --directory ABSOLUTE_PATH, or --preview")
		}
	} else if len(args) != 0 {
		return nil, core.Fail("invalid_input", "backend uninstall takes no arguments")
	}
	input, okIn := in.(*os.File)
	output, okOut := stderr.(*os.File)
	isTTY := func(f *os.File) bool {
		_, err := unix.IoctlGetTermios(int(f.Fd()), unix.TCGETS)
		return err == nil
	}
	if !okIn || !okOut || !isTTY(input) || !isTTY(output) {
		return nil, core.Fail("terminal_required", "run the backend change from an independent interactive terminal")
	}
	if err := requireIndependentBackendTerminal(ctx); err != nil {
		return nil, err
	}
	p, err := backendPaths()
	if err != nil {
		return nil, err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	config, err := os.Open(filepath.Dir(p.Destinations[2]))
	if err != nil {
		return nil, err
	}
	defer config.Close()
	// Serialize both CLI mutators before reading or creating ownership state.
	if err := unix.Flock(int(config.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		return nil, core.Fail("backend_busy", "could not acquire the backend migration lock")
	}
	confirm := "REVERT"
	rt := localBackendRuntime(p, privileged)
	if command == "backend install" {
		p, err = previewBackendAt(ctx, backupDir, privileged)
		if err != nil || !p.Ready {
			return p, core.Fail("preflight_failed", "stable backend preflight did not pass")
		}
		confirm = "MIGRATE"
	}
	fmt.Fprintf(stderr, "This interrupts OpenChamber. Type %s to proceed: ", confirm)
	line, err := bufio.NewReader(io.LimitReader(in, 128)).ReadString('\n')
	if err != nil || strings.TrimSpace(line) != confirm || ctx.Err() != nil {
		return nil, core.Fail("cancelled", "no changes made")
	}
	if err := requireIndependentBackendTerminal(ctx); err != nil {
		return nil, err
	}
	if command == "backend uninstall" {
		if err := uninstallBackend(ctx, p, rt); err != nil {
			return nil, core.Fail("backend_recovery_required", err.Error())
		}
		return backendResult{}, nil
	}
	// Recheck mutable preconditions after waiting for interactive confirmation.
	p, err = previewBackendAt(ctx, backupDir, privileged)
	if err != nil || !p.Ready {
		return p, core.Fail("preflight_failed", "stable backend preflight did not pass")
	}
	if backupDir != "" {
		target, err := openExternalBackendBackup(backupDir, p.Database)
		if err != nil {
			return nil, core.Fail("preflight_failed", err.Error())
		}
		defer target.Close()
		if err := backendBackupSpace(p.Database, backendBackupFDPath(target)); err != nil {
			return nil, core.Fail("preflight_failed", err.Error())
		}
		p.backupHandle = target
	}
	if privileged {
		rt.afterBackup = func(ctx context.Context) error {
			// The copy can outlast the sudo timestamp. Revalidate in the same
			// terminal before the second privileged inspection and service start.
			ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
			defer cancel()
			cmd := exec.CommandContext(ctx, backendSudo, "-v")
			cmd.Stdin, cmd.Stdout, cmd.Stderr = input, output, output
			if err := cmd.Run(); err != nil {
				return errors.New("could not refresh sudo authentication for read-only SQLite inspection")
			}
			return rt.quiescent(ctx)
		}
	}
	result, err := installBackend(ctx, home, filepath.Join(home, ".opencode", "bin", "opencode"), p, session, rt)
	if err != nil {
		return result, core.Fail("backend_install_failed", err.Error())
	}
	return result, nil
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

func localBackendRuntime(p backendPreview, privileged bool) backendRuntime {
	inspect := backendDatabaseInspector(privileged)
	return backendRuntime{
		control: func(ctx context.Context, args ...string) error {
			if _, err := backendCommand(ctx, "systemctl", 30*time.Second, append([]string{"--user"}, args...)...); err != nil {
				return fmt.Errorf("systemd did not confirm %s", strings.Join(args, " "))
			}
			if len(args) == 2 && args[0] == "start" {
				if active, err := backendProperty(ctx, args[1], "ActiveState"); err != nil || active != "active" {
					return fmt.Errorf("systemd did not confirm %s is active", args[1])
				}
			}
			return nil
		},
		quiescent: func(ctx context.Context) error {
			pids, err := inspect(ctx, p.Database)
			if err != nil {
				return err
			}
			if len(pids) != 0 {
				return errors.New("SQLite is still open after stopping OpenChamber")
			}
			out, err := backendCommand(ctx, "ss", 5*time.Second, "-ltnH", "sport = :4096")
			if err != nil || len(bytes.TrimSpace(out)) != 0 {
				return errors.New("could not confirm port 4096 is free")
			}
			return nil
		},
		verify: func(ctx context.Context, password string, s backendSession, ids []string) error {
			ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
			defer cancel()
			check := func(ctx context.Context) bool { return stableListener(ctx) }
			if err := waitForBackend(ctx, check); err != nil {
				return errors.New("stable service did not own an exclusive loopback listener")
			}
			return verifyBackendHistory(ctx, "http://"+p.Address, password, s, ids)
		},
		connected: func(ctx context.Context) error {
			ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
			defer cancel()
			if err := waitForBackend(ctx, func(ctx context.Context) bool {
				if !stableListener(ctx) {
					return false
				}
				pid := servicePID(ctx, frontendUnit)
				stable := servicePID(ctx, backendUnit)
				out, err := backendCommand(ctx, "ss", 5*time.Second, "-tnpH", "state", "established", "dport = :4096")
				pids, dbErr := inspect(ctx, p.Database)
				return err == nil && dbErr == nil && len(pids) == 1 && stable != "" && pids[0] == stable &&
					pid != "" && strings.Contains(string(out), "pid="+pid+",")
			}); err != nil {
				return errors.New("OpenChamber connection and exclusive stable SQLite ownership were not verified")
			}
			return nil
		},
	}
}

func servicePID(ctx context.Context, unit string) string {
	raw, err := backendProperty(ctx, unit, "MainPID")
	n, parseErr := strconv.Atoi(raw)
	if err != nil || parseErr != nil || n <= 1 {
		return ""
	}
	return raw
}

func stableListener(ctx context.Context) bool {
	pid := servicePID(ctx, backendUnit)
	out, err := backendCommand(ctx, "ss", 5*time.Second, "-ltnpH", "sport = :4096")
	cols := strings.Fields(string(out))
	return pid != "" && err == nil && len(cols) >= 5 && cols[3] == "127.0.0.1:4096" &&
		!strings.Contains(strings.TrimSpace(string(out)), "\n") && strings.Contains(string(out), "pid="+pid+",")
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
