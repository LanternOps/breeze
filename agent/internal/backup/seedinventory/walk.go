package seedinventory

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

const maxSkipBytes = 16 << 20

// Count every failure even once the bounded JSON-lines sample is full.
// Use snapshot labels so a retry never reports a stale shadow device.
func (s *store) skipEntry(root int, rel, op string, err error) error {
	s.Skipped++
	if s.SkipEnd >= maxSkipBytes {
		return nil
	}
	if rel != "" {
		rel = "/" + filepath.ToSlash(rel)
	}
	var pe *os.PathError
	if errors.As(err, &pe) {
		err = pe.Err
	}
	b, e := json.Marshal(struct{ Path, Reason string }{fmt.Sprintf("path_%d%s", root, rel), op + ": " + err.Error()})
	if e != nil {
		return e
	}
	if int64(len(b)+1) > maxSkipBytes-s.SkipEnd {
		return nil
	}
	n, e := s.skipped.Write(append(b, '\n'))
	s.SkipEnd += int64(n)
	return e
}

// Queue entries use a root ordinal and relative path so a resumed walk
// resolves unfinished directories against this slice's shadow copy.
func (s *store) enqueue(root int, rel string) error {
	b := make([]byte, 8+len(rel))
	order.PutUint32(b, uint32(root))
	order.PutUint32(b[4:], uint32(len(rel)))
	copy(b[8:], rel)
	n, err := s.queue.Write(b)
	s.QueueEnd += int64(n)
	return err
}

func (s *store) walk() error {
	if s.EnterWalk != nil {
		release := s.EnterWalk()
		defer release()
	}
	first := s.Next == 0
	committed := s.DataEnd
	for dirs := 1; s.Next < s.QueueEnd; dirs++ {
		if err := s.ctx.Err(); err != nil {
			return err
		}
		root, rel, next, err := s.directory(s.Next)
		if err != nil {
			return err
		}
		if err := s.list(root, rel); err != nil {
			return err
		}
		s.Next = next
		// Keep the first checkpoint and commit at directory boundaries after
		// spills. Never advance a periodic checkpoint past a partial batch.
		if s.Next == s.QueueEnd {
			break
		}
		switch {
		case s.DataEnd != committed, dirs == 1 && first, dirs%256 == 0 && len(s.batch) == 0:
			if err := s.commit(); err != nil {
				return err
			}
			committed = s.DataEnd
		case dirs%256 == 0:
			s.report()
		}
	}
	s.SeedInventoryComplete = true
	return s.commit()
}

func (s *store) excluded(path string) bool {
	for _, dir := range s.StateDirs {
		if dir == "" {
			continue
		}
		rel, err := filepath.Rel(dir, path)
		if err == nil && filepath.IsLocal(rel) {
			return true
		}
	}
	return false
}

func (s *store) list(root int, rel string) error {
	path := s.Roots[root]
	if rel != "" {
		path = filepath.Join(path, rel)
	}
	if s.excluded(path) {
		return nil
	}
	fi, err := os.Lstat(path)
	if err != nil {
		if rel != "" && errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return s.skipEntry(root, rel, "stat", err)
	}
	if !fi.IsDir() {
		if rel != "" {
			return nil
		}
		return s.entry(root, filepath.Base(path), path, fi)
	}
	if s.Skip != nil && s.Skip(path, fi) {
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return s.skipEntry(root, rel, "open", err)
	}
	defer func() { _ = f.Close() }()
	for {
		entries, readErr := s.readDir(f, 512)
		for _, d := range entries {
			if err := s.ctx.Err(); err != nil {
				return err
			}
			child := filepath.Join(path, d.Name())
			if s.excluded(child) {
				continue
			}
			info, err := s.info(d)
			if err != nil {
				if e := s.skipEntry(root, filepath.Join(rel, d.Name()), "info", err); e != nil {
					return e
				}
				continue
			}
			if err := s.entry(root, filepath.Join(rel, d.Name()), child, info); err != nil {
				return err
			}
		}
		if readErr == io.EOF {
			return nil
		}
		if readErr != nil {
			return s.skipEntry(root, rel, "read directory", readErr)
		}
	}
}

func (s *store) entry(root int, rel, path string, info os.FileInfo) error {
	slash := filepath.ToSlash(rel)
	if s.Exclude != nil && s.Exclude(slash) || s.Skip != nil && s.Skip(path, info) {
		return nil
	}
	if info.IsDir() {
		return s.enqueue(root, rel)
	}
	volume, id, err := s.identify(path, info)
	if err != nil {
		return s.skipEntry(root, rel, "identity", err)
	}
	return s.add(Record{Path: fmt.Sprintf("path_%d/%s", root, slash), Size: info.Size(), Mtime: inventoryMtime(info.ModTime()), Volume: volume, FileID: id})
}
