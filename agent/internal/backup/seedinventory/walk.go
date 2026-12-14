package seedinventory

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

var errStaleDirectory = errors.New("queued inventory directory changed")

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
	committed := len(s.Runs)
	for dirs := 1; s.Next < s.QueueEnd; dirs++ {
		if err := s.ctx.Err(); err != nil {
			return err
		}
		var b [8]byte
		if _, err := s.queue.ReadAt(b[:], s.Next); err != nil {
			return err
		}
		root := int(order.Uint32(b[:]))
		rel := make([]byte, order.Uint32(b[4:]))
		if _, err := s.queue.ReadAt(rel, s.Next+8); err != nil {
			return err
		}
		if err := s.list(root, string(rel)); err != nil {
			return err
		}
		s.Next += 8 + int64(len(rel))
		if s.Next < s.QueueEnd && (len(s.Runs) > committed || dirs%256 == 0 || dirs == 1) {
			if err := s.commit(); err != nil {
				return err
			}
			committed = len(s.Runs)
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
	if rel != "" && errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("%w: %w", errStaleDirectory, err)
	}
	if err != nil {
		return err
	}
	if !fi.IsDir() {
		if rel != "" {
			return fmt.Errorf("%w: %s", errStaleDirectory, path)
		}
		return s.entry(root, filepath.Base(path), path, fi)
	}
	if s.Skip != nil && s.Skip(path, fi) {
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	for {
		entries, err := f.ReadDir(512)
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		for _, d := range entries {
			if err := s.ctx.Err(); err != nil {
				return err
			}
			child := filepath.Join(path, d.Name())
			if s.excluded(child) {
				continue
			}
			info, err := d.Info()
			if err != nil {
				return err
			}
			if err := s.entry(root, filepath.Join(rel, d.Name()), child, info); err != nil {
				return err
			}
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
	volume, id, err := identity(path, info)
	if err != nil {
		return err
	}
	return s.add(Record{Path: fmt.Sprintf("path_%d/%s", root, slash), Size: info.Size(), Mtime: info.ModTime().UnixNano(), Volume: volume, FileID: id})
}
