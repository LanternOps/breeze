// Package seedinventory caches a selection walk. Only the caller's promoted
// manifest decides coverage. Paths use snapshot labels, never VSS device names.
package seedinventory

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"hash"
	"os"
	"path/filepath"
	"slices"

	"github.com/breeze-rmm/agent/internal/securefs"
)

var ErrDiskFull = errors.New("disk_full")

type Record struct {
	Path           string
	Size, Mtime    int64 // bytes and Unix nanoseconds
	Volume, FileID uint64
}

// Progress is the inventory portion of a backup_run progress frame.
type Progress struct {
	SeedPhase             string `json:"seedPhase,omitempty"`
	SeedFilesInventoried  int64  `json:"seedFilesInventoried,omitempty"`
	SeedBytesInventoried  int64  `json:"seedBytesInventoried,omitempty"`
	SeedInventoryComplete bool   `json:"seedInventoryComplete,omitempty"`
}

type Options struct {
	Dir, LayoutFingerprint, FilterFingerprint string
	Roots, LiveRoots, StateDirs               []string
	EnterWalk                                 func() func()
	Exclude                                   func(relative string) bool
	Skip                                      func(path string, info os.FileInfo) bool
	Done                                      func(snapshotPath string) bool
	Progress                                  func(Progress)

	segmentSize int
	free        func(string) (uint64, error)
}

// StateFiles lists every path the owner must check with LstatRegularOrMissing
// while holding the inventory lock in its TrustedStateDir.
func StateFiles() []string { return []string{"cursor", "cursor.tmp", "segments", "directories"} }

type stream struct {
	*os.File
	hash hash.Hash
}

func (s *stream) Write(p []byte) (int, error) {
	n, err := s.File.Write(p)
	s.hash.Write(p[:n])
	return n, err
}

type store struct {
	Options
	ctx context.Context
	cursor
	data, queue stream
	batch       []item
	pathBytes   int
	reported    int64
}

// Run requires exclusive ownership of the checked state files until visit
// returns. It streams pending files in order and stops on the first error.
func Run(ctx context.Context, o Options, visit func(Record) error) (err error) {
	defer func() {
		if isFull(err) {
			err = ErrDiskFull
		}
	}()
	if o.LayoutFingerprint == "" || o.FilterFingerprint == "" || len(o.Roots) == 0 || visit == nil {
		return errors.New("incomplete inventory options")
	}
	if err := securefs.CheckPrivateDir(o.Dir); err != nil {
		return err
	}
	for _, name := range StateFiles() {
		fi, e := os.Lstat(filepath.Join(o.Dir, name))
		if errors.Is(e, os.ErrNotExist) {
			continue
		}
		if e != nil {
			return e
		}
		if !fi.Mode().IsRegular() || reparse(fi) {
			return errors.New("unsafe inventory state file")
		}
	}
	if len(o.LiveRoots) == 0 {
		o.LiveRoots = o.Roots
	}
	if len(o.LiveRoots) != len(o.Roots) {
		return errors.New("inventory root count mismatch")
	}
	o.StateDirs = append(slices.Clone(o.StateDirs), o.Dir)
	// Compare like forms even when an operator selected a relative root.
	o.Roots = slices.Clone(o.Roots)
	for _, paths := range [][]string{o.Roots, o.StateDirs} {
		for i, path := range paths {
			if path == "" {
				return errors.New("empty inventory path")
			}
			if !filepath.IsAbs(path) {
				absolute, err := filepath.Abs(path)
				if err != nil {
					return err
				}
				paths[i] = absolute
			}
		}
	}
	if o.segmentSize == 0 {
		o.segmentSize = 32768
	}
	if o.free == nil {
		o.free = available
	}
	s := &store{Options: o, ctx: ctx}
	for name, dst := range map[string]*stream{"segments": &s.data, "directories": &s.queue} {
		f, e := os.OpenFile(filepath.Join(o.Dir, name), os.O_CREATE|os.O_RDWR, 0600)
		if e != nil {
			return e
		}
		defer f.Close()
		*dst = stream{f, sha256.New()}
	}
	if err := s.restore(); err != nil {
		return err
	}
	if !s.SeedInventoryComplete {
		err := s.walk()
		// A newly acquired shadow can invalidate an unfinished directory.
		// Retry once from the roots. Never publish an incomplete listing.
		if errors.Is(err, errStaleDirectory) {
			if err = s.reset(); err == nil {
				err = s.walk()
			}
		}
		if err != nil {
			return err
		}
	} else {
		s.report()
	}
	return s.merge(visit)
}

func (s *store) report() {
	s.reported = s.SeedFilesInventoried
	if s.Options.Progress != nil {
		s.Options.Progress(s.cursor.Progress)
	}
}

// The cursor commits prefixes of both append-only files together. Uncommitted
// tails (including spill runs from a half-listed directory) are discarded.
type cursor struct {
	Layout, Filter          string
	Next, QueueEnd, DataEnd int64
	QueueHash, DataHash     []byte
	Runs                    []run
	Progress
}

func (s *store) commit() error {
	if err := s.flush(); err != nil {
		return err
	}
	for _, f := range []*stream{&s.data, &s.queue} {
		if err := f.Sync(); err != nil {
			return err
		}
	}
	s.QueueHash = s.queue.hash.Sum(nil)
	s.DataHash = s.data.hash.Sum(nil)
	body, err := json.Marshal(s.cursor)
	if err != nil {
		return err
	}
	checksum := sha256.Sum256(body)
	tmp := filepath.Join(s.Dir, "cursor.tmp")
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return err
	}
	_, err = f.Write(append(checksum[:], body...))
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err = os.Rename(tmp, filepath.Join(s.Dir, "cursor")); err != nil {
		return err
	}
	s.report()
	return nil
}
