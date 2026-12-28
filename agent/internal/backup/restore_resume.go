package backup

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"time"
)

const resumeStateFile = "resume-state.json"

// resumeJournalFile is the append-only log of files completed since the
// resume-state snapshot was last written (#7333). One JSON record per line.
const resumeJournalFile = "resume-journal.jsonl"

// The journal is fsync'd at most this often. A power loss can lose at most
// the unsynced tail, which only means those files are downloaded and
// installed again on resume — safe, since installation is an idempotent
// atomic replace with verified bytes. A process crash loses nothing: every
// record is written to the OS before the next file starts.
const (
	resumeJournalSyncEvery    = 256
	resumeJournalSyncInterval = 5 * time.Second
)

// saveResumeStateFn is the persistence seam the restore writes the
// resume-state snapshot through; tests swap it to count snapshot rewrites.
var saveResumeStateFn = SaveResumeState

// ResumeState tracks which files have been restored so a partial restore can
// be resumed without re-downloading completed files.
type ResumeState struct {
	SnapshotID     string          `json:"snapshotId"`
	CompletedFiles map[string]bool `json:"completedFiles"` // backupPath -> true
	BytesRestored  int64           `json:"bytesRestored"`
}

// LoadResumeState reads resume state from the staging directory.
// Returns (nil, nil) if the state file does not exist.
func LoadResumeState(stagingDir string) (*ResumeState, error) {
	p := filepath.Join(stagingDir, resumeStateFile)
	data, err := os.ReadFile(p)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("read resume state: %w", err)
	}

	var state ResumeState
	if err := json.Unmarshal(data, &state); err != nil {
		return nil, fmt.Errorf("decode resume state: %w", err)
	}
	return &state, nil
}

// SaveResumeState writes resume state atomically (write temp, fsync, rename).
func SaveResumeState(stagingDir string, state *ResumeState) error {
	return writeResumeSnapshot(stagingDir, func(w *bufio.Writer) error {
		return json.NewEncoder(w).Encode(state)
	})
}

func writeResumeSnapshot(stagingDir string, encode func(*bufio.Writer) error) error {
	tmpFile, err := os.CreateTemp(stagingDir, "resume-state-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp resume state: %w", err)
	}
	tmpPath := tmpFile.Name()

	w := bufio.NewWriterSize(tmpFile, 64<<10)
	if err = encode(w); err == nil {
		err = w.Flush()
	}
	if err != nil {
		_ = tmpFile.Close()
		os.Remove(tmpPath)
		return fmt.Errorf("write resume state: %w", err)
	}
	// The snapshot supersedes the journal, which is deleted right after this
	// rename: its bytes must be durable before the journal goes.
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
		return fmt.Errorf("sync resume state: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		os.Remove(tmpPath)
		return fmt.Errorf("close resume state: %w", err)
	}

	target := filepath.Join(stagingDir, resumeStateFile)
	if err := os.Rename(tmpPath, target); err != nil {
		os.Remove(tmpPath)
		return fmt.Errorf("rename resume state: %w", err)
	}
	return nil
}

// CleanupResumeState removes the resume state file from the staging directory.
func CleanupResumeState(stagingDir string) error {
	p := filepath.Join(stagingDir, resumeStateFile)
	if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("cleanup resume state: %w", err)
	}
	return nil
}

// resumeJournalRecord is one journal line: a file installed and verified.
type resumeJournalRecord struct {
	Path string `json:"p"` // SnapshotFile.BackupPath
	Size int64  `json:"b"`
}

// resumeTracker persists restore progress in O(N) total writes (#7333).
//
// It used to rewrite resume-state.json — a map of EVERY completed path —
// after every file, so a 133k-file restore wrote hundreds of GB of state.
// Now the snapshot (resume-state.json, format unchanged) is written only on
// compaction, and each completed file appends one short record to
// resume-journal.jsonl. Compaction (snapshot write, then journal removal)
// happens when a run opens state left by a previous run and when a run ends
// without completing, so the snapshot alone is always current between runs
// and an older agent that only reads resume-state.json loses nothing.
//
// Crash safety: records are appended only after a file is installed, exactly
// where the snapshot used to be saved. Replay is a set union, so replaying a
// journal the snapshot already contains (a crash between compaction's rename
// and the journal removal) is a no-op. A torn or unreadable line is skipped;
// the worst outcome of losing a record is re-downloading and re-installing
// that one file, which the restore already treats as idempotent (a completed
// entry is honoured only when the target exists at the manifest size).
type resumeTracker struct {
	ctx         context.Context
	scratch     string
	stagingDir  string
	state       *ResumeState
	index       *restoreIndex
	indexFailed bool
	activity    func(string, string)
	records     int

	journal         *os.File
	journalDisabled bool // opening the journal failed; warned once
	needNewline     bool // the journal may end mid-line (torn tail, failed write)
	writeFailures   int
	syncFailures    int
	unsynced        int
	lastSync        time.Time

	dirty  bool // state holds progress the on-disk snapshot does not
	closed bool
}

