package cli

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"os"
	"path/filepath"
)

const (
	frontendUnit = "openchamber.service"
	backendUnit  = "opencode-stable.service"
)

type backendSession struct{ id, directory string }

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
