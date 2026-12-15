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
	Tainted, Masked, Hashed, Examined bool
}

func (s *decisionSpool) add(d fileDecision) error {
	b, err := encodeWalkRecord(d.file, d.group)
	if err != nil {
		return err
	}
	m := decisionMetadata{Duplicate: d.duplicate, Kind: d.kind, Base: d.base, Journal: d.journal, Hashed: d.hashed, Examined: d.examined}
	if d.journal != nil {
		m.Tainted, m.Masked = d.journal.tainted, d.journal.maskedVerification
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
		d.journal.tainted, d.journal.maskedVerification = m.Tainted, m.Masked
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
	hashes := p.dir.New(p.budget, func(a, b []byte) bool { return walkOrder.Uint64(a) < walkOrder.Uint64(b) })
	defer func() { err = errors.Join(err, hashes.Close()) }()
	err = s.each(ctx, func(i uint64, d fileDecision) error {
		var key string
		switch d.kind {
		case slotResumed:
			key = d.entry.BackupPath
		case slotUpload:
			key = s.natural(d.file)
		default:
			return nil
		}
		b := walkOrder.AppendUint64(nil, p.hash(foldObjectKey(key)))
		return hashes.Add(walkOrder.AppendUint64(b, i))
	})
	if err != nil {
		return err
	}
	s.claimSpilled = hashes.Spilled()
	s.repeated = make(taintedOrdinals, (s.count+63)/64)
	var last, ordinal uint64
	first := true
	return hashes.Drain(func(b []byte) error {
		if ctx.Err() != nil {
			return errBackupStopped
		}
		h, i := walkOrder.Uint64(b), walkOrder.Uint64(b[8:])
		if !first && last == h {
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
	if err := s.each(ctx, func(i uint64, d fileDecision) error {
		if d.kind == slotResumed && s.repeated.has(i) {
			claims.claim(d.entry.BackupPath)
		}
		return nil
	}); err != nil {
		return err
	}
	const maxKeys, maxBytes = 2000, 4 << 30
	var batch []fileDecision
	var plan []providers.PlannedUpload
	var size, retained int64
	flush := func() error {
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
		batch, plan, size, retained = nil, nil, 0, 0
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
			if s.repeated.has(i) || taken || !objectKeyFitsStore(natural) {
				d.key = claims.assign(s.prefix, d.file.snapshotPath, natural)
			} else {
				d.key = natural
			}
		}
		if s.planner == nil {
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
	return flush()
}
