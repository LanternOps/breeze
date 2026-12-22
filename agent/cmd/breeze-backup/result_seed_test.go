package main

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backupipc"
)

func TestOrdinaryResultBytes(t *testing.T) {
	got := (runBuilder{}).finishBackupRun(&backup.BackupJob{ID: "ordinary", Status: "completed", FilesBackedUp: 1, BytesBackedUp: 9}, nil, nil).result
	const want = `{"id":"ordinary","startedAt":"0001-01-01T00:00:00Z","completedAt":"0001-01-01T00:00:00Z","filesBackedUp":1,"bytesBackedUp":9,"status":"completed"}`
	if !got.Success || got.Stdout != want {
		t.Fatal(got)
	}
}

const checkpointFields = `"seedSeriesId":null,"seedOrdinal":1,"seedBaseEpoch":0,` + checkpointCounters

const checkpointCounters = `"seedCoverageKind":"seed_checkpoint",
"seedCaptureStartedAt":"2026-12-16T01:02:03Z","seedCaptureEndedAt":"2026-12-16T01:02:04Z",
"seedFilesCovered":5,"seedFilesCoveredOnly":4,"seedBytesCovered":50,"seedBytesCoveredCumulative":true,"seedFilesInventoried":9,"seedBytesInventoried":90,
"seedFilesCarried":1,"seedFilesReplaced":2,"seedFilesDroppedByFilter":3,"seedFilesDroppedDeleted":0,
"seedInventoryComplete":false,"seedUnknownSubtrees":2,"seedOutstandingFiles":3,"seedLiveRoots":1,"seedStopReason":"calls",
"status":"partial","filesBackedUp":5,"bytesBackedUp":50`

func checkSeedResult(t *testing.T, result backupipc.BackupCommandResult, fields string) {
	t.Helper()
	var want, got map[string]json.RawMessage
	if json.Unmarshal([]byte("{"+fields+"}"), &want) != nil || json.Unmarshal([]byte(result.Stdout), &got) != nil {
		t.Fatal("invalid JSON")
	}
	for key, v := range want {
		if string(got[key]) != string(v) {
			t.Errorf("%s = %s, want %s", key, got[key], v)
		}
	}
	for key := range got {
		if strings.HasPrefix(key, "seed") && want[key] == nil {
			t.Errorf("unexpected %s", key)
		}
	}
}

func TestSeedResultBoundingTiers(t *testing.T) {
	limit := limitServerResult
	limit.budget = 2048
	// A resumed checkpoint must echo a real series ID and nonzero epoch.
	const fields = `"seedSeriesId":"01234567-1234-4123-8123-123456789012","seedOrdinal":3,"seedBaseEpoch":2,` + checkpointCounters
	padding := strings.Repeat("z", limit.budget)
	for _, tc := range []struct {
		name, stderr, extra, note string
	}{
		{"tier1", strings.Repeat("z", 2*maxResultTextBytes), "", "stderr truncated"},
		{"tier2", "", `,"snapshot":{"id":"checkpoint","files":[{"path":"` + padding + `"}]}`, "snapshot file index dropped"},
		// Below the bulk threshold, so only the scalar reduction can fit it.
		{"tier3", "", `,"detail":["` + padding + `"]`, "result reduced to summary scalars only"},
		{"tier4", "", `,"padding":"` + padding + `"`, "minimal terminal status"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := backupipc.BackupCommandResult{Success: true, Stdout: "{" + fields + tc.extra + "}", Stderr: tc.stderr}
			got, notes, _ := fitBackupResultAgainst(raw, limit)
			if !got.Success || exceededLimitAgainst(got, limit).fired() || (tc.stderr != "" && len(got.Stderr) >= len(tc.stderr)) {
				t.Fatal("expected bounded success")
			}
			if !strings.Contains(notes[strings.LastIndex(notes, ";")+1:], tc.note) {
				t.Fatalf("expected bounded success via %s, got notes %q", tc.name, notes)
			}
			checkSeedResult(t, got, fields)
		})
	}
}

func TestSeedResultTierFour(t *testing.T) {
	for _, extra := range []string{"", `,"seedBytesRemaining":0,"seedCutoffAt":"2026-12-16T01:02:03Z"`} {
		fields := checkpointFields + extra
		raw := backupipc.BackupCommandResult{Success: true, Stdout: "{" + fields + `,"padding":"` + strings.Repeat("z", 4096) + `"}`}
		limit := limitServerResult
		limit.budget = 2048
		got, notes, _ := fitBackupResultAgainst(raw, limit)
		if !got.Success || !strings.Contains(notes, "minimal terminal status") {
			t.Fatal(notes)
		}
		checkSeedResult(t, got, fields)
	}
}

