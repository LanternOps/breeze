package backup

import (
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/vss"
)

// Windows gives the shadow copies of a drive limited space (often 2 to 10 % of
// it) and deletes them when it is used up. On a busy drive a long backup then
// loses its source. This file watches that space during a run, says so when it
// was the likely cause, and warns when it came close.

var (
	// shadowSpaceInterval is a little under a minute, so that every second tick
	// of the 30 s progress keepalive finds a reading due.
	shadowSpaceInterval = 55 * time.Second
	shadowSpaceTimeout  = 10 * time.Second
)

// maxShadowSpaceDrives bounds what a run reports. The server keeps as many.
const maxShadowSpaceDrives = 24

// shadowSpaceReading is held for as long as Windows owes an answer, also after
// nobody waits for it any more. A call into WMI cannot be cancelled, so while
// one hangs no other is started, whichever backup asks.
var shadowSpaceReading = make(chan struct{}, 1)

// shadowSpaceWatch follows the space for the shadow copies one run reads from.
// It has no timer: the progress ticks of the run call poke. A nil watch does
// nothing.
type shadowSpaceWatch struct {
	reader  vss.ShadowStorageReader
	shadows map[string]string // volume -> root of its shadow copy

	// roots are the forms of shadows that os.Stat accepts, see
	// resolveStatablePath. Only the one reading at a time uses it.
	roots map[string]string

	stop chan struct{}
	done sync.WaitGroup // the reading, without a call that hangs

	mu     sync.Mutex
	busy   bool
	ended  bool
	due    time.Time
	drives map[string]vss.ShadowStorage // the latest answer while the copy existed
}

func newShadowSpaceWatch(provider vss.Provider, session *vss.VSSSession) *shadowSpaceWatch {
	reader, ok := provider.(vss.ShadowStorageReader)
	if !ok || len(session.ShadowPaths) == 0 {
		return nil
	}
	return &shadowSpaceWatch{
		reader: reader, shadows: session.ShadowPaths, roots: map[string]string{},
		stop: make(chan struct{}), drives: map[string]vss.ShadowStorage{},
	}
}

