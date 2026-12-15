package cli

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	frontendUnit = "openchamber.service"
	backendUnit  = "opencode-stable.service"
)

type backendSession struct{ id, directory string }

type backendRuntime struct {
	control     func(context.Context, ...string) error
	quiescent   func(context.Context) error
	afterBackup func(context.Context) error
	verify      func(context.Context, string, backendSession, []string) error
	connected   func(context.Context) error
}

type backendResult struct {
	Backup     string `json:"backup,omitempty"`
	Installed  bool   `json:"installed"`
	RolledBack bool   `json:"rolled_back"`
}

func installBackend(ctx context.Context, home, binary string, p backendPreview, session backendSession, rt backendRuntime) (r backendResult, err error) {
	unit, drop, state := p.Destinations[0], p.Destinations[1], p.Destinations[2]
	envFile := filepath.Join(state, "backend.env")
	dataHome := filepath.Dir(filepath.Dir(p.Database))
	// Restrict interpolated path characters to avoid systemd specifier, shell,
	// environment or escaping semantics in generated unit directives.
	for _, path := range []string{home, binary, dataHome, envFile} {
		if !filepath.IsAbs(path) || strings.ContainsAny(path, " \\\"'$%;\x00\r\n\t") {
			return r, errors.New("unsupported path in systemd unit")
		}
	}
	token := make([]byte, 32)
	if _, err := rand.Read(token); err != nil {
		return r, err
	}
	password := hex.EncodeToString(token)
	contents := []string{
		fmt.Sprintf("[Unit]\nDescription=Stable local OpenCode backend\n\n[Service]\nType=exec\nWorkingDirectory=%s\nEnvironment=XDG_DATA_HOME=%s\nEnvironmentFile=%s\nExecStart=%s serve --hostname 127.0.0.1 --port 4096\nRestart=on-failure\nRestartSec=3\nUMask=0077\n", home, dataHome, envFile, binary),
		fmt.Sprintf("[Unit]\nRequires=%s\nAfter=%s\n\n[Service]\nEnvironmentFile=%s\n", backendUnit, backendUnit, envFile),
		fmt.Sprintf("OPENCODE_SERVER_PASSWORD=%s\nOPENCODE_PASSWORD=%s\nOPENCODE_HOST=http://127.0.0.1:4096\nOPENCODE_SKIP_START=true\n", password, password),
	}
	if err := os.Mkdir(state, 0700); err != nil {
		return r, fmt.Errorf("claim migration state: %w", err)
	}
	// Until the manifest is written this invocation has not touched services.
	// An incomplete staging directory is intentionally left for inspection.
	names := []string{"unit", "drop", "backend.env"}
	var fingerprints [3][32]byte
	for i, name := range names {
		data := []byte(contents[i])
		fingerprints[i] = sha256.Sum256(data)
		if err := writeBackendFile(filepath.Join(state, name), data); err != nil {
			return r, err
		}
	}
	manifest, err := json.Marshal(fingerprints)
	if err != nil {
		return r, err
	}
	if err := writeBackendFile(filepath.Join(state, "manifest.json"), manifest); err != nil {
		return r, err
	}
	if err := syncBackendDir(state); err != nil {
		return r, err
	}
	if err := syncBackendDir(filepath.Dir(state)); err != nil {
		return r, err
	}
	defer func() {
		if err == nil {
			return
		}
		recovery, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Minute)
		defer cancel()
		if rollbackErr := uninstallBackend(recovery, p, rt); rollbackErr != nil {
			err = fmt.Errorf("%w; automatic recovery stopped: %v", err, rollbackErr)
			return
		}
		r.RolledBack = true
	}()
	if err = rt.control(ctx, "stop", frontendUnit); err != nil {
		return r, err
	}
	if err = rt.quiescent(ctx); err != nil {
		return r, err
	}
	backupDir, err := os.MkdirTemp(p.backupWriteRoot(home), "opencode-cutover-backup.")
	if err != nil {
		return r, err
	}
	backup := filepath.Join(backupDir, "opencode.db")
	ids, err := backupBackendHistory(ctx, p.Database, backup, session)
	if err != nil {
		return r, fmt.Errorf("backup or history validation failed: %w", err)
	}
	r.Backup, err = p.visibleBackupPath(backup)
	if err != nil {
		return r, err
	}
	if rt.afterBackup != nil {
		if err = rt.afterBackup(ctx); err != nil {
			return r, err
		}
	}
	if err = publishBackendFile(filepath.Join(state, "unit"), unit); err != nil {
		return r, err
	}
	if err = rt.control(ctx, "daemon-reload"); err != nil {
		return r, err
	}
	if err = rt.control(ctx, "start", backendUnit); err != nil {
		return r, err
	}
	if err = rt.verify(ctx, password, session, ids); err != nil {
		return r, err
	}
	if err = publishBackendFile(filepath.Join(state, "drop"), drop); err != nil {
		return r, err
	}
	if err = rt.control(ctx, "daemon-reload"); err != nil {
		return r, err
	}
	if err = rt.control(ctx, "start", frontendUnit); err != nil {
		return r, err
	}
	if err = rt.connected(ctx); err != nil {
		return r, err
	}
	r.Installed = true
	return r, nil
}

