//go:build linux

package cli

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

func fleetSocketLock(path string) string { return path + ".listener.lock" }

// Hold the lock for the listener's lifetime. Keep its inode across restarts,
// so concurrent starters always serialize on the same lock.
func fleetListen(path string) (*net.UnixListener, func(), error) {
	if !helperAbsolute(path) || !trustedHelperDirectory(filepath.Dir(path)) {
		return nil, nil, errors.New("unsafe review fleet socket directory")
	}
	fd, err := syscall.Open(fleetSocketLock(path), syscall.O_CREAT|syscall.O_RDWR|syscall.O_NOFOLLOW|syscall.O_CLOEXEC|syscall.O_NONBLOCK, 0600)
	if err != nil {
		return nil, nil, err
	}
	lock := os.NewFile(uintptr(fd), fleetSocketLock(path))
	release := func() { _ = lock.Close() }
	success := false
	defer func() {
		if !success {
			release()
		}
	}()
	info, err := lock.Stat()
	if err != nil || !info.Mode().IsRegular() || !helperOwned(info) || info.Mode().Perm() != 0600 {
		return nil, nil, errors.New("unsafe review fleet socket lock")
	}
	if err := syscall.Flock(fd, syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return nil, nil, err
	}
	socket, err := os.Lstat(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
	case err != nil:
		return nil, nil, err
	default:
		if socket.Mode()&os.ModeSocket == 0 || !helperOwned(socket) {
			return nil, nil, errors.New("existing path is not an operator-owned socket")
		}
		conn, err := net.DialTimeout("unix", path, time.Second)
		if err == nil {
			_ = conn.Close()
			return nil, nil, errors.New("review fleet socket is already active")
		}
		if !errors.Is(err, syscall.ECONNREFUSED) {
			return nil, nil, err
		}
		current, err := os.Lstat(path)
		if err != nil || !os.SameFile(socket, current) {
			return nil, nil, errors.New("review fleet socket changed during recovery")
		}
		if err := os.Remove(path); err != nil {
			return nil, nil, err
		}
	}
	listener, err := helperListen(path)
	if err != nil {
		return nil, nil, err
	}
	success = true
	return listener, release, nil
}
