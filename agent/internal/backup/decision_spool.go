package backup

import (
	"context"
	"encoding/json"
	"errors"
	"path"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

type fileDecision struct {
	encodedBytes     int64
	group            uint64 // join ordinal during the resume traversal
	duplicate        int    // one-based slot for a repeated match
	file             backupFile
	kind             uploadSlotKind
	base             *SnapshotFile
	journal          *journalEntryLine
	hashed, examined bool
	entry            SnapshotFile
	key              string
}

func (d *fileDecision) decide() {
	if d.base == nil {
		return
	}
	decision, entry, hashed := decideMatchedFile(d.file, *d.base)
	d.hashed = hashed
	if decision == decideReference {
		d.kind, d.entry = slotReference, entry
	}
}

type decisionSpool struct {
	recoverer                                recoveryPlanner
	recoveryContext                          context.Context
	ranked                                   bool
	seedBatch                                func([]fileDecision, func(fileDecision) error) error
	beforePlan, recoveryDone                 func() error
	resumedCount                             int
	resumedBytes                             int64
	repeatSpilled                            bool
	sorted                                   *extsort.Sorter
	prefix                                   string
	planner                                  providers.UploadPlanner
	verifier                                 *resumeVerifier
	plannedBytes                             int64
	count                                    uint64
	repeated                                 taintedOrdinals
	joinSpilled, resumeSpilled, claimSpilled bool
}

func (s *decisionSpool) Close() error { return s.sorted.Close() }

// Only metadata already read from JSON goes back through JSON. The H1
// binary record preserves raw path bytes, owner and security descriptor.
type decisionMetadata struct {
	Duplicate                         int `json:",omitempty"`
	Kind                              uploadSlotKind
	Base                              *SnapshotFile     `json:",omitempty"`
	Journal                           *journalEntryLine `json:",omitempty"`
	Proof                             *uploadEvidence   `json:",omitempty"`
	Tainted, Masked, Hashed, Examined bool
}

func (s *decisionSpool) add(d fileDecision) error {
	b, err := encodeWalkRecord(d.file, d.group)
	if err != nil {
		return err
	}
	m := decisionMetadata{Duplicate: d.duplicate, Kind: d.kind, Base: d.base, Journal: d.journal, Hashed: d.hashed, Examined: d.examined}
	if d.journal != nil {
		m.Tainted, m.Masked, m.Proof = d.journal.tainted, d.journal.maskedVerification, d.journal.ordinaryProof
	}
	raw, err := json.Marshal(m)
	if err != nil {
		return err
	}
	s.count++
	b = append(b, raw...)
	return s.sorted.Add(walkOrder.AppendUint32(b, uint32(len(raw))))
}

func decodeDecision(b []byte) (fileDecision, error) {
	var d fileDecision
	if len(b) < 4 {
		return d, errInvalidWalkRecord
	}
	end := len(b) - 4
	split := end - int(walkOrder.Uint32(b[end:]))
	if split < 0 || split > end {
		return d, errInvalidWalkRecord
	}
	f, group, err := decodeWalkRecord(b[:split])
	if err != nil {
		return d, err
	}
	var m decisionMetadata
	if err := json.Unmarshal(b[split:end], &m); err != nil {
		return d, err
	}
	d = fileDecision{group: group, duplicate: m.Duplicate, encodedBytes: int64(len(b)), file: f, kind: m.Kind, base: m.Base, journal: m.Journal, hashed: m.Hashed, examined: m.Examined}
	if d.journal != nil {
		d.journal.tainted, d.journal.maskedVerification, d.journal.ordinaryProof = m.Tainted, m.Masked, m.Proof
	}
	switch d.kind {
	case slotResumed:
		if d.journal == nil {
			return d, errInvalidWalkRecord
		}
		d.entry = d.journal.SnapshotFile
	case slotReference:
		if d.base == nil {
			return d, errInvalidWalkRecord
		}
		d.entry = referenceEntry(f, *d.base)
	case slotContentless:
		d.entry = contentlessEntry(f)
	case slotUpload:
	default:
		return d, errInvalidWalkRecord
	}
	return d, nil
}

func (s *decisionSpool) each(ctx context.Context, visit func(uint64, fileDecision) error) error {
	var i uint64
	return s.sorted.Drain(func(b []byte) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		if s.ranked {
			if len(b) < 8 {
				return errInvalidWalkRecord
			}
			b = b[8:]
		}
		d, err := decodeDecision(b)
		if err != nil {
			return err
		}
		err = visit(i, d)
		i++
		return err
	})
}

func (s *decisionSpool) natural(f backupFile) string {
	return ensureGzipExtension(path.Join(s.prefix, snapshotFilesDir, f.snapshotPath))
}

