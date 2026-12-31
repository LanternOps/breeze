package discovery

import (
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/netguard"
)

const clock = "15:04:05.000"

func utc(at time.Time) string { return at.UTC().Format(clock) }

// guardLogMax bounds the lines; what is left out is counted.
const guardLogMax = 400

// guardLog keeps what the sessions of a live run did, to be printed when it is
// over: a line written meanwhile would slow the run down.
type guardLog struct {
	mu      sync.Mutex
	events  []guardEvent
	left    int
	reports map[uint64]bool // each is told to every session
	kinds   map[string]*kindLog
}

type guardEvent struct {
	at   time.Time
	text string
}

type kindLog struct {
	sent, late      int
	last, firstLate time.Time
}

func newGuardLog() *guardLog {
	return &guardLog{reports: map[uint64]bool{}, kinds: map[string]*kindLog{}}
}

// add notes one line. The caller holds mu.
func (l *guardLog) add(at time.Time, format string, args ...any) {
	if len(l.events) == guardLogMax {
		l.left++
		return
	}
	l.events = append(l.events, guardEvent{at, fmt.Sprintf(format, args...)})
}

func (l *guardLog) note(at time.Time, format string, args ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.add(at, format, args...)
}

func (l *guardLog) observer(session int) *netguard.Observer {
	return &netguard.Observer{
		Report: func(n uint64, at time.Time) {
			l.mu.Lock()
			defer l.mu.Unlock()
			if !l.reports[n] {
				l.reports[n] = true
				l.add(at, "report %d", n)
			}
		},
		Hold: func(from, to time.Time, reported, ok bool) {
			why, end := "a new proof that was due", "the gateway answered"
			if reported {
				why = "a report"
			}
			if !ok {
				end = "the session ended"
			}
			l.note(from, "session %d: hold until %s (%d ms) because of %s; %s", session, utc(to), to.Sub(from).Milliseconds(), why, end)
		},
		Send: func(kind string, at time.Time, late bool) {
			l.mu.Lock()
			defer l.mu.Unlock()
			k := l.kinds[kind]
			if k == nil {
				k = &kindLog{}
				l.kinds[kind] = k
			}
			if k.sent++; at.After(k.last) {
				k.last = at
			}
			if late {
				if k.late++; k.late == 1 {
					k.firstLate = at
				}
			}
		},
	}
}

// print writes everything in the order of time. It fails the test if a send began
// after a report and before the next good proof.
func (l *guardLog) print(t testing.TB) {
	t.Helper()
	l.mu.Lock()
	defer l.mu.Unlock()
	slices.SortStableFunc(l.events, func(a, b guardEvent) int { return a.at.Compare(b.at) })
	for _, e := range l.events {
		t.Logf("%s UTC %s", utc(e.at), e.text)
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
		t.Logf("last send of %s: %s UTC, %d sent", name, utc(k.last), k.sent)
		if k.late > 0 {
			t.Errorf("FAIL: %d sends of %s began after a report and before the next good proof, the first at %s UTC", k.late, name, utc(k.firstLate))
		}
	}
}

// printed takes the place of a test and notes what it would print.
type printed struct {
	testing.TB
	lines  []string
	failed bool
}

func (p *printed) Helper() {}
func (p *printed) Logf(format string, args ...any) {
	p.lines = append(p.lines, fmt.Sprintf(format, args...))
}
func (p *printed) Errorf(format string, args ...any) { p.failed = true; p.Logf(format, args...) }

func TestGuardLog(t *testing.T) {
	at := func(ms int) time.Time { return time.Date(2026, 1, 1, 12, 0, 0, ms*int(time.Millisecond), time.UTC) }
	l := newGuardLog()
	first, second := l.observer(1), l.observer(2)
	first.Send("snmp", at(10), false)
	second.Hold(at(21), at(40), true, true)
	first.Report(7, at(20))
	second.Report(7, at(20))
	second.Send("tcp", at(50), false)
	var p printed
	l.print(&p)
	want := []string{"12:00:00.020 UTC report 7", "12:00:00.021 UTC session 2: hold until 12:00:00.040 (19 ms) because of a report; the gateway answered",
		"last send of snmp: 12:00:00.010 UTC, 1 sent", "last send of tcp: 12:00:00.050 UTC, 1 sent"}
	if p.failed || !slices.Equal(p.lines, want) {
		t.Fatalf("failed: %v\n%s", p.failed, strings.Join(p.lines, "\n"))
	}
	first.Send("snmp", at(22), true)
	p = printed{}
	if l.print(&p); !p.failed || !strings.Contains(strings.Join(p.lines, "\n"), "FAIL: 1 sends of snmp began after a report and before the next good proof, the first at 12:00:00.022 UTC") {
		t.Fatal(p.lines)
	}
}
