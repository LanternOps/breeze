package backup

import (
	"context"
	"errors"
	"fmt"
	"io"
	"iter"
	"log/slog"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// Verification records (#11043). A resume pass re-hashes every journaled source
// file and, for a snapshot continued from another job, reads every stored object
// back before the first upload. On a large selection that outlasts the job's
// storage session, and without a record of it the next job starts over, so the
// run never reaches its uploads. These records let the next job carry on where
// the pass stopped.
//
// A record is a journal entry line written again with one more member:
//
//	{...the SnapshotFile fields..., "verification":{"storedObjectCheck":"ok","verifiedAt":"...","baseGeneration":"..."}}
//
// The size, modification time and content hash it vouches for are that line's
// own size, modTime and checksum, so they cannot disagree with the entry.
//
// Compatibility, in both directions, without a format bump (see
// journalFormatVersion):
//   - A line with no record, from any earlier helper or from an upload, means
//     never verified: the entry gets the full check, once.
//   - An older helper ignores the member and last-entry-wins hands it the entry
//     it had, so a rollback costs a full check and nothing else. Whatever it
//     appends cannot be trusted to keep records honest (it does not know to
//     retract them before overwriting an object), so scanJournal drops every
//     record older than a header update that lacks VerificationAware.
//   - A torn last line drops every record too, since it may be a lost retraction
//     (see journal_tail.go). The entries stay.
//
// What a record does not prove: the source can change without moving its size or
// modification time, and a stored object can change in place while its key stays
// listed. Skipping accepts both inside the window. The source side is the trust
// decideFile already places in size and modification time when it references an
// older snapshot's object; the stored side is bounded by storedCheckMaxAge and
// confirmStoredBeforePublish.

// storedObjectCheck is the verdict of reading a journaled object back.
type storedObjectCheck string

const (
	// storedCheckNone: not read back, or the read failed. An I/O error is
	// not a verdict about the object.
	storedCheckNone     storedObjectCheck = ""
	storedCheckOK       storedObjectCheck = "ok"
	storedCheckMissing  storedObjectCheck = "missing"
	storedCheckMismatch storedObjectCheck = "mismatch"
)

const (
	// storedCheckMaxAge is how long a stored object's "ok" is trusted before
	// it is read back again. A constant until a backup policy can set it.
	//
	// journalMaxAge is also 7 days and a journal is refused past it, so today
	// this cannot expire on a journal that opened: it is a backstop, and it
	// starts to matter once a policy sets it below journalMaxAge.
	storedCheckMaxAge = 7 * 24 * time.Hour

	// racyModTimeMargin keeps a file written moments before it was hashed out
	// of the records: another write within the same timestamp tick would
	// leave size and modification time unchanged (git's "racy" problem). Long
	// enough for coarse clocks (2 s on FAT) and lazily updated timestamps.
	racyModTimeMargin = time.Minute

	// verificationSemantics is mixed into every base generation. Change it
	// when what a record proves changes, and older records stop counting.
	verificationSemantics = "1"
)

// journalVerification is what a resume pass proved about an entry. A record
// exists only after the source hashed to the entry's checksum, so it always
// stands for that, whatever StoredObjectCheck says.
type journalVerification struct {
	// Upload alone never sets VerifiedAt or BaseGeneration. In particular an
	// older verifier must still hash the source when it sees this line.
	Upload            *uploadEvidence   `json:"upload,omitempty"`
	StoredObjectCheck storedObjectCheck `json:"storedObjectCheck,omitempty"`
	// VerifiedAt is when the record was written. Only a stored "ok" has its age
	// judged, and that write is the read that produced it: reusing a record
	// never rewrites it, so reuse cannot renew the "ok".
	VerifiedAt time.Time `json:"verifiedAt"`
	// BaseGeneration is the context the evidence holds in, see
	// journalBaseGeneration.
	BaseGeneration string `json:"baseGeneration"`
}

// journalEntryLine is a journal data line: an entry, with its record if it has
// one. Journal-only: SnapshotFile itself goes into manifests.
type journalEntryLine struct {
	SnapshotFile
	maskedVerification bool                 // proof suppressed by a torn tail, never valid for reuse
	joinedSeq          uint64               // evidence sequence at visit start, never serialized
	tainted            bool                 // replay only, never serialized
	position           uint64               // resume traversal only: one-based place in the plan
	source             string               // resume traversal only: the file to read ahead, "" for none
	Verification       *journalVerification `json:"verification,omitempty"`
	// StoreProof is the MD5 the store answered an ordinary upload with, which
	// equalled that of the bytes sent. It lets HEAD answer for the object
	// instead of a full read, and nothing else: the source is still read. The
	// proof of a seed upload (Verification.Upload) also spares a seed resume
	// that read, so this one is kept outside Verification, where a seed resume
	// does not look and an older helper, which ignores the member, finds the
	// plain line it would have written.
	//
	// It is no record. It is checked against the store when it is used, so
	// replacing the object needs no retraction, and a torn tail or an older
	// helper in between does not void it. The in-memory pass does not load it.
	StoreProof *uploadEvidence `json:"storeProof,omitempty"`
}

// journalBaseGeneration identifies what a record was verified against: the
// snapshot whose prefix holds the object and the base the control plane
// dispatched. The base the run ended up using is left out on purpose: journal
// entries are objects under the snapshot's own prefix, whatever the base, and a
// transient failure to read the previous manifest must not cost a re-verify.
func journalBaseGeneration(snapshotID, dispatchedBaseSnapshotID string) string {
	return identityFingerprint(verificationSemantics + "\x00" + snapshotID + "\x00" + dispatchedBaseSnapshotID)
}

func (j *snapshotJournal) baseGeneration() string {
	return journalBaseGeneration(j.snapshotID, j.header.DispatchedBaseSnapshotID)
}

// internVerification points a record read from disk at shared strings: a
// journal can hold millions of them, all with the same generation.
func internVerification(v *journalVerification, generation *string) {
	if v.BaseGeneration == *generation {
		v.BaseGeneration = *generation
	} else {
		*generation = v.BaseGeneration
	}
	switch v.StoredObjectCheck {
	case storedCheckOK:
		v.StoredObjectCheck = storedCheckOK
	case storedCheckMissing:
		v.StoredObjectCheck = storedCheckMissing
	case storedCheckMismatch:
		v.StoredObjectCheck = storedCheckMismatch
	}
}

// recordVerification appends entry with its record, flushed like Record so a
// pass killed at any point keeps everything before it.
func (j *snapshotJournal) recordVerification(entry SnapshotFile, v journalVerification) error {
	if j == nil {
		return nil
	}
	key := journalEntryKey(entry)
	next := journalEntryLine{SnapshotFile: entry, Verification: &v}
	if line := j.currentFor(key); line != nil && v.StoredObjectCheck == storedCheckNone && line.BackupPath == entry.BackupPath {
		// The object was not looked at: what the store said about its upload
		// still helps the job that will.
		next.StoreProof = line.StoreProof
	}
	if err := j.appendEvidenceLine(key, next); err != nil {
		return err
	}
	if j.appendOnly {
		j.current = j.recent[0]
		return nil
	}
	if j.verifications == nil {
		j.verifications = make(map[string]journalVerification)
	}
	j.verifications[key] = v
	return nil
}

func (j *snapshotJournal) sameKey(f SnapshotFile, key string) bool {
	name := journalEntryKey(f)
	return name == key || j.replay != nil && j.replay.names.liveKey(name) == j.replay.names.liveKey(key)
}

func (j *snapshotJournal) currentFor(key string) *journalEntryLine {
	if j.current != nil && j.sameKey(j.current.SnapshotFile, key) {
		return j.current
	}
	return nil
}

// Keep the last write and its immediate predecessor so a displaced
// visit can still retract the newest metadata without a per-file index.
// Plain uploads also count because they replace an entry and its proof.
func (j *snapshotJournal) rememberAppend(line journalEntryLine, replacement bool) {
	j.evidenceSeq++
	if replacement {
		j.replacementSeq = j.evidenceSeq
	}
	line.joinedSeq = j.evidenceSeq
	j.recent[1], j.recent[0] = j.recent[0], &line
}

// If an older write is unaccounted for, a stale replay cannot safely
// supersede it. The caller must poison instead of appending that replay.
func (j *snapshotJournal) latestForClear(key string, prior *journalEntryLine) *journalEntryLine {
	if prior == nil {
		return nil
	}
	for _, line := range j.recent {
		if line == nil || line.joinedSeq <= prior.joinedSeq {
			return prior
		}
		if j.sameKey(line.SnapshotFile, key) {
			return line
		}
	}
	// Clears alone can neither introduce new metadata nor add trust.
	// A drain of arbitrarily many retractions therefore needs no history.
	if j.replacementSeq > prior.joinedSeq && j.evidenceSeq-prior.joinedSeq > uint64(len(j.recent)) {
		return nil
	}
	return prior
}

// clearVerification retracts key's record. The caller is about to upload over
// the object it vouched for, which must happen only after the retraction: if
// that upload dies before Record, nothing may vouch for the object it left.
// The streaming pass supplies the current joined line. A newer record
// written during this key's visit supersedes the replay, even if a plain
// upload for another key intervened. Never search the journal by key.
func (j *snapshotJournal) clearVerification(key string, joined ...journalEntryLine) {
	if j == nil {
		return
	}
	var entry SnapshotFile
	// Only the default journal supports random access by key.
	if j.appendOnly {
		prior := j.currentFor(key)
		if prior == nil && len(joined) == 1 && j.sameKey(joined[0].SnapshotFile, key) {
			// Another evidence write may have displaced this key's newer
			// proof. A redundant plain line is cheaper than losing the journal,
			// but only when we can recover its latest metadata.
			prior = &joined[0]
		}
		// A failed tail repair masks every proof for reuse, but cannot
		// guarantee that a retraction reached disk. Fail closed here too.
		prior = j.latestForClear(key, prior)
		if prior == nil || (j.tailUnrepaired && (prior.maskedVerification || prior.Verification != nil)) {
			j.poisonEvidence(errors.New("cannot safely retract backup verification without a writable joined record"))
			return
		}
		if prior.Verification == nil {
			return
		}
		entry = prior.SnapshotFile
	} else {
		if _, ok := j.verifications[key]; !ok {
			return
		}
		entry = j.entries[key]
	}
	// A plain line supersedes the record, here and in any older reader.
	if err := j.appendEvidenceLine(key, journalEntryLine{SnapshotFile: entry}); err != nil {
		return
	}
	if j.appendOnly {
		j.current = j.recent[0]
		return
	}
	delete(j.verifications, key)
}

// appendEvidenceLine writes a line that changes key's record. If the line
// retracts trust the record holds and the write fails, that record stays on disk
// and may come to vouch for an object it never saw. A journal is never worth
// that, so it is poisoned (see Complete): the next run starts a new snapshot.
// Truncating works where appending failed, on a full disk for one. A write that
// keeps or adds trust is merely lost, like any other journal write: the record
// left behind is still true, and the next job checks again what it does not cover.
func (j *snapshotJournal) appendEvidenceLine(key string, line journalEntryLine) error {
	// The upload can replace the object immediately after clearVerification.
	// Persist its retraction first, even if the rest of the batch is small.
	err := j.writeLine(line, line.Verification == nil)
	if err == nil {
		if j.appendOnly {
			j.rememberAppend(line, line.Verification != nil)
		}
		return nil
	}
	if j.retractsTrust(key, line) {
		j.poisonEvidence(err)
	}
	return err
}

func (j *snapshotJournal) poisonEvidence(err error) {
	if poisonErr := poisonJournalFile(j.location); poisonErr != nil {
		slog.Error("could not retract a backup verification record or poison the journal",
			"path", j.path, "error", errors.Join(err, poisonErr).Error())
	} else {
		slog.Warn("could not retract a backup verification record; discarded the checkpoint journal",
			"path", j.path, "error", err.Error())
	}
}

// retractsTrust reports whether line takes away something key's record lets a
// later job skip: the whole record (a plain line), its upload evidence, or
// its stored "ok". Other changes leave the read-back owing either way.
func (j *snapshotJournal) retractsTrust(key string, line journalEntryLine) bool {
	var old journalVerification
	var ok bool
	if j.appendOnly {
		// Unknown prior evidence cannot justify keeping a failed replacement.
		prior := j.currentFor(key)
		if prior == nil || (j.tailUnrepaired && prior.maskedVerification) || line.Verification == nil {
			return true
		}
		if prior.Verification == nil {
			return false
		}
		old, ok = *prior.Verification, true
	} else {
		old, ok = j.verifications[key]
	}
	if !ok {
		return false
	}
	if line.Verification == nil || (old.Upload != nil && line.Verification.Upload == nil) {
		return true
	}
	return old.StoredObjectCheck == storedCheckOK && line.Verification.StoredObjectCheck != storedCheckOK
}

type uploadEvidence struct {
	Tier   string `json:"tier"`
	Digest string `json:"digest"`
}

func stableDigestSource(e SnapshotFile) bool {
	return !e.Volatile && time.Since(e.ModTime) >= racyModTimeMargin
}

// recordDigestUpload is the seed upload counterpart of Record. Use the
// evidence from WithUploadEvidence for this upload only. A missing receipt
// leaves a plain line, which a seed resume always uploads again.
func (j *snapshotJournal) recordDigestUpload(e SnapshotFile, tier, digest string) error {
	if j == nil || !e.HasContent() {
		return nil
	}
	if !stableDigestSource(e) || (tier != "A" && tier != "B") || digest == "" {
		return j.Record(e)
	}
	if err := j.recordVerification(e, journalVerification{Upload: &uploadEvidence{tier, digest}}); err != nil {
		return err
	}
	if j.appendOnly {
		return nil
	}
	if j.entries == nil {
		j.entries = make(map[string]SnapshotFile)
	}
	j.entries[journalEntryKey(e)] = e
	return nil
}

// recordOrdinaryUpload is Record for an upload whose bytes the store confirmed.
func (j *snapshotJournal) recordOrdinaryUpload(e SnapshotFile, proof uploadEvidence) error {
	if j == nil {
		return nil
	}
	if proof.Tier == "" || proof.Digest == "" {
		return j.Record(e)
	}
	return j.recordUpload(e, journalEntryLine{SnapshotFile: e, StoreProof: &proof})
}

type digestChecker interface {
	CanHead() bool
	DigestsEnabled() bool
	CheckDigests(context.Context, []string, func(string) (int64, string, string)) (map[string]bool, error)
}

type seedDigestChecker interface {
	CheckSeedDigests(context.Context, []string, func(string) (int64, string, string)) (map[string]bool, error)
}

type digestVerdict struct {
	match bool
	err   error
}

// A streaming HEAD result is valid only for the exact request that earned it.
type streamDigestRequest struct {
	source, path string
	size         int64
	proof        uploadEvidence
}

// resumeVerifier decides, entry by entry, whether a resumed run may reuse a
// journaled object, doing only the checks the journal's records leave owing.
type resumeVerifier struct {
	resumePlain     bool
	checker         digestChecker
	seed            bool
	pending         []backupFile
	nextReplay      func() (journalEntryLine, bool)
	replayErr       error
	matches         map[string]digestVerdict
	prefetch        *digestPrefetch
	deferLookahead  bool
	streamMatches   map[streamDigestRequest]digestVerdict
	openSource      func(string) (io.ReadCloser, error)
	sourceLiveness  sourceLivenessFn
	unreadable      int // source files the check could not read
	journal         *snapshotJournal
	digester        providers.StoredObjectDigester
	canVerifyStored bool
	// verifyStored: the snapshot was continued from another job, so an entry
	// is reused only if the stored object also holds the recorded bytes.
	verifyStored bool
	// tainted names BackupPaths a case twin shares, see foldCollidingKeys.
	tainted    map[string]bool
	generation string
	snapshotID string
	// reliedOnCachedStored is set once an entry was reused on a recorded "ok"
	// without reading its object back, see confirmStoredBeforePublish.
	reliedOnCachedStored bool
	// readAhead lets the pass do the reads it owes with several workers. Not
	// for a backup in parts: a slice asks before each entry whether its time
	// and its share of the session allow another read.
	readAhead bool
	// checks reads ahead of the traversal, position is where that is.
	checks   *resumeChecks
	position uint64
}

func newResumeVerifier(journal *snapshotJournal, provider providers.BackupProvider, snapshotID string) *resumeVerifier {
	digester, canVerify := storedObjectDigesterOf(provider)
	checker, _ := unwrapProvider(provider).(digestChecker)
	if checker != nil && !checker.CanHead() {
		checker = nil
	}
	return &resumeVerifier{
		checker:         checker,
		seed:            checker != nil && checker.DigestsEnabled(),
		openSource:      openSourceFile,
		journal:         journal,
		digester:        digester,
		canVerifyStored: canVerify,
		verifyStored:    journal.VerifyStoredEntries(),
		tainted:         journal.foldCollidingKeys(),
		generation:      journal.baseGeneration(),
		snapshotID:      snapshotID,
	}
}

func (v *resumeVerifier) verification(key string) (journalVerification, bool) {
	if v.journal.appendOnly {
		if line := v.journal.currentFor(key); line != nil && line.Verification != nil {
			return *line.Verification, true
		}
		return journalVerification{}, false
	}
	rec, ok := v.journal.verifications[key]
	return rec, ok
}

func (v *resumeVerifier) uploadProof(key string) *uploadEvidence {
	rec, _ := v.verification(key)
	return rec.Upload
}

func (v *resumeVerifier) clearVerification(key string) {
	if line := v.journal.currentFor(key); line != nil {
		v.journal.clearVerification(key, *line)
		return
	}
	v.journal.clearVerification(key)
}

func (v *resumeVerifier) collides(key, path string) bool {
	if line := v.journal.currentFor(key); line != nil {
		return line.tainted
	}
	// The streaming join is the only source of collision information.
	if v.journal.appendOnly {
		return true
	}
	return v.tainted[path]
}

// standingRecord returns entry's record if it can stand in for hashing the
// source. Anything else gets the whole check: no record, one from another base
// generation, one whose stored check failed, and any Volatile entry (it kept
// changing while uploaded, so size and modification time say nothing about it).
func (v *resumeVerifier) standingRecord(key string, entry SnapshotFile) (journalVerification, bool) {
	rec, ok := v.verification(key)
	if !ok {
		return journalVerification{}, false
	}
	return v.standing(&rec, entry)
}

func (v *resumeVerifier) standing(rec *journalVerification, entry SnapshotFile) (journalVerification, bool) {
	if rec == nil || entry.Volatile || rec.BaseGeneration != v.generation || rec.VerifiedAt.IsZero() {
		return journalVerification{}, false
	}
	if rec.StoredObjectCheck != storedCheckOK && rec.StoredObjectCheck != storedCheckNone {
		return journalVerification{}, false
	}
	return *rec, true
}

// storedCheckFresh reports whether rec's "ok" can still be trusted. A timestamp
// from the future is not: the clock it came from cannot be reasoned about.
func storedCheckFresh(rec journalVerification, now time.Time) bool {
	if rec.StoredObjectCheck != storedCheckOK {
		return false
	}
	age := now.Sub(rec.VerifiedAt)
	return age >= 0 && age <= storedCheckMaxAge
}

// visitReplay walks the matching journal records in join order. A second
// cursor over the same sorted records plans reads without holding skipped
// entries in memory or touching the original journal. Both cursors stop on
// an early return, including a provider error or cancellation.
func (v *resumeVerifier) visitReplay(ctx context.Context, provider providers.BackupProvider, replay func(func(journalEntryLine) error) error, visit func(journalEntryLine) error) (err error) {
	return v.visitJoinedReplay(ctx, provider, replay, replay, visit)
}

// The join supplies a read-only lookahead and a separate driver for
// evidence writes. Only walk matches consume authorization positions.
func (v *resumeVerifier) visitJoinedReplay(ctx context.Context, provider providers.BackupProvider, replay, drive func(func(journalEntryLine) error) error, visit func(journalEntryLine) error) (err error) {
	v.replayErr = nil
	stopped := errors.New("stop journal lookahead")
	next, stop := iter.Pull(func(yield func(journalEntryLine) bool) {
		v.replayErr = replay(func(line journalEntryLine) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			if !yield(line) {
				return stopped
			}
			return nil
		})
	})
	returned := false
	defer func() {
		if v.checks != nil {
			v.checks.stop(err != nil || !returned)
			v.checks = nil
		}
		stop()
		v.nextReplay = nil
		if f := v.prefetch; f != nil {
			f.cancel()
			<-f.done
			v.prefetch = nil
			if f.err != nil && endsRun(f.err) && !errors.Is(f.err, context.Canceled) {
				err = errors.Join(err, f.err)
			}
		}
		v.journal.current = nil
		if v.replayErr != nil && v.replayErr != stopped && !errors.Is(err, v.replayErr) {
			err = errors.Join(err, v.replayErr)
		}
		v.replayErr = nil
	}()
	if v.seed {
		v.nextReplay = next
	}
	if v.readAhead && !v.seed && v.verifyStored && v.canVerifyStored {
		v.checks = v.startChecks(ctx, provider, next)
	}
	// Count replay positions as well as requested objects. Files skipped
	// on standing evidence must not advance the authorization window.
	const maxKeys, maxBytes = 2000, 4 << 30
	var carry *journalEntryLine
	remaining := 0
	err = drive(func(line journalEntryLine) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if v.checks != nil {
			if err := v.checks.visit(ctx, line.position); err != nil {
				return err
			}
			v.position = line.position
		}
		if v.checks == nil && !v.seed && v.verifyStored && v.canVerifyStored && remaining == 0 {
			var keys []string
			var size int64
			now := time.Now()
			for len(keys) < maxKeys && size < maxBytes {
				var ahead journalEntryLine
				if carry != nil {
					ahead, carry = *carry, nil
				} else {
					var more bool
					ahead, more = next()
					if !more {
						break
					}
				}
				remaining++
				v.journal.current = &ahead
				key := journalEntryKey(ahead.SnapshotFile)
				if ahead.BackupPath == "" || v.checker != nil && v.uploadProof(key) != nil {
					continue
				}
				if rec, ok := v.standingRecord(key, ahead.SnapshotFile); ok && storedCheckFresh(rec, now) {
					continue
				}
				// A single oversized file still needs its own window.
				if len(keys) > 0 && ahead.Size > maxBytes-size {
					carry = &ahead
					remaining--
					break
				}
				keys = append(keys, ahead.BackupPath)
				size += max(0, ahead.Size)
			}
			if v.replayErr != nil {
				return v.replayErr
			}
			providers.PrepareDownloads(unwrapProvider(provider), keys)
		}
		if remaining > 0 {
			remaining--
		}
		// Only an ordered visit can advance the replay stamp. The
		// lookahead cursor never writes evidence for a future key.
		line.joinedSeq = v.journal.evidenceSeq
		v.journal.current = &line
		return visit(line)
	})
	returned = true
	return err
}

