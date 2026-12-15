package backup

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"runtime/debug"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/vss"
)

// Pin warning bytes, first-five order, status and error aggregation before
// sharing any run orchestration with the streaming pass.
func TestBackupRunCharacterization(t *testing.T) {
	cases := backupCorpus(t, 41)
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			stage := t.TempDir()
			p := newMockProvider()
			m := NewBackupManager(BackupConfig{Provider: p, Paths: c.roots, StagingDir: stage})
			files, _, scan := m.collectBackupFilesWithSkips(t.Context(), c.roots, newExcludeMatcher(nil), nil)
			job, err := m.RunBackupContext(t.Context(), nil)
			if len(files) == 0 {
				if err != nil || job.Status != "skipped" || job.Snapshot != nil {
					t.Fatalf("empty: %v %v", job, err)
				}
				return
			}
			if err != nil || job.FilesBackedUp != len(files) || job.BytesBackedUp != totalScannedBytes(files) || fmt.Sprint(job.Error) != fmt.Sprint(scan) {
				t.Fatalf("job %+v %v", job, err)
			}
			var expected string
			if scan != nil {
				failure := flattenJoinedErrors(scan)
				expected = fmt.Sprintf("6 file(s) could not be read during collection: %v; %v; %v; %v; %v (+1 more)", failure[0], failure[1], failure[2], failure[3], failure[4])
			}
			if job.Warning != expected || job.ErrorCount != len(flattenJoinedErrors(scan)) {
				t.Fatalf("warning %q != %q", job.Warning, expected)
			}
			b, err := json.Marshal(job.Snapshot)
			if err != nil || !bytes.Equal(append(b, '\n'), p.files["snapshots/"+job.Snapshot.ID+"/manifest.json"]) {
				t.Fatalf("manifest %v", err)
			}
		})
	}
	var failures []error
	for i := range 500 {
		failures = append(failures, errors.New(fmt.Sprint(i)))
	}
	if summary := summarizeUploadFailures(failures, 501); summary != "500 of 501 files failed to upload: 0; 1; 2; 3; 4 (+495 more)" {
		t.Fatal(summary)
	}
}

type runStore struct{ *parityPlanner }

func (*runStore) StoredObjectDigest(context.Context, string) (providers.UploadDigest, error) {
	panic("fresh stored object verification was not reused")
}

func (p *runStore) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if strings.Contains(key, "/bad.gz") {
		return providers.UploadDigest{}, os.ErrPermission
	}
	return p.parityStore.UploadWithDigest(ctx, local, key)
}

// TestStreamingRunResult in cmd/breeze-backup consumes these records.
type resultPair struct {
	Name           string
	Oracle, Stream json.RawMessage
	Failure        string
	Index          struct {
		Data  []byte
		Count int
		Size  int64
		Spill bool
	}
}

func (pair *resultPair) write(t *testing.T, output *json.Encoder) {
	if output != nil {
		pair.Name = t.Name()
		if err := output.Encode(pair); err != nil {
			t.Fatal(err)
		}
	}
}

type runTrace struct {
	summary, failure, journal string
	logs                      []string
	puts                      []parityUpload
	plan                      []providers.PlannedUpload
}

