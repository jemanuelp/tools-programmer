//go:build linux

package cli

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestBackendPrivilegedInspectionDoesNotIgnoreDiagnostics(t *testing.T) {
	root := t.TempDir()
	db := filepath.Join(root, "opencode.db")
	if err := os.WriteFile(db+"-wal", nil, 0600); err != nil {
		t.Fatal(err)
	}
	sudo := filepath.Join(root, "fake-sudo")
	script := `#!/bin/sh
[ "$#" -eq 7 ] &&
[ "$1" = "-n" ] && [ "$2" = "--" ] && [ "$3" = "/usr/bin/lsof" ] &&
[ "$4" = "-Fp" ] && [ "$5" = "--" ] &&
[ "$6" = "$TEST_DB" ] && [ "$7" = "$TEST_DB-wal" ] || exit 99
if [ "$TEST_LSOF_DENIED" = "yes" ]; then
  printf 'sudo: private diagnostic\n' >&2
  exit 1
fi
printf 'p123\n'
`
	if err := os.WriteFile(sudo, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TEST_DB", db)
	pids, err := scanBackendDatabaseUsers(context.Background(), db, sudo, []string{"-n", "--", backendPrivilegedLsof})
	if err != nil || !slices.Equal(pids, []string{"123"}) {
		t.Fatalf("privileged inspection: %v %v", pids, err)
	}
	t.Setenv("TEST_LSOF_DENIED", "yes")
	pids, err = scanBackendDatabaseUsers(context.Background(), db, sudo, []string{"-n", "--", backendPrivilegedLsof})
	if len(pids) != 0 || err == nil || !strings.Contains(err.Error(), "privileged SQLite inspection failed") ||
		strings.Contains(err.Error(), "private diagnostic") {
		t.Fatalf("privileged refusal: %v %v", pids, err)
	}
}
