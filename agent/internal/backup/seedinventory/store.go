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

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/securefs"
)

var ErrDiskFull = extsort.ErrDiskFull

type Record struct {
	Path        string
	Size, Mtime int64 // bytes and Unix nanoseconds
	Volume      uint64
	FileID      [16]byte
}

// Progress is the inventory portion of a backup_run progress frame.
type Progress struct {
	UnknownSubtrees       int64  `json:"-"`
	SeedPhase             string `json:"seedPhase,omitempty"`
	SeedFilesInventoried  int64  `json:"seedFilesInventoried,omitempty"`
	SeedBytesInventoried  int64  `json:"seedBytesInventoried,omitempty"`
	SeedInventoryComplete bool   `json:"seedInventoryComplete,omitempty"`
}

// Coverage fills the inventory bitmap by physical run ordinal before admission.
// The scan supplies live source paths, including the root itself for file roots.
type Coverage func(done []byte, scan func(add func(string, int) error) error) error

type Options struct {
	Coverage  Coverage
	JoinRoots []string
	// BeforeReset sees the saved list before it is made again.
	BeforeReset func() error

	// StateRoot is borrowed from the layout lock holder. Dir remains the
	// display name and exclusion path when this handle is supplied.
	StateRoot                                 *os.Root
	Dir, LayoutFingerprint, FilterFingerprint string
	Roots, LiveRoots, StateDirs               []string
	EnterWalk                                 func() func()
	Exclude                                   func(relative string) bool
	Skip                                      func(path string, info os.FileInfo) bool
	Never                                     func(livePath string) bool // left out of new and saved lists, no part of the selection
	Done                                      func(snapshotPath string) bool
	Progress                                  func(Progress)
	// SourceGone reports that the roots can no longer be read at all. It is
	// asked before entries that could not be read are committed as skipped.
	SourceGone func() error

	FreeSpaceForTest extsort.FreeSpace

	segmentSize  int
	directoryTag func(*os.File, os.FileInfo) (uint32, error)
	readDir      func(*os.File, int) ([]os.DirEntry, error)
	info         func(os.DirEntry) (os.FileInfo, error)
	identify     func(string, os.FileInfo) (uint64, [16]byte, error)
	free         func(string) (uint64, uint64, error)
}

// StateFiles lists every path the owner must check with LstatRegularOrMissing
// while holding the inventory lock in its TrustedStateDir.
func StateFiles() []string {
	return []string{"cursor", "cursor.tmp", "segments", "directories", "skipped", "flight", "outstanding", "rate", "admission.tmp"}
}

type stream struct {
	*os.File
	hash  hash.Hash
	check func(int) error
}

func (s *stream) Write(p []byte) (int, error) {
	if err := s.check(len(p)); err != nil {
		return 0, err
	}
	n, err := s.File.Write(p)
	s.hash.Write(p[:n])
	return n, extsort.WriteErrorWithFreeSpace(filepath.Dir(s.Name()), uint64(len(p)-n), err, func(string) (uint64, uint64, error) { return available(s.File) })
}

type store struct {
	Options
	ctx context.Context
	cursor
	data, queue, skipped stream
	batch                []item
	pathBytes            int
	reported             int64
	accepted             int64    // skipped entries that are no sign of a lost source
	dropped              Progress // files of a saved list that Never leaves out
}

// Run requires exclusive ownership of the checked state files until visit
// returns. It streams pending files in order and stops on the first error.
func Run(ctx context.Context, o Options, visit func(Record) error) (err error) {
	err = RunDetailed(ctx, o, visit)
	// Preserve the inventory API's exact sentinel for existing callers.
	if errors.Is(err, ErrDiskFull) {
		return ErrDiskFull
	}
	return err
}