func TestSeedResultCheckpoint(t *testing.T) {
	start := time.Date(2026, 12, 16, 1, 2, 3, 0, time.UTC)
	seed := &backup.SeedResult{Block: &backup.SeedBlock{Ordinal: 1}, StopReason: "calls",
		Coverage:     &backup.SeedCoverage{CaptureStartedAt: start, CaptureEndedAt: start.Add(time.Second)},
		FilesCovered: 5, FilesCoveredOnly: new(int64(4)), BytesCovered: 50, FilesInventoried: 9, BytesInventoried: 90,
		UnknownSubtrees: 2, OutstandingFiles: 3, LiveRoots: 1,
	}
	seed.Outcomes.Carried, seed.Outcomes.Replaced, seed.Outcomes.DroppedByFilter = 1, 2, 3
	job := &backup.BackupJob{Status: "completed", FilesBackedUp: 5, BytesBackedUp: 50, Snapshot: &backup.Snapshot{ID: "checkpoint", CoverageKind: "seed_checkpoint"}, SeedResult: seed}
	got := (runBuilder{}).finishBackupRun(job, nil, nil).result
	if !got.Success || job.Status != "completed" {
		t.Fatal(got)
	}
	checkSeedResult(t, got, checkpointFields)
	job.Snapshot.CoverageKind = "selection_complete"
	if got := (runBuilder{}).finishBackupRun(job, nil, nil).result; got.Success || strings.Contains(got.Stdout, "selection_complete") {
		t.Fatal(got)
	}
}

func TestSeedResultUnpublished(t *testing.T) {
	id := "01234567-1234-4123-8123-123456789012"
	for _, tc := range []struct {
		reason string
		err    error
	}{
		{"disk_full", errors.New("disk_full: root")}, {"base_unavailable", errors.New("base_unavailable: missing")}, {"stop_requested", nil},
	} {
		job := &backup.BackupJob{SeedResult: &backup.SeedResult{Block: &backup.SeedBlock{SeriesID: &id, Ordinal: 3, BaseEpoch: 2}, StopReason: "stop_requested"}}
		got := (runBuilder{}).finishBackupRun(job, tc.err, nil).result
		if got.Success != (tc.err == nil) {
			t.Fatal(got)
		}
		checkSeedResult(t, got, `"seedSeriesId":"`+id+`","seedOrdinal":3,"seedBaseEpoch":2,"seedStopReason":"`+tc.reason+`"`)
	}
}

func TestSeedResultFallbackAndDecline(t *testing.T) {
	seed := &backup.SeedResult{Block: &backup.SeedBlock{Ordinal: 1}, StopReason: "base_unavailable"}
	job := &backup.BackupJob{Status: "completed", Snapshot: &backup.Snapshot{ID: "ordinary"}, SeedResult: seed}
	const echoes = `"seedSeriesId":null,"seedOrdinal":1,"seedBaseEpoch":0,"status":"completed"`
	checkSeedResult(t, (runBuilder{}).finishBackupRun(job, nil, nil).result, echoes+`,"seedStopReason":"base_unavailable"`)
	seed.StopReason = ""
	job.SeedDecline = &backup.SeedDecline{SeedDeclinedReason: "unsupported_destination"}
	checkSeedResult(t, (runBuilder{}).finishBackupRun(job, nil, nil).result, echoes+`,"seedDeclinedReason":"unsupported_destination"`)
}

func TestSeedResultFailedAfterWalk(t *testing.T) {
	job := &backup.BackupJob{SeedResult: &backup.SeedResult{Block: &backup.SeedBlock{Ordinal: 1}, FilesInventoried: 9, BytesInventoried: 90, UnknownSubtrees: 1, OutstandingFiles: 2}}
	got := (runBuilder{}).finishBackupRun(job, errors.New("disk_full: staging"), nil).result
	checkSeedResult(t, got, `"seedSeriesId":null,"seedOrdinal":1,"seedBaseEpoch":0,"seedStopReason":"disk_full","seedFilesInventoried":9,"seedBytesInventoried":90,"seedUnknownSubtrees":1,"seedOutstandingFiles":2`)
}

