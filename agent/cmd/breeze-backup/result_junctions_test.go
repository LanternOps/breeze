package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/systemstate"
	"github.com/breeze-rmm/agent/internal/backup/vss"
	"github.com/breeze-rmm/agent/internal/backupipc"
)

// jobWithJunctions is an attested run whose junction list alone is over the
// server's limit for a result.
func jobWithJunctions(t *testing.T) *backup.BackupJob {
	t.Helper()
	junctions := make([]backup.SnapshotJunction, 40_000)
	for i := range junctions {
		junctions[i] = backup.SnapshotJunction{
			SourcePath: fmt.Sprintf(`C:\work\project-%05d\node_modules\package`, i),
			Target:     fmt.Sprintf(`C:\work\store\package-%05d`, i),
			ModTime:    time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC),
		}
	}
	job := &backup.BackupJob{
		ID: "job-1", Status: "completed", FilesBackedUp: 1,
		Snapshot: &backup.Snapshot{
			ID: "snap-1", Files: []backup.SnapshotFile{{SourcePath: `C:\work\a.txt`, SDIndex: 1}},
			Junctions: junctions, SecurityDescriptors: []string{"AQAEgA=="},
		},
		Attestation: &backup.AttestationEnvelope{Statement: `{"v":1}`},
	}
	if list, err := json.Marshal(junctions); err != nil || len(list) <= serverResultBudget {
		t.Fatalf("the junction list must be over the result budget: %d bytes, err %v", len(list), err)
	}
	return job
}

func TestRunResultLeavesJunctionsToTheManifest(t *testing.T) {
	start := time.Date(2026, 12, 16, 1, 2, 3, 0, time.UTC)
	for _, tc := range []struct {
		name  string
		setup func(*backup.BackupJob)
		build func(*backup.BackupJob) backupipc.BackupCommandResult
	}{
		{"ordinary run", nil, func(job *backup.BackupJob) backupipc.BackupCommandResult {
			built := (runBuilder{}).finishBackupRun(job, nil, nil)
			if built.notes != "" {
				t.Errorf("the result was degraded: %s", built.notes)
			}
			return built.result
		}},
		{"failed run", nil, func(job *backup.BackupJob) backupipc.BackupCommandResult {
			return (runBuilder{}).finishBackupRun(job, errors.New("partial"), nil).result
		}},
		{"spilled file list", nil, func(job *backup.BackupJob) backupipc.BackupCommandResult {
			return (runBuilder{}).buildBackupRunResult(job, nil, summaryIndex{true}).result
		}},
		{"run that fits in one part", func(job *backup.BackupJob) {
			job.SeedResult = &backup.SeedResult{Block: &backup.SeedBlock{Ordinal: 1}, Fit: true}
		}, func(job *backup.BackupJob) backupipc.BackupCommandResult {
			return (runBuilder{}).finishBackupRun(job, nil, nil).result
		}},
		{"part of a larger backup", func(job *backup.BackupJob) {
			job.Snapshot.CoverageKind = "seed_checkpoint"
			job.SeedResult = &backup.SeedResult{Block: &backup.SeedBlock{Ordinal: 1}, StopReason: "calls",
				Coverage: &backup.SeedCoverage{CaptureStartedAt: start, CaptureEndedAt: start.Add(time.Second)}}
		}, func(job *backup.BackupJob) backupipc.BackupCommandResult {
			return (runBuilder{}).finishBackupRun(job, nil, nil).result
		}},
		// The builder strips the job first. These two must also hold alone.
		{"run summary", nil, func(job *backup.BackupJob) backupipc.BackupCommandResult {
			return marshalRunSummary(job, nil)
		}},
		{"part summary", func(job *backup.BackupJob) {
			job.SeedResult = &backup.SeedResult{Block: &backup.SeedBlock{Ordinal: 1}, Fit: true}
		}, func(job *backup.BackupJob) backupipc.BackupCommandResult {
			return marshalSliceSummary(job, nil)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			job := jobWithJunctions(t)
			if tc.setup != nil {
				tc.setup(job)
			}
			snapshot := job.Snapshot
			manifestBefore, err := json.Marshal(snapshot)
			if err != nil {
				t.Fatal(err)
			}

			result := tc.build(job)

			if exceededLimit(result).fired() {
				t.Errorf("result of %d bytes is over a delivery limit", len(result.Stdout))
			}
			var body struct {
				Attestation *backup.AttestationEnvelope
				Snapshot    map[string]json.RawMessage
				Warning     string
			}
			if err := json.Unmarshal([]byte(result.Stdout), &body); err != nil {
				t.Fatal(err)
			}
			if body.Attestation == nil || body.Attestation.Statement != `{"v":1}` {
				t.Errorf("attestation lost, warning %q", body.Warning)
			}
			if string(body.Snapshot["id"]) != `"snap-1"` {
				t.Errorf("snapshot id = %s", body.Snapshot["id"])
			}
			for _, key := range []string{"junctions", "securityDescriptors"} {
				if _, present := body.Snapshot[key]; present {
					t.Errorf("the result still carries %s", key)
				}
			}
			// The caller's job is the manifest source and must be untouched.
			manifestAfter, err := json.Marshal(job.Snapshot)
			if err != nil {
				t.Fatal(err)
			}
			if job.Snapshot != snapshot || len(job.Snapshot.Junctions) != 40_000 || string(manifestAfter) != string(manifestBefore) {
				t.Error("building the result changed the manifest source")
			}
		})
	}
}

