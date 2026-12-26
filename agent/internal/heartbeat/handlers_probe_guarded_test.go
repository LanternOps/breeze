package heartbeat

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net"
	"net/http"
	"net/netip"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/discovery"
	"github.com/breeze-rmm/agent/internal/netguard"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/snmppoll"
	"github.com/breeze-rmm/agent/internal/wire"
)

type guardedCheckCase struct {
	name, base, typ string
	fields          map[string]any
	keys            []string // of an online result
}

func (c guardedCheckCase) payload() map[string]any { return guardedPayload(c.fields) }

// guardedChecks are the five commands.
var guardedChecks = []guardedCheckCase{
	{"ping", tools.CmdNetworkPing, tools.CmdNetworkPingGuarded, map[string]any{"monitorId": "m-1", "target": "192.168.1.20", "timeout": float64(1)}, []string{"monitorId", "replies", "responseMs", "sent", "status"}},
	{"tcp", tools.CmdNetworkTcpCheck, tools.CmdNetworkTcpCheckGuarded, map[string]any{"monitorId": "m-1", "target": "192.168.1.20", "port": float64(22)}, []string{"monitorId", "responseMs", "status"}},
	{"http", tools.CmdNetworkHttpCheck, tools.CmdNetworkHttpCheckGuarded, map[string]any{"monitorId": "m-1", "url": "http://u:s3cret@192.168.1.20/x?token=s3cret"},
		[]string{"monitorId", "responseMs", "sslObservedHost", "sslRequestedUrl", "sslState", "status", "statusCode"}},
	{"dns", tools.CmdNetworkDnsCheck, tools.CmdNetworkDnsCheckGuarded, map[string]any{"monitorId": "m-1", "hostname": "nas.example"}, nil},
	{"snmp", tools.CmdSnmpPoll, tools.CmdSnmpPollGuarded, map[string]any{"deviceId": "d-1", "target": "192.168.1.20", "community": "s3cret", "oids": []any{"1.3.6.1.2.1.1.5.0"}},
		[]string{"deviceId", "metrics", "protocol"}},
}

func guardedCommand(name string, changes ...any) Command {
	for _, c := range guardedChecks {
		if c.name == name {
			cmd := Command{ID: "c-1", Type: c.typ, Payload: c.payload()}
			for i := 0; i+1 < len(changes); i += 2 {
				cmd.Payload[changes[i].(string)] = changes[i+1]
			}
			return cmd
		}
	}
	panic(name)
}

func guardedPayload(fields map[string]any) map[string]any {
	p := maps.Clone(fields)
	p["expectedNetwork"] = expectedGateways(fixtureGateway())
	return p
}

// probeRun is one run of a guarded check with a scripted guard. What was called is in
// trace, in order.
type probeRun struct {
	t       *testing.T
	trace   []string
	binding netguard.Binding

	acquireErr, attemptErr error
	// Per run of the check, from the first; a missing entry is the zero value.
	unanswered []bool
	disturbed  []bool
	moved      []bool
	movedErr   error
	failures   []error
	confirmErr []error
	during     func()
	metrics    []snmppoll.SNMPMetric
	runs       int
}

func at[T any](list []T, i int) (v T) {
	if i >= 0 && i < len(list) {
		return list[i]
	}
	return v
}

func newProbeRun(t *testing.T) *probeRun {
	t.Helper()
	mac, _ := net.ParseMAC("a4:2b:b0:11:22:9c")
	r := &probeRun{t: t, binding: netguard.Binding{NetworkID: "net-1", GatewayID: "gw-1", GatewayAddress: netip.MustParseAddr("192.168.1.1"), GatewayMAC: mac,
		InterfaceName: "Ethernet", InterfaceIndex: 4, SourceAddress: netip.MustParseAddr("192.168.1.10")}}
	acquire, bound := acquireGuard, newBoundNet
	t.Cleanup(func() { acquireGuard, newBoundNet = acquire, bound })
	acquireGuard = func(_ context.Context, e []netguard.ExpectedGateway) (guardLease, error) {
		r.note("acquire")
		if len(e) != 1 || e[0].NetworkID != "net-1" || e[0].Address != r.binding.GatewayAddress {
			t.Errorf("Acquire was given %+v", e)
		}
		if r.acquireErr != nil {
			return nil, r.acquireErr
		}
		return probeLease{r}, nil
	}
	newBoundNet = func(guardAttempt) monitorNet { return &scriptedNet{r: r} }
	return r
}

