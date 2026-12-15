package backup

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math/rand"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

type parityUpload struct {
	Key  string
	Body []byte
}
type parityStore struct {
	*mockProvider
	puts []parityUpload
}

func (p *parityStore) UploadWithDigest(_ context.Context, local, key string) (providers.UploadDigest, error) {
	b, err := os.ReadFile(local)
	if err != nil {
		return providers.UploadDigest{}, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.files[key] = b
	p.puts = append(p.puts, parityUpload{key, b})
	return digestBytes(b), nil
}

type parityPlanner struct {
	*parityStore
	plan []providers.PlannedUpload
}

func (p *parityPlanner) PrepareUploads(entries []providers.PlannedUpload) {
	p.plan = append(p.plan, entries...)
}

// A journal-free partial publish still needs a deterministic snapshot ID.
type parityIssuer struct{ *parityStore }

func (*parityIssuer) SnapshotID() string { return "partial" }
func (*parityIssuer) ResumeSnapshot(context.Context, string) (providers.ResumeMode, error) {
	return 0, providers.ErrSnapshotNotResumable
}

type passTrace struct {
	puts            []parityUpload
	plan            []providers.PlannedUpload
	journal, result []byte
	removed         bool
	progress        []RunProgress
	warnings        []string
	failure         string
}

// Each pass runs on the same virtual clock so even timestamp-bearing bytes
// (including manifest digests in journal updates) can be compared literally.
// One worker makes PUT order observable independently of scheduler order.
func tracePass(t *testing.T, files []backupFile, base *Snapshot, initial []byte, planner bool, state string, budget int) (out passTrace) {
	t.Helper()
	dir := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		path := filepath.Join(dir, "journal")
		var j *snapshotJournal
		var err error
		if initial != nil {
			if err := os.WriteFile(path, initial, 0600); err != nil {
				t.Fatal(err)
			}
			var resumed bool
			if budget == 0 {
				j, resumed, err = openSnapshotJournalAt(path, "corpus", time.Hour)
			} else {
				workspace, openErr := openWalkSpool(dir, 0)
				if openErr != nil {
					t.Fatal(openErr)
				}
				defer func() {
					if e := workspace.Close(); e != nil {
						t.Error(e)
					}
				}()
				j, resumed, err = openSpoolingJournal(path, "corpus", time.Hour, workspace, budget)
			}
			if err != nil || !resumed {
				t.Fatalf("opening parity journal: resumed=%v err=%v", resumed, err)
			}
			defer func() {
				if !out.removed {
					j.Abandon()
				}
			}()
			if budget != 0 {
				if !j.appendOnly || j.entries != nil || j.verifications != nil || j.replay == nil {
					t.Fatal("expected append-only replay")
				}
				// Test-only bridge for the compiled oracle's random-access
				// lookup. All writes still use the real append-only journal.
				j.entries = make(map[string]SnapshotFile)
				j.verifications = make(map[string]journalVerification)
				if err := j.replay.Drain(func(line journalEntryLine) error {
					key := journalEntryKey(line.SnapshotFile)
					j.entries[key] = line.SnapshotFile
					if line.Verification != nil {
						j.verifications[key] = *line.Verification
					}
					return nil
				}); err != nil {
					t.Fatal(err)
				}
				if err := j.closeReplay(); err != nil {
					t.Fatal(err)
				}
			}
			defer setJournalRemoveFnForTest(func(name string) error {
				var readErr error
				out.journal, readErr = os.ReadFile(name)
				if readErr != nil {
					return readErr
				}
				out.removed = true
				return os.Remove(name)
			})()
		}
		store := &parityStore{mockProvider: newMockProvider()}
		p := &parityPlanner{parityStore: store}
		var provider providers.BackupProvider = store
		if planner {
			provider = p
		}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var live sourceLivenessFn
		if state == "source gone" {
			provider = &parityIssuer{store}
			live = func(string) error { return errSourceSnapshotGone }
		}
		progress := func(f RunProgress) {
			out.progress = append(out.progress, f)
			if state == "stop at registration" {
				cancel()
			}
		}
		snap, runErr := createSnapshotWithProgress(ctx, provider, files, progress, j, base, live,
			withRunIdentity("corpus"), withRunWarning(func(w string) { out.warnings = append(out.warnings, w) }))
		out.failure = fmt.Sprint(runErr)
		out.puts, out.plan = store.puts, p.plan
		if budget != 0 && snap != nil {
			for _, put := range out.puts {
				if !strings.HasSuffix(put.Key, "/manifest.json") {
					continue
				}
				var b bytes.Buffer
				sink, err := newManifestSink(&b, snap)
				if err != nil {
					t.Fatal(err)
				}
				for _, entry := range snap.Files {
					if err := sink.Append(entry); err != nil {
						t.Fatal(err)
					}
				}
				if err := sink.Finish(snap); err != nil {
					t.Fatal(err)
				}
				if !bytes.Equal(b.Bytes(), put.Body) {
					t.Fatal("streamed manifest differs from published bytes")
				}
			}
		}
		out.result, err = json.Marshal(snap)
		if err != nil {
			t.Fatal(err)
		}
		if initial != nil && !out.removed {
			out.journal, err = os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
		}
	})
	return
}

