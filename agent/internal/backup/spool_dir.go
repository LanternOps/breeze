package backup

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"syscall"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/securefs"
	"github.com/breeze-rmm/agent/internal/volinfo"
)

// projectFileSpool estimates peak disk use from the last available counts.
// The design budgets 260 bytes each for walk and decisions, 600 for manifest,
// 300 per base entry and another copy of the journal. Also budget two
// manifests for the base download and the assembled v4 staging copy
// (conservative when staging is on another volume). Saturate on overflow
// so a corrupt estimate cannot disable preflight.
func projectFileSpool(previous, base, journalBytes uint64) uint64 {
	return projectSpoolRows(previous, base, journalBytes, 300+2*600)
}

func projectSpoolRows(previous, base, journalBytes, perBase uint64) uint64 {
	const perFile = projectedWalkRow + 260 + 600
	if base > (math.MaxUint64-journalBytes)/perBase {
		return math.MaxUint64
	}
	needed := journalBytes + base*perBase
	files := max(previous, base)
	if files > (math.MaxUint64-needed)/perFile {
		return math.MaxUint64
	}
	return needed + files*perFile
}

// fileSpool owns one run's lock, directory and sort files. The walk, journal,
// base and decision sorts borrow Dir. The run closes their shared workspace
// after all of them have finished, including on failure or cancellation.
type fileSpool struct {
	names *autoSelection
	*extsort.Dir
	// leaf is the verified .breeze-file-spool directory and run is a locked slot below it,
	// opened through it. Every create, open and removal in the workspace
	// goes through these handles, never a re-resolved pathname: the folder
	// holding the leaf may be writable by another account, which could
	// rename the leaf or plant a symlink at its name after the check.
	leaf, run *os.Root
	// path names the run directory in errors and is where free space is
	// measured. It is set only once the run directory is ours, so Close
	// never removes a run directory it did not verify.
	path           string
	name           string
	release        func()
	free           extsort.FreeSpace
	publicationDir string
	seedCoverage   bool
	seedMerge      bool
	autoSlice      bool
}

// Before journal replay and the walk, any workspace failure (including
// projection plus min(1 GiB, 2% of volume) not fitting) selects in-memory.
// After that boundary, never switch passes: a shortfall aborts with disk_full.
func fallbackOnWorkspaceError(err error) bool {
	return err != nil && !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded)
}

// openWalkSpool is only for spill-enabled walks. The caller projects the
// working set before scanning and must close the workspace on every exit.
func openWalkSpool(staging string, projected uint64) (*fileSpool, error) {
	return openFileSpool(staging, projected, fileSpoolFreeSpace)
}

// The journal subtree is already excluded by both its live and VSS paths.
// A configured staging directory may be shared, so require privacy only
// on the helper-owned leaf and its run directory (never on the parent: data
// directories are 0755). The lock outlives the run directory to prevent
// contenders locking different inodes.
func openFileSpool(staging string, projected uint64, free extsort.FreeSpace, onSpill ...func()) (_ *fileSpool, err error) {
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
	opened := false
	defer func() {
		if !opened {
			err = errors.Join(err, s.Close())
		}
	}()
	if err := s.claimRun(leafPath); err != nil {
		return nil, extsort.WriteError(leafPath, projected, err)
	}
	path := filepath.Join(leafPath, s.name)
	if err := securefs.EnsurePrivateDirInRoot(leaf, s.name); err != nil {
		return nil, extsort.WriteError(path, projected, err)
	}
	if s.run, err = openSpoolRun(leaf, s.name); err != nil {
		return nil, err
	}
	// Close only removes a run directory after we have verified ownership.
	s.path = path
	if err := s.checkSpace(projected); err != nil {
		return nil, err
	}
	// Only external sort writes use this probe. Workspace preflights
	// and the ordinary manifest writer must not mark a small run spilled.
	probe := free
	if len(onSpill) > 0 {
		if free == nil {
			free = extsort.Available
		}
		probe = func(dir string) (uint64, uint64, error) { onSpill[0](); return free(dir) }
	}
	s.Dir, err = extsort.OpenInRoot(s.run, path, sortSpace(probe))
	if err != nil {
		return nil, err
	}
	opened = true
	return s, nil
}

