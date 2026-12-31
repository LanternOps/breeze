package backup

import (
	"context"
	"crypto/md5"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func countReused(reused []bool) (n int) {
	for _, r := range reused {
		if r {
			n++
		}
	}
	return n
}

// writtenKeys lists the files of the lines a check pass added, in order.
func writtenKeys(t *testing.T, journal string, from int64) (keys []string) {
	t.Helper()
	data, err := os.ReadFile(journal)
	if err != nil {
		t.Fatal(err)
	}
	for line := range strings.SplitSeq(strings.TrimSpace(string(data[from:])), "\n") {
		var e SnapshotFile
		if err := json.Unmarshal([]byte(line), &e); err == nil && e.SourcePath != "" {
			keys = append(keys, e.SourcePath)
		}
	}
	return keys
}

func journalSize(t *testing.T, path string) int64 {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.Size()
}

func md5Proof(data []byte) *uploadEvidence {
	sum := md5.Sum(data)
	return &uploadEvidence{Tier: "B", Digest: base64.StdEncoding.EncodeToString(sum[:])}
}

// ordinaryLine is what an ordinary upload writes when the store confirmed it.
func ordinaryLine(_ int, e SnapshotFile, data []byte) any {
	return journalEntryLine{SnapshotFile: e, StoreProof: md5Proof(data)}
}

func TestResumeCheckReadsAhead(t *testing.T) {
	const n = 640
	f := newCheckFixture(t, n, 64, nil)
	f.store.delay = 5 * time.Millisecond
	from := journalSize(t, f.journal)
	reused, err := f.check(t.Context(), t, f.store.writer(t, f.id, -1), f.journal, true)
	if err != nil || countReused(reused) != n {
		t.Fatalf("reused %d of %d: %v", countReused(reused), n, err)
	}
	s := f.store
	if s.peak < 8 || s.peak > 16 {
		t.Errorf("%d objects were read at once, want 8 to 16", s.peak)
	}
	// Workers starting together may each ask for a batch once.
	if s.gets != n || s.resolvedObjects > n+16 || s.resolves > n/100+16 {
		t.Errorf("reads %d, resolved objects %d in %d calls", s.gets, s.resolvedObjects, s.resolves)
	}
	// Whatever finishes first, the journal is written in the order of the plan.
	var want []string
	for _, e := range f.entries {
		want = append(want, e.SourcePath)
	}
	if !slices.Equal(writtenKeys(t, f.journal, from), want) {
		t.Error("evidence is not in walk order")
	}
}

// Large files are read once each, one after the other, and the small files after
// them go on meanwhile.
func TestResumeCheckLargeFile(t *testing.T) {
	old := resumeCheckLargeFile
	resumeCheckLargeFile = 1 << 20
	defer func() { resumeCheckLargeFile = old }()
	const n, large = 300, resumeCheckWorkers + 4
	f := newCheckFixture(t, n, 64, nil)
	j, _, err := openSnapshotJournalAt(testJournalPath(t, f.journal), "check", 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	for i := range large {
		data := checkContent(i, 1<<20)
		if err := os.WriteFile(f.files[i].sourcePath, data, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(f.files[i].sourcePath, f.files[i].modTime, f.files[i].modTime); err != nil {
			t.Fatal(err)
		}
		f.files[i].size = int64(len(data))
		e := &f.entries[i]
		e.Size, e.Checksum = int64(len(data)), digestBytes(data).SHA256
		f.store.objects[e.BackupPath] = data
		if err := j.Record(*e); err != nil {
			t.Fatal(err)
		}
	}
	j.Abandon()
	var small, active atomic.Int32
	reads := make([]atomic.Int32, large)
	all := make(chan struct{})
	f.store.onGet = func(key string) {
		i := slices.IndexFunc(f.entries[:large], func(e SnapshotFile) bool { return e.BackupPath == key })
		if i < 0 {
			if small.Add(1) == n-large {
				close(all)
			}
			return
		}
		reads[i].Add(1)
		if active.Add(1) > 1 {
			t.Error("two large files were read at once")
		}
		defer active.Add(-1)
		select {
		case <-all:
		case <-time.After(10 * time.Second):
			t.Error("a large file held up the small ones")
		}
	}
	reused, err := f.check(t.Context(), t, f.store.writer(t, f.id, -1), f.journal, true)
	if err != nil || countReused(reused) != n {
		t.Fatalf("reused %d: %v", countReused(reused), err)
	}
	for i := range reads {
		if reads[i].Load() != 1 {
			t.Errorf("large file %d was read %d times", i, reads[i].Load())
		}
	}
}

// The reads of large files wait behind each other. They are still authorized in
// batches, although later windows are planned meanwhile.
func TestResumeCheckLargeFilesResolveInBatches(t *testing.T) {
	old := resumeCheckLargeFile
	resumeCheckLargeFile = 1
	defer func() { resumeCheckLargeFile = old }()
	const n = 4500
	f := newCheckFixture(t, n, 16, nil)
	reused, err := f.check(t.Context(), t, f.store.writer(t, f.id, -1), f.journal, true)
	if err != nil || countReused(reused) != n {
		t.Fatalf("reused %d: %v", countReused(reused), err)
	}
	if f.store.resolves > 2*n/100 {
		t.Errorf("%d resolve calls for %d files", f.store.resolves, n)
	}
}

// With overlapping roots a file is visited twice and read once.
func TestResumeCheckOverlappingRoots(t *testing.T) {
	const n = 300
	f := newCheckFixture(t, n, 64, nil)
	for i := range n {
		again := f.files[i]
		again.snapshotPath = fmt.Sprintf("path_1/%08d", i)
		f.files = append(f.files, again)
	}
	reused, err := f.check(t.Context(), t, f.store.writer(t, f.id, -1), f.journal, true)
	if err != nil || countReused(reused) != 2*n || f.store.gets != n {
		t.Fatalf("reused %d after %d reads: %v", countReused(reused), f.store.gets, err)
	}
}

// Results wait for their turn behind a slow file. The record says when the file
// was read, not when its turn came: that decides whether a source written
// moments before may have a record, and how long a record stands.
func TestResumeCheckRecordsTheTimeOfTheRead(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const slow = 100 * time.Second
		f := newCheckFixture(t, 3, 64, nil)
		start := time.Now()
		// Read 30 seconds after its last change.
		fresh := start.Add(-30 * time.Second)
		if err := os.Chtimes(f.files[2].sourcePath, fresh, fresh); err != nil {
			t.Fatal(err)
		}
		f.files[2].modTime, f.entries[2].ModTime = fresh, fresh
		j, _, err := openSnapshotJournalAt(testJournalPath(t, f.journal), "check", 24*time.Hour)
		if err != nil {
			t.Fatal(err)
		}
		if err := j.Record(f.entries[2]); err != nil {
			t.Fatal(err)
		}
		j.Abandon()
		f.store.onGet = func(key string) {
			if key == f.entries[0].BackupPath {
				time.Sleep(slow)
			}
		}
		reused, err := f.check(t.Context(), t, f.store.writer(t, f.id, -1), f.journal, true)
		if err != nil || countReused(reused) != 3 {
			t.Fatal(reused, err)
		}
		r, err := readJournal(f.journal)
		if err != nil {
			t.Fatal(err)
		}
		for i, want := range []time.Duration{slow, 0} {
			if at := r.verifications[f.entries[i].SourcePath].VerifiedAt.Sub(start); at < want || at > want+10*time.Second {
				t.Errorf("file %d: recorded %s after the start", i, at)
			}
		}
		if rec, ok := r.verifications[f.entries[2].SourcePath]; ok {
			t.Errorf("a file changed 30 seconds before it was read has a record: %+v", rec)
		}
	})
}

func TestResumeCheckHeadsOrdinaryUploads(t *testing.T) {
	const n = 1000
	f := newCheckFixture(t, n, 64, ordinaryLine)
	// The source changed without moving its size or time.
	rewriteKeepingStat(t, f.files[7].sourcePath, string(checkContent(5000, 64)))
	// The object is gone, or holds other bytes.
	delete(f.store.objects, f.entries[8].BackupPath)
	f.store.objects[f.entries[9].BackupPath] = checkContent(5001, 64)
	reused, err := f.check(t.Context(), t, f.store.writer(t, f.id, -1), f.journal, true)
	if err != nil {
		t.Fatal(err)
	}
	for i, r := range reused {
		if r != (i < 7 || i > 9) {
			t.Errorf("file %d reused=%v", i, r)
		}
	}
	// Only the two objects HEAD could not vouch for are read.
	if f.store.headCalls != n/100 || f.store.gets != 2 {
		t.Errorf("%d HEAD calls and %d reads", f.store.headCalls, f.store.gets)
	}
	// The verdicts stand for the next job like those of a read-back. Nothing
	// was recorded about the changed file, so its proof is asked about again.
	f.store.heads, f.store.gets = 0, 0
	reused, err = f.check(t.Context(), t, f.store.writer(t, f.id, -1), f.journal, true)
	if err != nil || countReused(reused) != n-3 || f.store.heads != 1 || f.store.gets != 2 {
		t.Errorf("next job reused %d with %d HEAD and %d reads: %v", countReused(reused), f.store.heads, f.store.gets, err)
	}
}

// HEAD can only say yes. Anything else is decided by reading the object.
func TestResumeCheckHeadWithoutAnswer(t *testing.T) {
	for _, fault := range []string{"timeout", "forbidden", "502", "etag"} {
		t.Run(fault, func(t *testing.T) {
			const n = 5
			f := newCheckFixture(t, n, 64, ordinaryLine)
			if fault == "etag" {
				for _, e := range f.entries {
					f.store.etags[e.BackupPath] = "not-an-md5"
				}
			} else {
				f.store.headFault = func(string) string { return fault }
			}
			f.store.objects[f.entries[2].BackupPath] = checkContent(77, 64)
			reused, err := f.check(t.Context(), t, f.store.writer(t, f.id, -1), f.journal, true)
			if err != nil || !slices.Equal(reused, []bool{true, true, false, true, true}) || f.store.gets != n {
				t.Fatalf("reused %v after %d reads: %v", reused, f.store.gets, err)
			}
		})
	}
}

// A seed resume reuses an upload proof without reading the source file. The
// proof of an ordinary upload must never get it to do that.
func TestSeedResumeIgnoresOrdinaryProof(t *testing.T) {
	f := newCheckFixture(t, 3, 64, ordinaryLine)
	for _, streaming := range []bool{false, true} {
		p := f.store.writer(t, f.id, -1)
		if err := p.EnableDigests("B", ""); err != nil {
			t.Fatal(err)
		}
		reused, err := f.check(t.Context(), t, p, f.journal, streaming)
		if err != nil || countReused(reused) != 0 || f.store.heads != 0 {
			t.Fatalf("streaming=%v: reused %v after %d HEAD: %v", streaming, reused, f.store.heads, err)
		}
	}
}

// A line without a record needs no retraction before its object is replaced,
// whether or not it carries the proof of an ordinary upload.
func TestOrdinaryProofNeedsNoRetraction(t *testing.T) {
	f := newCheckFixture(t, 3, 64, ordinaryLine)
	f.files[1].modTime = f.files[1].modTime.Add(time.Minute)
	from := journalSize(t, f.journal)
	reused, err := f.check(t.Context(), t, f.store.writer(t, f.id, -1), f.journal, true)
	if err != nil || !slices.Equal(reused, []bool{true, false, true}) {
		t.Fatal(reused, err)
	}
	if got := writtenKeys(t, f.journal, from); !slices.Equal(got, []string{f.files[0].sourcePath, f.files[2].sourcePath}) {
		t.Fatalf("wrote %v", got)
	}
}

// v0.133.0 reads a journal line into these members and ignores any other. It must
// find the plain upload it would have written itself: a proof it took for that of
// a seed upload would spare its seed runs the read of the source, and cost its
// ordinary runs one HEAD call per file.
func TestOrdinaryProofIsNothingToAnOlderAgent(t *testing.T) {
	type line0133 struct {
		SnapshotFile
		Verification *struct {
			Upload            *uploadEvidence `json:"upload,omitempty"`
			StoredObjectCheck string          `json:"storedObjectCheck,omitempty"`
			VerifiedAt        time.Time       `json:"verifiedAt"`
			BaseGeneration    string          `json:"baseGeneration"`
		} `json:"verification,omitempty"`
	}
	path := filepath.Join(t.TempDir(), "journal")
	j, _, err := createFreshJournalWithID(testJournalPath(t, path), "check", checkFixtureID)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Abandon()
	e := SnapshotFile{SourcePath: "a", BackupPath: "snapshots/" + checkFixtureID + "/files/a", Size: 1, ModTime: time.Now().Add(-time.Hour).UTC(), Checksum: "sum"}
	from := journalSize(t, path)
	if err := j.recordOrdinaryUpload(e, *md5Proof([]byte("a"))); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data[from:]), md5Proof([]byte("a")).Digest) {
		t.Fatalf("no proof in %s", data[from:])
	}
	var old line0133
	if err := json.Unmarshal(data[from:], &old); err != nil {
		t.Fatal(err)
	}
	got, _ := json.Marshal(old)
	if want, _ := json.Marshal(e); string(got) != string(want) {
		t.Fatalf("an older agent reads\n%s, want\n%s", got, want)
	}
}