func traceRun(t *testing.T, roots []string, mode string, budget int, pair *resultPair) (out runTrace) {
	t.Helper()
	stage := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		p := &runStore{&parityPlanner{parityStore: &parityStore{mockProvider: newMockProvider()}}}
		config := BackupConfig{Provider: p, Paths: roots, AgentID: "device", StagingDir: stage, Excludes: []string{"*.tmp", "excluded", "journal"}}
		m := NewBackupManager(config)
		identity := journalIdentity(p, roots)
		const id = "fixed"
		var entries []journalEntryLine
		if mode == "cached" || mode == "resume" || mode == "legacy" || mode == "attested" || mode == "adopt" {
			src := roots[0]
			info, err := os.Stat(src)
			if err != nil {
				t.Fatal(err)
			}
			entry := SnapshotFile{SourcePath: src, BackupPath: "snapshots/base/files/source.gz", ModTime: info.ModTime(), Size: info.Size(), Checksum: digestBytes([]byte("data")).SHA256}
			if mode == "cached" || mode == "resume" {
				entry.BackupPath = "snapshots/fixed/files/source.gz"
				for range 3 {
					entries = append(entries, journalEntryLine{SnapshotFile: entry})
				}
			} else {
				snap := Snapshot{ID: "base", Timestamp: time.Unix(1, 0), Files: []SnapshotFile{entry}, BackupIdentity: m.runBackupIdentity(), Size: entry.Size}
				if mode == "adopt" {
					snap.ID = id
				}
				data, err := json.Marshal(snap)
				if err != nil {
					t.Fatal(err)
				}
				key := "snapshots/" + snap.ID + "/manifest.json"
				p.files[key] = data
				if mode == "attested" {
					m.config.BaseSnapshotID = &snap.ID
					m.config.PublishLeaseExpiresAt = time.Now().Add(24 * time.Hour)
					m.config.BaseAttestation = &BaseAttestation{ManifestKey: key, ManifestSize: int64(len(data)), ManifestSHA256: digestBytes(data).SHA256}
				}
			}
		}
		seedVerifiedJournal(t, stage, identity, id, "", entries...)
		journal := filepath.Join(stage, journalFileName(identity))
		if mode == "cached" {
			seedCachedRun(t, journal, identity, entries[0].SnapshotFile, p)
		}
		if mode == "repeat" {
			p.files["snapshots/fixed/manifest.json"] = []byte(`{"files":[{"sourcePath":"a","size":1},{"sourcePath":"b"}],"id":"fixed","files":[{"size":9}]}`)
		}
		if mode == "attested" {
			header, err := json.Marshal(journalHeader{SnapshotID: id, Identity: identity, CreatedAt: time.Now(), FormatVersion: journalFormatVersion, DispatchedBaseSnapshotID: "base"})
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(journal, append(header, '\n'), 0600); err != nil {
				t.Fatal(err)
			}
		}
		capture := func(name string) error { b, err := os.ReadFile(name); out.journal = string(b); return err }
		defer setJournalRemoveFnForTest(capture)()
		var logs bytes.Buffer
		old := log
		defer func() { log = old }()
		log = slog.New(slog.NewJSONHandler(&logs, nil))
		var job *BackupJob
		var err error
		if budget < 0 {
			job, err = m.RunBackupContext(t.Context(), nil)
		} else {
			before := debug.SetMemoryLimit(-1)
			job, err = runStreamingBackup(t.Context(), m, nil, budget, func(j *BackupJob, runErr error, index manifestIndex) {
				if runErr != nil {
					pair.Failure = runErr.Error()
				}
				copyJob := *j
				copyJob.ID = "JOB"
				raw, e := json.Marshal(&copyJob)
				if e != nil {
					t.Fatal(e)
				}
				pair.Stream = raw
				if j.Snapshot == nil {
					return
				}
				if j.Snapshot.Files != nil {
					t.Fatal("retained files")
				}
				if index.Spilled() && debug.SetMemoryLimit(-1) != 1<<30 {
					t.Fatal("no memory limit")
				}
				var b bytes.Buffer
				if err := index.WriteJSON(&b); err != nil {
					t.Fatal(err)
				}
				pair.Index.Data = b.Bytes()
				pair.Index.Spill = index.Spilled()
				pair.Index.Count = index.Len()
				pair.Index.Size = index.EncodedLen()
				if !json.Valid(b.Bytes()) || index.Len() != j.FilesBackedUp || int64(b.Len()) != index.EncodedLen() {
					t.Fatal("invalid index")
				}
				if len(j.Snapshot.UploadFailures) > 5 || len(flattenJoinedErrors(j.Error)) > 5 {
					t.Fatal("unbounded details")
				}
			})
			if before != debug.SetMemoryLimit(-1) {
				t.Fatal("memory limit leaked")
			}
		}
		if job == nil {
			t.Fatal(err)
		}
		if mode == "many" && (job.ErrorCount != 500 || !strings.Contains(job.Warning, "(+495 more)")) {
			t.Fatalf("failure count %d %s", job.ErrorCount, job.Warning)
		}
		if mode == "scan" && job.ErrorCount != 100000 {
			t.Fatalf("scan count %d", job.ErrorCount)
		}
		if mode == "all" && err == nil {
			t.Fatal("expected upload failure")
		}
		if mode != "all" && err != nil {
			t.Fatal(err)
		}
		if mode == "cached" && (len(p.puts) != 2 || strings.Contains(p.puts[0].Key, "source.gz")) {
			t.Fatal("expected one cached hit and one upload")
		}
		if mode == "adopt" && (job.ReferencedFiles != 1 || len(p.puts) != 0) {
			t.Fatal("did not adopt")
		}
		if (mode == "legacy" || mode == "attested") && job.ReferencedFiles == 0 {
			t.Fatal("no reference")
		}
		if mode == "resume" && len(roots) == 1 && len(p.puts) != 1 {
			t.Fatal("did not resume")
		}
		if out.journal == "" {
			if err := capture(journal); err != nil {
				t.Fatal(err)
			}
		}
		out.failure = fmt.Sprint(err)
		for line := range strings.SplitSeq(strings.TrimSpace(logs.String()), "\n") {
			if strings.Contains(line, "backup file scan completed with errors") {
				if budget >= 0 && (!strings.Contains(line, fmt.Sprintf(`"count":%d`, job.ErrorCount)) || strings.Count(line, "failed to stat backup path") > maxUploadFailureDetails) {
					t.Fatal("scan log did not bound its sample or report the total")
				}
				continue
			}
			out.logs = append(out.logs, strings.ReplaceAll(line, job.ID, "JOB"))
		}
		slices.Sort(out.logs)
		job.ID = "JOB"
		b, err := json.Marshal(job)
		if err != nil {
			t.Fatal(err)
		}
		if budget >= 0 && job.Snapshot != nil {
			// Round-tripping through strings would change invalid UTF-8 escapes.
			b = bytes.Replace(b, []byte(`"files":null`), append([]byte(`"files":`), pair.Index.Data...), 1)
		}
		out.summary = string(b)
		out.puts = p.puts
		out.plan = p.plan
		// Multiple workers race to the store. Commit order is still checked
		// byte-for-byte in the journal and the manifest.
		if uploadConcurrency > 1 {
			slices.SortFunc(out.puts, func(a, b parityUpload) int { return cmp.Compare(a.Key, b.Key) })
		}
	})
	return
}

