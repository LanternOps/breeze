//go:build linux

package x11

import (
	"net"
	"os"
	"path/filepath"
	"testing"
)

// xServerPeerUID must report the uid of the process listening on the socket,
// which openShared then checks with xServerPeerAllowed before sending a cookie.
func TestXServerPeerUID(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "X0")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	go func() {
		if c, err := ln.Accept(); err == nil {
			_ = c.Close()
		}
	}()
	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	uid, err := xServerPeerUID(c)
	if err != nil {
		t.Fatalf("xServerPeerUID: %v", err)
	}
	if uid != os.Getuid() {
		t.Fatalf("xServerPeerUID = %d, want %d", uid, os.Getuid())
	}
}
