package backup

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// errNoRoom: writing a file would leave the computer too little free space.
var errNoRoom = errors.New("not enough free space on this drive")

// noRoomError is errNoRoom with the measurement behind it.
type noRoomError struct {
	dir        string
	need, free uint64
}

func (e *noRoomError) Error() string {
	return fmt.Sprintf("%v: %s needs %d bytes free, has %d", errNoRoom, e.dir, e.need, e.free)
}

func (e *noRoomError) Is(target error) bool { return target == errNoRoom }

// errFileTaken: another program removed or locked a temporary file.
var errFileTaken = errors.New("another program blocked the temporary file")

// roomCheckEvery is how many bytes one download writes between two looks at
// the free space.
const roomCheckEvery = 16 << 20

// driveSpace reports free and total bytes (a test seam).
var driveSpace extsort.FreeSpace = extsort.Available

// SetDriveSpaceForTest replaces the measured free space for the rest of the
// test process. Call it only during test process setup.
func SetDriveSpaceForTest(free, total uint64) {
	driveSpace = func(string) (uint64, uint64, error) { return free, total, nil }
}

// keepFree is what a check leaves free on a volume of the given size.
func keepFree(total uint64) uint64 {
	if total < 100<<30 {
		return total / 10
	}
	return min(max(10<<30, total/20), 50<<30)
}

// driveRoom shares the free space of the work drive between all files that
// checks write at the same time.
type driveRoom struct {
	mu    sync.Mutex
	held  map[*heldRoom]struct{}
	freed chan struct{} // closed and replaced when a file gives its room back
}

type heldRoom struct {
	path string
	size uint64
}

var workDrive = &driveRoom{held: map[*heldRoom]struct{}{}, freed: make(chan struct{})}

// take reserves size bytes in dir for the file path, which the caller removes
// before it calls release. While other files hold room that would make this
// one fit, it waits for them; otherwise it returns errNoRoom at once.
func (r *driveRoom) take(ctx context.Context, dir, path string, size int64) (release func(), err error) {
	want := uint64(max(size, 0))
	for {
		r.mu.Lock()
		free, total, err := driveSpace(dir)
		if err != nil {
			// Nothing to go by. A full drive still stops the write itself.
			log.Debug("could not measure free space", "path", dir, "error", err.Error())
			free, total = 1<<63, 0
		}
		// What a running file has written is already missing from free.
		var promised, back uint64
		for h := range r.held {
			back += h.size
			promised += h.size - min(h.size, uint64(max(localFileSize(h.path), 0)))
		}
		need := want + keepFree(total)
		if free >= promised+need {
			h := &heldRoom{path: path, size: want}
			r.held[h] = struct{}{}
			r.mu.Unlock()
			return func() {
				r.mu.Lock()
				defer r.mu.Unlock()
				delete(r.held, h)
				close(r.freed)
				r.freed = make(chan struct{})
			}, nil
		}
		freed := r.freed
		r.mu.Unlock()
		if free+back < need {
			return nil, &noRoomError{dir, need, free}
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-freed:
		}
	}
}

// reserve is what must stay free on a volume of the given size: before a file
// is written, and while it is written.
type reserve func(total uint64) (before, during uint64)

// fileReserve leaves other programs half of keepFree while a file is written.
var fileReserve reserve = func(total uint64) (uint64, uint64) { return keepFree(total), keepFree(total) / 2 }

// listReserve is for the manifest and the list of files of an integrity check.
// They are small, so a drive with little room does not prevent the check.
var listReserve reserve = func(total uint64) (uint64, uint64) {
	keep := min(keepFree(total), 2<<30)
	return keep, keep
}

// check is for files whose size is not known in advance: need bytes must fit
// beside the reserve.
func (r reserve) check(dir string, need int64) error {
	free, total, err := driveSpace(dir)
	before, _ := r(total)
	if least := uint64(max(need, 0)) + before; err == nil && free < least {
		return &noRoomError{dir, least, free}
	}
	return nil
}

// left fails once other programs, or a file larger than announced, have used
// up more than a running write may.
func (r reserve) left(dir string) error {
	free, total, err := driveSpace(dir)
	if _, least := r(total); err == nil && free < least {
		return &noRoomError{dir, least, free}
	}
	return nil
}

// watch returns a context for one download into dir that ends with errNoRoom
// as its cause when left fails.
func (r reserve) watch(ctx context.Context, dir string) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancelCause(ctx)
	var written atomic.Int64
	report := func(n int64) {
		if written.Add(n) < roomCheckEvery {
			return
		}
		written.Store(0)
		if err := r.left(dir); err != nil {
			cancel(err)
		}
	}
	// downloadWithStallTimeout takes over the first hook and forwards to the second.
	ctx = context.WithValue(providers.WithDownloadProgress(ctx, report), restoreByteProgress{},
		func(_ string, n int64) { report(n) })
	return ctx, func() { cancel(nil) }
}

