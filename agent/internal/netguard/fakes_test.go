package netguard

import (
	"bytes"
	"context"
	"errors"
	"net"
	"net/netip"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/collectors/networkcontext"
	"github.com/breeze-rmm/agent/internal/gatewayproof"
	"github.com/breeze-rmm/agent/internal/netattach"
)

// world is the machine the guard runs on in these tests: its attachments, what
// each interface's gateway answers, and its change watcher.
type world struct {
	mu       sync.Mutex
	atts     []netattach.Attachment
	readErr  error
	complete bool
	proofs   map[uint32]proof
	proves   map[uint32]int
	onProve  func(index uint32) // runs before the answer, without mu held
	reads    int
	links    map[uint32]linkState // running, and not counted, unless set
	linkErr  error

	watchStarts int
	reports     *networkcontext.Reports
	notify      func()
	exit        chan error // ends the running watcher
}

type proof struct {
	mac net.HardwareAddr
	err error
}

type attMutation func(*world)

func addr(s string) netip.Addr      { return netip.MustParseAddr(s) }
func mac(s string) net.HardwareAddr { return mustMAC(s) }

func att(name string, index uint32, local, gateway string, primary bool) netattach.Attachment {
	p := netip.MustParsePrefix(local)
	return netattach.Attachment{InterfaceName: name, InterfaceIndex: index, LocalAddress: p.Addr(), PrefixLength: uint8(p.Bits()),
		GatewayAddress: addr(gateway), Primary: primary}
}

func attMAC(name string, index uint32, local, gateway, m string, primary bool) netattach.Attachment {
	a := att(name, index, local, gateway, primary)
	a.GatewayMAC = mac(m)
	return a
}

