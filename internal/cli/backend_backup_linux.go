package cli

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

func backendBackupSpace(database, destination string) error {
	info, err := os.Lstat(database)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
		return errors.New("expected regular SQLite database not found")
	}
	size := uint64(info.Size())
	if wal, err := os.Lstat(database + "-wal"); err == nil && wal.Mode().IsRegular() {
		size += uint64(wal.Size())
	} else if !errors.Is(err, os.ErrNotExist) {
		return errors.New("cannot verify SQLite WAL size")
	}
	var fs unix.Statfs_t
	if unix.Statfs(destination, &fs) != nil || fs.Bsize <= 0 {
		return errors.New("cannot check backup filesystem space")
	}
	if fs.Bavail < (size+(3<<30))/uint64(fs.Bsize)+1 {
		return errors.New("not enough space for a SQLite backup and 3 GiB of headroom")
	}
	return nil
}

func openExternalBackendBackup(path, database string) (*os.File, error) {
	if canonical, err := filepath.EvalSymlinks(path); err != nil || canonical != path {
		return nil, errors.New("backup directory must exist without symbolic links")
	}
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, errors.New("could not open the backup directory")
	}
	f := os.NewFile(uintptr(fd), path)
	var target, root, source unix.Stat_t
	if unix.Fstat(fd, &target) != nil || unix.Stat("/", &root) != nil || unix.Stat(database, &source) != nil {
		f.Close()
		return nil, errors.New("could not determine backup filesystem identity")
	}
	if target.Dev == root.Dev || target.Dev == source.Dev {
		f.Close()
		return nil, errors.New("backup directory must be on a separate mounted filesystem from / and the live SQLite database")
	}
	if target.Uid != uint32(os.Geteuid()) || target.Mode&07777 != 0700 {
		f.Close()
		return nil, errors.New("backup directory must be owned by the current user with mode 0700")
	}
	if unix.Faccessat(fd, ".", unix.W_OK|unix.X_OK, unix.AT_EACCESS) != nil {
		f.Close()
		return nil, errors.New("backup directory is not writable")
	}
	return f, nil
}

// Anchor writes to the open filesystem, not a path that could fall back onto
// root if the external disk is detached after the preflight.
func (p backendPreview) backupWriteRoot(home string) string {
	if p.backupHandle != nil {
		return backendBackupFDPath(p.backupHandle)
	}
	return home
}

func backendBackupFDPath(f *os.File) string {
	return fmt.Sprintf("/proc/self/fd/%d/", f.Fd())
}

func (p backendPreview) visibleBackupPath(backup string) (string, error) {
	if p.backupHandle == nil {
		return backup, nil
	}
	path := filepath.Join(p.BackupRoot, filepath.Base(filepath.Dir(backup)), filepath.Base(backup))
	current, err := os.Stat(path)
	written, writeErr := os.Stat(backup)
	if err != nil || writeErr != nil || !os.SameFile(current, written) {
		return "", errors.New("the verified backup is not accessible at the selected mount path")
	}
	return path, nil
}
