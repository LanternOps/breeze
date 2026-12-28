package cmdstore

import (
	"bytes"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// tailDamage is what can happen to the end of a log so that it cannot be read.
// Only the first kinds are lines that never were durable.
var tailDamage = map[string]struct {
	do   func(raw []byte) []byte
	lost int // durable lines that are gone
}{
	"half a line more": {func(raw []byte) []byte { return append(raw, raw[lineStart(raw, 1):len(raw)-20]...) }, 0},
	"zeros more":       {func(raw []byte) []byte { return append(raw, make([]byte, 300)...) }, 0},

	"half the last line":                   {func(raw []byte) []byte { return raw[:len(raw)-20] }, 1},
	"bit flipped in the last line":         {func(raw []byte) []byte { raw[len(raw)-30] ^= 1; return raw }, 1},
	"last newline flipped":                 {func(raw []byte) []byte { raw[len(raw)-1] ^= 1; return raw }, 1},
	"newline before the last line flipped": {func(raw []byte) []byte { raw[lineStart(raw, 1)-1] ^= 1; return raw }, 2},
	"last five lines zero filled":          {func(raw []byte) []byte { clear(raw[lineStart(raw, 5):]); return raw }, 5},
}

// lineStart returns where the nth line from the end starts.
func lineStart(raw []byte, n int) int {
	end := len(raw) - 1
	for range n {
		end = bytes.LastIndexByte(raw[:end], '\n')
	}
	return end + 1
}

func damageLog(t *testing.T, root string, do func([]byte) []byte) {
	t.Helper()
	path := logPath(t, root)
	raw, err := os.ReadFile(path)
	must(t, err)
	must(t, os.WriteFile(path, do(raw), 0o600))
}

// wantUnrelated fails if a server that knows old would believe got about a
// command delivered under old.
func wantUnrelated(t *testing.T, got, old Identity) {
	t.Helper()
	if got.StoreID == "" || got.StoreID == old.StoreID {
		t.Errorf("store id = %q, want a new one", got.StoreID)
	}
	for _, session := range old.Lineage {
		if slices.Contains(got.Lineage, session) {
			t.Errorf("session %s is still in the lineage", session)
		}
	}
}

// The lines that were cut may have been durable. The store keeps what it can
// still read, and gives up the identity under which it could have denied the
// rest.
func TestTornTailTruncated(t *testing.T) {
	for name, damage := range tailDamage {
		t.Run(name, func(t *testing.T) {
			root, c := t.TempDir(), newClocks()
			s, _ := mustOpen(t, root, testAgent, c.options())
			s, _ = reopen(t, s, root, testAgent, c.options())
			old := s.Identity()
			var ids []string
			for range 20 {
				ids = append(ids, newID())
				accept(t, s, ids[len(ids)-1], "x")
			}
			must(t, s.Close())
			damageLog(t, root, damage.do)

			s, report := mustOpen(t, root, testAgent, c.options())
			if report != (OpenReport{TornTailTruncated: true}) {
				t.Fatalf("report = %+v, want only TornTailTruncated", report)
			}
			now := s.Identity()
			wantUnrelated(t, now, old)
			if !slices.Equal(now.Lineage, []string{now.SessionID}) {
				t.Errorf("lineage = %v, want only the current session", now.Lineage)
			}
			kept := len(ids) - damage.lost
			for _, id := range ids[:kept] {
				wantState(t, s, id, StateAccepted)
				if _, err := s.Disown(id, newID()); err == nil {
					t.Errorf("Disown(%s) succeeded for a command the store lists", id)
				}
			}
			for _, id := range ids[kept:] {
				wantAbsent(t, s, id)
				if under, err := s.Disown(id, newID()); err == nil {
					wantUnrelated(t, under, old)
				}
			}

			after := newID()
			accept(t, s, after, "x")
			s, report = reopen(t, s, root, testAgent, c.options())
			if again := s.Identity(); report != (OpenReport{}) || again.StoreID != now.StoreID || again.Lineage[0] != now.SessionID {
				t.Fatalf("second open = %+v, %+v; want the same clean store", report, again)
			}
			wantState(t, s, ids[0], StateAccepted)
			wantState(t, s, after, StateAccepted)
		})
	}
}

// Another agent's store is moved aside as it is, whatever state its log is in.
func TestTornLogOfAnotherAgentIsMovedAsideUnchanged(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	accept(t, s, newID(), "x")
	must(t, s.Close())
	path := logPath(t, root)
	damageLog(t, root, tailDamage["bit flipped in the last line"].do)
	before, err := os.ReadFile(path)
	must(t, err)
	_, report := mustOpen(t, root, "agent-b", c.options())
	if want := (OpenReport{Created: true, AgentChanged: true, MovedAsideTo: report.MovedAsideTo}); report != want {
		t.Fatalf("report = %+v, want %+v", report, want)
	}
	after, err := os.ReadFile(filepath.Join(report.MovedAsideTo, filepath.Base(path)))
	if err != nil || !bytes.Equal(before, after) {
		t.Fatalf("the other agent's log was changed: %v", err)
	}
}