// isNoRoom reports whether err says the local drive is too full. Downloads only
// read from storage, so "disk full" is never about the destination.
func isNoRoom(err error) bool {
	return errors.Is(err, errNoRoom) || errors.Is(err, extsort.ErrDiskFull) ||
		localDiskFull(err) || providers.IsManifestDiskFull(err)
}

// isLocalFileTaken reports whether err says another program (often a virus
// scanner) removed or locked a temporary file under dir. The path decides:
// a store on a share can refuse access as well.
func isLocalFileTaken(err error, dir string) bool {
	pe, ok := errors.AsType[*fs.PathError](err)
	if !ok || !strings.HasPrefix(pe.Path, filepath.Clean(dir)+string(filepath.Separator)) {
		return false
	}
	if errors.Is(pe, fs.ErrPermission) || errors.Is(pe, fs.ErrNotExist) {
		return true
	}
	errno, ok := errors.AsType[syscall.Errno](pe)
	if !ok || runtime.GOOS != "windows" {
		return false
	}
	switch errno {
	case 32, 33, 225, 226: // sharing and lock violation, virus infected, virus deleted
		return true
	}
	return false
}

// localCause is errNoRoom or errFileTaken when err is about a file under dir
// on this computer, else nil.
func localCause(err error, dir string) error {
	switch {
	case err == nil:
		return nil
	case isNoRoom(err):
		return errNoRoom
	case isLocalFileTaken(err, dir):
		return fmt.Errorf("%w: %w", errFileTaken, err)
	}
	return nil
}

// leftOut counts the files a run did not check because of this computer, not
// because of the backup.
type leftOut struct {
	noRoom, taken int
	noRoomBytes   int64
}

func (l *leftOut) add(why error, size int64) {
	if errors.Is(why, errNoRoom) {
		l.noRoom++
		l.noRoomBytes += size
	} else {
		l.taken++
	}
}

func (l leftOut) total() int { return l.noRoom + l.taken }

// status of a run that left files out: never passed, and failed only when
// everything it did check failed.
func (l leftOut) status(verified, failed int) string {
	if verified == 0 && failed > 0 {
		return "failed"
	}
	return "partial"
}

func (l leftOut) log(phase, snapshotID, dir string) {
	log.Warn("files left unchecked because of this computer, not the backup", "phase", phase, "snapshotId", snapshotID,
		"noFreeSpace", l.noRoom, "noFreeSpaceBytes", l.noRoomBytes, "temporaryFileBlocked", l.taken, "path", dir)
}

// message says what was left out, why, and what to do. run names the action
// to repeat ("the check", "the test restore").
func (l leftOut) message(dir, run string, failed int) string {
	count := func(n int, were string) string {
		if n == 1 {
			return "1 file" + strings.Replace(were, "were", "was", 1)
		}
		return fmt.Sprintf("%d files%s", n, were)
	}
	var parts []string
	if failed > 0 {
		parts = append(parts, count(failed, " failed."))
	}
	if l.noRoom > 0 {
		parts = append(parts, count(l.noRoom, fmt.Sprintf(" (%s) were not checked because %s does not have enough free space.",
			formatByteSize(l.noRoomBytes), driveName(dir))), freeUpSpace(run))
	}
	if l.taken > 0 {
		parts = append(parts, count(l.taken, " were not checked because another program on this computer blocked the temporary files."),
			"Check the antivirus software on this computer, then run "+run+" again.")
	}
	return strings.Join(parts, " ")
}

// nothingChecked is the message of a run that had no room to start. err knows
// the folder when it is not in workRoot: the parts of a large manifest go to
// the staging folder.
func nothingChecked(err error, workRoot, run string) string {
	dir := workRoot
	if e, ok := errors.AsType[*noRoomError](err); ok && workRoot != "" && !strings.HasPrefix(e.dir, filepath.Clean(workRoot)+string(filepath.Separator)) {
		dir = e.dir
	}
	log.Warn("no room to start: nothing was checked", "path", dir, "error", err.Error())
	return fmt.Sprintf("Nothing was checked because %s does not have enough free space. %s", driveName(dir), freeUpSpace(run))
}

func freeUpSpace(run string) string {
	return "Free up space on this drive, then run " + run + " again."
}

func joinSentences(a, b string) string {
	if b == "" {
		return a
	}
	return a + ". " + b
}

func driveName(dir string) string {
	if dir == "" {
		dir = os.TempDir()
	}
	if strings.HasPrefix(dir, `\\?\Volume{`) { // in the recovery environment
		return "the drive for temporary files"
	}
	if v := filepath.VolumeName(dir); v != "" {
		return "drive " + v
	}
	return "the drive with the folder " + dir
}