// Either table alone must be left out, and a job with neither is not copied.
func TestWithoutManifestTables(t *testing.T) {
	for _, snap := range []*backup.Snapshot{
		{Junctions: []backup.SnapshotJunction{{}}},
		{SecurityDescriptors: []string{"AQAEgA=="}},
	} {
		job := &backup.BackupJob{Snapshot: snap}
		if got := withoutManifestTables(job); got == job || got.Snapshot.Junctions != nil || got.Snapshot.SecurityDescriptors != nil {
			t.Errorf("tables kept: %+v", got.Snapshot)
		}
	}
	for _, job := range []*backup.BackupJob{nil, {}, {Snapshot: &backup.Snapshot{}}} {
		if withoutManifestTables(job) != job {
			t.Error("a job without the tables must be returned as is")
		}
	}
}

const nextBackupFull = "the next backup will be a full backup"

func TestRunResultSaysWhenTheNextBackupIsFull(t *testing.T) {
	big := strings.Repeat("x", serverResultBudget)
	for _, tc := range []struct {
		name, note string
		setup      func(*backup.BackupJob)
		kept       bool
	}{
		{"file list dropped, attestation kept", "snapshot file index dropped", func(job *backup.BackupJob) {
			job.Snapshot.Files = []backup.SnapshotFile{{SourcePath: big}}
		}, true},
		{"other detail dropped, attestation kept", "vssMetadata dropped", func(job *backup.BackupJob) {
			job.VSSMetadata = &vss.VSSMetadata{UnprotectedVolumes: []string{big}}
		}, true},
		{"attestation dropped with a manifest it names", "attestation dropped (it names systemStateManifest)", func(job *backup.BackupJob) {
			job.SystemStateManifest = &systemstate.SystemStateManifest{Platform: big}
		}, false},
		{"attestation dropped as a bulk field", "attestation dropped (bulk field)", func(job *backup.BackupJob) {
			job.Attestation.Statement = strings.Repeat("s", bulkFieldThreshold)
			job.Snapshot.IncompleteFilePaths = []string{big}
		}, false},
		{"scalars only", "summary scalars only", func(job *backup.BackupJob) {
			job.Snapshot.IncompleteFilePaths = []string{big}
		}, false},
		{"minimal status", "minimal terminal status", func(job *backup.BackupJob) {
			job.Snapshot.BaseSnapshotID = big
		}, false},
	} {
		// The run's own warning at its cap must not push the note out.
		for _, own := range []string{"", strings.Repeat("w", 2*maxResultTextBytes)} {
			t.Run(fmt.Sprintf("%s/%d", tc.name, len(own)), func(t *testing.T) {
				job := &backup.BackupJob{ID: "job-1", Status: "completed", Warning: own,
					Snapshot:    &backup.Snapshot{ID: "snap-1"},
					Attestation: &backup.AttestationEnvelope{Statement: `{"v":1}`}}
				tc.setup(job)
				built := (runBuilder{}).finishBackupRun(job, nil, nil)
				if !strings.Contains(built.notes, tc.note) {
					t.Fatalf("wrong tier, notes %q", built.notes)
				}
				if exceededLimit(built.result).fired() {
					t.Error("over a delivery limit")
				}
				var body struct {
					Attestation json.RawMessage
					Warning     string
				}
				if err := json.Unmarshal([]byte(built.result.Stdout), &body); err != nil {
					t.Fatal(err)
				}
				if (body.Attestation != nil) != tc.kept {
					t.Fatalf("attestation present = %t", body.Attestation != nil)
				}
				want := 1
				if tc.kept {
					want = 0
				}
				_, notes := splitResultWarning(body.Warning)
				if got := strings.Count(notes, nextBackupFull); got != want {
					t.Errorf("%d notes about a full backup, want %d: %q", got, want, notes)
				}
				if !tc.kept && !strings.Contains(notes, "verification data of this one did not fit: the result exceeded the "+limitServerResult.describe()) {
					t.Errorf("the note does not give the reason: %q", notes)
				}
				if len(body.Warning) > maxResultTextBytes || strings.Contains(notes, "bytes truncated") {
					t.Errorf("notes do not fit their budget: %d byte warning", len(body.Warning))
				}
			})
		}
	}
}

