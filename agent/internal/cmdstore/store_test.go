package cmdstore

import (
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

const testAgent = "agent-a"

// clocks are the two clocks a store reads: the wall clock and the process's
// monotonic one. Tests move them apart on purpose.
type clocks struct {
	mu   sync.Mutex
	wall time.Time
	up   time.Duration
}

func newClocks() *clocks { return &clocks{wall: time.Date(2027, 3, 1, 12, 0, 0, 0, time.UTC)} }

func (c *clocks) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.wall
}

func (c *clocks) uptime() time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.up
}

// pass moves both clocks, as real time does.
func (c *clocks) pass(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.wall = c.wall.Add(d)
	c.up += d
}

// jump moves only the wall clock.
func (c *clocks) jump(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.wall = c.wall.Add(d)
}

func (c *clocks) options() Options { return Options{Now: c.now, Uptime: c.uptime} }

func mustOpen(t *testing.T, root, agent string, opts Options) (*Store, OpenReport) {
	t.Helper()
	s, report, err := Open(root, agent, opts)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s, report
}

func reopen(t *testing.T, s *Store, root, agent string, opts Options) (*Store, OpenReport) {
	t.Helper()
	if err := s.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	return mustOpen(t, root, agent, opts)
}

func newID() string { return uuid.NewString() }

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func wantState(t *testing.T, s *Store, id string, want State) {
	t.Helper()
	e, ok := s.Lookup(id)
	if !ok || e.State != want {
		t.Fatalf("Lookup(%s) = %+v, %v; want state %q", id, e, ok, want)
	}
}

func wantAbsent(t *testing.T, s *Store, id string) {
	t.Helper()
	if e, ok := s.Lookup(id); ok {
		t.Fatalf("Lookup(%s) = %+v; want absent", id, e)
	}
}

// logPath returns the one acceptance log in root's store.
func logPath(t *testing.T, root string) string {
	t.Helper()
	matches, err := filepath.Glob(filepath.Join(root, dirName, "accept-*.log"))
	must(t, err)
	if len(matches) != 1 {
		t.Fatalf("logs = %v, want exactly one", matches)
	}
	return matches[0]
}

// abandon drops the store as a killed process would: no clean Close.
func abandon(s *Store) { _ = s.log.f.Close() }

func damagedDirs(t *testing.T, root string) []string {
	t.Helper()
	matches, err := filepath.Glob(filepath.Join(root, dirName+".damaged-*"))
	must(t, err)
	return matches
}

func appendRaw(t *testing.T, path string, raw []byte) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0)
	must(t, err)
	_, err = f.Write(raw)
	must(t, err)
	must(t, f.Close())
}

func TestTransitionsSurviveReopen(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	s, report := mustOpen(t, root, testAgent, c.options())
	if !report.Created || report.DamagedMovedAside || report.TornTailTruncated {
		t.Fatalf("report = %+v, want only Created", report)
	}
	accepted, finished, acked, disowned, request := newID(), newID(), newID(), newID(), newID()
	for _, id := range []string{accepted, finished, acked} {
		must(t, s.Accept(id, "run_script"))
	}
	must(t, s.Finish(finished))
	must(t, s.Finish(acked))
	must(t, s.Acked(acked))
	must(t, s.Disown(disowned, request))

	check := func(s *Store) {
		t.Helper()
		wantState(t, s, accepted, StateAccepted)
		wantState(t, s, finished, StateFinished)
		wantState(t, s, acked, StateAcked)
		for _, id := range []string{accepted, finished, acked} {
			if e, _ := s.Lookup(id); e.Type != "run_script" {
				t.Fatalf("type of %s = %q after its last transition", id, e.Type)
			}
		}
		if e, _ := s.Lookup(disowned); e.State != StateDisowned || e.DisownedFor != request {
			t.Fatalf("disowned entry = %+v, want bound to %s", e, request)
		}
	}
	check(s)
	storeID := s.StoreID()
	s, report = reopen(t, s, root, testAgent, c.options())
	if report != (OpenReport{}) {
		t.Fatalf("report of an intact store = %+v, want empty", report)
	}
	if s.StoreID() != storeID {
		t.Fatal("reopening an intact store changed its store id")
	}
	check(s)
}

