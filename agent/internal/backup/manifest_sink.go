package backup

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
)

// manifestSink serializes committed entries in order. Its caller owns the
// spool and supplies the same entries (including descriptor slots) as the
// in-memory writer. Only the bytes before files are fixed at construction.
type manifestSink struct {
	w      io.Writer
	header []byte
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

// manifestIndex implements the command builder's resultFileIndex. The spool
// owner keeps the reader open until the result is built.
type manifestIndex struct {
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