// Without an attestation there was nothing to lose, and SQL Server and
// Hyper-V backups never build on an earlier snapshot.
func TestResultWithoutABaseToLoseSaysNothingAboutFullBackups(t *testing.T) {
	padding := strings.Repeat("x", serverResultBudget)
	for name, fields := range map[string]string{
		"no attestation": ``,
		"database":       `"backupType":"database","attestation":{"statement":"{}"},`,
		"application":    `"backupType":"application","attestation":{"statement":"{}"},`,
	} {
		raw := ok(`{` + fields + `"status":"completed","snapshot":{"id":"snap-1","detail":"` + padding + `"}}`)
		fitted, notes := fitBackupResultForDelivery(raw)
		if !strings.Contains(notes, "summary scalars only") || strings.Contains(fitted.Stdout, `"attestation":`) {
			t.Fatalf("%s: wrong tier, notes %q", name, notes)
		}
		if strings.Contains(fitted.Stdout, nextBackupFull) {
			t.Errorf("%s: %s", name, fitted.Stdout)
		}
	}
}

// A part of a larger backup is not followed by a full backup: the server
// discards a part it cannot verify and the device makes that part again.
func TestPartWithoutItsAttestationIsMadeAgain(t *testing.T) {
	padding := strings.Repeat("x", serverResultBudget)
	for _, kind := range []string{"seed_checkpoint", "selection_complete"} {
		raw := ok(`{"seedCoverageKind":"` + kind + `","attestation":{"statement":"{}"},"snapshot":{"id":"snap-1","detail":"` + padding + `"}}`)
		fitted, notes := fitBackupResultForDelivery(raw)
		if !strings.Contains(notes, "summary scalars only") || strings.Contains(fitted.Stdout, `"attestation":`) {
			t.Fatalf("%s: wrong tier, notes %q", kind, notes)
		}
		if strings.Contains(fitted.Stdout, nextBackupFull) ||
			strings.Count(fitted.Stdout, "this part of the backup will be made again, because its verification data did not fit: the result exceeded the ") != 1 {
			t.Errorf("%s: %s", kind, fitted.Stdout)
		}
	}
}