// A known id is never accepted a second time, whatever its state: that is the
// "at most once" half of the store.
func TestKnownIDIsNeverAcceptedAgain(t *testing.T) {
	s, _ := mustOpen(t, t.TempDir(), testAgent, newClocks().options())
	accepted, finished, acked, disowned := newID(), newID(), newID(), newID()
	for _, id := range []string{accepted, finished, acked} {
		must(t, s.Accept(id, "x"))
	}
	must(t, s.Finish(finished))
	must(t, s.Acked(acked))
	must(t, s.Disown(disowned, newID()))
	for _, id := range []string{accepted, finished, acked, disowned} {
		before, _ := s.Lookup(id)
		if err := s.Accept(id, "x"); !errors.Is(err, ErrAlreadyRecorded) {
			t.Fatalf("Accept of a known id = %v, want ErrAlreadyRecorded", err)
		}
		if after, _ := s.Lookup(id); after != before {
			t.Fatalf("a refused Accept changed %+v to %+v", before, after)
		}
	}
}

func TestStateNeverMovesBackwards(t *testing.T) {
	s, _ := mustOpen(t, t.TempDir(), testAgent, newClocks().options())
	id, request := newID(), newID()
	must(t, s.Accept(id, "x"))
	must(t, s.Acked(id))
	must(t, s.Finish(id)) // a late Finish is not an error, and changes nothing
	wantState(t, s, id, StateAcked)
	if err := s.Disown(id, request); !errors.Is(err, ErrAlreadyRecorded) {
		t.Fatalf("Disown of an accepted command = %v, want ErrAlreadyRecorded", err)
	}

	disowned := newID()
	must(t, s.Disown(disowned, request))
	must(t, s.Disown(disowned, request)) // same request: already durable
	if err := s.Disown(disowned, newID()); !errors.Is(err, ErrAlreadyRecorded) {
		t.Fatalf("Disown for a second request = %v, want ErrAlreadyRecorded", err)
	}
	for name, err := range map[string]error{"Finish": s.Finish(disowned), "Acked": s.Acked(disowned)} {
		if !errors.Is(err, ErrAlreadyRecorded) {
			t.Fatalf("%s of a disowned id = %v, want ErrAlreadyRecorded", name, err)
		}
	}
	if e, _ := s.Lookup(disowned); e.State != StateDisowned || e.DisownedFor != request {
		t.Fatalf("disowned entry changed: %+v", e)
	}
}

// Finishing an id the store no longer lists (dropped by a rotation while the
// command ran) records it, so a second delivery still does not run it.
func TestFinishOfUnlistedIDIsRecorded(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	id := newID()
	must(t, s.Finish(id))
	s, _ = reopen(t, s, root, testAgent, c.options())
	wantState(t, s, id, StateFinished)
}

func TestInvalidIDsAreRefused(t *testing.T) {
	s, _ := mustOpen(t, t.TempDir(), testAgent, newClocks().options())
	for _, id := range []string{"", "mon-1", "../../etc/x", "{" + newID() + "}", "urn:uuid:" + newID(), strings.ReplaceAll(newID(), "-", "")} {
		for name, err := range map[string]error{
			"Accept": s.Accept(id, "x"), "Finish": s.Finish(id), "Acked": s.Acked(id),
			"Disown": s.Disown(id, newID()), "Disown request": s.Disown(newID(), id),
		} {
			if !errors.Is(err, ErrInvalidCommand) {
				t.Fatalf("%s(%q) = %v, want ErrInvalidCommand", name, id, err)
			}
		}
	}
	if err := s.Accept(newID(), strings.Repeat("t", maxTypeBytes+1)); !errors.Is(err, ErrInvalidCommand) {
		t.Fatalf("over-long type = %v, want ErrInvalidCommand", err)
	}
	if s.Degraded() {
		t.Fatal("a refused argument marked the store degraded")
	}
}

func TestEveryLineCarriesCRC32C(t *testing.T) {
	root := t.TempDir()
	s, _ := mustOpen(t, root, testAgent, newClocks().options())
	id := newID()
	must(t, s.Accept(id, "run_script"))
	must(t, s.Finish(id))
	must(t, s.Acked(id))
	must(t, s.Disown(newID(), newID()))
	must(t, s.Close())
	raw, err := os.ReadFile(logPath(t, root))
	must(t, err)
	lines := strings.Split(strings.TrimSuffix(string(raw), "\n"), "\n")
	if len(lines) != 5 { // the log's own first line, then four state changes
		t.Fatalf("log has %d lines, want 5:\n%s", len(lines), raw)
	}
	table := crc32.MakeTable(crc32.Castagnoli)
	var states []string
	for _, line := range lines {
		body, sum, ok := strings.Cut(line, "\t")
		if !ok || sum != fmt.Sprintf("%08x", crc32.Checksum([]byte(body), table)) {
			t.Fatalf("line has no valid CRC-32C: %q", line)
		}
		var fields struct {
			V     int    `json:"v"`
			State string `json:"state"`
		}
		must(t, json.Unmarshal([]byte(body), &fields))
		if fields.V != 1 {
			t.Fatalf("line without version: %q", line)
		}
		if fields.State != "" {
			states = append(states, fields.State)
		}
	}
	if want := []string{"accepted", "finished", "acked", "disowned"}; !slices.Equal(states, want) {
		t.Fatalf("states = %v, want %v", states, want)
	}
}