// prepareReadBacks lets a batching provider authorize, ahead of the pass, the
// reads it will actually have to make.
func (v *resumeVerifier) prepareReadBacks(provider providers.BackupProvider, files []backupFile) {
	// visitReplay plans rolling windows for append-only journals.
	if v.journal.appendOnly {
		return
	}
	if v.seed {
		// Consume a bounded window at a time, inside the caller's slice context.
		v.pending = files
		return
	}
	if !v.verifyStored || !v.canVerifyStored {
		return
	}
	now := time.Now()
	var keys []string
	for _, file := range files {
		key := journalLookupKey(file)
		entry, ok := v.journal.Lookup(key, file.size, file.modTime)
		if !ok || entry.BackupPath == "" {
			continue
		}
		if rec, standing := v.standingRecord(key, entry); standing && storedCheckFresh(rec, now) {
			continue
		}
		if v.checker != nil && v.uploadProof(key) != nil {
			continue
		}
		keys = append(keys, entry.BackupPath)
	}
	providers.PrepareDownloads(unwrapProvider(provider), keys)
}

// An interrupted auto slice writes ordinary journal entries so a previous
// helper can resume them. A later reconciliation may reuse one only after
// checking both the source and the stored bytes. A missing proof on a
// labelled seed upload still requires a new upload.
func (v *resumeVerifier) plainReconcile(entry SnapshotFile) bool {
	return v.seed && v.resumePlain && entry.SeedRoot == "" && !entry.CapturedLive &&
		v.uploadProof(journalEntryKey(entry)) == nil
}

