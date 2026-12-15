//go:build linux

package cli

import (
	"context"
	"database/sql"
	"path/filepath"
	"slices"
	"testing"
)

func TestBackendBackupHistoryReadsExactSessionIDs(t *testing.T) {
	dir := t.TempDir()
	src, dst := filepath.Join(dir, "live.db"), filepath.Join(dir, "backup.db")
	db, err := sql.Open("sqlite", src)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE session_v2(id, directory);
CREATE TABLE session_message(id, session_id);
INSERT INTO session_v2 VALUES ('ses_test', '/project');
INSERT INTO session_message VALUES ('second', 'ses_test'), ('first', 'ses_test'), ('other', 'ses_other');`); err != nil {
		t.Fatal(err)
	}
	ids, err := backupBackendHistory(context.Background(), src, dst, backendSession{"ses_test", "/project"})
	if err != nil || !slices.Equal(ids, []string{"first", "second"}) {
		t.Fatalf("backup IDs: %v, error: %v", ids, err)
	}
	if _, err := backupBackendHistory(context.Background(), src, filepath.Join(dir, "wrong.db"), backendSession{"ses_test", "/wrong"}); err == nil {
		t.Fatal("accepted a mismatched session directory")
	}
}