// newWorld replaces every seam of the package for one test.
func newWorld(t *testing.T, atts ...netattach.Attachment) *world {
	t.Helper()
	w := &world{atts: atts, complete: true, proofs: map[uint32]proof{}, proves: map[uint32]int{}, links: map[uint32]linkState{}, exit: make(chan error)}
	prevLink, prevAtt, prevProve, prevWatch, prevNames, prevMax, prevDelay := readLink, currentAttachments, proveGateway, watchChanges, readNameservers, maxWatchStarts, watchRestartDelay
	h := resetHubForTest(t)
	resetPoolForTest(t)
	prevCarrier := watchCarrier
	watchCarrier = func(string, uint64) (func() bool, func(), error) { return nil, nil, nil }
	readLink = func(index uint32) (linkState, error) {
		w.mu.Lock()
		defer w.mu.Unlock()
		if l, ok := w.links[index]; ok || w.linkErr != nil {
			return l, w.linkErr
		}
		return linkState{running: true}, nil
	}
	currentAttachments = func(context.Context) ([]netattach.Attachment, bool, error) {
		w.mu.Lock()
		defer w.mu.Unlock()
		w.reads++
		return append([]netattach.Attachment(nil), w.atts...), w.complete, w.readErr
	}
	proveGateway = func(ctx context.Context, iface gatewayproof.Interface, _ netip.Addr) (net.HardwareAddr, error) {
		w.mu.Lock()
		w.proves[iface.Index]++
		hook := w.onProve
		w.mu.Unlock()
		if hook != nil {
			hook(iface.Index)
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		w.mu.Lock()
		defer w.mu.Unlock()
		p, ok := w.proofs[iface.Index]
		if !ok {
			return nil, gatewayproof.ErrNoAnswer
		}
		return bytes.Clone(p.mac), p.err
	}
	watchChanges = func(ctx context.Context, reports *networkcontext.Reports, notify func()) error {
		w.mu.Lock()
		w.watchStarts++
		w.reports, w.notify = reports, notify
		exit := w.exit
		w.mu.Unlock()
		select {
		case err := <-exit:
			return err
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	readNameservers = func(context.Context, uint32) nameservers { return nameservers{} }
	maxWatchStarts, watchRestartDelay = 0, 0
	t.Cleanup(func() {
		close(w.exit)
		waitFor(t, "the watcher and the recheck to end", func() bool {
			h.mu.Lock()
			defer h.mu.Unlock()
			return !h.watching && !h.checking && len(h.reading) == 0
		})
		watchCarrier = prevCarrier
		h.reading <- struct{}{} // happens after the end of the last read
		readLink, currentAttachments, proveGateway, watchChanges, readNameservers, maxWatchStarts, watchRestartDelay = prevLink, prevAtt, prevProve, prevWatch, prevNames, prevMax, prevDelay
	})
	return w
}

func resetHubForTest(t *testing.T) *hub {
	t.Helper()
	prev := sharedHub
	sharedHub = newHub()
	t.Cleanup(func() { sharedHub = prev })
	return sharedHub
}

func resetPoolForTest(t *testing.T) *pool {
	t.Helper()
	prev, p := sharedPool, newPool()
	sharedPool = p
	t.Cleanup(func() {
		p.mu.Lock()
		for _, sh := range slices.Clone(p.shares) {
			sh.leases = 0
			p.closeIfIdleLocked(sh)
		}
		p.mu.Unlock()
		sharedPool = prev
	})
	return p
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
		if ok() {
			return
		}
	}
	t.Errorf("timed out waiting for %s", what)
}

func (w *world) setProof(index uint32, m string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.proofs[index] = proof{mac: mac(m)}
}

func (w *world) setProofErr(index uint32, err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.proofs[index] = proof{err: err}
}

func (w *world) proveCalls(index uint32) int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.proves[index]
}

func (w *world) apply(m attMutation) {
	w.mu.Lock()
	defer w.mu.Unlock()
	m(w)
}

// fire is a report: counted first, then told, as the watcher does.
func (w *world) fire(t *testing.T) {
	t.Helper()
	w.mark(t)
	w.tell(t)
}

func (w *world) mark(t *testing.T) {
	t.Helper()
	waitFor(t, "the watcher to start", func() bool {
		w.mu.Lock()
		defer w.mu.Unlock()
		return w.reports != nil
	})
	w.reports.Mark()
}

func (w *world) tell(t *testing.T) {
	t.Helper()
	var notify func()
	waitFor(t, "the watcher to start", func() bool {
		w.mu.Lock()
		defer w.mu.Unlock()
		notify = w.notify
		return notify != nil
	})
	if notify != nil {
		notify()
	}
}

// waitRecheck waits until every notification so far has been checked.
func waitRecheck(t *testing.T) {
	t.Helper()
	h := sharedHub
	waitFor(t, "the recheck", func() bool {
		h.mu.Lock()
		defer h.mu.Unlock()
		return !h.checking
	})
}

func dropIndex(index uint32) attMutation {
	return func(w *world) {
		var kept []netattach.Attachment
		for _, a := range w.atts {
			if a.InterfaceIndex != index {
				kept = append(kept, a)
			}
		}
		w.atts = kept
	}
}

func change(index uint32, f func(*netattach.Attachment)) attMutation {
	return func(w *world) {
		next := append([]netattach.Attachment(nil), w.atts...)
		for i := range next {
			if next[i].InterfaceIndex == index {
				f(&next[i])
			}
		}
		w.atts = next
	}
}

func setLocal(index uint32, local string) attMutation {
	p := netip.MustParsePrefix(local)
	return change(index, func(a *netattach.Attachment) { a.LocalAddress, a.PrefixLength = p.Addr(), uint8(p.Bits()) })
}

func setGateway(index uint32, gateway string) attMutation {
	return change(index, func(a *netattach.Attachment) { a.GatewayAddress = addr(gateway) })
}

// setCachedMAC with "" empties the neighbour entry.
func setCachedMAC(index uint32, m string) attMutation {
	return change(index, func(a *netattach.Attachment) {
		if a.GatewayMAC = nil; m != "" {
			a.GatewayMAC = mac(m)
		}
	})
}

func failRead(err error) attMutation {
	return func(w *world) { w.atts, w.complete, w.readErr = nil, false, err }
}

const goodMAC, otherMAC = "a4:2b:b0:11:22:9c", "3c:37:86:aa:bb:10"

var gwA = ExpectedGateway{NetworkID: "n-1", GatewayID: "g-1", Address: addr("192.168.1.1"), MAC: mac(goodMAC)}

var errDenied = errors.New("raw socket denied")

// ethernet is a world with the expected gateway on Ethernet (4) and another
// network on Wi-Fi (7).
func ethernet(t *testing.T) *world {
	t.Helper()
	w := newWorld(t, attMAC("Ethernet", 4, "192.168.1.57/24", "192.168.1.1", goodMAC, true), att("Wi-Fi", 7, "10.1.2.57/24", "10.1.2.100", false))
	w.setProof(4, goodMAC)
	return w
}

func begin(t *testing.T, expected ...ExpectedGateway) *Session {
	t.Helper()
	if expected == nil {
		expected = []ExpectedGateway{gwA}
	}
	s, err := Begin(context.Background(), expected)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s
}

func changed(s *Session) bool { return errors.Is(context.Cause(s.Context()), ErrNetworkChanged) }
