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
func tracePass(t *testing.T, files []backupFile, base *Snapshot, initial []byte, planner bool, state string) (out passTrace) {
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
			j, resumed, err = openSnapshotJournalAt(path, "corpus", time.Hour)
			if err != nil || !resumed {
				t.Fatalf("opening parity journal: resumed=%v err=%v", resumed, err)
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

// Characterize the H1 spill boundary first. Until the streaming emitter
// lands both sides deliberately use the compiled production oracle.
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
				want := tracePass(t, files, base, initial, planner, state)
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
						cfg := baseSpoolOptions{dir: d, path: dir, budget: budget}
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
						if err := spool.Close(); err != nil {
							t.Fatal(err)
						}
					}
					got := tracePass(t, gotFiles, gotBase, initial, planner, state)
					if !reflect.DeepEqual(want, got) {
						t.Fatalf("seed %d %s %s budget %d: unequal trace (puts=%v plan=%v journal=%v result=%v progress=%v warnings=%v error=%q/%q)", seed, c.name, state, budget, reflect.DeepEqual(want.puts, got.puts), reflect.DeepEqual(want.plan, got.plan), bytes.Equal(want.journal, got.journal), bytes.Equal(want.result, got.result), reflect.DeepEqual(want.progress, got.progress), reflect.DeepEqual(want.warnings, got.warnings), want.failure, got.failure)
					}
				}
			}
		}
	}
}