// poke starts a reading when one is due and never waits for it.
func (w *shadowSpaceWatch) poke() {
	if w == nil {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	now := time.Now()
	if w.busy || w.ended || now.Before(w.due) {
		return
	}
	w.busy, w.due = true, now.Add(shadowSpaceInterval)
	w.done.Go(w.read)
}

func (w *shadowSpaceWatch) read() {
	defer func() {
		w.mu.Lock()
		w.busy = false
		w.mu.Unlock()
	}()
	found, err := w.ask()
	if err != nil {
		log.Debug("could not read the shadow copy space", "error", err.Error())
		return
	}
	for volume, now := range found {
		// Windows frees the space with the copy. An answer from after that
		// would hide how full it was.
		if !w.copyExists(volume) {
			continue
		}
		w.mu.Lock()
		now.HighestUsedBytes = max(now.UsedBytes, w.drives[volume].HighestUsedBytes)
		w.drives[volume] = now
		w.mu.Unlock()
	}
}

// ask gives up after shadowSpaceTimeout or when the run ends.
func (w *shadowSpaceWatch) ask() (map[string]vss.ShadowStorage, error) {
	select {
	case shadowSpaceReading <- struct{}{}:
	default:
		return nil, errors.New("an earlier call has not been answered yet")
	}
	type answer struct {
		found map[string]vss.ShadowStorage
		err   error
	}
	answers := make(chan answer, 1)
	volumes := slices.Sorted(maps.Keys(w.shadows))
	go func() {
		defer func() { <-shadowSpaceReading }()
		var a answer
		defer func() {
			if r := recover(); r != nil {
				a = answer{err: fmt.Errorf("panic: %v", r)}
			}
			answers <- a
		}()
		a.found, a.err = w.reader.ReadShadowStorage(volumes)
	}()
	timeout := time.NewTimer(shadowSpaceTimeout)
	defer timeout.Stop()
	select {
	case a := <-answers:
		return a.found, a.err
	case <-timeout.C:
		return nil, fmt.Errorf("no answer from Windows within %s", shadowSpaceTimeout)
	case <-w.stop:
		return nil, nil
	}
}

// copyExists says no only for a root that was seen before and is gone now.
func (w *shadowSpaceWatch) copyExists(volume string) bool {
	root, seen := w.roots[volume]
	if !seen {
		if found, err := resolveStatablePath(w.shadows[volume]); err == nil {
			w.roots[volume] = found
		}
		return true
	}
	gone, _ := shadowRootMissing(root)
	return !gone
}

// explain wraps the probe for a lost shadow copy. When the space was nearly used
// up the last time the copy was seen, the loss is reported with that as its
// likely cause.
func (w *shadowSpaceWatch) explain(live sourceLivenessFn) sourceLivenessFn {
	if w == nil || live == nil {
		return live
	}
	return func(sourcePath string) error {
		err := live(sourcePath)
		if err == nil {
			return nil
		}
		volume, _ := shadowVolumeOf(sourcePath, w.shadows)
		w.mu.Lock()
		s, known := w.drives[volume]
		w.mu.Unlock()
		if !known || !nearShadowLimit(s.UsedBytes, s.LimitBytes) {
			return err
		}
		log.Warn("the shadow copy was lost while its space was nearly used up",
			"volume", s.Volume, "storageVolume", s.StorageVolume, "limitBytes", s.LimitBytes, "usedBytes", s.UsedBytes, "error", err.Error())
		return &shadowSpaceLostError{cause: err, storage: s}
	}
}

// report ends the watch and puts what it saw on the job: the numbers of every
// drive, and a warning for one that came close to its limit unless runErr
// already names it.
func (w *shadowSpaceWatch) report(job *BackupJob, runErr error) {
	if w == nil {
		return
	}
	w.mu.Lock()
	w.ended = true
	w.mu.Unlock()
	close(w.stop)
	w.done.Wait()

	lost, _ := errors.AsType[*shadowSpaceLostError](runErr)
	for i, volume := range slices.Sorted(maps.Keys(w.drives)) {
		if i == maxShadowSpaceDrives {
			break
		}
		s := w.drives[volume]
		if job.VSSMetadata != nil {
			job.VSSMetadata.ShadowStorage = append(job.VSSMetadata.ShadowStorage, s)
		}
		if lost != nil && lost.storage.Volume == s.Volume || !nearShadowLimit(s.HighestUsedBytes, s.LimitBytes) {
			continue
		}
		warning := shadowSpaceWarning(s)
		appendWarning(job, warning)
		log.Warn("the space for shadow copies was nearly used up", "jobId", job.ID,
			"volume", s.Volume, "storageVolume", s.StorageVolume, "limitBytes", s.LimitBytes, "highestUsedBytes", s.HighestUsedBytes)
	}
}

// nearShadowLimit is 80 % or more. No limit (0) is never near.
func nearShadowLimit(used, limit int64) bool {
	return limit > 0 && float64(used) >= 0.8*float64(limit)
}

// suggestedShadowLimit is a new limit in GB: three times the old one, but at
// least 10 GB and at most 100 GB more, in steps of 5. Half of what is free on
// the drive stays free. 0 means the drive has no room for a useful step.
func suggestedShadowLimit(s vss.ShadowStorage) int64 {
	const gb, step = int64(1) << 30, int64(5)
	want := s.LimitBytes + min(max(2*s.LimitBytes, 10*gb), 100*gb)
	size := (want + step*gb - 1) / (step * gb) * step
	if s.FreeBytes >= 0 {
		size = min(size, (s.UsedBytes+s.FreeBytes/2)/gb)
	}
	if size*gb < s.LimitBytes+min(s.LimitBytes/4, 10*gb) {
		return 0
	}
	return size
}

// shadowLimitCommand is the command that raises the limit, "" when the drive has
// no room for that yet.
func shadowLimitCommand(s vss.ShadowStorage) string {
	size := suggestedShadowLimit(s)
	if size == 0 {
		return ""
	}
	return fmt.Sprintf("vssadmin resize shadowstorage /For=%s /On=%s /MaxSize=%dGB", s.Volume, s.StorageVolume, size)
}

// shadowSpaceWarning is one sentence without "; ", which separates the warnings
// of a job.
func shadowSpaceWarning(s vss.ShadowStorage) string {
	text := fmt.Sprintf("Shadow copies of %s used up to %s of the %s that Windows allows%s, and a backup stops if that space runs out, so ",
		s.Volume, windowsSize(s.HighestUsedBytes), windowsSize(s.LimitBytes), onOtherDrive(s))
	if command := shadowLimitCommand(s); command != "" {
		return text + "allow more by running this in Command Prompt as administrator on the device: " + command
	}
	return text + fmt.Sprintf("free up space on %s and then raise the limit with vssadmin resize shadowstorage", s.StorageVolume)
}

func onOtherDrive(s vss.ShadowStorage) string {
	if s.StorageVolume == s.Volume {
		return ""
	}
	return " on " + s.StorageVolume
}

// windowsSize writes GB for 1024-based sizes, as vssadmin does, because it
// stands next to a vssadmin command.
func windowsSize(n int64) string {
	return strings.Replace(formatByteSize(n), "iB", "B", 1)
}

// shadowSpaceLostError is a lost shadow copy whose space had nearly run out.
type shadowSpaceLostError struct {
	cause    error // is errSourceSnapshotGone
	storage  vss.ShadowStorage
	progress string // how far the run came, a sentence with a space before it
}

func (e *shadowSpaceLostError) Unwrap() error { return e.cause }

// Error keeps the command at the end, where it is easy to copy.
func (e *shadowSpaceLostError) Error() string {
	s := e.storage
	text := fmt.Sprintf("The VSS shadow copy of %s was lost during the backup, most likely because the space that Windows allows for shadow copies ran out (%s of %s used%s).%s",
		s.Volume, windowsSize(s.UsedBytes), windowsSize(s.LimitBytes), onOtherDrive(s), e.progress)
	if command := shadowLimitCommand(s); command != "" {
		return text + " To allow more space, run this in Command Prompt as administrator on the device: " + command
	}
	return text + fmt.Sprintf(" Free up space on %s and then raise the limit with vssadmin resize shadowstorage", s.StorageVolume)
}

// stopped is the error of the run that ended there.
func (e *shadowSpaceLostError) stopped(uploaded, failed, total int) error {
	if total == 0 {
		return e
	}
	progress := fmt.Sprintf(" The backup stopped after %d of %d files", uploaded, total)
	if failed > 0 {
		progress += fmt.Sprintf(" (%d failed)", failed)
	}
	return &shadowSpaceLostError{cause: e.cause, storage: e.storage, progress: progress + "."}
}
