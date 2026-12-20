package main

import (
	"encoding/json"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backupipc"
)

func TestOrdinaryRunFrameBytes(t *testing.T) {
	got, err := json.Marshal(backupRunProgressFrame("cmd", backup.RunProgress{FilesDone: 1, FilesTotal: 2, BytesDone: 3, BytesTotal: 4, VerifiedFiles: 5, VerifiedBytes: 6, SnapshotID: "snap"}))
	if err != nil || string(got) != `{"commandId":"cmd","phase":"uploading","current":3,"total":4,"filesDone":1,"filesTotal":2,"verifiedFiles":5,"verifiedBytes":6,"snapshotId":"snap"}` {
		t.Fatal(string(got), err)
	}
}

func TestSeedFrameRoundTrip(t *testing.T) {
	var p backup.RunProgress
	if err := json.Unmarshal([]byte(`{"seedPhase":"publishing","seedFilesInventoried":8,"seedEntriesInventoried":10,"seedBytesInventoried":99,"seedInventoryComplete":true,"seedFilesCovered":7,"seedFilesCoveredOnly":6,"seedBytesCovered":88,"sliceSecondsLeft":5,"sliceCallsLeft":4,"sliceObjectsLeft":3,"sliceStopReason":"calls"}`), &p); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(backupRunProgressFrame("cmd", p))
	if err != nil {
		t.Fatal(err)
	}
	var forwarded backupipc.BackupProgress
	if err := json.Unmarshal(raw, &forwarded); err != nil {
		t.Fatal(err)
	}
	got, err := json.Marshal(forwarded)
	if err != nil || string(got) != `{"commandId":"cmd","phase":"uploading","current":0,"total":0,"seedPhase":"publishing","seedFilesInventoried":8,"seedEntriesInventoried":10,"seedBytesInventoried":99,"seedInventoryComplete":true,"seedFilesCovered":7,"seedFilesCoveredOnly":6,"seedBytesCovered":88,"sliceSecondsLeft":5,"sliceCallsLeft":4,"sliceObjectsLeft":3,"sliceStopReason":"calls"}` {
		t.Fatal(string(got), err)
	}
}

func TestSeedMarkerZero(t *testing.T) {
	var p backup.RunProgress
	if err := json.Unmarshal([]byte(`{"seedBytesCoveredCumulative":true,"seedPhase":"publishing"}`), &p); err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(backupRunProgressFrame("cmd", p))
	var f backupipc.BackupProgress
	if err != nil || json.Unmarshal(b, &f) != nil {
		t.Fatal(err)
	}
	b, err = json.Marshal(f)
	if err != nil || string(b) != `{"commandId":"cmd","phase":"uploading","current":0,"total":0,"seedPhase":"publishing","seedFilesCoveredOnly":0,"seedBytesCovered":0,"seedBytesCoveredCumulative":true}` {
		t.Fatal(string(b), err)
	}
}

func TestSeedFrameWriterWaitAndReconcile(t *testing.T) {
	wait := backupRunProgressFrame("cmd", backup.RunProgress{SeedPhase: "waiting_for_previous_writer"})
	if wait.Phase != "waiting_for_previous_writer" || wait.SeedPhase != wait.Phase {
		t.Errorf("%+v", wait)
	}
	frame := backupRunProgressFrame("cmd", backup.RunProgress{SeedPhase: "reconciling"})
	if frame.SeedBytesCovered == nil || *frame.SeedBytesCovered != 0 || frame.SeedBytesCoveredCumulative {
		t.Errorf("%+v", frame)
	}
}

func TestPhaseFrame(t *testing.T) {
	var p backup.RunProgress
	if err := json.Unmarshal([]byte(`{"phase":"waiting_for_previous_writer","writerWaitUntil":"2026-08-01T00:00:00Z"}`), &p); err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(backupRunProgressFrame("cmd", p))
	var f map[string]any
	if err != nil || json.Unmarshal(b, &f) != nil || f["phase"] != "uploading" || f["activity"] != "waiting_for_previous_writer" || f["writerWaitUntil"] != "2026-08-01T00:00:00Z" {
		t.Fatal(string(b), err)
	}
}

func TestDirectoryOnlySeedFrame(t *testing.T) {
	var p backup.RunProgress
	if err := json.Unmarshal([]byte(`{"seedPhase":"inventorying","seedEntriesInventoried":3}`), &p); err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(backupRunProgressFrame("cmd", p))
	var got map[string]any
	if err != nil || json.Unmarshal(b, &got) != nil || got["seedFilesInventoried"] != float64(0) || got["seedEntriesInventoried"] != float64(3) {
		t.Fatal(string(b), err)
	}
}
