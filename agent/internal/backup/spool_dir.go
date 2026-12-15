package backup

import (
	"errors"
	"math"
	"os"
	"path/filepath"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/securefs"
)

// projectFileSpool estimates peak disk use from the last available counts.
// The design budgets 260 bytes each for walk and decisions, 600 for manifest,
// 300 per base entry and another copy of the journal. Saturate on overflow
// so a corrupt estimate cannot disable preflight.
func projectFileSpool(previous, base, journalBytes uint64) uint64 {
	const perFile = 260 + 260 + 600
	if base > (math.MaxUint64-journalBytes)/300 {
		return math.MaxUint64
	}
	needed := journalBytes + base*300
	files := max(previous, base)
	if files > (math.MaxUint64-needed)/perFile {
		return math.MaxUint64
	}
	return needed + files*perFile
}

type fileSpool struct {
	*extsort.Dir
	// leaf is the verified .breeze-file-spool directory and run is leaf/run,
	// opened through it. Every create, open and removal in the workspace
	// goes through these handles, never a re-resolved pathname: the folder
	// holding the leaf may be writable by another account, which could
	// rename the leaf or plant a symlink at its name after the check.
	leaf, run *os.Root
	// unpin releases securefs.PinDir on the leaf: on Windows the leaf
	// cannot be renamed or deleted while the workspace is open, so paths
	// anchored under it (provider downloads) cannot be redirected.
	unpin func()
	// path names the run directory in errors and is where free space is
	// measured. It is set only once the run directory is ours, so Close
	// never removes a run directory it did not verify.
	path    string
	release func()
	free    extsort.FreeSpace
}

// openWalkSpool is only for spill-enabled walks. The caller projects the
// working set before scanning and must close the workspace on every exit.
func openWalkSpool(staging string, projected uint64) (*fileSpool, error) {
	return openFileSpool(staging, projected, nil)
}