// reusable reports whether entry, which Lookup matched to file, can be reused
// without uploading. New evidence is journaled as soon as it exists, so a pass
// that dies part way loses at most the file it was on. When the answer is no,
// the file is about to be uploaded over the object, so no record may be left
// that lets a later job skip checking that object: at most one that still owes
// the read-back.
//
// checked is false when a read the decision needed failed: the entry is not
// reused, and the check did not complete. An entry a record let through without
// a read did complete: an earlier pass did that work (#11014).
//
// endRun is set when the failed read ends the whole run (see endsRun): the
// caller returns it instead of checking the next entry.
func (v *resumeVerifier) reusable(ctx context.Context, file backupFile, entry SnapshotFile) (reuse, checked bool, endRun error) {
	key := journalLookupKey(file)
	plain := v.plainReconcile(entry)
	if v.seed && !plain {
		if !v.seedCandidate(key, entry) {
			v.clearVerification(key)
			return false, true, nil
		}
		match, err := v.metadataMatch(ctx, key, entry)
		if ctx.Err() != nil || errors.Is(err, errBackupStopped) {
			log.Info("backup stopped during seed resume", "snapshotId", v.snapshotID)
			return false, false, errBackupStopped
		}
		if v.replayErr != nil {
			return false, false, v.replayErr
		}
		if err != nil && endsRun(err) {
			return false, false, err
		}
		if !match {
			v.clearVerification(key)
		}
		return match, err == nil, nil
	}
	rec, standing := v.standingRecord(key, entry)
	if plain {
		standing = false
	}
	started := time.Now()
	// What the workers read for this entry. A stop says nothing about it.
	ahead, endRun := v.checks.take(ctx, v.position)
	if errors.Is(endRun, errBackupStopped) {
		return false, false, nil
	}
	if endRun != nil {
		return false, false, endRun
	}

	// Size and modification time can match a file whose content changed.
	// Without a standing record, reuse the entry only when the source still
	// hashes to the recorded digest (the digest of the uploaded source bytes,
	// the same quantity sha256File computes). This costs one full read of the
	// file, still far cheaper than uploading it again; a mismatch or read
	// error uploads the file afresh and the recorded digest is never replaced
	// by anything but a new upload's.
	match := entry.Checksum != ""
	if match && !standing {
		var err error
		if ahead != nil && ahead.source != sourceNotRead {
			started = time.Unix(0, ahead.started)
			match = ahead.source == sourceMatches
			if ahead.source == sourceUnreadable {
				err = ahead.err
			}
		} else {
			var sum string
			sum, err = sha256WithOpener(file.sourcePath, v.openSource)
			match = sum == entry.Checksum
		}
		if err != nil {
			// A lost shadow copy takes every file with it. Ask before the
			// failure is held against this one: the run ends, and the records
			// stay for the next. The workers do not ask, so however many of
			// them fail there is one question, one wait and one answer.
			if gone := v.sourceLiveness.gone(file.sourcePath); gone != nil {
				return false, false, gone
			}
			if v.unreadable++; v.unreadable <= unreadableLogLimit {
				log.Warn("could not read journaled file to check it; uploading it again",
					"path", file.sourcePath,
					"snapshotId", v.snapshotID,
					"error", err.Error(),
				)
			}
			v.clearVerification(key)
			return false, false, nil
		}
	}
	if !match {
		log.Info("journaled file changed since it was uploaded; uploading it again",
			"path", file.sourcePath,
			"snapshotId", v.snapshotID,
		)
		v.clearVerification(key)
		return false, true, nil
	}
	if v.collides(key, entry.BackupPath) {
		// A pre-#5582 journal stored this file and a case twin at keys one
		// object answers to; re-upload rather than resume a
		// possibly-overwritten object.
		log.Warn("not resuming journaled file whose object key collides with a case twin; re-uploading",
			"path", file.sourcePath,
			"backupPath", entry.BackupPath,
			"snapshotId", v.snapshotID,
		)
		v.clearVerification(key)
		return false, true, nil
	}
	if !v.verifyStored && !plain {
		if !standing {
			v.recordEvidence(file, entry, storedCheckNone, started, time.Now())
		}
		return true, true, nil
	}
	if v.checker != nil && v.uploadProof(key) != nil && !isReferenceEntry(entry, v.snapshotID) {
		var match bool
		var err error
		if ahead != nil && ahead.proof != proofNotChecked {
			match = ahead.proof == proofHolds
		} else {
			match, err = v.metadataMatch(ctx, key, entry)
		}
		if err != nil && endsRun(err) {
			return false, false, err
		}
		if !match {
			v.clearVerification(key)
		}
		return match, err == nil, nil
	}
	if !v.canVerifyStored || isReferenceEntry(entry, v.snapshotID) {
		// Only a literal entry, through a provider that can read it back, can
		// be shown to hold the recorded bytes.
		log.Info("journaled object from an earlier job cannot be checked; uploading it again",
			"path", file.sourcePath,
			"backupPath", entry.BackupPath,
			"snapshotId", v.snapshotID,
		)
		v.clearVerification(key)
		return false, true, nil
	}
	if standing && storedCheckFresh(rec, time.Now()) {
		v.reliedOnCachedStored = true
		return true, true, nil
	}
	var check storedObjectCheck
	var err error
	if ahead != nil && ahead.storedRead {
		check, err = ahead.stored, ahead.err
	} else {
		check, err = readBackStoredObject(ctx, v.digester, entry)
	}
	checkedAt := time.Now()
	if ahead != nil && ahead.storedRead {
		checkedAt = time.Unix(0, ahead.finished)
	}
	if err != nil {
		if ctx.Err() == nil && endsRun(err) {
			// The destination refused the run or its session died: no
			// later read-back (or upload) can succeed, so the pass ends
			// here rather than failing every journaled object (#11765).
			// Nothing is recorded: the read says nothing about the object.
			return false, false, err
		}
		// A stop cancels the read mid-flight; that says nothing about the
		// object and is not worth a warning.
		if ctx.Err() == nil {
			log.Warn("could not read back a journaled object from an earlier job; uploading it again",
				"path", file.sourcePath,
				"backupPath", entry.BackupPath,
				"snapshotId", v.snapshotID,
				"storeCode", providers.StoreErrorCode(err),
				"error", err.Error(),
			)
		}
		v.recordEvidence(file, entry, storedCheckNone, started, checkedAt)
		return false, false, nil
	}
	v.recordEvidence(file, entry, check, started, checkedAt)
	if check != storedCheckOK {
		log.Info("journaled object from an earlier job does not match its record; uploading it again",
			"path", file.sourcePath,
			"backupPath", entry.BackupPath,
			"snapshotId", v.snapshotID,
			"storedObjectCheck", string(check),
		)
		return false, true, nil
	}
	return true, true, nil
}

