// Package manifestsource verifies the root and segments of a snapshot
// before exposing the logical manifest to any reader.
package manifestsource

import (
	"bufio"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

var (
	ErrInvalid      = errors.New("manifest_v4_invalid")
	ErrRootMismatch = errors.New("manifest digest or size mismatch")
)

type rootMismatch struct {
	Got, Expected providers.UploadDigest
	Key           string
}

func (e *rootMismatch) Error() string {
	return fmt.Sprintf("manifest %s is %d bytes with SHA-256 %s, attested as %d bytes with %s", e.Key, e.Got.Size, e.Got.SHA256, e.Expected.Size, e.Expected.SHA256)
}
func (e *rootMismatch) Unwrap() error { return ErrRootMismatch }

type readError struct {
	kind  string
	cause error
}

func (e *readError) Error() string { return e.cause.Error() }

func (e *readError) Unwrap() error { return e.cause }

func Kind(err error) string {
	if e, ok := errors.AsType[*readError](err); ok {
		return e.kind
	}
	if errors.Is(err, providers.ErrObjectNotFound) {
		return "not_found"
	}
	return ""
}

func failure(kind string, err error, v4 bool) error {
	e := &readError{kind, err}
	if v4 && kind != "transport" && kind != "not_found" {
		return fmt.Errorf("%w: %s: %w", ErrInvalid, kind, e)
	}
	return e
}

func downloadError(err error, segment bool) error {
	kind := "transport"
	if errors.Is(err, providers.ErrObjectNotFound) {
		kind = "not_found"
		if segment {
			kind = "segment_missing"
		}
	}
	if errors.Is(err, providers.ErrDownloadLimit) {
		kind = "too_large"
		if segment {
			kind = "segment_size_mismatch"
		}
	}
	return failure(kind, err, segment)
}

type Options struct {
	// RootDir is the original download location (empty means OS temp).
	RootDir string
	// StagingDir overrides the configured staging parent for v4 assembly only.
	StagingDir string
	Limits     Limits
	Expected   *providers.UploadDigest
	// Key preserves the exact spelling returned by a listing.
	Key string
	// FetchRoot lets integrity own attestation and vault retry. Close removes the returned file.
	// A nonempty SHA-256 was already verified by the downloader.
	FetchRoot func(key, dir string) (path, verifiedSHA256 string, err error)
	// FetchPart preserves the caller's cancellation and stall policy.
	FetchPart func(key, dst string, limit int64) error
	KeepParts bool
	// Root, when set, is a private directory the caller has already opened
	// and verified. Every staging file (the root download, segments and the
	// assembled logical manifest) is then created there under an exclusive
	// random name, read through its own handle and removed through Root.
	// Downloads write to a path anchored on Root's handle
	// (securefs.AnchorDir), so renaming the directory or planting a link at
	// its name cannot redirect them. RootDir then only names the directory
	// in messages and free-space checks, and RootPath stays empty. FetchRoot
	// and KeepParts hand out paths and are refused with Root.
	Root *os.Root
}

type ManifestSource struct {
	Format, RootKey, RootPath string
	// Root always carries the size. Use RootDigest to request the hash.
	Root        providers.UploadDigest
	SegmentKeys []string
	// PartPaths contains only the original verified bytes for vault mirroring.
	PartPaths map[string]string
	dir       string
	cleanup   func()
	opts      Options
	doc       *document
	file      *os.File
	err       error
	// staged is the Root-mode workspace; nil without Options.Root.
	staged *rootStaging
}

func (s *ManifestSource) Close() { _ = s.CloseChecked() }

// CloseChecked also reports a closing error to readers that collect it.
func (s *ManifestSource) CloseChecked() error {
	var err error
	if s.cleanup != nil {
		if s.file != nil {
			err = s.file.Close()
		}
		s.cleanup()
		s.cleanup = nil
	}
	return err
}

// DownloadPlain preserves plain Download for providers whose context-aware
// variant is used only by the verify watchdog.
func DownloadPlain(p providers.BackupProvider, key, dst string, limit int64) error {
	if _, ok := p.(providers.LimitedDownloader); ok {
		return Download(context.Background(), p, key, dst, limit)
	}
	if err := p.Download(key, dst); err != nil {
		return err
	}
	return checkSize(dst, limit)
}

// Download applies the bound at the provider when available, and always
// checks the private file before a caller can open or hash it.
func Download(ctx context.Context, p providers.BackupProvider, key, dst string, limit int64) error {
	var err error
	if d, ok := p.(providers.LimitedDownloader); ok {
		err = d.DownloadLimited(ctx, key, dst, limit)
	} else if d, ok := p.(providers.ContextDownloader); ok && ctx != nil {
		err = d.DownloadContext(ctx, key, dst)
	} else {
		err = p.Download(key, dst)
	}
	if err != nil {
		return err
	}
	return checkSize(dst, limit)
}

func regularSize(dst string) (int64, error) {
	info, err := os.Lstat(dst)
	if err != nil {
		return 0, err
	}
	if !info.Mode().IsRegular() {
		return 0, errors.New("manifest download is not a regular file")
	}
	return info.Size(), nil
}

func checkSize(dst string, limit int64) error {
	size, err := regularSize(dst)
	if err != nil {
		return err
	}
	if limit >= 0 && size > limit {
		return providers.ErrDownloadLimit
	}
	return nil
}

func newFile(dir string) (string, error) {
	f, err := os.CreateTemp(dir, "object-")
	if err != nil {
		return "", err
	}
	return f.Name(), f.Close()
}

func digest(f *os.File) (providers.UploadDigest, error) {
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err == nil {
		_, err = f.Seek(0, io.SeekStart)
	}
	return providers.UploadDigest{Size: n, SHA256: fmt.Sprintf("%x", h.Sum(nil))}, err
}

// OpenManifest binds the root before classification. Read and File finish
// all checks before exposing even one logical byte. The caller owns Close.
func OpenManifest(p providers.BackupProvider, id string, o Options) (*ManifestSource, error) {
	var err error
	canonical := "snapshots/" + id + "/manifest.json"
	key := o.Key
	if key == "" {
		key = canonical
	}
	if o.Root != nil {
		return openRootedManifest(p, id, key, canonical, o)
	}
	s := &ManifestSource{Format: "single", RootKey: key, opts: o}
	s.cleanup = func() {
		if s.RootPath != "" {
			_ = os.Remove(s.RootPath)
		}
	}
	success := false
	defer func() {
		if !success {
			s.Close()
		}
	}()
	if o.FetchRoot != nil {
		s.RootPath, s.Root.SHA256, err = o.FetchRoot(key, o.RootDir)
	} else {
		s.RootPath, err = newFile(o.RootDir)
		if err == nil {
			err = p.Download(key, s.RootPath)
		}
	}
	if err != nil {
		return nil, err
	}
	s.Root.Size, err = regularSize(s.RootPath)
	if err != nil {
		return nil, failure("transport", err, false)
	}
	s.file, err = os.Open(s.RootPath)
	if err != nil {
		return nil, failure("transport", err, false)
	}
	if err := s.classify(p, id, key, canonical); err != nil {
		return nil, err
	}
	success = true
	return s, nil
}

// classify inspects the opened root and prepares v4 segment reads.
func (s *ManifestSource) classify(p providers.BackupProvider, id, key, canonical string) error {
	o := s.opts
	if err := s.inspectRoot(s.file, id); err != nil {
		return err
	}
	if s.doc != nil {
		// Only the snapshot's own root can authorize reads from its parts
		// directory. Legacy listings may also contain nested manifest names.
		if key != canonical {
			return failure("root_invalid", errors.New("manifest key does not match snapshot"), true)
		}
		s.Format = "v4"
		_ = s.file.Close()
		s.file = nil
		for _, part := range s.doc.Parts {
			s.SegmentKeys = append(s.SegmentKeys, fmt.Sprintf("snapshots/%s/manifest-parts/%06d-%s.bin", id, part.Ordinal, part.SHA256))
		}
		if o.KeepParts {
			s.PartPaths = make(map[string]string)
		}
		if o.FetchPart == nil {
			s.opts.FetchPart = func(key, dst string, limit int64) error { return DownloadPlain(p, key, dst, limit) }
		}
	}
	return nil
}

// RootDigest reuses the integrity check or v4 classification hash. A late
// request on a single object must not move the reader's current position.
func (s *ManifestSource) RootDigest() (providers.UploadDigest, error) {
	if s.Root.SHA256 == "" {
		if s.file == nil {
			return providers.UploadDigest{}, os.ErrClosed
		}
		h := sha256.New()
		if _, err := io.CopyN(h, io.NewSectionReader(s.file, 0, s.Root.Size), s.Root.Size); err != nil {
			return providers.UploadDigest{}, failure("transport", err, false)
		}
		s.Root.SHA256 = fmt.Sprintf("%x", h.Sum(nil))
	}
	return s.Root, nil
}

func (s *ManifestSource) inspectRoot(f io.ReaderAt, id string) error {
	o := s.opts
	var data []byte
	if s.Root.Size <= bound(o.Limits.RootBytes, rootBytes) {
		data = make([]byte, s.Root.Size)
		if _, err := f.ReadAt(data, 0); err != nil {
			return failure("transport", err, false)
		}
	}
	if o.Expected != nil {
		if s.Root.SHA256 == "" && data != nil {
			s.Root.SHA256 = fmt.Sprintf("%x", sha256.Sum256(data))
		}
		got, err := s.RootDigest()
		if err != nil {
			return err
		}
		if got != *o.Expected {
			return &rootMismatch{Got: got, Expected: *o.Expected, Key: s.RootKey}
		}
	}
	if data != nil {
		doc, err := parseRoot(data, id, o.Limits)
		if err != nil {
			return err
		}
		s.doc = doc
		if doc != nil && s.Root.SHA256 == "" {
			s.Root.SHA256 = fmt.Sprintf("%x", sha256.Sum256(data))
		}
	}
	if s.doc == nil && o.Limits.SingleBytes > 0 && s.Root.Size > o.Limits.SingleBytes {
		return downloadError(providers.ErrDownloadLimit, false)
	}
	return nil
}

func (s *ManifestSource) Read(b []byte) (int, error) {
	f, err := s.File()
	if err != nil {
		return 0, err
	}
	n, err := f.Read(b)
	if err != nil && err != io.EOF {
		return n, failure("transport", err, s.doc != nil)
	}
	return n, err
}

// File returns the same verified private file for selective restore rescans.
func (s *ManifestSource) File() (*os.File, error) {
	if s.cleanup == nil {
		return nil, os.ErrClosed
	}
	if s.file == nil && s.err == nil {
		s.file, s.err = s.assemble()
	}
	return s.file, s.err
}

func (s *ManifestSource) assemble() (*os.File, error) {
	if s.staged != nil {
		return s.assembleRooted()
	}
	dir, release, err := providers.ManifestSpool(s.opts.StagingDir)
	if err != nil {
		return nil, failure("transport", providers.ManifestWriteError(dir, s.doc.DecodedBytes, err), true)
	}
	s.dir = dir
	removeRoot := s.cleanup
	s.cleanup = func() { release(); removeRoot() }
	var stored int64
	for _, p := range s.doc.Parts {
		if s.opts.KeepParts {
			stored += p.Bytes
		} else {
			stored = max(stored, p.Bytes)
		}
	}
	if err := providers.CheckManifestSpace(s.dir, stored+s.doc.DecodedBytes); err != nil {
		return nil, failure("transport", err, true)
	}
	f, err := os.CreateTemp(s.dir, "logical-")
	if err != nil {
		return nil, failure("transport", providers.ManifestWriteError(s.dir, s.doc.DecodedBytes, err), true)
	}
	h := sha256.New()
	out := io.MultiWriter(f, h)
	for i, p := range s.doc.Parts {
		if err := providers.CheckManifestSpace(s.dir, p.Bytes+p.DecodedBytes); err != nil {
			_ = f.Close()
			return nil, failure("transport", err, true)
		}
		if err := s.unpack(s.SegmentKeys[i], p, out); err != nil {
			_ = f.Close()
			return nil, err
		}
	}
	if err := f.Close(); err != nil {
		return nil, failure("transport", providers.ManifestWriteError(s.dir, s.doc.DecodedBytes, err), true)
	}
	f, err = os.Open(f.Name())
	if err != nil {
		return nil, failure("transport", err, true)
	}
	size, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, failure("transport", err, true)
	}
	if size.Size() != s.doc.DecodedBytes || fmt.Sprintf("%x", h.Sum(nil)) != s.doc.DecodedSHA256 {
		_ = f.Close()
		return nil, failure("logical_mismatch", errors.New("logical size or digest differs"), true)
	}
	if err := countEntries(f, s.doc.Entries); err != nil {
		_ = f.Close()
		if _, ok := errors.AsType[*os.PathError](err); ok {
			return nil, failure("transport", err, true)
		}
		return nil, failure("logical_mismatch", err, true)
	}
	if _, err = f.Seek(0, io.SeekStart); err != nil {
		_ = f.Close()
		return nil, failure("transport", err, true)
	}
	return f, nil
}

