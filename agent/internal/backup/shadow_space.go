package backup

import (
	"context"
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
// loses its source. This file watches that space during a run, says why a copy
// was lost, and warns when it came close.

var (
	// shadowSpaceInterval is a little under a minute, so that every second tick
	// of the 30 s progress keepalive finds a reading due.
	shadowSpaceInterval = 55 * time.Second
	shadowSpaceTimeout  = 10 * time.Second

	// shadowLossTimeout bounds the look into the event log at the end of a run
	// that lost its copy. Windows may write the event a moment after the loss,
	// so an empty answer is asked for once more after shadowLossRetry.
	shadowLossTimeout = 5 * time.Second
	shadowLossRetry   = 1500 * time.Millisecond
)

// shadowDriveFull is the free space below which a drive counts as full.
const shadowDriveFull = 1 << 30

// shadowLossSlack is how long before the last sight of a copy an event can still
// be about its loss.
const shadowLossSlack = 5 * time.Second

// maxShadowSpaceDrives bounds what a run reports. The server keeps as many.
const maxShadowSpaceDrives = 24

// A slot is held for as long as Windows owes an answer, also after nobody waits
// for it any more. The event log has its own: a drive that is too busy for a
// shadow copy is also slow to answer WMI, just when the log knows the reason.
var (
	shadowSpaceSlot = make(chan struct{}, 1) // WMI and a look at the copy
	shadowEventSlot = make(chan struct{}, 1)
)

// callWindows runs fn and gives up on it when ctx ends. Every call of this file
// into Windows goes through it: any of them can hang for good (WMI, a stat of
// the shadow copy, the start of a program), none can be cancelled, and no run
// may wait for one. While one hangs no other is started in its slot, whichever
// backup asks. fn can still be running after the caller went on, so it must not
// touch anything that changes.
func callWindows[T any](ctx context.Context, slot chan struct{}, fn func() (T, error)) (T, error) {
	var none T
	if err := ctx.Err(); err != nil {
		return none, err
	}
	select {
	case slot <- struct{}{}:
	default:
		return none, errors.New("an earlier call has not been answered yet")
	}
	type answer struct {
		value T
		err   error
	}
	answers := make(chan answer, 1)
	go func() {
		var a answer
		defer func() {
			if r := recover(); r != nil {
				a = answer{err: fmt.Errorf("panic: %v", r)}
			}
			<-slot
			answers <- a
		}()
		a.value, a.err = fn()
	}()
	select {
	case a := <-answers:
		return a.value, a.err
	case <-ctx.Done():
		return none, fmt.Errorf("no answer from Windows: %w", ctx.Err())
	}
}

// shadowSpaceWatch follows the space for the shadow copies one run reads from.
// It has no timer: the progress ticks of the run call poke. A nil watch does
// nothing.
type shadowSpaceWatch struct {
	reader  vss.ShadowStorageReader
	shadows map[string]string // volume -> root of its shadow copy, never changed
	made    time.Time         // when the copies were made

	// roots are the forms of shadows that os.Stat accepted once, see
	// resolveStatablePath. Only read uses it, one at a time.
	roots map[string]string

	ctx  context.Context // ends with the run
	stop context.CancelFunc
	done sync.WaitGroup // read, which ends when ctx does

	mu     sync.Mutex
	busy   bool
	ended  bool
	due    time.Time
	drives map[string]shadowDrive
	seen   map[string]time.Time // from when on an event can be about the loss of a copy

	lossMu sync.Mutex // held while Windows is asked, so that it is asked once
	losses map[string]vss.ShadowLoss
}

// shadowDrive is the latest reading while the copy existed.
type shadowDrive struct {
	vss.ShadowStorage
	// atRisk is the highest use while the copy of this run was the oldest one.
	// Windows deletes the oldest copy first, so before that a full storage only
	// costs an older copy, which is normal on a PC that has some.
	atRisk int64
}

func newShadowSpaceWatch(ctx context.Context, provider vss.Provider, session *vss.VSSSession) *shadowSpaceWatch {
	reader, ok := provider.(vss.ShadowStorageReader)
	if !ok || len(session.ShadowPaths) == 0 {
		return nil
	}
	w := &shadowSpaceWatch{
		reader: reader, shadows: session.ShadowPaths, roots: map[string]string{},
		drives: map[string]shadowDrive{}, seen: map[string]time.Time{}, losses: map[string]vss.ShadowLoss{},
	}
	w.ctx, w.stop = context.WithCancel(ctx)
	if w.made = session.CreatedAt; w.made.IsZero() {
		w.made = time.Now()
	}
	for volume := range w.shadows {
		w.seen[volume] = w.made
	}
	return w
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
	type reading struct {
		storage map[string]vss.ShadowStorage
		sights  map[string]shadowSight
	}
	ctx, cancel := context.WithTimeout(w.ctx, shadowSpaceTimeout)
	defer cancel()
	roots := maps.Clone(w.roots)
	now, err := callWindows(ctx, shadowSpaceSlot, func() (reading, error) {
		storage, err := w.reader.ReadShadowStorage(w.shadows)
		// Also without an answer about the storage: the last sight of a copy
		// decides which events can be about its loss.
		sights := map[string]shadowSight{}
		for volume := range w.shadows {
			sights[volume] = lookAtShadow(w.shadows[volume], roots[volume])
		}
		return reading{storage, sights}, err
	})
	if err != nil {
		log.Debug("could not read the shadow copy space", "error", err.Error())
	}
	for volume, sight := range now.sights {
		if !sight.seen {
			continue
		}
		w.roots[volume] = sight.root
		since := sight.at.Add(-shadowLossSlack)
		if since.Before(w.made) {
			since = w.made
		}
		w.mu.Lock()
		w.seen[volume] = since
		w.mu.Unlock()
	}
	for volume, storage := range now.storage {
		sight := now.sights[volume]
		// Windows frees the space with the copy. An answer from after that would
		// hide how full it was, so a copy that was seen once must be seen again.
		if sight.root != "" && !sight.seen {
			continue
		}
		w.mu.Lock()
		before := w.drives[volume]
		storage.HighestUsedBytes = max(storage.UsedBytes, before.HighestUsedBytes)
		drive := shadowDrive{ShadowStorage: storage, atRisk: before.atRisk}
		if storage.OlderCopies == 0 {
			drive.atRisk = max(drive.atRisk, storage.UsedBytes)
		}
		w.drives[volume] = drive
		w.mu.Unlock()
	}
}

// shadowSight is a look at the root of a shadow copy.
type shadowSight struct {
	root string // the form os.Stat accepts, "" when it never accepted one
	seen bool
	at   time.Time
}

func lookAtShadow(shadow, root string) shadowSight {
	at := time.Now()
	if root == "" {
		root, err := resolveStatablePath(shadow)
		if err != nil {
			return shadowSight{}
		}
		return shadowSight{root: root, seen: true, at: at}
	}
	missing, inconclusive := shadowRootMissing(root)
	return shadowSight{root: root, seen: !missing && inconclusive == nil, at: at}
}

// explain wraps the probe for a lost shadow copy and gives the loss its cause:
// the one Windows wrote down or, when it wrote none, a limit that was nearly
// reached.
func (w *shadowSpaceWatch) explain(live sourceLivenessFn) sourceLivenessFn {
	if w == nil || live == nil {
		return live
	}
	return func(sourcePath string) error {
		err := live(sourcePath)
		if err == nil {
			return nil
		}
		volume, ok := shadowVolumeOf(sourcePath, w.shadows)
		if !ok {
			return err
		}
		loss := w.lossOf(volume)
		w.mu.Lock()
		drive, known := w.drives[volume]
		w.mu.Unlock()
		likely := drive.OlderCopies <= 0 && nearShadowLimit(drive.UsedBytes, drive.LimitBytes)
		if loss == vss.ShadowLossUnknown && !likely {
			return err
		}
		s := drive.ShadowStorage
		if !known {
			s = vss.ShadowStorage{Volume: volume, FreeBytes: -1}
		}
		if (loss == vss.ShadowLossNoRoom || loss == vss.ShadowLossBusy) && s.FreeBytes >= 0 && s.FreeBytes < shadowDriveFull {
			loss = vss.ShadowLossFull
		}
		log.Warn("Windows had no room for the shadow copy", "volume", s.Volume, "storageVolume", s.StorageVolume,
			"limitBytes", s.LimitBytes, "usedBytes", s.UsedBytes, "olderCopies", s.OlderCopies, "eventFound", loss != vss.ShadowLossUnknown, "error", err.Error())
		return &shadowSpaceLostError{cause: err, storage: s, loss: loss}
	}
}

// lossOf is what Windows wrote down about the loss of the copy of a volume since
// it was last seen. It takes shadowLossTimeout at most and ends with the run.
func (w *shadowSpaceWatch) lossOf(volume string) vss.ShadowLoss {
	w.lossMu.Lock()
	defer w.lossMu.Unlock()
	loss, asked := w.losses[volume]
	if !asked {
		loss = w.lookUpLoss(volume)
		w.losses[volume] = loss
	}
	return loss
}

func (w *shadowSpaceWatch) lookUpLoss(volume string) vss.ShadowLoss {
	w.mu.Lock()
	since := w.seen[volume]
	w.mu.Unlock()
	ctx, cancel := context.WithTimeout(w.ctx, shadowLossTimeout)
	defer cancel()
	for try := range 2 {
		if try > 0 {
			select {
			case <-time.After(shadowLossRetry):
			case <-ctx.Done():
				return vss.ShadowLossUnknown
			}
		}
		loss, err := callWindows(ctx, shadowEventSlot, func() (vss.ShadowLoss, error) {
			return w.reader.ShadowCopyLoss(ctx, volume, w.shadows[volume], since)
		})
		if err != nil {
			log.Debug("could not look up why the shadow copy was lost", "volume", volume, "error", err.Error())
			return vss.ShadowLossUnknown
		}
		if loss != vss.ShadowLossUnknown {
			return loss
		}
	}
	return vss.ShadowLossUnknown
}

// report ends the watch and puts what it saw on the job: the numbers of every
// drive, and a warning for one that came close to its limit while the copy of
// this run was next to go, unless runErr already names it.
func (w *shadowSpaceWatch) report(job *BackupJob, runErr error) {
	if w == nil {
		return
	}
	w.mu.Lock()
	w.ended = true
	w.mu.Unlock()
	w.stop()
	w.done.Wait()

	lost, _ := errors.AsType[*shadowSpaceLostError](runErr)
	for i, volume := range slices.Sorted(maps.Keys(w.drives)) {
		if i == maxShadowSpaceDrives {
			break
		}
		s, atRisk := w.drives[volume].ShadowStorage, w.drives[volume].atRisk
		if job.VSSMetadata != nil {
			job.VSSMetadata.ShadowStorage = append(job.VSSMetadata.ShadowStorage, s)
		}
		if lost != nil && lost.storage.Volume == s.Volume || !nearShadowLimit(atRisk, s.LimitBytes) {
			continue
		}
		s.HighestUsedBytes = atRisk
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

// raiseLimit is the command that raises the limit. Every text takes it from here.
// sized is false when there is no size to name: the limit is not known, or the
// drive has no room for a higher one yet.
func raiseLimit(s vss.ShadowStorage) (command string, sized bool) {
	command = "vssadmin resize shadowstorage"
	if s.LimitBytes == 0 {
		return command, false
	}
	size := suggestedShadowLimit(s)
	if size == 0 {
		return command, false
	}
	return fmt.Sprintf("%s /For=%s /On=%s /MaxSize=%dGB", command, s.Volume, s.StorageVolume, size), true
}

// shadowSpaceWarning is one sentence without "; ", which separates the warnings
// of a job.
func shadowSpaceWarning(s vss.ShadowStorage) string {
	text := fmt.Sprintf("Shadow copies of %s used up to %s of the %s that Windows allows%s, and a backup stops if that space runs out, so ",
		s.Volume, windowsSize(s.HighestUsedBytes), windowsSize(s.LimitBytes), onOtherDrive(s))
	command, sized := raiseLimit(s)
	if sized {
		return text + "allow more by running this in Command Prompt as administrator on the device: " + command
	}
	return text + fmt.Sprintf("free up space on %s and then raise the limit with %s", s.StorageVolume, command)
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

// shadowSpaceLostError is a shadow copy that was lost for lack of room.
type shadowSpaceLostError struct {
	cause    error // is errSourceSnapshotGone
	storage  vss.ShadowStorage
	loss     vss.ShadowLoss // unknown when only the numbers point to the limit
	progress string         // how far the run came, a sentence with a space before it
}

func (e *shadowSpaceLostError) Unwrap() error { return e.cause }

// Error keeps the command at the end, where it is easy to copy.
func (e *shadowSpaceLostError) Error() string {
	s := e.storage
	drive := s.StorageVolume
	if drive == "" {
		drive = "the drive that keeps the copy"
	}
	text := fmt.Sprintf("The VSS shadow copy of %s was lost during the backup", s.Volume)
	switch e.loss {
	case vss.ShadowLossBusy:
		// A higher limit does not make the drive faster.
		return text + fmt.Sprintf(" because %s was too busy for Windows to make room for the copy in time.%s Plan the backup for a time when %s is less busy", drive, e.progress, drive)
	case vss.ShadowLossFull:
		return text + fmt.Sprintf(" because %s was full and Windows had no space left for the copy.%s Free up space on %s before the next backup", drive, e.progress, drive)
	case vss.ShadowLossNoRoom:
		return text + fmt.Sprintf(" because Windows could not make more room for the copy on %s.%s Check the free space on %s and the errors in the Windows System log", drive, e.progress, drive)
	case vss.ShadowLossUnknown:
		text += ", most likely"
	}
	text += " because the space that Windows allows for shadow copies ran out"
	command, sized := raiseLimit(s)
	if s.LimitBytes == 0 {
		return text + "." + e.progress + " Raise the limit with " + command
	}
	text += fmt.Sprintf(" (%s of %s used%s at the last check).%s", windowsSize(s.UsedBytes), windowsSize(s.LimitBytes), onOtherDrive(s), e.progress)
	if sized {
		return text + " To allow more space, run this in Command Prompt as administrator on the device: " + command
	}
	return text + fmt.Sprintf(" Free up space on %s and then raise the limit with %s", drive, command)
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
	return &shadowSpaceLostError{cause: e.cause, storage: e.storage, loss: e.loss, progress: progress + "."}
}
