package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/vss"
	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/logging"
)

// marshalBackupRunResult returns the already-bounded result for diagnostic tests.
func marshalBackupRunResult(job *backup.BackupJob, err error) backupipc.BackupCommandResult {
	return runBuilder{}.finishBackupRun(job, err, nil).result
}

// Keep the pre-H0 whole-job marshal as a test-only allocation and byte oracle.
func legacyRunResult(job *backup.BackupJob, err error) backupipc.BackupCommandResult {
	job = withoutSecurityDescriptorTable(job)
	if err == nil {
		return marshalResult(job, nil)
	}
	result := fail(err.Error())
	if job != nil {
		if data, merr := json.Marshal(job); merr == nil {
			result.Stdout = string(data)
		}
	}
	return result
}

func sizedRunJob(size int) *backup.BackupJob {
	job := &backup.BackupJob{Snapshot: &backup.Snapshot{ID: "snap", Files: make([]backup.SnapshotFile, 1)}}
	job.Snapshot.Files[0].SourcePath = strings.Repeat("x", size-len(legacyRunResult(job, nil).Stdout))
	return job
}

func TestRunResultGolden(t *testing.T) {
	one := func(path string) *backup.BackupJob {
		return &backup.BackupJob{Snapshot: &backup.Snapshot{ID: "snap", Files: []backup.SnapshotFile{{SourcePath: path}}}}
	}
	warning := sizedRunJob(serverResultBudget + 1)
	warning.Warning = strings.Repeat("w", maxResultTextBytes-1)
	descriptors := one("file")
	descriptors.Snapshot.SecurityDescriptors = []string{"secret"}
	// Only top-level containers trigger tier 2b. Nested junctions reach tier 3.
	bulk := sizedRunJob(serverResultBudget + 1)
	bulk.VSSMetadata = &vss.VSSMetadata{UnprotectedVolumes: []string{strings.Repeat("v", serverResultBudget)}}
	scalars := one("file")
	scalars.Snapshot.Junctions = []backup.SnapshotJunction{{SourcePath: strings.Repeat("j", serverResultBudget)}}
	minimal := one("file")
	minimal.Snapshot.BaseSnapshotID = strings.Repeat("b", serverResultBudget)
	const id = "cmd-1"
	for _, tc := range []struct {
		name, commandID string
		job             *backup.BackupJob
		err             error
		digest          string
	}{
		{"nil-job", id, nil, errors.New("failed"), "74923fd585a365aaf9bd80987fa4fbaa4d4eac9bbcb989647f62a93f9fc38253"},
		{"nil-snapshot", id, &backup.BackupJob{}, nil, "abb33d25bb65bb43f80756399b36cd403e553651f6eeb6a52170cce6fa282772"},
		{"nil-files", id, &backup.BackupJob{Snapshot: &backup.Snapshot{}}, nil, "acdec1a86663e3273d0607ded109840086f7db4a688f39589cd286d3a088bd28"},
		{"empty", id, &backup.BackupJob{Snapshot: &backup.Snapshot{Files: []backup.SnapshotFile{}}}, nil, "c60dd7014b65d2cddee5419b2bffd3d8cb93b7a17f487b781a319a3b66165f69"},
		{"one", id, one("file"), nil, "a3222eeb782a8c130e50a599f0d8469001f66f529064bd5a63ea02f656059dd8"},
		{"under", id, sizedRunJob(serverResultBudget - 1), nil, "01dfd1402d8fbead1721111a2a949e9eaabab6061d0f429dd080cab6cb44570d"},
		{"exact", id, sizedRunJob(serverResultBudget), nil, "ce4b1bb6adb04d979278ec2793fa2f3055dcea2950ad62a84730e050168a3ab1"},
		{"over", id, sizedRunJob(serverResultBudget + 1), nil, "7bd665670891d3f491b177c14209f4e348ce161fd37c996ac7a777d5da867755"},
		{"far", id, sizedRunJob(serverResultBudget * 2), nil, "7bd665670891d3f491b177c14209f4e348ce161fd37c996ac7a777d5da867755"},
		{"stderr", id, one("file"), errors.New(strings.Repeat("e", maxResultTextBytes+100)), "692146abb9612868a31ddd5c2e97d42c17ee5865d2e48c061c029113ed7d59f5"},
		{"partial", id, warning, errors.New(strings.Repeat("e", maxResultTextBytes+100)), "e8b12d342c5ba9385f6b4449fe39e8c8a136b672f9e7ab7c5a34bdc2a4c88f8a"},
		{"warning", id, warning, nil, "a107d5abb9e69233080abca58c902f61a06f76f7d963e39d05086d81394fc8c3"},
		{"descriptors", id, descriptors, nil, "a3222eeb782a8c130e50a599f0d8469001f66f529064bd5a63ea02f656059dd8"},
		{"escaped", id, one("<>&\u2028"), nil, "50f6da4795fc55debdcee81f55176adff0ca67a1e91ead0e653d100f408b1ef5"},
		{"tier-2b", id, bulk, nil, "ac074e7cefd69582831d860e7dd175ed34ab87380b798e8e17817819b1164a2f"},
		{"tier-3", id, scalars, nil, "5369ecabde80e82157d23c895f8965225b992419b00bb11fa9011a065de979a1"},
		{"tier-4", id, minimal, nil, "0173e8bdc45399c22a52f1abb617ea446111907782ef3376d6e07637df30183f"},
		{"failed-nil-snapshot", id, &backup.BackupJob{Status: "failed"}, errors.New("failed"), "da1cf64afc2bfa3db913fd35db4212e42f9d7d3c8194eb30dedc7e6ff8017d83"},
		{"ipc-command-id", strings.Repeat("i", resultPayloadBudget), one("file"), nil, "943c74bbfb6b36229fb2a072ef7f8c7046434f1cd57cf0c5948f99248dee6045"},
		{"ipc-stderr", id, one("file"), errors.New(strings.Repeat("e", (16<<20)+1)), "7427a336aa3a80dda42db8ce4869bd625676dc31f81dca00f3b00758d53ea2c2"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := legacyRunResult(tc.job, tc.err)
			raw.CommandID = tc.commandID
			want, wantNotes, wantLimit := fitBackupResultForCommand("backup_run", raw)
			built := (runBuilder{commandID: tc.commandID}).finishBackupRun(tc.job, tc.err, nil)
			result, notes, limit := built.result, built.notes, built.limit
			if result != want {
				t.Errorf("legacy result mismatch (equal fields: commandID=%t success=%t stdout=%t stderr=%t duration=%t)",
					result.CommandID == want.CommandID, result.Success == want.Success,
					result.Stdout == want.Stdout, result.Stderr == want.Stderr, result.DurationMs == want.DurationMs)
			}
			if notes != wantNotes || limit != wantLimit {
				t.Errorf("got notes %q limit %+v, legacy notes %q limit %+v", notes, limit, wantNotes, wantLimit)
			}
			// Keep the original digest format. The oracle also covers command ID and duration.
			hash := sha256.New()
			if _, err := fmt.Fprintf(hash, "%t\x00%s\x00%s\x00%s\x00%#v", result.Success, result.Stdout, result.Stderr, notes, limit); err != nil {
				t.Fatal(err)
			}
			if got := fmt.Sprintf("%x", hash.Sum(nil)); got != tc.digest {
				t.Errorf("digest %s", got)
			}
		})
	}
}

