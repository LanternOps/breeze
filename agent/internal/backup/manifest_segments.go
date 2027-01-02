package backup

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"
	"path"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// Manifest format 4 stores a large manifest as numbered compressed parts and
// a small root at the manifest's usual key. The root names the digest and
// length of every part and of the whole document, so whoever trusts the root
// can check everything it stands for. manifestsource is the reader.
const (
	manifestFormatSegmented = 4

	segmentThreshold  = 1536 << 20 // P: 75% of the server's single-object cap
	segmentTotalBytes = 16 << 30
	segmentPartBytes  = 32 << 20
	segmentMaxStored  = 33 << 20
	segmentMaxParts   = 512
	segmentRootBytes  = 1 << 20
	segmentEncoding   = "gzip-snapshot-json-v1"
	// Part of the format in practice: another level gives other part names,
	// and a retried run then cannot reuse the parts it already stored.
	segmentGzipLevel = 6
)

// Field order is the order the root is written in.
type manifestPart struct {
	Ordinal      int    `json:"ordinal"`
	Bytes        int64  `json:"bytes"`
	DecodedBytes int64  `json:"decodedBytes"`
	SHA256       string `json:"sha256"`
}

type manifestRootFiles struct {
	Encoding      string         `json:"encoding"`
	Entries       int            `json:"entries"`
	DecodedBytes  int64          `json:"decodedBytes"`
	DecodedSHA256 string         `json:"decodedSha256"`
	Parts         []manifestPart `json:"parts"`
}

type manifestRoot struct {
	ID            string            `json:"id"`
	FormatVersion int               `json:"formatVersion"`
	Files         manifestRootFiles `json:"files"`
}

func (r manifestRoot) encode() ([]byte, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(&r); err != nil {
		return nil, err
	}
	if b.Len() > segmentRootBytes {
		return nil, errManifestOverFormat
	}
	return b.Bytes(), nil
}

func manifestPartsPrefix(snapshotID string) string {
	return path.Join(snapshotRootDir, snapshotID, "manifest-parts") + "/"
}

// The name carries the digest, so a key never stands for two contents.
func (p manifestPart) key(snapshotID string) string {
	return fmt.Sprintf("%s%06d-%s.bin", manifestPartsPrefix(snapshotID), p.Ordinal, p.SHA256)
}

// segmentPublisher stores one finished document in parts. At most one part is
// on disk at a time, beside the document it is cut from.
type segmentPublisher struct {
	provider   providers.BackupProvider
	stagingDir string
	rec        *controlRecorder
	free       extsort.FreeSpace
	limits     manifestLimits
	// beforeRoot runs once every part is stored. Until then an error leaves
	// only objects that no manifest names.
	beforeRoot func()
}

// publish reads the document through reader, the pinned handle of the spool
// whose digest was measured while it was written. The root goes last.
func (p segmentPublisher) publish(ctx context.Context, snapshot *Snapshot, reader *os.File, digest providers.UploadDigest, entries int) (PublishedObject, error) {
	none := PublishedObject{}
	held, err := reader.Stat()
	if err != nil {
		return none, err
	}
	if err := checkManifestPath(reader.Name(), held); err != nil {
		return none, err
	}
	if held.Size() != digest.Size {
		return none, errors.New("manifest staging file size changed")
	}
	cut := limitOr(p.limits.partBytes, segmentPartBytes)
	total := (digest.Size + cut - 1) / cut
	if total > segmentMaxParts {
		return none, errManifestOverFormat
	}
	dir, err := privateManifestDir(ctx, segmentMaxStored)
	if err != nil {
		return none, err
	}
	defer p.discard(dir)

	existing := p.existingParts(ctx, snapshot.ID)
	decoded := sha256.New()
	src := &ctxReader{ctx: ctx, r: io.TeeReader(io.NewSectionReader(reader, 0, digest.Size), decoded)}
	parts := make([]manifestPart, 0, total)
	for left := digest.Size; left > 0; {
		part, upload, err := p.writePart(ctx, dir, src, min(left, cut))
		if err != nil {
			return none, err
		}
		part.Ordinal = len(parts)
		if err := p.store(ctx, part.key(snapshot.ID), upload, existing); err != nil {
			if errors.Is(err, errBackupStopped) {
				return none, err
			}
			return none, fmt.Errorf("failed to upload snapshot manifest part %d of %d: %w", part.Ordinal+1, total, err)
		}
		p.discard(upload.path)
		parts = append(parts, part)
		left -= part.DecodedBytes
	}
	// The root vouches for this digest. Publish nothing if the spool did not
	// hold the bytes the run wrote.
	if hex.EncodeToString(decoded.Sum(nil)) != digest.SHA256 {
		return none, errors.New("manifest staging file contents changed")
	}
	if err := checkManifestPath(reader.Name(), held); err != nil {
		return none, err
	}
	root, err := manifestRoot{ID: snapshot.ID, FormatVersion: manifestFormatSegmented, Files: manifestRootFiles{
		Encoding: segmentEncoding, Entries: entries, DecodedBytes: digest.Size, DecodedSHA256: digest.SHA256, Parts: parts,
	}}.encode()
	if err != nil {
		return none, err
	}
	upload, err := stagePrivateFile(dir, "root-*.json", digestBytes(root), func(w io.Writer) error {
		_, err := w.Write(root)
		return err
	})
	if err != nil {
		return none, err
	}
	if p.beforeRoot != nil {
		p.beforeRoot()
	}
	obj, err := publishSnapshotManifest(ctx, p.provider, p.stagingDir, p.rec, snapshot, &upload)
	if err != nil {
		return none, err
	}
	snapshot.segmented = true
	log.Info("stored the snapshot manifest in parts", "snapshotId", snapshot.ID,
		"parts", len(parts), "entries", entries, "bytes", digest.Size, "storedBytes", storedPartBytes(parts))
	return obj, nil
}

