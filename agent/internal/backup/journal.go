package backup

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"time"
)

// journalMaxAge is how long a checkpoint journal is trusted for resume
// before it's considered stale (see openRunJournal). A journal older
// than this most likely belongs to a run whose remote partial upload has
// already drifted too far from the current source tree to safely resume —
// treat it as abandoned instead.
//
// Server-side cross-reference: the API's mark-and-sweep GC
// (BACKUP_GC_MANIFESTLESS_PREFIX_MAX_AGE_MS in
// apps/api/src/jobs/backupRetention.ts) protects a manifest-less (no
// manifest.json yet) snapshot prefix from deletion until it's older than
// journalMaxAge PLUS a 48h resume-headroom margin (9 days total), because a
// fresher partial prefix may still be this journal's live resume target.
// The GC threshold MUST stay STRICTLY LARGER than journalMaxAge, not merely
// equal — equality left a boundary race where a resume opened just inside
// the journal window (e.g. day 6.9) legitimately keeps running past day 7,
// and GC could sweep its still-live prefix out from under it. If this value
// changes, the API constant must change with it (and vice versa), preserving
// that strict inequality.
var journalMaxAge = 7 * 24 * time.Hour

// setJournalMaxAgeForTest overrides journalMaxAge so tests can exercise the
// staleness path without waiting 7 real days. Call the returned restore func
// (typically via defer) to put the real value back.
func setJournalMaxAgeForTest(d time.Duration) (restore func()) {
	old := journalMaxAge
	journalMaxAge = d
	return func() { journalMaxAge = old }
}

// journalHeader is the journal file's first line. It identifies which
// snapshot run the journal's entries belong to and when the run started, so
// a journal older than journalMaxAge can be recognized and discarded rather
// than resumed indefinitely.
type journalHeader struct {
	SnapshotID string    `json:"snapshotId"`
	CreatedAt  time.Time `json:"createdAt"`
	Identity   string    `json:"identity"`

	// FormatVersion is journalFormatVersion for a journal written by this
	// build; absent (0) on a journal written before it existed. Entries in
	// an older journal may carry a checksum measured before the upload, or
	// none, so they are never resumed (see openRunJournal).
	FormatVersion int `json:"formatVersion,omitempty"`
	// JobID is the dispatched backup job currently writing this snapshot.
	// A later job resuming the upload rebinds it (see BindRun).
	JobID string `json:"jobId,omitempty"`
	// DispatchedBaseSnapshotID is the base the server pinned for JobID (""
	// = a full dispatch); ParentSnapshotID the base the run actually used
	// ("" = full), meaningful once BaseDecided is set.
	DispatchedBaseSnapshotID string `json:"dispatchedBaseSnapshotId,omitempty"`
	BaseDecided              bool   `json:"baseDecided,omitempty"`
	ParentSnapshotID         string `json:"parentSnapshotId,omitempty"`
	// PublishedObjects are the control objects JobID's run published, or was
	// about to publish, under SnapshotID: each is recorded before its upload
	// starts, with the digest of the bytes being uploaded.
	PublishedObjects []PublishedObject `json:"publishedObjects,omitempty"`
	// ManifestJobID binds the root digest in PublishedObjects to the job
	// that prepared it. Older helpers could change JobID while retaining
	// the previous job's digest until StartAttempt.
	ManifestJobID string `json:"manifestJobId,omitempty"`
	// VerifyStoredEntries is set once a later job continued this snapshot
	// (a brokered write the control plane let it take over, see
	// ContinueRun). From then on an entry is reused only when the stored
	// object still holds the recorded bytes, not only the source.
	VerifyStoredEntries bool `json:"verifyStoredEntries,omitempty"`
	// VerificationAware is set on every header update a build that keeps
	// verification records writes. An older helper rewrites the header
	// without it, which is how a later reader knows that helper had this
	// journal, and that the records before that point cannot be trusted (see
	// journal_verification.go). The repair of a torn tail leaves it unset on
	// purpose, for the same reason (see repairJournalTail).
	VerificationAware bool `json:"verificationAware,omitempty"`
}

// journalFormatVersion is the journal format this build writes: entries carry
// the digest of the uploaded bytes, and the header carries the run bindings
// and published control objects.
//
// Do not bump this for an optional addition: openSnapshotJournalAt discards any
// journal below it, so a bump throws away every interrupted run in the fleet on
// upgrade. Verification records (journal_verification.go) are such an addition.
const journalFormatVersion = 2