// unreadableLogLimit is how many files the check names in the log as unreadable
// before it only counts them.
const unreadableLogLimit = 20

// summarizeUnreadable ends the check pass with the number of unreadable files
// when not all of them were named.
func (v *resumeVerifier) summarizeUnreadable() {
	if v.unreadable > unreadableLogLimit {
		log.Warn("more journaled files could not be read to check them; uploading them again",
			"snapshotId", v.snapshotID,
			"unreadable", v.unreadable,
			"notLogged", v.unreadable-unreadableLogLimit,
		)
	}
	v.unreadable = 0
}

// recordEvidence journals what the pass just established about entry, unless
// the entry cannot hold a record (see racyModTimeMargin and standingRecord): any
// record it has is retracted then, since the caller may upload next. checksStarted
// is when the checks began, which is what the margin is about: a long hash must
// not carry a file past it. checksDone is when they ended, which can be well
// before the traversal gets here. The journal's own writes are best effort, as
// everywhere: a lost record costs a re-verify next time.
func (v *resumeVerifier) recordEvidence(file backupFile, entry SnapshotFile, check storedObjectCheck, checksStarted, checksDone time.Time) {
	if entry.Volatile || checksStarted.Sub(file.modTime) < racyModTimeMargin {
		v.clearVerification(journalEntryKey(entry))
		return
	}
	var upload *uploadEvidence
	if check == storedCheckOK || check == storedCheckNone {
		upload = v.uploadProof(journalEntryKey(entry))
	}
	_ = v.journal.recordVerification(entry, journalVerification{
		Upload:            upload,
		StoredObjectCheck: check,
		VerifiedAt:        checksDone.UTC(),
		BaseGeneration:    v.generation,
	})
}

