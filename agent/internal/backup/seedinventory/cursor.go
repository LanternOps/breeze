package seedinventory

import (
	"bytes"
	"cmp"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"

	"github.com/breeze-rmm/agent/internal/securefs"
)

func (s *store) restore() error {
	if _, err := s.StateRoot.Lstat("cursor"); errors.Is(err, os.ErrNotExist) {
		return s.reset()
	} else if err != nil {
		return err
	}
	b, err := securefs.ReadRegularInRoot(s.StateRoot, "cursor")
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if len(b) <= sha256.Size {
		return s.reset()
	}
	body := b[sha256.Size:]
	sum := sha256.Sum256(body)
	if !bytes.Equal(sum[:], b[:sha256.Size]) || json.Unmarshal(body, &s.cursor) != nil || s.Version != formatVersion || s.Layout != s.LayoutFingerprint || s.Filter != s.FilterFingerprint || s.RootHash != s.rootHash() || !s.validCursor() {
		return s.reset()
	}
	for _, part := range []struct {
		file *stream
		end  int64
		sum  []byte
	}{
		{&s.queue, s.QueueEnd, s.QueueHash}, {&s.data, s.DataEnd, s.DataHash}, {&s.skipped, s.SkipEnd, s.SkipHash},
	} {
		ok, err := s.verify(part.file, part.end, part.sum)
		if err != nil {
			return err
		}
		if !ok {
			return s.reset()
		}
	}
	// Validate before exposing any records: rebuilding mid-visit could
	// deliver a prefix twice.
	if err := s.validateRecords(); err != nil {
		if errors.Is(err, errTorn) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return s.reset()
		}
		return err
	}
	return nil
}

var errTorn = errors.New("invalid inventory record")

const maxPathBytes = 1 << 20

// Bind the cache to ordered live roots. Shadow device names change per slice.
func (s *store) rootHash() [32]byte {
	h := sha256.New()
	var b [8]byte
	write := func(n int) { order.PutUint64(b[:], uint64(n)); h.Write(b[:]) }
	write(len(s.LiveRoots))
	for _, root := range s.LiveRoots {
		root = filepath.Clean(root)
		write(len(root))
		_, _ = io.WriteString(h, root) // hash.Hash.Write never returns an error.
	}
	return [32]byte(h.Sum(nil))
}

func (s *store) validCursor() bool {
	if s.Next < 0 || s.Next > s.QueueEnd || s.SeedInventoryComplete != (s.Next == s.QueueEnd) || s.DataEnd < 0 || s.SkipEnd < 0 || s.SkipEnd > maxSkipBytes || len(s.Runs) > maxRuns {
		return false
	}
	// Compaction appends bytes but retains the original logical run position.
	// Check physical bounds and overlap without changing merge tie order.
	physical := slices.Clone(s.Runs)
	slices.SortFunc(physical, func(a, b run) int { return cmp.Compare(a.Offset, b.Offset) })
	var end, count int64
	for _, r := range physical {
		if r.Offset < end || r.Count <= 0 || int64(r.Count) > (s.DataEnd-r.Offset)/width {
			return false
		}
		end = r.Offset + int64(r.Count)*width
		count += int64(r.Count)
	}
	return count == s.SeedFilesInventoried && uint64(count) <= uint64(^uint(0)>>1)
}

type directoryID struct {
	volume uint64
	file   [16]byte
}

type queuedDirectory struct {
	root     int
	rel      string
	id       directoryID
	fileRoot bool
}

const queueHeader = 33 // root, path length, volume, file ID, file-root flag

func (s *store) directory(pos int64) (queuedDirectory, int64, error) {
	var q queuedDirectory
	var b [queueHeader]byte
	if s.QueueEnd-pos < queueHeader {
		return q, 0, errTorn
	}
	if _, err := s.queue.ReadAt(b[:], pos); err != nil {
		return q, 0, err
	}
	root, n := order.Uint32(b[:]), order.Uint32(b[4:])
	pos += queueHeader
	if uint64(root) >= uint64(len(s.Roots)) || n > maxPathBytes || int64(n) > s.QueueEnd-pos || b[32] > 1 || (b[32] == 1 && n != 0) {
		return q, 0, errTorn
	}
	rel := make([]byte, n)
	if _, err := s.queue.ReadAt(rel, pos); err != nil {
		return q, 0, err
	}
	q.root, q.rel, q.fileRoot = int(root), string(rel), b[32] == 1
	q.id.volume = order.Uint64(b[8:])
	copy(q.id.file[:], b[16:32])
	if n != 0 && (!LocalPath(q.rel) || filepath.Clean(q.rel) != q.rel || q.rel == ".") {
		return q, 0, errTorn
	}
	return q, pos + int64(n), nil
}

func (s *store) validateRecords() error {
	for pos := s.Next; pos < s.QueueEnd; {
		if err := s.ctx.Err(); err != nil {
			return err
		}
		_, next, err := s.directory(pos)
		if err != nil {
			return err
		}
		pos = next
	}
	for _, seg := range s.Runs {
		r := s.reader(seg, 0)
		for r.left > 0 {
			if err := s.ctx.Err(); err != nil {
				return err
			}
			if err := r.advance(s); err != nil {
				return err
			}
			if s.neverRecord(r.head.Record) {
				s.dropped.SeedFilesInventoried++
				s.dropped.SeedBytesInventoried += r.head.Size
			}
		}
	}
	return nil
}

func (s *store) reset() error {
	if s.BeforeReset != nil {
		if err := s.BeforeReset(); err != nil {
			return err
		}
	}
	s.batch, s.accepted, s.dropped = nil, 0, Progress{}
	s.pathBytes = 0
	s.cursor = cursor{Version: formatVersion, RootHash: s.rootHash(), Layout: s.LayoutFingerprint, Filter: s.FilterFingerprint, Progress: Progress{SeedPhase: "inventorying"}}
	for _, f := range []*stream{&s.data, &s.queue, &s.skipped} {
		f.hash.Reset()
		if err := f.Truncate(0); err != nil {
			return err
		}
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			return err
		}
	}

	return nil
}

func (s *store) verify(f *stream, end int64, sum []byte) (bool, error) {
	for left := end; left > 0; {
		if err := s.ctx.Err(); err != nil {
			return false, err
		}
		n, err := io.CopyN(f.hash, f.File, min(left, 4<<20))
		if errors.Is(err, io.EOF) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		left -= n
	}
	if !bytes.Equal(f.hash.Sum(nil), sum) {
		return false, nil
	}
	return true, f.Truncate(end)
}
