package main

import (
	"encoding/json"
	"testing"
	"testing/synctest"

	"github.com/breeze-rmm/agent/internal/backup"
)

func TestAutoSliceVaultCompletion(t *testing.T) {
	for _, tc := range []struct {
		name, kind, coverage string
		sync                 bool
	}{
		{"first part", "seed_checkpoint", "{}", true},
		{"later part", "seed_checkpoint", `{"fromCompleteBase":true}`, false},
		{"closing", "selection_complete", "{}", true},
		{"fit", "", "null", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				snap := &backup.Snapshot{ID: "snapshot", CoverageKind: tc.kind}
				if err := json.Unmarshal([]byte(tc.coverage), &snap.Coverage); err != nil {
					t.Fatal(err)
				}
				job := &backup.BackupJob{Status: "completed", Snapshot: snap}
				for _, stream := range []bool{false, true} {
					completion := runCompletion{}
					if stream {
						completion.consume(job, nil, memoryResultIndex{size: 4})
					}
					called := make(chan string, 1)
					result := completion.finish(job, nil, func(id string) { called <- id })
					synctest.Wait()
					if !result.result.Success || (len(called) > 0) != tc.sync {
						t.Errorf("stream %t, success %t, vault calls %d", stream, result.result.Success, len(called))
					}
				}
			})
		})
	}
}