func TestTornTailTruncated(t *testing.T) {
	line, err := encodeLine(record{V: formatVersion, Seq: 1 << 40, ID: newID(), Type: "x", State: StateAccepted})
	must(t, err)
	flipped := slices.Clone(line)
	flipped[12] ^= 1
	for name, tail := range map[string][]byte{
		"half a line":              line[:len(line)/2],
		"whole line, no newline":   line[:len(line)-1],
		"whole line, bad checksum": flipped,
		"zero filled":              make([]byte, 300),
	} {
		t.Run(name, func(t *testing.T) {
			root, c := t.TempDir(), newClocks()
			s, _ := mustOpen(t, root, testAgent, c.options())
			kept, storeID := newID(), s.StoreID()
			must(t, s.Accept(kept, "x"))
			must(t, s.Close())
			appendRaw(t, logPath(t, root), tail)

			s, report := mustOpen(t, root, testAgent, c.options())
			if !report.TornTailTruncated || report.DamagedMovedAside || s.StoreID() != storeID {
				t.Fatalf("report = %+v, same store = %v", report, s.StoreID() == storeID)
			}
			wantState(t, s, kept, StateAccepted)
			after := newID()
			must(t, s.Accept(after, "x"))
			s, report = reopen(t, s, root, testAgent, c.options())
			if report != (OpenReport{}) {
				t.Fatalf("second open = %+v, want a clean store", report)
			}
			wantState(t, s, after, StateAccepted)
		})
	}
}

func TestDamagedMiddleMovesStoreAside(t *testing.T) {
	bad := func(rec record) []byte {
		line, err := encodeLine(rec)
		must(t, err)
		return line
	}
	valid := func(seq uint64) record {
		return record{V: formatVersion, Seq: seq, ID: newID(), Type: "x", State: StateAccepted}
	}
	unknownState := valid(1 << 40)
	unknownState.State = "paused"
	newer := valid(1 << 40)
	newer.V = formatVersion + 1
	for name, damage := range map[string]func(raw []byte) []byte{
		"flipped bit in the first command": func(raw []byte) []byte {
			raw[slices.Index(raw, '\n')+20] ^= 1
			return raw
		},
		"flipped bit in the log's first line": func(raw []byte) []byte { raw[3] ^= 1; return raw },
		"emptied log":                         func([]byte) []byte { return nil },
		"missing first command": func(raw []byte) []byte {
			return raw[slices.Index(raw, '\n')+1:]
		},
		"sequence going backwards": func(raw []byte) []byte { return append(raw, bad(valid(1))...) },
		"unknown state":            func(raw []byte) []byte { return append(raw, bad(unknownState)...) },
		"newer line format":        func(raw []byte) []byte { return append(raw, bad(newer)...) },
	} {
		t.Run(name, func(t *testing.T) {
			root, c := t.TempDir(), newClocks()
			s, _ := mustOpen(t, root, testAgent, c.options())
			storeID, session := s.StoreID(), s.SessionID()
			ids := []string{newID(), newID(), newID()}
			for _, id := range ids {
				must(t, s.Accept(id, "x"))
			}
			must(t, s.Close())
			path := logPath(t, root)
			raw, err := os.ReadFile(path)
			must(t, err)
			raw = damage(raw)
			must(t, os.WriteFile(path, raw, 0o600))

			s, report := mustOpen(t, root, testAgent, c.options())
			if !report.DamagedMovedAside || !report.Created || report.AgentChanged {
				t.Fatalf("report = %+v", report)
			}
			if s.StoreID() == storeID || slices.Contains(s.Lineage(), session) {
				t.Fatal("a replacement for a damaged store kept its id or lineage")
			}
			for _, id := range ids {
				wantAbsent(t, s, id)
			}
			dirs := damagedDirs(t, root)
			if len(dirs) != 1 || dirs[0] != report.MovedAsideTo {
				t.Fatalf("moved aside to %q, found %v", report.MovedAsideTo, dirs)
			}
			got, err := os.ReadFile(filepath.Join(dirs[0], filepath.Base(path)))
			if err != nil || string(got) != string(raw) {
				t.Fatalf("damaged log was not kept unchanged for diagnosis: %v", err)
			}
		})
	}
}

