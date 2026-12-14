package seedinventory

import (
	"bufio"
	"container/heap"
	"encoding/binary"
	"io"
	"slices"
	"strings"
)

// A run has a fixed-width table followed by its path bytes in table order.
// Long paths neither truncate nor inflate every other record.
const width = 36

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

func (s *store) item(r Record) item {
	label, rel, _ := strings.Cut(r.Path, "/")
	root := 0
	for _, d := range strings.TrimPrefix(label, "path_") {
		root = root*10 + int(d-'0')
	}
	path := strings.ReplaceAll(s.LiveRoots[root]+"/"+rel, "\\", "/")
	parts := strings.Split(path, "/")
	for i, p := range parts {
		if i+2 < len(parts) && (strings.EqualFold(p, "users") || strings.EqualFold(p, "home")) {
			return item{r, true}
		}
	}
	return item{Record: r}
}

func (s *store) add(r Record) error {
	if err := s.ctx.Err(); err != nil {
		return err
	}
	// Report spills within a large directory without committing its cursor.
	if len(s.batch) == 0 && s.SeedFilesInventoried > s.reported {
		s.report()
	}
	s.batch = append(s.batch, s.item(r))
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
	free, err := s.free(s.Dir)
	if err != nil {
		return err
	}
	if free < uint64(size) {
		return ErrDiskFull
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
		order.PutUint64(b, uint64(r.Size))
		order.PutUint64(b[8:], uint64(r.Mtime))
		order.PutUint64(b[16:], r.Volume)
		order.PutUint64(b[24:], r.FileID)
		order.PutUint32(b[32:], uint32(len(r.Path)))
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
	path := make([]byte, order.Uint32(b[32:]))
	if _, err := io.ReadFull(r.paths, path); err != nil {
		return err
	}
	r.head = s.item(Record{
		Path:   string(path),
		Size:   int64(order.Uint64(b[:])),
		Mtime:  int64(order.Uint64(b[8:])),
		Volume: order.Uint64(b[16:]),
		FileID: order.Uint64(b[24:]),
	})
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
	var h mergeHeap
	index := 0
	for _, seg := range s.Runs {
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