func TestStreamWholeRun(t *testing.T) {
	var output *json.Encoder
	if name := os.Getenv("BREEZE_TEST_RUN_INDEX"); name != "" {
		file, err := os.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			if err := file.Close(); err != nil {
				t.Error(err)
			}
		}()
		output = json.NewEncoder(file)
	}
	t.Run("cleanup", func(t *testing.T) { testStreamingRunCleanup(t, output) })
	defer SetUploadRetryDelaysForTest(0)()
	cases := backupCorpus(t, 46)
	one := cases[1].roots[0]
	bad := createTempFile(t, t.TempDir(), "bad", "data")
	check := func(name string, roots []string, mode string, budget, workers int) {
		t.Run(name, func(t *testing.T) {
			defer setUploadConcurrencyForTest(workers)()
			var pair resultPair
			want := traceRun(t, roots, mode, -1, &pair)
			got := traceRun(t, roots, mode, budget, &pair)
			pair.Oracle = json.RawMessage(want.summary)
			pair.write(t, output)
			if !reflect.DeepEqual(want, got) {
				t.Fatalf("equal fields: job=%t failure=%t journal=%t puts=%t plan=%t logs=%t",
					want.summary == got.summary, want.failure == got.failure, want.journal == got.journal,
					reflect.DeepEqual(want.puts, got.puts), reflect.DeepEqual(want.plan, got.plan), slices.Equal(want.logs, got.logs))
			}
		})
	}
	for _, c := range cases {
		check(c.name, c.roots, "", 4096, 3)
	}
	for _, mode := range []string{"legacy", "attested", "resume", "adopt"} {
		check(mode, []string{one}, mode, 0, 1)
	}
	check("many", append(slices.Repeat([]string{bad}, 500), one), "many", 4096, 4)
	check("all", slices.Repeat([]string{bad}, 9), "all", 4096, 1)
	missing := make([]string, 100000)
	for i := range missing {
		missing[i] = fmt.Sprintf("x%05d", i)
	}
	check("scan", append(missing, one), "scan", 4096, 1)
	check("repeat", []string{one}, "repeat", 4096, 1)
	other := "second"
	if runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
		other = "raw\xff"
	}
	extra := createTempFile(t, t.TempDir(), other, "data")
	check("cached", []string{one, filepath.Dir(extra)}, "cached", 1, 3)
	check("boundary", slices.Repeat([]string{one}, 2001), "", 1<<20, 4)
	names, err := os.ReadDir(filepath.Dir(one))
	if err != nil {
		t.Fatal(err)
	}
	for seed := range 200 {
		rng := rand.New(rand.NewSource(int64(seed)))
		roots := []string{one}
		for range 1 + rng.Intn(5) {
			roots = append(roots, filepath.Join(filepath.Dir(one), names[rng.Intn(len(names))].Name()))
		}
		check(fmt.Sprint(seed), roots, []string{"", "legacy", "attested", "resume"}[seed%4], []int{4096, 0}[seed/4%2], 1+seed/8%4)
	}
}

