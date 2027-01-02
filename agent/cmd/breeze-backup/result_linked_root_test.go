package main

import (
	"encoding/json"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup"
)

// A selection of nothing but a Windows junction saves no file and makes no
// snapshot. Its warning is all that tells the operator.
func TestSkippedRunSendsItsWarning(t *testing.T) {
	const warning = "1 selected path(s) are only links to a folder. The files behind them were not backed up."
	result := marshalSliceSummary(&backup.BackupJob{ID: "job", Status: "skipped", Warning: warning}, nil)
	var sent struct{ Status, Warning string }
	if err := json.Unmarshal([]byte(result.Stdout), &sent); err != nil || !result.Success || sent.Status != "skipped" || sent.Warning != warning {
		t.Errorf("%v, success %t, sent %+v", err, result.Success, sent)
	}
}
