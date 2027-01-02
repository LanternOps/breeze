package extsort

import (
	"bufio"
	"container/heap"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"io"
	"slices"
	"sort"
	"unsafe"
)

const (
	MaxRuns       = 64
	DefaultBudget = 64 << 20
	headerSize    = 16
)

type Next[T any] func() (T, bool, error)
type cursor[T any] struct {
	next  Next[T]
	head  T
	index int
}
type queue[T any] struct {
	items []*cursor[T]
	less  func(T, T) bool
}

func (q queue[T]) Len() int { return len(q.items) }

func (q queue[T]) Less(i, j int) bool {
	a, b := q.items[i], q.items[j]
	return q.less(a.head, b.head) || a.index < b.index && !q.less(b.head, a.head)
}

func (q queue[T]) Swap(i, j int) { q.items[i], q.items[j] = q.items[j], q.items[i] }

func (q *queue[T]) Push(x any) { q.items = append(q.items, x.(*cursor[T])) }

func (q *queue[T]) Pop() any { i := q.Len() - 1; x := q.items[i]; q.items = q.items[:i]; return x }

// Merge also accepts inventory readers which use separate path and table streams.
func Merge[T any](inputs []Next[T], less func(T, T) bool, visit func(T) error) error {
	q := queue[T]{less: less}
	for i, next := range inputs {
		v, ok, err := next()
		if err != nil {
			return err
		}
		if ok {
			q.items = append(q.items, &cursor[T]{next, v, i})
		}
	}
	heap.Init(&q)
	for q.Len() > 0 {
		c := q.items[0]
		if err := visit(c.head); err != nil {
			return err
		}
		v, ok, err := c.next()
		if err != nil {
			return err
		}
		if ok {
			c.head = v
			heap.Fix(&q, 0)
		} else {
			heap.Pop(&q)
		}
	}
	return nil
}

func Sort[T any](items []T, less func(T, T) bool) {
	sort.SliceStable(items, func(i, j int) bool { return less(items[i], items[j]) })
}

// Compact replaces the lightest contiguous half of MaxRuns in place.
// Each run spans consecutive insertions, so Merge can break ties by input
// index even for inventory segments without per-record sequence numbers.
func Compact[T any](runs []T, count func(T) int, merge func([]T) (T, error)) ([]T, error) {
	return compactRuns(runs, MaxRuns/2, count, merge)
}

func compactRuns[T any](runs []T, fanIn int, count func(T) int, merge func([]T) (T, error)) ([]T, error) {
	// Prefer the earliest window on ties. Minimizing the number of records
	// rewritten avoids repeatedly merging a growing prefix.
	var weight int
	for _, r := range runs[:fanIn] {
		weight += count(r)
	}
	start, best := 0, weight
	for i := fanIn; i < len(runs); i++ {
		weight += count(runs[i]) - count(runs[i-fanIn])
		if weight < best {
			start, best = i-fanIn+1, weight
		}
	}
	result, err := merge(runs[start : start+fanIn])
	if err != nil {
		return runs, err
	}
	runs[start] = result
	return slices.Delete(runs, start+1, start+fanIn), nil
}

type run struct {
	name  string
	size  uint64
	count int
}
type record struct {
	data []byte
	seq  uint64
}
type Sorter struct {
	dir            *Dir
	budget, charge int
	encoded        uint64
	maxRuns        int
	seq            uint64
	less           func([]byte, []byte) bool
	batch          []record
	runs           []run
}

func (d *Dir) New(budget int, less func([]byte, []byte) bool) *Sorter {
	if budget <= 0 {
		budget = DefaultBudget
	}
	return &Sorter{dir: d, maxRuns: MaxRuns, budget: budget, less: less}
}

func (s *Sorter) Spilled() bool { return len(s.runs) > 0 }

// DiskSize is what this sort holds on disk now. Buffered records are not in it.
func (s *Sorter) DiskSize() (size uint64) {
	for _, r := range s.runs {
		size += r.size
	}
	return size
}

func (s *Sorter) before(a, b record) bool {
	return s.less(a.data, b.data) || a.seq < b.seq && !s.less(b.data, a.data)
}

// Add takes ownership of b. Charge the retained capacities of both the
// payload and the record slice. Disk space uses only the encoded lengths.
func (s *Sorter) Add(b []byte) error {
	if len(b) > DefaultBudget {
		return errors.New("oversized sort record")
	}
	const slot = int(unsafe.Sizeof(record{}))
	need := cap(b)
	if len(s.batch) == cap(s.batch) {
		need += slot
	}
	if s.charge > 0 && need > s.budget-s.charge {
		if err := s.Flush(); err != nil {
			return err
		}
	}
	if len(s.batch) == cap(s.batch) {
		// Grow geometrically, clamped to the remaining budget. An
		// oversized record gets one slot and spills immediately.
		room := (s.budget - s.charge - cap(b)) / slot
		extra := max(1, min(len(s.batch), room))
		grown := make([]record, len(s.batch), len(s.batch)+extra)
		copy(grown, s.batch)
		s.batch = grown
		s.charge += extra * slot
	}
	s.batch = append(s.batch, record{b, s.seq})
	s.seq++
	s.charge += cap(b)
	s.encoded += uint64(len(b) + headerSize)
	if s.charge >= s.budget {
		return s.Flush()
	}
	return nil
}

