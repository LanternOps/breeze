package backup

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"reflect"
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
	path := filepath.Join(t.TempDir(), "journal")
	j, _, err := openSnapshotJournalAt(path, "corpus", time.Hour, appendOnly)
	if err != nil {
		t.Fatal(err)
	}
	entry := SnapshotFile{SourcePath: "shadow", OriginalPath: "live", BackupPath: "object", Size: 4}
	if err := j.Record(entry); err != nil {
		t.Fatal(err)
	}
	j.Abandon()
	j, resumed, err := openSnapshotJournalAt(path, "corpus", time.Hour, appendOnly)
	if err != nil || !resumed {
		t.Fatal(err)
	}
	defer j.Abandon()
	var stale journalEntryLine
	if err := j.replay.Drain(func(line journalEntryLine) error { stale = line; return nil }); err != nil {
		t.Fatal(err)
	}
	if stale.Verification != nil || stale.OriginalPath != "live" {
		t.Fatal(stale)
	}
	proof := journalVerification{StoredObjectCheck: storedCheckOK, VerifiedAt: time.Now(), BaseGeneration: j.baseGeneration()}
	if err := j.recordVerification(entry, proof); err != nil {
		t.Fatal(err)
	}
	if err := j.Record(SnapshotFile{SourcePath: "other", Size: 1}); err != nil {
		t.Fatal(err)
	}
	j.clearVerification("live", stale)
	got, err := readJournal(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := got.verifications["live"]; ok || !reflect.DeepEqual(got.entries["live"], entry) {
		t.Fatalf("stale replay left trusted evidence: %+v", got.verifications)
	}
}
