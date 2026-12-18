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
	if err := json.Unmarshal([]byte(`{"seedPhase":"publishing","seedFilesInventoried":8,"seedBytesInventoried":99,"seedInventoryComplete":true,"seedFilesCovered":7,"seedBytesCovered":88,"sliceSecondsLeft":5,"sliceCallsLeft":4,"sliceObjectsLeft":3,"sliceStopReason":"calls"}`), &p); err != nil {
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
	if err != nil || string(got) != `{"commandId":"cmd","phase":"uploading","current":0,"total":0,"seedPhase":"publishing","seedFilesInventoried":8,"seedBytesInventoried":99,"seedInventoryComplete":true,"seedFilesCovered":7,"seedBytesCovered":88,"sliceSecondsLeft":5,"sliceCallsLeft":4,"sliceObjectsLeft":3,"sliceStopReason":"calls"}` {
		t.Fatal(string(got), err)
	}
}