func uninstallBackend(ctx context.Context, p backendPreview, rt backendRuntime) error {
	unit, drop, state := p.Destinations[0], p.Destinations[1], p.Destinations[2]
	info, err := os.Lstat(state)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0700 {
		return errors.New("no verified private migration state; no changes made")
	}
	manifest, err := readBackendFile(filepath.Join(state, "manifest.json"))
	var fingerprints [][32]byte
	if err != nil || json.Unmarshal(manifest, &fingerprints) != nil || len(fingerprints) != 3 {
		return errors.New("migration ownership manifest unavailable or invalid; no changes made")
	}
	names := []string{"unit", "drop", "backend.env"}
	for i, name := range names {
		b, err := readBackendFile(filepath.Join(state, name))
		if err != nil || sha256.Sum256(b) != fingerprints[i] {
			return errors.New("migration state was modified; no changes made")
		}
	}
	owned := func(path string, index int) (bool, error) {
		b, err := readBackendFile(path)
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		installed, statErr := os.Lstat(path)
		staged, stagedErr := os.Lstat(filepath.Join(state, names[index]))
		if err != nil || statErr != nil || stagedErr != nil || !os.SameFile(installed, staged) ||
			sha256.Sum256(b) != fingerprints[index] {
			return false, fmt.Errorf("unowned or modified service file at %s; manual recovery required", path)
		}
		return true, nil
	}
	hasUnit, err := owned(unit, 0)
	if err != nil {
		return err
	}
	hasDrop, err := owned(drop, 1)
	if err != nil {
		return err
	}
	if hasDrop {
		if err := rt.control(ctx, "stop", frontendUnit); err != nil {
			return err
		}
	}
	if hasUnit {
		if err := rt.control(ctx, "stop", backendUnit); err != nil {
			return err
		}
	}
	for _, candidate := range []struct {
		path string
		i    int
		has  bool
	}{{drop, 1, hasDrop}, {unit, 0, hasUnit}} {
		if candidate.has {
			if ok, err := owned(candidate.path, candidate.i); err != nil || !ok {
				return errors.New("service file changed during recovery; manual recovery required")
			}
			if err := os.Remove(candidate.path); err != nil {
				return err
			}
			if err := syncBackendDir(filepath.Dir(candidate.path)); err != nil {
				return err
			}
		}
	}
	// Reload even on recovery after an earlier unlink followed by interruption.
	if err := rt.control(ctx, "daemon-reload"); err != nil {
		return err
	}
	if err := rt.control(ctx, "start", frontendUnit); err != nil {
		return err
	}
	for i, name := range names {
		path := filepath.Join(state, name)
		b, err := readBackendFile(path)
		if err != nil || sha256.Sum256(b) != fingerprints[i] {
			return errors.New("service restarted, but modified migration state was preserved")
		}
		if err := os.Remove(path); err != nil {
			return err
		}
	}
	if err := os.Remove(filepath.Join(state, "manifest.json")); err != nil {
		return err
	}
	if err := os.Remove(state); err != nil {
		return err
	}
	return syncBackendDir(filepath.Dir(state))
}

func writeBackendFile(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	return errors.Join(err, f.Close())
}

func readBackendFile(path string) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0600 || info.Size() > 16<<10 {
		return nil, errors.New("invalid managed file")
	}
	return os.ReadFile(path)
}

func publishBackendFile(source, target string) error {
	if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
		return err
	}
	if err := os.Link(source, target); err != nil {
		return err
	}
	return syncBackendDir(filepath.Dir(target))
}

func syncBackendDir(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	return errors.Join(f.Sync(), f.Close())
}

func backupBackendHistory(ctx context.Context, source, backup string, s backendSession) ([]string, error) {
	openReadOnly := func(path string) (*sql.DB, error) {
		u := url.URL{Scheme: "file", Path: path, RawQuery: "mode=ro"}
		return sql.Open("sqlite", u.String())
	}
	db, err := openReadOnly(source)
	if err != nil {
		return nil, err
	}
	defer db.Close()
	if _, err := db.ExecContext(ctx, "VACUUM INTO ?", backup); err != nil {
		return nil, err
	}
	if err := os.Chmod(backup, 0600); err != nil {
		return nil, err
	}
	file, err := os.Open(backup)
	if err != nil {
		return nil, err
	}
	if err := errors.Join(file.Sync(), file.Close()); err != nil {
		return nil, err
	}
	if err := syncBackendDir(filepath.Dir(backup)); err != nil {
		return nil, err
	}
	if err := syncBackendDir(filepath.Dir(filepath.Dir(backup))); err != nil {
		return nil, err
	}
	copyDB, err := openReadOnly(backup)
	if err != nil {
		return nil, err
	}
	defer copyDB.Close()
	var check, dir string
	if err := copyDB.QueryRowContext(ctx, "PRAGMA quick_check").Scan(&check); err != nil || check != "ok" {
		return nil, errors.New("SQLite quick_check did not pass")
	}
	if err := copyDB.QueryRowContext(ctx, "SELECT directory FROM session_v2 WHERE id = ?", s.id).Scan(&dir); err != nil || dir != s.directory {
		return nil, errors.New("expected session and directory were not found")
	}
	rows, err := copyDB.QueryContext(ctx, "SELECT id FROM session_message WHERE session_id = ? ORDER BY id", s.id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		if id == "" || len(ids) > 0 && ids[len(ids)-1] == id {
			return nil, errors.New("invalid or duplicate SQLite message ID")
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(ids) == 0 {
		return nil, errors.New("expected session has no messages")
	}
	return ids, nil
}
