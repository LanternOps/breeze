package heartbeat

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/discovery"
	"github.com/breeze-rmm/agent/internal/netguard"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/websocket"
	"github.com/breeze-rmm/agent/internal/wire"
)

const guardedJob = "20000000-0000-4000-8000-000000000001"

var fixtureVerified = map[string]any{
	"networkId": "net-1", "gatewayId": "gw-1", "gatewayAddress": "192.168.1.1",
	"gatewayMac": "a4:2b:b0:11:22:9c", "interfaceName": "Ethernet",
}

func fixtureGateway(changes ...string) map[string]any {
	g := map[string]any{"networkId": "net-1", "gatewayId": "gw-1", "address": "192.168.1.1", "mac": "a4:2b:b0:11:22:9c"}
	for i := 0; i+1 < len(changes); i += 2 {
		g[changes[i]] = changes[i+1]
	}
	return g
}

func expectedGateways(list ...any) map[string]any {
	if list == nil {
		list = []any{}
	}
	return map[string]any{"gateways": list}
}

// guardedRun is one run of the handler with everything below it replaced. What
// was called is in trace, in order.
type guardedRun struct {
	mu       sync.Mutex
	trace    []string
	bodies   []map[string]any
	ctx      context.Context
	cancel   context.CancelCauseFunc
	binding  netguard.Binding
	reproves int

	beginErr       error
	reproveFailsOn int
	// at runs inside the named stage, after it is noted.
	at       map[string]func()
	payload  map[string]any
	targets  int
	hosts    []discovery.DiscoveredHost
	scanErr  error
	passErr  error
	expected []netguard.ExpectedGateway
}

func (r *guardedRun) note(stage string) {
	r.mu.Lock()
	r.trace = append(r.trace, stage)
	r.mu.Unlock()
	if f := r.at[stage]; f != nil {
		f()
	}
}

func (r *guardedRun) Context() context.Context  { return r.ctx }
func (r *guardedRun) Binding() netguard.Binding { return r.binding }
func (r *guardedRun) Close()                    { r.note("close"); r.cancel(context.Canceled) }
func (r *guardedRun) Reprove(context.Context) error {
	r.note("reprove")
	if r.reproves++; r.reproves == r.reproveFailsOn {
		r.cancel(netguard.ErrNetworkChanged)
	}
	return context.Cause(r.ctx)
}

func newGuardedRun(t *testing.T) *guardedRun {
	t.Helper()
	r := &guardedRun{at: map[string]func(){}, targets: 1, hosts: []discovery.DiscoveredHost{{IP: "192.168.1.20", Hostname: "DESKTOP-01"}}}
	r.ctx, r.cancel = context.WithCancelCause(context.Background())
	t.Cleanup(func() { r.cancel(context.Canceled) })
	mac, _ := net.ParseMAC("a4:2b:b0:11:22:9c")
	r.binding = netguard.Binding{NetworkID: "net-1", GatewayID: "gw-1", GatewayAddress: netip.MustParseAddr("192.168.1.1"), GatewayMAC: mac,
		InterfaceName: "Ethernet", InterfaceIndex: 4, SourceAddress: netip.MustParseAddr("192.168.1.10")}
	r.payload = map[string]any{
		"jobId": guardedJob, "subnets": []any{"192.168.1.0/24"}, "methods": []any{"ping", "snmp"}, "timeout": float64(1),
		"expectedNetwork": expectedGateways(fixtureGateway()),
		"topology": map[string]any{"acceptedAdjacencyVersions": []any{float64(2)}, "producerEpoch": strings.Repeat("a", 64), "sourceIdentity": "o:s:discovery:d",
			"deadline": time.Now().Add(10 * time.Minute).UTC().Format(time.RFC3339), "protocols": []any{"lldp", "fdb"}, "contexts": []any{"default"}, "expectedIntervalSeconds": float64(3600)},
	}

	begin, scan, pass, collect := beginGuard, runGuardedScan, runCredentialedPass, collectDiscoveryPhysical
	t.Cleanup(func() {
		beginGuard, runGuardedScan, runCredentialedPass, collectDiscoveryPhysical = begin, scan, pass, collect
	})
	beginGuard = func(_ context.Context, e []netguard.ExpectedGateway) (guardSession, error) {
		r.expected = e
		r.note("begin")
		if r.beginErr != nil {
			return nil, r.beginErr
		}
		return r, nil
	}
	// Any scanner the handler hands on must carry the binding: without one its
	// bound methods refuse to run.
	bound := func(s *discovery.Scanner) {
		if _, err := s.ScanContext(canceledContext()); errors.Is(err, discovery.ErrScanNotBound) {
			t.Error("a stage got a scanner without the binding")
		}
	}
	runGuardedScan = func(ctx context.Context, s *discovery.Scanner) ([]discovery.DiscoveredHost, error) {
		r.note("scan")
		bound(s)
		if ctx != r.ctx {
			t.Error("the scan does not run in the session's context")
		}
		return r.hosts, r.scanErr
	}
	runCredentialedPass = func(ctx context.Context, s *discovery.Scanner, h []discovery.DiscoveredHost) ([]discovery.DiscoveredHost, error) {
		r.note("credentialed")
		bound(s)
		if ctx != r.ctx {
			t.Error("the credentialed pass does not run in the session's context")
		}
		return h, r.passErr
	}
	collectDiscoveryPhysical = func(s *discovery.Scanner, ctx context.Context, _ []discovery.DiscoveredHost, _ []string, _ string) []discovery.TargetPhysical {
		r.note("physical")
		bound(s)
		if ctx != r.ctx {
			t.Error("the physical collection does not run in the session's context")
		}
		var out []discovery.TargetPhysical
		for i := range r.targets {
			out = append(out, fdbTarget("192.168.1."+string(rune('2'+i)), 1))
		}
		return out
	}
	return r
}