// Exercise the spool boundaries and manifest encoder independently. Both
// traces still use the compiled oracle for upload scheduling and decisions.
func TestStreamWalkParity(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	dir := filepath.Join(t.TempDir(), "spool")
	if _, err := TrustedStateDir(dir); err != nil {
		t.Fatal(err)
	}
	d, err := extsort.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := d.Close(); err != nil {
			t.Error(err)
		}
	}()
	corpus := backupCorpus(t, 42)
	for seed := range 201 {
		cases := corpus
		if seed != 0 {
			cases = cases[2:3]
		}
		for _, c := range cases {
			m := &BackupManager{}
			files, _, _ := m.collectBackupFilesWithSkips(t.Context(), c.roots, c.exclude, c.journals)
			// Vary the selection while reusing the same backing files. This
			// exercises different first claimants without creating 200 trees.
			if seed != 0 {
				rng := rand.New(rand.NewSource(int64(seed)))
				selected := files[:0]
				for _, f := range files {
					if rng.Intn(2) == 0 {
						selected = append(selected, f)
					}
				}
				files = selected
			}
			var base *Snapshot
			if c.base != nil {
				base = &Snapshot{ID: "base", Files: c.base}
			}
			states := corpusJournals(t, int64(seed))
			if seed != 0 {
				states = map[string][]byte{"verified": states["verified"]}
			} else if c.name == "single" {
				f := files[0]
				line := SnapshotFile{SourcePath: f.sourcePath, ModTime: f.modTime, Size: f.size, Checksum: digestBytes([]byte("data")).SHA256, BackupPath: "snapshots/0/files/resume"}
				var b bytes.Buffer
				b.Write(states["verified"])
				for range 3 {
					if err := json.NewEncoder(&b).Encode(line); err != nil {
						t.Fatal(err)
					}
				}
				states["resume"] = b.Bytes()
				states["source gone"] = nil
				states["stop at registration"] = states["verified"]
			}
			for state, initial := range states {
				planner := seed%2 == 0
				files := files
				if state == "source gone" {
					planner = false
					files = append(files[:1:1], backupFile{sourcePath: filepath.Join(t.TempDir(), "lost"), snapshotPath: "z/lost", size: 4})
				}
				want := tracePass(t, files, base, initial, planner, state, 0)
				if state != "stop at registration" && initial != nil && len(files) > 0 && (!want.removed || len(want.puts) == 0) {
					t.Fatalf("%s oracle failed: %s", c.name, want.failure)
				}
				if state == "source gone" && (!strings.Contains(want.failure, errSourceSnapshotGone.Error()) || len(want.puts) != 2 || !strings.HasSuffix(want.puts[1].Key, "/manifest.json")) {
					t.Fatalf("expected partial publish: %s, %d uploads", want.failure, len(want.puts))
				}
				if state == "stop at registration" && (want.failure != errBackupStopped.Error() || len(want.puts) != 0) {
					t.Fatalf("expected stop before upload: %s, %d uploads", want.failure, len(want.puts))
				}
				if state == "resume" && (len(want.progress) == 0 || want.progress[0].FilesDone != 1) {
					t.Fatalf("expected a resumed file: %+v", want.progress)
				}
				for _, budget := range []int{extsort.DefaultBudget, 4096} {
					sink := newWalkSink(d, budget)
					for _, f := range files {
						if err := sink.add(f); err != nil {
							t.Fatal(err)
						}
					}
					var gotFiles []backupFile
					if err := sink.drain(func(f backupFile) error { gotFiles = append(gotFiles, f); return nil }); err != nil {
						t.Fatal(err)
					}
					if err := sink.sorted.Close(); err != nil {
						t.Fatal(err)
					}
					gotBase := base
					if base != nil {
						cfg := baseSpoolOptions{dir: d, budget: budget}
						builder := cfg.builder()
						for i := range base.Files {
							builder.keep(&base.Files[i])
						}
						spool, _, err := builder.finish(base, "", nil)
						if err != nil {
							t.Fatal(err)
						}
						gotBase = &Snapshot{ID: spool.id}
						if err := spool.Drain(func(f SnapshotFile) error { gotBase.Files = append(gotBase.Files, f); return nil }); err != nil {
							t.Fatal(err)
						}
						// Compare raw output before the oracle can reapply taint.
						expected := buildPreviousIndex(base)
						if len(expected) != len(gotBase.Files) {
							t.Fatal("unexpected surviving base entries")
						}
						for _, entry := range gotBase.Files {
							k := journalEntryKey(entry)
							want, ok := expected[k]
							gotJSON, gotErr := json.Marshal(entry)
							wantJSON, wantErr := json.Marshal(want)
							if !ok || gotErr != nil || wantErr != nil || !bytes.Equal(gotJSON, wantJSON) {
								t.Fatalf("base entry %q serialized as %s (%v), want %s (%v)", k, gotJSON, gotErr, wantJSON, wantErr)
							}
							// JSON can round-trip a zero offset from time.Local to time.UTC.
							if !entry.ModTime.Equal(want.ModTime) {
								t.Fatalf("wrong base mod time for %q", k)
							}
							entry.ModTime = want.ModTime
							if !reflect.DeepEqual(entry, want) {
								t.Fatalf("wrong base entry for %q", k)
							}
							delete(expected, k)
						}
						if err := spool.Close(); err != nil {
							t.Fatal(err)
						}
					}
					got := tracePass(t, gotFiles, gotBase, initial, planner, state, budget)
					if !reflect.DeepEqual(want, got) {
						t.Fatalf("seed %d %s %s budget %d: unequal trace (puts=%v plan=%v journal=%v result=%v progress=%v warnings=%v error=%q/%q)", seed, c.name, state, budget, reflect.DeepEqual(want.puts, got.puts), reflect.DeepEqual(want.plan, got.plan), bytes.Equal(want.journal, got.journal), bytes.Equal(want.result, got.result), reflect.DeepEqual(want.progress, got.progress), reflect.DeepEqual(want.warnings, got.warnings), want.failure, got.failure)
					}
				}
			}
		}
	}
}

