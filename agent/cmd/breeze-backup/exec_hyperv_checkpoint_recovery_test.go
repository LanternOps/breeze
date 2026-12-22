package main

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"strings"
	"testing"
	"time"
)

// Recovery of the checkpoint journal: what it logs, and what it refuses to
// touch.

func bufferLogger() (*slog.Logger, *syncBuffer) {
	buf := &syncBuffer{}
	return slog.New(slog.NewTextHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug})), buf
}

// A journal that cannot be read at start-up is never retried: the log says
// so at Error and never claims a retry.
func TestStartupCheckpointRecovery_UnreadableJournalLogsErrorWithoutClaimingRetry(t *testing.T) {
	installCheckpointHost(t, &checkpointHost{})
	if err := os.WriteFile(hypervCheckpointJournalPath(), []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	log, buf := bufferLogger()
	r := newCheckpointCleanupRetrier(5*time.Millisecond, 50*time.Millisecond)
	recoverHypervCheckpointsAtStartup(context.Background(), log, r)
	r.wait()
	out := buf.String()
	for _, want := range []string{"level=ERROR", "no retry is scheduled", "the checkpoint journal needs attention", "malformed"} {
		if !strings.Contains(out, want) {
			t.Fatalf("log does not contain %q:\n%s", want, out)
		}
	}
	if strings.Contains(strings.ToLower(out), "retrying") {
		t.Fatalf("log claims a retry:\n%s", out)
	}
}

// An entry that does not validate is never acted on: no lookup, delete or
// type restore, and the journal is left as it is.
func TestRecoverCheckpointEntry_InvalidEntryTouchesNothing(t *testing.T) {
	intent := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)
	for _, tc := range []struct {
		name string
		e    checkpointJournalEntry
		raw  string
	}{
		{"VM id is not a GUID", checkpointJournalEntry{VMID: "not-a-guid", CheckpointName: jName(1), OriginalCheckpointType: "Production", State: checkpointStateCreating},
			`{"vmId":"not-a-guid","checkpointName":"` + jName(1) + `","originalCheckpointType":"Production","state":"creating","intentAt":"` + intent + `"}`},
		{"checkpoint id is not a GUID", checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: "x", OriginalCheckpointType: "Production", State: checkpointStateLive},
			`{"vmId":"` + jVMA + `","checkpointName":"` + jName(1) + `","checkpointId":"x","originalCheckpointType":"Production","state":"live","intentAt":"` + intent + `"}`},
		{"name is not a backup checkpoint name", checkpointJournalEntry{VMID: jVMA, CheckpointName: "nightly", OriginalCheckpointType: "Production", State: checkpointStateCreating},
			`{"vmId":"` + jVMA + `","checkpointName":"nightly","originalCheckpointType":"Production","state":"creating","intentAt":"` + intent + `"}`},
		{"original checkpoint type is not one of the four", checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: jCPA, OriginalCheckpointType: "production", State: checkpointStateLive},
			`{"vmId":"` + jVMA + `","checkpointName":"` + jName(1) + `","checkpointId":"` + jCPA + `","originalCheckpointType":"production","state":"live","intentAt":"` + intent + `"}`},
		{"unknown state", checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: jCPA, OriginalCheckpointType: "Production", State: "done"},
			`{"vmId":"` + jVMA + `","checkpointName":"` + jName(1) + `","checkpointId":"` + jCPA + `","originalCheckpointType":"Production","state":"done","intentAt":"` + intent + `"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := &checkpointHost{checkpoints: []stubCheckpoint{{vmID: jVMA, id: jCPA, name: jName(1), created: time.Now()}}}
			installCheckpointHost(t, h)
			file := `{"version":1,"entries":[` + tc.raw + `]}`
			if err := os.WriteFile(hypervCheckpointJournalPath(), []byte(file), 0o600); err != nil {
				t.Fatal(err)
			}
			tc.e.IntentAt, _ = time.Parse(time.RFC3339, intent)
			err := recoverCheckpointEntry(context.Background(), tc.e)
			if err == nil || !strings.Contains(err.Error(), "is invalid") {
				t.Fatalf("recover = %v, want an invalid-entry error", err)
			}
			finds, deletes, restores := h.calls()
			if len(finds)+len(deletes)+len(restores) != 0 || h.mergeCalls != 0 {
				t.Fatalf("an invalid entry touched the host: finds %v deletes %v restores %v merges %d", finds, deletes, restores, h.mergeCalls)
			}
			if b, _ := os.ReadFile(hypervCheckpointJournalPath()); string(b) != file {
				t.Fatalf("journal rewritten: %s", b)
			}
		})
	}
}

// A retrier that gives up at its cap leaves a checkpoint behind: it logs
// that at Error.
func TestCheckpointCleanupRetrier_GivingUpIsLoggedAsError(t *testing.T) {
	logs := captureLog(t)
	h := &checkpointHost{
		checkpoints: []stubCheckpoint{{vmID: jVMA, id: jCPA, name: jName(1), created: time.Now()}},
		deleteErrs:  []error{errors.New("busy"), errors.New("busy"), errors.New("busy"), errors.New("busy"), errors.New("busy"), errors.New("busy"), errors.New("busy"), errors.New("busy")},
	}
	installCheckpointHost(t, h)
	mustPut(t, checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: jCPA, State: checkpointStateLive, IntentAt: time.Now()})
	r := newCheckpointCleanupRetrier(5*time.Millisecond, 20*time.Millisecond)
	r.start(context.Background(), jVMA)
	r.wait()
	if _, ok, _ := journalGet(jVMA); !ok {
		t.Fatal("control: the retrier finished the cleanup, so it never gave up")
	}
	out := logs.String()
	var line string
	for l := range strings.SplitSeq(out, "\n") {
		if strings.Contains(l, "gave up retrying a backup checkpoint cleanup") {
			line = l
		}
	}
	if !strings.Contains(line, "level=ERROR") {
		t.Fatalf("give-up line %q is not at Error; log:\n%s", line, out)
	}
}

// A failed entry handed to the retrier is logged as being retried; a
// recovered one as recovered.
func TestStartupCheckpointRecovery_LogsWhatItAchieved(t *testing.T) {
	t.Run("failed entry, retried", func(t *testing.T) {
		h := &checkpointHost{
			checkpoints: []stubCheckpoint{{vmID: jVMA, id: jCPA, name: jName(1), created: time.Now()}},
			deleteErrs:  []error{errors.New("busy")},
		}
		installCheckpointHost(t, h)
		mustPut(t, checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: jCPA, State: checkpointStateLive, IntentAt: time.Now()})
		log, buf := bufferLogger()
		r := newCheckpointCleanupRetrier(5*time.Millisecond, 5*time.Second)
		recoverHypervCheckpointsAtStartup(context.Background(), log, r)
		r.wait()
		if out := buf.String(); !strings.Contains(out, "level=WARN") || !strings.Contains(out, "retrying in the background") || strings.Contains(out, "level=ERROR") {
			t.Fatalf("log:\n%s", out)
		}
	})
	t.Run("recovered", func(t *testing.T) {
		h := &checkpointHost{checkpoints: []stubCheckpoint{{vmID: jVMA, id: jCPA, name: jName(1), created: time.Now()}}}
		installCheckpointHost(t, h)
		mustPut(t, checkpointJournalEntry{VMID: jVMA, CheckpointName: jName(1), CheckpointID: jCPA, State: checkpointStateLive, IntentAt: time.Now()})
		log, buf := bufferLogger()
		r := newCheckpointCleanupRetrier(5*time.Millisecond, 5*time.Second)
		recoverHypervCheckpointsAtStartup(context.Background(), log, r)
		r.wait()
		if out := buf.String(); !strings.Contains(out, "level=INFO") || !strings.Contains(out, "recovered Hyper-V backup checkpoints left by an earlier run") || !strings.Contains(out, "count=1") ||
			strings.Contains(out, "level=WARN") || strings.Contains(out, "level=ERROR") {
			t.Fatalf("log:\n%s", out)
		}
	})
}