// Measure total allocation, including transient encoding buffers, for the
// same job on both paths. Construct the file list outside the measurement.
func TestRunResultAllocation(t *testing.T) {
	files := make([]backup.SnapshotFile, 200_000)
	for i := range files {
		files[i].SourcePath = "documents/example.txt"
	}
	job := &backup.BackupJob{Snapshot: &backup.Snapshot{Files: files}}
	measure := func(f func() backupipc.BackupCommandResult) (backupipc.BackupCommandResult, uint64) {
		runtime.GC()
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		r := f()
		runtime.ReadMemStats(&after)
		return r, after.TotalAlloc - before.TotalAlloc
	}
	want, old := measure(func() backupipc.BackupCommandResult {
		r, _, _ := fitBackupResultForCommand("backup_run", legacyRunResult(job, nil))
		return r
	})
	got, current := measure(func() backupipc.BackupCommandResult { return (runBuilder{}).finishBackupRun(job, nil, nil).result })
	t.Logf("allocated %d bytes, legacy %d", current, old)
	if got != want || current >= old/4 {
		t.Fatal("expected identical result with under a quarter of legacy allocations")
	}
}

func TestRunResultVaultTierFour(t *testing.T) {
	id := strings.Repeat("s", serverResultBudget+1)
	job := &backup.BackupJob{Snapshot: &backup.Snapshot{ID: id}}
	started := make(chan string, 1)
	built := (runBuilder{}).finishBackupRun(job, nil, func(id string) { started <- id })
	result, notes := built.result, built.notes
	if !result.Success || !strings.Contains(notes, "minimal terminal status") {
		t.Fatal(notes)
	}

	select {
	case got := <-started:
		if got != id {
			t.Errorf("vault received %d bytes, want original %d-byte id", len(got), len(id))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("vault sync did not start")
	}
}

type summaryIndex struct{ spilled bool }

func (s summaryIndex) Spilled() bool           { return s.spilled }
func (summaryIndex) Len() int                  { return 200000 }
func (summaryIndex) EncodedLen() int64         { return serverResultBudget * 2 }
func (summaryIndex) WriteJSON(io.Writer) error { panic("unexpected full file list") }

func TestRunResultPartial(t *testing.T) {
	job := &backup.BackupJob{Snapshot: &backup.Snapshot{ID: "snap"}}
	built := (runBuilder{}).buildBackupRunResult(job, errors.New("partial"), summaryIndex{})
	if built.result.Success || built.result.Stderr != "partial" || !strings.Contains(built.result.Stdout, `"files":[]`) || !strings.Contains(built.notes, "200000 entries") {
		t.Fatalf("partial result: %+v", built)
	}
}

func TestRunResultSpilled(t *testing.T) {
	const note = "snapshot file index not sent with the result (200000 entries): the result exceeded the in-memory file list bound; the server reads it from the snapshot manifest"
	pattern := regexp.MustCompile(`snapshot file index (?:omitted|not sent with the result) \((\d{1,15}) entries\): the result exceeded the [^;,]{0,128}(?:, so per-file restore browsing is unavailable for this snapshot|; the server reads it from the snapshot manifest)`)
	for _, tier := range []int{1, 2, 3, 4} {
		t.Run(fmt.Sprint(tier), func(t *testing.T) {
			snap := &backup.Snapshot{ID: "snap"}
			if tier == 3 {
				snap.Junctions = []backup.SnapshotJunction{{SourcePath: strings.Repeat("x", serverResultBudget)}}
			}
			if tier == 4 {
				snap.BaseSnapshotID = strings.Repeat("x", serverResultBudget)
			}
			job := &backup.BackupJob{Snapshot: snap, Warning: strings.Repeat("w", maxResultTextBytes)}
			b := (runBuilder{}).buildBackupRunResult(job, nil, summaryIndex{true})
			var body struct {
				Metadata   json.RawMessage
				Snapshot   map[string]json.RawMessage
				Warning    string
				SnapshotID string
			}
			if err := json.Unmarshal([]byte(b.result.Stdout), &body); err != nil {
				t.Fatal(err)
			}
			if body.Metadata != nil {
				t.Error("unexpected metadata without a segmented manifest")
			}
			if _, exists := body.Snapshot["files"]; exists || pattern.FindString(body.Warning) != note || !strings.Contains(body.Warning, " || bounded: "+note) {
				t.Error("unexpected files key or missing spill note")
			}
			if tier < 4 && string(body.Snapshot["id"]) != `"snap"` || tier == 4 && body.SnapshotID != "snap" || (tier >= 3) != strings.Contains(b.notes, "summary scalars") {
				t.Errorf("wrong tier: %s", b.notes)
			}
		})
	}
}

// The server must learn from every result that reports a snapshot that its
// manifest is stored in parts, however far the result had to shrink.
func TestRunResultKeepsManifestFormat(t *testing.T) {
	const marker = `{"manifestFormatVersion":4}`
	long := strings.Repeat("x", serverResultBudget)
	for name, tc := range map[string]struct {
		job   backup.BackupJob
		index resultFileIndex
		note  string
	}{
		"fits":                {index: memoryResultIndex{size: 2}},
		"files omitted":       {index: summaryIndex{false}, note: "entries"},
		"spilled":             {index: summaryIndex{true}},
		"bulk fields omitted": {job: backup.BackupJob{VSSMetadata: &vss.VSSMetadata{Warnings: []string{long}}}, index: summaryIndex{true}, note: "vssMetadata"},
		"scalars only":        {job: backup.BackupJob{Snapshot: &backup.Snapshot{Junctions: []backup.SnapshotJunction{{SourcePath: long}}}}, index: summaryIndex{true}, note: "summary scalars"},
	} {
		for _, seed := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/seed=%t", name, seed), func(t *testing.T) {
				job := tc.job
				if job.Snapshot == nil {
					job.Snapshot = &backup.Snapshot{}
				}
				job.Snapshot.ID = "snap"
				job.Metadata = map[string]any{"manifestFormatVersion": 4}
				if seed {
					job.SeedResult = &backup.SeedResult{Fit: true, Block: &backup.SeedBlock{AutoSlice: true}}
				}
				b := (runBuilder{}).buildBackupRunResult(&job, nil, tc.index)
				var body struct {
					Metadata json.RawMessage
					Snapshot struct{ ID string }
				}
				if err := json.Unmarshal([]byte(b.result.Stdout), &body); err != nil {
					t.Fatal(err)
				}
				if string(body.Metadata) != marker || body.Snapshot.ID != "snap" || !strings.Contains(b.notes, tc.note) || (tc.note == "") != (b.notes == "") {
					t.Fatalf("marker %s, snapshot %q, notes %s", body.Metadata, body.Snapshot.ID, b.notes)
				}
			})
		}
	}
	// Tier 3 restores the marker only, never other containers under that key.
	out, ok := reduceToScalars(`{"metadata":{"manifestFormatVersion":3,"other":"x"},"snapshot":{"id":"s"}}`, limitServerResult)
	if !ok || strings.Contains(out, `"metadata":`) {
		t.Fatal(out)
	}
}