// A crash after clearing a record must never resurrect proof written since
// the join, even when another key was processed between those operations.
func TestStreamRetractionAfterReplay(t *testing.T) {
	for _, state := range []string{"ordinary", "Record", "verification", "clear", "seed upload", "unset"} {
		t.Run(state, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "journal")
			j, _, err := openAppendOnlyForTest(t, path, "corpus", time.Hour)
			if err != nil {
				t.Fatal(err)
			}
			entry := SnapshotFile{SourcePath: "shadow", OriginalPath: "live", BackupPath: "object", Size: 4}
			if err := j.Record(entry); err != nil {
				t.Fatal(err)
			}
			other := digestEntry(j, "other")
			if err := j.recordDigestUpload(other, "B", abcMD5); err != nil {
				t.Fatal(err)
			}
			j.Abandon()
			j, resumed, err := openAppendOnlyForTest(t, path, "corpus", time.Hour)
			if err != nil || !resumed {
				t.Fatal(err)
			}
			// A write before the visit must not force a redundant retraction.
			if err := j.recordVerification(other, journalVerification{}); err != nil {
				t.Fatal(err)
			}
			var stale, second journalEntryLine
			if err := j.replay.Drain(func(line journalEntryLine) error {
				if line.SourcePath == "other" {
					second = line
				} else {
					stale = line
				}
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			if second.Verification == nil || stale.Verification != nil || stale.OriginalPath != "live" {
				t.Fatal(stale)
			}
			proof := journalVerification{StoredObjectCheck: storedCheckOK, VerifiedAt: time.Now(), BaseGeneration: j.baseGeneration()}
			old := openJournalReader
			reads := 0
			openJournalReader = func(name string) (*os.File, error) { reads++; return old(name) }
			defer func() { openJournalReader = old }()
			if state != "ordinary" {
				if err := j.recordVerification(entry, proof); err != nil {
					t.Fatal(err)
				}
			}
			switch state {
			case "unset":
				j.current = nil // visitReplay releases its cursor
			case "Record":
				err = j.Record(other)
			case "verification":
				err = j.recordVerification(other, proof)
			case "clear":
				j.clearVerification("other", second)
			case "seed upload":
				err = j.recordDigestUpload(other, "B", abcMD5)
			}
			if err != nil {
				t.Fatal(err)
			}
			before, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			j.clearVerification("live", stale)
			j.Abandon() // crash before Record(entry)
			if reads != 0 {
				t.Fatalf("%d journal rescans during visit", reads)
			}
			if state == "ordinary" {
				if after, err := os.Stat(path); err != nil || after.Size() != before.Size() {
					t.Fatalf("clear appended without intervening evidence: %v %v", after, err)
				}
			}
			got, err := readJournal(path)
			if err != nil {
				t.Fatal(err)
			}
			if _, ok := got.verifications["live"]; ok || !reflect.DeepEqual(got.entries["live"], entry) {
				t.Fatalf("stale replay left trusted evidence: %+v", got.verifications)
			}
		})
	}
}