func runStreamingBackup(ctx context.Context, m *BackupManager, excludes []string, budget int, consume func(*BackupJob, error, manifestIndex)) (*BackupJob, error) {
	return m.runWithPass(ctx, excludes, &streamRun{budget: budget, open: openSpoolingJournal, emit: createStreamingSnapshot, consume: consume})
}

// Enumerate each sort write and preflight in a successful run, then fail
// each in isolation. A tiny budget forces even one-row sorts onto disk.
func testStreamingRunCleanup(t *testing.T, output *json.Encoder) {
	defer SetUploadRetryDelaysForTest(0)()
	defer setUploadConcurrencyForTest(1)()
	before := debug.SetMemoryLimit(-1)
	src := settledFile(t, t.TempDir(), "live", "data")
	info, err := os.Stat(src)
	if err != nil {
		t.Fatal(err)
	}
	entry := SnapshotFile{SourcePath: src, BackupPath: "snapshots/fixed/files/live.gz", Size: 4, ModTime: info.ModTime(), Checksum: digestBytes([]byte("data")).SHA256}
	old := fileSpoolFreeSpace
	defer func() { fileSpoolFreeSpace = old }()
	for _, mode := range []string{"resume", "cached", "adopt", "failures", "legacy"} {
		t.Run(mode, func(t *testing.T) {
			attempt := func(fail int) (checks int) {
				stage := t.TempDir()
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				p := &runStore{&parityPlanner{parityStore: &parityStore{mockProvider: newMockProvider()}}}
				paths := []string{src, src}
				if mode == "failures" {
					paths = append(slices.Repeat([]string{createTempFile(t, t.TempDir(), "bad", "data")}, 7), src)
				}
				m := NewBackupManager(BackupConfig{Provider: p, Paths: paths, AgentID: "device", StagingDir: stage})
				identity := journalIdentity(p, paths)
				seedVerifiedJournal(t, stage, identity, "fixed", "", journalEntryLine{SnapshotFile: entry})
				if mode == "cached" {
					seedCachedRun(t, filepath.Join(stage, journalFileName(identity)), identity, entry, p)
				}
				if mode == "adopt" || mode == "legacy" {
					id := "fixed"
					if mode == "legacy" {
						id = "base"
					}
					data, err := json.Marshal(Snapshot{ID: id, Files: []SnapshotFile{entry}, BackupIdentity: m.runBackupIdentity()})
					if err != nil {
						t.Fatal(err)
					}
					p.files["snapshots/"+id+"/manifest.json"] = data
				}
				if fail == -4 {
					p.downloadErr = errors.New("disk_full: manifest staging needs 42 bytes, 0 bytes free")
				}
				var run string
				fileSpoolFreeSpace = func(dir string) (uint64, uint64, error) {
					run = dir
					checks++
					if checks == fail {
						return 0, 1 << 34, nil
					}
					if checks == 1 && fail == -1 {
						panic("opening")
					}
					if checks == 2 && fail == -2 {
						cancel()
					}
					return 1 << 34, 1 << 34, nil
				}
				defer func() {
					if run == "" {
						t.Fatal("no workspace")
					}
					if _, err := os.Stat(run); !errors.Is(err, os.ErrNotExist) {
						t.Errorf("leaked run on injection %d: %v", fail, err)
					}
					if debug.SetMemoryLimit(-1) != before {
						t.Errorf("memory limit leaked on injection %d", fail)
					}
				}()
				if fail == -1 || fail == -3 {
					defer func() {
						if recover() == nil {
							t.Error("missing panic")
						}
					}()
				}
				var command string
				job, err := runStreamingBackup(ctx, m, nil, 1, func(j *BackupJob, runErr error, index manifestIndex) {
					if fail == -3 {
						panic("consuming")
					}
					if runErr != nil {
						command = runErr.Error()
						if fmt.Sprint(j.Error) != command {
							t.Fatal("job and command errors differ")
						}
					}
				})
				switch {
				case fail > 0 || fail == -4:
					if !errors.Is(err, extsort.ErrDiskFull) || !strings.HasPrefix(err.Error(), "disk_full: ") || command != err.Error() || job.Status != jobStatusFailed {
						t.Fatalf("probe %d: %v command %q", fail, err, command)
					}
					raw, e := json.Marshal(job)
					if e != nil {
						t.Fatal(e)
					}
					pair := resultPair{Oracle: raw, Stream: raw, Failure: command}
					pair.write(t, output)
					for _, put := range p.puts {
						if strings.HasSuffix(put.Key, "/manifest.json") {
							t.Fatal("published on disk full")
						}
					}
					if _, err := readJournal(filepath.Join(stage, journalFileName(identity))); err != nil {
						t.Fatal(err)
					}
				case fail == -2:
					if err == nil {
						t.Fatal("ignored cancel")
					}
				case err != nil:
					t.Fatal(err)
				}
				return
			}
			n := attempt(0)
			for i := 1; i <= n; i++ {
				attempt(i)
			}
			attempt(-1)
			attempt(-3)
			if mode == "adopt" {
				attempt(-4)
			}
			if mode != "adopt" {
				attempt(-2)
			}
		})
	}
}

