package netguard

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/collectors/networkcontext"
	"github.com/breeze-rmm/agent/internal/gatewayproof"
	"github.com/breeze-rmm/agent/internal/netattach"
)

func TestBegin_SelectsNonPrimaryMatch(t *testing.T) { // review focus 3
	w := newWorld(t, att("Wi-Fi", 7, "10.1.2.57/24", "10.1.2.100", true), att("Ethernet", 4, "192.168.1.57/24", "192.168.1.1", false))
	w.setProof(4, goodMAC)
	servers := []netip.AddrPort{netip.MustParseAddrPort("192.168.1.1:53")}
	readNameservers = func(_ context.Context, index uint32) nameservers {
		if index != 4 {
			t.Errorf("read the DNS servers of interface %d", index)
		}
		return nameservers{servers: servers, own: true}
	}
	b := begin(t).Binding()
	if b.InterfaceIndex != 4 || b.InterfaceName != "Ethernet" || b.SourceAddress != addr("192.168.1.57") || b.GatewayID != "g-1" || b.NetworkID != "n-1" ||
		b.GatewayAddress != addr("192.168.1.1") || b.GatewayMAC.String() != goodMAC || !slices.Equal(b.Nameservers, servers) {
		t.Fatal(b)
	}
	if w.proveCalls(7) != 0 {
		t.Fatal("proved an interface whose gateway is not expected")
	}
}

// Names are optional: a system service that does not answer costs the names, not
// the session.
func TestBegin_DNSReadThatHangsCostsOnlyTheNames(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		w := newWorld(t, att("Ethernet", 4, "192.168.1.57/24", "192.168.1.1", true))
		w.setProof(4, goodMAC)
		readNameservers = func(ctx context.Context, _ uint32) nameservers {
			<-ctx.Done()
			return nameservers{}
		}
		s, err := Begin(context.Background(), []ExpectedGateway{gwA})
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		if b := s.Binding(); b.InterfaceIndex != 4 || len(b.Nameservers) != 0 {
			t.Fatal(b)
		}
	})
}

func TestBegin_ProvesEachCandidateUntilMACMatches(t *testing.T) { // one gateway address on two LANs (spec section 1)
	w := newWorld(t, att("Ethernet", 4, "192.168.1.57/24", "192.168.1.1", true), att("Wi-Fi", 7, "192.168.1.58/24", "192.168.1.1", false))
	w.setProof(4, otherMAC)
	w.setProof(7, goodMAC)
	if b := begin(t).Binding(); b.InterfaceIndex != 7 || b.SourceAddress != addr("192.168.1.58") {
		t.Fatal(b)
	}
}

func TestBegin_TriesThePrimaryFirstAndStopsAtTheMatch(t *testing.T) {
	w := newWorld(t, att("A", 7, "192.168.1.58/24", "192.168.1.1", false), att("B", 4, "192.168.1.57/24", "192.168.1.1", true))
	w.setProof(4, goodMAC)
	w.setProof(7, goodMAC)
	if b := begin(t).Binding(); b.InterfaceIndex != 4 || w.proveCalls(7) != 0 {
		t.Fatal(b, w.proveCalls(7))
	}
}

// The address and the MAC must be those of one expected gateway.
func TestBegin_AddressAndMACOfDifferentGatewaysIsMismatch(t *testing.T) {
	w := newWorld(t, att("Ethernet", 4, "192.168.1.57/24", "192.168.1.1", true))
	w.setProof(4, goodMAC)
	other := ExpectedGateway{NetworkID: "n-2", GatewayID: "g-2", Address: addr("10.1.2.100"), MAC: mac(goodMAC)}
	here := gwA
	here.MAC = mac(otherMAC)
	var m *MismatchError
	if _, err := Begin(context.Background(), []ExpectedGateway{other, here}); !errors.As(err, &m) {
		t.Fatal(err)
	}
}