// claimRun keeps the first available slot and sweeps any other abandoned
// slots. Permanent lock files form a contiguous sequence up to the peak
// concurrent run count. Slot zero also reclaims the original "run" layout.
// Each check and removal happens while holding that slot's lock. Once our
// own slot is ready, reclaiming other slots is best effort.
func (s *fileSpool) claimRun(leafPath string) error {
	// A filesystem-wide failure can make every wipe fail. Limit new lock
	// files in that case without counting busy slots or truncating a sweep.
	const maxWipeFailures = 8
	failures := 0
	for i := 0; ; i++ {
		name := "run"
		if i > 0 {
			name += "-" + strconv.Itoa(i)
		}
		lock := name + ".lock"
		if s.release != nil {
			if _, err := s.leaf.Lstat(lock); errors.Is(err, os.ErrNotExist) {
				return nil
			} else if err != nil {
				slog.Warn("failed to inspect backup spool lock", "slot", name, "error", err)
				return nil
			}
		}
		release, err := acquireFileLockInRoot(s.leaf, lock, filepath.Join(leafPath, lock))
		if errors.Is(err, ErrLockBusy) {
			continue
		}
		// Failure to create a lock can affect every subsequent slot. In
		// contrast a failed wipe leaves just this locked slot unusable.
		if err != nil && s.release == nil {
			return err
		}
		if err == nil {
			err = wipeSpoolRun(s.leaf, name)
			if err != nil {
				release()
				failures++
				if s.release == nil && failures >= maxWipeFailures {
					return fmt.Errorf("could not reclaim %d backup workspaces in %s; check permissions and free space before retrying: %w", failures, leafPath, err)
				}
			}
		}
		if err != nil {
			slog.Warn("failed to reclaim backup spool slot", "slot", name, "error", err)
			continue
		}
		if s.release == nil {
			s.name, s.release = name, release
		} else {
			release()
		}
	}
}

func wipeSpoolRun(leaf *os.Root, name string) error {
	info, err := leaf.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if err := checkSpoolRun(leaf, name, info); err != nil {
		return err
	}
	fileSpoolWipeHook()
	// Root.RemoveAll removes links inside run, never their targets.
	return leaf.RemoveAll(name)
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
func checkSpoolRun(leaf *os.Root, name string, info os.FileInfo) error {
	if info.Mode()&os.ModeSymlink != 0 || isReparsePoint(info) || !info.IsDir() {
		return errors.New("spool run entry is not a directory (left as is)")
	}
	run, err := openSpoolRun(leaf, name)
	if err != nil {
		return err
	}
	return run.Close()
}

func openSpoolRun(leaf *os.Root, name string) (*os.Root, error) {
	run, err := leaf.OpenRoot(name)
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
func (s *fileSpool) checkSpace(need uint64) error { return s.checkVolume(s.path, need) }

func fileSpace(dir string, free extsort.FreeSpace) (available, reserve uint64, err error) {
	if free == nil {
		free = extsort.Available
	}
	available, total, err := free(dir)
	return available, min(uint64(1<<30), total/50), err
}

// Keep the projection details separate from the retry advice. The latter
// applies only after the pass has committed to streaming.
type spoolShortfall struct {
	detail string
	bytes  uint64
}

func (e *spoolShortfall) Error() string {
	return "disk_full: " + e.detail + "; nothing was published and the next run resumes"
}
func (e *spoolShortfall) Unwrap() error { return extsort.ErrDiskFull }

func warnWorkspaceFallback(cause, cleanup error) {
	var short *uint64
	if e, ok := errors.AsType[*spoolShortfall](cause); ok {
		short = &e.bytes
		cause = errors.New(e.detail)
	}
	log.Warn("backup workspace unavailable, using in-memory backup pass", "reason", errors.Join(cause, cleanup), "bytesShort", short)
}

func (s *fileSpool) checkVolume(dir string, need uint64) error {
	n, reserve, err := fileSpace(dir, s.free)
	if err != nil {
		return extsort.WriteError(dir, need, err)
	}
	if n >= reserve && n-reserve >= need {
		return nil
	}
	short := need - min(n, need)
	if n >= need {
		short = reserve - (n - need)
	} else {
		short += min(math.MaxUint64-short, reserve)
	}
	return &spoolShortfall{detail: fmt.Sprintf("%s needs %d bytes plus reserve (%d bytes short), %d bytes free", dir, need, short, n), bytes: short}
}

// The shared sorter subtracts at least 1 GiB and requires strictly more
// than need. Translate our inclusive budget without changing inventory policy.
func sortSpace(probe extsort.FreeSpace) extsort.FreeSpace {
	return func(dir string) (uint64, uint64, error) {
		n, reserve, err := fileSpace(dir, probe)
		if err != nil || n < reserve {
			return n, 0, localWriteError(err)
		}
		const offset = 1<<30 + 1
		return min(n-reserve, uint64(math.MaxUint64-offset)) + offset, 0, nil
	}
}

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
		err = errors.Join(err, s.leaf.RemoveAll(s.name))
	}
	if s.release != nil {
		s.release()
		s.release = nil
	}
	err = errors.Join(err, s.leaf.Close())
	s.leaf = nil
	return err
}

// baseOptions shares the workspace's sorts with base-manifest reads. Their
// downloads stage outside the workspace (see baseSpoolOptions).
func (s *fileSpool) baseOptions(budget int) baseSpoolOptions {
	return baseSpoolOptions{dir: s.Dir, budget: budget}
}