func (r *guardedRun) run(t *testing.T) tools.CommandResult {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(req.Body).Decode(&body)
		r.mu.Lock()
		r.bodies = append(r.bodies, body)
		r.mu.Unlock()
		r.note("post")
		report, _ := body["report"].(map[string]any)
		_ = json.NewEncoder(w).Encode(map[string]any{"accepted": true, "contentDigest": report["contentDigest"], "baseSnapshotId": report["snapshotId"], "receipts": []any{}})
	}))
	defer srv.Close()
	h := &Heartbeat{config: &config.Config{ServerURL: srv.URL, AgentID: "agent-1", AuthToken: "tok"}, client: srv.Client()}
	h.adjacencyStatePath = filepath.Join(t.TempDir(), "state.json")
	return handleNetworkDiscoveryGuarded(h, Command{ID: guardedJob, Type: tools.CmdNetworkDiscoveryGuarded, Payload: r.payload})
}

func roundTrip(t *testing.T, v any) map[string]any {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return stdoutMap(t, string(raw))
}

func stdoutMap(t *testing.T, s string) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(s), &m); err != nil {
		t.Fatalf("%q: %v", s, err)
	}
	return m
}

// wantRefused: the code, no hosts anywhere, and exactly these stages.
func (r *guardedRun) wantRefused(t *testing.T, res tools.CommandResult, code wire.CommandErrorCode, stages ...string) {
	t.Helper()
	if res.Status != "failed" || res.ErrorCode != code || res.ExitCode != 1 || res.Error == "" || res.Stdout != "" {
		t.Fatalf("result %+v", res)
	}
	if raw, _ := json.Marshal(res); bytes.Contains(raw, []byte("192.168.1.20")) || bytes.Contains(raw, []byte("DESKTOP-01")) {
		t.Fatalf("hosts in a refusal: %s", raw)
	}
	if !slices.Equal(r.trace, stages) {
		t.Fatalf("stages %v, want %v", r.trace, stages)
	}
}

func TestGuardedDiscovery_OrderIsProveScanProveCredentialsProvePost(t *testing.T) {
	r := newGuardedRun(t)
	res := r.run(t)
	want := []string{"begin", "scan", "reprove", "credentialed", "physical", "reprove", "post", "close"}
	if res.Status != "completed" || !slices.Equal(r.trace, want) {
		t.Fatalf("%+v %v", res, r.trace)
	}
	if len(r.expected) != 1 || r.expected[0].NetworkID != "net-1" || r.expected[0].GatewayID != "gw-1" ||
		r.expected[0].Address != r.binding.GatewayAddress || !bytes.Equal(r.expected[0].MAC, r.binding.GatewayMAC) {
		t.Fatalf("Begin was given %+v", r.expected)
	}
	body := stdoutMap(t, res.Stdout)
	if !reflect.DeepEqual(body["verifiedNetwork"], any(fixtureVerified)) {
		t.Fatalf("verifiedNetwork %v", body["verifiedNetwork"])
	}
	if keys := slices.Sorted(maps.Keys(body)); !slices.Equal(keys, []string{"adjacency", "hosts", "hostsDiscovered", "hostsScanned", "jobId", "verifiedNetwork"}) {
		t.Fatalf("keys %v", keys)
	}
	if len(r.bodies) != 1 || !reflect.DeepEqual(r.bodies[0]["verifiedNetwork"], any(fixtureVerified)) {
		t.Fatalf("posted %v", r.bodies)
	}
	// Both transports: the WebSocket reparse puts it in result, REST carries it in stdout.
	if ws := toWSCommandResult("c-1", res); !reflect.DeepEqual(roundTrip(t, ws.Result)["verifiedNetwork"], any(fixtureVerified)) {
		t.Fatalf("over the WebSocket %v", ws.Result)
	}
	if raw, _ := json.Marshal(res); !bytes.Contains(raw, []byte(`\"verifiedNetwork\":`)) {
		t.Fatalf("over REST %s", raw)
	}
}