// openResumeTracker loads the snapshot and replays any journal a previous run
// left, then compacts the two so this run starts from a single file. Every
// failure degrades toward "re-restore more files", never toward an error.
func openResumeTracker(stagingDir, snapshotID string) *resumeTracker {
	return openResumeTrackerWithProgress(context.Background(), stagingDir, snapshotID, stagingDir, nil)
}

func openResumeTrackerWithProgress(ctx context.Context, stagingDir, snapshotID, scratch string, activity func(string, string)) *resumeTracker {
	t := &resumeTracker{ctx: ctx, scratch: scratch, stagingDir: stagingDir, lastSync: time.Now(), activity: activity}
	t.state = &ResumeState{SnapshotID: snapshotID, CompletedFiles: make(map[string]bool)}
	if err := t.readSnapshot(); err != nil {
		if ctx.Err() != nil {
			return t
		}
		slog.Warn("failed to load resume state, starting fresh", "error", err.Error())
		t.closeIndex()
		t.state = &ResumeState{SnapshotID: snapshotID, CompletedFiles: make(map[string]bool)}
	}
	journalPresent, cleanEnd, err := replayResumeJournal(t.journalPath(), t)
	if ctx.Err() != nil {
		return t
	}
	if err != nil {
		slog.Warn("failed to read resume journal; files it recorded will be restored again", "error", err.Error())
	}
	if journalPresent {
		t.needNewline = !cleanEnd
		t.dirty = true
		t.compact()
	}
	return t
}

func (t *resumeTracker) journalPath() string {
	return filepath.Join(t.stagingDir, resumeJournalFile)
}

// Only the tracker needs a bounded representation. LoadResumeState remains
// the map-returning API for callers explicitly requesting a complete snapshot.
const resumeMemoryPaths = 4096

func (t *resumeTracker) progress() {
	t.records++
	if t.activity != nil && t.records%resumeMemoryPaths == 0 {
		t.activity("resume", "Processing saved restore progress")
	}
}

func (t *resumeTracker) readSnapshot() error {
	f, err := os.Open(filepath.Join(t.stagingDir, resumeStateFile))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }() // Read-only snapshot, no writes to flush.
	d := json.NewDecoder(f)
	begin, err := d.Token()
	if err != nil {
		return err
	}
	if begin != json.Delim('{') {
		return errors.New("expected restore state object")
	}
	for d.More() {
		field, err := d.Token()
		if err != nil {
			return err
		}
		switch field {
		case "snapshotId":
			err = d.Decode(&t.state.SnapshotID)
		case "bytesRestored":
			err = d.Decode(&t.state.BytesRestored)
		case "completedFiles":
			err = t.readCompleted(d)
		default:
			err = d.Decode(new(json.RawMessage))
		}
		if err != nil {
			return err
		}
	}
	if _, err = d.Token(); err != nil {
		return err
	}
	if _, err = d.Token(); err != io.EOF {
		return errors.New("unexpected data after restore state")
	}
	return nil
}

func (t *resumeTracker) readCompleted(d *json.Decoder) error {
	begin, err := d.Token()
	if err != nil || begin == nil {
		return err
	}
	if begin != json.Delim('{') {
		return errors.New("expected completed file map")
	}
	for d.More() {
		if err := t.ctx.Err(); err != nil {
			return err
		}
		path, err := d.Token()
		if err != nil {
			return err
		}
		var done bool
		if err := d.Decode(&done); err != nil {
			return err
		}
		t.setCompleted(path.(string), done)
		t.progress()
	}
	_, err = d.Token()
	return err
}

func (t *resumeTracker) closeIndex() {
	if t.index != nil {
		t.index.close()
		t.index = nil
	}
}

