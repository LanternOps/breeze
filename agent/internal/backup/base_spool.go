package backup

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/manifestsource"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// Both sorts share the run workspace. The directory owner closes it only
// after every cursor in the join has finished. Production options come from
// fileSpool.baseOptions, which sets root: manifest downloads are then
// created, read and removed through the verified run directory's handle,
// and path only names it in messages and free-space checks. Options with a
// path and no root stage by pathname (test fixtures only).
type baseSpoolOptions struct {
	dir    *extsort.Dir
	path   string
	root   *os.Root
	budget int
	hash   func(string) uint64
}

type baseSpool struct {
	id      string
	count   uint64
	entries *extsort.Sorter
	tainted taintedOrdinals
	spilled bool
}

func (s *baseSpool) Close() error { return s.entries.Close() }

// Stable sorting gives increasing manifest ordinal within a join key.
// Skip tainted objects BEFORE choosing the final entry (buildPreviousIndex).
func (s *baseSpool) Drain(visit func(SnapshotFile) error) error {
	var last []byte
	emit := func() error {
		if last == nil {
			return nil
		}
		var f SnapshotFile
		if err := json.Unmarshal(last[12+len(walkKey(last)):], &f); err != nil {
			return err
		}
		return visit(f)
	}
	err := s.entries.Drain(func(record []byte) error {
		key := walkKey(record)
		if key == nil || len(record) < 12+len(key) {
			return errInvalidWalkRecord
		}
		ordinal := walkOrder.Uint64(record[4+len(key):])
		if ordinal >= s.count {
			return errInvalidWalkRecord
		}
		if s.tainted.has(ordinal) {
			return nil
		}
		if last != nil && !bytes.Equal(key, walkKey(last)) {
			if err := emit(); err != nil {
				return err
			}
		}
		last = record
		return nil
	})
	if err != nil {
		return err
	}
	return emit()
}

type taintedOrdinals []uint64

func (t taintedOrdinals) has(i uint64) bool { return t[i/64]&(1<<(i%64)) != 0 }
func (t taintedOrdinals) mark(i uint64)     { t[i/64] |= 1 << (i % 64) }

func foldedPathHash(s string) uint64 {
	sum := sha256.Sum256([]byte(s))
	return walkOrder.Uint64(sum[:])
}

// Sort hash first and resolve ties by exact folded value. A collision
// never taints either object on its own. Retain only the bitmap and the
// first spelling in the group, even for adversarial hashes.
type pathTaint struct {
	sorted *extsort.Sorter
	hash   func(string) uint64
	count  uint64
}

func newPathTaint(dir *extsort.Dir, budget int, hash func(string) uint64) *pathTaint {
	if hash == nil {
		hash = foldedPathHash
	}
	sorted := dir.New(budget, func(a, b []byte) bool {
		if cmp := bytes.Compare(a[:8], b[:8]); cmp != 0 {
			return cmp < 0
		}
		return foldObjectKey(string(a[16:])) < foldObjectKey(string(b[16:]))
	})
	return &pathTaint{sorted: sorted, hash: hash}
}

func (t *pathTaint) add(key string) error {
	i := t.count
	t.count++
	if key == "" {
		return nil
	}
	b := make([]byte, 0, 16+len(key))
	b = walkOrder.AppendUint64(b, t.hash(foldObjectKey(key)))
	b = walkOrder.AppendUint64(b, i)
	return t.sorted.Add(append(b, key...))
}

func (t *pathTaint) finish() (taintedOrdinals, error) {
	bits := make(taintedOrdinals, (t.count+63)/64)
	// First mark the first ordinal of each group with a distinct pair.
	// Then propagate that bit across its group, including arbitrarily many
	// identical spellings which may have preceded the second spelling.
	var anyTainted bool
	pass := func(propagate bool) error {
		var first string
		var hash, start uint64
		return t.sorted.Drain(func(b []byte) error {
			if len(b) < 16 {
				return errInvalidWalkRecord
			}
			h, i, key := walkOrder.Uint64(b), walkOrder.Uint64(b[8:]), string(b[16:])
			if i >= t.count {
				return errInvalidWalkRecord
			}
			if first == "" || hash != h || first != key && foldObjectKey(first) != foldObjectKey(key) {
				first, hash, start = key, h, i
				return nil
			}
			if propagate {
				if bits.has(start) {
					bits.mark(i)
				}
			} else if first != key && !bits.has(start) && foldCollidingBackupPaths([]SnapshotFile{{BackupPath: first}, {BackupPath: key}})[key] {
				bits.mark(start)
				anyTainted = true
			}
			return nil
		})
	}
	err := pass(false)
	if err == nil && anyTainted {
		err = pass(true)
	}
	return bits, errors.Join(err, t.sorted.Close())
}

type baseBuilder struct {
	baseSpool
	paths *pathTaint
	err   error
}

func (o baseSpoolOptions) builder() *baseBuilder {
	budget := o.budget
	if budget <= 0 {
		budget = extsort.DefaultBudget
	}
	budget = max(1, budget/2)
	return &baseBuilder{baseSpool: baseSpool{entries: o.dir.New(budget, walkLess)}, paths: newPathTaint(o.dir, budget, o.hash)}
}

