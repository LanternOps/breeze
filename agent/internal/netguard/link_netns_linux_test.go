//go:build linux

package netguard

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/netattach"
)

const netnsChild = "BREEZE_TEST_NETNS_CHILD"

// TestNetns runs the guard on a real pair of virtual interfaces. "lan0" is this
// device's port, and "gw0", in a network namespace of its own, the router's: so
// "gw0 down" is a pulled cable. The change watcher, the link state and the proof
// are the real ones.
//
// The hub's goroutines run on any thread, so the whole process must be in the
// namespace: the test starts itself again. It needs root, and skips without;
// BREEZE_REQUIRE_NETNS=1 (CI) makes that a failure.
func TestNetns(t *testing.T) {
	if os.Getenv(netnsChild) != "" {
		// Mounts of this process only: /sys must show the interfaces of the
		// namespace, and ip netns keeps its files under /run.
		if err := syscall.Mount("", "/", "", syscall.MS_REC|syscall.MS_PRIVATE, ""); err != nil {
			t.Fatal(err)
		}
		for _, m := range []struct{ source, target, kind string }{{"sysfs", "/sys", "sysfs"}, {"tmpfs", "/run", "tmpfs"}} {
			if err := syscall.Mount(m.source, m.target, m.kind, 0, ""); err != nil {
				t.Fatal(err)
			}
		}
		t.Run("pulled cable", netnsPulledCable)
		t.Run("down and up at once", netnsFlap)
		t.Run("another router without a link event", netnsSilentMove)
		t.Run("fast move", func(t *testing.T) { netnsFastMove(t, true) })
		t.Run("fast move by the reports alone", func(t *testing.T) { netnsFastMove(t, false) })
		return
	}
	unavailable := t.Skipf
	if os.Getenv("BREEZE_REQUIRE_NETNS") == "1" {
		unavailable = t.Fatalf
	}
	if _, err := exec.LookPath("ip"); err != nil {
		unavailable("no ip command: %v", err)
	}
	if os.Geteuid() != 0 {
		unavailable("needs root")
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(self, "-test.run=^TestNetns$", "-test.v", "-test.timeout=120s")
	cmd.Env = append(os.Environ(), netnsChild+"=1")
	cmd.SysProcAttr = &syscall.SysProcAttr{Cloneflags: syscall.CLONE_NEWNET | syscall.CLONE_NEWNS}
	out, err := cmd.CombinedOutput()
	if errors.Is(err, syscall.EPERM) {
		unavailable("no right to make a network namespace")
	}
	if err != nil || strings.Count(string(out), "--- PASS: TestNetns/") != 5 {
		t.Fatalf("%v\n%s", err, out)
	}
	for line := range strings.Lines(string(out)) {
		if strings.Contains(line, "smallest gap") {
			t.Log(strings.TrimSpace(line))
		}
	}
}

func ip(t *testing.T, args string) {
	t.Helper()
	if out, err := exec.Command("ip", strings.Fields(args)...).CombinedOutput(); err != nil {
		t.Fatalf("ip %s: %v: %s", args, err, out)
	}
}

// netnsWorld builds the two ends and returns the gateway to expect.
func netnsWorld(t *testing.T) ExpectedGateway {
	t.Helper()
	ip(t, "link add lan0 type veth peer name gw0")
	ip(t, "netns add router")
	ip(t, "link set gw0 netns router")
	ip(t, "-n router link set gw0 address "+goodMAC)
	ip(t, "-n router address add 192.168.1.1/24 dev gw0")
	ip(t, "-n router link set gw0 up")
	ip(t, "address add 192.168.1.57/24 dev lan0")
	ip(t, "link set lan0 up")
	ip(t, "route add default via 192.168.1.1")
	t.Cleanup(func() {
		ip(t, "link del lan0")
		ip(t, "netns del router")
	})
	// The attachments leave a port without hardware out, so they are read here:
	// the addresses and the default route the system has now.
	prev := currentAttachments
	currentAttachments = netnsAttachments
	t.Cleanup(func() { waitRecheck(t); currentAttachments = prev })
	resetHubForTest(t)
	waitFor(t, "the link", func() bool {
		iface, err := net.InterfaceByName("lan0")
		return err == nil && iface.Flags&net.FlagRunning != 0
	})
	return ExpectedGateway{NetworkID: "n-1", GatewayID: "g-1", Address: addr("192.168.1.1"), MAC: mac(goodMAC)}
}

func netnsAttachments(ctx context.Context) ([]netattach.Attachment, bool, error) {
	iface, err := net.InterfaceByName("lan0")
	if err != nil {
		return nil, false, err
	}
	routes, err := exec.CommandContext(ctx, "ip", "route", "show", "default", "dev", "lan0").Output()
	if err != nil || !strings.Contains(string(routes), "via 192.168.1.1") || iface.Flags&net.FlagUp == 0 {
		return nil, true, err
	}
	addrs, err := iface.Addrs()
	if err != nil {
		return nil, false, err
	}
	for _, a := range addrs {
		if p, err := netip.ParsePrefix(a.String()); err == nil && p.Addr().Is4() {
			return []netattach.Attachment{att("lan0", uint32(iface.Index), p.String(), "192.168.1.1", true)}, true, nil
		}
	}
	return nil, true, nil
}

func netnsBegin(t *testing.T, e ExpectedGateway) *Session {
	t.Helper()
	s, err := Begin(context.Background(), []ExpectedGateway{e})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	// The watcher starts beside the first session. A router that comes up may
	// still cause a report, so let it settle.
	time.Sleep(200 * time.Millisecond)
	if s.Context().Err() != nil {
		t.Fatal(context.Cause(s.Context()))
	}
	return s
}

func endsBecauseOfTheLink(t *testing.T, s *Session) {
	t.Helper()
	select {
	case <-s.Context().Done():
	case <-time.After(2 * time.Second):
		t.Fatal("the session goes on without its link")
	}
	if cause := context.Cause(s.Context()); !changed(s) || !strings.Contains(cause.Error(), "link") {
		t.Fatal(cause)
	}
}

func netnsPulledCable(t *testing.T) {
	e := netnsWorld(t)
	s := netnsBegin(t, e)
	ip(t, "-n router link set gw0 down")
	endsBecauseOfTheLink(t, s)
	if atts, _, err := netnsAttachments(context.Background()); err != nil || len(atts) != 1 {
		t.Fatal("this test shows nothing: the address or the route went away with the link", atts, err)
	}
	if _, err := Begin(context.Background(), []ExpectedGateway{e}); err == nil {
		t.Fatal("began without a link")
	}
	// Back up, at a router with the same address.
	ip(t, "-n router link set gw0 address "+otherMAC)
	ip(t, "-n router link set gw0 up")
	waitFor(t, "the other router", func() bool {
		var m *MismatchError
		_, err := Begin(context.Background(), []ExpectedGateway{e})
		return errors.As(err, &m) && len(m.Observed) == 1 && m.Observed[0].MAC.String() == otherMAC
	})
}

// The link is up again before anything can look at it.
func netnsFlap(t *testing.T) {
	e := netnsWorld(t)
	s := netnsBegin(t, e)
	batch := exec.Command("ip", "-n", "router", "-batch", "-")
	batch.Stdin = strings.NewReader("link set gw0 down\nlink set gw0 up\n")
	sharedHub.reading <- struct{}{} // no read until both are done
	out, err := batch.CombinedOutput()
	waitFor(t, "the link", func() bool {
		iface, err := net.InterfaceByName("lan0")
		return err == nil && iface.Flags&net.FlagRunning != 0
	})
	<-sharedHub.reading
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	endsBecauseOfTheLink(t, s)
}

// Another network behind the same port: this side sees no event at all.
func netnsSilentMove(t *testing.T) {
	e := netnsWorld(t)
	s := netnsBegin(t, e)
	if err := s.Reprove(s.Context()); err != nil {
		t.Fatal("the same router:", err)
	}
	ip(t, "-n router link set gw0 address "+otherMAC)
	time.Sleep(200 * time.Millisecond)
	if s.Context().Err() != nil {
		t.Fatal("this test shows nothing, the change was reported:", context.Cause(s.Context()))
	}
	age(s, ProbeProofAge+time.Second)
	if err := s.Binding().AwaitProof(s.Context(), ProbeProofAge); !errors.Is(err, ErrNetworkChanged) || !changed(s) {
		t.Fatal(err)
	}
}
