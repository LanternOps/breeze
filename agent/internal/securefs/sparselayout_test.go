package securefs

import (
	"fmt"
	"testing"
)

// sparseLayoutProblems checks the allocated ranges of a restored sparse file
// (as FSCTL_QUERY_ALLOCATED_RANGES reports them) against the holes the
// restore planned, and returns one message per violation. It asserts only
// what the file system guarantees (#13574):
//
//   - Every data range (the complement of holes within size) is fully
//     allocated. QUERY_ALLOCATED_RANGES reports the ranges "that may contain
//     nonzero data", so nonzero data outside them would be a lost write.
//   - Most of each hole is released. FSCTL_SET_ZERO_DATA "may deallocate" a
//     sparse file's range — NTFS is allowed to keep some of it allocated, and
//     the Windows runner once kept two 64 KiB units next to a data chunk. So
//     the check is that fewer than half of a hole's releasable bytes are
//     still allocated: a restore that releases nothing (#6446) fails it.
//
// A hole's releasable part is the hole rounded inward to unit, the volume's
// allocation granularity. A hole too small to hold one whole unit is not
// checked, and if no hole is checked at all that is itself a problem — the
// call would otherwise pass vacuously.
func sparseLayoutProblems(size int64, holes, allocated []holeRange, unit int64) []string {
	if unit <= 0 {
		return []string{fmt.Sprintf("allocation unit %d must be positive", unit)}
	}
	var problems []string
	allocatedIn := func(r holeRange) int64 {
		var n int64
		for _, a := range allocated {
			lo, hi := max(a.Offset, r.Offset), min(a.Offset+a.Length, r.Offset+r.Length)
			if hi > lo {
				n += hi - lo
			}
		}
		return n
	}

	// Holes come from planSparseCopy: sorted and non-overlapping.
	dataStart := int64(0)
	checkData := func(end int64) {
		if end <= dataStart {
			return
		}
		d := holeRange{Offset: dataStart, Length: end - dataStart}
		if got := allocatedIn(d); got != d.Length {
			problems = append(problems, fmt.Sprintf("data range %v: only %d of %d bytes allocated", d, got, d.Length))
		}
	}
	for _, h := range holes {
		checkData(h.Offset)
		dataStart = h.Offset + h.Length
	}
	checkData(size)

	checked := 0
	for _, h := range holes {
		start := (h.Offset + unit - 1) / unit * unit
		end := (h.Offset + h.Length) / unit * unit
		if end <= start {
			continue
		}
		checked++
		r := holeRange{Offset: start, Length: end - start}
		if got := allocatedIn(r); 2*got >= r.Length {
			problems = append(problems, fmt.Sprintf("hole %v: %d of its %d releasable bytes still allocated, want under half", h, got, r.Length))
		}
	}
	if checked == 0 {
		problems = append(problems, fmt.Sprintf("no hole spans a whole %d-byte allocation unit, so none was checked", unit))
	}
	return problems
}

func TestSparseLayoutProblems(t *testing.T) {
	const k = sparseChunk
	// The layout of sparseCorpus (sparse_windows_test.go): data, a 16-chunk
	// hole, data, and a trailing hole that is not a whole chunk.
	size := int64(21*k + 100)
	holes := []holeRange{{k, 16 * k}, {18 * k, 3*k + 100}}

	cases := []struct {
		name      string
		allocated []holeRange
		unit      int64
		wantOK    bool
	}{
		{"exact layout", []holeRange{{0, k}, {17 * k, k}}, k, true},
		// The Windows CI run in #13574: NTFS left two units after the first
		// data chunk allocated although FSCTL_SET_ZERO_DATA succeeded.
		{"CI layout from #13574", []holeRange{{0, 196608}, {1114112, 65536}}, k, true},
		{"unit larger than the chunk", []holeRange{{0, k}, {17 * k, k}}, 2 * k, true},
		{"#6446 regression: whole file allocated", []holeRange{{0, size}}, k, false},
		{"interior hole mostly allocated", []holeRange{{0, 10 * k}, {17 * k, k}}, k, false},
		{"trailing hole mostly allocated", []holeRange{{0, k}, {17 * k, 3 * k}}, k, false},
		{"first data chunk not allocated", []holeRange{{17 * k, k}}, k, false},
		{"data chunk only partly allocated", []holeRange{{0, k / 2}, {17 * k, k}}, k, false},
		{"nothing allocated", nil, k, false},
		{"unit too large to check any hole", []holeRange{{0, size}}, 32 << 20, false},
		{"zero unit", []holeRange{{0, k}, {17 * k, k}}, 0, false},
		// The tolerance boundary: 7 of the interior hole's 16 units still
		// allocated passes, 8 (half) fails.
		{"interior hole 7 of 16 units allocated", []holeRange{{0, 8 * k}, {17 * k, k}}, k, true},
		{"interior hole 8 of 16 units allocated", []holeRange{{0, 9 * k}, {17 * k, k}}, k, false},
		// NTFS may round the last range up past the logical size.
		{"allocation past size", []holeRange{{0, k}, {17 * k, k}, {size - 50, 4096}}, k, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			problems := sparseLayoutProblems(size, holes, tc.allocated, tc.unit)
			if ok := len(problems) == 0; ok != tc.wantOK {
				t.Fatalf("problems = %q, want ok=%v", problems, tc.wantOK)
			}
		})
	}
}

// TestSparseLayoutProblemsLeadingHole: a file that starts with a hole (a VM
// image, say) and ends in a partial data block.
func TestSparseLayoutProblemsLeadingHole(t *testing.T) {
	const k = sparseChunk
	size := int64(4*k + 10)
	holes := []holeRange{{0, 4 * k}}
	cases := []struct {
		name      string
		allocated []holeRange
		wantOK    bool
	}{
		{"hole released, tail allocated", []holeRange{{4 * k, k}}, true},
		{"tail not allocated", nil, false},
		{"hole kept allocated", []holeRange{{0, 4*k + 10}}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			problems := sparseLayoutProblems(size, holes, tc.allocated, k)
			if ok := len(problems) == 0; ok != tc.wantOK {
				t.Fatalf("problems = %q, want ok=%v", problems, tc.wantOK)
			}
		})
	}
}