// readBackStoredObject reads entry's object back and compares it with the
// record. Only an answer about the object is a verdict; an error is not.
func readBackStoredObject(ctx context.Context, digester providers.StoredObjectDigester, entry SnapshotFile) (storedObjectCheck, error) {
	stored, err := digester.StoredObjectDigest(ctx, entry.BackupPath)
	if errors.Is(err, providers.ErrObjectNotFound) {
		return storedCheckMissing, nil
	}
	if err != nil {
		return storedCheckNone, err
	}
	if stored.SHA256 != entry.Checksum || stored.Size != entry.Size {
		return storedCheckMismatch, nil
	}
	return storedCheckOK, nil
}

// confirmStoredBeforePublish is the manifest-level check for a run that reused
// objects without reading them back: every object under the snapshot's own
// prefix that the manifest names must still be listed. It proves existence, not
// content (a listing has keys only); content stands on the recorded read-back,
// inside storedCheckMaxAge.
//
// It fails closed. A listing error says nothing about the objects, so nothing is
// recorded and the next job checks again. A missing object is recorded as such,
// so the next job, which reuses everything else in moments, re-uploads it. Either
// way publishing a manifest could name an object that is not there, and retrying
// costs little now that the pass is not repeated.
//
// A run that read every object back or uploaded it does not list: the check
// guards what skipping the read-back gives up, and any other run keeps exactly
// the behaviour it had.
func (v *resumeVerifier) confirmStoredBeforePublish(provider providers.BackupProvider, snapshot *Snapshot) error {
	if v == nil || !v.reliedOnCachedStored {
		return nil
	}
	items, err := listSnapshotPrefixItems(provider, snapshot.ID)
	if err != nil {
		return fmt.Errorf("could not confirm the objects of snapshot %s are stored, nothing was published: %w", snapshot.ID, err)
	}
	if v.journal.appendOnly {
		return v.confirmReplayObjects(items, snapshot)
	}
	listed := make(map[string]struct{}, len(items))
	for _, item := range items {
		listed[item] = struct{}{}
	}
	var missing []SnapshotFile
	for _, f := range snapshot.Files {
		if !f.HasContent() || isReferenceEntry(f, snapshot.ID) {
			continue
		}
		if _, ok := listed[f.BackupPath]; !ok {
			missing = append(missing, f)
		}
	}
	if len(missing) == 0 {
		return nil
	}
	now := time.Now().UTC()
	for _, f := range missing {
		key := journalEntryKey(f)
		entry, ok := v.journal.entries[key]
		if !ok {
			continue
		}
		_ = v.journal.recordVerification(entry, journalVerification{
			StoredObjectCheck: storedCheckMissing,
			VerifiedAt:        now,
			BaseGeneration:    v.generation,
		})
	}
	return fmt.Errorf("%d objects of snapshot %s are missing from storage (first: %s), nothing was published; the next run uploads them again",
		len(missing), snapshot.ID, missing[0].BackupPath)
}