// A failed index is never used to skip files or replace persisted state.
// Keep appending to the journal so a later run can recover the progress.
func (t *resumeTracker) failIndex(err error) {
	t.indexFailed = true
	t.closeIndex()
	slog.Warn("Could not use the restore progress index. Continuing without skipping files. Check free space in the restore work folder.", "error", err)
}

func (t *resumeTracker) completed(backupPath string) bool {
	if t.indexFailed {
		return false
	}
	if t.index == nil {
		return t.state.CompletedFiles[backupPath]
	}
	v, err := t.index.get(backupPath)
	if err != nil {
		t.failIndex(err)
		return false
	}
	return v == "1"
}

func (t *resumeTracker) setCompleted(path string, done bool) {
	if t.indexFailed {
		return
	}
	if t.index == nil {
		if !done {
			delete(t.state.CompletedFiles, path)
			return
		}
		if len(t.state.CompletedFiles) < resumeMemoryPaths {
			t.state.CompletedFiles[path] = true
			return
		}
		idx, err := newRestoreIndex(t.scratch)
		if err != nil {
			t.failIndex(err)
			return
		}
		t.index = idx
		for k := range t.state.CompletedFiles {
			if err := idx.put(k, "1"); err != nil {
				t.failIndex(err)
				return
			}
		}
		t.state.CompletedFiles = nil
	}
	value := ""
	if done {
		value = "1"
	}
	if err := t.index.put(path, value); err != nil {
		t.failIndex(err)
	}
}

// any reports whether an earlier run completed a file.
func (t *resumeTracker) any() bool {
	return !t.indexFailed && (t.index != nil || len(t.state.CompletedFiles) > 0)
}

// forget drops a completed entry whose target no longer matches, so it is
// restored again. Persisted by the next compaction; until then the stale
// entry on disk is harmless because resume re-checks the target anyway.
func (t *resumeTracker) forget(backupPath string) {
	if t.completed(backupPath) {
		t.setCompleted(backupPath, false)
		t.dirty = true
	}
}

// markCompleted records a file as installed and appends it to the journal.
// Failures are logged, not returned: resume state is an optimisation, and the
// restore it describes has already succeeded.
func (t *resumeTracker) markCompleted(backupPath string, size int64) {
	t.setCompleted(backupPath, true)
	t.state.BytesRestored += size
	t.dirty = true

	if t.closed || !t.ensureJournal() {
		return
	}
	line, err := json.Marshal(resumeJournalRecord{Path: backupPath, Size: size})
	if err != nil {
		t.warnWrite(err)
		return
	}
	line = append(line, '\n')
	if t.needNewline {
		line = append([]byte{'\n'}, line...)
	}
	if _, err := t.journal.Write(line); err != nil {
		// A short write may have left a partial line; start the next
		// record on a fresh one so it stays readable.
		t.needNewline = true
		t.warnWrite(err)
		return
	}
	t.needNewline = false
	t.unsynced++
	if t.unsynced >= resumeJournalSyncEvery || time.Since(t.lastSync) >= resumeJournalSyncInterval {
		t.syncJournal()
	}
}

func (t *resumeTracker) ensureJournal() bool {
	if t.journal != nil {
		return true
	}
	if t.journalDisabled {
		return false
	}
	f, err := os.OpenFile(t.journalPath(), os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		t.journalDisabled = true
		slog.Warn("failed to open resume journal; progress will be saved only when the restore ends", "error", err.Error())
		return false
	}
	t.journal = f
	return true
}

func (t *resumeTracker) warnWrite(err error) {
	t.writeFailures++
	// Once, then every 1000th: a full disk would otherwise log per file.
	if t.writeFailures == 1 || t.writeFailures%1000 == 0 {
		slog.Warn("failed to save resume state", "error", err.Error(), "failures", t.writeFailures)
	}
}

func (t *resumeTracker) syncJournal() {
	if t.journal == nil || t.unsynced == 0 {
		return
	}
	if err := t.journal.Sync(); err != nil {
		t.syncFailures++
		// Same cadence as warnWrite: a failing disk would otherwise log
		// every 5 s for the rest of a multi-hour restore.
		if t.syncFailures == 1 || t.syncFailures%1000 == 0 {
			slog.Warn("failed to sync resume journal", "error", err.Error(), "failures", t.syncFailures)
		}
	}
	t.unsynced = 0
	t.lastSync = time.Now()
}