func TestBegin_NoExpectedAddressIsMismatch(t *testing.T) {
	w := newWorld(t, attMAC("Ethernet", 4, "10.1.2.57/24", "10.1.2.100", "00:1a:8c:00:00:01", true))
	_, err := Begin(context.Background(), []ExpectedGateway{gwA})
	var m *MismatchError
	if !errors.As(err, &m) || len(m.Observed) != 1 || m.Observed[0].MAC.String() != "00:1a:8c:00:00:01" || m.Observed[0].Address != addr("10.1.2.100") ||
		m.Observed[0].InterfaceName != "Ethernet" || w.proveCalls(4) != 0 {
		t.Fatal(err, m)
	}
}

func TestBegin_NoAttachmentIsMismatch(t *testing.T) {
	newWorld(t)
	var m *MismatchError
	if _, err := Begin(context.Background(), []ExpectedGateway{gwA}); !errors.As(err, &m) || len(m.Observed) != 0 {
		t.Fatal(err)
	}
}

func TestBegin_ExpectedAddressWrongMACIsMismatch(t *testing.T) {
	// The cached entry still shows the expected MAC: only the fresh answer counts.
	w := newWorld(t, attMAC("Ethernet", 4, "192.168.1.57/24", "192.168.1.1", goodMAC, true))
	w.setProof(4, otherMAC)
	_, err := Begin(context.Background(), []ExpectedGateway{gwA})
	var m *MismatchError
	if !errors.As(err, &m) || len(m.Observed) != 1 || m.Observed[0].MAC.String() != otherMAC || w.proveCalls(4) != 1 {
		t.Fatal(err)
	}
}

func TestBegin_SilentGatewayIsMismatch(t *testing.T) {
	w := newWorld(t, att("Ethernet", 4, "192.168.1.57/24", "192.168.1.1", true))
	w.setProofErr(4, gatewayproof.ErrNoAnswer)
	var m *MismatchError
	if _, err := Begin(context.Background(), []ExpectedGateway{gwA}); !errors.As(err, &m) || len(m.Observed) != 1 || m.Observed[0].MAC != nil {
		t.Fatal(err)
	}
}

func TestBegin_ProofErrorIsNotMismatch(t *testing.T) {
	w := ethernet(t)
	w.setProofErr(4, errDenied)
	var m *MismatchError
	if _, err := Begin(context.Background(), []ExpectedGateway{gwA}); errors.As(err, &m) || !errors.Is(err, errDenied) {
		t.Fatal(err)
	}
}

// An expected gateway without a MAC, or an answer without one, matches nothing.
func TestBegin_EmptyMACNeverMatches(t *testing.T) {
	w := ethernet(t)
	w.apply(func(w *world) { w.proofs[4] = proof{} })
	blank := gwA
	blank.MAC = nil
	var m *MismatchError
	if _, err := Begin(context.Background(), []ExpectedGateway{blank}); !errors.As(err, &m) {
		t.Fatal(err)
	}
}

func TestBegin_ObservedCappedAtEight(t *testing.T) {
	var atts []netattach.Attachment
	for i := range uint32(9) {
		atts = append(atts, att("if"+strconv.Itoa(int(i)), i+1, "10.1.2.57/24", "10.1.2.100", false))
	}
	newWorld(t, atts...)
	var m *MismatchError
	if _, err := Begin(context.Background(), []ExpectedGateway{gwA}); !errors.As(err, &m) || len(m.Observed) != MaxObserved || MaxObserved != 8 {
		t.Fatal(err)
	}
}

func TestBegin_ReadErrorWithoutRowsFails(t *testing.T) {
	w := newWorld(t)
	failed := errors.New("netlink dump failed")
	w.apply(failRead(failed))
	var m *MismatchError
	if _, err := Begin(context.Background(), []ExpectedGateway{gwA}); !errors.Is(err, failed) || errors.As(err, &m) {
		t.Fatal(err)
	}
}