// fileSpoolFreeSpace is the workspace free-space test seam.
var fileSpoolFreeSpace extsort.FreeSpace

// Mark local probe failures at their source. A storage provider can
// independently return a similar error and must never trigger a retry.
func trialFreeSpace(probe extsort.FreeSpace) extsort.FreeSpace {
	if probe == nil {
		probe = extsort.Available
	}
	return func(dir string) (uint64, uint64, error) {
		free, total, err := probe(dir)
		if err != nil {
			err = errors.Join(errTrialUnavailable, err)
		}
		return free, total, err
	}
}

// streamSpoolVolumes separates scratch space from the private publication copy.
func streamSpoolVolumes(previous, base, journalBytes uint64) (workspace, temp uint64) {
	workspace = projectWorkspaceSpool(previous, base, journalBytes)
	files := max(previous, base)
	if files > math.MaxUint64/600 {
		return workspace, math.MaxUint64
	}
	return workspace, files * 600
}

// projectStreamSpool estimates aggregate disk use across both volumes.
func projectStreamSpool(previous, base, journalBytes uint64) uint64 {
	workspace, temp := streamSpoolVolumes(previous, base, journalBytes)
	if workspace > math.MaxUint64-temp {
		return math.MaxUint64
	}
	return workspace + temp
}

// projectedWalkRow and projectedBaseRow are the shares of one walk row and one
// base row in the projection.
const (
	projectedKeyBytes = 128
	projectedWalkRow  = 260
	projectedBaseRow  = 600 + projectedKeyBytes + 16
)

// projectWorkspaceSpool adds the joined pass to the original walk, decision,
// manifest, base and journal estimates. Budget six concurrent sorts (walk,
// keyed walk, base, replay, decisions and claims), a decision-size merge
// output or temporary resume sort, and the overlap proof file. The nested
// JSON is per walk row: even one matched entry can repeat across roots.
// These are estimates; exact run lengths still gate every sort write.
func projectWorkspaceSpool(previous, base, journalBytes uint64) uint64 {
	const walk, key, metadata, jsonEntry, verifiedLine = projectedWalkRow, projectedKeyBytes, 128, 600, 960
	const framing, claim, repeat = 16, 17, len(repeatProof{})
	decision := uint64(walk + metadata + framing)
	if base != 0 {
		decision += jsonEntry
	}
	if journalBytes != 0 {
		decision += verifiedLine
	}
	// ManifestSource stages its downloads outside this workspace and
	// releases them before prepare checks space. Only the keyed base remains.
	needed := projectSpoolRows(previous, base, journalBytes, projectedBaseRow)
	add := func(count, size uint64) {
		if count > (math.MaxUint64-needed)/size {
			needed = math.MaxUint64
			return
		}
		needed += count * size
	}
	// Include the replay collapse in addition to the journal itself.
	add(journalBytes, 2)
	// Leading upload diagnostics and their merge output until one succeeds.
	add(max(previous, base), 2*(walk+metadata+framing))
	// Raw manifest keys, listing, retraction requests and merge outputs.
	if journalBytes != 0 {
		add(max(previous, base), 2*(walk+key+framing)+4*(key+framing))
	}
	add(max(previous, base), framing+(walk+key+framing)+(decision-walk)+decision+claim+framing+uint64(repeat))
	return needed
}

// Windows mount points need not be drive letters. Unix Stat_t.Dev is
// signed on Darwin and unsigned on Linux, and absent on Windows.
var spoolVolume = func(dir string) (string, error) {
	if runtime.GOOS == "windows" {
		root, err := volinfo.VolumeRoot(dir)
		return strings.ToUpper(root), err
	}
	info, err := os.Stat(dir)
	if err != nil {
		return "", err
	}
	dev := reflect.Indirect(reflect.ValueOf(info.Sys())).FieldByName("Dev")
	if !dev.IsValid() {
		return "", errors.New("missing spool device id")
	}
	return fmt.Sprint(dev.Interface()), nil
}

// writtenSpool is the part of the projection that is on disk already, so that
// it does not need free space again. A sort with rows longer than projected
// counts only up to its own share. The rest of the projection stays intact.
func writtenSpool(walk *walkSink, base *baseSpool, replay *journalSpool, journalBytes uint64) uint64 {
	var written, baseRows uint64
	if base != nil {
		baseRows = base.count
		written = min(base.entries.DiskSize(), baseRows*projectedBaseRow)
	}
	if walk.sorted != nil {
		written += min(walk.sorted.DiskSize(), max(walk.seq, baseRows)*projectedWalkRow)
	}
	if replay != nil {
		written += min(replay.sorted.DiskSize(), journalBytes)
	}
	return written
}