func TestStreamDisplacedReaders(t *testing.T) {
	j, _, err := openAppendOnlyForTest(t, filepath.Join(t.TempDir(), "journal"), "corpus", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Abandon()
	e, other := digestEntry(j, "live"), digestEntry(j, "other")
	p := &parityChecker{&digestIssuer{fakeIssuer: newFakeIssuer(j.snapshotID), seed: true, t: t}, &journalReaderTrace{}}
	v := newResumeVerifier(j, p, j.snapshotID)
	if err := j.recordDigestUpload(e, "B", e.BackupPath); err != nil {
		t.Fatal(err)
	}
	if match, err := v.metadataMatch(t.Context(), e.SourcePath, e); err != nil || !match {
		t.Fatal("expected initial digest match", err)
	}
	j.clearVerification(e.SourcePath)
	if err := j.recordVerification(other, journalVerification{}); err != nil {
		t.Fatal(err)
	}
	if match, err := v.metadataMatch(t.Context(), e.SourcePath, e); err != nil || match {
		t.Error("cached match survived retraction and displacement", err)
	}
	moved := e
	moved.BackupPath += "-new"
	if err := j.recordDigestUpload(moved, "B", e.BackupPath); err != nil {
		t.Fatal(err)
	}
	if match, err := v.metadataMatch(t.Context(), moved.SourcePath, moved); err != nil || match {
		t.Error("cached match transferred to another object", err)
	}
	if err := j.recordDigestUpload(e, "B", "changed"); err != nil {
		t.Fatal(err)
	}
	if match, err := v.metadataMatch(t.Context(), e.SourcePath, e); err != nil || match {
		t.Error("cached match transferred to different upload evidence", err)
	}

	j.current = &journalEntryLine{SnapshotFile: e, tainted: true}
	if err := j.recordVerification(other, journalVerification{}); err != nil {
		t.Fatal(err)
	}
	if !v.collides(e.SourcePath, e.BackupPath) {
		t.Error("displacing a tainted join made it safe to reuse")
	}
}

func TestJournalCrashRetraction(t *testing.T) {
	for _, state := range []string{"same run", "unrepaired key", "unrepaired joined", "many clears"} {
		t.Run(state, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "journal")
			j, _, err := openAppendOnlyForTest(t, path, "corpus", time.Hour)
			if err != nil {
				t.Fatal(err)
			}
			old := openJournalReader
			reads := 0
			openJournalReader = func(name string) (*os.File, error) { reads++; return old(name) }
			defer func() { openJournalReader = old }()
			n := 1
			if state == "many clears" {
				n = 64
			}
			for i := range n {
				e := digestEntry(j, fmt.Sprint(i))
				if err := j.recordDigestUpload(e, "B", abcMD5); err != nil {
					t.Fatal(err)
				}
			}
			torn := strings.HasPrefix(state, "unrepaired")
			if state == "same run" {
				j.clearVerification("0")
			} else {
				j.Abandon()
				if torn {
					b, err := os.ReadFile(path)
					if err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(path, append(b, '{'), 0600); err != nil {
						t.Fatal(err)
					}
					defer setJournalTailRepairFnForTest(func(string, int64, journalHeader) error { return os.ErrPermission })()
				}
				var resumed bool
				j, resumed, err = openAppendOnlyForTest(t, path, "corpus", time.Hour)
				if err != nil || !resumed || j.CheckpointingDisabled() != torn {
					t.Fatal(resumed, err)
				}
				if err := j.replay.Drain(func(line journalEntryLine) error {
					if state == "unrepaired key" {
						j.clearVerification(line.SourcePath)
					} else {
						j.clearVerification(line.SourcePath, line)
					}
					return nil
				}); err != nil {
					t.Fatal(err)
				}
			}
			j.Abandon()
			want := 1
			if state == "same run" {
				want = 0
			}
			if reads != want {
				t.Errorf("%d journal reads for %d clears, want %d", reads, n, want)
			}
			// Crash before recording a replacement upload.
			if torn {
				if info, err := os.Stat(path); err != nil || info.Size() != 0 {
					t.Fatalf("failed clear did not poison journal: %v %v", info, err)
				}
				return
			}
			r, err := readJournal(path)
			if err != nil || len(r.entries) != n || len(r.verifications) != 0 {
				t.Fatalf("lost entries or retained trust: %v %v", r, err)
			}
		})
	}
}

