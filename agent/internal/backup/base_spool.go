package backup

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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
// after every cursor in the join has finished. The workspace is reached only
// through dir (its verified handles). The manifest download itself is staged
// by manifestsource's defaults, exactly like fetchServerOwnedBase and every
// live reader (the root object in private scratch, v4 parts in a
// private manifest-reads slot under the same directory), never
// by pathname inside the workspace.
type baseSpoolOptions struct {
	auto             *autoSelection
	scratch          string
	ordinaryOrder    bool  // retain the last manifest ordinal for incremental comparisons
	ordinaryFallback *bool // set only for the first slice without an open series
	checkpoint       bool
	dir              *extsort.Dir
	budget           int
	hash             func(string) uint64
}

type baseSpool struct {
	names      *autoSelection
	excluded   func(string, string) bool
	checkpoint bool
	metadata   *Snapshot
	// Selection happens during preflight, but is reported after the scan.
	legacyTimestamp            time.Time
	candidates, skippedForeign int
	id                         string
	count                      uint64
	filesOnly                  int64
	entries                    *extsort.Sorter
	tainted                    taintedOrdinals
	spilled                    bool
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
		if s.checkpoint {
			entry, _, err := decodeCheckpoint(last, s.names.entryKey)
			if err != nil {
				return err
			}
			return visit(entry)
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
		// Apply the current policy before collapsing duplicates. An
		// excluded copy under one root cannot cover another root.
		if s.excluded != nil {
			f, _, err := decodeCheckpoint(record, s.names.entryKey)
			if err != nil {
				return err
			}
			if s.excluded(string(key), f.SeedRoot) {
				return nil
			}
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
	// Adoption needs the same repeated-member semantics, but writes in
	// manifest order instead of building a join index.
	adoption *manifestSink
	array    bool
	paths    *pathTaint
	err      error
}

func (o baseSpoolOptions) builder() *baseBuilder {
	budget := o.budget
	if budget <= 0 {
		budget = extsort.DefaultBudget
	}
	budget = max(1, budget/2)
	less := walkLess
	if o.checkpoint && !o.ordinaryOrder {
		less = checkpointLess
	}
	return &baseBuilder{baseSpool: baseSpool{names: o.auto, checkpoint: o.checkpoint, entries: o.dir.New(budget, less)}, paths: newPathTaint(o.dir, budget, o.hash)}
}

func (b *baseBuilder) keep(f *SnapshotFile) bool {
	if b.err != nil {
		return false
	}
	if f.Kind != KindDir {
		b.filesOnly++
	}
	if b.adoption != nil {
		b.err = b.adoption.Append(*f)
		b.count++
		return false
	}
	raw, err := json.Marshal(f)
	if err != nil {
		b.err = err
		return false
	}
	key := b.names.entryKey(*f)
	size := 12 + len(key) + len(raw)
	if b.checkpoint {
		size += 4 + len(f.BackupPath)
	}
	record := make([]byte, 0, size)
	record = walkOrder.AppendUint32(record, uint32(len(key)))
	record = append(record, key...)
	record = walkOrder.AppendUint64(record, b.count)
	if b.checkpoint {
		record = walkOrder.AppendUint32(record, uint32(len(f.BackupPath)))
		record = append(record, f.BackupPath...)
	}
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
	if b.checkpoint {
		b.metadata = candidate
	}
	b.spilled = b.spilled || b.entries.Spilled() || b.paths.sorted.Spilled()
	b.tainted, err = b.paths.finish()
	if err != nil {
		return nil, "", errors.Join(err, b.entries.Close())
	}
	return &b.baseSpool, "", nil
}

// A local indexing failure is distinct from an attestation mismatch.
const baseFallbackIndexFailed = "base_index_failed"

func (o baseSpoolOptions) server(ctx context.Context, p providers.BackupProvider, id, identity string, att *BaseAttestation) (*baseSpool, string, error) {
	b := o.builder()
	download := &baseDownload{BackupProvider: p}
	var openedRoot, ordinaryLayoutMismatch bool
	candidate, why, err := readServerOwnedBase(ctx, download, id, identity, att, true, o.auto, func(src *manifestsource.ManifestSource) (*Snapshot, error) {
		openedRoot = true
		decoded, decodeErr := o.decodeBase(src, b, true)
		if o.ordinaryFallback != nil && decodeErr == nil {
			ordinaryLayoutMismatch = decoded.ID == id && decoded.BackupIdentity != identity && decoded.CoverageKind == ""
		}
		return decoded, decodeErr
	})
	// Only a missing root permits fallback. A missing segment could
	// belong to a checkpoint that we never finished decoding.
	if o.ordinaryFallback != nil {
		*o.ordinaryFallback = (!openedRoot && errors.Is(err, providers.ErrObjectNotFound)) || (err == nil && candidate == nil && ordinaryLayoutMismatch)
	}
	// keep cannot return an error through the manifest visitor. An unusable
	// index still permits a full backup, just as in legacy mode.
	if b.err != nil {
		candidate = nil
		if why == "" {
			why = fmt.Sprintf("%s: failed to index server-selected base manifest %s", baseFallbackIndexFailed, id)
		}
		b.err = baseDiskError(b.err)
	}
	return b.finish(candidate, why, download.stagingError(err))
}

// Distinguish a failed read from a failed write to the exact staging file.
// ManifestSource creates that file before calling Download and can translate
// a part download error into a space diagnostic. Keep the original source
// across that translation, without changing provider errors or logging them.
type baseDownload struct {
	providers.BackupProvider
	called bool
	remote bool
	local  error
}

func (d *baseDownload) Download(key, dst string) error {
	return d.record(dst, d.BackupProvider.Download(key, dst))
}

func (d *baseDownload) DownloadLimited(ctx context.Context, key, dst string, limit int64) error {
	// Mirror DownloadPlain. ManifestSource checks the staged size in either case.
	if limited, ok := d.BackupProvider.(providers.LimitedDownloader); ok {
		return d.record(dst, limited.DownloadLimited(ctx, key, dst, limit))
	}
	return d.Download(key, dst)
}

func (d *baseDownload) record(dst string, err error) error {
	d.called = true
	if pe, ok := errors.AsType[*os.PathError](err); ok && pe.Path == dst {
		d.local = pe.Err
	} else if err != nil && !providers.IsManifestDiskFull(err) {
		d.remote = true
	}
	return err
}

func (d *baseDownload) stagingError(err error) error {
	if d.remote {
		return nil
	}
	if !d.called && err != nil {
		// No provider call yet: creating or closing the root temp file failed.
		d.local = err
	}
	if d.local != nil {
		return baseStagingError{fmt.Errorf("base manifest staging: %w", localWriteError(d.local))}
	}
	return baseDiskError(err)
}

// Remote read failures fall back to a full backup. A local staging failure
// selects the in-memory pass before journal replay. Never echo provider diagnostics.
type baseStagingError struct{ error }

func (e baseStagingError) Unwrap() error { return e.error }

func baseDiskError(err error) error {
	_, staging := errors.AsType[baseStagingError](err)
	switch {
	case err == nil:
		return nil
	case staging, errors.Is(err, extsort.ErrDiskFull):
		return err
	case providers.IsManifestDiskFull(err):
		return baseStagingError{fmt.Errorf("%w: base manifest staging: %s", extsort.ErrDiskFull, strings.TrimPrefix(err.Error(), "disk_full: "))}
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
	// A concurrent replacement invalidates the entire ordering, including
	// which snapshot belongs to this identity. Re-list at most once.
	o.scratch = backupScratch(ctx)
	s, why, err := o.selectLegacy(p, identity)
	if errors.Is(err, manifestsource.ErrRootMismatch) {
		s, why, err = o.selectLegacy(p, identity)
	}
	return s, why, baseDiskError(err)
}

func (o baseSpoolOptions) selectLegacy(p providers.BackupProvider, identity string) (*baseSpool, string, error) {
	keys, err := p.List(snapshotRootDir)
	if err != nil {
		return nil, fmt.Sprintf("failed to list previous snapshots: %v", err), err
	}
	var candidates []baseCandidate
	var failures []error
	for _, key := range keys {
		if !isManifestPath(key) {
			continue
		}
		c, err := o.readLegacy(p, key, nil, nil)
		if err != nil {
			if diskErr := baseDiskError(err); diskErr != nil {
				return nil, "", diskErr
			}
			failures = append(failures, err)
			continue
		}
		candidates = append(candidates, c)
	}
	if len(failures) != 0 {
		return nil, fmt.Sprintf("failed to list previous snapshots: %v", errors.Join(failures...)), nil
	}
	if len(candidates) == 0 {
		return nil, "no previous snapshot for this destination", nil
	}
	sort.Slice(candidates, func(i, j int) bool { return candidates[i].timestamp.Before(candidates[j].timestamp) })
	for i, c := range slices.Backward(candidates) {
		if c.identity != identity {
			continue
		}
		b := o.builder()
		_, err := o.readLegacy(p, c.key, &c.digest, b)
		s, _, err := b.finish(&Snapshot{ID: c.id}, "", err)
		if err != nil {
			// An unusable legacy index (including an oversized sort record)
			// loses the dedupe optimization. Disk exhaustion remains fatal.
			return nil, fmt.Sprintf("failed to list previous snapshots: %v", err), err
		}
		s.legacyTimestamp = c.timestamp
		s.candidates, s.skippedForeign = len(candidates), len(candidates)-1-i
		return s, "", nil
	}
	return nil, fmt.Sprintf("no matching previous snapshot for this backup identity (%d of %d candidate(s) belonged to a different device/run/destination)", len(candidates), len(candidates)), nil
}

func (o baseSpoolOptions) readLegacy(p providers.BackupProvider, key string, expected *providers.UploadDigest, b *baseBuilder) (out baseCandidate, err error) {
	// Staged like every live reader, not in the run workspace. Moving it there
	// needs a writer-based provider download (DownloadTo(ctx, key, io.Writer)
	// into a file created through the run root), not a pathname.
	download := &baseDownload{BackupProvider: p}
	src, err := manifestsource.OpenManifest(download, path.Base(path.Dir(key)), runManifestOptions(o.scratch, key, expected))
	if err != nil {
		if diskErr := download.stagingError(err); diskErr != nil {
			return out, diskErr
		}
		return out, fmt.Errorf("failed to download manifest %s: %w", key, err)
	}
	defer func() {
		if closeErr := src.CloseChecked(); closeErr != nil {
			err = errors.Join(err, fmt.Errorf("failed to close manifest %s: %w", key, closeErr))
		}
	}()
	digest, err := src.RootDigest()
	if err != nil {
		return out, fmt.Errorf("failed to download manifest %s: %w", key, err)
	}
	s, err := o.decodeBase(src, b, false)
	if err != nil {
		if diskErr := download.stagingError(err); diskErr != nil {
			return out, diskErr
		}
		if errors.Is(err, io.ErrUnexpectedEOF) || err.Error() == "unexpected end of JSON input" {
			err = io.ErrUnexpectedEOF
		}
		return out, fmt.Errorf("failed to decode manifest %s: %w", key, err)
	}
	return baseCandidate{key, s.ID, s.BackupIdentity, s.Timestamp, digest}, nil
}

func (o baseSpoolOptions) reader(src *manifestsource.ManifestSource) io.Reader {
	if o.auto != nil && o.auto.ctx != nil {
		return &ctxReader{ctx: o.auto.ctx, r: src}
	}
	return src
}

// A single-object manifest can contain repeated files members. The standard
// decoder reuses slots in the old slice, including fields omitted from the
// replacement, until null or [] clears it. Replay only such manifests by
// ordinal from the same staged bytes. v4 validation rejects repeated lists.
func (o baseSpoolOptions) decodeBase(src *manifestsource.ManifestSource, b *baseBuilder, strict bool) (*Snapshot, error) {
	keep := func(*SnapshotFile) bool { return false }
	if b != nil {
		keep = b.keep
	}
	if src.Format != "single" {
		return decodeSnapshotManifest(o.reader(src), keep)
	}
	return o.decodeSingleBase(src, b, strict, false)
}

func (o baseSpoolOptions) decodeSingleBase(src *manifestsource.ManifestSource, b *baseBuilder, strict, replay bool) (out *Snapshot, err error) {
	byOrdinal := func(a, b []byte) bool { return walkOrder.Uint64(a) < walkOrder.Uint64(b) }
	var sorted *extsort.Sorter
	if replay {
		sorted = o.dir.New(o.budget, byOrdinal)
		defer func() { err = errors.Join(err, sorted.Close()) }()
	}
	d := json.NewDecoder(o.reader(src))
	tok, err := d.Token()
	if err != nil {
		return nil, err
	}
	var s Snapshot
	var count uint64
	if tok != nil && tok != json.Delim('{') {
		return nil, fmt.Errorf("manifest is not a JSON object (starts with %v)", tok)
	}
	for tok != nil && d.More() {
		key, err := d.Token()
		if err != nil {
			return nil, manifestTokenError(err)
		}
		name, ok := key.(string)
		if !ok {
			return nil, fmt.Errorf("invalid manifest JSON: object key is %v", key)
		}
		if !strings.EqualFold(name, "files") {
			if err := decodeManifestMember(d, &s, name); err != nil {
				return nil, err
			}
			continue
		}
		if b != nil && b.count > 0 {
			if b.adoption != nil {
				if b.err != nil {
					return nil, b.err
				}
				// Start a new array after the abandoned bytes. The result reader
				// takes just this final section of the spool.
				*b = baseBuilder{adoption: b.adoption}
				if err := b.adoption.restart(); err != nil {
					return nil, err
				}
			} else {
				spilled := b.entries.Spilled() || b.paths.sorted.Spilled()
				if err = errors.Join(b.err, b.entries.Close(), b.paths.sorted.Close()); err != nil {
					return nil, err
				}
				*b = *o.builder()
				b.spilled = spilled
			}
			f, err := src.File()
			if err != nil {
				return nil, err
			}
			if _, err = f.Seek(0, io.SeekStart); err != nil {
				return nil, err
			}
			return o.decodeSingleBase(src, b, strict, true)
		}
		count, err = decodeBaseFiles(d, b, sorted)
		if err != nil {
			return nil, err
		}
		if sorted != nil {
			b.spilled = b.spilled || sorted.Spilled()
			if count == 0 {
				// A reset discards the slots, but not earlier decode errors.
				if err := replayBaseFiles(sorted, b, 0); err != nil {
					return nil, err
				}
				if err := sorted.Close(); err != nil {
					return nil, err
				}
				sorted = o.dir.New(o.budget, byOrdinal)
			}
		}
	}
	if tok != nil {
		if _, err := d.Token(); err != nil {
			return nil, manifestTokenError(err)
		}
	}
	// ListSnapshots historically consumes only the first value.
	if strict {
		if _, err = d.Token(); !errors.Is(err, io.EOF) {
			if err == nil {
				err = errors.New("invalid manifest JSON: data after the top-level value")
			}
			return nil, err
		}
	}
	if sorted == nil {
		return &s, nil
	}
	return &s, replayBaseFiles(sorted, b, count)
}

func replayBaseFiles(sorted *extsort.Sorter, b *baseBuilder, count uint64) error {
	var i uint64
	var entry SnapshotFile
	err := sorted.Drain(func(raw []byte) error {
		if next := walkOrder.Uint64(raw); next != i {
			if i < count {
				b.keep(&entry)
			}
			i, entry = next, SnapshotFile{}
		}
		return decodeBaseFile(raw[8:], i, &entry)
	})
	if err == nil && i < count {
		b.keep(&entry)
	}
	return err
}

func decodeBaseFiles(d *json.Decoder, b *baseBuilder, sorted *extsort.Sorter) (uint64, error) {
	start, err := d.Token()
	if err != nil {
		return 0, manifestTokenError(err)
	}
	if b != nil {
		b.array = start != nil
	}
	if start == nil {
		return 0, nil
	}
	if start != json.Delim('[') {
		// Match ListSnapshots' type error without buffering an object.
		if start == json.Delim('{') {
			start = struct{}{}
		}
		raw, err := json.Marshal(map[string]any{"files": start})
		if err != nil {
			return 0, err
		}
		return 0, json.Unmarshal(raw, &Snapshot{})
	}
	var count uint64
	var raw json.RawMessage
	for d.More() {
		if err := d.Decode(&raw); err != nil {
			return 0, manifestTokenError(err)
		}
		if sorted != nil {
			if err := sorted.Add(append(walkOrder.AppendUint64(nil, count), raw...)); err != nil {
				return 0, err
			}
		} else {
			var entry SnapshotFile
			if err := decodeBaseFile(raw, count, &entry); err != nil {
				return 0, manifestTokenError(err)
			}
			if b != nil {
				b.keep(&entry)
			}
		}
		count++
	}
	if _, err := d.Token(); err != nil {
		return 0, manifestTokenError(err)
	}
	return count, nil
}

func decodeBaseFile(raw []byte, index uint64, entry *SnapshotFile) error {
	err := json.Unmarshal(raw, entry)
	if _, ok := errors.AsType[*json.UnmarshalTypeError](err); !ok {
		return err
	}

	// Decode just the failing record in its original container. encoding/json
	// versions differ on the enclosing struct and whether paths include indices.
	data := append([]byte(`{"files":[`), raw...)
	err = json.Unmarshal(append(data, ']', '}'), &Snapshot{})
	if e, ok := errors.AsType[*json.UnmarshalTypeError](err); ok && index != 0 {
		// Only adjust an index if the decoder emitted one.
		e.Field = strings.Replace(e.Field, ".0", fmt.Sprintf(".%d", index), 1)
	}
	return err
}
