package manifestsource

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strconv"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/securefs"
)

// rootStaging is the workspace of a reader given Options.Root. Files are
// created, read and removed through the root handle. A provider can only be
// given a path, so it gets one built on the handle's anchor, never on the
// directory's name.
type rootStaging struct {
	root    *os.Root
	anchor  string
	release func()
	names   map[string]bool
}

func newRootStaging(root *os.Root) (*rootStaging, error) {
	// The same rule as the path spool: only the directory itself must be
	// private, never its parent.
	dir, err := root.Open(".")
	if err != nil {
		return nil, err
	}
	_, err = securefs.PrivateDirFileInfo(dir)
	if err = errors.Join(err, dir.Close()); err != nil {
		return nil, fmt.Errorf("manifest state: %w", err)
	}
	anchor, release, err := securefs.AnchorDir(root)
	if err != nil {
		return nil, err
	}
	return &rootStaging{root: root, anchor: anchor, release: release, names: map[string]bool{}}, nil
}

// create makes an exclusive staging file. It returns the file's handle, its
// name in the root and the anchored path a provider may write it through.
func (r *rootStaging) create(prefix string) (*os.File, string, string, error) {
	for range 10000 {
		name := prefix + strconv.FormatUint(uint64(rand.Uint32()), 10)
		f, err := r.root.OpenFile(name, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
		if errors.Is(err, fs.ErrExist) {
			continue
		}
		if err != nil {
			return nil, "", "", err
		}
		r.names[name] = true
		return f, name, filepath.Join(r.anchor, name), nil
	}
	return nil, "", "", &fs.PathError{Op: "createtemp", Path: prefix + "*", Err: fs.ErrExist}
}

func (r *rootStaging) remove(name string) {
	if err := r.root.Remove(name); err == nil || errors.Is(err, fs.ErrNotExist) {
		delete(r.names, name)
	}
}

func (r *rootStaging) close() {
	for name := range r.names {
		_ = r.root.Remove(name)
	}
	r.names = nil
	r.release()
}

// handleSize checks a download through the handle that will be read.
func handleSize(f *os.File, limit int64) (int64, error) {
	info, err := f.Stat()
	if err != nil {
		return 0, err
	}
	if !info.Mode().IsRegular() {
		return 0, errors.New("manifest download is not a regular file")
	}
	if limit >= 0 && info.Size() > limit {
		return info.Size(), providers.ErrDownloadLimit
	}
	return info.Size(), nil
}

// openRootedManifest is OpenManifest with Options.Root.
func openRootedManifest(p providers.BackupProvider, id, key, canonical string, o Options) (*ManifestSource, error) {
	if o.FetchRoot != nil || o.KeepParts {
		return nil, errors.New("a manifest staging root cannot be combined with FetchRoot or KeepParts")
	}
	staged, err := newRootStaging(o.Root)
	if err != nil {
		return nil, failure("transport", err, false)
	}
	dir := o.RootDir
	if dir == "" {
		dir = o.Root.Name()
	}
	s := &ManifestSource{Format: "single", RootKey: key, opts: o, staged: staged, dir: dir}
	s.cleanup = staged.close
	success := false
	defer func() {
		if !success {
			s.Close()
		}
	}()
	f, _, dst, err := staged.create("object-")
	if err != nil {
		return nil, err
	}
	s.file = f
	if err := p.Download(key, dst); err != nil {
		return nil, err
	}
	if s.Root.Size, err = handleSize(f, -1); err != nil {
		return nil, failure("transport", err, false)
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return nil, failure("transport", err, false)
	}
	if err := s.classify(p, id, key, canonical); err != nil {
		return nil, err
	}
	success = true
	return s, nil
}

// assembleRooted is assemble for Options.Root. The caller's directory is
// already exclusive to it, so no manifest-reads slot is taken. The logical
// file is read back through the handle that wrote it.
func (s *ManifestSource) assembleRooted() (*os.File, error) {
	var stored int64
	for _, p := range s.doc.Parts {
		stored = max(stored, p.Bytes)
	}
	if err := providers.CheckManifestSpace(s.dir, stored+s.doc.DecodedBytes); err != nil {
		return nil, failure("transport", err, true)
	}
	f, _, _, err := s.staged.create("logical-")
	if err != nil {
		return nil, failure("transport", providers.ManifestWriteError(s.dir, s.doc.DecodedBytes, err), true)
	}
	fail := func(err error) (*os.File, error) {
		_ = f.Close()
		return nil, err
	}
	h := sha256.New()
	out := io.MultiWriter(f, h)
	for i, p := range s.doc.Parts {
		if err := providers.CheckManifestSpace(s.dir, p.Bytes+p.DecodedBytes); err != nil {
			return fail(failure("transport", err, true))
		}
		if err := s.unpackRooted(s.SegmentKeys[i], p, out); err != nil {
			return fail(err)
		}
	}
	size, err := f.Stat()
	if err != nil {
		return fail(failure("transport", err, true))
	}
	if size.Size() != s.doc.DecodedBytes || fmt.Sprintf("%x", h.Sum(nil)) != s.doc.DecodedSHA256 {
		return fail(failure("logical_mismatch", errors.New("logical size or digest differs"), true))
	}
	if _, err = f.Seek(0, io.SeekStart); err != nil {
		return fail(failure("transport", err, true))
	}
	if err := countEntries(f, s.doc.Entries); err != nil {
		if _, ok := errors.AsType[*os.PathError](err); ok {
			return fail(failure("transport", err, true))
		}
		return fail(failure("logical_mismatch", err, true))
	}
	if _, err = f.Seek(0, io.SeekStart); err != nil {
		return fail(failure("transport", err, true))
	}
	return f, nil
}

// unpackRooted is unpack for Options.Root. The segment is fetched through
// the anchored path, then checked and read through its own handle and
// removed through the root as soon as it is decoded.
func (s *ManifestSource) unpackRooted(key string, p part, out io.Writer) error {
	f, name, dst, err := s.staged.create("object-")
	if err != nil {
		return failure("transport", providers.ManifestWriteError(s.dir, p.Bytes, err), true)
	}
	defer func() {
		_ = f.Close()
		s.staged.remove(name)
	}()
	if err = s.opts.FetchPart(key, dst, p.Bytes); err != nil {
		return downloadError(providers.ManifestWriteError(s.dir, p.Bytes, err), true)
	}
	if _, err = handleSize(f, p.Bytes); err != nil {
		return downloadError(err, true)
	}
	if _, err = f.Seek(0, io.SeekStart); err != nil {
		return failure("transport", err, true)
	}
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
	return nil
}