// A restart lets the same job continue first. It hashes the sources and does not
// look at the objects, so the job after it still finds the proofs.
func TestOrdinaryProofSurvivesTheSameJob(t *testing.T) {
	const n = 300
	f := newCheckFixture(t, n, 64, ordinaryLine)
	f.verifyStored(t, false)
	reused, err := f.check(t.Context(), t, f.store.writer(t, f.id, -1), f.journal, true)
	if err != nil || countReused(reused) != n || f.store.heads+f.store.gets != 0 {
		t.Fatalf("same job: reused %d, HEAD %d, reads %d: %v", countReused(reused), f.store.heads, f.store.gets, err)
	}
	f.verifyStored(t, true)
	delete(f.store.objects, f.entries[7].BackupPath)
	reused, err = f.check(t.Context(), t, f.store.writer(t, f.id, -1), f.journal, true)
	if err != nil || countReused(reused) != n-1 || reused[7] || f.store.heads != n || f.store.gets != 1 {
		t.Fatalf("next job: reused %d, HEAD %d, reads %d: %v", countReused(reused), f.store.heads, f.store.gets, err)
	}
}

// Beside a record the proof goes when the record does: with a source that changed
// and with a new upload.
func TestOrdinaryProofEndsWithItsRecord(t *testing.T) {
	f := newCheckFixture(t, 2, 64, func(i int, e SnapshotFile, data []byte) any {
		l := ordinaryLine(i, e, data).(journalEntryLine)
		// Of a job with another base, so the source is read again.
		l.Verification = &journalVerification{VerifiedAt: time.Now().UTC(), BaseGeneration: "another"}
		return l
	})
	rewriteKeepingStat(t, f.files[0].sourcePath, string(checkContent(5000, 64)))
	f.verifyStored(t, false)
	reused, err := f.check(t.Context(), t, f.store.writer(t, f.id, -1), f.journal, true)
	if err != nil || !slices.Equal(reused, []bool{false, true}) {
		t.Fatal(reused, err)
	}
	last := func(i int) (line journalEntryLine) {
		data, err := os.ReadFile(f.journal)
		if err != nil {
			t.Fatal(err)
		}
		for raw := range strings.SplitSeq(strings.TrimSpace(string(data)), "\n") {
			var l journalEntryLine
			if err := json.Unmarshal([]byte(raw), &l); err == nil && l.SourcePath == f.entries[i].SourcePath {
				line = l
			}
		}
		return line
	}
	if l := last(0); l.StoreProof != nil || l.Verification != nil {
		t.Errorf("changed source: %+v", l)
	}
	if l := last(1); l.StoreProof == nil || l.Verification == nil {
		t.Errorf("unchanged source: %+v", l)
	}
	j, _, err := openAppendOnlyForTest(t, f.journal, "check", 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if err := j.Record(f.entries[1]); err != nil {
		t.Fatal(err)
	}
	j.Abandon()
	if l := last(1); l.StoreProof != nil || l.Verification != nil {
		t.Errorf("uploaded again: %+v", l)
	}
}

// A verdict belongs to one entry, also when another one names the same object.
func TestResumeCheckSharedObject(t *testing.T) {
	const n = 40
	var shared string
	f := newCheckFixture(t, n, 64, func(i int, e SnapshotFile, data []byte) any {
		l := ordinaryLine(i, e, data).(journalEntryLine)
		switch i {
		case 5:
			shared = e.BackupPath
		case 6: // other content than the object of entry 5 holds
			l.BackupPath = shared
		}
		return l
	})
	reused, err := f.check(t.Context(), t, f.store.writer(t, f.id, -1), f.journal, true)
	if err != nil {
		t.Fatal(err)
	}
	for i, r := range reused {
		if r != (i != 6) {
			t.Errorf("file %d reused=%v", i, r)
		}
	}
}

// A power loss tears the last line. Records before it are dropped, but the
// proof of an ordinary upload is checked against the store anyway.
func TestOrdinaryProofSurvivesTornTail(t *testing.T) {
	f := newCheckFixture(t, 3, 64, ordinaryLine)
	w, err := os.OpenFile(f.journal, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.WriteString(`{"sourcePath":"to`); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	reused, err := f.check(t.Context(), t, f.store.writer(t, f.id, -1), f.journal, true)
	if err != nil || countReused(reused) != 3 || f.store.heads != 3 || f.store.gets != 0 {
		t.Fatalf("reused %v, HEAD %d, reads %d: %v", reused, f.store.heads, f.store.gets, err)
	}
}

func TestResumeCheckSessionEnds(t *testing.T) {
	const n = 500
	f := newCheckFixture(t, n, 64, nil)
	f.store.delay = time.Millisecond
	f.store.endAfter = 150
	from := journalSize(t, f.journal)
	_, err := f.check(t.Context(), t, f.store.writer(t, f.id, -1), f.journal, true)
	if !errors.Is(err, providers.ErrStorageSessionUnavailable) {
		t.Fatalf("the session ended, got %v", err)
	}
	// What was proved before the end is kept, without a gap.
	written := writtenKeys(t, f.journal, from)
	if len(written) < 100 || len(written) > 250 {
		t.Fatalf("%d results kept", len(written))
	}
	for i, key := range written {
		if key != f.files[i].sourcePath {
			t.Fatalf("result %d belongs to %s", i, key)
		}
	}
	f.store.ended, f.store.endAfter, f.store.gets = false, 0, 0
	reused, err := f.check(t.Context(), t, f.store.writer(t, f.id, -1), f.journal, true)
	if err != nil || countReused(reused) != n || f.store.gets != n-len(written) {
		t.Fatalf("next job reused %d after %d reads: %v", countReused(reused), f.store.gets, err)
	}
}

// The session can also be gone when the proofs are asked about. No entry has
// failed then, and nothing may be read, reused or recorded.
func TestResumeCheckSessionEndsAtHead(t *testing.T) {
	f := newCheckFixture(t, 50, 64, ordinaryLine)
	f.store.ended = true
	from := journalSize(t, f.journal)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	reused, err := f.check(ctx, t, f.store.writer(t, f.id, -1), f.journal, true)
	if !errors.Is(err, providers.ErrStorageSessionUnavailable) || countReused(reused) != 0 || f.store.gets != 0 || journalSize(t, f.journal) != from {
		t.Fatalf("reused %d after %d reads: %v", countReused(reused), f.store.gets, err)
	}
}

func TestResumeCheckStops(t *testing.T) {
	const n = 500
	f := newCheckFixture(t, n, 64, nil)
	f.store.delay = 2 * time.Millisecond
	ctx, cancel := context.WithCancel(t.Context())
	var reads atomic.Int32
	f.store.onGet = func(string) {
		if reads.Add(1) == 100 {
			cancel()
		}
	}
	from := journalSize(t, f.journal)
	started := time.Now()
	if _, err := f.check(ctx, t, f.store.writer(t, f.id, -1), f.journal, true); !errors.Is(err, errBackupStopped) && !errors.Is(err, context.Canceled) {
		t.Fatalf("stopped pass returned %v", err)
	}
	if took := time.Since(started); took > 5*time.Second {
		t.Errorf("the stop took %s", took)
	}
	for i, key := range writtenKeys(t, f.journal, from) {
		if key != f.files[i].sourcePath {
			t.Fatalf("result %d belongs to %s", i, key)
		}
	}
}

type stoppingSource struct {
	io.Reader
	stop func()
}

func (s stoppingSource) Read(b []byte) (int, error) {
	s.stop()
	return s.Reader.Read(b)
}

func (stoppingSource) Close() error { return nil }

// A stop in the middle of a source file ends the read and is not a verdict on
// the file: an unreadable source loses its records.
func TestResumeCheckStopIsNoReadError(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	endless := io.MultiReader(strings.NewReader("abc"), neverEnding{})
	v := &resumeVerifier{openSource: func(string) (io.ReadCloser, error) { return stoppingSource{endless, cancel}, nil }}
	c := &resumeChecks{v: v, ctx: ctx}
	task := &checkTask{result: &checkResult{}, hash: true}
	if c.check(task) || task.result.source != sourceNotRead || task.result.err != nil {
		t.Fatalf("a stopped read gave %+v", task.result)
	}
}

type neverEnding struct{}

func (neverEnding) Read(b []byte) (int, error) { return len(b), nil }

// The same bytes on the way out: an ordinary run records what the store said.
func TestOrdinaryUploadRecordsStoreProof(t *testing.T) {
	store := newCheckStore()
	p := store.writer(t, checkFixtureID, -1)
	dir := t.TempDir()
	journal := filepath.Join(dir, "journal")
	j, _, err := createFreshJournalWithID(testJournalPath(t, journal), "check", checkFixtureID)
	if err != nil {
		t.Fatal(err)
	}
	f := &checkFixture{dir: dir, journal: journal, id: checkFixtureID, store: store}
	for i, name := range []string{"a", "b", "fresh"} {
		src := settledFile(t, dir, name, "content "+name)
		info, err := os.Stat(src)
		if err != nil {
			t.Fatal(err)
		}
		mod := info.ModTime()
		if name == "fresh" {
			mod = time.Now()
			if err := os.Chtimes(src, mod, mod); err != nil {
				t.Fatal(err)
			}
		}
		file := backupFile{sourcePath: src, snapshotPath: "path_0/" + name, size: info.Size(), modTime: mod}
		key := snapshotRootDir + "/" + checkFixtureID + "/files/path_0/" + name + ".gz"
		out := (&fileUploader{provider: p, sourceLiveness: func(string) error { return nil }}).upload(t.Context(), fileUploadTask{file, key})
		if !out.committed() {
			t.Fatalf("upload %d: %+v", i, out)
		}
		entry := SnapshotFile{SourcePath: src, BackupPath: key, Size: out.stored.Size, ModTime: mod, Checksum: out.stored.SHA256}
		if err := out.stored.record(j, entry); err != nil {
			t.Fatal(err)
		}
		if len(j.verifications) != 0 {
			t.Error("an ordinary proof is not a record")
		}
		f.files = append(f.files, file)
	}
	j.header.VerifyStoredEntries = true
	if err := j.rewriteHeader(); err != nil {
		t.Fatal(err)
	}
	j.Abandon()
	if store.headCalls != 1 || store.puts != 3 {
		t.Errorf("first run: %d HEAD, %d PUT", store.headCalls, store.puts)
	}
	store.heads, store.gets = 0, 0
	reused, err := f.check(t.Context(), t, store.writer(t, checkFixtureID, -1), journal, true)
	if err != nil || countReused(reused) != 3 || store.heads != 3 || store.gets != 0 {
		t.Fatalf("reused %v, HEAD %d, reads %d: %v", reused, store.heads, store.gets, err)
	}
}

// The server refills a session's object budget at 100 to 500 a second. The check
// pass stays below by its own pace, and does not keep running into the limit
// when it is the low one.
func TestResumeCheckStaysBelowServerRate(t *testing.T) {
	for _, tc := range []struct {
		rate    float64
		refused int
	}{{500, 0}, {100, 1}} {
		t.Run(fmt.Sprint(tc.rate), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				const n = 3000
				f := newCheckFixture(t, n, 16, nil)
				f.store.delay = 15 * time.Millisecond
				f.store.rate, f.store.burst = tc.rate, 1000
				started := time.Now()
				reused, err := f.check(t.Context(), t, f.store.writer(t, f.id, 600), f.journal, true)
				if err != nil || countReused(reused) != n {
					t.Fatalf("reused %d: %v", countReused(reused), err)
				}
				took := time.Since(started)
				t.Logf("%.0f files per second, %d refused", n/took.Seconds(), f.store.throttled)
				if f.store.throttled > tc.refused {
					t.Errorf("the server refused %d calls", f.store.throttled)
				}
				if limit := time.Duration(n/(tc.rate*0.8)) * time.Second; took > limit {
					t.Errorf("took %s, want at most %s", took, limit)
				}
			})
		})
	}
}

