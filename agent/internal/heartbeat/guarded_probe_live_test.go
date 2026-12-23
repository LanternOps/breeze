package heartbeat

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/netguard"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/wire"
)

// TestLive_GuardedProbes runs the guarded SNMP poll and network checks on a real
// network. It sends ARP, ICMP, TCP, DNS and SNMP packets, so it skips unless
// BREEZE_GUARD_LIVE=1, and is started by hand, as root or Administrator, on a lab
// machine.
//
// Inputs:
//
//	BREEZE_GUARD_GATEWAY, BREEZE_GUARD_GATEWAY_MAC  the expected gateway
//	BREEZE_GUARD_TARGET          an IPv4 address or name: ping, tcp, http and snmp
//	BREEZE_GUARD_PORT            for tcp, 443 if empty
//	BREEZE_GUARD_BANNER          for tcp: the check then waits for this text
//	BREEZE_GUARD_TIMEOUT         for tcp, in seconds, 5 if empty
//	BREEZE_GUARD_URL             for http, http://TARGET/ if empty
//	BREEZE_GUARD_NAME            for dns, TARGET if empty
//	BREEZE_GUARD_NAMESERVER      for dns, the interface's servers if empty
//	BREEZE_GUARD_SNMP_COMMUNITY  for snmp, which is left out if empty
//	BREEZE_GUARD_TYPE            one of ping, tcp, http, dns, snmp; all if empty
//	BREEZE_GUARD_COPIES          so many checks at once, 1 to 64
//	BREEZE_GUARD_EXPECT          what must come out, see below
//
// BREEZE_GUARD_EXPECT:
//
//	(empty)             each check answers, twice, and carries verifiedNetwork
//	mismatch            give a MAC that is not the gateway's: each is refused
//	refused             the guard cannot tell, such as for a name when the only DNS
//	                    server is a VPN's: each is refused, and none is "offline"
//	unreachable         the target is silent: each says so, and carries verifiedNetwork
//	change              the target answers: move the port to another network when told
//	                    to; the run ends with the first refusal, and before it no
//	                    check may say that the target is offline
//	change-unreachable  the same with a silent target, which is "offline" until the
//	                    move; compare the time of the last such line with the move
//
// At its end every run prints, in UTC, each report of the system, each proof, each
// hold of the sending and its end, and the last send of each kind. It fails if a send
// began after a report and before the next good proof.
//
// It logs times, counts, types and outcomes, never an address, a MAC, a name, a URL,
// the text of an error or the community.
func TestLive_GuardedProbes(t *testing.T) {
	if os.Getenv("BREEZE_GUARD_LIVE") != "1" {
		t.Skip("live only: set BREEZE_GUARD_LIVE=1 on a lab machine (probes the network it is on)")
	}
	expect := os.Getenv("BREEZE_GUARD_EXPECT")
	if !slices.Contains([]string{"", "mismatch", "refused", "unreachable", "change", "change-unreachable"}, expect) {
		t.Fatal("BREEZE_GUARD_EXPECT must be empty, mismatch, refused, unreachable, change or change-unreachable")
	}
	commands := liveCommands(t)
	copies := 1
	if v := os.Getenv("BREEZE_GUARD_COPIES"); v != "" {
		var err error
		if copies, err = strconv.Atoi(v); err != nil || copies < 1 || copies > 64 {
			t.Fatal("BREEZE_GUARD_COPIES must be a number from 1 to 64")
		}
	}

	log := &probeLog{reports: map[uint64]bool{}, kinds: map[string]*probeSends{}}
	acquire := acquireGuard
	defer func() { acquireGuard = acquire }()
	acquireGuard = func(ctx context.Context, expected []netguard.ExpectedGateway) (guardLease, error) {
		return acquire(netguard.WithObserver(ctx, log.observer()), expected)
	}
	defer log.print(t)

	// round runs the checks of all copies at once.
	round := func() []liveOutcome {
		out := make([]liveOutcome, max(copies, len(commands)))
		var wg sync.WaitGroup
		for i := range out {
			cmd := commands[i%len(commands)]
			wg.Go(func() {
				from := time.Now()
				out[i] = liveOutcomeOf(cmd, handlerRegistry[cmd.Type](nil, cmd))
				log.note(from, "%s ran until %s: %s", cmd.Type, liveUTC(time.Now()), out[i])
			})
		}
		wg.Wait()
		return out
	}

	switch expect {
	case "change", "change-unreachable":
		t.Logf("move the port to the other network now (%s UTC)", liveUTC(time.Now()))
		for start := time.Now(); time.Since(start) < 5*time.Minute; time.Sleep(200 * time.Millisecond) {
			outcomes := round()
			for _, o := range outcomes {
				if o.verified != (o.code == "") || o.verified && o.answered != (expect == "change") {
					t.Errorf("outcome: %s: %s", o.typ, o)
				}
			}
			if slices.ContainsFunc(outcomes, func(o liveOutcome) bool { return o.code != "" }) || t.Failed() {
				return
			}
		}
		t.Error("outcome: no change seen within 5 minutes")
	default:
		for range 2 {
			before := log.proofs()
			for _, o := range round() {
				good := o.verified && o.code == "" && o.answered == (expect == "")
				switch expect {
				case "mismatch":
					good = !o.verified && o.code == wire.ErrCodeNetworkMismatch
				case "refused":
					good = !o.verified && o.code == wire.ErrCodeNetworkChanged
				}
				if !good {
					t.Errorf("outcome: %s: %s", o.typ, o)
				}
			}
			t.Logf("a round of %d checks at once took %d proofs", max(copies, len(commands)), log.proofs()-before)
		}
	}
}

