package netguard

import "golang.org/x/sys/windows"

func keepAlive(fd uintptr) (int, error) {
	return windows.GetsockoptInt(windows.Handle(fd), windows.SOL_SOCKET, windows.SO_KEEPALIVE)
}