func canceledContext() context.Context {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	return ctx
}

func TestGuardedDiscovery_RejectsMalformedExpectedNetwork(t *testing.T) {
	many := func(n int) []any { return slices.Repeat([]any{fixtureGateway()}, n) }
	for name, en := range map[string]any{
		"absent": nil, "not an object": "x", "no gateways": map[string]any{}, "gateways not a list": map[string]any{"gateways": "x"},
		"empty": expectedGateways(), "65 gateways": expectedGateways(many(65)...), "gateway not an object": expectedGateways("x"),
		"IPv6 address":      expectedGateways(fixtureGateway("address", "fe80::1")),
		"mapped address":    expectedGateways(fixtureGateway("address", "::ffff:192.168.1.1")),
		"no address":        expectedGateways(fixtureGateway("address", "")),
		"bad MAC":           expectedGateways(fixtureGateway("mac", "zz")),
		"8-byte MAC":        expectedGateways(fixtureGateway("mac", "a4:2b:b0:11:22:9c:00:01")),
		"empty network id":  expectedGateways(fixtureGateway("networkId", "")),
		"empty gateway id":  expectedGateways(fixtureGateway("gatewayId", "")),
		"second one is bad": expectedGateways(fixtureGateway(), fixtureGateway("mac", "")),
	} {
		t.Run(name, func(t *testing.T) {
			r := newGuardedRun(t)
			delete(r.payload, "expectedNetwork")
			if en != nil {
				r.payload["expectedNetwork"] = en
			}
			r.wantRefused(t, r.run(t), wire.ErrCodeInvalidArgument)
		})
	}
	t.Run("64 are allowed", func(t *testing.T) {
		got, err := parseExpectedNetwork(map[string]any{"expectedNetwork": expectedGateways(many(64)...)})
		if err != nil || len(got) != 64 {
			t.Fatal(len(got), err)
		}
	})
}

func TestGuardedDiscovery_BadSubnetFailsBeforeAnythingIsSent(t *testing.T) {
	r := newGuardedRun(t)
	r.payload["subnets"] = []any{}
	r.wantRefused(t, r.run(t), "")
}

func TestGuardedDiscovery_MismatchSendsNothing(t *testing.T) {
	r := newGuardedRun(t)
	mac, _ := net.ParseMAC("3c:37:86:aa:bb:10")
	r.beginErr = &netguard.MismatchError{Observed: []netguard.ObservedGateway{
		{InterfaceName: "Ethernet", Address: netip.MustParseAddr("10.1.2.100")},
		{InterfaceName: "Wi-Fi", Address: netip.MustParseAddr("192.168.1.1"), MAC: mac},
	}}
	res := r.run(t)
	r.wantRefused(t, res, wire.ErrCodeNetworkMismatch, "begin")
	want := map[string]any{"observedGateways": []any{
		map[string]any{"interfaceName": "Ethernet", "address": "10.1.2.100", "mac": nil},
		map[string]any{"interfaceName": "Wi-Fi", "address": "192.168.1.1", "mac": "3c:37:86:aa:bb:10"},
	}}
	if got := roundTrip(t, res.Result); !reflect.DeepEqual(got, want) {
		t.Fatalf("body %v", got)
	}
}

func TestGuardedDiscovery_OtherBeginErrorIsNetworkChanged(t *testing.T) {
	r := newGuardedRun(t)
	r.beginErr = netguard.ErrWatchUnavailable
	res := r.run(t)
	r.wantRefused(t, res, wire.ErrCodeNetworkChanged, "begin")
	if !strings.Contains(res.Error, netguard.ErrWatchUnavailable.Error()) || res.Result != nil {
		t.Fatalf("%+v", res)
	}
}