func liveCommands(t *testing.T) []Command {
	t.Helper()
	gateway, err := netip.ParseAddr(os.Getenv("BREEZE_GUARD_GATEWAY"))
	if err != nil || !gateway.Is4() {
		t.Fatal("BREEZE_GUARD_GATEWAY must be an IPv4 address")
	}
	mac, err := net.ParseMAC(os.Getenv("BREEZE_GUARD_GATEWAY_MAC"))
	if err != nil {
		t.Fatal("BREEZE_GUARD_GATEWAY_MAC must be a MAC address")
	}
	target := os.Getenv("BREEZE_GUARD_TARGET")
	if target == "" {
		t.Fatal("BREEZE_GUARD_TARGET must be an IPv4 address or a name")
	}
	port, err := strconv.Atoi(cmp.Or(os.Getenv("BREEZE_GUARD_PORT"), "443"))
	if err != nil {
		t.Fatal("BREEZE_GUARD_PORT must be a number")
	}
	timeout, err := strconv.Atoi(cmp.Or(os.Getenv("BREEZE_GUARD_TIMEOUT"), "5"))
	if err != nil || timeout < 1 {
		t.Fatal("BREEZE_GUARD_TIMEOUT must be a number of seconds")
	}
	only, community := os.Getenv("BREEZE_GUARD_TYPE"), os.Getenv("BREEZE_GUARD_SNMP_COMMUNITY")
	var out []Command
	for _, c := range []struct {
		name, typ string
		payload   map[string]any
	}{
		{"ping", tools.CmdNetworkPingGuarded, map[string]any{"target": target, "count": float64(2), "timeout": float64(2)}},
		{"tcp", tools.CmdNetworkTcpCheckGuarded, map[string]any{"target": target, "port": float64(port), "timeout": float64(timeout), "expectBanner": os.Getenv("BREEZE_GUARD_BANNER")}},
		{"http", tools.CmdNetworkHttpCheckGuarded, map[string]any{"url": cmp.Or(os.Getenv("BREEZE_GUARD_URL"), "http://"+target+"/"), "verifySsl": false, "timeout": float64(5)}},
		{"dns", tools.CmdNetworkDnsCheckGuarded, map[string]any{"hostname": cmp.Or(os.Getenv("BREEZE_GUARD_NAME"), target), "nameserver": os.Getenv("BREEZE_GUARD_NAMESERVER"), "timeout": float64(5)}},
		{"snmp", tools.CmdSnmpPollGuarded, map[string]any{"target": target, "community": community, "oids": []any{"1.3.6.1.2.1.1.3.0"}, "timeout": float64(2), "retries": float64(1)}},
	} {
		if only != "" && only != c.name || only == "" && c.name == "snmp" && community == "" {
			continue
		}
		c.payload["expectedNetwork"] = map[string]any{"gateways": []any{map[string]any{"networkId": "live", "gatewayId": "live", "address": gateway.String(), "mac": mac.String()}}}
		out = append(out, Command{ID: "live-" + c.name, Type: c.typ, Payload: c.payload})
	}
	if len(out) == 0 || only == "snmp" && community == "" {
		t.Fatal("BREEZE_GUARD_TYPE must be ping, tcp, http, dns or snmp, and snmp needs BREEZE_GUARD_SNMP_COMMUNITY")
	}
	return out
}