func TestMissingLogMovesStoreAside(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	storeID := s.StoreID()
	must(t, s.Accept(newID(), "x"))
	must(t, s.Close())
	must(t, os.Remove(logPath(t, root)))
	s, report := mustOpen(t, root, testAgent, c.options())
	if !report.DamagedMovedAside || s.StoreID() == storeID {
		t.Fatalf("a store without its log was trusted: %+v", report)
	}
}

func TestUnreadableHeaderMovesStoreAside(t *testing.T) {
	for name, damage := range map[string]func(t *testing.T, path string, raw []byte){
		"not json": func(t *testing.T, path string, _ []byte) { must(t, os.WriteFile(path, []byte("{nope"), 0o600)) },
		"empty":    func(t *testing.T, path string, _ []byte) { must(t, os.WriteFile(path, nil, 0o600)) },
		"missing":  func(t *testing.T, path string, _ []byte) { must(t, os.Remove(path)) },
		"flipped bit in the lineage": func(t *testing.T, path string, raw []byte) {
			i := strings.Index(string(raw), `"lineage":[{"id":"`) + len(`"lineage":[{"id":"`)
			if raw[i] == 'a' {
				raw[i] = 'b'
			} else {
				raw[i] = 'a'
			}
			must(t, os.WriteFile(path, raw, 0o600))
		},
		"newer format": func(t *testing.T, path string, _ []byte) {
			raw, err := encodeHeader(header{Version: formatVersion + 1, StoreID: newID(), AgentID: testAgent, Lineage: []session{{ID: newID()}}})
			must(t, err)
			must(t, os.WriteFile(path, raw, 0o600))
		},
	} {
		t.Run(name, func(t *testing.T) {
			root, c := t.TempDir(), newClocks()
			s, _ := mustOpen(t, root, testAgent, c.options())
			storeID := s.StoreID()
			id := newID()
			must(t, s.Accept(id, "x"))
			must(t, s.Close())
			path := filepath.Join(root, dirName, headerName)
			raw, err := os.ReadFile(path)
			must(t, err)
			damage(t, path, raw)
			s, report := mustOpen(t, root, testAgent, c.options())
			if !report.DamagedMovedAside || s.StoreID() == storeID || len(damagedDirs(t, root)) != 1 {
				t.Fatalf("report = %+v, new store = %v", report, s.StoreID() != storeID)
			}
			wantAbsent(t, s, id)
		})
	}
}

func TestDamagedStoresKeptForDiagnosisAreBounded(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	var last string
	for range maxDamagedKept + 3 {
		s, report := mustOpen(t, root, testAgent, c.options())
		if report.MovedAsideTo != "" {
			last = report.MovedAsideTo
		}
		must(t, s.Close())
		must(t, os.WriteFile(filepath.Join(root, dirName, headerName), []byte("x"), 0o600))
		c.pass(time.Second)
	}
	dirs := damagedDirs(t, root)
	if len(dirs) != maxDamagedKept || !slices.Contains(dirs, last) {
		t.Fatalf("kept %v, want the newest %d including %s", dirs, maxDamagedKept, last)
	}
	for _, dir := range dirs {
		if _, err := os.Stat(filepath.Join(dir, reserveName)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("a damaged store kept its reserve file: %v", err)
		}
	}
}

func TestAgentIDChangeStartsNewStore(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	id, storeID, session := newID(), s.StoreID(), s.SessionID()
	must(t, s.Accept(id, "x"))
	s, report := reopen(t, s, root, "agent-b", c.options())
	if !report.AgentChanged || !report.Created || report.DamagedMovedAside || report.MovedAsideTo == "" {
		t.Fatalf("report = %+v", report)
	}
	if s.StoreID() == storeID || slices.Contains(s.Lineage(), session) {
		t.Fatal("the new identity inherited the old identity's store")
	}
	wantAbsent(t, s, id)
}

