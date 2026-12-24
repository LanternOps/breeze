package backup

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

// A torn line suppresses reuse of every proof. If the repair failed, a
// plain entry still has nothing to retract before its replacement PUT.
func TestJoinTailRepairCrash(t *testing.T) {
	for _, tc := range []struct {
		name                         string
		appendOnly, verified, poison bool
	}{
		{"default plain", false, false, false},
		{"default verified", false, true, false},
		{"stream plain", true, false, false},
		{"stream verified", true, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "journal")
			j, _, err := openSnapshotJournalAt(testJournalPath(t, path), "join", time.Hour)
			if err != nil {
				t.Fatal(err)
			}
			e := digestEntry(j, "a")
			if tc.verified {
				err = j.recordDigestUpload(e, "B", abcMD5)
			} else {
				err = j.Record(e)
			}
			j.Abandon()
			if err != nil {
				t.Fatal(err)
			}
			appendRaw(t, path, longFragment(t))
			before, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			func() {
				defer setJournalTailRepairFnForTest(func(string, int64, journalHeader) error { return os.ErrPermission })()
				var resumed bool
				if tc.appendOnly {
					j, resumed, err = openAppendOnlyForTest(t, path, "join", time.Hour)
				} else {
					j, resumed, err = openSnapshotJournalAt(testJournalPath(t, path), "join", time.Hour)
				}
				if err != nil || !resumed || !j.CheckpointingDisabled() {
					t.Fatal(resumed, err)
				}
				defer j.Abandon()
				if !tc.appendOnly {
					j.clearVerification("a")
					return
				}
				if err := j.replay.Drain(func(line journalEntryLine) error {
					if line.Verification != nil {
						t.Fatal("reuse proof survived torn tail")
					}
					j.current = &line
					// A lost attempt to add trust to a plain entry cannot
					// retract any previous proof either.
					if !tc.verified {
						if err := j.recordVerification(e, journalVerification{StoredObjectCheck: storedCheckOK}); err == nil {
							t.Fatal("unexpected evidence write on unrepaired tail")
						}
					}
					j.clearVerification("a", line)
					return nil
				}); err != nil {
					t.Fatal(err)
				}
			}() // crash before recording a replacement
			after, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if tc.poison {
				if len(after) != 0 {
					t.Fatal("unretracted proof survived crash")
				}
				return
			}
			if !bytes.Equal(before, after) {
				t.Fatal("checkpoint changed during failed repair")
			}
			j, resumed, err := openSnapshotJournalAt(testJournalPath(t, path), "join", time.Hour)
			if err != nil || !resumed {
				t.Fatal(resumed, err)
			}
			defer j.Abandon()
			if j.entries["a"].BackupPath != e.BackupPath || len(j.verifications) != 0 {
				t.Fatal("lost entry or resurrected a proof")
			}
		})
	}
}

// The lookahead drain starts inside another drain of the same sorter.
// In memory it sorts the live batch again. Neither cursor may skip or
// repeat an entry as the download authorization window advances.
func TestJoinNestedReplay(t *testing.T) {
	for _, budget := range []int{0, 4 << 10} {
		t.Run(fmt.Sprint(budget), func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "journal")
			j, _, err := openSnapshotJournalAt(testJournalPath(t, path), "join", time.Hour)
			if err != nil {
				t.Fatal(err)
			}
			var want []string
			for i := range 35 {
				e := digestEntry(j, fmt.Sprintf("%02d", 34-i))
				e.Size = 1 << 30
				want = append(want, e.BackupPath)
				if err := j.Record(e); err != nil {
					t.Fatal(err)
				}
			}
			slices.Reverse(want)
			j.Abandon()
			s, err := openWalkSpool(dir, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				if err := s.Close(); err != nil {
					t.Error(err)
				}
			}()
			j, resumed, err := openSpoolingJournal(testJournalPath(t, path), "join", time.Hour, s, budget)
			if err != nil || !resumed {
				t.Fatal(resumed, err)
			}
			defer j.Abandon()
			if j.replay.sorted.Spilled() != (budget != 0) {
				t.Fatal("wrong sorter path")
			}
			j.header.VerifyStoredEntries = true
			p := &replayDownloads{digestIssuer: &digestIssuer{fakeIssuer: newFakeIssuer(j.snapshotID), t: t}}
			v := newResumeVerifier(j, p, j.snapshotID)
			var visited, planned []string
			if err := v.visitReplay(t.Context(), p, j.replay.Drain, func(line journalEntryLine) error {
				visited = append(visited, line.BackupPath)
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			for _, batch := range p.batches {
				planned = append(planned, batch...)
			}
			if !slices.Equal(visited, want) || !slices.Equal(planned, want) || len(p.batches) != 9 {
				t.Fatalf("visits %v, batches %v, want %v", visited, p.batches, want)
			}
		})
	}
}

func TestJoinRetractNewerMetadata(t *testing.T) {
	for _, kind := range []string{"plain", "digest", "verification", "displaced", "drain again"} {
		t.Run(kind, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "journal")
			j, _, err := openSnapshotJournalAt(testJournalPath(t, path), "join", time.Hour)
			if err != nil {
				t.Fatal(err)
			}
			e := digestEntry(j, "a")
			if err := j.recordDigestUpload(e, "B", abcMD5); err != nil {
				t.Fatal(err)
			}
			j.Abandon()
			j, resumed, err := openAppendOnlyForTest(t, path, "join", time.Hour)
			if err != nil || !resumed {
				t.Fatal(resumed, err)
			}
			var stale journalEntryLine
			if err := j.replay.Drain(func(line journalEntryLine) error { stale = line; return nil }); err != nil {
				t.Fatal(err)
			}
			other := digestEntry(j, "b")
			j.current = &journalEntryLine{SnapshotFile: other}
			e.Size++
			e.BackupPath += "-replacement"
			switch kind {
			case "plain", "displaced", "drain again":
				err = j.Record(e)
			case "digest":
				err = j.recordDigestUpload(e, "B", abcMD5)
			case "verification":
				err = j.recordVerification(e, journalVerification{StoredObjectCheck: storedCheckOK})
			}
			if err != nil {
				t.Fatal(err)
			}
			if kind == "drain again" {
				if err := j.replay.Drain(func(line journalEntryLine) error { stale = line; return nil }); err != nil {
					t.Fatal(err)
				}
			}
			if err := j.recordVerification(other, journalVerification{}); err != nil {
				t.Fatal(err)
			}
			if kind == "displaced" {
				for range 8 {
					if err := j.Record(other); err != nil {
						t.Fatal(err)
					}
				}
			}
			j.clearVerification("a", stale)
			j.Abandon()
			if kind == "displaced" {
				if info, err := os.Stat(path); err != nil || info.Size() != 0 {
					t.Fatal("unknown newer metadata should poison", info, err)
				}
				return
			}
			r, err := readJournal(path)
			if err != nil {
				t.Fatal(err)
			}
			got := r.entries["a"]
			if _, trusted := r.verifications["a"]; trusted || got.BackupPath != e.BackupPath || got.Size != e.Size {
				t.Fatalf("retraction resurrected stale metadata or trust: %v, verified %v", got, trusted)
			}
		})
	}
}
