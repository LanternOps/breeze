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
	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/logging"
)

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
	for _, tc := range []struct {
		name   string
		job    *backup.BackupJob
		err    error
		digest string
	}{
		{"nil-job", nil, errors.New("failed"), "74923fd585a365aaf9bd80987fa4fbaa4d4eac9bbcb989647f62a93f9fc38253"},
		{"nil-snapshot", &backup.BackupJob{}, nil, "abb33d25bb65bb43f80756399b36cd403e553651f6eeb6a52170cce6fa282772"},
		{"nil-files", &backup.BackupJob{Snapshot: &backup.Snapshot{}}, nil, "acdec1a86663e3273d0607ded109840086f7db4a688f39589cd286d3a088bd28"},
		{"empty", &backup.BackupJob{Snapshot: &backup.Snapshot{Files: []backup.SnapshotFile{}}}, nil, "c60dd7014b65d2cddee5419b2bffd3d8cb93b7a17f487b781a319a3b66165f69"},
		{"one", one("file"), nil, "a3222eeb782a8c130e50a599f0d8469001f66f529064bd5a63ea02f656059dd8"},
		{"under", sizedRunJob(serverResultBudget - 1), nil, "01dfd1402d8fbead1721111a2a949e9eaabab6061d0f429dd080cab6cb44570d"},
		{"exact", sizedRunJob(serverResultBudget), nil, "ce4b1bb6adb04d979278ec2793fa2f3055dcea2950ad62a84730e050168a3ab1"},
		{"over", sizedRunJob(serverResultBudget + 1), nil, "7bd665670891d3f491b177c14209f4e348ce161fd37c996ac7a777d5da867755"},
		{"far", sizedRunJob(serverResultBudget * 2), nil, "7bd665670891d3f491b177c14209f4e348ce161fd37c996ac7a777d5da867755"},
		{"stderr", one("file"), errors.New(strings.Repeat("e", maxResultTextBytes+100)), "692146abb9612868a31ddd5c2e97d42c17ee5865d2e48c061c029113ed7d59f5"},
		{"partial", warning, errors.New(strings.Repeat("e", maxResultTextBytes+100)), "e8b12d342c5ba9385f6b4449fe39e8c8a136b672f9e7ab7c5a34bdc2a4c88f8a"},
		{"warning", warning, nil, "a107d5abb9e69233080abca58c902f61a06f76f7d963e39d05086d81394fc8c3"},
		{"descriptors", descriptors, nil, "a3222eeb782a8c130e50a599f0d8469001f66f529064bd5a63ea02f656059dd8"},
		{"escaped", one("<>&\u2028"), nil, "50f6da4795fc55debdcee81f55176adff0ca67a1e91ead0e653d100f408b1ef5"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			built := (runBuilder{}).finishBackupRun(tc.job, tc.err, nil)
			result, notes, limit := built.result, built.notes, built.limit
			// Pin every byte without checking multi-megabyte fixtures into source.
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
	for _, tier := range []int{2, 3, 4} {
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
				Snapshot   map[string]json.RawMessage
				Warning    string
				SnapshotID string
			}
			if err := json.Unmarshal([]byte(b.result.Stdout), &body); err != nil {
				t.Fatal(err)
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
