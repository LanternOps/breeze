package backup

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"math/rand"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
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
	puts         []parityUpload
	fail         string
	beforeDelete func()
	manifestPath string
}

func (p *parityStore) Delete(key string) error {
	if p.beforeDelete != nil && strings.HasSuffix(key, "/layout.json") {
		p.beforeDelete()
	}
	return p.mockProvider.Delete(key)
}

func (p *parityStore) UploadWithDigest(_ context.Context, local, key string) (providers.UploadDigest, error) {
	if key == "snapshots/42/manifest.json" {
		p.manifestPath = local
	}
	if p.fail == "refused" || (p.fail == "retained" && strings.HasSuffix(key, "/manifest.json")) {
		return providers.UploadDigest{}, errTestDestinationRefused
	}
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
	beforeUploads   []byte
	keys            []string // exact object paths before JSON replaces invalid UTF-8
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
func tracePass(t *testing.T, files []backupFile, base *Snapshot, initial []byte, planner bool, state string, budget int, setup ...func(*testing.T, *fileSpool, *parityStore)) (out passTrace) {
	t.Helper()
	dir := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		path := filepath.Join(dir, "journal")
		var workspace *fileSpool
		if budget != 0 {
			var openErr error
			stage := privateStreamStage(t, dir)
			if state == "shared" {
				stage = dir
				if err := os.Chmod(dir, 0755); err != nil {
					t.Fatal(err)
				}
			}
			workspace, openErr = openWalkSpool(stage, 0)
			if openErr != nil {
				t.Fatal(openErr)
			}
			defer closeDecisionTest(t, workspace)
		}
		var j *snapshotJournal
		var err error
		if initial != nil {
			if err := os.WriteFile(path, initial, 0600); err != nil {
				t.Fatal(err)
			}
			var resumed bool
			if workspace == nil {
				j, resumed, err = openSnapshotJournalAt(testJournalPath(t, path), "corpus", time.Hour)
			} else {
				j, resumed, err = openSpoolingJournal(testJournalPath(t, path), "corpus", time.Hour, workspace, budget)
				if j != nil && !j.appendOnly {
					t.Fatal("streaming journal is not append-only")
				}
			}
			if err != nil || !resumed {
				t.Fatalf("opening parity journal: resumed=%v err=%v", resumed, err)
			}
			defer func() {
				if !out.removed {
					j.Abandon()
				}
			}()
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
		for _, fn := range setup {
			fn(t, workspace, store)
		}
		p := &parityPlanner{parityStore: store}
		var provider providers.BackupProvider = store
		if planner {
			provider = p
		}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var live sourceLivenessFn
		if state == "cached" {
			provider = cachedParityStore{store}
			store.files["snapshots/42/files/cached"] = []byte("data")
		}
		if state == "refused" || state == "retained" {
			provider = &parityIssuer{store}
			store.fail = state
		}
		if state == "source gone" || state == "retained" {
			provider = &parityIssuer{store}
			live = func(string) error { return errSourceSnapshotGone }
		}
		progress := func(f RunProgress) {
			// No virtual time elapses during verification, so registration
			// is the first progress emission and precedes every upload.
			if j != nil && len(out.progress) == 0 {
				var readErr error
				out.beforeUploads, readErr = os.ReadFile(path)
				if readErr != nil {
					t.Error(readErr)
				}
			}
			out.progress = append(out.progress, f)
			if state == "stop at registration" {
				cancel()
			}
		}
		opts := []createSnapshotOption{withRunIdentity("corpus"), withRunWarning(func(w string) { out.warnings = append(out.warnings, w) })}
		var snap *Snapshot
		var runErr error
		if workspace == nil {
			snap, runErr = createSnapshotWithProgress(ctx, provider, files, progress, j, base, live, opts...)
		} else {
			walk := newWalkSink(workspace.Dir, budget)
			defer closeDecisionTest(t, walk.sorted)
			for _, f := range files {
				if err := walk.add(f); err != nil {
					t.Fatal(err)
				}
			}
			var prev *baseSpool
			if base != nil {
				builder := workspace.baseOptions(budget).builder()
				for i := range base.Files {
					builder.keep(&base.Files[i])
				}
				prev, _, err = builder.finish(base, "", nil)
				if err != nil {
					t.Fatal(err)
				}
				defer closeDecisionTest(t, prev)
			}
			pass := streamPass{dir: workspace.Dir, provider: provider, journal: j, budget: budget}
			var committed []SnapshotFile
			result := streamResult{observe: func(f SnapshotFile) { committed = append(committed, f) }}
			snap, runErr = createStreamingSnapshot(ctx, workspace, pass, walk, prev, progress, live, &result, opts...)
			if result.reader != nil {
				defer closeDecisionTest(t, result.reader)
			}
			if result.index.reader != nil && !errors.Is(runErr, extsort.ErrDiskFull) {
				if snap == nil {
					t.Fatalf("nil snapshot: %v", runErr)
				}
				var raw bytes.Buffer
				if err := result.index.WriteJSON(&raw); err != nil {
					t.Fatal(err)
				}
				expected, err := json.Marshal(committed)
				if err != nil || !bytes.Equal(expected, raw.Bytes()) {
					t.Fatalf("index differs from committed files: %v", err)
				}
				if result.failures != snap.IncompleteFiles && state != "source gone" && state != "retained" || len(snap.UploadFailures) != min(result.failures, maxUploadFailureDetails) {
					t.Fatalf("failed=%d incomplete=%d details=%d", result.failures, snap.IncompleteFiles, len(snap.UploadFailures))
				}
				snap.Files = committed
				if len(snap.Files) != result.index.Len() || int64(raw.Len()) != result.index.EncodedLen() {
					t.Fatal("index count or length")
				}
			}
		}
		out.failure = fmt.Sprint(runErr)
		out.puts, out.plan = store.puts, p.plan
		if snap != nil {
			for _, f := range snap.Files {
				out.keys = append(out.keys, f.BackupPath)
			}
		}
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
				if obj, d := snap.PublishedObjects[AttestationRoleManifest], digestBytes(b.Bytes()); obj.SHA256 != d.SHA256 || obj.Size != d.Size {
					t.Fatal("recorded digest differs from sink bytes")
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

// Run the compiled oracle against the streaming coordinator, including
// journal replay, actual PUTs, and the result index read from the closed spool.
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
				base = &Snapshot{ID: "base", BackupIdentity: "corpus", Timestamp: time.Unix(1, 0), Files: slices.Clone(c.base)}
				if seed > 0 && seed%3 == 0 {
					base = nil
				}
			}
			states := corpusJournals(t, int64(seed))
			if seed != 0 {
				var b bytes.Buffer
				b.Write(states["verified"])
				for i, f := range files {
					if f.kind != "" || i%7 != 0 {
						continue
					}
					e := SnapshotFile{SourcePath: f.sourcePath, ModTime: f.modTime, Size: f.size, Checksum: digestBytes([]byte("data")).SHA256, BackupPath: fmt.Sprintf("snapshots/%d/files/resume%d", seed, i)}
					if i%2 == 1 {
						e.Size++
					}
					for range 3 {
						if err := json.NewEncoder(&b).Encode(e); err != nil {
							t.Fatal(err)
						}
					}
				}
				states = map[string][]byte{"mixed": b.Bytes()}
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
					checkJoinTrace(t, files, base, initial, planner, state, budget, seed, want)
					got := tracePass(t, gotFiles, base, initial, planner, state, budget)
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
			openJournalReader = func(name journalPath) (*os.File, error) { reads++; return old(name) }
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
			openJournalReader = func(name journalPath) (*os.File, error) { reads++; return old(name) }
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
		j, _, err = openSnapshotJournalAt(testJournalPath(t, path), "corpus", time.Hour)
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
		j, _, err = openSpoolingJournal(testJournalPath(t, path), "corpus", time.Hour, w, budget)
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
				j, _, err = openSnapshotJournalAt(testJournalPath(t, path), "corpus", time.Hour)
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

// The oracle's actual PUTs distinguish an upload from reuse even when
// reuse would give exactly the same manifest key.
func checkJoinTrace(t *testing.T, files []backupFile, base *Snapshot, initial []byte, planner bool, state string, budget, seed int, want passTrace) {
	t.Helper()
	synctest.Test(t, func(t *testing.T) {
		compareJoinedDecisions(t, files, base, initial, planner, state, budget, seed, want)
	})
}

func compareJoinedDecisions(t *testing.T, files []backupFile, base *Snapshot, initial []byte, planner bool, state string, budget, seed int, want passTrace) {
	t.Helper()
	dir := t.TempDir()
	w, err := openWalkSpool(dir, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, w)
	p := &parityPlanner{parityStore: &parityStore{mockProvider: newMockProvider()}}
	pass := streamPass{dir: w.Dir, budget: budget, id: "partial", provider: p.parityStore}
	if planner {
		pass.provider = p
	}
	if initial != nil {
		name := filepath.Join(dir, "journal")
		if err := os.WriteFile(name, initial, 0600); err != nil {
			t.Fatal(err)
		}
		j, resumed, err := openSpoolingJournal(testJournalPath(t, name), "corpus", time.Hour, w, budget)
		if err != nil || !resumed || !j.appendOnly || j.entries != nil || j.verifications != nil || j.replay == nil {
			t.Fatalf("expected append-only replay: %v", err)
		}
		defer j.Abandon()
		pass.journal, pass.id = j, j.snapshotID
	}
	var prev *baseSpool
	if base != nil {
		cfg := baseSpoolOptions{dir: w.Dir, budget: budget}
		storeManifest(t, p.mockProvider, base)
		var why string
		if seed%3 == 1 {
			prev, why, err = cfg.server(t.Context(), p, base.ID, "corpus", attestationOfStored(t, p.mockProvider, base.ID))
		} else {
			prev, why, err = cfg.legacy(t.Context(), p, "corpus")
		}
		if err != nil || why != "" || prev == nil {
			t.Fatalf("base: %v %s", err, why)
		}
		defer closeDecisionTest(t, prev)
	}
	walk := newWalkSink(w.Dir, budget)
	defer closeDecisionTest(t, walk.sorted)
	for _, f := range files {
		if err := walk.add(f); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	if state == "stop at registration" {
		cancel()
	}
	s, err := pass.join(ctx, walk, prev)
	if state == "stop at registration" {
		if !errors.Is(err, errBackupStopped) {
			t.Fatal(err)
		}
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, s)
	var snap Snapshot
	if err := json.Unmarshal(want.result, &snap); err != nil {
		t.Fatal(err)
	}
	puts := want.puts
	i := 0
	var bytesPlanned int64
	err = s.emit(ctx, func(d fileDecision) error {
		if i >= len(files) || files[i].snapshotPath != d.file.snapshotPath {
			return fmt.Errorf("wrong emission at %d", i)
		}
		i++
		if i > len(snap.Files) {
			if state == "source gone" && d.kind == slotUpload {
				return nil
			}
			return fmt.Errorf("unexpected decision %d", i)
		}
		e := snap.Files[i-1]
		e.BackupPath = want.keys[i-1]
		kind := slotResumed
		switch {
		case !e.HasContent():
			kind = slotContentless
		case len(puts) > 0 && puts[0].Key == e.BackupPath:
			kind = slotUpload
			puts = puts[1:]
			bytesPlanned += max(0, d.file.size)
		case isReferenceEntry(e, pass.id):
			kind = slotReference
		}
		if d.kind != kind || d.key != e.BackupPath {
			return fmt.Errorf("file %d got %d %q want %d %q", i, d.kind, d.key, kind, e.BackupPath)
		}
		if kind == slotReference || kind == slotResumed {
			got, err := json.Marshal(d.entry)
			if err != nil {
				return err
			}
			expected, err := json.Marshal(e)
			if err != nil || !bytes.Equal(got, expected) {
				return fmt.Errorf("entry %s want %s (%v)", got, expected, err)
			}
		}
		return nil
	})
	if err != nil || i != len(files) || !reflect.DeepEqual(p.plan, want.plan) || planner && bytesPlanned != s.plannedBytes {
		t.Fatalf("seed %d %s: %v count %d/%d plan equal %t bytes %d/%d", seed, state, err, i, len(files), reflect.DeepEqual(p.plan, want.plan), s.plannedBytes, bytesPlanned)
	}
	if pass.journal != nil {
		if pass.journal.entries != nil || pass.journal.verifications != nil || pass.journal.current != nil {
			t.Fatal("join retained journal state")
		}
		if want.beforeUploads != nil {
			data, err := os.ReadFile(pass.journal.path)
			if err != nil || !bytes.Equal(data, want.beforeUploads) {
				t.Fatalf("seed %d %s: journal at registration differs: %v\n%s\nwant\n%s", seed, state, err, data, want.beforeUploads)
			}
		}
		if _, err := readJournal(pass.journal.path); err != nil {
			t.Fatal(err)
		}
	}
}

func closeDecisionTest(t *testing.T, c interface{ Close() error }) {
	t.Helper()
	if err := c.Close(); err != nil {
		t.Error(err)
	}
}

// Force the second PUT to finish before the first. Every key is for the
// same live file reached through another root, including across both limits.
type replacingPlanner struct {
	*parityStore
	t       *testing.T
	active  map[string]bool
	windows []int
	second  chan struct{}
}

func (p *replacingPlanner) PrepareUploads(entries []providers.PlannedUpload) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.active) != 0 {
		p.t.Errorf("replaced plan with %d outstanding", len(p.active))
	}
	p.active = make(map[string]bool)
	p.windows = append(p.windows, len(entries))
	for _, e := range entries {
		p.active[e.Key] = true
	}
}

func (p *replacingPlanner) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if strings.HasSuffix(key, "/manifest.json") {
		return p.parityStore.UploadWithDigest(ctx, local, key)
	}
	if strings.HasSuffix(key, "/0000.gz") {
		select {
		case <-p.second:
		case <-time.After(5 * time.Second):
			return providers.UploadDigest{}, errors.New("second worker never ran")
		}
	}
	d, err := p.parityStore.UploadWithDigest(ctx, local, key)
	p.mu.Lock()
	if !p.active[key] {
		p.t.Errorf("unexpected PUT %s", key)
	}
	delete(p.active, key)
	p.mu.Unlock()
	if strings.HasSuffix(key, "/0001.gz") {
		close(p.second)
	}
	return d, err
}

func privateStreamStage(t *testing.T, dir string) string {
	t.Helper()
	stage := filepath.Join(dir, "private")
	if _, err := TrustedStateDir(stage); err != nil {
		t.Fatal(err)
	}
	return stage
}

func TestStreamJoinSingleWriter(t *testing.T) {
	defer setUploadConcurrencyForTest(6)()
	for _, stop := range []int{0, 1, 17, -1} {
		t.Run(fmt.Sprint(stop), func(t *testing.T) {
			dir := t.TempDir()
			local := filepath.Join(dir, "live")
			if err := os.WriteFile(local, []byte("x"), 0600); err != nil {
				t.Fatal(err)
			}
			w, err := openWalkSpool(privateStreamStage(t, dir), 0)
			if err != nil {
				t.Fatal(err)
			}
			defer closeDecisionTest(t, w)
			name := filepath.Join(dir, "journal")
			// A prior run trusted the first object's old bytes. The join
			// must retract that proof before any worker can overwrite it.
			old, _, err := openSnapshotJournalAt(testJournalPath(t, name), "corpus", time.Hour)
			if err != nil {
				t.Fatal(err)
			}
			stale := SnapshotFile{SourcePath: local, BackupPath: "snapshots/" + old.snapshotID + "/files/0000.gz", Size: 2, ModTime: time.Unix(1, 0)}
			if err := old.recordVerification(stale, journalVerification{StoredObjectCheck: storedCheckOK, VerifiedAt: time.Now().UTC(), BaseGeneration: old.baseGeneration()}); err != nil {
				t.Fatal(err)
			}
			old.Abandon()
			j, _, err := openSpoolingJournal(testJournalPath(t, name), "corpus", time.Hour, w, 4096)
			if err != nil {
				t.Fatal(err)
			}
			p := &replacingPlanner{parityStore: &parityStore{mockProvider: newMockProvider()}, t: t, second: make(chan struct{})}
			walk := newWalkSink(w.Dir, 64<<10)
			defer closeDecisionTest(t, walk.sorted)
			n := 40
			if stop < 0 {
				n = 2004
			}
			for i := range n {
				size := int64(1)
				if i >= 2000 {
					size = 2 << 30
				}
				if err := walk.add(backupFile{snapshotPath: fmt.Sprintf("%04d", i), sourcePath: local, size: size, modTime: time.Unix(1, 0)}); err != nil {
					t.Fatal(err)
				}
			}
			var committed int
			crash := errors.New("simulated crash")
			result := streamResult{checkpoint: func(recorded bool, entry SnapshotFile) error {
				if !strings.HasSuffix(entry.BackupPath, fmt.Sprintf("/%04d.gz", committed)) {
					t.Fatalf("commit %d: %s", committed, entry.BackupPath)
				}
				if recorded {
					committed++
				}
				// One retraction followed by exactly the committed prefix.
				if j.evidenceSeq != uint64(committed+1) {
					t.Fatalf("evidence ahead of commit or missing: seq %d, committed %d", j.evidenceSeq, committed)
				}
				if committed == stop {
					return crash
				}
				return nil
			}}
			pass := streamPass{dir: w.Dir, provider: p, journal: j, budget: 64 << 10}
			_, err = createStreamingSnapshot(t.Context(), w, pass, walk, nil, nil, nil, &result)
			if stop < 0 {
				if result.reader != nil {
					defer closeDecisionTest(t, result.reader)
				}
				if err != nil || committed != n || !slices.Equal(p.windows, []int{2000, 2, 2}) || len(p.active) != 0 || len(p.puts) != n+1 {
					t.Fatalf("windows %v committed %d puts %d: %v", p.windows, committed, len(p.puts), err)
				}
				return
			}
			if !errors.Is(err, crash) || len(p.puts) < 2 || strings.HasSuffix(p.puts[0].Key, "/0000.gz") {
				t.Fatalf("expected out of order PUTs and crash: %v", err)
			}
			reopened, resumed, err := openSnapshotJournalAt(testJournalPath(t, name), "corpus", time.Hour)
			if err != nil || !resumed {
				t.Fatalf("reopen %v %v", resumed, err)
			}
			defer reopened.Abandon()
			e, ok := reopened.Lookup(local, 1, time.Unix(1, 0))
			if ok != (stop > 0) || ok && !strings.HasSuffix(e.BackupPath, fmt.Sprintf("/%04d.gz", stop-1)) || len(reopened.verifications) != 0 {
				t.Fatalf("after %d records: %+v", stop, e)
			}
		})
	}
}

func TestStreamingPreflightAndManifestFailure(t *testing.T) {
	for _, stage := range []string{"projection", "manifest"} {
		t.Run(stage, func(t *testing.T) {
			dir := t.TempDir()
			local := filepath.Join(dir, "file")
			if err := os.WriteFile(local, []byte("content"), 0600); err != nil {
				t.Fatal(err)
			}
			provider := &parityStore{mockProvider: newMockProvider()}
			free := func(string) (uint64, uint64, error) {
				if stage == "projection" {
					return (1<<32)/50 + 500, 1 << 32, nil
				}
				if len(provider.puts) > 0 {
					return 0, 1 << 32, nil
				}
				return 1 << 32, 1 << 32, nil
			}
			w, err := openFileSpool(privateStreamStage(t, dir), 0, free)
			if err != nil {
				t.Fatal(err)
			}
			name := filepath.Join(dir, "journal")
			func() {
				defer closeDecisionTest(t, w)
				j, _, err := openSpoolingJournal(testJournalPath(t, name), "corpus", time.Hour, w, 0)
				if err != nil {
					t.Fatal(err)
				}
				walk := newWalkSink(w.Dir, 1<<20)
				defer closeDecisionTest(t, walk.sorted)
				if err := walk.add(backupFile{sourcePath: local, snapshotPath: "file", size: 7}); err != nil {
					t.Fatal(err)
				}
				var result streamResult
				_, err = createStreamingSnapshot(t.Context(), w, streamPass{provider: provider, journal: j}, walk, nil, nil, nil, &result)
				if result.reader != nil {
					defer closeDecisionTest(t, result.reader)
				}
				if !errors.Is(err, extsort.ErrDiskFull) || !strings.HasPrefix(err.Error(), "disk_full: ") {
					t.Fatalf("expected disk_full, got %v", err)
				}
				if stage == "projection" && len(provider.puts) != 0 || stage == "manifest" && len(provider.puts) != 1 {
					t.Fatalf("unexpected PUTs: %v", provider.puts)
				}
			}()
			if _, err := readJournal(name); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Stat(w.path); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("run still present: %v", err)
			}
		})
	}
}

// macOS cannot create the invalid UTF-8 names in the Linux corpus. Use a
// valid source with a raw original path and object key to cover JSON loss.
func TestStreamRawNameParity(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	f := backupFile{sourcePath: createTempFile(t, t.TempDir(), "valid", "data"), originalPath: "raw\xff", snapshotPath: "path_0/raw\xff", size: 4}
	info, err := os.Stat(f.sourcePath)
	if err != nil {
		t.Fatal(err)
	}
	f.modTime = info.ModTime()
	initial := corpusJournals(t, 1)["verified"]
	files := []backupFile{f}
	want := tracePass(t, files, nil, initial, true, "", 0)
	got := tracePass(t, files, nil, initial, true, "", 4096)
	if !reflect.DeepEqual(want, got) {
		t.Fatalf("raw keys: %q want %q, puts: %q want %q", got.keys, want.keys, got.puts, want.puts)
	}
}

// An empty walk and a nonempty walk that commits nothing both publish
// nothing. With one successful PUT, all failures count, while only the
// first 100 paths go in the manifest and five details reach the job.
func TestStreamSkippedUploads(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	dir := t.TempDir()
	initial := corpusJournals(t, 17)["verified"]
	var files []backupFile
	for i := range maxManifestIncompletePaths + 5 {
		name := fmt.Sprintf("%04d", i)
		files = append(files, backupFile{sourcePath: filepath.Join(dir, name), snapshotPath: name, size: 4, modTime: time.Unix(10, 0)})
	}
	for _, planner := range []bool{true, false} {
		for _, partial := range []bool{false, true} {
			selection := files[:1]
			if partial {
				selection = append(slices.Clone(files), backupFile{sourcePath: createTempFile(t, dir, fmt.Sprintf("ok-%t", planner), "data"), snapshotPath: "z", size: 4, modTime: time.Unix(10, 0)})
			}
			want := tracePass(t, selection, nil, initial, planner, "", 0)
			got := tracePass(t, selection, nil, initial, planner, "", 4096)
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("partial=%t planner=%t puts match=%t, failure=%q want %q", partial, planner, reflect.DeepEqual(got.puts, want.puts), got.failure, want.failure)
			}
			if !partial {
				if len(got.puts) != 0 || got.removed || got.failure == fmt.Sprint(nil) {
					t.Fatal("empty commit published or lost the checkpoint")
				}
				continue
			}
			var snapshot Snapshot
			if err := json.Unmarshal(got.result, &snapshot); err != nil {
				t.Fatal(err)
			}
			if snapshot.IncompleteFiles != len(files) || len(snapshot.IncompleteFilePaths) != maxManifestIncompletePaths || len(snapshot.Files) != 1 {
				t.Fatalf("incorrect partial counts: %d/%d/%d", snapshot.IncompleteFiles, len(snapshot.IncompleteFilePaths), len(snapshot.Files))
			}
		}
	}
}