// A deferred decision is a potential upload. Counting a later reference
// here can only send another key through the exact path. Equal hashes
// never establish key equality.
func (s *decisionSpool) prepareClaims(ctx context.Context, p streamPass) (err error) {
	// Sort potential uploads before resumed claims in each hash bucket.
	// Two roots resuming the same object need no map slot unless an
	// upload might also take that key.
	hashes := p.dir.New(p.budget, func(a, b []byte) bool {
		ah, bh := walkOrder.Uint64(a), walkOrder.Uint64(b)
		return ah < bh || ah == bh && a[8] < b[8]
	})
	defer func() { err = errors.Join(err, hashes.Close()) }()
	err = s.each(ctx, func(i uint64, d fileDecision) error {
		var key string
		var resumed byte
		switch d.kind {
		case slotResumed:
			key = d.entry.BackupPath
			resumed = 1
		case slotUpload:
			key = s.natural(d.file)
			// assign always selects this key for overlong names. Count
			// it instead of a natural key that can never be claimed.
			if !objectKeyFitsStore(key) {
				key = longNameBackupPath(s.prefix, d.file.snapshotPath)
			}
		default:
			return nil
		}
		b := walkOrder.AppendUint64(nil, p.hash(foldObjectKey(key)))
		return hashes.Add(walkOrder.AppendUint64(append(b, resumed), i))
	})
	if err != nil {
		return err
	}
	s.claimSpilled = hashes.Spilled()
	s.repeated = make(taintedOrdinals, (s.count+63)/64)
	var last, ordinal uint64
	first, hasUpload := true, false
	return hashes.Drain(func(b []byte) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		h, i := walkOrder.Uint64(b), walkOrder.Uint64(b[9:])
		if first || last != h {
			hasUpload = b[8] == 0
		} else if hasUpload {
			s.repeated.mark(ordinal)
			s.repeated.mark(i)
		}
		first, last, ordinal = false, h, i
		return nil
	})
}

// emit supplies ordered decisions only. No worker receives the verifier
// or writes the journal. A planner's next grant replaces the previous one,
// so deliver a whole window before preparing another.
func (s *decisionSpool) emit(ctx context.Context, visit func(fileDecision) error) error {
	claims := objectKeyClaims{}
	var afterJournal uint64
	if err := s.each(ctx, func(i uint64, d fileDecision) error {
		if d.journal != nil {
			afterJournal = i + 1
		}
		if d.kind == slotResumed && s.repeated.has(i) {
			claims.claim(d.entry.BackupPath)
		}
		return nil
	}); err != nil {
		return err
	}
	const maxBytes = 4 << 30
	maxKeys := uploadPlanWindowSize
	collecting := s.recoverer != nil
	var ahead recoveryPrefetch
	work := ctx
	if s.recoveryContext != nil {
		work = s.recoveryContext
	}
	if collecting {
		maxKeys = recoveryWindowSize
		ahead.scan = newRecoveryScan(s.recoverer)
		defer ahead.stop()
	}
	var batch []fileDecision
	var plan []providers.PlannedUpload
	var candidates []recoveryCandidate
	var size, retained int64
	deliver := func(batch []fileDecision, plan []providers.PlannedUpload) error {
		if len(plan) > 0 && s.beforePlan != nil && s.seedBatch == nil && !collecting {
			if err := s.beforePlan(); err != nil {
				return err
			}
		}
		if s.seedBatch != nil {
			return s.seedBatch(batch, visit)
		}
		if len(plan) > 0 {
			s.planner.PrepareUploads(plan)
		}
		for _, d := range batch {
			if ctx.Err() != nil {
				return errBackupStopped
			}
			if err := visit(d); err != nil {
				return err
			}
		}

		return nil
	}
	var previous []fileDecision
	var previousPlan []providers.PlannedUpload
	flush := func() error {
		current, uploads := batch, plan
		batch, plan, size, retained = nil, nil, 0, 0
		if s.recoverer == nil {
			return deliver(current, uploads)
		}
		if err := ahead.wait(); err != nil {
			return err
		}
		if ahead.scan.remaining == 0 {
			// A previous worker may still need its plan. Keep delivering
			// grants in order, but stop collecting recovery candidates.
			maxKeys = uploadPlanWindowSize
			collecting = false
		} else {
			ahead.start(work, candidates)
		}
		candidates = nil
		if previous != nil {
			if err := deliver(previous, previousPlan); err != nil {
				return err
			}
		}
		if !collecting && s.recoveryDone != nil {
			if err := s.recoveryDone(); err != nil {
				return err
			}
			s.recoveryDone = nil
		}
		previous, previousPlan = current, uploads
		return nil
	}
	err := s.each(ctx, func(i uint64, d fileDecision) error {
		if d.kind == slotUpload && s.planner == nil {
			d.decide()
		}
		d.key = d.entry.BackupPath
		if d.kind == slotUpload {
			natural := s.natural(d.file)
			_, taken := claims[foldObjectKey(natural)]
			switch {
			case s.repeated.has(i) || taken:
				d.key = claims.assign(s.prefix, d.file.snapshotPath, natural)
			case !objectKeyFitsStore(natural):
				d.key = longNameBackupPath(s.prefix, d.file.snapshotPath)
			default:
				d.key = natural
			}
		}
		if s.planner == nil && s.seedBatch == nil {
			return visit(d)
		}
		charge := int64(0)
		if d.kind == slotUpload {
			charge = max(0, d.file.size)
		}
		if len(batch) >= maxKeys || retained+d.encodedBytes > extsort.DefaultBudget || len(plan) > 0 && charge > maxBytes-size {
			if err := flush(); err != nil {
				return err
			}
		}
		if d.kind == slotUpload {
			if collecting && (d.journal != nil || i >= afterJournal) {
				candidates = append(candidates, recoveryCandidate{d.key, d.journal != nil})
			}
			plan = append(plan, providers.PlannedUpload{LocalPath: d.file.sourcePath, Key: d.key})
			size += charge
		}
		batch = append(batch, d)
		retained += d.encodedBytes
		return nil
	})
	if err != nil {
		return err
	}
	if err := flush(); err != nil {
		return err
	}
	if err := ahead.wait(); err != nil {
		return err
	}
	if previous != nil {
		return deliver(previous, previousPlan)
	}
	return nil
}