// The journal subtree is already excluded by both its live and VSS paths.
// A configured staging directory may be shared, so require privacy only
// on the helper-owned leaf and its run directory (never on the parent: data
// directories are 0755). The lock outlives the run directory to prevent
// contenders locking different inodes.
func openFileSpool(staging string, projected uint64, free extsort.FreeSpace) (_ *fileSpool, err error) {
	journal, ok := resolveJournalDir(staging)
	if !ok || !filepath.IsAbs(journal) {
		return nil, errors.New("no trusted backup journal location")
	}
	leafPath := filepath.Join(journal, ".breeze-file-spool")
	leaf, err := openSpoolLeaf(leafPath)
	if err != nil {
		return nil, extsort.WriteError(leafPath, projected, err)
	}
	s := &fileSpool{leaf: leaf, free: free}
	defer func() {
		if err != nil {
			err = errors.Join(err, s.Close())
		}
	}()
	if s.unpin, err = securefs.PinDir(leaf); err != nil {
		return nil, err
	}
	s.release, err = acquireFileLockInRoot(leaf, "run.lock", filepath.Join(leafPath, "run.lock"))
	if err != nil {
		return nil, extsort.WriteError(leafPath, projected, err)
	}

	path := filepath.Join(leafPath, "run")
	if info, err := leaf.Lstat("run"); err == nil {
		if err := checkSpoolRun(leaf, info); err != nil {
			return nil, err
		}
		fileSpoolWipeHook()
		// Root.RemoveAll removes links inside run, never their targets.
		if err := leaf.RemoveAll("run"); err != nil {
			return nil, err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if err := securefs.EnsurePrivateDirInRoot(leaf, "run"); err != nil {
		return nil, extsort.WriteError(path, projected, err)
	}
	if s.run, err = openSpoolRun(leaf); err != nil {
		return nil, err
	}
	// Close only removes a run directory after we have verified ownership.
	s.path = path
	if err := s.checkSpace(projected); err != nil {
		return nil, err
	}
	s.Dir, err = extsort.OpenInRoot(s.run, path, free)
	if err != nil {
		return nil, err
	}
	return s, nil
}

// fileSpoolWipeHook runs between the crash-leftover check and its removal; a
// test seam.
var fileSpoolWipeHook = func() {}

// openSpoolLeaf creates or checks the leaf by name, then opens it as a root
// and proves the opened handle is the private directory that was checked:
// the same file, a directory (a handle never is a link), and private by the
// same owner and mode (Unix) or ACL (Windows) rules. A swap between the
// check and the open is refused, and once opened the handle follows the
// directory, not the name.
func openSpoolLeaf(path string) (*os.Root, error) {
	checked, err := privateSpoolDir(path)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return nil, err
	}
	if err := verifySpoolRoot(root, checked); err != nil {
		return nil, errors.Join(err, root.Close())
	}
	return root, nil
}

// checkSpoolRun refuses a leftover run entry that is not a private directory
// of ours. Only the helper can write in the private leaf, so anything else
// there is left for an operator rather than deleted.
func checkSpoolRun(leaf *os.Root, info os.FileInfo) error {
	if info.Mode()&os.ModeSymlink != 0 || isReparsePoint(info) || !info.IsDir() {
		return errors.New("spool run entry is not a directory (left as is)")
	}
	run, err := openSpoolRun(leaf)
	if err != nil {
		return err
	}
	return run.Close()
}

func openSpoolRun(leaf *os.Root) (*os.Root, error) {
	run, err := leaf.OpenRoot("run")
	if err != nil {
		return nil, err
	}
	if err := verifySpoolRoot(run, nil); err != nil {
		return nil, errors.Join(err, run.Close())
	}
	return run, nil
}

// verifySpoolRoot checks root's own handle against the private-directory
// rules and, when want is set, that it is the directory want describes.
func verifySpoolRoot(root *os.Root, want os.FileInfo) error {
	f, err := root.Open(".")
	if err != nil {
		return err
	}
	got, err := securefs.PrivateDirFileInfo(f)
	err = errors.Join(err, f.Close())
	if err != nil {
		return err
	}
	if want != nil && !os.SameFile(want, got) {
		return errors.New("spool directory was replaced while it was opened")
	}
	return nil
}

// Never repair permissions on a pre-existing leaf. The returned metadata
// comes from the same pinned, never-follow handle the privacy check used.
func privateSpoolDir(path string) (os.FileInfo, error) {
	if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
		if err := securefs.EnsurePrivateDir(path); err != nil {
			return nil, err
		}
	}
	return securefs.PrivateDirInfo(path)
}

// Free space is measured by path: statfs writes and deletes nothing, so a
// swapped name can at worst misreport space, never redirect a write.
func (s *fileSpool) checkSpace(need uint64) error { return extsort.CheckSpace(s.path, need, s.free) }

// Close removes run through the leaf handle, so it deletes the directory it
// verified wherever that now is, and never follows a name swapped since.
func (s *fileSpool) Close() error {
	if s.leaf == nil {
		return nil
	}
	var err error
	if s.Dir != nil {
		err = s.Dir.Close()
	}
	// Close run's own handle before removing it: Windows does not finish
	// deleting a directory while a handle to it is open.
	if s.run != nil {
		err = errors.Join(err, s.run.Close())
		s.run = nil
	}
	if s.path != "" {
		err = errors.Join(err, s.leaf.RemoveAll("run"))
	}
	if s.release != nil {
		s.release()
		s.release = nil
	}
	if s.unpin != nil {
		s.unpin()
		s.unpin = nil
	}
	err = errors.Join(err, s.leaf.Close())
	s.leaf = nil
	return err
}

// baseOptions shares the workspace with base-manifest reads. Their staging
// files go through the run directory's handle, like every other file here.
func (s *fileSpool) baseOptions(budget int) baseSpoolOptions {
	return baseSpoolOptions{dir: s.Dir, path: s.path, root: s.run, budget: budget}
}
