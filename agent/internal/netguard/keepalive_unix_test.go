//go:build !windows

package netguard

import "syscall"

func keepAlive(fd uintptr) (int, error) {
	return syscall.GetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_KEEPALIVE)
}