func TestBegin_PartialReadWithRowsIsUsable(t *testing.T) {
	w := ethernet(t)
	w.apply(func(w *world) { w.complete, w.readErr = false, errors.New("one neighbour row") })
	begin(t)
}

func TestBegin_ChangeWhileProvingFailsClosed(t *testing.T) {
	w := ethernet(t)
	w.onProve = func(uint32) { w.apply(setLocal(4, "192.168.1.60/24")); w.fire(t); waitRecheck(t) }
	if _, err := Begin(context.Background(), []ExpectedGateway{gwA}); !errors.Is(err, ErrNetworkChanged) {
		t.Fatal(err)
	}
	if n := len(sharedHub.sessions); n != 0 {
		t.Fatalf("%d sessions left", n)
	}
}

// The very first Begin starts the watcher, which may not be listening yet when
// the attachments are read. So the state is compared after the proof also when
// nothing was reported.
func TestBegin_UnreportedChangeWhileProvingFailsClosed(t *testing.T) {
	w := ethernet(t)
	w.onProve = func(uint32) { w.apply(setLocal(4, "192.168.1.60/24")) }
	if _, err := Begin(context.Background(), []ExpectedGateway{gwA}); !errors.Is(err, ErrNetworkChanged) {
		t.Fatal(err)
	}
}

func TestBegin_CallerCancelEndsTheProof(t *testing.T) {
	w := ethernet(t)
	ctx, cancel := context.WithCancel(context.Background())
	w.onProve = func(uint32) { cancel() }
	var m *MismatchError
	if s, err := Begin(ctx, []ExpectedGateway{gwA}); s != nil || !errors.Is(err, context.Canceled) || errors.As(err, &m) {
		t.Fatal(s, err)
	}
}

func TestBegin_PanicLeavesNoSession(t *testing.T) {
	w := ethernet(t)
	w.onProve = func(uint32) { panic("probe") }
	func() {
		defer func() { _ = recover() }()
		_, _ = Begin(context.Background(), []ExpectedGateway{gwA})
	}()
	sharedHub.mu.Lock()
	defer sharedHub.mu.Unlock()
	if len(sharedHub.sessions) != 0 {
		t.Fatal("the session outlived the panic")
	}
}

func TestProof_HasTheDeadlineAndTheInterface(t *testing.T) {
	ethernet(t)
	inner := proveGateway
	calls := 0
	proveGateway = func(ctx context.Context, iface gatewayproof.Interface, gateway netip.Addr) (net.HardwareAddr, error) {
		calls++
		deadline, ok := ctx.Deadline()
		if left := time.Until(deadline); !ok || left > ProveTimeout || left < ProveTimeout-time.Second {
			t.Errorf("deadline in %s, set %v", left, ok)
		}
		if iface != (gatewayproof.Interface{Name: "Ethernet", Index: 4, Source: addr("192.168.1.57")}) || gateway != addr("192.168.1.1") {
			t.Errorf("proved %v on %v", gateway, iface)
		}
		return inner(ctx, iface, gateway)
	}
	if err := begin(t).Reprove(context.Background()); err != nil || calls != 2 {
		t.Fatal(err, calls)
	}
}

func TestSession_WatchedChangeCancels(t *testing.T) {
	for name, mutate := range map[string]attMutation{
		"link down": dropIndex(4), "address": setLocal(4, "192.168.1.60/24"), "prefix": setLocal(4, "192.168.1.57/25"),
		"default route": setGateway(4, "192.168.1.254"), "cached MAC differs": setCachedMAC(4, otherMAC),
		"read error, no rows": failRead(errors.New("netlink dump failed")),
	} {
		t.Run(name, func(t *testing.T) {
			w := ethernet(t)
			s := begin(t)
			w.apply(mutate)
			w.fire(t)
			waitRecheck(t)
			if !changed(s) {
				t.Fatal(context.Cause(s.Context()))
			}
			if err := s.Reprove(context.Background()); !errors.Is(err, ErrNetworkChanged) || w.proveCalls(4) != 1 {
				t.Fatalf("a cancelled session proved again: %v", err)
			}
		})
	}
}