func TestSeedResultEarlyStop(t *testing.T) {
	for _, tc := range []struct {
		status, reason string
		cause          error
	}{
		{"stopped", "stop_requested", errors.New("backup stopped")},
		{"failed", "calls", providers.ErrSeedCallsLimit},
		{"failed", "objects", providers.ErrSeedObjectsLimit},
	} {
		job := &backup.BackupJob{Status: tc.status, SeedResult: &backup.SeedResult{Block: &backup.SeedBlock{Ordinal: 1}}}
		got := (runBuilder{}).finishBackupRun(job, tc.cause, nil).result
		if got.Success {
			t.Fatal(got)
		}
		checkSeedResult(t, got, `"seedSeriesId":null,"seedOrdinal":1,"seedBaseEpoch":0,"seedStopReason":"`+tc.reason+`"`)
	}
}

func TestSeedResultTierFourStringBounds(t *testing.T) {
	for _, tc := range []struct {
		key          string
		encodedLimit int
	}{
		{"seedSeriesId", 38}, {"seedStopReason", 64}, {"filesBackedUp", 20},
	} {
		for _, extra := range []int{0, 1} {
			value := strings.Repeat("s", tc.encodedLimit-2+extra) // include both JSON quotes
			body := `{"seedCoverageKind":"seed_checkpoint","` + tc.key + `":"` + value + `"}`
			var got map[string]json.RawMessage
			if err := json.Unmarshal([]byte(lastResortStdout(body, limitServerResult)), &got); err != nil {
				t.Fatal(err)
			}
			if raw, ok := got[tc.key]; ok != (extra == 0) || ok && string(raw) != `"`+value+`"` {
				t.Errorf("%s with encoded length %d returned %s", tc.key, tc.encodedLimit+extra, raw)
			}
		}
	}
}

func TestSeedResultReconcile(t *testing.T) {
	id := "01234567-1234-4123-8123-123456789012"
	start := time.Date(2026, 12, 16, 1, 2, 3, 0, time.UTC)
	block := &backup.SeedBlock{SeriesID: &id, Ordinal: 4, BaseEpoch: 3, SliceKind: "reconcile"}
	seed := &backup.SeedResult{Block: block, StopReason: "inventory_exhausted",
		Coverage: &backup.SeedCoverage{CaptureStartedAt: start, CaptureEndedAt: start.Add(time.Second), CutoffAt: &start, InventoryComplete: true},
	}
	job := &backup.BackupJob{Snapshot: &backup.Snapshot{ID: "closing", CoverageKind: "selection_complete"}, SeedResult: seed}
	check := func(status, remaining string) {
		t.Helper()
		got := (runBuilder{}).finishBackupRun(job, nil, nil).result
		if !got.Success {
			t.Fatal(got)
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal([]byte(got.Stdout), &fields); err != nil {
			t.Fatal(err)
		}
		for key, want := range map[string]string{
			"status": `"` + status + `"`, "seedCoverageKind": `"` + job.Snapshot.CoverageKind + `"`,
			"seedCutoffAt": `"2026-12-16T01:02:03Z"`, "seedBytesRemaining": remaining,
			"seedBytesCovered": "0", "seedBytesCoveredCumulative": "true",
		} {
			if string(fields[key]) != want {
				t.Errorf("%s = %s, want %s", key, fields[key], want)
			}
		}
	}
	for _, status := range []string{"completed", "completed_with_errors", "partial"} {
		job.Status = status
		check(status, "0")
	}
	job.Snapshot.CoverageKind = "seed_checkpoint"
	job.Status = "completed"
	seed.StopReason = "calls"
	seed.BytesRemaining = 123
	check("partial", "123")
	job.Snapshot.CoverageKind = "selection_complete"
	block.SliceKind = "seed"
	for _, block.Ordinal = range []int{1, 2, 4, 99} {
		block.BaseEpoch = block.Ordinal - 1
		if got := marshalSliceSummary(job, nil); got.Success || strings.Contains(got.Stdout, "selection_complete") {
			t.Errorf("seed ordinal %d closed: %+v", block.Ordinal, got)
		}
	}
}

func TestSeedResultClosingTierFour(t *testing.T) {
	const fields = `"seedCoverageKind":"selection_complete","filesBackedUp":45,"bytesBackedUp":56,"errorCount":2,"status":"partial","seedBytesRemaining":123,"seedCutoffAt":"2026-12-16T01:02:03Z"`
	checkSeedResult(t, backupipc.BackupCommandResult{Stdout: lastResortStdout("{"+fields+"}", limitServerResult)}, fields)
}

func TestSeedEmptyWire(t *testing.T) {
	j := &backup.BackupJob{Status: "skipped", SeedResult: &backup.SeedResult{Block: &backup.SeedBlock{SliceKind: "reconcile"}}}
	r := marshalSliceSummary(j, nil)
	if r.Success || !strings.Contains(r.Stderr, "empty selection") || !strings.Contains(r.Stdout, `"status":"skipped"`) {
		t.Fatal(r)
	}
}
