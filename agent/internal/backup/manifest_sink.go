package backup

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/manifestsource"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// manifestSink serializes committed entries in order. Its caller owns the
// spool and supplies the same entries (including descriptor slots) as the
// in-memory writer. Only the bytes before files are fixed at construction.
type manifestSink struct {
	w      io.Writer
	header []byte
	offset int64
	count  int
	length int64
	err    error
}

// A marker inside a string would have its quotes escaped. Keep both array
// brackets so the index can copy the entire JSON value without re-encoding.
func manifestEnvelope(snapshot Snapshot) ([]byte, []byte, error) {
	snapshot.Files = []SnapshotFile{}
	var b bytes.Buffer
	if err := json.NewEncoder(&b).Encode(&snapshot); err != nil {
		return nil, nil, err
	}
	const marker = `,"files":[]`
	p := bytes.Index(b.Bytes(), []byte(marker))
	if p < 0 {
		return nil, nil, errors.New("missing snapshot files")
	}
	split := p + len(marker) - 1
	return b.Bytes()[:split], b.Bytes()[split:], nil
}

func newManifestSink(w io.Writer, snapshot *Snapshot) (*manifestSink, error) {
	header, _, err := manifestEnvelope(Snapshot{ID: snapshot.ID, Timestamp: snapshot.Timestamp})
	if err != nil {
		return nil, err
	}
	s := &manifestSink{w: w, header: header, length: 2}
	if err := s.write(header); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *manifestSink) write(p []byte) error {
	n, err := s.w.Write(p)
	if err == nil && n != len(p) {
		err = io.ErrShortWrite
	}
	if err != nil {
		s.err = err
	}
	return err
}

func (s *manifestSink) Append(entry SnapshotFile) error {
	if s.err != nil {
		return s.err
	}
	b, err := json.Marshal(&entry)
	if err != nil {
		s.err = err
		return err
	}
	if s.count > 0 {
		if err := s.write([]byte{','}); err != nil {
			return err
		}
		s.length++
	}
	if err := s.write(b); err != nil {
		return err
	}
	s.count++
	s.length += int64(len(b))
	return nil
}

func (s *manifestSink) Finish(snapshot *Snapshot) error {
	if s.err != nil {
		return s.err
	}
	s.err = io.ErrClosedPipe
	if s.count == 0 {
		return errors.New("no files provided for snapshot")
	}
	header, tail, err := manifestEnvelope(*snapshot)
	if err != nil {
		return err
	}
	if !bytes.Equal(header, s.header) {
		return errors.New("snapshot header changed during emission")
	}
	return s.write(tail)
}

// ResultFileIndex exposes the files array only during result construction.
// A nil index asks the command to use the legacy snapshot's Files instead.
type ResultFileIndex interface {
	Spilled() bool
	Len() int
	EncodedLen() int64
	WriteJSON(io.Writer) error
}

// manifestIndex implements the command builder's resultFileIndex. The spool
// owner keeps the reader open until the result is built.
type manifestIndex struct {
	keys           *extsort.Sorter
	reader         io.ReaderAt
	offset, length int64
	count          int
	spilled        bool
}

// index is valid after Finish and a successful flush of the caller's writer.
func (s *manifestSink) index(reader io.ReaderAt, spilled bool) manifestIndex {
	return manifestIndex{reader: reader, offset: int64(len(s.header) - 1), length: s.length, count: s.count, spilled: spilled}
}

func (m manifestIndex) Spilled() bool     { return m.spilled }
func (m manifestIndex) Len() int          { return m.count }
func (m manifestIndex) EncodedLen() int64 { return m.length }
func (m manifestIndex) WriteJSON(w io.Writer) error {
	_, err := io.CopyN(w, io.NewSectionReader(m.reader, m.offset, m.length), m.length)
	return err
}

func (s *manifestSink) restart() error {
	s.offset += s.length - 1 // previous array lacks its closing bracket
	s.count = 0
	s.length = 2
	return s.write([]byte("["))
}