func (s *ManifestSource) unpack(key string, p part, out io.Writer) error {
	dst, err := newFile(s.dir)
	if err != nil {
		return failure("transport", providers.ManifestWriteError(s.dir, p.Bytes, err), true)
	}
	if !s.opts.KeepParts {
		defer func() { _ = os.Remove(dst) }()
	}
	if err = s.opts.FetchPart(key, dst, p.Bytes); err != nil {
		return downloadError(providers.ManifestWriteError(s.dir, p.Bytes, err), true)
	}
	if err = checkSize(dst, p.Bytes); err != nil {
		return downloadError(err, true)
	}
	f, err := os.Open(dst)
	if err != nil {
		return failure("transport", err, true)
	}
	defer func() { _ = f.Close() }()
	got, err := digest(f)
	if err != nil {
		return failure("transport", err, true)
	}
	if got.Size != p.Bytes {
		return failure("segment_size_mismatch", errors.New("short segment"), true)
	}
	if got.SHA256 != p.SHA256 {
		return failure("segment_digest_mismatch", errors.New("stored digest differs"), true)
	}
	if err := decompress(f, out, p.DecodedBytes); err != nil {
		if _, ok := errors.AsType[*os.PathError](err); ok {
			return failure("transport", providers.ManifestWriteError(s.dir, p.DecodedBytes, err), true)
		}
		return failure("segment_decode", err, true)
	}
	if s.opts.KeepParts {
		s.PartPaths[key] = dst
	}
	return nil
}

func decompress(src io.Reader, out io.Writer, n int64) error {
	b := bufio.NewReader(src)
	header, err := b.Peek(10)
	if err != nil {
		return err
	}
	if header[3] != 0 || string(header[4:8]) != "\x00\x00\x00\x00" {
		return errors.New("invalid gzip header")
	}
	gz, err := gzip.NewReader(b)
	if err != nil {
		return err
	}
	gz.Multistream(false)
	written, err := io.Copy(out, io.LimitReader(gz, n))
	if err == nil && written != n {
		err = errors.New("incorrect decoded length")
	}
	if err == nil {
		var extra [1]byte
		if more, probeErr := io.ReadFull(gz, extra[:]); probeErr != nil && probeErr != io.EOF {
			err = probeErr
		} else if more != 0 || probeErr != io.EOF {
			err = errors.New("invalid gzip trailer or excess decoded bytes")
		}
	}
	closeErr := gz.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if _, err := b.ReadByte(); err != nil && err != io.EOF {
		return err
	} else if err != io.EOF {
		return errors.New("trailing gzip data")
	}
	return nil
}