func (b *baseBuilder) keep(f *SnapshotFile) bool {
	if b.err != nil {
		return false
	}
	raw, err := json.Marshal(f)
	if err != nil {
		b.err = err
		return false
	}
	key := journalEntryKey(*f)
	record := make([]byte, 0, 12+len(key)+len(raw))
	record = walkOrder.AppendUint32(record, uint32(len(key)))
	record = append(record, key...)
	record = walkOrder.AppendUint64(record, b.count)
	if b.err = b.entries.Add(append(record, raw...)); b.err == nil {
		b.err = b.paths.add(f.BackupPath)
	}
	b.count++
	return false
}

func (b *baseBuilder) finish(candidate *Snapshot, why string, err error) (*baseSpool, string, error) {
	if candidate == nil || b.err != nil || err != nil {
		return nil, why, errors.Join(b.err, err, b.entries.Close(), b.paths.sorted.Close())
	}
	b.id = candidate.ID
	b.spilled = b.entries.Spilled() || b.paths.sorted.Spilled()
	b.tainted, err = b.paths.finish()
	if err != nil {
		return nil, "", errors.Join(err, b.entries.Close())
	}
	return &b.baseSpool, "", nil
}

func (o baseSpoolOptions) server(ctx context.Context, p providers.BackupProvider, id, identity string, att *BaseAttestation) (*baseSpool, string, error) {
	b := o.builder()
	candidate, why, err := readServerOwnedBase(ctx, p, id, identity, att, o.path, o.root, func(src *manifestsource.ManifestSource) (*Snapshot, error) {
		return decodeSnapshotManifest(src, b.keep)
	})
	var need int64
	if att != nil {
		need = att.ManifestSize
	}
	return b.finish(candidate, why, o.diskError(err, need))
}

// Remote read failures fall back to a full backup. A full local volume
// must stop the run instead. Never echo a provider's raw diagnostics.
func (o baseSpoolOptions) diskError(err error, need int64) error {
	if err == nil {
		return nil
	}
	if extsort.IsFull(err) || strings.HasPrefix(err.Error(), "disk_full: ") {
		free, _, _ := extsort.Available(o.path)
		return fmt.Errorf("%w: %s needs %d bytes plus reserve, %d bytes free; nothing was published and the next run resumes", extsort.ErrDiskFull, o.path, max(1, need), free)
	}
	return nil
}

// ListSnapshots orders all candidates, including foreign snapshots, by
// timestamp. Retain just those ordering fields and bind a second download
// of the winner to the first root digest. Never combine two versions.
type baseCandidate struct {
	key, id, identity string
	timestamp         time.Time
	digest            providers.UploadDigest
}

func (o baseSpoolOptions) legacy(ctx context.Context, p providers.BackupProvider, identity string) (*baseSpool, string, error) {
	if ctx != nil && ctx.Err() != nil {
		return nil, fmt.Sprintf("context already done: %v", ctx.Err()), nil
	}
	if identity == "" {
		return nil, "this run has no known backup identity, nothing to safely match a previous snapshot against", nil
	}
	if p == nil {
		return nil, "failed to list previous snapshots: backup provider is required", nil
	}
	keys, err := p.List(snapshotRootDir)
	if err != nil {
		return nil, fmt.Sprintf("failed to list previous snapshots (%T)", err), nil
	}
	var candidates []baseCandidate
	for _, key := range keys {
		if !isManifestPath(key) {
			continue
		}
		c, err := o.readLegacy(p, key, nil, func(*SnapshotFile) bool { return false })
		if err != nil {
			return nil, fmt.Sprintf("failed to list previous snapshots: %s (%T)", key, err), o.diskError(err, 0)
		}
		candidates = append(candidates, c)
	}
	if len(candidates) == 0 {
		return nil, "no previous snapshot for this destination", nil
	}
	sort.Slice(candidates, func(i, j int) bool { return candidates[i].timestamp.Before(candidates[j].timestamp) })
	for _, c := range slices.Backward(candidates) {
		if c.identity != identity {
			continue
		}
		b := o.builder()
		_, err := o.readLegacy(p, c.key, &c.digest, b.keep)
		if err != nil {
			return b.finish(nil, fmt.Sprintf("failed to fetch previous snapshot %s (%T)", c.key, err), o.diskError(err, c.digest.Size))
		}
		return b.finish(&Snapshot{ID: c.id}, "", nil)
	}
	return nil, fmt.Sprintf("no matching previous snapshot for this backup identity (%d of %d candidate(s) belonged to a different device/run/destination)", len(candidates), len(candidates)), nil
}

func (o baseSpoolOptions) readLegacy(p providers.BackupProvider, key string, expected *providers.UploadDigest, keep func(*SnapshotFile) bool) (out baseCandidate, err error) {
	src, err := manifestsource.OpenManifest(p, path.Base(path.Dir(key)), manifestsource.Options{Key: key, RootDir: o.path, StagingDir: o.path, Root: o.root, Expected: expected})
	if err != nil {
		return out, err
	}
	defer func() { err = errors.Join(err, src.CloseChecked()) }()
	digest, err := src.RootDigest()
	if err != nil {
		return out, err
	}
	var s Snapshot
	if src.Format == "single" {
		// Like ListSnapshots, read only the first JSON value.
		d := json.NewDecoder(src)
		tok, err := d.Token()
		if err != nil {
			return out, err
		}
		if tok != nil {
			if tok != json.Delim('{') {
				return out, errors.New("manifest is not an object")
			}
			if err := decodeManifestObject(d, &s, keep); err != nil {
				return out, err
			}
		}
	} else {
		header, err := decodeSnapshotManifest(src, keep)
		if err != nil {
			return out, err
		}
		s = *header
	}
	return baseCandidate{key, s.ID, s.BackupIdentity, s.Timestamp, digest}, nil
}