// Rebuild the command's typed JSON array while decoding a published
// manifest. The snapshot ID can follow files, so count references only
// after the metadata has been decoded.
func (r *streamRun) adopt(ctx context.Context, p providers.BackupProvider, prefix string) (snap *Snapshot, digest providers.UploadDigest, err error) {
	if err = ctx.Err(); err != nil {
		return
	}
	key := path.Join(prefix, snapshotManifestKey)
	src, err := manifestsource.OpenManifest(p, path.Base(prefix), runManifestOptions(backupScratch(ctx), key, nil))
	if err != nil {
		if diskErr := resumeStagingError(ctx, err); diskErr != nil {
			return nil, digest, diskErr
		}
		if manifestsource.Kind(err) == "not_found" {
			return nil, digest, nil
		}
		return nil, digest, fmt.Errorf("failed to check for an already-published manifest at %s: %w", key, err)
	}
	defer src.Close()
	_, err = src.File()
	if err != nil {
		if diskErr := resumeStagingError(ctx, err); diskErr != nil {
			return nil, digest, diskErr
		}
		return nil, digest, fmt.Errorf("failed to decode resume manifest %s: %w", key, err)
	}
	spool, err := r.workspace.createManifestSpool()
	if err != nil {
		return nil, digest, err
	}
	closed := false
	defer func() {
		if !closed {
			err = errors.Join(err, spool.Close())
		}
	}()
	buffer := bufio.NewWriterSize(spool, 64<<10)
	sink := manifestSink{w: buffer, length: 2}
	if err = sink.write([]byte("[")); err != nil {
		return nil, digest, err
	}
	visitor := &baseBuilder{adoption: &sink}
	snap, err = r.workspace.baseOptions(r.budget).decodeBase(src, visitor, true)
	if err == nil && src.Format == "single" && visitor.array {
		snap.Files = []SnapshotFile{}
	}
	if sink.err != nil {
		return nil, digest, sink.err
	}
	if err != nil {
		return nil, digest, fmt.Errorf("failed to decode resume manifest %s: %w", key, err)
	}
	if err = sink.write([]byte("]")); err != nil {
		return nil, digest, err
	}
	if err = buffer.Flush(); err != nil {
		return nil, digest, err
	}
	closed = true
	if err = spool.Close(); err != nil {
		return nil, digest, err
	}
	digest, err = src.RootDigest()
	if err != nil {
		return nil, digest, fmt.Errorf("failed to read resume manifest %s: %w", key, err)
	}
	r.result.reader, err = r.workspace.run.Open("manifest")
	if err != nil {
		return nil, digest, err
	}
	budget := r.budget
	if budget <= 0 {
		budget = extsort.DefaultBudget
	}
	if sink.length > int64(budget) {
		r.spill()
	}
	index := manifestIndex{reader: r.result.reader, offset: sink.offset, length: sink.length, count: sink.count}
	if snap.Files == nil && sink.count == 0 {
		index.reader = strings.NewReader("null")
		index.length = 4
	} else if err = index.eachFile(func(_ int, f SnapshotFile) error {
		if r.consume == nil && !r.spilled {
			snap.Files = append(snap.Files, f)
		}
		if f.HasContent() && isReferenceEntry(f, snap.ID) {
			r.result.references++
			r.result.referencedBytes += f.Size
		}
		return nil
	}); err != nil {
		return nil, digest, err
	}
	if r.consume != nil || r.spilled {
		snap.Files = nil
	}
	r.result.index = index
	return snap, digest, nil
}

// ManifestSource may stage the root or v4 parts on a different volume.
// Preserve that directory in the diagnostic, never the sort workspace.
func resumeStagingError(ctx context.Context, err error) error {
	if detail, ok := strings.CutPrefix(err.Error(), "disk_full: "); ok {
		return fmt.Errorf("%w: %s; nothing was published and the next run resumes", extsort.ErrDiskFull, detail)
	}
	if extsort.IsFull(err) {
		dir := backupScratch(ctx)
		if dir == "" {
			dir = os.TempDir()
		}
		return extsort.WriteError(dir, 1, err)
	}
	return nil
}