// Apply the same filters to lookahead so unstable files never cost a HEAD.
func (v *resumeVerifier) seedCandidate(key string, e SnapshotFile) bool {
	return v.eligibleSeed(e, v.collides(key, e.BackupPath), v.uploadProof(key))
}

func (v *resumeVerifier) eligibleSeed(e SnapshotFile, tainted bool, proof *uploadEvidence) bool {
	return stableDigestSource(e) && e.Checksum != "" && e.BackupPath != "" &&
		!tainted && !isReferenceEntry(e, v.snapshotID) && proof != nil
}

var errMetadataUnavailable = errors.New("seed metadata unavailable")

type digestPrefetch struct {
	cancel  context.CancelFunc
	done    chan struct{}
	matches map[streamDigestRequest]digestVerdict
	err     error
}

// Only the replay owner advances the cursor. Copy all proof fields before
// starting the check, so later journal changes cannot alter a request.
func (v *resumeVerifier) digestWindow(ctx context.Context, want map[string]streamDigestRequest) ([]string, error) {
	var keys []string
	for path := range want {
		keys = append(keys, path)
	}
	// Four batches at the current broker limit. The provider splits
	// further when the session advertises a smaller maxBatch.
	const window = 400
	for (len(v.pending) > 0 || v.nextReplay != nil) && len(keys) < window {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		var k string
		var entry SnapshotFile
		var proof *uploadEvidence
		if v.nextReplay != nil {
			line, more := v.nextReplay()
			if v.replayErr != nil {
				return nil, v.replayErr
			}
			if !more {
				break
			}
			if line.Verification == nil || !v.eligibleSeed(line.SnapshotFile, line.tainted, line.Verification.Upload) {
				continue
			}
			entry, k, proof = line.SnapshotFile, journalEntryKey(line.SnapshotFile), line.Verification.Upload
		} else {
			f := v.pending[0]
			v.pending = v.pending[1:]
			k = journalLookupKey(f)
			var ok bool
			entry, ok = v.journal.Lookup(k, f.size, f.modTime)
			if !ok || !v.seedCandidate(k, entry) {
				continue
			}
			proof = v.uploadProof(k)
		}
		if _, seen := want[entry.BackupPath]; !seen {
			keys = append(keys, entry.BackupPath)
			want[entry.BackupPath] = streamDigestRequest{k, entry.BackupPath, entry.Size, *proof}
		}
	}

	return keys, nil
}