type cachedParityStore struct{ *parityStore }

func (cachedParityStore) StoredObjectDigest(context.Context, string) (providers.UploadDigest, error) {
	panic("fresh proof should avoid readback")
}

func TestStreamPublishParity(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	dir := t.TempDir()
	local := createTempFile(t, dir, "live", "data")
	// Exercise publication via the selector as well as the synthetic cases
	// below, which inject records that cannot be represented by a live walk.
	for _, mode := range []string{"", "cached", "resume", "adopt", "legacy", "attested"} {
		t.Run("production_"+mode, func(t *testing.T) {
			roots := []string{local}
			if mode == "cached" {
				roots = append(roots, createTempFile(t, t.TempDir(), "other", "data"))
			}
			var pair resultPair
			want := traceRun(t, roots, mode, -1, &pair)
			got := traceRun(t, roots, mode, 4096, &pair)
			if !reflect.DeepEqual(want, got) {
				t.Fatal("production publication differs")
			}
		})
	}
	first := backupFile{sourcePath: local, snapshotPath: "a", size: 4, modTime: time.Unix(10, 0)}
	lost := backupFile{sourcePath: filepath.Join(dir, "lost"), snapshotPath: "z", size: 4}
	for _, state := range []string{"shared", "cached", "source gone", "retained", "refused", "skipped"} {
		t.Run(state, func(t *testing.T) {
			files := []backupFile{first}
			initial := corpusJournals(t, 42)["verified"]
			switch state {
			case "cached":
				var b bytes.Buffer
				enc := json.NewEncoder(&b)
				if err := enc.Encode(journalHeader{Identity: "corpus", SnapshotID: "42", CreatedAt: time.Now(), FormatVersion: journalFormatVersion, VerifyStoredEntries: true}); err != nil {
					t.Fatal(err)
				}
				entry := SnapshotFile{SourcePath: local, BackupPath: "snapshots/42/files/cached", Size: 4, ModTime: first.modTime, Checksum: digestBytes([]byte("data")).SHA256}
				if err := enc.Encode(journalEntryLine{SnapshotFile: entry, Verification: &journalVerification{VerifiedAt: time.Unix(946684800, 0), BaseGeneration: journalBaseGeneration("42", ""), StoredObjectCheck: storedCheckOK}}); err != nil {
					t.Fatal(err)
				}
				initial = b.Bytes()
				files = append(files, backupFile{sourcePath: local, originalPath: "raw\xff", snapshotPath: "raw\xff", size: 4, modTime: first.modTime})
			case "source gone", "retained", "refused":
				initial = nil
				files = append(files, lost)
			case "skipped":
				files[0].snapshotPath = strings.Repeat("x", 1200)
				files = append(files, lost)
			}
			trace := func(budget int) (passTrace, string) {
				var buf bytes.Buffer
				old := log
				defer func() { log = old }()
				log = slog.New(slog.NewJSONHandler(&buf, nil))
				result := tracePass(t, files, nil, initial, false, state, budget)
				return result, buf.String()
			}
			want, logs := trace(0)
			if state == "cached" && (!want.removed || len(want.puts) != 2 || !strings.Contains(want.puts[0].Key, "\xff")) {
				t.Fatalf("no cached reuse %q %v", want.keys, want.failure)
			}
			if state != "shared" && logs == "" {
				t.Fatal("oracle did not log")
			}
			got, actual := trace(4096)
			if !reflect.DeepEqual(got, want) || actual != logs {
				t.Fatalf("got %s %s want %s %s", got.failure, actual, want.failure, logs)
			}
		})
	}
}