// snapshotJournal is an append-only checkpoint log for one backup
// destination (see backupIdentity), recording every file successfully
// uploaded so an interrupted or stopped run can resume instead of
// restarting from scratch.
//
// A journal is a best-effort checkpoint, never a correctness requirement:
// every method degrades gracefully (nil-safe, logs and swallows write
// errors) rather than failing the backup it's checkpointing. It is NOT safe
// for concurrent use — createSnapshotWithProgress calls it serially from the
// single-goroutine upload loop.
type snapshotJournal struct {
	syncState      journalSync
	syncFile       func() error
	appendOnly     bool
	evidenceSeq    uint64               // successful appends in this run, including plain replacements
	replacementSeq uint64               // last append that could have changed metadata
	recent         [2]*journalEntryLine // last write and the write it displaced, newest first
	current        *journalEntryLine    // one joined key, including new evidence written during its visit
	replay         *journalSpool
	location       journalPath
	file           *os.File
	writer         *bufio.Writer
	path           string
	snapshotID     string
	identity       string

	// entries holds the resumed state loaded at open time: sourcePath -> the
	// last recorded SnapshotFile for it (last-entry-wins, matching how a
	// re-uploaded/changed file's new entry supersedes the old one when the
	// journal is replayed). Record keeps this in sync as the run progresses,
	// though callers should read ResumedBytes before any Record call — see
	// its doc comment.
	entries map[string]SnapshotFile

	// verifications holds what an earlier resume pass proved about entries,
	// under the same keys (see journal_verification.go). An entry with none
	// has never been verified.
	verifications map[string]journalVerification

	// resumedBytesTotal is a fixed snapshot of the resumed entries' total
	// size, computed once at open time (before any new Record calls can
	// mutate entries), so ResumedBytes always reports the original resume
	// point regardless of how far the current run has since progressed.
	resumedBytesTotal int64

	// resumed is true only when an existing, valid, non-stale journal for
	// this identity was found and loaded.
	resumed bool

	// staleSnapshotID is set when Open discarded a stale (>journalMaxAge)
	// journal, so the caller can best-effort clean up that snapshot's
	// abandoned remote prefix. Empty when Open found no stale journal.
	staleSnapshotID string

	// header is the journal's current header line (see rewriteHeader).
	header journalHeader

	// discardedOldFormat is set when Open discarded a journal written in an
	// older format, so the run can say why it did not resume.
	discardedOldFormat bool

	// discardedOtherRun names what differed ("job", "dispatched base" or
	// "destination") when a journal written for another run was discarded.
	discardedOtherRun string

	// continuedFromOtherJob is set when this run continued a snapshot an
	// earlier job was writing (see ContinueRun): that job's published
	// control objects are rebuilt, never adopted.
	continuedFromOtherJob bool

	// tailUnrepaired is set when a torn tail could not be repaired: the run
	// resumes from the journal with no file to write to (see journal_tail.go).
	tailUnrepaired bool
	tailFull       bool
	onFull         func() // ordinary runs with a separate staging tree only

	// lock is this run's exclusive hold on the journal path, released by
	// Complete or Abandon.
	lock *journalLock

	// createdAt is the journal's original creation time (from its header,
	// preserved verbatim across a resume — NOT reset on resume). Age()
	// reports time.Since(createdAt), used at publish time to fence a
	// resumed run against journalMaxAge (see leaseGate in snapshot.go).
	createdAt time.Time
}

// journalFileName returns the deterministic filename for a destination
// identity: backup-journal-<sha256(identity) hex, truncated to 16 chars>.jsonl.
// Hashing keeps the filename short and filesystem-safe regardless of what
// the identity string contains (paths, separators, ...).
func journalFileName(identity string) string {
	sum := sha256.Sum256([]byte(identity))
	return "backup-journal-" + hex.EncodeToString(sum[:])[:16] + ".jsonl"
}

// identityFingerprint returns a short, non-reversible fingerprint of a
// destination identity, safe to log. The raw identity embeds provider
// credentials (e.g. an S3 secret key), so it must never be logged directly.
func identityFingerprint(identity string) string {
	sum := sha256.Sum256([]byte(identity))
	return hex.EncodeToString(sum[:])[:16]
}

// journalPath keeps all operations relative to the same verified folder.
type journalPath struct {
	root *os.Root
	name string
}

func (p journalPath) String() string { return filepath.Join(p.root.Name(), p.name) }
func (p journalPath) remove() error  { return p.root.Remove(p.name) }

// openRunJournal opens (or creates) the checkpoint journal for the
// given destination identity in the verified root. The root is required (there is deliberately
// NO os.TempDir() fallback — see resolveJournalDir: a deterministic
// root-owned filename in a world-writable dir is a symlink/tamper surface)
// and is opened by the caller. It returns (journal, true, nil) when an
// existing, valid, non-stale (createdAt within maxAge) journal was found and
// loaded — the journal's snapshotID and entries are those of the
// interrupted run.
//
// Otherwise it returns a fresh journal (new snapshot ID, no entries,
// resumed=false), covering three cases: no journal file yet (normal first
// run), a corrupt journal (a malformed header, or a malformed line that is not
// the last — the whole file is discarded), and a stale journal (identity matches
// but too old to safely resume — see StaleSnapshotID). A torn last line is not
// corruption, see journal_tail.go.
//
// A lock or file error leaves the caller without a checkpoint. Callers
// proceed without a journal unless streaming reports a disk-full error.
func openRunJournal(root *os.Root, identity string, maxAge time.Duration, r *streamRun) (*snapshotJournal, bool, error) {
	path := journalPath{root, journalFileName(identity)}
	// One run per journal: a second run for the same destination identity
	// proceeds without a checkpoint rather than share (and truncate) this one.
	lock, err := acquireJournalLock(path)
	if err != nil {
		return nil, false, err
	}
	var j *snapshotJournal
	var resumed bool
	if r == nil {
		j, resumed, err = openSnapshotJournalAt(path, identity, maxAge)
	} else {
		j, resumed, err = openSpoolingJournal(path, identity, maxAge, r.workspace, r.budget)
	}
	if err != nil || j == nil {
		lock.release()
		return j, resumed, err
	}
	j.lock = lock
	return j, resumed, nil
}

// openSnapshotJournalAt is openRunJournal for a journal path the caller
// holds the lock of. Passing the run's workspace selects append-only mode.
// The selector opens the spooling journal directly. In this mode verifications
// and digest uploads are not held in memory: a retraction is written to the
// journal, and resumed bytes come from the replay. Keep the production guard
// (TestProductionPassGuard) so every verifier receives the current joined
// record. TestAppendOnlyOverwriteCrash covers the overwrite-then-crash case.
func openSnapshotJournalAt(path journalPath, identity string, maxAge time.Duration, workspace ...*fileSpool) (*snapshotJournal, bool, error) {
	if len(workspace) == 0 {
		return openJournalFile(path, identity, maxAge, nil)
	}
	return openSpoolingJournal(path, identity, maxAge, workspace[0], 0)
}