func (r *probeRun) note(s string) { r.trace = append(r.trace, s) }

type probeLease struct{ r *probeRun }

func (l probeLease) Binding() netguard.Binding { return l.r.binding }
func (l probeLease) Release()                  { l.r.note("release") }
func (l probeLease) Attempt() (guardAttempt, error) {
	l.r.note("attempt")
	if l.r.attemptErr != nil {
		return nil, l.r.attemptErr
	}
	l.r.runs++
	return &probeAttempt{r: l.r, run: l.r.runs - 1}, nil
}
func (l probeLease) Confirm(_ context.Context, answered bool) error {
	l.r.note(fmt.Sprintf("confirm %t", answered))
	return at(l.r.confirmErr, l.r.runs-1)
}

type probeAttempt struct {
	r     *probeRun
	run   int
	ended bool
}

func (a *probeAttempt) Context() context.Context  { return context.Background() }
func (a *probeAttempt) Binding() netguard.Binding { return a.r.binding }
func (a *probeAttempt) WithTimeout(d time.Duration) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), d)
}
func (a *probeAttempt) Nameservers() ([]netip.AddrPort, bool) { return a.r.binding.Nameservers, true }
func (a *probeAttempt) NameserversMoved() (bool, error)       { return at(a.r.moved, a.run), a.r.movedErr }
func (a *probeAttempt) Now() time.Time                        { return time.Now() }
func (a *probeAttempt) Fail(err error)                        { a.r.t.Errorf("Fail: %v", err) }
func (a *probeAttempt) Failure() error                        { return at(a.r.failures, a.run) }
func (a *probeAttempt) Disturbed() bool                       { return at(a.r.disturbed, a.run) }
func (a *probeAttempt) End() {
	if !a.ended {
		a.r.note("end")
	}
	a.ended = true
}

// scriptedNet answers for every type, or for none, as the run says.
type scriptedNet struct {
	recordingNet
	r *probeRun
}

func (n *scriptedNet) answers() bool {
	n.r.note("probe")
	if n.r.during != nil {
		n.r.during()
	}
	return !at(n.r.unanswered, n.r.runs-1)
}

type closedConn struct{ net.Conn }

func (closedConn) Close() error { return nil }

func (n *scriptedNet) ping(ip net.IP, _ int, _ time.Duration) []discovery.PingResult {
	if !n.answers() {
		return nil
	}
	return []discovery.PingResult{{IP: ip, RTT: time.Millisecond}}
}

func (n *scriptedNet) dialTCP(_, port string, _ time.Duration) (net.Conn, error) {
	if port != "22" { // the fallback of the ping
		return nil, errNoRoute
	}
	if !n.answers() {
		return nil, errNoRoute
	}
	return closedConn{}, nil
}

func (n *scriptedNet) collectSNMP(snmppoll.SNMPDevice) ([]snmppoll.SNMPMetric, error) {
	if !n.answers() {
		return nil, errNoRoute
	}
	return n.r.metrics, nil
}

func (n *scriptedNet) resolver(_ string, timeout time.Duration) (*net.Resolver, context.Context, context.CancelFunc, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	n.answers()
	return &net.Resolver{PreferGo: true, Dial: func(context.Context, string, string) (net.Conn, error) { return nil, errNoRoute }}, ctx, cancel, nil
}

func (r *probeRun) run(cmd Command) tools.CommandResult { return handlerRegistry[cmd.Type](nil, cmd) }