func TestRunResultLog(t *testing.T) {
	job := sizedRunJob(serverResultBudget + 1)
	b := (runBuilder{}).finishBackupRun(job, nil, nil)
	var logs bytes.Buffer
	logging.Init("json", "error", &logs)
	defer logging.Init("text", "info", os.Stderr)
	a, c := net.Pipe()
	if err := c.SetReadDeadline(time.Now().Add(30 * time.Second)); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = a.Close(); _ = c.Close() }()
	sent := make(chan error, 1)
	go func() { sent <- sendBackupResultWithBuild(ipc.NewConn(a), "env", "backup_run", b.result, &b) }()
	if _, err := ipc.NewConn(c).Recv(); err != nil {
		t.Fatal(err)
	}
	if err := <-sent; err != nil {
		t.Fatal(err)
	}
	var record struct {
		Degraded, LimitName                          string
		BudgetBytes, LimitBytes, OriginalStdoutBytes int
	}
	if err := json.Unmarshal(logs.Bytes(), &record); err != nil {
		t.Fatalf("missing degradation log: %v", err)
	}
	if record.Degraded != "snapshot file index dropped (1 entries)" || record.LimitName != limitServerResult.name || record.LimitBytes != limitServerResult.cap || record.BudgetBytes != limitServerResult.budget || record.OriginalStdoutBytes != serverResultBudget+1 {
		t.Fatalf("%+v", record)
	}
}