// liveOutcome is what may be printed of a result.
type liveOutcome struct {
	typ, status        string
	code               wire.CommandErrorCode
	answered, verified bool
}

func (o liveOutcome) String() string {
	return fmt.Sprintf("%s, error code %q, verifiedNetwork %t", o.status, o.code, o.verified)
}

func liveOutcomeOf(cmd Command, res tools.CommandResult) liveOutcome {
	o := liveOutcome{typ: cmd.Type, status: res.Status, code: res.ErrorCode}
	if res.Status != "completed" {
		body, _ := res.Result.(map[string]any)
		o.verified = body["verifiedNetwork"] != nil
		return o
	}
	var body map[string]json.RawMessage
	_ = json.Unmarshal([]byte(res.Stdout), &body)
	o.verified, o.answered = body["verifiedNetwork"] != nil, true
	if status := strings.Trim(string(body["status"]), `"`); status != "" {
		o.status, o.answered = status, status != "offline" // the page of a target may be another than 200
	}
	return o
}

const liveClock = "15:04:05.000"

func liveUTC(at time.Time) string { return at.UTC().Format(liveClock) }

// probeLogMax bounds the lines; what is left out is counted.
const probeLogMax = 1000

// probeLog keeps what a live run did, to be printed when it is over.
type probeLog struct {
	mu      sync.Mutex
	lines   []probeLine
	left    int
	proven  int
	reports map[uint64]bool // each is told to every session
	kinds   map[string]*probeSends
}

type probeLine struct {
	at   time.Time
	text string
}

type probeSends struct {
	sent, late int
	last       time.Time
}

// add notes one line. The caller holds mu.
func (l *probeLog) add(at time.Time, format string, args ...any) {
	if len(l.lines) == probeLogMax {
		l.left++
		return
	}
	l.lines = append(l.lines, probeLine{at, fmt.Sprintf(format, args...)})
}

func (l *probeLog) note(at time.Time, format string, args ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.add(at, format, args...)
}

func (l *probeLog) proofs() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.proven
}

func (l *probeLog) observer() *netguard.Observer {
	return &netguard.Observer{
		Report: func(n uint64, at time.Time) {
			l.mu.Lock()
			defer l.mu.Unlock()
			if !l.reports[n] {
				l.reports[n] = true
				l.add(at, "report %d", n)
			}
		},
		Proof: func(at time.Time, ok bool) {
			l.mu.Lock()
			defer l.mu.Unlock()
			l.proven++
			l.add(at, "proof %d until %s, answered %t", l.proven, liveUTC(time.Now()), ok)
		},
		Hold: func(from, to time.Time, reported, ok bool) {
			l.note(from, "hold until %s, because of a report %t, the gateway answered again %t", liveUTC(to), reported, ok)
		},
		Send: func(kind string, at time.Time, late bool) {
			l.mu.Lock()
			defer l.mu.Unlock()
			k := l.kinds[kind]
			if k == nil {
				k = &probeSends{}
				l.kinds[kind] = k
			}
			if k.sent++; at.After(k.last) {
				k.last = at
			}
			if late {
				k.late++
				l.add(at, "a late send of %s", kind)
			}
		},
	}
}