func (v *resumeVerifier) checkWindow(ctx context.Context, keys []string, want map[string]streamDigestRequest) (map[streamDigestRequest]digestVerdict, error) {
	check := v.checker.CheckDigests
	if c, ok := v.checker.(seedDigestChecker); ok && v.seed {
		check = c.CheckSeedDigests
	}
	results, err := check(ctx, keys, func(k string) (int64, string, string) {
		r := want[k]
		return r.size, r.proof.Tier, r.proof.Digest
	})
	if err != nil {
		if !v.seed || ctx.Err() != nil || errors.Is(err, errBackupStopped) || endsRun(err) {
			return nil, err
		}
		// A failed window proves nothing. Cache misses for every entry so
		// the next one doesn't start another charged HEAD for the same keys.
		results = nil
	}
	verdict := func(path string) digestVerdict {
		match, ok := results[path]
		if !ok && v.seed {
			return digestVerdict{err: errMetadataUnavailable}
		}
		return digestVerdict{match: match}
	}

	matches := make(map[streamDigestRequest]digestVerdict, len(want))
	for path, r := range want {
		matches[r] = verdict(path)
	}
	return matches, nil
}

func (v *resumeVerifier) startNextWindow(ctx context.Context) error {
	if !v.seed || v.nextReplay == nil || v.deferLookahead {
		return nil
	}
	want := map[string]streamDigestRequest{}
	keys, err := v.digestWindow(ctx, want)
	if err != nil || len(keys) == 0 {
		return err
	}
	ctx, cancel := context.WithCancel(ctx)
	f := &digestPrefetch{cancel: cancel, done: make(chan struct{})}
	v.prefetch = f
	go func() {
		defer close(f.done)
		f.matches, f.err = v.checkWindow(ctx, keys, want)
	}()
	return nil
}

