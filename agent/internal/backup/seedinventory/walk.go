package seedinventory

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup/literalpath"
)

const maxDirectoryDepth = 256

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
	if pe, ok := errors.AsType[*os.PathError](err); ok {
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

func (s *store) enqueueRoot(root int, path string) error {
	if s.excluded(path) {
		return nil
	}
	fi, err := literalpath.Lstat(path)
	if err != nil {
		return s.skipEntry(root, "", "stat", err)
	}
	if !fi.IsDir() {
		return s.enqueue(queuedDirectory{root: root, fileRoot: true})
	}
	return s.queueDir(root, "", path, fi, nil)
}

func (s *store) queueDir(root int, rel, path string, fi os.FileInfo, parent *os.File) error {
	if strings.Count(rel, string(filepath.Separator)) >= maxDirectoryDepth {
		return s.skipEntry(root, rel, "directory", errors.New("depth limit exceeded"))
	}
	id, err := observedDirectory(parent, path, fi)
	if err != nil {
		return s.skipEntry(root, rel, "directory identity", err)
	}
	return s.enqueue(queuedDirectory{root: root, rel: rel, id: id})
}

// Relative names resolve against the current shadow copy. The identity
// guards the gap between enqueue and listing within this walk.
func encodeDirectory(q queuedDirectory) []byte {
	b := make([]byte, queueHeader+len(q.rel))
	order.PutUint32(b, uint32(q.root))
	order.PutUint32(b[4:], uint32(len(q.rel)))
	order.PutUint64(b[8:], q.id.volume)
	copy(b[16:32], q.id.file[:])
	if q.fileRoot {
		b[32] = 1
	}
	copy(b[queueHeader:], q.rel)
	return b
}

func (s *store) enqueue(q queuedDirectory) error {
	n, err := s.queue.Write(encodeDirectory(q))
	s.QueueEnd += int64(n)
	return err
}

// Roots form a contiguous queue prefix, including those already listed.
// Check all of them before resuming so a new volume invalidates even the
// files committed before the checkpoint. Never compare a nested mount's
// volume with its parent.
func (s *store) rootVolumeChanged(pending map[int]directoryID) (bool, error) {
	for pos := int64(0); pos < s.QueueEnd; {
		if err := s.ctx.Err(); err != nil {
			return false, err
		}
		q, next, err := s.directory(pos)
		if err != nil {
			return false, err
		}
		if q.rel != "" {
			break
		}
		pos = next
		if q.fileRoot {
			continue
		}
		f, err := openDirectory(s.Roots[q.root], "")
		if err != nil {
			continue // listing records inaccessible paths
		}
		id, err := verifiedDirectoryID(f)
		_ = f.Close()
		if err != nil {
			continue
		}
		if id.volume != q.id.volume {
			return true, nil
		}
		if next > s.Next {
			pending[q.root] = id
		}
	}
	return false, nil
}

// Match WalkDir's Windows IsReparseTagNameSurrogate rule. Query the
// listing handle itself, never a pathname that may have been replaced.
func checkDirectory(f *os.File, fi os.FileInfo, tag func(*os.File, os.FileInfo) (uint32, error)) error {
	if !fi.IsDir() {
		return errors.New("unsafe directory")
	}
	t, err := tag(f, fi)
	if err != nil {
		return err
	}
	if t&0x20000000 != 0 {
		return errors.New("directory name surrogate")
	}
	return nil
}

func (s *store) walk() error {
	if s.EnterWalk != nil {
		release := s.EnterWalk()
		defer release()
	}
	pendingRoots := make(map[int]directoryID)
	changed, err := s.rootVolumeChanged(pendingRoots)
	if err != nil {
		return err
	}
	if changed {
		if err := s.reset(); err != nil {
			return err
		}
	}
	// The queue is append-only. Earlier bytes belong to previous runs,
	// even when a checkpoint was committed during this walk.
	s.RunStart = s.QueueEnd
	// Observe the roots under the same placeholder and privilege scope as the walk.
	if s.QueueEnd == 0 {
		for i, root := range s.Roots {
			if root == "" {
				return errors.New("empty inventory root")
			}
			if err := s.enqueueRoot(i, root); err != nil {
				return err
			}
		}
	}
	first := s.Next == 0
	committed := s.DataEnd
	for dirs := 1; s.Next < s.QueueEnd; dirs++ {
		if err := s.ctx.Err(); err != nil {
			return err
		}
		q, next, err := s.directory(s.Next)
		if err != nil {
			return err
		}
		checkID := s.Next >= s.RunStart
		if !checkID && q.rel == "" {
			// The volume check re-observed pending roots in this run.
			q.id, checkID = pendingRoots[q.root]
		}
		if err := s.list(q, checkID); err != nil {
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
		if err == nil && LocalPath(rel) {
			return true
		}
	}
	return false
}

// never decides by the live path. Roots can lie in a shadow copy.
func (s *store) never(root int, rel string) bool {
	return s.Never != nil && s.Never(filepath.Join(s.LiveRoots[root], filepath.FromSlash(rel)))
}

// The record of a selected file repeats its name below its root.
func (s *store) neverRecord(r Record) bool {
	root, rel, err := s.splitPath(r)
	return err == nil && (s.never(root, rel) || rel == filepath.Base(s.LiveRoots[root]) && s.never(root, ""))
}

// LocalPath is filepath.IsLocal for the names of real files. Windows reserves
// names such as nul or com1, and drops a dot or space at the end, only in
// ordinary paths. A folder can hold them all, and a shadow copy or a folder
// handle opens them by their literal names. Paths that lead out of the folder
// stay refused, and so do drives and streams.
func LocalPath(rel string) bool { return localPath(rel, runtime.GOOS == "windows") }

func localPath(rel string, windows bool) bool {
	if windows {
		if strings.Contains(rel, ":") {
			return false
		}
		rel = strings.ReplaceAll(rel, `\`, "/")
	}
	if rel == "" || rel[0] == '/' {
		return false
	}
	rel = path.Clean(rel)
	return rel != ".." && !strings.HasPrefix(rel, "../")
}

func directChild(parent, child, name string) bool {
	parent = filepath.Clean(parent)
	return LocalPath(name) &&
		child != parent && filepath.Dir(child) == parent && filepath.Base(child) == name
}

func (s *store) list(q queuedDirectory, checkID bool) error {
	root, rel := q.root, q.rel
	path := s.Roots[root]
	if rel != "" {
		path = filepath.Join(path, rel)
	}
	if s.excluded(path) {
		return nil
	}
	if q.fileRoot {
		if s.never(root, "") {
			return nil
		}
		fi, err := literalpath.Lstat(path)
		if err != nil {
			return s.skipEntry(root, rel, "stat", err)
		}
		if fi.IsDir() {
			return s.skipEntry(root, rel, "stat", errors.New("file became directory"))
		}
		return s.entry(root, filepath.Base(path), path, fi, nil)
	}
	f, err := openDirectory(s.Roots[root], rel)
	if err != nil {
		return s.skipEntry(root, rel, "open", err)
	}
	defer func() { _ = f.Close() }()
	fi, err := f.Stat()
	if err != nil {
		return s.skipEntry(root, rel, "stat", err)
	}
	if err := checkDirectory(f, fi, s.directoryTag); err != nil {
		return s.skipEntry(root, rel, "directory", err)
	}
	id, err := openedDirectoryID(f, fi)
	if err != nil {
		return s.skipEntry(root, rel, "directory identity", err)
	}
	if checkID && id != q.id {
		return s.skipEntry(root, rel, "directory", errors.New("identity changed"))
	}
	if s.Skip != nil && s.Skip(path, fi) {
		return nil
	}
	for {
		entries, readErr := s.readDir(f, 512)
		for _, d := range entries {
			if err := s.ctx.Err(); err != nil {
				return err
			}
			name := d.Name()
			child := filepath.Join(path, name)
			if !directChild(path, child, name) {
				label := name
				if rel != "" {
					label = rel + string(filepath.Separator) + name
				}
				if e := s.skipEntry(root, label, "name", errors.New("unsafe child component")); e != nil {
					return e
				}
				continue
			}
			if s.excluded(child) || !d.IsDir() && s.never(root, filepath.Join(rel, name)) {
				continue
			}
			info, err := s.info(d)
			if err == nil {
				err = verifyEntry(f, name, info)
			}
			if err != nil {
				if e := s.skipEntry(root, filepath.Join(rel, d.Name()), "info", err); e != nil {
					return e
				}
				continue
			}
			if err := s.entry(root, filepath.Join(rel, d.Name()), child, info, f); err != nil {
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

func (s *store) entry(root int, rel, path string, info os.FileInfo, parent *os.File) error {
	slash := filepath.ToSlash(rel)
	if s.Exclude != nil && s.Exclude(slash) || s.Skip != nil && s.Skip(path, info) {
		return nil
	}
	if info.IsDir() {
		return s.queueDir(root, rel, path, info, parent)
	}
	volume, id, err := s.identify(path, info)
	if err != nil {
		return s.skipEntry(root, rel, "identity", err)
	}
	return s.add(Record{Path: fmt.Sprintf("path_%d/%s", root, slash), Size: info.Size(), Mtime: inventoryMtime(info.ModTime()), Volume: volume, FileID: id})
}

func verifiedDirectoryID(f *os.File) (directoryID, error) {
	fi, err := f.Stat()
	if err != nil {
		return directoryID{}, err
	}
	if err := checkDirectory(f, fi, directoryTag); err != nil {
		return directoryID{}, err
	}
	return openedDirectoryID(f, fi)
}