// A receipt means the store confirmed the bytes and will say so again by HEAD.
// A session stops asking a store that does neither.
func TestStoreProofOfOrdinaryUploads(t *testing.T) {
	const n = 8
	for _, tc := range []struct {
		name            string
		wrongETags      int // the first uploads whose ETag is no MD5
		head            string
		receipts, heads int
	}{
		{name: "confirmed", receipts: n, heads: 1},
		{name: "two other ETags", wrongETags: 2, receipts: n - 2, heads: 1},
		{name: "other ETags", wrongETags: 3},
		// Every unanswered HEAD is asked once more.
		{name: "HEAD has no answer", head: "forbidden", heads: 6},
		{name: "HEAD finds nothing", head: "not_found", heads: 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				store := newCheckStore()
				if tc.head != "" {
					store.headFault = func(string) string { return tc.head }
				}
				p := store.writer(t, checkFixtureID, -1)
				receipts := 0
				for i := range n {
					data := checkContent(i, 64)
					src := createTempFile(t, t.TempDir(), "src", string(data))
					key := fmt.Sprintf("snapshots/%s/files/%d", checkFixtureID, i)
					if i < tc.wrongETags {
						store.etags[key] = "5d41402abc4b2a76b9719d911017c592-1"
					}
					ctx := p.WithUploadEvidence(t.Context(), func(tier, digest string) {
						receipts++
						if want := md5Proof(data); tier != want.Tier || digest != want.Digest {
							t.Errorf("upload %d: receipt %s %s", i, tier, digest)
						}
					})
					if d, err := p.UploadWithDigest(ctx, src, key); err != nil || d != digestBytes(data) {
						t.Fatalf("upload %d: %v", i, err)
					}
				}
				if receipts != tc.receipts || store.headCalls != tc.heads || store.puts != n {
					t.Errorf("%d receipts, %d HEAD, %d PUT", receipts, store.headCalls, store.puts)
				}
			})
		})
	}
}
