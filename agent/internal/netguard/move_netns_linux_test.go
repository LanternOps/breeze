//go:build linux

package netguard

import (
	"context"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/breeze-rmm/agent/internal/snmppoll"
)

const fastMoves = 50

// The pauses make a gap of about 5 ms, or 20 ms, between the two links. With the
// kernel's count of link changes the first is enough. A report on its own needs time
// to arrive, more of it on a busy machine: below about 1 ms the kernel sends it
// after the new link is up.
const (
	countPause  = 3 * time.Millisecond
	reportPause = 18 * time.Millisecond
)

// netnsFastMove pulls the cable of lan0 and plugs it into another router within a
// few milliseconds, again and again, while connects and SNMP requests run. The
// other router has the same address; it counts what reaches it.
//
// The cable ends in a switch with one bridge per router, so a move is three short
// steps. The neighbour entries are fixed: a packet needs no ARP to go
// out on the new link.
//
// linkCount: with the kernel's count of link changes, or else with nothing but the
// reports, as on Windows and macOS.
func netnsFastMove(t *testing.T, linkCount bool) {
	pause := reportPause
	if linkCount {
		pause = countPause
	}
	ip(t, "netns add switch")
	ip(t, "-n switch link add home type bridge")
	ip(t, "-n switch link add away type bridge")
	ip(t, "link add lan0 type veth peer name port netns switch")
	for _, r := range []struct{ name, mac string }{{"home", goodMAC}, {"away", otherMAC}} {
		ns := "router-" + r.name
		ip(t, "netns add "+ns)
		ip(t, "-n switch link add to-"+r.name+" type veth peer name gw0 netns "+ns)
		ip(t, "-n "+ns+" link set gw0 address "+r.mac)
		ip(t, "-n "+ns+" address add 192.168.1.1/24 dev gw0")
		ip(t, "-n "+ns+" link set gw0 up")
		ip(t, "-n switch link set to-"+r.name+" master "+r.name)
		ip(t, "-n switch link set to-"+r.name+" up")
		ip(t, "-n switch link set "+r.name+" up")
	}
	t.Cleanup(func() {
		ip(t, "link del lan0")
		for _, ns := range []string{"switch", "router-home", "router-away"} {
			ip(t, "netns del "+ns)
		}
	})
	plug := func(into string) {
		t.Helper()
		for _, step := range []string{"link set port down\n", "link set port master " + into + "\nlink set port up\n"} {
			cmd := exec.Command("ip", "-n", "switch", "-batch", "-")
			cmd.Stdin = strings.NewReader(step)
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("%v: %s", err, out)
			}
			time.Sleep(pause)
		}
	}
	linkUp := func() {
		t.Helper()
		waitFor(t, "the link", func() bool {
			iface, err := net.InterfaceByName("lan0")
			return err == nil && iface.Flags&net.FlagRunning != 0
		})
	}
	ip(t, "address add 192.168.1.57/24 dev lan0")
	ip(t, "link set lan0 up")
	plug("home")
	linkUp()
	ip(t, "route add default via 192.168.1.1")
	for _, host := range []string{"192.168.1.1", "192.168.1.20"} { // the second one never answers
		ip(t, "neigh replace "+host+" lladdr "+goodMAC+" dev lan0 nud permanent")
	}
	arrived := countArrivals(t, "/run/netns/router-away", "gw0")

	prevAttachments, prevLink := currentAttachments, readLink
	currentAttachments = netnsAttachments
	if !linkCount {
		readLink = func(index uint32) (linkState, error) {
			l, err := liveLink(index)
			l.changes, l.counted = 0, false
			return l, err
		}
	}
	h := resetHubForTest(t)
	t.Cleanup(func() {
		waitRecheck(t)
		waitFor(t, "the last read", func() bool { return len(h.reading) == 0 })
		currentAttachments, readLink = prevAttachments, prevLink
	})

	gateway := ExpectedGateway{NetworkID: "n-1", GatewayID: "g-1", Address: addr("192.168.1.1"), MAC: mac(goodMAC)}
	smallest := time.Hour
	for i := range fastMoves {
		var s *Session
		waitFor(t, "the gateway", func() bool {
			var err error
			s, err = Begin(context.Background(), []ExpectedGateway{gateway})
			return err == nil
		})
		if t.Failed() {
			return
		}
		b := s.Binding()
		var tcp, snmp atomic.Int32
		b.Sending = func(kind string) { map[string]*atomic.Int32{"tcp": &tcp, "snmp": &snmp}[kind].Add(1) }
		var wg sync.WaitGroup
		for _, target := range []string{"192.168.1.1", "192.168.1.20"} {
			for range 4 {
				wg.Go(func() {
					for s.Context().Err() == nil {
						if conn, err := b.DialTCP(s.Context(), net.JoinHostPort(target, "9"), time.Second); err == nil {
							_ = conn.Close()
						}
					}
				})
				wg.Go(func() { askSNMP(s.Context(), b, target) })
			}
		}
		waitFor(t, "the first packets", func() bool { return tcp.Load() > 20 && snmp.Load() > 20 })
		gap := measureGap(t)
		plug("away")
		select {
		case <-s.Context().Done():
		case <-time.After(5 * time.Second):
			t.Fatal("the session goes on at the other router")
		}
		wg.Wait()
		s.Close()
		smallest = min(smallest, <-gap)
		time.Sleep(5 * time.Millisecond)
		if n := arrived.Load(); n != 0 {
			t.Fatalf("move %d: %d packets reached the other router (%v)", i+1, n, context.Cause(s.Context()))
		}
		if i < fastMoves-1 {
			plug("home")
			linkUp()
		}
	}
	t.Logf("%d moves, the smallest gap between the links was %s", fastMoves, smallest)

	// The count works: a socket that asks nobody reaches the other router.
	linkUp()
	conn, err := net.Dial("udp4", "192.168.1.20:9")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	waitFor(t, "a packet at the other router", func() bool { _, _ = conn.Write([]byte("x")); return arrived.Load() > 0 })
}