func TestDefaultJournalReaderGolden(t *testing.T) {
	j := digestJournal(t)
	e := digestEntry(j, "file")
	if err := j.recordDigestUpload(e, "B", abcMD5); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(j.path)
	if err != nil {
		t.Fatal(err)
	}
	p := &digestIssuer{fakeIssuer: newFakeIssuer(j.snapshotID), t: t, seed: true}
	v := newResumeVerifier(j, p, j.snapshotID)
	f := backupFile{sourcePath: e.SourcePath, size: e.Size, modTime: e.ModTime}
	v.prepareReadBacks(p, []backupFile{f})
	if !v.seedCandidate(e.SourcePath, e) {
		t.Fatal("expected seed candidate")
	}
	reuse, checked, err := v.reusable(t.Context(), f, e)
	if err != nil || reuse || !checked || p.heads != 1 || len(j.verifications) != 0 {
		t.Fatalf("unexpected decision %v %v %v heads %d", reuse, checked, err, p.heads)
	}
	var want bytes.Buffer
	want.Write(before)
	if err := json.NewEncoder(&want).Encode(e); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(j.path)
	if err != nil || !bytes.Equal(got, want.Bytes()) {
		t.Fatalf("unexpected retraction bytes %q %v", got, err)
	}
}

type journalReaderTrace struct {
	decisions []string
	windows   [][]string
	journal   []byte
}

