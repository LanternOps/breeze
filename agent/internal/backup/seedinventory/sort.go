package seedinventory

import (
	"bufio"
	"cmp"
	"container/heap"
	"encoding/binary"
	"io"
	"slices"
	"strconv"
	"strings"
)

// A run has a fixed-width table followed by its path bytes in table order.
// Long paths neither truncate nor inflate every other record.
const width = 44
const maxRuns = 64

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

func (s *store) item(r Record) (item, error) {
	label, rel, ok := strings.Cut(r.Path, "/")
	digits, prefixed := strings.CutPrefix(label, "path_")
	root, err := strconv.ParseUint(digits, 10, 32)
	if !ok || !prefixed || err != nil || root >= uint64(len(s.LiveRoots)) {
		return item{}, errTorn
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
	slices.SortFunc(s.batch, func(a, b item) int {
		if less(a, b) {
			return -1
		}
		if less(b, a) {
			return 1
		}
		return 0
	})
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

type mergeHeap []*reader

func (h mergeHeap) Len() int { return len(h) }

func (h mergeHeap) Less(i, j int) bool { return less(h[i].head, h[j].head) }

func (h mergeHeap) Swap(i, j int) { h[i], h[j] = h[j], h[i] }

func (h *mergeHeap) Push(x any) { *h = append(*h, x.(*reader)) }

func (h *mergeHeap) Pop() any {
	i := len(*h) - 1
	x := (*h)[i]
	*h = (*h)[:i]
	return x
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
	if s.Done == nil {
		return nil, nil
	}
	done := make([]byte, (s.SeedFilesInventoried+7)/8)
	index := 0
	for _, seg := range s.Runs {
		r := s.reader(seg, index)
		for r.left > 0 {
			if err := s.ctx.Err(); err != nil {
				return nil, err
			}
			if err := r.advance(s); err != nil {
				return nil, err
			}
			if s.Done(r.head.Path) {
				done[index/8] |= 1 << (index % 8)
			}
			index++
		}
	}
	return done, nil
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
	return s.mergeRuns(s.Runs, done, visit)
}

func (s *store) mergeRuns(runs []run, done []byte, visit func(Record) error) error {
	var h mergeHeap
	index := 0
	for _, seg := range runs {
		r := s.reader(seg, index)
		pending, err := r.pending(s, done)
		if err != nil {
			return err
		}
		if pending {
			h = append(h, r)
		}
		index += seg.Count
	}
	heap.Init(&h)
	for len(h) > 0 {
		if err := s.ctx.Err(); err != nil {
			return err
		}
		r := h[0]
		if err := visit(r.head.Record); err != nil {
			return err
		}
		pending, err := r.pending(s, done)
		if err != nil {
			return err
		}
		if pending {
			heap.Fix(&h, 0)
		} else {
			heap.Pop(&h)
		}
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

// Merge the smallest runs first to avoid rewriting a growing prefix on
// every pass. Stream twice (table, then paths) to bound memory and keep
// the old cursor's entire prefix intact until the next atomic commit.
func (s *store) compact() error {
	slices.SortFunc(s.Runs, func(a, b run) int { return cmp.Compare(a.Count, b.Count) })
	const fanIn = maxRuns / 2
	group := s.Runs[:fanIn]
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
			return err
		}
	}
	if err := out.Flush(); err != nil {
		return err
	}
	end, err := s.data.Seek(0, io.SeekCurrent)
	if err != nil {
		return err
	}
	s.DataEnd = end
	s.Runs = append(slices.Delete(s.Runs, 0, fanIn), merged)
	slices.SortFunc(s.Runs, func(a, b run) int { return cmp.Compare(a.Offset, b.Offset) })
	return nil
}
