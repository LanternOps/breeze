package seedinventory

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"

	"github.com/breeze-rmm/agent/internal/securefs"
)

// RootIdentity is a directory volume or a selected file with no queue volume.
type RootIdentity struct {
	File     bool
	volume   uint64
	Recorded bool
	mounts   map[string]uint64
}

// Parents precede children in the queue. Only boundaries need storage:
// the nearest recorded mount (otherwise the root) gives the parent volume.
// On overflow protect the whole affected root, including subsequent rows.
func RootIdentities(ctx context.Context, dir *os.Root, roots []string, stat func(string) (os.FileInfo, error), gap func(string, error) error) (checks map[int]RootIdentity, err error) {
	overflow := make(map[int]bool)
	remaining := 4 << 20
	checks = make(map[int]RootIdentity)
	// A cut between two entries leaves a valid list without its last mounts.
	// Only the cursor of the walk tells. An automatic part has no such files.
	var c cursor
	b, err := securefs.ReadRegularInRoot(dir, "cursor")
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	_, e := dir.Lstat("segments")
	walked := err == nil || e == nil
	if walked && (len(b) <= sha256.Size || sha256.Sum256(b[sha256.Size:]) != [32]byte(b[:sha256.Size]) || json.Unmarshal(b[sha256.Size:], &c) != nil || !c.SeedInventoryComplete) {
		return nil, errTorn
	}
	f, err := securefs.OpenRegularInRoot(dir, "directories", false)
	if walked && errors.Is(err, os.ErrNotExist) {
		return nil, errTorn
	}
	if errors.Is(err, os.ErrNotExist) {
		return checks, nil
	}
	if err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, f.Close()) }()
	fi, err := f.Stat()
	if err != nil {
		return nil, err
	}
	s := store{Options: Options{Roots: roots}}
	s.queue.File = f
	s.QueueEnd = fi.Size()
	if s.QueueEnd == 0 || s.QueueEnd < c.QueueEnd {
		return nil, errTorn
	}
	for pos := int64(0); pos < s.QueueEnd; {
		q, next, err := s.directory(pos)
		if err != nil {
			return nil, err
		}
		pos = next
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		prior := RootIdentity{File: q.fileRoot, volume: q.id.volume, Recorded: true}
		if q.rel == "" {
			// Each root is there once. Zero bytes read as the first one again.
			if _, again := checks[q.root]; again {
				return nil, errTorn
			}
			checks[q.root] = prior
			continue
		}
		if overflow[q.root] {
			continue
		}
		parent, ok := checks[q.root]
		if !ok {
			return nil, errTorn
		}
		volume := parent.volume
		for rel := filepath.Dir(q.rel); rel != "."; rel = filepath.Dir(rel) {
			if v, ok := parent.mounts[rel]; ok {
				volume = v
				break
			}
		}
		if q.id.volume == volume {
			continue
		}
		remaining -= len(q.rel) + 128
		if remaining < 0 {
			overflow[q.root] = true
			if err := gap(roots[q.root], errors.New("seed mount limit exceeded")); err != nil {
				return nil, err
			}
			continue
		}
		if parent.mounts == nil {
			parent.mounts = make(map[string]uint64)
			checks[q.root] = parent
		}
		parent.mounts[q.rel] = q.id.volume
		path := filepath.Join(roots[q.root], q.rel)
		info, e := stat(path)
		if e == nil {
			e = prior.Check(path, info)
		}
		if e != nil {
			if err := gap(path, e); err != nil {
				return nil, err
			}
		}
	}
	return checks, nil
}

var ErrVolumeChanged = errors.New("seed directory changed volume")

// ErrTorn reports a damaged list of directories: its volumes are unknown.
var ErrTorn = errTorn
var ErrNotDirectory = errors.New("seed directory was replaced")

// Check compares only volume for directories. Recreating a directory on
// the same volume need not preserve its file ID. A selected file or link was
// never a mounted volume, so whatever replaces it is no gap.
func (q RootIdentity) Check(path string, info os.FileInfo) error {
	if q.File {
		return nil
	}
	if !info.IsDir() {
		return ErrNotDirectory
	}
	if !q.Recorded {
		return nil
	}
	id, err := observedDirectory(nil, path, info)
	if err != nil {
		return err
	}
	if id.volume != q.volume {
		return ErrVolumeChanged
	}
	return nil
}

// Mount reports a recorded volume boundary relative to this selection.
func (q RootIdentity) Mount(rel string) bool {
	_, ok := q.mounts[rel]
	return ok
}

// VolumeLog uses the inventory queue format so a continuation can check
// volumes even when the first walk was an ordinary incremental comparison.
// Only roots and mount boundaries are needed. The caller holds the layout
// lock and installs the log only when publishing a checkpoint.
type VolumeLog []byte

func (log *VolumeLog) Observe(root int, rel, path string, info os.FileInfo, parent uint64) (uint64, error) {
	q := queuedDirectory{root: root, rel: rel}
	if info.IsDir() {
		id, err := observedDirectory(nil, path, info)
		if err != nil {
			return 0, err
		}
		if rel != "" && id.volume == parent {
			return parent, nil
		}
		q.id = id
	} else if rel == "" {
		q.fileRoot = true
	} else {
		return 0, errors.New("directory changed during backup")
	}
	if len(q.rel) > maxPathBytes || len(*log)+queueHeader+len(q.rel) > 4<<20 {
		return 0, errors.New("seed mount limit exceeded")
	}
	*log = append(*log, encodeDirectory(q)...)
	return q.id.volume, nil
}