type parityChecker struct {
	*digestIssuer
	trace *journalReaderTrace
}

func (p *parityChecker) CheckDigests(_ context.Context, keys []string, proof func(string) (int64, string, string)) (map[string]bool, error) {
	answers := make(map[string]bool)
	var batch []string
	for _, key := range keys {
		n, tier, sum := proof(key)
		batch = append(batch, fmt.Sprintf("%s %d %s %s", key, n, tier, sum))
		answers[key] = sum == key
	}
	p.trace.windows = append(p.trace.windows, batch)
	return answers, nil
}

func traceJournalReaders(t *testing.T, initial []byte, budget int) (out journalReaderTrace) {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "journal")
	if err := os.WriteFile(path, initial, 0600); err != nil {
		t.Fatal(err)
	}
	var j *snapshotJournal
	var err error
	if budget == 0 {
		j, _, err = openSnapshotJournalAt(path, "corpus", time.Hour)
	} else {
		w, e := openWalkSpool(dir, 0)
		if e != nil {
			t.Fatal(e)
		}
		defer func() {
			if e := w.Close(); e != nil {
				t.Error(e)
			}
		}()
		j, _, err = openSpoolingJournal(path, "corpus", time.Hour, w, budget)
	}
	if err != nil {
		t.Fatal(err)
	}
	defer j.Abandon()
	p := &parityChecker{&digestIssuer{fakeIssuer: newFakeIssuer(j.snapshotID), seed: true, t: t}, &out}
	v := newResumeVerifier(j, p, j.snapshotID)
	file := func(e SnapshotFile) backupFile {
		return backupFile{sourcePath: e.SourcePath, originalPath: e.OriginalPath, size: e.Size, modTime: e.ModTime}
	}
	visit := func(line journalEntryLine) error {
		e := line.SnapshotFile
		key := journalEntryKey(e)
		if got, ok := j.Lookup(key, e.Size, e.ModTime); !ok || got.BackupPath != e.BackupPath {
			return fmt.Errorf("missing current entry %q", key)
		}
		if _, ok := j.Lookup(key, e.Size+1, e.ModTime); ok {
			return fmt.Errorf("accepted changed size for %q", key)
		}
		candidate := v.seedCandidate(key, e)
		match := false
		if candidate {
			var err error
			match, err = v.metadataMatch(t.Context(), key, e)
			if err != nil {
				return err
			}
		}
		reuse, checked, err := v.reusable(t.Context(), file(e), e)
		if err != nil {
			return err
		}
		out.decisions = append(out.decisions, fmt.Sprintf("%s present=%t candidate=%t match=%t reuse=%t checked=%t", key, line.Verification != nil, candidate, match, reuse, checked))
		return nil
	}
	if budget == 0 {
		keys := slices.Sorted(maps.Keys(j.entries))
		var files []backupFile
		for _, k := range keys {
			files = append(files, file(j.entries[k]))
		}
		v.prepareReadBacks(p, files)
		for _, k := range keys {
			line := journalEntryLine{SnapshotFile: j.entries[k]}
			if proof, ok := j.verifications[k]; ok {
				line.Verification = &proof
			}
			if err := visit(line); err != nil {
				t.Fatal(err)
			}
		}
	} else {
		if err := v.visitReplay(t.Context(), p, j.replay.Drain, visit); err != nil {
			t.Fatal(err)
		}
		if j.entries != nil || j.verifications != nil {
			t.Fatal("append-only rebuilt maps")
		}
	}
	r, err := readJournal(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, k := range slices.Sorted(maps.Keys(r.entries)) {
		_, ok := r.verifications[k]
		out.decisions = append(out.decisions, fmt.Sprintf("%s cleared=%t", k, !ok))
	}
	out.journal, err = os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return
}