// wantRefused: the code, no proof, no status of the target, and exactly these stages.
func (r *probeRun) wantRefused(res tools.CommandResult, code wire.CommandErrorCode, stages ...string) {
	r.t.Helper()
	if res.Status != "failed" || res.ErrorCode != code || res.Error == "" || res.Stdout != "" {
		r.t.Fatalf("result %+v", res)
	}
	raw, _ := json.Marshal(res)
	ws, _ := json.Marshal(toWSCommandResult("c-1", res))
	for _, word := range []string{"verifiedNetwork", "offline", "degraded", "s3cret"} {
		if bytes.Contains(raw, []byte(word)) || bytes.Contains(ws, []byte(word)) {
			r.t.Fatalf("%q in a refusal: %s", word, raw)
		}
	}
	if !slices.Equal(r.trace, stages) {
		r.t.Fatalf("stages %v, want %v", r.trace, stages)
	}
}

func each(t *testing.T, f func(t *testing.T, name string)) {
	for _, c := range guardedChecks {
		t.Run(c.name, func(t *testing.T) { f(t, c.name) })
	}
}

var oneRun = []string{"acquire", "attempt", "probe", "end"}

func verifiedOnBothTransports(t *testing.T, res tools.CommandResult) {
	t.Helper()
	ws := roundTrip(t, toWSCommandResult("c-1", res).Result)
	if !reflect.DeepEqual(ws["verifiedNetwork"], any(fixtureVerified)) {
		t.Fatalf("over the WebSocket %v", ws)
	}
	raw := roundTrip(t, res)
	body, _ := raw["result"].(map[string]any)
	if out, _ := raw["stdout"].(string); out != "" {
		body = stdoutMap(t, out)
	}
	if !reflect.DeepEqual(body["verifiedNetwork"], any(fixtureVerified)) {
		t.Fatalf("over REST %v", raw)
	}
}

func TestGuardedProbe_SuccessAddsVerifiedNetwork(t *testing.T) {
	for _, c := range guardedChecks {
		if c.keys == nil {
			continue // the fake has no DNS server; TestBoundDNS has
		}
		t.Run(c.name, func(t *testing.T) {
			r := newProbeRun(t)
			cmd := guardedCommand(c.name)
			useHTTP(r)
			res := r.run(cmd)
			if want := append(slices.Clone(oneRun), "confirm true", "release"); res.Status != "completed" || !slices.Equal(r.trace, want) {
				t.Fatalf("%+v\n%v", res, r.trace)
			}
			verifiedOnBothTransports(t, res)
			body := stdoutMap(t, res.Stdout)
			delete(body, "verifiedNetwork")
			if keys := slices.Sorted(maps.Keys(body)); !slices.Equal(keys, c.keys) {
				t.Fatalf("keys %v", keys)
			}
		})
	}
}

// httpNet answers each request with 200.
type httpNet struct{ *scriptedNet }

func (n httpNet) httpClient(config *tls.Config, timeout time.Duration) (*http.Client, context.Context, func()) {
	client, ctx, done := n.recordingNet.httpClient(config, timeout)
	client.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if !n.answers() {
			return nil, errNoRoute
		}
		return &http.Response{StatusCode: http.StatusOK, Body: http.NoBody, Request: r}, nil
	})
	return client, ctx, done
}

func useHTTP(r *probeRun) {
	newBoundNet = func(guardAttempt) monitorNet { return httpNet{&scriptedNet{r: r}} }
}