// A change ends the run at whatever stage it comes, also when the stage itself
// reports no error, and nothing after it happens.
func TestGuardedDiscovery_ChangeDuringAnyStage(t *testing.T) {
	full := []string{"begin", "scan", "reprove", "credentialed", "physical", "reprove", "post"}
	for i, stage := range []string{"begin", "scan", "", "credentialed", "physical", "", "post"} {
		if stage == "" {
			continue // the failed re-proves have their own test
		}
		t.Run(stage, func(t *testing.T) {
			r := newGuardedRun(t)
			r.targets = 3 // a change during the first post leaves the others unsent
			r.at[stage] = func() { r.cancel(netguard.ErrNetworkChanged) }
			r.wantRefused(t, r.run(t), wire.ErrCodeNetworkChanged, append(slices.Clone(full[:i+1]), "close")...)
		})
	}
}

func TestGuardedDiscovery_ReproveFailsBeforeCredentialedPass(t *testing.T) {
	r := newGuardedRun(t)
	r.reproveFailsOn = 1
	r.wantRefused(t, r.run(t), wire.ErrCodeNetworkChanged, "begin", "scan", "reprove", "close")
}

func TestGuardedDiscovery_ReproveFailsBeforePost(t *testing.T) {
	r := newGuardedRun(t)
	r.reproveFailsOn = 2
	r.wantRefused(t, r.run(t), wire.ErrCodeNetworkChanged, "begin", "scan", "reprove", "credentialed", "physical", "reprove", "close")
}

func TestGuardedDiscovery_ScanErrorWithALiveSessionIsAnOrdinaryFailure(t *testing.T) {
	r := newGuardedRun(t)
	r.scanErr = errors.New("bad port range")
	res := r.run(t)
	r.wantRefused(t, res, "", "begin", "scan", "close")
	if res.Error != "bad port range" {
		t.Fatal(res.Error)
	}
}

func TestGuardedDiscovery_CredentialedPassErrorIsAFailure(t *testing.T) {
	r := newGuardedRun(t)
	r.passErr = errors.New("no socket opens")
	res := r.run(t)
	r.wantRefused(t, res, "", "begin", "scan", "reprove", "credentialed", "close")
	if res.Error != "no socket opens" {
		t.Fatal(res.Error)
	}
}

func TestGuardedDiscovery_TooManyAddressesFailBeforeAnythingIsSent(t *testing.T) {
	r := newGuardedRun(t)
	r.payload["subnets"], r.payload["deepScan"] = []any{"10.0.0.0/15"}, true
	res := r.run(t)
	r.wantRefused(t, res, "")
	if !strings.Contains(res.Error, "65536") {
		t.Fatal(res.Error)
	}
}

// The server shows the text: a watcher that ended is no other network.
func TestGuardedDiscovery_ResultSaysWhyTheGuardEnded(t *testing.T) {
	r := newGuardedRun(t)
	why := fmt.Errorf("the change watcher ended: %w", netguard.ErrNetworkChanged)
	r.at["scan"] = func() { r.cancel(why) }
	res := r.run(t)
	r.wantRefused(t, res, wire.ErrCodeNetworkChanged, "begin", "scan", "close")
	if res.Error != why.Error() {
		t.Fatal(res.Error)
	}
}

func TestGuardedDiscovery_PanicClosesTheSession(t *testing.T) {
	for _, stage := range []string{"scan", "credentialed", "physical"} {
		t.Run(stage, func(t *testing.T) {
			r := newGuardedRun(t)
			r.at[stage] = func() { panic("community s3cret") }
			res := r.run(t)
			if res.Status != "failed" || res.Stdout != "" || strings.Contains(res.Error, "s3cret") || len(r.bodies) != 0 {
				t.Fatalf("%+v", res)
			}
			if r.trace[len(r.trace)-1] != "close" || r.ctx.Err() == nil {
				t.Fatalf("the session is open: %v", r.trace)
			}
		})
	}
}

func TestGuardRefusal_BodySurvivesBothTransports(t *testing.T) {
	res := guardRefusal(&netguard.MismatchError{}, 1)
	ws := toWSCommandResult("c-1", res)
	if ws.ErrorCode != wire.ErrCodeNetworkMismatch || !reflect.DeepEqual(roundTrip(t, ws.Result), map[string]any{"observedGateways": []any{}}) {
		t.Fatalf("over the WebSocket %+v", ws)
	}
	if raw, _ := json.Marshal(res); !bytes.Contains(raw, []byte(`"result":{"observedGateways":[]}`)) || res.Stdout != "" {
		t.Fatalf("over REST %s", raw)
	}
	many := &netguard.MismatchError{Observed: make([]netguard.ObservedGateway, netguard.MaxObserved+3)}
	if got := roundTrip(t, guardRefusal(many, 1).Result)["observedGateways"].([]any); len(got) != netguard.MaxObserved {
		t.Fatalf("%d gateways in the body", len(got))
	}
}

