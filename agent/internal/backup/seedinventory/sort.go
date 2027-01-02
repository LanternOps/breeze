package seedinventory

import (
	"bufio"
	"encoding/binary"
	"io"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
)

// A run has a fixed-width table followed by its path bytes in table order.
// Long paths neither truncate nor inflate every other record.
const width = 44
const maxRuns = extsort.MaxRuns

type run struct {
	Offset int64
	Count  int
}

type item struct {
	Record
	profile bool // derived for comparison only, never persisted
}

func less(a, b item) bool {
	if a.profile != b.profile {
		return a.profile
	}
	if a.Size != b.Size {
		return a.Size < b.Size
	}
	return a.Path < b.Path
}

func (s *store) splitPath(r Record) (int, string, error) {
	label, rel, ok := strings.Cut(r.Path, "/")
	digits, prefixed := strings.CutPrefix(label, "path_")
	root, err := strconv.ParseUint(digits, 10, 32)
	if !ok || !prefixed || err != nil || root >= uint64(len(s.LiveRoots)) {
		return 0, "", errTorn
	}
	return int(root), rel, nil
}
func (s *store) item(r Record) (item, error) {
	root, rel, err := s.splitPath(r)
	if err != nil {
		return item{}, err
	}
	path := strings.ReplaceAll(s.LiveRoots[root]+"/"+rel, "\\", "/")
	parts := strings.Split(path, "/")
	for i, p := range parts {
		if i+2 < len(parts) && (strings.EqualFold(p, "users") || strings.EqualFold(p, "home")) {
			return item{r, true}, nil
		}
	}
	return item{Record: r}, nil
}

func (s *store) add(r Record) error {
	if err := s.ctx.Err(); err != nil {
		return err
	}
	// Report spills within a large directory without committing its cursor.
	if len(s.batch) == 0 && s.SeedFilesInventoried > s.reported {
		s.report()
	}
	it, err := s.item(r)
	if err != nil {
		return err
	}
	s.batch = append(s.batch, it)
	s.pathBytes += len(r.Path)
	s.SeedFilesInventoried++
	s.SeedBytesInventoried += r.Size
	if len(s.batch) >= s.segmentSize || s.pathBytes >= 8<<20 {
		if err := s.flush(); err != nil {
			return err
		}
	}
	return nil
}

var order = binary.LittleEndian

func (s *store) flush() error {
	if len(s.batch) == 0 {
		return nil
	}
	size := len(s.batch)*width + s.pathBytes
	if len(s.Runs) >= maxRuns {
		if err := s.compact(); err != nil {
			return err
		}
	}
	extsort.Sort(s.batch, less)
	buf := make([]byte, size)
	pos := len(s.batch) * width
	for i, r := range s.batch {
		b := buf[i*width:]
		encode(b, r.Record)
		pos += copy(buf[pos:], r.Path)
	}
	if _, err := s.data.Write(buf); err != nil {
		return err
	}
	s.Runs = append(s.Runs, run{s.DataEnd, len(s.batch)})
	s.DataEnd += int64(size)
	clear(s.batch)
	s.batch = s.batch[:0]
	s.pathBytes = 0
	return nil
}

type reader struct {
	table, paths *bufio.Reader
	left, index  int
	head         item
}

func (r *reader) advance(s *store) error {
	var b [width]byte
	if _, err := io.ReadFull(r.table, b[:]); err != nil {
		return err
	}
	length := order.Uint32(b[40:])
	if length > maxPathBytes {
		return errTorn
	}
	path := make([]byte, length)
	if _, err := io.ReadFull(r.paths, path); err != nil {
		return err
	}
	var err error
	r.head, err = s.item(Record{
		Path:   string(path),
		Size:   int64(order.Uint64(b[:])),
		Mtime:  int64(order.Uint64(b[8:])),
		Volume: order.Uint64(b[16:]),
		FileID: [16]byte(b[24:40]),
	})
	if err != nil {
		return err
	}
	r.left--
	r.index++
	return nil
}

func (s *store) reader(seg run, index int) *reader {
	tableEnd := seg.Offset + int64(width*seg.Count)
	return &reader{
		table: bufio.NewReader(io.NewSectionReader(s.data.File, seg.Offset, tableEnd-seg.Offset)),
		paths: bufio.NewReader(io.NewSectionReader(s.data.File, tableEnd, s.DataEnd-tableEnd)),
		left:  seg.Count, index: index - 1,
	}
}