// openSpoolingJournal borrows the run workspace. Closing or restarting the
// journal releases only the replay runs, never sibling walk or base runs.
func openSpoolingJournal(path journalPath, identity string, maxAge time.Duration, workspace *fileSpool, budget int) (*snapshotJournal, bool, error) {
	builder := newJournalReplay(workspace.Dir, budget)
	builder.names = workspace.names
	j, resumed, err := openJournalFile(path, identity, maxAge, builder)
	// Stale, mismatched and corrupt journals may have left partial runs.
	if closeErr := builder.lines.Close(); closeErr != nil {
		if j != nil {
			j.Abandon()
		}
		return nil, false, errors.Join(err, closeErr)
	}
	if err != nil || j == nil {
		return nil, false, err
	}
	j.appendOnly = true
	j.entries = nil
	j.verifications = nil
	return j, resumed, nil
}

func openJournalFile(path journalPath, identity string, maxAge time.Duration, builder *journalReplay) (*snapshotJournal, bool, error) {
	// Refuse to trust anything at the journal path that isn't a regular file
	// (symlink, directory, device node, ...). The helper runs as root/SYSTEM:
	// following a planted symlink would let an attacker feed us a forged
	// journal (triggering remote snapshot cleanup or silent file skips) or
	// make us write through the link. Delete it and start fresh; if it can't
	// be deleted, don't journal at all.
	if fi, lstatErr := path.root.Lstat(path.name); lstatErr == nil && !fi.Mode().IsRegular() {
		slog.Warn("backup journal path is not a regular file, discarding",
			"path", path, "mode", fi.Mode().String())
		if rmErr := path.remove(); rmErr != nil {
			return nil, false, fmt.Errorf("failed to remove non-regular backup journal path: %w", rmErr)
		}
	}

	var consume journalConsumer
	if builder != nil {
		consume = builder.add
	}
	read, readErr := scanJournal(path, consume)
	// Never mistake a spool write failure for a corrupt input journal.
	if builder != nil && builder.writeErr != nil {
		return nil, false, builder.writeErr
	}
	if readErr == nil {
		header := read.header
		identityMatches := header.Identity == identity
		if identityMatches && time.Since(header.CreatedAt) <= maxAge && header.FormatVersion < journalFormatVersion {
			// Written by an older helper: its entries may describe a
			// pre-upload measurement or carry no checksum at all, and it
			// holds no run bindings. Never resume it; its partial prefix is
			// left to the server's manifest-less-prefix cleanup.
			slog.Warn("discarding backup journal written in an older format",
				"path", path, "formatVersion", header.FormatVersion)
			if rmErr := path.remove(); rmErr != nil && !os.IsNotExist(rmErr) {
				slog.Warn("failed to remove old-format backup journal", "path", path, "error", rmErr.Error())
			}
			j, resumed, err := createFreshJournal(path, identity)
			if j != nil {
				j.discardedOldFormat = true
			}
			return j, resumed, err
		}
		if identityMatches && time.Since(header.CreatedAt) <= maxAge {
			var replay *journalSpool
			if builder != nil {
				var err error
				replay, err = builder.finish(read)
				if err != nil {
					return nil, false, err
				}
			}
			writable := true
			tailFull := false
			if read.tornAt != noTornTail {
				slog.Warn("ignoring a torn last line in the backup journal. Breeze will check stored files again.",
					"path", path, "offset", read.tornAt, "verificationRecordsDropped", read.dropped)
				if repairErr := journalTailRepairFn(path, read.tornAt, header); repairErr != nil {
					// The disk may well still be full. What the journal holds is
					// worth far more than what this run could add: resume from it
					// and write nothing (a journal with no file refuses writes),
					// since an append would land on the fragment. The tear stays
					// for the next open, which tries again.
					slog.Warn("could not repair a torn backup journal; resuming without checkpointing this run",
						"path", path, "offset", read.tornAt, "error", repairErr.Error())
					writable = false
					tailFull = localDiskFull(repairErr)
				}
			}
			var f *os.File
			var openErr error
			if writable {
				// The exclusive lock lets us seek once. On Windows O_APPEND
				// drops write access needed to flush the file to disk.
				f, openErr = path.root.OpenFile(path.name, os.O_WRONLY, 0o600)
				if openErr == nil {
					if _, openErr = f.Seek(0, io.SeekEnd); openErr != nil {
						_ = f.Close()
					}
				}
			}
			if openErr == nil {
				var resumedBytes int64
				if replay != nil {
					resumedBytes = replay.resumedBytes
				}
				for _, entry := range read.entries {
					resumedBytes += entry.Size
				}
				j := &snapshotJournal{
					file:              f,
					path:              path.String(),
					location:          path,
					snapshotID:        header.SnapshotID,
					identity:          identity,
					entries:           read.entries,
					verifications:     read.verifications,
					resumedBytesTotal: resumedBytes,
					replay:            replay,
					resumed:           true,
					createdAt:         header.CreatedAt,
					header:            header,
				}
				if writable {
					j.writer = bufio.NewWriter(journalOutput(f))
					j.syncFile = f.Sync
				}
				j.tailUnrepaired = !writable
				j.tailFull = tailFull
				return j, true, nil
			}
			if replay != nil {
				if err := replay.Close(); err != nil {
					return nil, false, errors.Join(openErr, err)
				}
			}
			slog.Warn("failed to reopen backup journal for append, starting fresh",
				"path", path, "error", openErr.Error())
		} else {
			// Either stale (identity matches, but the run is too old to
			// trust) or an identity mismatch (the file at this path — whose
			// name is itself derived from identity, so a mismatch should
			// only ever happen via a hash collision or file tampering —
			// claims a different identity than expected). Both get the same
			// treatment: never resume from it. Discard the local file; the
			// caller cleans up the remote prefix for the abandoned snapshot
			// ID (see StaleSnapshotID).
			if !identityMatches {
				slog.Warn("backup journal identity mismatch, discarding",
					"path", path, "want", identityFingerprint(identity), "got", identityFingerprint(header.Identity))
			}
			staleID := header.SnapshotID
			if rmErr := path.remove(); rmErr != nil && !os.IsNotExist(rmErr) {
				slog.Warn("failed to remove stale backup journal", "path", path, "error", rmErr.Error())
			}
			j, resumed, err := createFreshJournal(path, identity)
			if j != nil {
				j.staleSnapshotID = staleID
				if !identityMatches {
					j.discardedOtherRun = "destination"
				}
			}
			return j, resumed, err
		}
	} else if !os.IsNotExist(readErr) {
		// Any read or parse failure scanJournal reports is corruption, and the
		// file is discarded whole. A torn last line is not one of them, see
		// journal_tail.go.
		slog.Warn("discarding corrupt backup journal", "path", path, "error", readErr.Error())
		if rmErr := path.remove(); rmErr != nil && !os.IsNotExist(rmErr) {
			slog.Warn("failed to remove corrupt backup journal", "path", path, "error", rmErr.Error())
		}
	}

	return createFreshJournal(path, identity)
}

