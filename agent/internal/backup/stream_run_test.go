package backup

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"math/rand"
	"os"
	"os/exec"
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

// Pin the public run outcome independently of the shared streaming orchestration.
func TestBackupRunCharacterization(t *testing.T) {
	for _, mode := range []string{"inmemory", ""} {
		t.Run("pass_"+mode, func(t *testing.T) { t.Setenv("BREEZE_BACKUP_FILE_PASS", mode); characterizeBackup(t) })
	}
}
func characterizeBackup(t *testing.T) {
	defer SetUploadRetryDelaysForTest(0)()
	defer setUploadConcurrencyForTest(1)()
	type outcome struct {
		status                                   string
		files, refs, total, failures, incomplete int
		bytes, refBytes, totalBytes              int64
		warning, internal, returned              string
	}
	text := func(err error) string {
		if err == nil {
			return ""
		}
		return err.Error()
	}
	check := func(t *testing.T, cfg BackupConfig, want outcome) *BackupJob {
		t.Helper()
		m := NewBackupManager(cfg)
		var progress RunProgress
		m.SetProgressFn(func(p RunProgress) {
			if p.FilesTotal != 0 {
				progress = p
			}
		})
		job, err := m.RunBackupContext(t.Context(), nil)
		if job == nil || job.CompletedAt.IsZero() || job.CompletedAt.Before(job.StartedAt) {
			t.Fatalf("unfinished run: %+v, %v", job, err)
		}
		got := outcome{
			status: job.Status, files: job.FilesBackedUp, bytes: job.BytesBackedUp,
			refs: job.ReferencedFiles, refBytes: job.ReferencedBytes,
			total: progress.FilesTotal, totalBytes: progress.BytesTotal,
			failures: job.ErrorCount, warning: job.Warning,
			internal: text(job.Error), returned: text(err),
		}
		if job.Snapshot != nil {
			got.incomplete = job.Snapshot.IncompleteFiles
			if len(job.Snapshot.Files) != want.files || job.Snapshot.Size != want.bytes {
				t.Errorf("snapshot totals: %d files, %d bytes", len(job.Snapshot.Files), job.Snapshot.Size)
			}
		}
		if got != want || (job.Snapshot != nil) != (want.files > 0) {
			t.Fatalf("got %+v\nwant %+v", got, want)
		}
		return job
	}
	cases := backupCorpus(t, 41)
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p := newMockProvider()
			cfg := BackupConfig{Provider: p, Paths: c.roots, StagingDir: t.TempDir()}
			files, _, scan := NewBackupManager(cfg).collectBackupFilesWithSkips(t.Context(), c.roots, newExcludeMatcher(nil), nil)
			var size int64
			for _, f := range files {
				size += f.size
			}
			want := outcome{status: "completed", files: len(files), bytes: size, total: len(files), totalBytes: size}
			switch c.name {
			case "empty":
				want = outcome{status: "skipped"}
			case "ordered errors":
				failure := flattenJoinedErrors(scan)
				if len(failure) != 6 {
					t.Fatal(scan)
				}
				want.status = "partial"
				want.failures = 6
				want.internal = scan.Error()
				want.warning = fmt.Sprintf("6 file(s) could not be read during collection: %v; %v; %v; %v; %v (+1 more)", failure[0], failure[1], failure[2], failure[3], failure[4])
			}
			job := check(t, cfg, want)
			if job.Snapshot != nil {
				b, err := json.Marshal(job.Snapshot)
				if err != nil || !bytes.Equal(append(b, '\n'), p.files["snapshots/"+job.Snapshot.ID+"/manifest.json"]) {
					t.Fatalf("manifest %v", err)
				}
			}
		})
	}
	one := cases[1].roots[0]
	t.Run("scan only", func(t *testing.T) {
		const msg = "backup path at index 0 is empty"
		check(t, BackupConfig{Provider: newMockProvider(), Paths: []string{""}, StagingDir: t.TempDir()}, outcome{status: "skipped", internal: msg, returned: msg})
	})
	t.Run("one scan failure in ten attempts", func(t *testing.T) {
		const msg = "backup path at index 9 is empty"
		// Exactly 10% remains completed. Counting only scanned files gives 1/9.
		cfg := BackupConfig{Provider: newMockProvider(), Paths: append(slices.Repeat([]string{one}, 9), ""), StagingDir: t.TempDir()}
		check(t, cfg, outcome{
			status: "completed", files: 9, total: 9, bytes: 36, totalBytes: 36,
			failures: 1, internal: msg, warning: "1 file(s) could not be read during collection: " + msg,
		})
	})
	for _, tc := range []struct {
		name string
		bad  int
		all  bool
	}{{"some", 2, false}, {"over five", 6, false}, {"all", 6, true}} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			var details []string
			for i := range tc.bad {
				path := createTempFile(t, dir, fmt.Sprintf("bad-%d", i), "data")
				details = append(details, "failed to upload "+path+": simulated persistent upload failure")
			}
			p := &failSubstringUploadProvider{mockProvider: newMockProvider(), failSubstring: "bad-"}
			want := outcome{status: "failed", internal: strings.Join(details, "\n"), returned: strings.Join(details, "\n"), total: tc.bad, totalBytes: int64(tc.bad * 4)}
			if !tc.all {
				createTempFile(t, dir, "good", "data")
				warning := fmt.Sprintf("%d of %d files failed to upload: %s", tc.bad, tc.bad+1, strings.Join(details[:min(5, tc.bad)], "; "))
				if tc.bad > 5 {
					warning += " (+1 more)"
				}
				want = outcome{status: "partial", files: 1, bytes: 4, total: tc.bad + 1, totalBytes: int64((tc.bad + 1) * 4), failures: tc.bad, incomplete: tc.bad, warning: warning}
			}
			check(t, BackupConfig{Provider: p, Paths: []string{dir}, StagingDir: t.TempDir()}, want)
		})
	}
	t.Run("adopt published manifest", func(t *testing.T) {
		p := newMockProvider()
		cfg := BackupConfig{Provider: p, Paths: []string{filepath.Join(t.TempDir(), "missing")}, StagingDir: t.TempDir()}
		seedVerifiedJournal(t, cfg.StagingDir, journalIdentity(p, cfg.Paths), "fixed", "")
		storeManifest(t, p, &Snapshot{ID: "fixed", Size: 4, Files: []SnapshotFile{{SourcePath: cfg.Paths[0], BackupPath: "snapshots/base/files/file.gz", Size: 4}}})
		job := check(t, cfg, outcome{status: "completed", files: 1, bytes: 4, refs: 1, refBytes: 4})
		if job.Snapshot.ID != "fixed" || countManifestUploads(p) != 0 {
			t.Fatal("published snapshot was not adopted")
		}
	})
	for _, name := range []string{"journal locked", "VSS", "source gone"} {
		t.Run(name, func(t *testing.T) {
			defer setShadowRootConfirmDelayForTest(0)()
			live, shadow := t.TempDir(), t.TempDir()
			p := newMockProvider()
			cfg := BackupConfig{Provider: p, Paths: []string{live}, StagingDir: t.TempDir()}
			dir := live
			if name != "journal locked" {
				vol := filepath.VolumeName(live)
				cfg.VSSEnabled = true
				cfg.VSSProvider = &fakeVSSProvider{session: &vss.VSSSession{Volumes: []string{vol}, ShadowPaths: map[string]string{vol: shadow}, CreatedAt: time.Now()}}
				dir = shadowedSourceDir(t, shadow, live)
			}
			createTempFile(t, dir, "a", "data")
			want := outcome{status: "completed", files: 1, bytes: 4, total: 1, totalBytes: 4}
			if name == "source gone" {
				createTempFile(t, dir, "b", "data")
				cfg.Provider = &hookProvider{mockProvider: p, failBase: "b", failErr: errors.New("refused"), onFail: func() {
					if err := os.RemoveAll(shadow); err != nil {
						t.Error(err)
					}
				}}
				msg := "backup source snapshot is no longer available (VSS shadow copy deleted or became unavailable mid-run): " + shadow + " (aborted after 1 of 2 files uploaded, 0 failed)"
				want = outcome{status: "failed", files: 1, bytes: 4, total: 2, totalBytes: 8, incomplete: 1, internal: msg, returned: msg}
			}
			// Hold the exclusive journal lock so the manager must degrade
			// to a journal-less run, including on partial publication.
			if name != "VSS" {
				j, _, err := openSnapshotJournal(defaultTestJournal(t), journalIdentity(cfg.Provider, cfg.Paths), journalMaxAge)
				if err != nil {
					t.Fatal(err)
				}
				defer j.Abandon()
			}
			job := check(t, cfg, want)
			if countManifestUploads(p) != 1 {
				t.Fatal("expected one published manifest")
			}
			if cfg.VSSEnabled && job.Snapshot.Files[0].OriginalPath != filepath.Join(live, "a") {
				t.Fatalf("original path: %+v", job.Snapshot.Files[0])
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
		if p.fail == "all" {
			// With one worker the in-memory coordinator can admit the next
			// upload before committing the prior failure. Let it finish that
			// commit before this mock returns, so the next retry log cannot
			// race the previous skip log. Compare the complete ordered logs.
			synctest.Wait()
		}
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
	modeEnv := ""
	if budget < 0 {
		modeEnv = "inmemory"
	}
	t.Setenv("BREEZE_BACKUP_FILE_PASS", modeEnv)
	stage := t.TempDir()
	synctest.Test(t, func(t *testing.T) {
		p := &runStore{&parityPlanner{parityStore: &parityStore{mockProvider: newMockProvider()}}}
		if mode == "all" {
			p.fail = mode
		}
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
		journal := filepath.Join(defaultTestJournal(t), journalFileName(identity))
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
			job, err = runStreamingBackup(t.Context(), m, nil, budget, func(j *BackupJob, runErr error, index ResultFileIndex) {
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
		if mode == "many" && (job.ErrorCount != streamManyFailures || !strings.Contains(job.Warning, fmt.Sprintf("(+%d more)", streamManyFailures-5))) {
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
		scanLogs := 0
		for line := range strings.SplitSeq(strings.TrimSpace(logs.String()), "\n") {
			if strings.Contains(line, `"msg":"selected backup file pass"`) {
				want := "streaming"
				if budget < 0 {
					want = "inmemory"
				}
				if !strings.Contains(line, `"pass":"`+want+`"`) {
					t.Fatal(line)
				}
				continue
			}
			// Project only the oracle's full scan error into the streaming
			// format. These fixtures have one line per collection error.
			if budget < 0 && strings.Contains(line, `"msg":"backup file scan completed with errors"`) {
				scanLogs++
				if job.Error == nil {
					t.Fatal("scan diagnostic without scan error")
				}
				details := strings.Split(job.Error.Error(), "\n")
				full, err := json.Marshal(job.Error.Error())
				if err != nil {
					t.Fatal(err)
				}
				sample, err := json.Marshal(strings.Join(details[:min(5, len(details))], "\n"))
				if err != nil {
					t.Fatal(err)
				}
				if !strings.HasSuffix(line, `"error":`+string(full)+"}") {
					t.Fatal("unexpected scan log detail")
				}
				line = strings.Replace(line, `"error":`+string(full), fmt.Sprintf(`"count":%d,"error":%s`, len(details), sample), 1)
			}
			out.logs = append(out.logs, strings.ReplaceAll(line, job.ID, "JOB"))
		}
		if budget < 0 && job.Error != nil && err == nil && scanLogs != 1 {
			t.Fatalf("expected one scan diagnostic, got %d", scanLogs)
		}
		if uploadConcurrency > 1 {
			slices.Sort(out.logs)
		}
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

var runIndex = flag.String("run-index", "", "write whole-run records for TestStreamingRunResult")

// streamManyFailures is how many failed uploads TestStreamWholeRun/many puts
// in one run.
const streamManyFailures = 500

func TestStreamWholeRun(t *testing.T) {
	var output *json.Encoder
	if name := *runIndex; name != "" {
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
				for i := range min(len(want.logs), len(got.logs)) {
					if want.logs[i] != got.logs[i] {
						t.Logf("first mismatch %d: %.400s vs %.400s", i, want.logs[i], got.logs[i])
						break
					}
				}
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
	if raceEnabled {
		// Every failed upload waits out a retry timer inside a synctest bubble.
		// With many of them in one run the race runtime itself has stopped the
		// test process on the macOS CI runners, with an internal
		// ThreadSanitizer CHECK and no reported race, also at a count of 50
		// (#14205). The build without the detector runs the case in full.
		t.Run("many", func(t *testing.T) {
			t.Skip("the race runtime can stop the process on many retry timers in one synctest bubble (#14205); runs without -race")
		})
	} else {
		check("many", append(slices.Repeat([]string{bad}, streamManyFailures), one), "many", 4096, 4)
	}
	check("all", slices.Repeat([]string{bad}, 9), "all", 4096, 1)
	t.Run("large-scan", func(t *testing.T) {
		missing := make([]string, 100000)
		for i := range missing {
			missing[i] = fmt.Sprintf("x%05d", i)
		}
		check("scan", append(missing, one), "scan", 4096, 1)
	})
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

func runStreamingBackup(ctx context.Context, m *BackupManager, excludes []string, budget int, consume func(*BackupJob, error, ResultFileIndex)) (*BackupJob, error) {
	ctx = context.WithValue(ctx, spillBudgetKey{}, budget)
	return m.RunBackupContext(WithResultConsumer(ctx, consume), excludes)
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
					seedCachedRun(t, filepath.Join(defaultTestJournal(t), journalFileName(identity)), identity, entry, p)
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
				preflight := true
				early := false
				fileSpoolFreeSpace = func(dir string) (uint64, uint64, error) {
					if dir != os.TempDir() {
						run = dir
					}
					checks++
					if checks == fail {
						early = preflight
						return 0, 1 << 34, nil
					}
					if dir == os.TempDir() {
						preflight = false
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
				var fellBack bool
				job, err := runStreamingBackup(ctx, m, nil, 1, func(j *BackupJob, runErr error, index ResultFileIndex) {
					fellBack = index == nil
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
				case fail == -4:
					// The same persistent fault also hits the in-memory resume
					// check, which must refuse to guess whether we published.
					t.Setenv("BREEZE_BACKUP_FILE_PASS", "inmemory")
					oracle, want := m.RunBackupContext(ctx, nil)
					if !fellBack || want == nil || oracle.Status != jobStatusFailed || job.Status != oracle.Status || fmt.Sprint(err) != want.Error() || command != want.Error() {
						t.Fatalf("probe %d: fallback=%v, got %v, want %v", fail, fellBack, err, want)
					}
					if _, err := readJournal(filepath.Join(defaultTestJournal(t), journalFileName(identity))); err != nil {
						t.Fatal(err)
					}
					for _, put := range p.puts {
						if strings.HasSuffix(put.Key, "/manifest.json") {
							t.Fatal("published on resume failure")
						}
					}
				case early:
					if err != nil || job.Snapshot == nil || len(job.Snapshot.Files) == 0 {
						t.Fatalf("probe %d: expected pre-walk fallback: %v", fail, err)
					}
				case fail > 0:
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
					if _, err := readJournal(filepath.Join(defaultTestJournal(t), journalFileName(identity))); err != nil {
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
	_, err = runStreamingBackup(t.Context(), m, nil, 1, func(j *BackupJob, err error, index ResultFileIndex) {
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

type codedUploadError struct{}

func (*codedUploadError) Error() string          { return "store rejected file" }
func (*codedUploadError) StoreErrorCode() string { return "AccessDenied" }

type failingRunStore struct {
	*mockProvider
	failures map[string]error
}

func (p *failingRunStore) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if err := p.failures[local]; err != nil {
		return providers.UploadDigest{}, err
	}
	return digestAfterUpload(ctx, uploadNoCtx(p.Upload), p.mockProvider, local, key)
}

func TestStreamAllFailedChain(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	defer SetUploadRetryDelaysForTest(0)()
	for _, disk := range []error{extsort.ErrDiskFull, fmt.Errorf("%w: staging full", extsort.ErrDiskFull)} {
		t.Run(disk.Error(), func(t *testing.T) {
			dir := t.TempDir()
			p := &failingRunStore{mockProvider: newMockProvider(), failures: make(map[string]error)}
			coded := &codedUploadError{}
			var lines []string
			for i, err := range []error{coded, disk, os.ErrPermission, os.ErrPermission, os.ErrPermission, errors.New("sixth")} {
				src := createTempFile(t, dir, fmt.Sprint(i), "data")
				p.failures[src] = err
				lines = append(lines, "failed to upload "+src+": "+err.Error())
			}
			want := strings.Join(lines, "\n")
			// Delivery promotes a disk diagnostic with details to the front.
			if _, detail, ok := strings.Cut(want, "disk_full: "); ok {
				want = "disk_full: " + detail
			}
			check := func(err error) {
				t.Helper()
				var store *codedUploadError
				if err == nil || err.Error() != want || !errors.Is(err, extsort.ErrDiskFull) || !errors.As(err, &store) || store != coded || providers.StoreErrorCode(err) != "AccessDenied" {
					t.Fatalf("lost failure text or causes: %v, want %s", err, want)
				}
			}
			m := NewBackupManager(BackupConfig{Provider: p, Paths: []string{dir}, StagingDir: t.TempDir()})
			delivered := false
			job, err := runStreamingBackup(t.Context(), m, nil, 4096, func(j *BackupJob, runErr error, _ ResultFileIndex) {
				delivered = true
				check(runErr)
				check(j.Error)
			})
			check(err)
			if !delivered || job == nil || job.Status != "failed" {
				t.Fatal("missing failed result")
			}
		})
	}
}

func TestStreamWorkspaceFallback(t *testing.T) {
	for _, reason := range []string{"relative", "unavailable", "privacy"} {
		t.Run(reason, func(t *testing.T) {
			t.Chdir(t.TempDir())
			stage := t.TempDir()
			switch reason {
			case "relative":
				stage = "relative"
			case "unavailable":
				home, data := journalHomeDirFn, journalDataDirFn
				defer func() { journalHomeDirFn, journalDataDirFn = home, data }()
				journalHomeDirFn = func() (string, error) { return "", os.ErrNotExist }
				journalDataDirFn = func() string { return "" }
				stage = ""
			case "privacy":
				createTempFile(t, stage, ".breeze-file-spool", "leave alone")
			}
			var logs bytes.Buffer
			old := log
			defer func() { log = old }()
			log = slog.New(slog.NewJSONHandler(&logs, nil))
			m := NewBackupManager(BackupConfig{Paths: []string{createTempFile(t, t.TempDir(), "file", "data")}, StagingDir: stage, Provider: newMockProvider()})
			delivered := 0
			job, err := runStreamingBackup(t.Context(), m, nil, 1, func(j *BackupJob, e error, index ResultFileIndex) {
				if index == nil && e == nil && j.Snapshot != nil && len(j.Snapshot.Files) == 1 {
					delivered++
				}
			})
			if reason == "unavailable" && strings.Count(logs.String(), "no secure checkpoint journal directory available, proceeding without resume support") != 1 {
				t.Fatal(logs.String())
			}
			if err != nil || delivered != 1 || job.Status != jobStatusCompleted || strings.Count(logs.String(), "using in-memory backup pass") != 1 || !strings.Contains(logs.String(), `"reason":`) || !strings.Contains(logs.String(), `"bytesShort":null`) {
				t.Fatalf("job=%+v, err=%v, delivered=%d logs=%s", job, err, delivered, logs.String())
			}
		})
	}
}

func TestStreamTempPreflight(t *testing.T) {
	forceSplitVolumes(t)
	old := fileSpoolFreeSpace
	defer func() { fileSpoolFreeSpace = old }()
	fileSpoolFreeSpace = func(dir string) (uint64, uint64, error) {
		if dir == os.TempDir() {
			return (1<<34)/50 + 599, 1 << 34, nil
		}
		return 1 << 34, 1 << 34, nil
	}
	m := NewBackupManager(BackupConfig{Provider: newMockProvider(), Paths: []string{createTempFile(t, t.TempDir(), "a", "a")}, StagingDir: t.TempDir()})
	var logs bytes.Buffer
	oldLog := log
	defer func() { log = oldLog }()
	log = slog.New(slog.NewJSONHandler(&logs, nil))
	job, err := runStreamingBackup(t.Context(), m, nil, 1, func(*BackupJob, error, ResultFileIndex) {})
	if err != nil || job.Status != jobStatusCompleted || len(job.Snapshot.Files) != 1 || !strings.Contains(logs.String(), "1 bytes short") || !strings.Contains(logs.String(), `"bytesShort":1`) || strings.Contains(logs.String(), "next run resumes") {
		t.Fatalf("expected fallback on temp shortfall: %v %s", err, logs.String())
	}
}

func TestStreamCloseAfterDelivery(t *testing.T) {
	var logs bytes.Buffer
	old := log
	defer func() { log = old }()
	log = slog.New(slog.NewJSONHandler(&logs, nil))
	m := NewBackupManager(BackupConfig{Provider: newMockProvider(), Paths: []string{createTempFile(t, t.TempDir(), "file", "data")}, StagingDir: t.TempDir()})
	delivered := false
	job, err := runStreamingBackup(t.Context(), m, nil, 1, func(j *BackupJob, e error, index ResultFileIndex) {
		var b bytes.Buffer
		if e != nil || index.WriteJSON(&b) != nil || !json.Valid(b.Bytes()) {
			t.Fatalf("index unavailable: %v", e)
		}
		delivered = true
		if err := index.(manifestIndex).reader.(*os.File).Close(); err != nil {
			t.Fatal(err)
		}
	})
	if !delivered || err != nil || job.Error != nil || !strings.Contains(logs.String(), "failed to close backup workspace") {
		t.Fatalf("delivered=%t err=%v logs=%s", delivered, err, logs.String())
	}
}

func TestStreamVSSIdentityMapping(t *testing.T) {
	dir := t.TempDir()
	src := createTempFile(t, dir, "file", "data")
	for _, root := range []string{dir, src, t.TempDir()} {
		r := &streamRun{shadows: map[string]string{root: root}}
		sink := new(walkSink)
		m := NewBackupManager(BackupConfig{})
		if _, err := m.walkBackupFiles(t.Context(), []string{src}, newExcludeMatcher(nil), nil, sink, r); err != nil {
			t.Fatal(err)
		}
		want := []backupFile{{sourcePath: src}}
		originalPathsForVSS(want, r.shadows)
		if len(sink.files) != 1 || sink.files[0].originalPath != want[0].originalPath {
			t.Fatalf("root %q: %+v, want %q", root, sink.files, want[0].originalPath)
		}
	}
}

func TestStreamFailedScanDetails(t *testing.T) {
	defer SetUploadRetryDelaysForTest(0)()
	src := createTempFile(t, t.TempDir(), "bad", "data")
	p := &failSubstringUploadProvider{mockProvider: newMockProvider(), failSubstring: "bad"}
	m := NewBackupManager(BackupConfig{Provider: p, Paths: append(make([]string, 7), src), StagingDir: t.TempDir()})
	want := "7 file(s) could not be read during collection: backup path at index 0 is empty; backup path at index 1 is empty; backup path at index 2 is empty; backup path at index 3 is empty; backup path at index 4 is empty (+2 more)\nfailed to upload " + src + ": simulated persistent upload failure"
	var delivered string
	job, err := runStreamingBackup(t.Context(), m, nil, 1, func(_ *BackupJob, e error, _ ResultFileIndex) { delivered = fmt.Sprint(e) })
	if job.Status != jobStatusFailed || fmt.Sprint(err) != want || fmt.Sprint(job.Error) != want || delivered != want {
		t.Fatalf("status=%s returned=%v delivered=%s want=%s", job.Status, err, delivered, want)
	}
}

func TestStreamFallbackDecision(t *testing.T) {
	for _, tc := range []struct {
		reason   error
		fallback bool
	}{
		{nil, false}, {errors.New("no trusted backup journal location"), true},
		{os.ErrPermission, true}, {ErrLockBusy, true}, {extsort.ErrLockBusy, true},
		{fmt.Errorf("wipe limit: %w", os.ErrPermission), true},
		{baseStagingError{extsort.ErrDiskFull}, true}, {context.Canceled, false}, {context.DeadlineExceeded, false}, {extsort.ErrDiskFull, true}, {errors.Join(ErrLockBusy, extsort.ErrDiskFull), true},
	} {
		if got := fallbackOnWorkspaceError(tc.reason); got != tc.fallback {
			t.Errorf("%v: fallback=%v", tc.reason, got)
		}
	}
}

func TestFilePassReserve(t *testing.T) {
	for _, tc := range []struct {
		free, total uint64
		fits        bool
	}{
		{79 << 30, 4 << 40, true}, {1<<30 + 100, 4 << 40, true}, {1<<30 + 99, 4 << 40, false},
		{2100, 100000, true}, {2099, 100000, false},
	} {
		s, err := openFileSpool(t.TempDir(), 100, func(string) (uint64, uint64, error) { return tc.free, tc.total, nil })
		if s != nil {
			closeDecisionTest(t, s)
		}
		if (err == nil) != tc.fits {
			t.Errorf("%+v: %v", tc, err)
		}
	}
}

func TestProductionFilePass(t *testing.T) {
	for _, mode := range []string{"", "inmemory", "other"} {
		t.Run("mode_"+mode, func(t *testing.T) {
			t.Setenv("BREEZE_BACKUP_FILE_PASS", mode)
			var logs bytes.Buffer
			old := log
			defer func() { log = old }()
			log = slog.New(slog.NewJSONHandler(&logs, nil))
			m := NewBackupManager(BackupConfig{Provider: newMockProvider(), StagingDir: t.TempDir(), Paths: []string{createTempFile(t, t.TempDir(), "file", "data")}})
			if _, err := m.RunBackupContext(t.Context(), nil); err != nil {
				t.Fatal(err)
			}
			pass := "streaming"
			if mode == "inmemory" {
				pass = mode
			}
			if strings.Count(logs.String(), `"msg":"selected backup file pass"`) != 1 || !strings.Contains(logs.String(), `"pass":"`+pass+`","reason":`) {
				t.Fatal(logs.String())
			}
		})
	}
}

type interruptFilePass struct {
	*mockProvider
	cancel context.CancelFunc
}

func (p *interruptFilePass) Upload(local, key string) error {
	if p.cancel != nil && !isManifestPath(key) && len(p.uploadCalls) == 1 {
		p.cancel()
		return context.Canceled
	}
	return p.mockProvider.Upload(local, key)
}

func TestFilePassInteroperability(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	defer SetUploadRetryDelaysForTest(0)()
	for _, first := range []string{"", "inmemory"} {
		second := "inmemory"
		if first != "" {
			second = ""
		}
		for _, phase := range []string{"incremental", "walk", "join", "emission"} {
			if first != "" && (phase == "walk" || phase == "join") {
				continue
			}
			t.Run("from_"+first+"_"+phase, func(t *testing.T) {
				t.Setenv("BREEZE_BACKUP_FILE_PASS", first)
				stage, dir := t.TempDir(), t.TempDir()
				for i := range 8 {
					settledFile(t, dir, fmt.Sprint(i), "data")
				}
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				p := &interruptFilePass{mockProvider: newMockProvider()}
				if phase == "emission" {
					p.cancel = cancel
				}
				cfg := BackupConfig{Paths: []string{dir}, AgentID: "device", Provider: p, StagingDir: stage}
				old := fileSpoolFreeSpace
				defer func() { fileSpoolFreeSpace = old }()
				var run string
				projections, writes := 0, 0
				fileSpoolFreeSpace = func(path string) (uint64, uint64, error) {
					if path == os.TempDir() {
						projections++
						writes = 0
					} else {
						if run == "" {
							run = path
						}
						writes++
						if writes == 3 && (phase == "walk" && projections == 1 || phase == "join" && projections == 2) {
							cancel()
						}
					}
					return 1 << 34, 1 << 34, nil
				}
				job, err := NewBackupManager(cfg).RunBackupContext(context.WithValue(ctx, spillBudgetKey{}, 1), nil)
				if first == "" {
					if _, statErr := os.Stat(run); run == "" || !errors.Is(statErr, os.ErrNotExist) {
						t.Fatalf("workspace %q: %v", run, statErr)
					}
				}
				fileSpoolFreeSpace = old
				p.cancel = nil
				var id string
				if phase == "incremental" {
					if err != nil || job.FilesBackedUp != 8 {
						t.Fatalf("base: %+v %v", job, err)
					}
					id = job.Snapshot.ID
				} else {
					if ctx.Err() == nil || err == nil || countManifestUploads(p.mockProvider) != 0 {
						t.Fatalf("cancel: %+v %v", job, err)
					}
					j, e := readJournal(filepath.Join(defaultTestJournal(t), journalFileName(journalIdentity(p, cfg.Paths))))
					if e != nil {
						t.Fatal(e)
					}
					id = j.header.SnapshotID
					if phase == "emission" && len(j.entries) == 0 {
						t.Fatal("no checkpointed upload")
					}
				}
				before := len(p.uploadCalls)
				t.Setenv("BREEZE_BACKUP_FILE_PASS", second)
				next, err := NewBackupManager(cfg).RunBackupContext(t.Context(), nil)
				if err != nil || next.FilesBackedUp != 8 {
					t.Fatalf("resume: %+v %v", next, err)
				}
				if phase == "incremental" {
					if next.ReferencedFiles != 8 || next.Snapshot.ID == id || len(p.uploadCalls) != before+1 {
						t.Fatalf("base not reused: %+v", next)
					}
				} else if next.Snapshot.ID != id || len(p.uploadCalls) != 9 {
					t.Fatalf("journal not reused: %s -> %s, puts %d", id, next.Snapshot.ID, len(p.uploadCalls))
				}
			})
		}
	}
}

func TestConcurrentFilePassHelpers(t *testing.T) {
	const key = "BREEZE_TEST_FILE_PASS_PARENT"
	t.Setenv("BREEZE_BACKUP_FILE_PASS", "")
	parent := os.Getenv(key)
	stage := filepath.Dir(filepath.Dir(parent))
	if parent == "" {
		stage = t.TempDir()
	}
	old := fileSpoolFreeSpace
	defer func() { fileSpoolFreeSpace = old }()
	var run string
	fileSpoolFreeSpace = func(dir string) (uint64, uint64, error) {
		if run == "" {
			run = dir
			if parent == "" {
				cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestConcurrentFilePassHelpers$")
				cmd.Env = append(os.Environ(), key+"="+run)
				if out, err := cmd.CombinedOutput(); err != nil {
					t.Fatalf("%v: %s", err, out)
				}
			} else if run == parent || filepath.Dir(parent) != filepath.Dir(run) {
				t.Fatalf("slots %q and %q", parent, run)
			}
			if _, err := os.Stat(run); err != nil {
				t.Fatal(err)
			}
		}
		return 1 << 34, 1 << 34, nil
	}
	m := NewBackupManager(BackupConfig{Paths: []string{createTempFile(t, t.TempDir(), "file", "data")}, StagingDir: stage, Provider: newMockProvider()})
	if job, err := m.RunBackupContext(t.Context(), nil); err != nil || job.FilesBackedUp != 1 || run == "" {
		t.Fatalf("job %+v %v", job, err)
	}
	if _, err := os.Stat(run); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("workspace survived: %v", err)
	}
}

func TestDirectFilePassRawPath(t *testing.T) {
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		t.Skip("requires raw Unix filenames")
	}
	path := settledFile(t, t.TempDir(), "raw\xff", "data")
	for _, mode := range []string{"inmemory", ""} {
		t.Setenv("BREEZE_BACKUP_FILE_PASS", mode)
		job, err := NewBackupManager(BackupConfig{Provider: newMockProvider(), Paths: []string{path}, StagingDir: t.TempDir()}).RunBackupContext(t.Context(), nil)
		if err != nil || len(job.Snapshot.Files) != 1 || job.Snapshot.Files[0].SourcePath != path {
			t.Fatalf("raw path lost: %+v %v", job, err)
		}
	}
}

// A shadow walk can carry raw bytes even on a host whose temp volume
// cannot create a directory entry with that spelling.
func TestDirectFilePassOriginalPath(t *testing.T) {
	src := settledFile(t, t.TempDir(), "live", "data")
	info, err := os.Stat(src)
	if err != nil {
		t.Fatal(err)
	}
	m := NewBackupManager(BackupConfig{Provider: newMockProvider(), Paths: []string{src}, StagingDir: t.TempDir()})
	run := &streamRun{source: func(w *walkSink) error {
		return w.add(backupFile{sourcePath: src, originalPath: "raw\xff", snapshotPath: "a", size: 4, modTime: info.ModTime()})
	}}
	job, err := m.runWithPass(t.Context(), nil, run)
	if err != nil || len(job.Snapshot.Files) != 1 || job.Snapshot.Files[0].OriginalPath != "raw\xff" {
		t.Fatalf("raw path lost: %+v %v", job, err)
	}
}
