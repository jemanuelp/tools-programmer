//go:build !linux

package cli

import (
	"errors"
	"net"
)

func fleetSocketLock(path string) string { return path + ".listener.lock" }

func fleetListen(string) (*net.UnixListener, func(), error) {
	return nil, nil, errors.New("review fleet sockets require Linux")
}
