package backup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"math/rand/v2"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

var verifiedAtField = regexp.MustCompile(`"verifiedAt":"[^"]*"`)

// addedLines are the lines a pass wrote, without the times in them.
func addedLines(t *testing.T, journal string, from int64) []string {
	t.Helper()
	data, err := os.ReadFile(journal)
	if err != nil {
		t.Fatal(err)
	}
	if int64(len(data)) == from {
		return nil
	}
	return strings.Split(strings.TrimSpace(verifiedAtField.ReplaceAllString(string(data[from:]), `"verifiedAt":null`)), "\n")
}

// TestResumeCheckRandom compares the check pass that reads ahead with the one
// that checks one file at a time, over journals in every state a line can have,
// changed and unreadable sources, damaged, missing and refused objects, failing
// HEADs, stops and session ends. BREEZE_RESUME_CHECK_TRIALS raises the number of
// trials, BREEZE_RESUME_CHECK_SEED repeats one.
func TestResumeCheckRandom(t *testing.T) {
	trials := 20
	if n, _ := strconv.Atoi(os.Getenv("BREEZE_RESUME_CHECK_TRIALS")); n > 0 {
		trials = n
	}
	old := log
	log = slog.New(slog.DiscardHandler)
	defer func() { log = old }()
	first := uint64(time.Now().UnixNano())
	if s, err := strconv.ParseUint(os.Getenv("BREEZE_RESUME_CHECK_SEED"), 10, 64); err == nil {
		first, trials = s, 1
	}
	for i := range trials {
		seed := first + uint64(i)
		synctest.Test(t, func(t *testing.T) { checkRandomResume(t, seed) })
		if t.Failed() {
			t.Fatalf("seed %d", seed)
		}
	}
}