func (s *Sorter) Flush() error {
	if len(s.batch) == 0 {
		return nil
	}
	if len(s.runs) >= s.maxRuns {
		var err error
		s.runs, err = compactRuns(s.runs, s.maxRuns/2, func(r run) int { return r.count }, s.compact)
		if err != nil {
			return err
		}
	}
	Sort(s.batch, s.before)
	r, err := s.write(s.encoded, func(emit func(record) error) error {
		for _, v := range s.batch {
			if err := emit(v); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	s.runs = append(s.runs, r)
	s.batch = nil
	s.charge = 0
	s.encoded = 0
	return nil
}

func (s *Sorter) compact(group []run) (run, error) {
	var total uint64
	for _, r := range group {
		total += r.size
	}
	out, err := s.write(total, func(emit func(record) error) error { return s.merge(group, emit) })
	if err != nil {
		return run{}, err
	}
	for _, r := range group {
		if err := s.dir.remove(r.name); err != nil {
			return run{}, err
		}
	}
	return out, nil
}

func (s *Sorter) write(size uint64, produce func(func(record) error) error) (out run, err error) {
	d := s.dir
	if err = d.acquire(); err != nil {
		return
	}
	if err = CheckSpace(d.path, size, d.free); err != nil {
		return
	}
	defer func() { err = WriteError(d.path, size, err) }()
	f, name, err := d.create()
	if err != nil {
		return
	}
	out.name = name
	d.files[out.name] = true
	defer func() {
		err = errors.Join(err, f.Close())
		if err != nil {
			err = errors.Join(err, d.remove(out.name))
		}
	}()
	w := bufio.NewWriterSize(f, 64<<10)
	var h [headerSize]byte
	err = produce(func(v record) error {
		binary.LittleEndian.PutUint32(h[:], uint32(len(v.data)))
		binary.LittleEndian.PutUint64(h[4:], v.seq)
		binary.LittleEndian.PutUint32(h[12:], checksum(h[:12], v.data))
		if _, err := w.Write(h[:]); err != nil {
			return err
		}
		if _, err := w.Write(v.data); err != nil {
			return err
		}
		out.count++
		out.size += uint64(len(v.data) + headerSize)
		return nil
	})
	if err == nil {
		err = w.Flush()
	}
	return
}

func checksum(h, data []byte) uint32 {
	return crc32.Update(crc32.ChecksumIEEE(h), crc32.IEEETable, data)
}

// A directory merge can recurse into another spilled directory during
// emit. Nested merges that exceed the workspace descriptor budget reopen
// by offset on refill, however deep the walk.
type runReader struct {
	dir    *Dir
	name   string
	offset int64
}

func (r *runReader) Read(b []byte) (int, error) {
	f, err := r.dir.open(r.name)
	if err != nil {
		return 0, err
	}
	n, err := f.ReadAt(b, r.offset)
	if closeErr := f.Close(); closeErr != nil {
		return 0, errors.Join(closeErr, err)
	}
	r.offset += int64(n)
	return n, err
}

func (s *Sorter) merge(runs []run, emit func(record) error) (err error) {
	// Share a MaxRuns descriptor budget between merges in the same
	// workspace. Keep the inputs open across callbacks whenever they
	// fit, including a join of several small sorts.
	nfiles := int64(len(runs))
	hold := s.dir.readers.Add(nfiles) <= MaxRuns
	if hold {
		defer s.dir.readers.Add(-nfiles)
	} else {
		s.dir.readers.Add(-nfiles)
	}
	var inputs []Next[record]
	for _, r := range runs {
		var input io.Reader
		if hold {
			f, openErr := s.dir.open(r.name)
			if openErr != nil {
				return openErr
			}
			defer func() {
				if closeErr := f.Close(); closeErr != nil {
					err = errors.Join(err, closeErr)
				}
			}()
			input = f
		} else {
			input = &runReader{dir: s.dir, name: r.name}
		}
		rd := bufio.NewReaderSize(input, 32<<10)
		var h [headerSize]byte
		inputs = append(inputs, func() (record, bool, error) {
			if r.count == 0 {
				return record{}, false, nil
			}
			if _, err := io.ReadFull(rd, h[:]); err != nil {
				return record{}, false, err
			}
			n := binary.LittleEndian.Uint32(h[:])
			if n > DefaultBudget || uint64(n)+headerSize > r.size {
				return record{}, false, errors.New("bad run length")
			}
			data := make([]byte, n)
			if _, err := io.ReadFull(rd, data); err != nil {
				return record{}, false, err
			}
			if checksum(h[:12], data) != binary.LittleEndian.Uint32(h[12:]) {
				return record{}, false, errors.New("bad run checksum")
			}
			r.count--
			r.size -= uint64(n) + headerSize
			return record{data, binary.LittleEndian.Uint64(h[4:])}, true, nil
		})
	}
	return Merge(inputs, s.before, emit)
}

func (s *Sorter) Drain(visit func([]byte) error) error {
	if !s.Spilled() {
		Sort(s.batch, s.before)
		for _, r := range s.batch {
			if err := visit(r.data); err != nil {
				return err
			}
		}
		return nil
	}
	if err := s.Flush(); err != nil {
		return err
	}
	return s.merge(s.runs, func(v record) error { return visit(v.data) })
}

func (s *Sorter) Close() (err error) {
	for _, r := range s.runs {
		err = errors.Join(err, s.dir.remove(r.name))
	}
	s.runs = nil
	s.batch = nil
	return
}