// A target that does not answer counts once the gateway answered again after the
// probe, and only then.
func TestGuardedProbe_UnansweredNeedsAProofAfterwards(t *testing.T) {
	each(t, func(t *testing.T, name string) {
		r := newProbeRun(t)
		useHTTP(r)
		r.unanswered = []bool{true}
		res := r.run(guardedCommand(name))
		if want := append(slices.Clone(oneRun), "confirm false", "release"); !slices.Equal(r.trace, want) {
			t.Fatalf("%v", r.trace)
		}
		verifiedOnBothTransports(t, res)
		if name == "snmp" {
			body := roundTrip(t, res.Result)
			if res.Status != "failed" || res.Stdout != "" || res.ErrorCode != "" || body["success"] != false || body["deviceId"] != "d-1" {
				t.Fatalf("%+v", res)
			}
		} else if body := stdoutMap(t, res.Stdout); res.Status != "completed" || body["status"] != "offline" || body["monitorId"] != "m-1" {
			t.Fatalf("%+v", res)
		}

		r = newProbeRun(t)
		useHTTP(r)
		r.unanswered, r.confirmErr = []bool{true}, []error{netguard.ErrNetworkChanged}
		r.wantRefused(r.run(guardedCommand(name)), wire.ErrCodeNetworkChanged, append(slices.Clone(oneRun), "confirm false", "release")...)
	})
}

func TestGuardedProbe_ALostSessionTakesTheAnswerBack(t *testing.T) {
	each(t, func(t *testing.T, name string) {
		if name == "dns" {
			t.Skip("the fake has no DNS server; TestBoundDNS has")
		}
		r := newProbeRun(t)
		useHTTP(r)
		r.confirmErr = []error{netguard.ErrNetworkChanged}
		r.wantRefused(r.run(guardedCommand(name)), wire.ErrCodeNetworkChanged, append(slices.Clone(oneRun), "confirm true", "release")...)
	})
}

// What the guard itself cut says nothing about the target: once more, and then no
// status at all.
func TestGuardedProbe_ADisturbedRunIsRepeatedOnce(t *testing.T) {
	each(t, func(t *testing.T, name string) {
		again := append(slices.Clone(oneRun), "confirm false", "attempt", "probe", "end")

		r := newProbeRun(t)
		useHTTP(r)
		r.unanswered, r.disturbed = []bool{true, true}, []bool{true, true}
		r.wantRefused(r.run(guardedCommand(name)), wire.ErrCodeNetworkChanged, append(slices.Clone(again), "confirm false", "release")...)

		// The second run is undisturbed, so its outcome is the target's own.
		r = newProbeRun(t)
		useHTTP(r)
		r.unanswered, r.disturbed = []bool{true, true}, []bool{true}
		res := r.run(guardedCommand(name))
		if want := append(slices.Clone(again), "confirm false", "release"); !slices.Equal(r.trace, want) {
			t.Fatal(r.trace)
		}
		verifiedOnBothTransports(t, res)

		if name == "dns" {
			return
		}
		r = newProbeRun(t)
		useHTTP(r)
		r.unanswered, r.disturbed = []bool{true}, []bool{true}
		res = r.run(guardedCommand(name))
		if want := append(slices.Clone(again), "confirm true", "release"); res.Status != "completed" || !slices.Equal(r.trace, want) {
			t.Fatalf("%+v %v", res, r.trace)
		}

		// An answer counts, also in a disturbed run.
		r = newProbeRun(t)
		useHTTP(r)
		r.disturbed = []bool{true}
		res = r.run(guardedCommand(name))
		if want := append(slices.Clone(oneRun), "confirm true", "release"); res.Status != "completed" || !slices.Equal(r.trace, want) {
			t.Fatalf("%+v %v", res, r.trace)
		}
	})
}

func TestGuardedHTTP_OnlyReadingRequestsAreRepeated(t *testing.T) {
	for method, runs := range map[string]int{"": 2, "GET": 2, "HEAD": 2, "POST": 1, "PUT": 1, "DELETE": 1, "OPTIONS": 1, "get": 1} {
		t.Run("method "+method, func(t *testing.T) {
			r := newProbeRun(t)
			useHTTP(r)
			r.unanswered, r.disturbed = []bool{true, true}, []bool{true, true}
			res := r.run(guardedCommand("http", "method", method))
			if res.ErrorCode != wire.ErrCodeNetworkChanged || r.runs != runs {
				t.Fatalf("%d runs, %+v", r.runs, res)
			}
		})
	}
}