// beginGuard hands on no typed nil: a refused session compares equal to nil.
func TestBeginGuard_RefusalIsANilSession(t *testing.T) {
	s, err := beginGuard(canceledContext(), nil)
	if err == nil || s != nil {
		t.Fatalf("%v %v", s, err)
	}
}

func TestNetworkDiscoveryResultKeysUnchanged(t *testing.T) {
	withStubPhysical(t, nil, nil)
	res := handleNetworkDiscovery(nil, Command{ID: guardedJob, Type: tools.CmdNetworkDiscovery,
		Payload: map[string]any{"jobId": guardedJob, "subnets": []any{"127.0.0.1/32"}, "methods": []any{"ping"}, "timeout": float64(1),
			"expectedNetwork": expectedGateways(fixtureGateway())}})
	if res.Status != "completed" {
		t.Fatal(res)
	}
	if keys := slices.Sorted(maps.Keys(stdoutMap(t, res.Stdout))); !slices.Equal(keys, []string{"adjacency", "hosts", "hostsDiscovered", "hostsScanned", "jobId"}) {
		t.Fatalf("keys %v", keys)
	}
}

// The agent died while a scan ran: the next process reports it failed and
// starts it neither by itself nor when the server sends it again. The guarded types
// follow the rule every command does.
func TestGuardedCommandInterruptedByARestartIsNotRunAgain(t *testing.T) {
	payloads := map[string]map[string]any{tools.CmdNetworkDiscovery: nil, tools.CmdNetworkDiscoveryGuarded: nil}
	for _, c := range guardedChecks {
		payloads[c.base], payloads[c.typ] = c.payload(), c.payload()
	}
	for typ, payload := range payloads {
		t.Run(typ, func(t *testing.T) {
			r := newGuardedRun(t)
			if payload == nil {
				payload = r.payload
			}
			check, unguarded := newProbeRun(t), &recordingNet{}
			previous := unguardedNet
			unguardedNet = unguarded
			defer func() { unguardedNet = previous }()
			root, id := t.TempDir(), uuid.NewString()
			dir := filepath.Join(root, resultOutboxDirName)
			newCommandJournal(commandJournalDir(dir)).Begin(Command{ID: id, Type: typ})
			p := startIntakeProcess(t, newRestAPI(t, http.StatusForbidden).URL, root, nil)
			var got []websocket.CommandResult
			p.resultOutbox.Replay(func(r websocket.CommandResult) error { got = append(got, r); return nil }, nil)
			if len(got) != 1 || got[0].CommandID != id || got[0].Status != "failed" || got[0].Error != interruptedCommandError {
				t.Fatalf("results %+v", got)
			}
			p.wantState(t, id, cmdstore.StateFinished)
			p.HandleCommand(websocket.Command{ID: id, Type: typ, Payload: payload})
			p.pool.StopAccepting()
			p.pool.Drain(context.Background())
			if len(r.trace)+len(check.trace)+len(unguarded.calls) != 0 {
				t.Fatalf("it ran again: %v %v %v", r.trace, check.trace, unguarded.calls)
			}
		})
	}
}

func TestGuardedSeamsAreSetOnlyByTests(t *testing.T) {
	seams := map[string]bool{"beginGuard": true, "runGuardedScan": true, "runCredentialedPass": true, "collectDiscoveryPhysical": true,
		"acquireGuard": true, "newBoundNet": true, "pingBound": true, "collectSNMPBound": true, "unguardedNet": true}
	paths, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	declared := 0
	for _, path := range paths {
		if strings.HasSuffix(path, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		ast.Inspect(file, func(n ast.Node) bool {
			switch n := n.(type) {
			case *ast.ValueSpec:
				for _, name := range n.Names {
					if seams[name.Name] {
						declared++
					}
				}
			case *ast.AssignStmt:
				for _, l := range n.Lhs {
					if id, ok := l.(*ast.Ident); ok && seams[id.Name] {
						t.Errorf("%s is assigned outside a test", id.Name)
					}
				}
			case *ast.UnaryExpr:
				if id, ok := n.X.(*ast.Ident); ok && n.Op == token.AND && seams[id.Name] {
					t.Errorf("the address of %s is taken", id.Name)
				}
			}
			return true
		})
	}
	if declared != len(seams) {
		t.Fatalf("found %d of %d variables", declared, len(seams))
	}
}