func TestNewStoreHasNewStoreIDAndOnlyCurrentSession(t *testing.T) {
	c := newClocks()
	a, reportA := mustOpen(t, t.TempDir(), testAgent, c.options())
	b, reportB := mustOpen(t, t.TempDir(), testAgent, c.options())
	if !reportA.Created || !reportB.Created {
		t.Fatalf("reports = %+v, %+v", reportA, reportB)
	}
	if a.StoreID() == "" || a.StoreID() == b.StoreID() || a.SessionID() == b.SessionID() || a.StoreID() == a.SessionID() {
		t.Fatalf("ids are not distinct: %s %s %s %s", a.StoreID(), b.StoreID(), a.SessionID(), b.SessionID())
	}
	if got := a.Lineage(); !slices.Equal(got, []string{a.SessionID()}) {
		t.Fatalf("lineage = %v, want only the current session", got)
	}
}

func TestEachOpenAppendsSessionToLineageBeforeReturn(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	var want []string
	for range 4 {
		s, _, err := Open(root, testAgent, c.options())
		must(t, err)
		want = append(want, s.SessionID())
		if !slices.Equal(s.Lineage(), want) {
			t.Fatalf("lineage = %v, want %v", s.Lineage(), want)
		}
		// Read the file, not the store: the session must already be there,
		// before any command and without a clean Close.
		raw, err := os.ReadFile(filepath.Join(root, dirName, headerName))
		must(t, err)
		h, err := decodeHeader(raw)
		must(t, err)
		if h.Lineage[len(h.Lineage)-1].ID != s.SessionID() {
			t.Fatal("Open returned before the session was in the header on disk")
		}
		abandon(s)
	}
}

func TestLineageKeepsSevenDaysAtMost256(t *testing.T) {
	const day = 24 * time.Hour
	root, c := t.TempDir(), newClocks()
	a, _ := mustOpen(t, root, testAgent, c.options())
	sessionA := a.SessionID()
	c.pass(8 * day) // a long session: its last deliveries are minutes old
	b, _ := reopen(t, a, root, testAgent, c.options())
	sessionB := b.SessionID()
	if !slices.Contains(b.Lineage(), sessionA) {
		t.Fatal("a session that ended at this start was dropped for having started 8 days ago")
	}
	c.pass(6 * day)
	d, _ := reopen(t, b, root, testAgent, c.options())
	if !slices.Contains(d.Lineage(), sessionA) || !slices.Contains(d.Lineage(), sessionB) {
		t.Fatalf("a session inside 7 days was dropped: %v", d.Lineage())
	}
	c.pass(2 * day)
	e, _ := reopen(t, d, root, testAgent, c.options())
	if slices.Contains(e.Lineage(), sessionA) || !slices.Contains(e.Lineage(), sessionB) {
		t.Fatalf("lineage = %v, want %s dropped and %s kept", e.Lineage(), sessionA, sessionB)
	}

	if l := defaultLimits(); l.lineage != 256 || l.lineageAge != 7*day {
		t.Fatalf("lineage limits = %d, %v", l.lineage, l.lineageAge)
	}
	opts := c.options()
	opts.limits = defaultLimits()
	opts.limits.lineage = 4
	for range 6 {
		e, _ = reopen(t, e, root, testAgent, opts)
	}
	got := e.Lineage()
	if len(got) != 4 || got[len(got)-1] != e.SessionID() {
		t.Fatalf("lineage = %v, want 4 sessions ending with the current one", got)
	}
}

// A wall clock that jumps changes only when acked lines expire.
func TestNoClockUsedForCorrectness(t *testing.T) {
	const jump = 30 * 24 * time.Hour
	for name, d := range map[string]time.Duration{"forward": jump, "back": -jump} {
		t.Run(name, func(t *testing.T) {
			root, c := t.TempDir(), newClocks()
			s, _ := mustOpen(t, root, testAgent, c.options())
			first := s.SessionID()
			accepted, finished, acked, disowned := newID(), newID(), newID(), newID()
			for _, id := range []string{accepted, finished, acked} {
				must(t, s.Accept(id, "x"))
			}
			must(t, s.Finish(finished))
			must(t, s.Acked(acked))
			must(t, s.Disown(disowned, newID()))
			c.jump(d)
			s, report := reopen(t, s, root, testAgent, c.options())
			if report != (OpenReport{}) {
				t.Fatalf("report = %+v", report)
			}
			wantState(t, s, accepted, StateAccepted)
			wantState(t, s, finished, StateFinished)
			wantState(t, s, disowned, StateDisowned)
			if !slices.Contains(s.Lineage(), first) {
				t.Fatal("the clock jump dropped a session from the lineage")
			}
			if d > 0 {
				wantAbsent(t, s, acked)
			} else {
				wantState(t, s, acked, StateAcked)
			}
		})
	}
}