// Join against one stable view of the promoted base before any visitor
// can change it. No done state survives a change of base or a retry.
func (s *store) join() ([]byte, error) {
	if s.Done == nil && s.Coverage == nil {
		return nil, nil
	}
	done := make([]byte, (s.SeedFilesInventoried+7)/8)
	if s.Coverage != nil {
		return done, s.Coverage(done, s.scanKeys)
	}
	err := s.scanRecords(func(r Record, index int) error {
		if s.Done(r.Path) {
			done[index/8] |= 1 << (index % 8)
		}
		return nil
	})
	return done, err
}

// The queue prefix retains root types across retries. A selected file and
// a directory containing a same-named child have indistinguishable labels.
func (s *store) scanKeys(add func(string, int) error) error {
	if len(s.JoinRoots) != len(s.Roots) {
		return errTorn
	}
	files := make([]bool, len(s.Roots))
	for pos := int64(0); pos < s.QueueEnd; {
		q, next, err := s.directory(pos)
		if err != nil {
			return err
		}
		if q.rel != "" {
			break
		}
		files[q.root] = q.fileRoot
		pos = next
	}
	return s.scanRecords(func(r Record, index int) error {
		root, rel, err := s.splitPath(r)
		if err != nil {
			return err
		}
		key := s.JoinRoots[root]
		if !files[root] {
			key = filepath.Join(key, filepath.FromSlash(rel))
		}
		return add(key, index)
	})
}

func (s *store) scanRecords(visit func(Record, int) error) error {
	index := 0
	for _, seg := range s.Runs {
		r := s.reader(seg, index)
		for r.left > 0 {
			if err := s.ctx.Err(); err != nil {
				return err
			}
			if err := r.advance(s); err != nil {
				return err
			}
			if err := visit(r.head.Record, index); err != nil {
				return err
			}
			index++
		}
	}
	return nil
}

func (r *reader) pending(s *store, done []byte) (bool, error) {
	for r.left > 0 {
		if err := s.ctx.Err(); err != nil {
			return false, err
		}
		if err := r.advance(s); err != nil {
			return false, err
		}
		if done == nil || done[r.index/8]&(1<<(r.index%8)) == 0 {
			return true, nil
		}
	}
	return false, nil
}

func (s *store) merge(visit func(Record) error) error {
	done, err := s.join()
	if err != nil {
		return err
	}
	return s.mergeRuns(s.Runs, done, func(r Record) error {
		if s.neverRecord(r) {
			return nil // only a list that an earlier agent saved holds one
		}
		return visit(r)
	})
}

func (s *store) mergeRuns(runs []run, done []byte, visit func(Record) error) error {
	var inputs []extsort.Next[item]
	index := 0
	for _, seg := range runs {
		r := s.reader(seg, index)
		index += seg.Count
		inputs = append(inputs, func() (item, bool, error) {
			pending, err := r.pending(s, done)
			return r.head, pending, err
		})
	}
	if err := extsort.Merge(inputs, less, func(it item) error {
		if err := s.ctx.Err(); err != nil {
			return err
		}
		return visit(it.Record)
	}); err != nil {
		return err
	}
	return s.ctx.Err()
}

func encode(b []byte, r Record) {
	order.PutUint64(b, uint64(r.Size))
	order.PutUint64(b[8:], uint64(r.Mtime))
	order.PutUint64(b[16:], r.Volume)
	copy(b[24:40], r.FileID[:])
	order.PutUint32(b[40:], uint32(len(r.Path)))
}

// Merge adjacent runs in insertion order to avoid rewriting a growing prefix on
// every pass. Stream twice (table, then paths) to bound memory and keep
// the old cursor's entire prefix intact until the next atomic commit.
func (s *store) compact() error {
	runs, err := extsort.Compact(s.Runs, func(r run) int { return r.Count }, s.writeMerged)
	if err != nil {
		return err
	}
	s.Runs = runs
	return nil
}

func (s *store) writeMerged(group []run) (run, error) {
	merged := run{Offset: s.DataEnd}
	for _, seg := range group {
		merged.Count += seg.Count
	}
	out := bufio.NewWriterSize(&s.data, 256<<10)
	var header [width]byte
	for _, paths := range []bool{false, true} {
		err := s.mergeRuns(group, nil, func(r Record) error {
			if paths {
				_, err := out.WriteString(r.Path)
				return err
			}
			encode(header[:], r)
			_, err := out.Write(header[:])
			return err
		})
		if err != nil {
			return run{}, err
		}
	}
	if err := out.Flush(); err != nil {
		return run{}, err
	}
	end, err := s.data.Seek(0, io.SeekCurrent)
	if err != nil {
		return run{}, err
	}
	s.DataEnd = end
	return merged, nil
}
