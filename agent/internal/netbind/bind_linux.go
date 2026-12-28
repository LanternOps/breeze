//go:build linux

package netbind

import (
	"net"
	"syscall"
)

// Control returns a dialer or listener hook that binds the socket to the
// interface with this index before it is used.
func Control(index uint32, _ bool) func(string, string, syscall.RawConn) error {
	return func(_, _ string, raw syscall.RawConn) error {
		iface, e := net.InterfaceByIndex(int(index))
		if e != nil {
			return e
		}
		var bindErr error
		e = raw.Control(func(fd uintptr) {
			bindErr = syscall.SetsockoptString(int(fd), syscall.SOL_SOCKET, syscall.SO_BINDTODEVICE, iface.Name)
		})
		if e != nil {
			return e
		}
		return bindErr
	}
}