// discard removes a working file that is no longer needed. A virus scanner can
// hold one open for a moment on Windows. That must not cost a backup whose
// parts are stored: the run removes its whole scratch folder at the end, and
// the space check before every part still bounds what can pile up.
func (p segmentPublisher) discard(name string) {
	if err := os.RemoveAll(name); err != nil {
		log.Warn("could not remove a temporary manifest file yet", "path", name, "error", err.Error())
	}
}

func storedPartBytes(parts []manifestPart) (n int64) {
	for _, p := range parts {
		n += p.Bytes
	}
	return n
}

// existingParts lists what an interrupted attempt of this run stored. A
// failed listing only costs repeated uploads.
func (p segmentPublisher) existingParts(ctx context.Context, snapshotID string) map[string]bool {
	if ctx.Err() != nil || p.rec == nil || p.rec.journal == nil || !p.rec.journal.resumed {
		return nil
	}
	keys, err := p.provider.List(manifestPartsPrefix(snapshotID))
	if err != nil {
		log.Warn("could not list the manifest parts of an earlier attempt, uploading all of them", "snapshotId", snapshotID, "error", err.Error())
		return nil
	}
	existing := make(map[string]bool, len(keys))
	for _, k := range keys {
		existing[k] = true
	}
	return existing
}

func (p segmentPublisher) store(ctx context.Context, key string, upload manifestUpload, existing map[string]bool) error {
	if existing[key] {
		// Trust the stored bytes, not the name: a part can be incomplete.
		if d, ok := storedObjectDigesterOf(p.provider); ok {
			if got, err := d.StoredObjectDigest(ctx, key); err == nil && got == upload.digest {
				return nil
			}
		}
	}
	d, err := uploadWithDeadline(ctx, p.provider, p.stagingDir, upload.path, key, upload.digest.Size, &upload)
	if err != nil {
		return err
	}
	if d != upload.digest {
		return fmt.Errorf("control object %s changed while it was uploaded", key)
	}
	return nil
}

// writePart compresses the next n bytes of src into one gzip member. The
// header stays at its zero value: no time, no name, no flags.
func (p segmentPublisher) writePart(ctx context.Context, dir string, src io.Reader, n int64) (manifestPart, manifestUpload, error) {
	fail := func(err error) (manifestPart, manifestUpload, error) {
		if ctx.Err() != nil {
			err = errBackupStopped
		}
		return manifestPart{}, manifestUpload{}, err
	}
	maxStored := limitOr(p.limits.storedBytes, segmentMaxStored)
	if err := extsort.CheckSpace(dir, uint64(maxStored), p.free); err != nil {
		return fail(err)
	}
	var stored digestWriter
	stored.hash = sha256.New()
	upload, err := stagePrivateFile(dir, "part-*.bin", providers.UploadDigest{}, func(w io.Writer) error {
		gz, err := gzip.NewWriterLevel(io.MultiWriter(w, &stored), segmentGzipLevel)
		if err != nil {
			return err
		}
		_, err = io.CopyN(gz, src, n)
		return errors.Join(err, gz.Close())
	})
	if err != nil {
		return fail(err)
	}
	upload.digest = stored.digest()
	if upload.digest.Size > maxStored {
		return fail(fmt.Errorf("a compressed manifest part is %d bytes, more than the %d a reader accepts", upload.digest.Size, maxStored))
	}
	return manifestPart{Bytes: upload.digest.Size, DecodedBytes: n, SHA256: upload.digest.SHA256}, upload, nil
}

type digestWriter struct {
	hash hash.Hash
	n    int64
}

func (d *digestWriter) Write(b []byte) (int, error) {
	n, err := d.hash.Write(b)
	d.n += int64(n)
	return n, err
}

func (d *digestWriter) digest() providers.UploadDigest {
	return providers.UploadDigest{SHA256: hex.EncodeToString(d.hash.Sum(nil)), Size: d.n}
}

// publishWrittenManifest stores a manifest the in-memory pass wrote to name
// in parts when it must be. It reports false when one object is right.
func publishWrittenManifest(ctx context.Context, provider providers.BackupProvider, stagingDir string, rec *controlRecorder, snapshot *Snapshot, name string) (obj PublishedObject, segmented bool, err error) {
	var limits manifestLimits
	if rec != nil {
		limits = rec.limits
	}
	info, err := os.Stat(name)
	if err != nil {
		return obj, false, err
	}
	if segmented, err = limits.choose(provider, info.Size()); err != nil || !segmented {
		return obj, segmented, err
	}
	digest, err := digestLocalFile(name)
	if err != nil {
		return obj, true, err
	}
	reader, err := os.Open(name)
	if err != nil {
		return obj, true, err
	}
	defer func() { _ = reader.Close() }()
	obj, err = segmentPublisher{provider: provider, stagingDir: stagingDir, rec: rec, limits: limits}.publish(ctx, snapshot, reader, digest, len(snapshot.Files))
	return obj, true, err
}

// markManifestFormat reports a manifest stored in parts to the server, which
// must not hand that snapshot to a device that cannot read it.
func (j *BackupJob) markManifestFormat() {
	if j.Snapshot != nil && j.Snapshot.segmented {
		j.Metadata = map[string]any{"manifestFormatVersion": manifestFormatSegmented}
	}
}