func seedCachedRun(t *testing.T, journal, identity string, entry SnapshotFile, p *runStore) {
	t.Helper()
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	if err := enc.Encode(journalHeader{SnapshotID: "fixed", Identity: identity, CreatedAt: time.Now(), FormatVersion: journalFormatVersion, VerifyStoredEntries: true}); err != nil {
		t.Fatal(err)
	}
	if err := enc.Encode(journalEntryLine{SnapshotFile: entry, Verification: &journalVerification{StoredObjectCheck: storedCheckOK, VerifiedAt: time.Now(), BaseGeneration: journalBaseGeneration("fixed", "")}}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(journal, b.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	p.files[entry.BackupPath] = []byte("data")
}

func TestStreamVSSBeforeJoin(t *testing.T) {
	shadow, live, stage := t.TempDir(), t.TempDir(), t.TempDir()
	src := createTempFile(t, shadowedSourceDir(t, shadow, live), "file", "data")
	info, err := os.Stat(src)
	if err != nil {
		t.Fatal(err)
	}
	vol := filepath.VolumeName(live)
	provider := &fakeVSSProvider{session: &vss.VSSSession{ShadowPaths: map[string]string{vol: shadow}, Volumes: []string{vol}, CreatedAt: time.Now()}}
	p := newMockProvider()
	paths := []string{live}
	m := NewBackupManager(BackupConfig{Provider: p, Paths: paths, StagingDir: stage, VSSEnabled: true, VSSProvider: provider})
	original := filepath.Join(live, "file")
	entry := SnapshotFile{SourcePath: "previous-shadow", OriginalPath: original, BackupPath: "snapshots/fixed/files/prior", Size: 4, ModTime: info.ModTime(), Checksum: digestBytes([]byte("data")).SHA256}
	seedVerifiedJournal(t, stage, journalIdentity(p, paths), "fixed", "", journalEntryLine{SnapshotFile: entry})
	_, err = runStreamingBackup(t.Context(), m, nil, 1, func(j *BackupJob, err error, index manifestIndex) {
		if err != nil {
			t.Fatal(err)
		}
		var b bytes.Buffer
		if err := index.WriteJSON(&b); err != nil {
			t.Fatal(err)
		}
		var got []SnapshotFile
		if err := json.Unmarshal(b.Bytes(), &got); err != nil || len(got) != 1 || got[0].BackupPath != entry.BackupPath || got[0].OriginalPath != original {
			t.Fatalf("lost resume key %s: %v", b.String(), err)
		}
	})
	if err != nil {
		t.Fatal(err)
	}
}