func TestGuardedSNMP_ALostRowNeedsAProofAfterwards(t *testing.T) {
	for code, answered := range map[string]bool{"": true, snmppoll.ErrCodeNoSuchObject: true, snmppoll.ErrCodeTruncated: true, snmppoll.ErrCodeTimeout: false, snmppoll.ErrCodeWalkFailed: false} {
		t.Run("row "+code, func(t *testing.T) {
			r := newProbeRun(t)
			r.metrics = []snmppoll.SNMPMetric{{OID: "1.3.6.1.2.1.1.5.0"}, {OID: "1.3.6.1.2.1.1.3.0", Error: code}}
			res := r.run(guardedCommand("snmp"))
			if want := append(slices.Clone(oneRun), fmt.Sprintf("confirm %t", answered), "release"); res.Status != "completed" || !slices.Equal(r.trace, want) {
				t.Fatalf("%+v %v", res, r.trace)
			}
		})
	}
}

func TestGuardedProbe_Mismatch(t *testing.T) {
	each(t, func(t *testing.T, name string) {
		r := newProbeRun(t)
		r.acquireErr = &netguard.MismatchError{Observed: []netguard.ObservedGateway{{InterfaceName: "Ethernet", Address: netip.MustParseAddr("10.1.2.100")}}}
		res := r.run(guardedCommand(name))
		r.wantRefused(res, wire.ErrCodeNetworkMismatch, "acquire")
		want := map[string]any{"observedGateways": []any{map[string]any{"interfaceName": "Ethernet", "address": "10.1.2.100", "mac": nil}}}
		if got := roundTrip(t, res.Result); !reflect.DeepEqual(got, want) {
			t.Fatal(got)
		}
	})
}

func TestGuardedProbe_WhateverTheGuardCannotTellIsNetworkChanged(t *testing.T) {
	each(t, func(t *testing.T, name string) {
		r := newProbeRun(t)
		r.acquireErr = netguard.ErrWatchUnavailable
		r.wantRefused(r.run(guardedCommand(name)), wire.ErrCodeNetworkChanged, "acquire")

		r = newProbeRun(t)
		r.attemptErr = netguard.ErrNetworkChanged
		r.wantRefused(r.run(guardedCommand(name)), wire.ErrCodeNetworkChanged, "acquire", "attempt", "release")

		// The binding was why the probe did not run.
		r = newProbeRun(t)
		useHTTP(r)
		r.unanswered, r.failures = []bool{true}, []error{netguard.ErrNoNameserver}
		res := r.run(guardedCommand(name))
		r.wantRefused(res, wire.ErrCodeNetworkChanged, append(slices.Clone(oneRun), "release")...)
		if res.Error != netguard.ErrNoNameserver.Error() {
			t.Fatal(res.Error)
		}
	})
}

func TestGuardedProbe_PanicReleasesTheLease(t *testing.T) {
	each(t, func(t *testing.T, name string) {
		r := newProbeRun(t)
		useHTTP(r)
		r.during = func() { panic("community s3cret") }
		r.wantRefused(r.run(guardedCommand(name)), wire.ErrCodeNetworkChanged, append(slices.Clone(oneRun), "release")...)
	})
}

