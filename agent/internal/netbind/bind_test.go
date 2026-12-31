package netbind

import (
	"errors"
	"net"
	"runtime"
	"syscall"
	"testing"
	"time"
)

func mustListen(t *testing.T, network, address string) net.Listener {
	t.Helper()
	ln, err := net.Listen(network, address)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	return ln
}

func loopbackIndex(t *testing.T) uint32 {
	t.Helper()
	ifaces, err := net.Interfaces()
	if err != nil {
		t.Fatal(err)
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagLoopback != 0 && iface.Flags&net.FlagUp != 0 {
			return uint32(iface.Index)
		}
	}
	t.Skip("no loopback interface that is up")
	return 0
}

func TestControl_BindsLoopbackDial(t *testing.T) {
	ln := mustListen(t, "tcp4", "127.0.0.1:0")
	d := net.Dialer{Timeout: 2 * time.Second, LocalAddr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)}, Control: Control(loopbackIndex(t), false)}
	conn, err := d.Dial("tcp4", ln.Addr().String())
	if errors.Is(err, syscall.EPERM) {
		t.Skip("SO_BINDTODEVICE needs CAP_NET_RAW here")
	}
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.Close()
}

func TestControl_UnknownIndexFails(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("IP_UNICAST_IF may accept any index (inferred; the lab run records it)")
	}
	d := net.Dialer{Timeout: time.Second, Control: Control(0x7fffff, false)}
	if conn, err := d.Dial("tcp4", mustListen(t, "tcp4", "127.0.0.1:0").Addr().String()); err == nil {
		_ = conn.Close()
		t.Fatal("bound to a missing interface")
	}
}