func askSNMP(ctx context.Context, b Binding, target string) {
	for ctx.Err() == nil {
		c, err := snmppoll.NewClient(snmppoll.SNMPClientConfig{Target: target, Timeout: 2 * time.Millisecond, Retries: 3, Auth: snmppoll.SNMPAuth{Community: "fixture"},
			LocalAddr: netip.AddrPortFrom(b.SourceAddress, 0).String(), Control: b.Control(), Context: ctx, NoPacketLog: true,
			BeforeSend: func() error { return b.AwaitProof(ctx, CredentialDatagramAge) }, MaySend: func() bool { return b.MaySend("snmp") }})
		if err != nil {
			continue
		}
		_, _ = c.Get("1.3.6.1.2.1.1.5.0")
		c.Close()
	}
}

// measureGap sends how long lan0 was without a link in the next move.
func measureGap(t *testing.T) <-chan time.Duration {
	t.Helper()
	f, err := os.Open(carrierPath("lan0"))
	if err != nil {
		t.Fatal(err)
	}
	read := func() string {
		var b [24]byte
		n, _ := f.ReadAt(b[:], 0)
		return string(b[:n])
	}
	start := read()
	gap := make(chan time.Duration, 1)
	go func() {
		defer func() { _ = f.Close() }()
		wait := func(from string) string {
			for end := time.Now().Add(5 * time.Second); time.Now().Before(end); {
				if now := read(); now != from {
					return now
				}
			}
			return from
		}
		down := wait(start)
		at := time.Now()
		wait(down)
		gap <- time.Since(at)
	}()
	return gap
}

// countArrivals counts the IPv4 packets from this device on an interface of
// another network namespace.
func countArrivals(t *testing.T, ns, name string) *atomic.Int32 {
	t.Helper()
	opened := make(chan error, 1)
	var fd int
	go func() {
		runtime.LockOSThread() // and never unlocked: the thread ends with its namespace
		opened <- func() error {
			f, err := os.Open(ns)
			if err != nil {
				return err
			}
			defer func() { _ = f.Close() }()
			if err := unix.Setns(int(f.Fd()), unix.CLONE_NEWNET); err != nil {
				return err
			}
			iface, err := net.InterfaceByName(name)
			if err != nil {
				return err
			}
			const ipv4 = 0x0008 // ETH_P_IP in network order
			if fd, err = unix.Socket(unix.AF_PACKET, unix.SOCK_RAW|unix.SOCK_CLOEXEC, ipv4); err != nil {
				return err
			}
			if err := unix.SetsockoptTimeval(fd, unix.SOL_SOCKET, unix.SO_RCVTIMEO, &unix.Timeval{Usec: 50000}); err != nil {
				return err
			}
			return unix.Bind(fd, &unix.SockaddrLinklayer{Protocol: ipv4, Ifindex: iface.Index})
		}()
	}()
	if err := <-opened; err != nil {
		t.Fatal(err)
	}
	var n atomic.Int32
	stop, stopped := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(stopped)
		source := addr("192.168.1.57").As4()
		b := make([]byte, 2048)
		for {
			select {
			case <-stop:
				return
			default:
			}
			if size, _, err := unix.Recvfrom(fd, b, 0); err == nil && size >= 34 && [4]byte(b[26:30]) == source {
				n.Add(1)
			}
		}
	}()
	t.Cleanup(func() { close(stop); <-stopped; _ = unix.Close(fd) })
	return &n
}