func (l *probeLog) print(t testing.TB) {
	t.Helper()
	l.mu.Lock()
	defer l.mu.Unlock()
	slices.SortStableFunc(l.lines, func(a, b probeLine) int { return a.at.Compare(b.at) })
	for _, e := range l.lines {
		t.Logf("%s UTC %s", liveUTC(e.at), e.text)
	}
	if l.left > 0 {
		t.Logf("%d more lines left out", l.left)
	}
	names := make([]string, 0, len(l.kinds))
	for name := range l.kinds {
		names = append(names, name)
	}
	slices.Sort(names)
	for _, name := range names {
		k := l.kinds[name]
		t.Logf("last send of %s: %s UTC, %d sent", name, liveUTC(k.last), k.sent)
		if k.late > 0 {
			t.Errorf("FAIL: %d sends of %s began after a report and before the next good proof", k.late, name)
		}
	}
}

func TestProbeLog(t *testing.T) {
	l := &probeLog{reports: map[uint64]bool{}, kinds: map[string]*probeSends{}}
	o, at := l.observer(), time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	o.Send("http", at.Add(time.Second), false)
	o.Hold(at.Add(3*time.Second), at.Add(4*time.Second), true, true)
	o.Report(7, at.Add(2*time.Second))
	o.Report(7, at.Add(2*time.Second))
	p := printedLines{TB: t}
	l.print(&p)
	want := []string{"12:00:02.000 UTC report 7", "12:00:03.000 UTC hold until 12:00:04.000, because of a report true, the gateway answered again true",
		"last send of http: 12:00:01.000 UTC, 1 sent"}
	if p.failed || !slices.Equal(p.lines, want) {
		t.Fatalf("failed %t\n%s", p.failed, strings.Join(p.lines, "\n"))
	}
	o.Send("http", at, true)
	if l.print(&p); !p.failed {
		t.Fatal("a late send does not fail the run")
	}
}

// printedLines takes the place of a test and notes what it would print.
type printedLines struct {
	testing.TB
	lines  []string
	failed bool
}

func (p *printedLines) Helper() {}
func (p *printedLines) Logf(format string, args ...any) {
	p.lines = append(p.lines, fmt.Sprintf(format, args...))
}
func (p *printedLines) Errorf(format string, args ...any) { p.failed = true; p.Logf(format, args...) }

func TestLiveOutcome_TellsWhatAResultSays(t *testing.T) {
	cmd := guardedCommand("tcp")
	b := newProbeRun(t).binding
	offline := guardedOutcome{res: tools.NewSuccessResult(nil, 1), body: map[string]json.RawMessage{"status": json.RawMessage(`"offline"`)}}
	for _, c := range []struct {
		res  tools.CommandResult
		want liveOutcome
	}{
		{withVerifiedNetwork(cmd, offline, b), liveOutcome{typ: cmd.Type, status: "offline", verified: true}},
		{withVerifiedNetwork(cmd, guardedOutcome{res: tools.NewErrorResult(errNoRoute, 1)}, b), liveOutcome{typ: cmd.Type, status: "failed", verified: true}},
		{guardRefusal(netguard.ErrNetworkChanged, 1), liveOutcome{typ: cmd.Type, status: "failed", code: wire.ErrCodeNetworkChanged}},
	} {
		if got := liveOutcomeOf(cmd, c.res); got != c.want {
			t.Errorf("%+v, want %+v", got, c.want)
		}
	}
}