// The pinned manifest stays in the workspace. Path-based publication
// makes a second private copy in private scratch, possibly on another disk.
// Only the workspace can hold any of the projection before publication.
func (s *fileSpool) checkProjection(previous, base, journalBytes, written uint64) error {
	workspace, temp := streamSpoolVolumes(previous, base, journalBytes)
	a, err := spoolVolume(s.path)
	if err != nil {
		return err
	}
	publication := s.publicationDir
	if publication == "" {
		publication = os.TempDir()
	}
	b, err := spoolVolume(publication)
	if err != nil {
		return err
	}
	if a == b {
		workspace = projectStreamSpool(previous, base, journalBytes)
	}
	if s.seedCoverage {
		// Coverage stores the key length, live key and inventory ordinal.
		const row = 4 + projectedKeyBytes + 8
		if count := max(previous, base); count > (math.MaxUint64-workspace)/row {
			workspace = math.MaxUint64
		} else {
			workspace += count * row
		}
	}
	if s.autoSlice {
		// A trial can reuse the space for the walk and decision runs
		// before building a merged manifest. Reserve the base object
		// key and both sides of the evidence sort. The sort and manifest
		// writers still check each write, including on a disjoint merge.
		const extra = projectedKeyBytes + 4 + 2*(projectedKeyBytes+5+16)
		if count := max(previous, base); count > (math.MaxUint64-workspace)/extra {
			workspace = math.MaxUint64
		} else {
			workspace += count * extra
		}
	} else if s.seedMerge {
		// Sort input and compaction output can coexist. The ordinary estimate
		// already includes max(walk,base) manifest rows on both volumes.
		add := func(n, count, row uint64) uint64 {
			if count > (math.MaxUint64-n)/row {
				return math.MaxUint64
			}
			return n + count*row
		}
		workspace = add(workspace, previous, 2*(600+2*projectedKeyBytes+32))
		workspace = add(workspace, base, projectedKeyBytes+4)
		extra := min(previous, base)
		workspace = add(workspace, extra, 600)
		if a == b {
			workspace = add(workspace, extra, 600)
		} else {
			temp = add(temp, extra, 600)
		}
	}
	workspace -= min(written, workspace)
	if a == b {
		temp = workspace
	}
	if err := s.checkSpace(workspace); err != nil {
		return err
	}
	return s.checkVolume(publication, temp)
}

func localDiskFull(err error) bool {
	// Windows ERROR_DISK_QUOTA_EXCEEDED is distinct from ERROR_DISK_FULL.
	return extsort.IsFull(err) || runtime.GOOS == "windows" && errors.Is(err, syscall.Errno(1295))
}

// Preserve the contract's leading token across stage and cleanup wrappers.
// Only classify workspace errors. A provider can report a full destination
// independently of our local disk.
func localWriteError(err error) error {
	if !errors.Is(err, extsort.ErrDiskFull) && localDiskFull(err) {
		return fmt.Errorf("%w: %w", extsort.ErrDiskFull, err)
	}
	return err
}

// Run errors include provider failures. Only normalize an already classified shortfall.
func (s *fileSpool) spoolError(err error) error {
	if !errors.Is(err, extsort.ErrDiskFull) {
		return err
	}
	const token = "disk_full: "
	message := err.Error()
	if strings.HasPrefix(message, token) {
		return err
	}
	if _, detail, ok := strings.Cut(message, token); ok {
		return &spoolDiskError{cause: err, message: token + detail}
	}
	return err
}

type spoolDiskError struct {
	cause   error
	message string
}

func (e *spoolDiskError) Error() string { return e.message }
func (e *spoolDiskError) Unwrap() error { return e.cause }

// manifestSpool receives buffered writes through the verified run handle.
// Close the writer before publication so even deferred write failures stop
// the run. The workspace owns removal, including after a failed write.
type manifestSpool struct {
	file      io.WriteCloser
	identity  os.FileInfo
	workspace *fileSpool
	written   uint64
}

func (s *fileSpool) createManifestSpool() (*manifestSpool, error) {
	f, err := s.run.OpenFile("manifest", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return nil, extsort.WriteError(s.path, 1, err)
	}
	identity, err := f.Stat()
	if err != nil {
		return nil, errors.Join(err, f.Close())
	}
	return &manifestSpool{file: f, workspace: s, identity: identity}, nil
}

func (m *manifestSpool) Write(p []byte) (int, error) {
	need := uint64(len(p))
	if err := m.workspace.checkSpace(need); err != nil {
		return 0, err
	}
	n, err := m.file.Write(p)
	m.written += uint64(n)
	return n, extsort.WriteError(m.workspace.path, need, err)
}

func (m *manifestSpool) Close() error {
	return extsort.WriteError(m.workspace.path, m.written, m.file.Close())
}