func TestImportFillsOnlyANewStore(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	interrupted, done, doneLater := newID(), newID(), newID()
	calls := 0
	opts := c.options()
	opts.Import = func() []ImportEntry {
		calls++
		return []ImportEntry{
			{ID: interrupted, Type: "install_patches", State: StateAccepted},
			{ID: done, State: StateFinished},
			{ID: done, Type: "run_script", State: StateAccepted}, // journal and outbox both list it
			{ID: doneLater, Type: "run_script", State: StateAccepted},
			{ID: doneLater, State: StateFinished},
			{ID: "mon-1", State: StateFinished},
			{ID: newID(), State: StateDisowned},
		}
	}
	s, report := mustOpen(t, root, testAgent, opts)
	if report.Imported != 3 {
		t.Fatalf("Imported = %d, want 3", report.Imported)
	}
	s, report = reopen(t, s, root, testAgent, opts)
	if calls != 1 || report.Imported != 0 {
		t.Fatalf("Import ran %d times, second report %+v; want once, at creation", calls, report)
	}
	wantState(t, s, interrupted, StateAccepted)
	for _, id := range []string{done, doneLater} {
		wantState(t, s, id, StateFinished)
		if e, _ := s.Lookup(id); e.Type != "run_script" {
			t.Fatalf("type of %s = %q, want the one either record names", id, e.Type)
		}
	}

	must(t, s.Close())
	must(t, os.WriteFile(filepath.Join(root, dirName, headerName), []byte("x"), 0o600))
	s, report = mustOpen(t, root, testAgent, opts)
	if calls != 2 || !report.DamagedMovedAside || report.Imported != 3 {
		t.Fatalf("after damage: calls %d, report %+v", calls, report)
	}
	wantState(t, s, done, StateFinished)
}

func TestConcurrentAcceptOfOneIDSucceedsOnce(t *testing.T) {
	s, _ := mustOpen(t, t.TempDir(), testAgent, newClocks().options())
	for range 20 {
		id := newID()
		var wg sync.WaitGroup
		results := make([]error, 8)
		for i := range results {
			wg.Go(func() { results[i] = s.Accept(id, "x") })
		}
		wg.Wait()
		accepted := 0
		for _, err := range results {
			switch {
			case err == nil:
				accepted++
			case !errors.Is(err, ErrAlreadyRecorded):
				t.Fatalf("Accept = %v", err)
			}
		}
		if accepted != 1 {
			t.Fatalf("%d of %d concurrent Accepts succeeded, want 1", accepted, len(results))
		}
	}
}

func TestClosedStoreRecordsNothing(t *testing.T) {
	s, _ := mustOpen(t, t.TempDir(), testAgent, newClocks().options())
	must(t, s.Close())
	must(t, s.Close())
	if err := s.Accept(newID(), "x"); !errors.Is(err, ErrNotDurable) {
		t.Fatalf("Accept after Close = %v, want ErrNotDurable", err)
	}
	if err := s.Disown(newID(), newID()); !errors.Is(err, ErrNotDurable) {
		t.Fatalf("Disown after Close = %v, want ErrNotDurable", err)
	}
	if !s.Degraded() {
		t.Fatal("a closed store reports it can write")
	}
}

func TestNoTempDirectoryFallback(t *testing.T) {
	tmp := t.TempDir()
	for _, name := range []string{"TMPDIR", "TMP", "TEMP"} {
		t.Setenv(name, tmp)
	}
	t.Chdir(t.TempDir())
	for _, root := range []string{"", "  ", "relative"} {
		if _, _, err := Open(root, testAgent, newClocks().options()); !errors.Is(err, ErrNoDurableStore) {
			t.Fatalf("Open(%q) = %v, want ErrNoDurableStore", root, err)
		}
	}
	if _, _, err := Open(t.TempDir(), " ", newClocks().options()); !errors.Is(err, ErrNoDurableStore) {
		t.Fatalf("Open without an agent id = %v, want ErrNoDurableStore", err)
	}
	for _, dir := range []string{tmp, "."} {
		entries, err := os.ReadDir(dir)
		must(t, err)
		if len(entries) != 0 {
			t.Fatalf("Open without a durable root wrote %v", entries)
		}
	}
}
