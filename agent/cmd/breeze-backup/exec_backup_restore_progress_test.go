package main

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup"
)

func TestRestoreFailureCounts(t *testing.T) {
	r := marshalRestoreResult(&backup.RestoreResult{FilesRestored: 2, BytesRestored: 48}, context.Canceled)
	var body backup.RestoreResult
	if r.Success || json.Unmarshal([]byte(r.Stdout), &body) != nil || body.FilesRestored != 2 || body.BytesRestored != 48 {
		t.Fatalf("cancelled restore: %+v", r)
	}
}