func TestJournalReaderParity(t *testing.T) {
	states := corpusJournals(t, 42)
	for _, c := range backupCorpus(t, 42) {
		files, _, _ := (&BackupManager{}).collectBackupFilesWithSkips(t.Context(), c.roots, c.exclude, c.journals)
		var b bytes.Buffer
		b.Write(states["verified"])
		for i, f := range files {
			e := SnapshotFile{SourcePath: f.sourcePath, OriginalPath: f.originalPath, Size: f.size, ModTime: f.modTime.Add(-time.Hour), Checksum: "sum", BackupPath: fmt.Sprintf("snapshots/42/files/%d", i)}
			if i < 2 {
				e.BackupPath = "snapshots/42/files/" + []string{"Twin", "twin"}[i]
			}
			e.Volatile = i%11 == 3
			writeParityEvidence(t, &b, e, i)
		}
		states[c.name] = b.Bytes()
	}
	var b bytes.Buffer
	b.Write(states["verified"])
	for i := range 405 {
		key := fmt.Sprintf("%04d", i)
		writeParityEvidence(t, &b, SnapshotFile{SourcePath: key, Size: 42, Checksum: "sum", BackupPath: "snapshots/42/files/" + key}, i)
	}
	states["window"] = b.Bytes()
	for state, initial := range states {
		t.Run(state, func(t *testing.T) {
			want := traceJournalReaders(t, initial, 0)
			if state == "window" && (len(want.windows) != 2 || len(want.windows[0]) != 400 || len(want.windows[1]) != 5) {
				t.Fatal("oracle window sizes")
			}
			for _, budget := range []int{4096, extsort.DefaultBudget} {
				got := traceJournalReaders(t, initial, budget)
				if !reflect.DeepEqual(got, want) {
					t.Fatalf("budget %d: decisions equal %v, windows equal %v, bytes equal %v", budget, slices.Equal(got.decisions, want.decisions), reflect.DeepEqual(got.windows, want.windows), bytes.Equal(got.journal, want.journal))
				}
			}
		})
	}
}

func writeParityEvidence(t *testing.T, b *bytes.Buffer, e SnapshotFile, i int) {
	t.Helper()
	sum := e.BackupPath
	if i%2 == 0 {
		sum = "mismatch"
	}
	enc := json.NewEncoder(b)
	for _, proof := range []*journalVerification{{StoredObjectCheck: storedCheckOK}, nil, {Upload: &uploadEvidence{"B", sum}}} {
		if err := enc.Encode(journalEntryLine{SnapshotFile: e, Verification: proof}); err != nil {
			t.Fatal(err)
		}
	}
}

type replayDownloads struct {
	*digestIssuer
	batches [][]string
}

func (p *replayDownloads) PrepareDownloads(keys []string) {
	p.batches = append(p.batches, slices.Clone(keys))
}