func checkRandomResume(t *testing.T, seed uint64) {
	r := rand.New(rand.NewPCG(seed, 1))
	n := 20 + r.IntN(260)
	generation := journalBaseGeneration(checkFixtureID, "")
	twin := ""
	confirmed := map[string]bool{}
	state := make([]string, n+6)
	f := newCheckFixture(t, n, 32, func(i int, e SnapshotFile, data []byte) any {
		record := func(check storedObjectCheck, age time.Duration, generation string) *journalVerification {
			return &journalVerification{StoredObjectCheck: check, VerifiedAt: time.Now().Add(-age).UTC(), BaseGeneration: generation}
		}
		line := journalEntryLine{SnapshotFile: e}
		k := r.IntN(24)
		state[i] = fmt.Sprintf("line %d", k)
		switch k {
		case 0:
			return nil // uploaded without its line
		case 1:
			line.Verification = record(storedCheckOK, time.Hour, generation)
		case 2:
			line.Verification = record(storedCheckOK, 8*24*time.Hour, generation)
		case 3:
			line.Verification = record(storedCheckOK, -time.Hour, generation)
		case 4:
			line.Verification = record(storedCheckNone, time.Hour, generation)
		case 5:
			line.Verification = record(storedCheckOK, time.Hour, "another")
		case 6:
			line.Verification = record(storedCheckMismatch, time.Hour, generation)
		case 7:
			line.Verification = record(storedCheckMissing, time.Hour, generation)
		case 8:
			line.Volatile = true
			line.Verification = record(storedCheckOK, time.Hour, generation)
		case 9:
			line.BackupPath = strings.Replace(e.BackupPath, checkFixtureID, "snapshot-older", 1)
		case 10:
			line.Checksum = ""
		case 11: // a seed upload
			line.Verification = &journalVerification{Upload: md5Proof(data)}
		case 12: // one a pass has seen
			line.Verification = record(storedCheckNone, time.Hour, generation)
			line.Verification.Upload = md5Proof(data)
		case 13: // case twins
			if twin != "" {
				line.BackupPath, twin = strings.ToUpper(twin[len(twin)-8:]), ""
				line.BackupPath = "snapshots/" + checkFixtureID + "/files/X" + line.BackupPath
			}
		case 14, 15, 16, 17, 18:
			line.Verification = ordinaryLine(i, e, data).(journalEntryLine).Verification
			line.Volatile = k == 14
			confirmed[e.BackupPath] = true
		}
		if r.IntN(12) == 0 {
			twin = e.BackupPath
			line.BackupPath = "snapshots/" + checkFixtureID + "/files/x" + twin[len(twin)-8:]
		}
		if confirmed[e.BackupPath] {
			confirmed[line.BackupPath] = true
		}
		return line
	})
	// Overlapping roots walk a file twice.
	for range r.IntN(6) {
		i := r.IntN(n)
		state[len(f.files)] = fmt.Sprintf("walked again after %d", i)
		again := f.files[i]
		again.snapshotPath = fmt.Sprintf("path_1/%06d", len(f.files))
		f.files = append(f.files, again)
	}
	var fault []string
	for i, e := range f.entries {
		k := r.IntN(20)
		state[i] += fmt.Sprintf(", change %d", k)
		switch k {
		case 0:
			rewriteKeepingStat(t, e.SourcePath, string(checkContent(9000+i, 32)))
		case 1:
			f.files[i].modTime = e.ModTime.Add(time.Minute)
		case 2:
			f.files[i].size++
		case 3:
			if err := os.Remove(e.SourcePath); err != nil {
				t.Fatal(err)
			}
		case 4, 5:
			delete(f.store.objects, e.BackupPath)
		case 6, 7:
			f.store.objects[e.BackupPath] = checkContent(9000+i, 32)
		case 8:
			f.store.objects[e.BackupPath] = checkContent(9000+i, 40)
		case 9:
			f.store.etags[e.BackupPath] = "0123"
		case 10:
			// A refusal of 32 in a row ends the run. An object HEAD confirms
			// is not read, so a read that fails is no difference there.
			if len(fault) < 20 && !confirmed[e.BackupPath] {
				fault = append(fault, e.BackupPath)
			}
		}
	}
	status := []int{400, 403, 500}[r.IntN(3)]
	f.store.getFault = func(key string) int {
		if slices.Contains(fault, key) {
			return status
		}
		return 0
	}
	if r.IntN(3) == 0 {
		// A HEAD that has no answer uploads what a seed upload's proof covers,
		// in either pass, and reads back what an ordinary one's does.
		none := []string{"timeout", "forbidden", "502"}[r.IntN(3)]
		f.store.headFault = func(string) string { return none }
	}
	// Only the pass that reads the proofs of ordinary uploads takes one back, with
	// a line that says nothing else.
	added := func(journal string, from int64) []string {
		return slices.DeleteFunc(addedLines(t, journal, from), func(raw string) bool {
			var line journalEntryLine
			if err := json.Unmarshal([]byte(raw), &line); err != nil {
				t.Fatal(err)
			}
			return line.Verification == nil && confirmed[line.BackupPath]
		})
	}
	from := journalSize(t, f.journal)
	pass := func(name string, streaming bool, prepare func(*checkStore) context.Context) (string, []bool, *checkStore, error) {
		path := filepath.Join(f.dir, name)
		data, err := os.ReadFile(f.journal)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		store := newCheckStore()
		store.objects, store.etags = maps.Clone(f.store.objects), f.store.etags
		store.getFault, store.headFault = f.store.getFault, f.store.headFault
		ctx := t.Context()
		if prepare != nil {
			ctx = prepare(store)
		}
		g := *f
		g.store = store
		reused, err := g.check(ctx, t, store.writer(t, f.id, -1), path, streaming)
		return path, reused, store, err
	}
	// Reads finish in any order.
	jitter := func(s *checkStore) context.Context {
		s.onGet = func(key string) {
			time.Sleep(time.Duration(len(key)*7+int(key[len(key)-4]))%13*time.Millisecond + time.Millisecond)
		}
		return t.Context()
	}
	differ := func(when string, got, want []bool) {
		for i := range want {
			if got[i] != want[i] {
				t.Errorf("%sfile %d (%s): reused %v, one at a time %v", when, i, state[i], got[i], want[i])
			}
		}
	}
	oldPath, want, serial, err := pass("old", false, nil)
	if err != nil {
		t.Fatal(err)
	}
	newPath, got, ahead, err := pass("new", true, jitter)
	if err != nil {
		t.Fatal(err)
	}
	wantLines, gotLines := added(oldPath, from), added(newPath, from)
	differ(fmt.Sprintf("status %d, HEAD fault %v, ", status, f.store.headFault != nil), got, want)
	if !slices.Equal(gotLines, wantLines) {
		t.Errorf("wrote %d lines, one at a time %d", len(gotLines), len(wantLines))
		for i := range min(len(gotLines), len(wantLines)) {
			if gotLines[i] != wantLines[i] {
				t.Errorf("line %d:\n%s\n%s", i, gotLines[i], wantLines[i])
				break
			}
		}
	}
	if status != 500 && ahead.gets > serial.gets+6 {
		t.Errorf("%d reads, one at a time %d", ahead.gets, serial.gets)
	}

	// Cut the pass off: the journal holds the beginning of the full one, and
	// from there the next job decides like one that checks one at a time.
	stopped := r.IntN(2) == 0
	at := 1 + r.IntN(max(1, serial.gets))
	cut := func(s *checkStore) context.Context {
		jitter(s)
		if !stopped {
			s.endAfter = at
			return t.Context()
		}
		ctx, cancel := context.WithCancel(t.Context())
		delay, count := s.onGet, 0
		s.onGet = func(key string) {
			delay(key)
			s.mu.Lock()
			count++
			if count == at {
				cancel()
			}
			s.mu.Unlock()
		}
		return ctx
	}
	cutPath, _, _, err := pass("cut", true, cut)
	if err != nil && !errors.Is(err, errBackupStopped) && !errors.Is(err, context.Canceled) && !errors.Is(err, providers.ErrStorageSessionUnavailable) {
		t.Fatal(err)
	}
	lines := added(cutPath, from)
	for i, line := range lines {
		// The read a stop interrupts leaves a record that still owes it.
		if i >= len(wantLines) || line != wantLines[i] && (!stopped || i != len(lines)-1) {
			t.Errorf("cut pass (stopped=%v at %d) wrote line %d of %d: %s", stopped, at, i, len(lines), line)
			break
		}
	}
	data, err := os.ReadFile(cutPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f.journal, data, 0600); err != nil {
		t.Fatal(err)
	}
	from = journalSize(t, f.journal)
	oldPath, want, _, err = pass("next-old", false, nil)
	if err != nil {
		t.Fatal(err)
	}
	newPath, got, _, err = pass("next", true, jitter)
	if err != nil {
		t.Fatal(err)
	}
	differ(fmt.Sprintf("after a cut (stopped=%v at %d) ", stopped, at), got, want)
	if !slices.Equal(added(newPath, from), added(oldPath, from)) {
		t.Errorf("after a cut (stopped=%v at %d) the journals differ", stopped, at)
	}
}