// RunDetailed retains the operator-facing space diagnostic for backup runs.
func RunDetailed(ctx context.Context, o Options, visit func(Record) error) (err error) {
	if o.LayoutFingerprint == "" || o.FilterFingerprint == "" || len(o.Roots) == 0 || visit == nil {
		return errors.New("incomplete inventory options")
	}
	var checked os.FileInfo
	if o.StateRoot == nil {
		checked, err = securefs.PrivateDirInfo(o.Dir)
		if err != nil {
			return err
		}
		o.StateRoot, err = os.OpenRoot(o.Dir)
		if err != nil {
			return err
		}
		defer func() { _ = o.StateRoot.Close() }()
	}
	base, err := o.StateRoot.Open(".")
	if err != nil {
		return err
	}
	defer func() { _ = base.Close() }()
	got, err := securefs.PrivateDirFileInfo(base)
	if err != nil {
		return err
	}
	if checked != nil && !os.SameFile(checked, got) {
		return errors.New("inventory directory changed during open")
	}
	if o.FreeSpaceForTest != nil {
		o.free = o.FreeSpaceForTest
	}
	if o.free == nil {
		o.free = func(string) (uint64, uint64, error) { return available(base) }
	}
	defer func() {
		if isFull(err) && !errors.Is(err, ErrDiskFull) {
			err = extsort.WriteErrorWithFreeSpace(o.Dir, 1, err, o.free)
		}
	}()
	existing := make(map[string]bool)
	for _, name := range StateFiles() {
		fi, e := o.StateRoot.Lstat(name)
		if errors.Is(e, os.ErrNotExist) {
			continue
		}
		if e != nil {
			return e
		}
		if !fi.Mode().IsRegular() || reparse(fi) {
			return errors.New("unsafe inventory state file")
		}
		existing[name] = true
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

	if o.readDir == nil {
		o.readDir = (*os.File).ReadDir
	}
	if o.info == nil {
		o.info = os.DirEntry.Info
	}
	if o.directoryTag == nil {
		o.directoryTag = directoryTag
	}
	if o.identify == nil {
		o.identify = identity
	}
	s := &store{Options: o, ctx: ctx}
	for name, dst := range map[string]*stream{"segments": &s.data, "directories": &s.queue, "skipped": &s.skipped} {
		var f *os.File
		var e error
		if existing[name] {
			f, e = securefs.OpenRegularInRoot(o.StateRoot, name, true)
		} else {
			f, e = o.StateRoot.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
		}
		if e != nil {
			return e
		}
		defer func() {
			if closeErr := f.Close(); closeErr != nil {
				err = errors.Join(err, closeErr)
			}
		}()
		*dst = stream{f, sha256.New(), s.checkSpace}
	}
	if existing["cursor.tmp"] {
		if err := o.StateRoot.Remove("cursor.tmp"); err != nil {
			return err
		}
	}
	if err := s.restore(); err != nil {
		return err
	}
	s.accepted = s.Skipped
	if !s.SeedInventoryComplete {
		if err := s.walk(); err != nil {
			return err
		}
	} else {
		s.report()
	}
	return s.merge(visit)
}

func spendable(free, total uint64) uint64 { return extsort.Spendable(free, total) }

func (s *store) checkSpace(n int) error {
	return extsort.CheckSpace(s.Dir, uint64(n), s.free)
}

func (s *store) report() {
	s.reported = s.SeedFilesInventoried
	if s.Options.Progress != nil {
		p := s.cursor.Progress
		p.UnknownSubtrees = s.Skipped
		p.SeedFilesInventoried -= s.dropped.SeedFilesInventoried
		p.SeedBytesInventoried -= s.dropped.SeedBytesInventoried
		s.Options.Progress(p)
	}
}

const formatVersion = 4 // resume checks root volumes and scopes directory identities to a run

// The cursor commits prefixes of all append-only files together. Uncommitted
// tails (including spill runs from a half-listed directory) are discarded.
type cursor struct {
	Version                 int
	RootHash                [32]byte
	Skipped, SkipEnd        int64
	SkipHash                []byte
	Layout, Filter          string
	Next, QueueEnd, DataEnd int64
	RunStart                int64 // first byte appended to the directory queue by this walk
	QueueHash, DataHash     []byte
	Runs                    []run
	Progress
}

func (s *store) commit() error {
	// The inventory is not made again once it is complete. If the source went
	// away, keep the state before that: the next run lists the rest.
	if s.Skipped != s.accepted && s.SourceGone != nil {
		if err := s.SourceGone(); err != nil {
			return err
		}
		s.accepted = s.Skipped
	}
	if err := s.flush(); err != nil {
		return err
	}
	for _, f := range []*stream{&s.data, &s.queue, &s.skipped} {
		if err := f.Sync(); err != nil {
			return err
		}
	}
	s.SkipHash = s.skipped.hash.Sum(nil)
	s.QueueHash = s.queue.hash.Sum(nil)
	s.DataHash = s.data.hash.Sum(nil)
	body, err := json.Marshal(s.cursor)
	if err != nil {
		return err
	}
	checksum := sha256.Sum256(body)
	if err := s.checkSpace(len(body) + sha256.Size); err != nil {
		return err
	}
	const tmp = "cursor.tmp"
	f, err := s.StateRoot.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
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
	if err = s.StateRoot.Rename(tmp, "cursor"); err != nil {
		return err
	}
	s.report()
	return nil
}

// CheckStateSpace applies the inventory reserve to related seed records.
// Query the pinned directory, even if its name has since been replaced.
func CheckStateSpace(root *os.Root, need uint64) error {
	f, err := root.Open(".")
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	return extsort.CheckSpace(root.Name(), need, func(string) (uint64, uint64, error) { return available(f) })
}