func TestStreamPublishManifestIdentity(t *testing.T) {
	local := createTempFile(t, t.TempDir(), "live", "data")
	files := []backupFile{{sourcePath: local, snapshotPath: "a", size: 4, modTime: time.Unix(10, 0)}}
	initial := corpusJournals(t, 42)["verified"]
	want := tracePass(t, files, nil, initial, false, "shared", 0)
	for _, change := range []string{"shared", "leaf", "symlink", "contents", "disk full"} {
		t.Run(change, func(t *testing.T) {
			if runtime.GOOS == "windows" && (change == "leaf" || change == "symlink") {
				t.Skip("Windows locks open spool names")
			}
			var run string
			var store *parityStore
			called := false
			got := tracePass(t, files, nil, initial, false, "shared", 4096, func(t *testing.T, w *fileSpool, p *parityStore) {
				run, store = w.path, p
				// A resumed run deletes stale layout after finish and before publish.
				p.beforeDelete = func() {
					called = true
					name := filepath.Join(run, "manifest")
					switch change {
					case "contents":
						f, err := os.OpenFile(name, os.O_WRONLY, 0)
						if err != nil {
							t.Fatal(err)
						}
						_, err = f.WriteAt([]byte("!"), 0)
						closeDecisionTest(t, f)
						if err != nil {
							t.Fatal(err)
						}
						return
					case "leaf":
						leaf := filepath.Dir(run)
						if err := os.Rename(leaf, leaf+".old"); err != nil {
							t.Fatal(err)
						}
						if err := os.MkdirAll(run, 0700); err != nil {
							t.Fatal(err)
						}
						run = filepath.Join(leaf+".old", w.name)
					case "symlink":
						if err := os.Remove(name); err != nil {
							t.Fatal(err)
						}
						// A directory would give a read error if the digest followed the link.
						if err := os.Symlink(filepath.Dir(local), name); err != nil {
							t.Fatal(err)
						}
						return
					case "disk full":
						w.free = func(string) (uint64, uint64, error) { return 0, 1 << 32, nil }
						return
					case "shared":
						return
					}
					if err := os.WriteFile(name, []byte("substitute"), 0600); err != nil {
						t.Fatal(err)
					}
				}
			})
			if !called {
				t.Fatal("missed publish window")
			}
			if _, err := os.Stat(run); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("workspace remains: %v", err)
			}
			if change == "shared" {
				if !got.removed || !reflect.DeepEqual(want, got) {
					t.Fatalf("publish differs: %s", got.failure)
				}
				dir := filepath.Dir(store.manifestPath)
				if filepath.Dir(dir) != filepath.Clean(os.TempDir()) {
					t.Fatal("provider received staging path")
				}
				if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) {
					t.Fatal("private upload directory remains")
				}
				return
			}
			expected := "manifest staging file replaced"
			if change == "contents" {
				expected = "manifest staging file contents changed"
			}
			if change == "disk full" {
				expected = "disk_full:"
			}
			if !strings.Contains(got.failure, expected) || store.manifestPath != "" || got.removed {
				t.Fatalf("unexpected publication: %q, error %s", store.manifestPath, got.failure)
			}
		})
	}
}