func TestSession_PartialReadErrorWithRowsDoesNotCancel(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	w.apply(func(w *world) { w.complete, w.readErr = false, errors.New("one neighbour row") })
	w.fire(t)
	waitRecheck(t)
	if s.Context().Err() != nil {
		t.Fatal(context.Cause(s.Context()))
	}
}

func TestSession_OtherInterfaceChangeDoesNotCancel(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	w.apply(dropIndex(7))
	w.fire(t)
	waitRecheck(t)
	if s.Context().Err() != nil {
		t.Fatal("cancelled by a change on another interface")
	}
}

// The proof on Windows deletes the gateway's neighbour entry and resolves it
// again, and macOS tells of neighbour entries, without counting them as a report. A
// recheck in the moment without an entry must cancel neither this session nor
// another one.
func TestSession_ProofOnTheWireDoesNotCancelAnySession(t *testing.T) {
	w := ethernet(t)
	first, other := begin(t), begin(t)
	var rechecks int
	w.onProve = func(index uint32) {
		w.apply(setCachedMAC(index, "")) // the entry is gone
		w.tell(t)
		waitRecheck(t)
		rechecks++
		w.apply(setCachedMAC(index, goodMAC)) // and resolved again
		w.tell(t)
		waitRecheck(t)
	}
	for range 2 {
		if err := first.Reprove(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	third := begin(t) // a proof of a session that is only starting
	if rechecks != 3 || first.Context().Err() != nil || other.Context().Err() != nil || third.Context().Err() != nil {
		t.Fatal(rechecks, context.Cause(first.Context()), context.Cause(other.Context()), context.Cause(third.Context()))
	}
}

func TestReprove_GatewaySwapFails(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	w.setProof(4, otherMAC)
	if err := s.Reprove(context.Background()); !errors.Is(err, ErrNetworkChanged) || !changed(s) {
		t.Fatal(err)
	}
}

func TestReprove_NoAnswerOrErrorFails(t *testing.T) {
	for name, cause := range map[string]error{"silent": gatewayproof.ErrNoAnswer, "denied": errDenied} {
		t.Run(name, func(t *testing.T) {
			w := ethernet(t)
			s := begin(t)
			w.setProofErr(4, cause)
			if err := s.Reprove(context.Background()); !errors.Is(err, ErrNetworkChanged) || !strings.Contains(err.Error(), cause.Error()) || !changed(s) {
				t.Fatal(err)
			}
		})
	}
}

func TestReprove_CallerCancelFails(t *testing.T) {
	ethernet(t)
	s := begin(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := s.Reprove(ctx); !errors.Is(err, ErrNetworkChanged) || !changed(s) {
		t.Fatal(err)
	}
}

// A change that arrives while the gateway answers is not lost.
func TestReprove_ChangeWhileProvingFails(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	w.mu.Lock()
	w.onProve = func(uint32) { w.apply(setGateway(4, "192.168.1.254")); w.fire(t); waitRecheck(t) }
	w.mu.Unlock()
	if err := s.Reprove(context.Background()); !errors.Is(err, ErrNetworkChanged) {
		t.Fatal(err)
	}
}

func TestReprove_SameGatewayPasses(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	if err := s.Reprove(context.Background()); err != nil || w.proveCalls(4) != 2 || s.Context().Err() != nil {
		t.Fatal(err, w.proveCalls(4))
	}
}

func TestReprove_AfterCloseFails(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	s.Close()
	if err := s.Reprove(context.Background()); !errors.Is(err, ErrNetworkChanged) || w.proveCalls(4) != 1 {
		t.Fatal(err)
	}
}

func TestClose_CancelsWithoutNetworkChanged(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	s.Close()
	s.Close()
	w.apply(dropIndex(4))
	w.fire(t)
	waitRecheck(t)
	if cause := context.Cause(s.Context()); cause != context.Canceled {
		t.Fatal(cause)
	}
}

// nameReader is a reader with only the parts nameserversFrom uses.
type nameReader struct {
	networkcontext.Reader
	resolvers []networkcontext.ResolverRow
	err       error
}

func (nameReader) Contexts(context.Context) (networkcontext.Manifest, error) {
	return networkcontext.Manifest{Contexts: []networkcontext.Context{{ContextKey: "c"}}}, nil
}
func (nameReader) Interfaces(context.Context, networkcontext.Context) (networkcontext.Section[networkcontext.InterfaceRow], error) {
	return networkcontext.Section[networkcontext.InterfaceRow]{Rows: []networkcontext.InterfaceRow{{InterfaceKey: "eth", OSIndex: 4}, {InterfaceKey: "wifi", OSIndex: 7}}}, nil
}
func (r nameReader) Resolvers(context.Context, networkcontext.Context) (networkcontext.Section[networkcontext.ResolverRow], error) {
	return networkcontext.Section[networkcontext.ResolverRow]{Rows: r.resolvers}, r.err
}

func TestNameservers(t *testing.T) {
	eth, wifi := "eth", "wifi"
	row := func(address string, key *string) networkcontext.ResolverRow {
		return networkcontext.ResolverRow{Address: address, InterfaceKey: key, Port: 53, IsLocalStub: strings.HasPrefix(address, "127.")}
	}
	list := func(s ...string) (out []netip.AddrPort) {
		for _, a := range s {
			out = append(out, netip.MustParseAddrPort(a))
		}
		return out
	}
	all := []networkcontext.ResolverRow{row("127.0.0.53", &eth), row("fe80::1", &eth), row("192.168.1.1", &eth), row("192.168.1.1", &eth), row("10.1.2.100", &wifi), row("203.0.113.20", nil), row("127.0.0.53", nil)}
	for name, c := range map[string]struct {
		rows  []networkcontext.ResolverRow
		index uint32
		err   error
		want  []netip.AddrPort
		own   bool
	}{
		"own servers only":           {rows: all, index: 4, want: list("192.168.1.1:53"), own: true},
		"system-wide when none":      {rows: []networkcontext.ResolverRow{row("127.0.0.53", &eth), row("10.1.2.100", &wifi), row("203.0.113.20", nil)}, index: 4, want: list("203.0.113.20:53")},
		"only a stub":                {rows: []networkcontext.ResolverRow{row("127.0.0.53", nil)}, index: 4},
		"unknown interface":          {rows: all, index: 9},
		"rows beside an error count": {rows: all, index: 7, err: errors.New("partial"), want: list("10.1.2.100:53"), own: true},
	} {
		if got := nameserversFrom(context.Background(), nameReader{resolvers: c.rows, err: c.err}, c.index); !slices.Equal(got.servers, c.want) || got.own != c.own {
			t.Errorf("%s: %v, want %v", name, got, c.want)
		}
	}
}

func setLink(index uint32, l linkState) attMutation {
	return func(w *world) { w.links[index] = l }
}

// What a pulled cable leaves behind on Linux: the same attachments.
func TestSession_LostLinkCancels(t *testing.T) {
	up := linkState{running: true, changes: 2, counted: true}
	for name, c := range map[string]struct {
		now  linkState
		lost bool
	}{
		"not running":           {linkState{changes: 3, counted: true}, true},
		"down and up again":     {linkState{running: true, changes: 4, counted: true}, true},
		"count not readable":    {linkState{running: true}, true},
		"nothing happened":      {up, false},
		"not running, no count": {linkState{}, true},
	} {
		t.Run(name, func(t *testing.T) {
			w := ethernet(t)
			w.apply(setLink(4, up))
			s := begin(t)
			w.apply(setLink(4, c.now))
			w.fire(t)
			waitRecheck(t)
			if changed(s) != c.lost || c.lost && !strings.Contains(context.Cause(s.Context()).Error(), "link") {
				t.Fatal(context.Cause(s.Context()))
			}
		})
	}
}

func TestSession_LinkOfAnotherInterfaceDoesNotCancel(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	w.apply(setLink(7, linkState{}))
	w.fire(t)
	waitRecheck(t)
	if s.Context().Err() != nil {
		t.Fatal(context.Cause(s.Context()))
	}
}

func TestSession_UnreadableLinkCancels(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	w.apply(func(w *world) { w.linkErr = errDenied })
	w.fire(t)
	waitRecheck(t)
	if !changed(s) {
		t.Fatal("goes on without knowing the link")
	}
}

func TestBegin_WithoutLinkStateFails(t *testing.T) {
	w := ethernet(t)
	w.apply(func(w *world) { w.linkErr = errDenied })
	if s, err := Begin(context.Background(), []ExpectedGateway{gwA}); s != nil || err == nil || w.proveCalls(4) != 0 {
		t.Fatal(s, err, w.proveCalls(4))
	}
}

// A link that went down and up during the proof, which nothing reported yet.
func TestBegin_LinkLostWhileProvingFails(t *testing.T) {
	w := ethernet(t)
	w.apply(setLink(4, linkState{running: true, changes: 2, counted: true}))
	w.onProve = func(uint32) { w.apply(setLink(4, linkState{running: true, changes: 4, counted: true})) }
	if _, err := Begin(context.Background(), []ExpectedGateway{gwA}); !errors.Is(err, ErrNetworkChanged) {
		t.Fatal(err)
	}
}

// The same addressing on another interface is not the proven one.
func TestSession_SameAddressingOnAnotherInterfaceDoesNotCount(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	w.apply(change(4, func(a *netattach.Attachment) { a.InterfaceIndex = 9 }))
	w.fire(t)
	waitRecheck(t)
	if !changed(s) {
		t.Fatal("the interface index was not compared")
	}
}

// A change ends a proof that is still waiting for its answer.
func TestReprove_ChangeEndsAWaitingProof(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	waits := make(chan struct{})
	proveGateway = func(ctx context.Context, _ gatewayproof.Interface, _ netip.Addr) (net.HardwareAddr, error) {
		close(waits)
		<-ctx.Done()
		return nil, ctx.Err()
	}
	done := make(chan error, 1)
	began := time.Now()
	go func() { done <- s.Reprove(context.Background()) }()
	<-waits
	w.apply(dropIndex(4))
	w.fire(t)
	if err := <-done; !errors.Is(err, ErrNetworkChanged) || time.Since(began) > ProveTimeout/2 {
		t.Fatal(err, time.Since(began))
	}
	waitFor(t, "the proof to end", func() bool { s.proof.mu.Lock(); defer s.proof.mu.Unlock(); return s.proof.running == nil })
}

// The routing table of macOS is read up to a limit. The run still ends, but not
// as if the network had changed.
func TestSession_TooLargeTableSaysSo(t *testing.T) {
	limit := errors.Join(networkcontext.ErrLimit)
	w := ethernet(t)
	s := begin(t)
	w.apply(failRead(limit))
	w.fire(t)
	waitRecheck(t)
	if cause := context.Cause(s.Context()); !changed(s) || !errors.Is(cause, networkcontext.ErrLimit) || !strings.Contains(cause.Error(), "too large") || strings.Contains(cause.Error(), "changed") {
		t.Fatal(cause)
	}
	if _, err := Begin(context.Background(), []ExpectedGateway{gwA}); err == nil || !strings.Contains(err.Error(), "too large") {
		t.Fatal(err)
	}
}

// Windows and macOS count no link changes: there the running flag alone tells.
func TestSession_LostLinkWithoutACountCancels(t *testing.T) {
	w := ethernet(t)
	s := begin(t)
	w.apply(setLink(4, linkState{}))
	w.fire(t)
	waitRecheck(t)
	if !changed(s) {
		t.Fatal("goes on without its link")
	}
}
