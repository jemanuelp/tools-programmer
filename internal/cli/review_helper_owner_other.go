//go:build !linux

package cli

import (
	"net"
	"os"
)

func helperOwner(os.FileInfo) (int, bool) { return 0, false }
func helperPeerUID(net.Conn) int          { return -1 }