func TestStreamPublishManifestFallback(t *testing.T) {
	stage := t.TempDir()
	source := createTempFile(t, stage, "manifest", "sink bytes")
	reader, err := os.Open(source)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, reader)
	expected := digestBytes([]byte("sink bytes"))
	for _, fail := range []bool{false, true} {
		p := newMockProvider()
		if fail {
			p.uploadErr = errTestDestinationRefused
		}
		var private string
		err := new(fileSpool).withManifestUpload(t.Context(), reader, expected, func(upload *manifestUpload) error {
			private = upload.path
			// Change the source after the copy. A provider without digest
			// support must receive the verified copy even with shared staging.
			if err := os.WriteFile(source, []byte("other data"), 0600); err != nil {
				t.Fatal(err)
			}
			_, err := publishSnapshotManifest(t.Context(), p, stage, nil, &Snapshot{ID: "42"}, upload)
			return err
		})
		if fail && !errors.Is(err, errTestDestinationRefused) || !fail && err != nil {
			t.Fatalf("fallback upload: %v", err)
		}
		if len(p.uploadCalls) != 1 || p.uploadCalls[0].localPath != private {
			t.Fatalf("unexpected fallback upload: %v", p.uploadCalls)
		}
		if !fail && digestBytes(p.files["snapshots/42/manifest.json"]) != expected {
			t.Fatal("fallback uploaded different bytes")
		}
		if _, err := os.Stat(filepath.Dir(private)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("private upload directory remains: %v", err)
		}
		if err := os.WriteFile(source, []byte("sink bytes"), 0600); err != nil {
			t.Fatal(err)
		}
	}
}