// metadataMatch never reads a source or a stored body. The upload evidence
// belongs to the last journal line for this exact entry. Match by object key,
// independently of the order in which the broker answers.
func (v *resumeVerifier) metadataMatch(ctx context.Context, key string, e SnapshotFile) (bool, error) {
	if v.journal.appendOnly {
		// Lookahead uses the receipt spelling. Use that same spelling
		// for the request only after matching the walk to this receipt.
		if v.journal.sameKey(e, key) {
			key = journalEntryKey(e)
		}
		// A source key alone cannot carry a positive HEAD across a
		// retraction, displacement or replacement of the upload proof.
		proof := v.uploadProof(key)
		if proof == nil {
			return false, nil
		}
		req := streamDigestRequest{key, e.BackupPath, e.Size, *proof}
		if result, ok := v.streamMatches[req]; ok {
			return result.match, result.err
		}
		if f := v.prefetch; f != nil {
			<-f.done
			f.cancel()
			v.prefetch = nil
			if f.err != nil {
				return false, f.err
			}
			v.streamMatches = f.matches
			if result, ok := v.streamMatches[req]; ok {
				if err := v.startNextWindow(ctx); err != nil {
					return false, err
				}
				return result.match, result.err
			}
		}
	} else if result, ok := v.matches[key]; ok {
		return result.match, result.err
	}
	proof := v.uploadProof(key)
	if proof == nil {
		return false, nil
	}
	req := streamDigestRequest{key, e.BackupPath, e.Size, *proof}
	want := map[string]streamDigestRequest{e.BackupPath: req}
	keys, err := v.digestWindow(ctx, want)
	if err != nil {
		return false, err
	}
	matches, err := v.checkWindow(ctx, keys, want)
	if err != nil {
		return false, err
	}
	// Never transfer a verdict to another entry that names the same object.
	if v.journal.appendOnly {
		v.streamMatches = matches
		if err := v.startNextWindow(ctx); err != nil {
			return false, err
		}
	} else {
		v.matches = make(map[string]digestVerdict, len(matches))
		for r, result := range matches {
			v.matches[r.source] = result
		}
	}
	result := matches[req]
	return result.match, result.err
}