func TestReplayDownloadWindow(t *testing.T) {
	path := filepath.Join(t.TempDir(), "journal")
	j, _, err := openAppendOnlyForTest(t, path, "corpus", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	for i := range 2005 {
		e := digestEntry(j, fmt.Sprintf("%04d", i))
		if i >= 2003 {
			e.Size = 3 << 30
		}
		switch i {
		case 0:
			err = j.recordVerification(e, journalVerification{BaseGeneration: j.baseGeneration(), StoredObjectCheck: storedCheckOK, VerifiedAt: time.Now()})
		case 1:
			err = j.recordDigestUpload(e, "B", abcMD5)
		default:
			err = j.Record(e)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	j.Abandon()
	j, _, err = openAppendOnlyForTest(t, path, "corpus", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Abandon()
	j.header.VerifyStoredEntries = true
	p := &replayDownloads{digestIssuer: &digestIssuer{fakeIssuer: newFakeIssuer(j.snapshotID), t: t}}
	v := newResumeVerifier(j, p, j.snapshotID)
	if err := v.visitReplay(t.Context(), p, j.replay.Drain, func(journalEntryLine) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if len(p.batches) != 3 || len(p.batches[0]) != 2000 || len(p.batches[1]) != 2 || len(p.batches[2]) != 1 || !strings.HasSuffix(p.batches[0][0], "/0002") {
		t.Fatalf("wrong download windows: %d", len(p.batches))
	}
}

// A listed case twin is not the missing object. Report and journal missing
// entries in manifest order even when key sorting reverses them.
func TestReplayStoredConfirmation(t *testing.T) {
	initial := corpusJournals(t, 42)["verified"]
	files := []SnapshotFile{
		{SourcePath: "shadow", OriginalPath: "z", BackupPath: "snapshots/42/files/z"},
		{SourcePath: "a", BackupPath: "snapshots/42/files/a"},
		{SourcePath: "absent", BackupPath: "snapshots/42/files/present"},
		{SourcePath: "ref", BackupPath: "snapshots/1/files/ref"},
		// A malformed regular file still needs a listed object, even for an empty key.
		{SourcePath: "empty-key", BackupPath: ""},
	}
	var expected string
	var expectedBytes []byte
	for _, stream := range []bool{false, true} {
		dir := t.TempDir()
		synctest.Test(t, func(t *testing.T) {
			path := filepath.Join(dir, "journal")
			if err := os.WriteFile(path, initial, 0600); err != nil {
				t.Fatal(err)
			}
			var j *snapshotJournal
			var err error
			if stream {
				j, _, err = openAppendOnlyForTest(t, path, "corpus", time.Hour)
			} else {
				j, _, err = openSnapshotJournalAt(path, "corpus", time.Hour)
			}
			if err != nil {
				t.Fatal(err)
			}
			defer j.Abandon()
			for _, e := range files[:2] {
				if err := j.Record(e); err != nil {
					t.Fatal(err)
				}
			}
			p := newMockProvider()
			p.files["snapshots/42/files/Z"] = []byte("wrong")
			p.files[files[2].BackupPath] = []byte("present")
			v := newResumeVerifier(j, p, "42")
			v.reliedOnCachedStored = true
			err = v.confirmStoredBeforePublish(p, &Snapshot{ID: "42", Files: files})
			if err == nil || !strings.Contains(err.Error(), "3 objects") || !strings.Contains(err.Error(), "first: "+files[0].BackupPath) {
				t.Fatal(err)
			}
			data, readErr := os.ReadFile(path)
			if readErr != nil {
				t.Fatal(readErr)
			}
			if !stream {
				expected = err.Error()
				expectedBytes = data
				return
			}
			if expected != err.Error() || !bytes.Equal(expectedBytes, data) {
				t.Fatal("different missing-object verdict or retraction bytes")
			}
		})
	}
}

func TestReplayLookaheadFailure(t *testing.T) {
	path := filepath.Join(t.TempDir(), "journal")
	j, _, err := openAppendOnlyForTest(t, path, "corpus", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Abandon()
	p := &parityChecker{&digestIssuer{fakeIssuer: newFakeIssuer(j.snapshotID), seed: true, t: t}, &journalReaderTrace{}}
	v := newResumeVerifier(j, p, j.snapshotID)
	line := journalEntryLine{SnapshotFile: digestEntry(j, "a"), Verification: &journalVerification{Upload: &uploadEvidence{"B", abcMD5}}}
	calls := 0
	replay := func(visit func(journalEntryLine) error) error {
		calls++
		if calls == 2 {
			return os.ErrInvalid
		}
		return visit(line)
	}
	err = v.visitReplay(t.Context(), p, replay, func(line journalEntryLine) error {
		_, _, err := v.reusable(t.Context(), backupFile{sourcePath: line.SourcePath}, line.SnapshotFile)
		return err
	})
	if !errors.Is(err, os.ErrInvalid) || len(p.trace.windows) != 0 || j.current != nil || v.nextReplay != nil {
		t.Fatalf("failed replay used for HEAD or left cursor open: %v, %d requests", err, len(p.trace.windows))
	}
}