func (t *resumeTracker) saveSnapshot() error {
	if t.index == nil {
		return saveResumeStateFn(t.stagingDir, t.state)
	}
	return writeResumeSnapshot(t.stagingDir, func(w *bufio.Writer) error {
		id, err := json.Marshal(t.state.SnapshotID)
		if err != nil {
			return err
		}
		if _, err := fmt.Fprintf(w, `{"snapshotId":%s,"bytesRestored":%d,"completedFiles":{`, id, t.state.BytesRestored); err != nil {
			return err
		}
		sep := ""
		err = t.index.each(t.ctx, func(path, value string) error {
			t.progress()
			if err := t.ctx.Err(); err != nil {
				return err
			}
			if value != "1" {
				return nil
			}
			key, err := json.Marshal(path)
			if err != nil {
				return err
			}
			_, err = fmt.Fprintf(w, "%s%s:true", sep, key)
			sep = ","
			return err
		})
		if err != nil {
			return err
		}
		_, err = w.WriteString("}}")
		return err
	})
}

// compact writes the full state as the snapshot, then removes the journal it
// now subsumes. On failure the journal stays and remains authoritative.
func (t *resumeTracker) compact() {
	if !t.dirty || t.indexFailed || (t.ctx != nil && t.ctx.Err() != nil && t.index != nil) {
		return
	}
	if err := t.saveSnapshot(); err != nil {
		if errors.Is(err, context.Canceled) {
			return
		}
		slog.Warn("failed to save resume state", "error", err.Error())
		return
	}
	t.dirty = false
	if t.journal != nil {
		_ = t.journal.Close()
		t.journal = nil
		t.unsynced = 0
	}
	if err := os.Remove(t.journalPath()); err != nil && !os.IsNotExist(err) {
		// Harmless: its records are all in the snapshot, and replay is a set
		// union. Appends continue on a fresh line.
		t.needNewline = true
		slog.Warn("failed to remove compacted resume journal", "error", err.Error())
		return
	}
	t.needNewline = false
}

// close flushes the journal and compacts it into the snapshot. Called when a
// run ends without completing (cancel, partial, failed). Idempotent.
func (t *resumeTracker) close() {
	if t.closed {
		return
	}
	t.syncJournal()
	t.compact()
	t.closeIndex()
	t.closed = true
	if t.journal != nil {
		_ = t.journal.Close()
		t.journal = nil
	}
}

// discard releases the journal handle without writing anything: the caller
// is about to delete the staging directory (a handle held open would block
// that on Windows). Idempotent, and a no-op after close.
func (t *resumeTracker) discard() {
	t.closeIndex()
	t.closed = true
	if t.journal != nil {
		_ = t.journal.Close()
		t.journal = nil
	}
}

// replayResumeJournal applies every readable journal record to state.
// present reports whether a journal file existed; cleanEnd whether it ended
// on a line boundary (so an append can follow without a separator).
func replayResumeJournal(path string, tracker *resumeTracker) (present, cleanEnd bool, err error) {
	f, err := os.Open(path)
	if err != nil {
		if os.IsNotExist(err) {
			return false, true, nil
		}
		// Present but unreadable: have the caller compact over it so the
		// run does not keep appending to a file it can never replay.
		return true, false, err
	}
	defer func() { _ = f.Close() }()

	r := bufio.NewReader(f)
	skipped := 0
	cleanEnd = true
	for {
		line, readErr := r.ReadBytes('\n')
		if len(line) > 0 {
			tracker.progress()
			if tracker.ctx != nil && tracker.ctx.Err() != nil {
				return true, false, tracker.ctx.Err()
			}
			cleanEnd = line[len(line)-1] == '\n'
			if trimmed := bytes.TrimSpace(line); len(trimmed) > 0 {
				var rec resumeJournalRecord
				if json.Unmarshal(trimmed, &rec) != nil || rec.Path == "" {
					skipped++
				} else if !tracker.completed(rec.Path) {
					tracker.setCompleted(rec.Path, true)
					tracker.state.BytesRestored += rec.Size
				}
			}
		}
		if readErr != nil {
			if !errors.Is(readErr, io.EOF) {
				return true, false, readErr
			}
			break
		}
	}
	if skipped > 0 {
		// Expected after a crash mid-append (a torn final line); those files
		// are restored again.
		slog.Info("skipped unreadable resume journal records", "count", skipped)
	}
	return true, cleanEnd, nil
}