func TestGuardedProbe_MalformedPayloadNeverAcquires(t *testing.T) {
	bad := map[string][][]any{
		"ping": {{"target", nil}, {"target", ""}, {"target", "fe80::1"}, {"target", "::ffff:192.168.1.20"}, {"target", "fe80::1%eth0"}},
		"tcp":  {{"target", nil}, {"target", "::1"}, {"target", "[::1]"}, {"port", float64(0)}, {"port", float64(65536)}},
		"http": {{"url", nil}, {"url", "http://u:s3cret@[bad/"}, {"url", "ftp://192.168.1.20/s3cret"}, {"url", "s3cret"}, {"url", "http:///s3cret"}, {"url", "http://192.168.1.20:0/"}, {"url", "http://192.168.1.20:99999/s3cret"},
			{"url", "http://[fe80::1]/"}, {"url", "https://[::ffff:192.168.1.20]:8443/"}},
		"dns": {{"hostname", nil}, {"nameserver", "fe80::53"}, {"nameserver", "[fe80::53]:53"}, {"nameserver", "192.168.1.53:0"},
			{"nameserver", "192.168.1.53:x"}, {"nameserver", ":53"}},
		"snmp": {{"target", nil}, {"target", "fe80::1"}, {"port", float64(0)}, {"port", float64(70000)}},
	}
	each(t, func(t *testing.T, name string) {
		for _, changes := range append(bad[name], []any{"expectedNetwork", nil}, []any{"expectedNetwork", expectedGateways()},
			[]any{"expectedNetwork", expectedGateways(fixtureGateway(), fixtureGateway("mac", "zz"))}) {
			r := newProbeRun(t)
			r.wantRefused(r.run(guardedCommand(name, changes...)), wire.ErrCodeInvalidArgument)
		}
	})
}

func TestUnguardedProbeResultsHaveNoVerifiedNetwork(t *testing.T) {
	previous := unguardedNet
	t.Cleanup(func() { unguardedNet = previous })
	for _, c := range guardedChecks {
		r := newProbeRun(t)
		unguardedNet = httpNet{&scriptedNet{r: r}}
		res := handlerRegistry[c.base](nil, Command{ID: "c-1", Type: c.base, Payload: c.payload()})
		if raw, _ := json.Marshal(res); res.Status != "completed" || bytes.Contains(raw, []byte("verifiedNetwork")) || !slices.Equal(r.trace, []string{"probe"}) {
			t.Errorf("%s: %s %v", c.base, raw, r.trace)
		}
	}
}

// acquireGuard and Attempt hand on no typed nil.
func TestAcquireGuard_RefusalIsANilLease(t *testing.T) {
	l, err := acquireGuard(canceledContext(), nil)
	if err == nil || l != nil {
		t.Fatalf("%v %v", l, err)
	}
}

func TestGuardRefusalKeepsTheReason(t *testing.T) {
	res := guardRefusal(errDisturbed, 1)
	if !errors.Is(errDisturbed, netguard.ErrNetworkChanged) || !strings.Contains(res.Error, "while the check ran") {
		t.Fatalf("%+v", res)
	}
}

// Other DNS servers than those that were asked are a disturbance, for every type. A
// good answer does not need them read again.
func TestGuardedProbe_NameServersThatMovedDisturbARun(t *testing.T) {
	each(t, func(t *testing.T, name string) {
		r := newProbeRun(t)
		useHTTP(r)
		r.unanswered, r.moved = []bool{true, true}, []bool{true, true}
		r.wantRefused(r.run(guardedCommand(name)), wire.ErrCodeNetworkChanged,
			"acquire", "attempt", "probe", "end", "confirm false", "attempt", "probe", "end", "confirm false", "release")
		r = newProbeRun(t)
		useHTTP(r)
		r.unanswered, r.moved = []bool{true, true}, []bool{true}
		if res := r.run(guardedCommand(name)); r.runs != 2 || res.ErrorCode != "" {
			t.Fatalf("%d runs, %+v", r.runs, res)
		} else {
			verifiedOnBothTransports(t, res)
		}
		// They could not be read.
		r = newProbeRun(t)
		useHTTP(r)
		r.unanswered, r.movedErr = []bool{true}, netguard.ErrNetworkChanged
		r.wantRefused(r.run(guardedCommand(name)), wire.ErrCodeNetworkChanged, "acquire", "attempt", "probe", "end", "release")
	})
	r := newProbeRun(t)
	r.moved, r.movedErr = []bool{true}, netguard.ErrNetworkChanged
	if res := r.run(guardedCommand("tcp")); r.runs != 1 || res.Error != "" {
		t.Fatalf("%d runs, %+v", r.runs, res)
	}
}