func TestRunResultBadFile(t *testing.T) {
	job := &backup.BackupJob{Snapshot: &backup.Snapshot{Files: []backup.SnapshotFile{{ModTime: time.Date(10000, 1, 1, 0, 0, 0, 0, time.UTC)}}}}
	for _, err := range []error{nil, errors.New("failed")} {
		if got, want := (runBuilder{}).finishBackupRun(job, err, nil).result, legacyRunResult(job, err); got != want {
			t.Errorf("got %+v want %+v", got, want)
		}
	}
}

func TestRunResultSpillNoteCrossesLimit(t *testing.T) {
	job := &backup.BackupJob{Snapshot: &backup.Snapshot{Files: []backup.SnapshotFile{}, Junctions: []backup.SnapshotJunction{{}}}}
	job.Snapshot.Junctions[0].SourcePath = strings.Repeat("x", serverResultBudget-1-len(legacyRunResult(job, nil).Stdout))
	b := (runBuilder{}).buildBackupRunResult(job, nil, summaryIndex{true})
	if b.limit != limitServerResult || strings.Contains(b.result.Stdout, "0 byte ") {
		t.Fatalf("wrong limit %+v", b.limit)
	}
}

func TestRunResultSendKeepsBoundedID(t *testing.T) {
	a, c := net.Pipe()
	if err := c.SetReadDeadline(time.Now().Add(30 * time.Second)); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = a.Close(); _ = c.Close() }()
	raw := ok(strings.Repeat("x", serverResultBudget+1))
	raw.CommandID = strings.Repeat("i", maxLastResortFieldBytes*2)
	sent := make(chan error, 1)
	go func() { sent <- sendBackupResult(ipc.NewConn(a), "env", "backup_run", raw) }()
	env, err := ipc.NewConn(c).Recv()
	if err != nil {
		t.Fatal(err)
	}
	if err := <-sent; err != nil {
		t.Fatal(err)
	}
	var result backupipc.BackupCommandResult
	if err := json.Unmarshal(env.Payload, &result); err != nil {
		t.Fatal(err)
	}
	if want, _ := truncateText(raw.CommandID, maxLastResortFieldBytes); result.CommandID != want {
		t.Fatal("restored unbounded ID")
	}
}
