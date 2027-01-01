package main

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backupipc"
)

type resultFileIndex interface {
	Spilled() bool
	Len() int
	EncodedLen() int64
	WriteJSON(io.Writer) error
}

type memoryResultIndex struct {
	files []backup.SnapshotFile
	size  int64
}

func (memoryResultIndex) Spilled() bool       { return false }
func (m memoryResultIndex) EncodedLen() int64 { return m.size }
func (m memoryResultIndex) Len() int          { return len(m.files) }

type byteCounter int64

func (n *byteCounter) Write(p []byte) (int, error) {
	*n += byteCounter(len(p))
	return len(p), nil
}

func newMemoryResultIndex(files []backup.SnapshotFile) (memoryResultIndex, error) {
	if files == nil {
		return memoryResultIndex{files, 4}, nil // null
	}
	if len(files) == 0 {
		return memoryResultIndex{files, 2}, nil
	}
	// Encode appends a newline per entry. Count those as commas, replacing
	// the final newline with ']' and adding one byte for '['.
	var n byteCounter
	enc := json.NewEncoder(&n)
	for i := range files {
		if err := enc.Encode(&files[i]); err != nil {
			return memoryResultIndex{}, err
		}
	}
	return memoryResultIndex{files, int64(n) + 1}, nil
}

func (m memoryResultIndex) WriteJSON(w io.Writer) error {
	data, err := json.Marshal(m.files)
	if err != nil {
		return err
	}
	_, err = w.Write(data)
	return err
}

type builtRunResult struct {
	result      backupipc.BackupCommandResult
	notes       string
	limit       deliveryLimit
	stdoutBytes int64
	stderrBytes int
}

// A dispatch knows its ID before the job is fitted. Include it in the
// payload check and let tier 4 bound it like any other command ID.
type runBuilder struct{ commandID string }

func (b runBuilder) finishBackupRun(job *backup.BackupJob, err error, syncVault func(string)) builtRunResult {
	var index memoryResultIndex
	if job != nil && job.Snapshot != nil {
		var encodeErr error
		index, encodeErr = newMemoryResultIndex(job.Snapshot.Files)
		if encodeErr != nil {
			return b.runEncodingFailure(err, encodeErr)
		}
	}
	built := b.buildBackupRunResult(job, err, index)
	built.startVaultSync(job, syncVault)
	return built
}

func (built *builtRunResult) startVaultSync(job *backup.BackupJob, syncVault func(string)) {
	if !built.result.Success || syncVault == nil || job == nil || job.Snapshot == nil {
		return
	}
	if snap := job.Snapshot; snap.ID != "" && !snap.IsLaterCheckpoint() {
		go syncVault(snap.ID)
	}
}

func (b runBuilder) runEncodingFailure(runErr, encodeErr error) builtRunResult {
	if runErr != nil {
		return b.fitRunResult(fail(runErr.Error()), 0, nil)
	}
	return b.fitRunResult(fail(fmt.Sprintf("failed to marshal result: %v", encodeErr)), 0, nil)
}

func (b runBuilder) buildBackupRunResult(job *backup.BackupJob, err error, index resultFileIndex) builtRunResult {
	if job == nil || job.Snapshot == nil {
		raw := marshalSliceSummary(job, err)
		return b.fitRunResult(raw, int64(len(raw.Stdout)), nil)
	}
	// Keep the manifest source unchanged. Only this copy has a placeholder.
	summary := *withoutManifestTables(job)
	snap := *summary.Snapshot
	snap.Files = []backup.SnapshotFile{}
	summary.Snapshot = &snap
	raw := marshalSliceSummary(&summary, err)
	if raw.Stdout == "" {
		return b.fitRunResult(raw, 0, nil)
	}
	if index.Spilled() {
		return b.fitRunResult(raw, int64(len(raw.Stdout)), index)
	}
	n := index.EncodedLen()
	size := int64(len(raw.Stdout)) + n - 2
	if size > serverResultBudget && index.Len() > 0 {
		return b.fitRunResult(raw, size, index)
	}
	// Keep struct field order and escaping exactly as json.Marshal emitted
	// them. The first files key belongs to Snapshot, before job.Error.
	const key = `"files":`
	before, after, found := strings.Cut(raw.Stdout, key+"[]")
	if !found {
		return b.runEncodingFailure(err, fmt.Errorf("missing snapshot files"))
	}
	var body strings.Builder
	body.Grow(int(size))
	body.WriteString(before)
	body.WriteString(key)
	if writeErr := index.WriteJSON(&body); writeErr != nil {
		return b.runEncodingFailure(err, writeErr)
	}
	body.WriteString(after)
	raw.Stdout = body.String()
	return b.fitRunResult(raw, size, nil)
}

func (b runBuilder) fitRunResult(raw backupipc.BackupCommandResult, size int64, index resultFileIndex) builtRunResult {
	raw.CommandID = b.commandID
	result, notes, limit := fitResultWithIndex(raw, limitServerResult, index)
	return builtRunResult{result, notes, limit, size, len(raw.Stderr)}
}

// Only the current dispatch receives this result, even when a queued
// command reuses a cancellation context. Nothing is added to the IPC type.
type runResultKey struct{}
type runDelivery struct {
	built *builtRunResult
	job   *backup.BackupJob
}