// journalRead is what scanJournal found in a journal file.
type journalRead struct {
	epoch    uint64
	consume  journalConsumer
	writeErr error
	header   journalHeader
	// entries holds the resumed entries, last-entry-wins across repeated
	// sourcePaths.
	entries map[string]SnapshotFile
	// verifications holds the entries' records.
	verifications map[string]journalVerification
	// generation interns the records' base generation, see internVerification.
	generation string
	// tornAt is the byte offset of a torn last line (see journal_tail.go), or
	// noTornTail. The caller repairs the tail before appending to the file.
	tornAt int64
	// Streaming replay collapses repeated entries after this scan.
	dropped int
}

type journalConsumer func(journalEntryLine, []byte, uint64) error

// Test seam for counting complete journal reads across a resume pass.
var openJournalReader = func(p journalPath) (*os.File, error) { return p.root.Open(p.name) }

// scanJournal reads and validates an existing journal file at path. A torn last
// line (see journal_tail.go) is ignored, along with every verification record.
// Any other malformed line, and any malformed header, is reported as an error so
// the caller discards the whole file rather than resuming from a state it cannot
// account for.
func scanJournal(path journalPath, consume journalConsumer) (*journalRead, error) {
	f, err := openJournalReader(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()

	lines := &journalLines{}
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	scanner.Split(lines.split)

	if !scanner.Scan() {
		if scanErr := scanner.Err(); scanErr != nil {
			return nil, scanErr
		}
		return nil, fmt.Errorf("backup journal %s is empty", path)
	}
	// The header is never tolerated: without it there is no snapshot to resume.
	if !lines.terminated {
		return nil, errors.New("backup journal header is unterminated")
	}
	r := &journalRead{consume: consume, tornAt: noTornTail}
	if consume == nil {
		r.entries = make(map[string]SnapshotFile)
	}
	if err := json.Unmarshal(scanner.Bytes(), &r.header); err != nil {
		return nil, fmt.Errorf("backup journal header: %w", err)
	}
	if r.header.SnapshotID == "" {
		return nil, fmt.Errorf("backup journal header missing snapshotId")
	}

	for scanner.Scan() {
		if !lines.terminated {
			r.tornAt = lines.start
			break
		}
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		if err := r.applyLine(line); err != nil {
			// A spool failure is never a torn journal tail.
			if r.writeErr != nil {
				return nil, r.writeErr
			}
			start := lines.start
			for scanner.Scan() {
				if len(scanner.Bytes()) > 0 {
					return nil, err
				}
			}
			r.tornAt = start
			break
		}
	}
	if err := scanner.Err(); err != nil {
		// An oversized line is torn on the same terms as any other: only as the
		// last line. Past a malformed line it is one line too many.
		if !errors.Is(err, bufio.ErrTooLong) || r.tornAt != noTornTail {
			return nil, err
		}
		unterminated, readErr := unterminatedFrom(f, lines.next)
		if readErr != nil {
			return nil, readErr
		}
		if !unterminated {
			return nil, err
		}
		r.tornAt = lines.next
	}
	if r.tornAt != noTornTail {
		r.dropped = len(r.verifications)
		r.verifications = nil
	}
	return r, nil
}

// applyLine folds one line after the header into r, leaving r as it was when the
// line is malformed.
func (r *journalRead) applyLine(line []byte) error {
	if bytes.HasPrefix(line, journalHeaderUpdatePrefix) {
		var update journalHeaderUpdate
		if err := json.Unmarshal(line, &update); err != nil {
			return fmt.Errorf("backup journal header update: %w", err)
		}
		applyHeaderUpdate(&r.header, update.HeaderUpdate)
		if !update.HeaderUpdate.VerificationAware {
			// Either an older helper had this journal after a rollback, and may
			// have overwritten objects these records vouch for without retracting
			// them, or this is a repaired tear (see repairJournalTail).
			r.verifications = nil
			r.epoch++
		}
		return nil
	}
	var entry journalEntryLine
	if err := json.Unmarshal(line, &entry); err != nil {
		return fmt.Errorf("backup journal entry: %w", err)
	}
	if r.consume != nil {
		r.writeErr = r.consume(entry, line, r.epoch)
		return r.writeErr
	}
	// Keyed by journalEntryKey (OriginalPath when VSS rewrote SourcePath,
	// else SourcePath itself), matching Record's keying below — a reload
	// must key entries the same way a live run does, or a resumed
	// journal's entries become unreachable by Lookup. last-entry-wins.
	key := journalEntryKey(entry.SnapshotFile)
	r.entries[key] = entry.SnapshotFile
	// This pass reads every object back, so it has no use for the proof of an
	// ordinary upload and does not hold millions of them in memory.
	if entry.Verification == nil || entry.Verification.ordinaryUpload() {
		// A line without a record supersedes the one before it.
		delete(r.verifications, key)
		return nil
	}
	internVerification(entry.Verification, &r.generation)
	if r.verifications == nil {
		r.verifications = make(map[string]journalVerification)
	}
	r.verifications[key] = *entry.Verification
	return nil
}

// createFreshJournal creates a brand new journal file at path (truncating
// any existing content — callers have already decided the old content
// isn't usable) with a fresh snapshot ID and writes its header line.
func createFreshJournal(path journalPath, identity string) (*snapshotJournal, bool, error) {
	return createFreshJournalWithID(path, identity, "")
}

// journalOutput lets tests fail journal writes independently of workspace writes.
var journalOutput = func(f *os.File) io.Writer { return f }

// createFreshJournalWithID is createFreshJournal naming the snapshot the
// journal checkpoints; "" mints a fresh id (a brokered write passes the id
// the control plane issued).
func createFreshJournalWithID(path journalPath, identity, snapshotID string) (*snapshotJournal, bool, error) {
	if snapshotID == "" {
		snapshotID = newSnapshotID()
	}
	f, err := path.root.OpenFile(path.name, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return nil, false, fmt.Errorf("failed to create backup journal: %w", err)
	}

	header := journalHeader{
		SnapshotID:    snapshotID,
		CreatedAt:     time.Now().UTC(),
		Identity:      identity,
		FormatVersion: journalFormatVersion,
	}
	headerLine, err := json.Marshal(header)
	if err != nil {
		_ = f.Close()
		return nil, false, fmt.Errorf("failed to encode backup journal header: %w", err)
	}
	output := journalOutput(f)
	if _, err := output.Write(append(headerLine, '\n')); err != nil {
		_ = f.Close()
		return nil, false, fmt.Errorf("failed to write backup journal header: %w", err)
	}

	if err := syncFreshJournal(f, path.root); err != nil {
		_ = f.Close()
		return nil, false, fmt.Errorf("could not save the new backup journal to disk: %w", err)
	}
	return &snapshotJournal{
		syncFile:   f.Sync,
		file:       f,
		writer:     bufio.NewWriter(output),
		path:       path.String(),
		location:   path,
		snapshotID: header.SnapshotID,
		identity:   identity,
		createdAt:  header.CreatedAt,
		header:     header,
	}, false, nil
}

// DiscardedOldFormat reports whether Open discarded a journal written in an
// older format (see journalFormatVersion) instead of resuming it.
func (j *snapshotJournal) DiscardedOldFormat() bool {
	return j != nil && j.discardedOldFormat
}

// Header returns a copy of the journal's current header.
func (j *snapshotJournal) Header() journalHeader {
	if j == nil {
		return journalHeader{}
	}
	h := j.header
	h.PublishedObjects = append([]PublishedObject(nil), j.header.PublishedObjects...)
	return h
}

// DiscardedOtherRun returns what differed when a journal written for another
// run was discarded instead of resumed, or "".
func (j *snapshotJournal) DiscardedOtherRun() string {
	if j == nil {
		return ""
	}
	return j.discardedOtherRun
}

// BindRun binds the journal to the dispatched job and base of this run.
// Resume is per job: a journal written for a different job or dispatched
// base is discarded and a fresh one (new snapshot id, no entries) takes its
// place, so every entry a run inherits was produced under the same job and
// base decision as the snapshot it completes. (A journal for a different
// destination is already discarded when it is opened.) Call it right after
// opening, before the journal's state is used. Only a brokered write can
// carry an unfinished snapshot across jobs, and only when the control plane
// allows it (bindBrokeredJournal, ContinueRun); every other destination
// restarts from zero on a new job. If the fresh journal cannot be created the
// error wraps errJournalUnusable and the caller must drop this journal; any other
// error is a lost header update, which the caller may log and carry on from.
func (j *snapshotJournal) BindRun(jobID, dispatchedBaseSnapshotID string) error {
	if j == nil {
		return nil
	}
	if j.resumed {
		reason := ""
		switch {
		case j.header.JobID != jobID:
			reason = "job"
		case j.header.DispatchedBaseSnapshotID != dispatchedBaseSnapshotID:
			reason = "dispatched base"
		}
		if reason == "" {
			return nil
		}
		slog.Warn("discarding a checkpoint journal written for another run",
			"snapshotId", j.snapshotID, "differs", reason)
		if err := j.restartFresh(); err != nil {
			return err
		}
		j.discardedOtherRun = reason
	}
	j.header.JobID = jobID
	j.header.DispatchedBaseSnapshotID = dispatchedBaseSnapshotID
	return j.rewriteHeader()
}

// restartFresh replaces the journal's content with a fresh journal (new
// snapshot id, no entries) at the same path, or fails as restartFreshWithID
// describes. The discarded snapshot's partial prefix is left to the server's
// manifest-less-prefix cleanup.
func (j *snapshotJournal) restartFresh() error {
	return j.restartFreshWithID("")
}

// errJournalUnusable reports that the checkpoint journal could not be restarted,
// so it holds no resume state and no open file (see restartFreshWithID). The run
// proceeds without one.
var errJournalUnusable = errors.New("checkpoint journal could not be restarted")

// restartFreshWithID is restartFresh under a given snapshot id ("" mints one).
//
// The caller has already decided the old content must not be used, so a create
// that fails still discards it: the journal keeps nothing of the old run in
// memory, and with no file behind it every later append is refused. The error
// wraps errJournalUnusable, and the run must drop the journal rather than carry
// on with it. Whether the old file survives depends on how far the create got. A
// later open finds it empty and starts afresh, or finds it intact and treats it
// as usual: another job or base discards it, and the job that wrote it resumes it,
// since this run wrote nothing to its snapshot.
func (j *snapshotJournal) restartFreshWithID(snapshotID string) error {
	j.stopSync(false)
	if j.file != nil {
		_ = j.file.Close()
		j.file = nil
	}
	fresh, _, err := journalRestartCreateFn(j.location, j.identity, snapshotID)
	if err != nil {
		j.clearResumeState(snapshotID)
		return fmt.Errorf("%w: %w", errJournalUnusable, err)
	}
	j.file = fresh.file
	j.syncFile = fresh.syncFile
	j.writer = fresh.writer
	j.tailUnrepaired = false
	j.tailFull = false
	j.snapshotID = fresh.snapshotID
	j.header = fresh.header
	j.createdAt = fresh.createdAt
	j.entries = nil
	j.verifications = nil
	j.current = nil
	j.recent = [2]*journalEntryLine{}
	j.discardReplay()
	j.resumedBytesTotal = 0
	j.resumed = false
	j.continuedFromOtherJob = false
	return nil
}

// clearResumeState leaves the journal as a restart that could not create its
// file does: no entries, no records, and a new snapshot identity, so nothing
// still names the run being discarded.
func (j *snapshotJournal) clearResumeState(snapshotID string) {
	if snapshotID == "" {
		snapshotID = newSnapshotID()
	}
	j.writer = nil
	j.snapshotID = snapshotID
	j.header = journalHeader{
		SnapshotID:    snapshotID,
		CreatedAt:     time.Now().UTC(),
		Identity:      j.identity,
		FormatVersion: journalFormatVersion,
	}
	j.createdAt = j.header.CreatedAt
	j.entries = nil
	j.verifications = nil
	j.current = nil
	j.recent = [2]*journalEntryLine{}
	j.discardReplay()
	j.resumedBytesTotal = 0
	j.resumed = false
	j.continuedFromOtherJob = false
}

// journalRestartCreateFn is a test seam over createFreshJournalWithID for a
// restart only, so a create that fails can be exercised while the journal it
// would replace opens normally.
var journalRestartCreateFn = createFreshJournalWithID

// setJournalRestartCreateFnForTest overrides journalRestartCreateFn. Call the
// returned restore func (typically via defer) to put the real create back.
func setJournalRestartCreateFnForTest(fn func(path, identity, snapshotID string) (*snapshotJournal, bool, error)) (restore func()) {
	old := journalRestartCreateFn
	journalRestartCreateFn = func(p journalPath, id, snapshot string) (*snapshotJournal, bool, error) {
		return fn(p.String(), id, snapshot)
	}
	return func() { journalRestartCreateFn = old }
}

// ContinueRun binds a resumed journal to this run's job WITHOUT discarding
// its entries: the control plane let this run continue the unpublished
// snapshot (a brokered write). When it was an earlier job's — takeover, or
// the journal names another job — the earlier job's entries are reused only
// after the stored objects are checked (VerifyStoredEntries), and its control
// objects are rebuilt rather than adopted.
func (j *snapshotJournal) ContinueRun(jobID, dispatchedBaseSnapshotID string, takeover bool) error {
	if j == nil {
		return nil
	}
	if takeover || j.header.JobID != jobID {
		j.continuedFromOtherJob = true
		j.header.VerifyStoredEntries = true
		// Invalidate the publication in the same synced line as the
		// ownership change, even when the server alone reports a takeover.
		j.clearAttempt()
	}
	j.header.JobID = jobID
	j.header.DispatchedBaseSnapshotID = dispatchedBaseSnapshotID
	return j.rewriteHeader()
}

// VerifyStoredEntries reports whether a resumed entry must also match the
// stored object before it is reused (see ContinueRun).
func (j *snapshotJournal) VerifyStoredEntries() bool {
	return j != nil && j.header.VerifyStoredEntries
}

// ContinuedFromOtherJob reports whether this run took over a snapshot an
// earlier job was writing (see ContinueRun).
func (j *snapshotJournal) ContinuedFromOtherJob() bool {
	return j != nil && j.continuedFromOtherJob
}

// StartAttempt starts this run's attempt at the journal's snapshot: it drops
// the base decision and control objects an earlier attempt of the same job
// recorded (the adoption check, which needs them, runs before this).
// Uploaded entries are kept. Best effort, like every journal write.
func (j *snapshotJournal) StartAttempt() error {
	if j == nil {
		return nil
	}
	j.clearAttempt()
	return j.rewriteHeader()
}

func (j *snapshotJournal) clearAttempt() {
	j.header.BaseDecided = false
	j.header.ParentSnapshotID = ""
	j.header.PublishedObjects = nil
	j.header.ManifestJobID = ""
}

// RecordBaseDecision records the base this run actually uses ("" = a full
// run), before any object referencing it is published.
func (j *snapshotJournal) RecordBaseDecision(parentSnapshotID string) error {
	if j == nil {
		return nil
	}
	j.header.BaseDecided = true
	j.header.ParentSnapshotID = parentSnapshotID
	return j.rewriteHeader()
}

// RecordPublishedObject records a control object this run is about to
// upload, replacing any earlier record for the same role.
func (j *snapshotJournal) RecordPublishedObject(obj PublishedObject) error {
	if j == nil {
		return nil
	}
	objects := make([]PublishedObject, 0, len(j.header.PublishedObjects)+1)
	for _, o := range j.header.PublishedObjects {
		if o.Role != obj.Role {
			objects = append(objects, o)
		}
	}
	j.header.PublishedObjects = append(objects, obj)
	if obj.Role == AttestationRoleManifest {
		j.header.ManifestJobID = j.header.JobID
	}
	return j.rewriteHeader()
}

// journalHeaderUpdate is a journal line that replaces the header's run
// bindings and published control objects (everything but the snapshot id,
// creation time, identity and format, which never change). Appending it is
// one flushed line, however large the journal already is.
type journalHeaderUpdate struct {
	HeaderUpdate journalHeader `json:"headerUpdate"`
}

var journalHeaderUpdatePrefix = []byte(`{"headerUpdate":`)

// Keep the lease, replay and file for normal cleanup. Return the original
// error so a failed verification retraction still invalidates old evidence.
func (j *snapshotJournal) writeFailure(err error) error {
	if j.onFull != nil && localDiskFull(err) {
		j.writer = nil
		j.onFull()
	}
	return err
}

// rewriteHeader records j.header by appending a header-update line; the
// latest one wins when the journal is read back (see scanJournal).
func (j *snapshotJournal) rewriteHeader() error {
	if j.file == nil || j.writer == nil {
		return errors.New("backup journal is closed")
	}
	j.header.VerificationAware = true
	line, err := json.Marshal(journalHeaderUpdate{HeaderUpdate: j.header})
	if err != nil {
		return fmt.Errorf("failed to encode backup journal header update: %w", err)
	}
	if _, err := j.writer.Write(append(line, '\n')); err != nil {
		slog.Warn("failed to write backup journal header update", "path", j.path, "error", err.Error())
		return j.writeFailure(err)
	}
	if err := j.writer.Flush(); err != nil {
		slog.Warn("failed to flush backup journal header update", "path", j.path, "error", err.Error())
		return j.writeFailure(err)
	}
	if err := j.checkpoint(true); err != nil {
		return j.writeFailure(err)
	}
	return nil
}

// applyHeaderUpdate folds a header-update line into header.
func applyHeaderUpdate(header *journalHeader, update journalHeader) {
	header.JobID = update.JobID
	header.DispatchedBaseSnapshotID = update.DispatchedBaseSnapshotID
	header.BaseDecided = update.BaseDecided
	header.ParentSnapshotID = update.ParentSnapshotID
	header.PublishedObjects = update.PublishedObjects
	header.ManifestJobID = update.ManifestJobID
	header.VerifyStoredEntries = update.VerifyStoredEntries
}

// StaleSnapshotID returns the snapshot ID of a stale journal that Open
// discarded in favor of a fresh one, and whether one existed. Callers use
// this to best-effort clean up the abandoned remote prefix.
func (j *snapshotJournal) StaleSnapshotID() (string, bool) {
	if j == nil || j.staleSnapshotID == "" {
		return "", false
	}
	return j.staleSnapshotID, true
}

// Record appends f as a successfully uploaded file, flushing so the entry
// is durably visible to a later process (e.g. a crashed-and-restarted
// agent) without waiting for Close/Complete/Abandon. Per-line fsync is
// deliberately skipped as overkill; periodic syncs bound the tail a power
// loss can discard (see journal_sync.go).
//
// A write failure here is logged and returned but must NOT be treated as
// fatal by the caller — a journal is a checkpoint, not a correctness
// requirement: a dead journal degrades resume to "start fresh next time,"
// it never fails the backup in progress.
func (j *snapshotJournal) Record(f SnapshotFile) error {
	if j == nil {
		return nil
	}
	return j.recordUpload(f, f)
}

// recordUpload appends line for the uploaded file f, see Record.
func (j *snapshotJournal) recordUpload(f SnapshotFile, line any) error {
	if j.file == nil {
		return errors.New("backup journal is closed")
	}
	if !f.HasContent() {
		// Content-less entries (symlinks/directories) are rebuilt from the
		// live filesystem on every run, never resumed from a checkpoint —
		// see contentlessEntry's doc comment (snapshot.go).
		return nil
	}
	if err := j.appendLine(line); err != nil {
		return err
	}
	if j.appendOnly {
		j.rememberAppend(journalEntryLine{SnapshotFile: f}, true)
		if j.currentFor(journalEntryKey(f)) != nil {
			j.current = j.recent[0]
		}
		return nil
	}
	if j.entries == nil {
		j.entries = make(map[string]SnapshotFile)
	}
	// Keyed by journalEntryKey, not always f.SourcePath: under VSS,
	// SourcePath is a fresh per-run shadow-copy device path, so keying on it
	// directly would mean run 2 never matches anything run 1 recorded — see
	// journalEntryKey and backupFile.originalPath. last-entry-wins on reload.
	j.entries[journalEntryKey(f)] = f
	// This upload is what the object holds now; whatever was verified about
	// the one before says nothing about it. Its line carries no record, so the
	// same goes for a reload.
	delete(j.verifications, journalEntryKey(f))
	return nil
}

// appendLine writes one data line and flushes it, see Record.
func (j *snapshotJournal) appendLine(line any) error {
	return j.writeLine(line, false)
}

func (j *snapshotJournal) writeLine(line any, syncNow bool) error {
	if j.file == nil || j.writer == nil {
		return errors.New("backup journal is closed")
	}
	raw, err := json.Marshal(line)
	if err != nil {
		slog.Warn("failed to encode backup journal entry", "path", j.path, "error", err.Error())
		return err
	}
	if _, err := j.writer.Write(append(raw, '\n')); err != nil {
		slog.Warn("failed to write backup journal entry", "path", j.path, "error", err.Error())
		return j.writeFailure(err)
	}
	if err := j.writer.Flush(); err != nil {
		slog.Warn("failed to flush backup journal entry", "path", j.path, "error", err.Error())
		return j.writeFailure(err)
	}
	if err := j.checkpoint(syncNow); err != nil {
		return j.writeFailure(err)
	}
	return nil
}

// Lookup reports whether a prior run's journal already recorded key (see
// journalEntryKey / journalLookupKey — OriginalPath when VSS is active,
// else SourcePath) with exactly this size and modTime — the resume-match
// rule. A changed file (different size or modTime) is a miss: it will be
// re-uploaded, and its new entry supersedes the old one on the next Record.
func (j *snapshotJournal) Lookup(key string, size int64, modTime time.Time) (SnapshotFile, bool) {
	if j == nil {
		return SnapshotFile{}, false
	}
	var entry SnapshotFile
	var ok bool
	if line := j.currentFor(key); line != nil {
		entry, ok = line.SnapshotFile, true
	} else {
		entry, ok = j.entries[key]
	}
	if !ok || entry.Size != size || !entry.ModTime.Equal(modTime) {
		return SnapshotFile{}, false
	}
	return entry, true
}

// foldCollidingKeys returns the BackupPaths of every entry this journal
// holds (matched by this run's walk or not) that folds onto another entry's
// distinct BackupPath — see foldCollidingBackupPaths. Only a journal written
// by a pre-#5582 agent can hold such a pair; on a case-insensitive store the
// shared object holds whichever twin landed last, so the caller must not
// resume either of them. nil for a nil journal or no collisions.
func (j *snapshotJournal) foldCollidingKeys() map[string]bool {
	if j == nil || len(j.entries) == 0 {
		return nil
	}
	all := make([]SnapshotFile, 0, len(j.entries))
	for _, e := range j.entries {
		all = append(all, e)
	}
	return foldCollidingBackupPaths(all)
}

// ResumedBytes returns the total size of the entries loaded from a resumed
// journal (0 for a fresh journal). It reflects the state at Open time only
// — later Record calls in the same run do not change it — so callers should
// read it once, before the upload loop starts, to seed progress reporting.
func (j *snapshotJournal) ResumedBytes() int64 {
	if j == nil {
		return 0
	}
	return j.resumedBytesTotal
}

// Age reports how long ago this journal was originally created (the
// header's CreatedAt, unaffected by resume — see the createdAt field doc).
// A nil journal reports zero age.
func (j *snapshotJournal) Age() time.Duration {
	if j == nil || j.createdAt.IsZero() {
		return 0
	}
	return time.Since(j.createdAt)
}

// journalRemoveFn is a test seam over os.Remove so Complete's Remove-failure
// (poison) path can be exercised deterministically regardless of process
// privilege — a read-only parent dir does not block removal when the test runs
// as root, so a seam is the only reliable way to force the failure.
var journalRemoveFn = journalPath.remove

// setJournalRemoveFnForTest overrides journalRemoveFn so tests can force
// Complete's remove-failure (poison) path deterministically. Call the returned
// restore func (typically via defer) to put os.Remove back.
func setJournalRemoveFnForTest(fn func(string) error) (restore func()) {
	old := journalRemoveFn
	journalRemoveFn = func(p journalPath) error { return fn(p.String()) }
	return func() { journalRemoveFn = old }
}

// Complete marks the run as fully successful: closes the journal file and
// removes it. Call this only after the snapshot manifest has been uploaded
// — the point at which the snapshot is restorable and the checkpoint is no
// longer needed.
//
// If the remove fails (e.g. a read-only parent dir), the file survives on disk
// still carrying the COMPLETED snapshot's ID and a valid header. Left as-is,
// the NEXT run would RESUME it — same snapshot ID, changed files uploaded into
// the already-completed prefix, manifest.json overwritten — silently mutating a
// historical restore point. To prevent that, Complete poisons the file
// (truncates it to empty) so it can never be resumed: openRunJournal reads
// an empty journal as corrupt and discards it, starting fresh with no resume
// and no stale-prefix cleanup. Truncating the FILE needs only file-level write
// permission, which survives the read-only PARENT dir that blocked the remove.
func (j *snapshotJournal) Complete() error {
	if j == nil {
		return nil
	}
	defer j.lock.release()
	defer j.discardReplay()
	j.stopSync(false)
	var closeErr error
	if j.file != nil {
		closeErr = j.file.Close()
	}
	if rmErr := journalRemoveFn(j.location); rmErr != nil && !os.IsNotExist(rmErr) {
		poisonErr := poisonJournalFile(j.location)
		return errors.Join(closeErr, rmErr, poisonErr)
	}
	return closeErr
}

// poisonJournalFile renders the journal at path permanently non-resumable by
// truncating it to empty. openRunJournal treats an empty journal as
// corrupt — discarding it and starting a fresh run — rather than resuming a
// COMPLETED snapshot's ID. Used by Complete when the remove fails.
func poisonJournalFile(path journalPath) error {
	f, err := path.root.OpenFile(path.name, os.O_WRONLY|os.O_TRUNC, 0)
	if err != nil {
		return fmt.Errorf("failed to poison completed backup journal %s: %w", path, err)
	}
	return errors.Join(syncJournalHandle(f), f.Close())
}

// Abandon closes the journal file handle but keeps the file on disk: the
// partial remote upload prefix plus the journal together ARE the resume
// state for a stopped or failed run. Call this on every exit path except a
// fully successful Complete.
func (j *snapshotJournal) Abandon() {
	if j == nil {
		return
	}
	defer j.lock.release()
	defer j.discardReplay()
	if j.file == nil {
		return
	}
	j.stopSync(true)
	if err := j.file.Close(); err != nil {
		slog.Warn("failed to close backup journal", "path", j.path, "error", err.Error())
	}
}

func (j *snapshotJournal) closeReplay() error {
	if j.replay == nil {
		return nil
	}
	replay := j.replay
	j.replay = nil
	return replay.Close()
}

func (j *snapshotJournal) discardReplay() {
	if err := j.closeReplay(); err != nil {
		slog.Warn("failed to remove journal replay runs", "error", err.Error())
	}
}
