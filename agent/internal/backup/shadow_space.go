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

// shadowLossSlack is how long before the last sight of a copy an event can still
// be about its loss.
const shadowLossSlack = 5 * time.Second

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
	drives map[string]shadowDrive
	seen   map[string]time.Time // when a copy last existed for certain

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

func newShadowSpaceWatch(provider vss.Provider, session *vss.VSSSession) *shadowSpaceWatch {
	reader, ok := provider.(vss.ShadowStorageReader)
	if !ok || len(session.ShadowPaths) == 0 {
		return nil
	}
	w := &shadowSpaceWatch{
		reader: reader, shadows: session.ShadowPaths, roots: map[string]string{},
		stop: make(chan struct{}), drives: map[string]shadowDrive{},
		seen: map[string]time.Time{}, losses: map[string]vss.ShadowLoss{},
	}
	made := session.CreatedAt
	if made.IsZero() {
		made = time.Now()
	}
	for volume := range w.shadows {
		w.seen[volume] = made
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
	found, err := w.ask()
	if err != nil {
		log.Debug("could not read the shadow copy space", "error", err.Error())
	}
	for volume, now := range found {
		at := time.Now()
		gone, seen := w.look(volume)
		// Windows frees the space with the copy. An answer from after that
		// would hide how full it was.
		if gone {
			continue
		}
		w.mu.Lock()
		before := w.drives[volume]
		now.HighestUsedBytes = max(now.UsedBytes, before.HighestUsedBytes)
		drive := shadowDrive{ShadowStorage: now, atRisk: before.atRisk}
		if now.OlderCopies == 0 {
			drive.atRisk = max(drive.atRisk, now.UsedBytes)
		}
		w.drives[volume] = drive
		if seen {
			w.seen[volume] = at.Add(-shadowLossSlack)
		}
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
	go func() {
		defer func() { <-shadowSpaceReading }()
		var a answer
		defer func() {
			if r := recover(); r != nil {
				a = answer{err: fmt.Errorf("panic: %v", r)}
			}
			answers <- a
		}()
		a.found, a.err = w.reader.ReadShadowStorage(w.shadows)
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

// look says whether the copy of a volume exists. Neither gone nor seen is a root
// that os.Stat never accepted.
func (w *shadowSpaceWatch) look(volume string) (gone, seen bool) {
	root, known := w.roots[volume]
	if !known {
		found, err := resolveStatablePath(w.shadows[volume])
		if err == nil {
			w.roots[volume] = found
		}
		return false, err == nil
	}
	gone, inconclusive := shadowRootMissing(root)
	return gone, !gone && inconclusive == nil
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
			s = vss.ShadowStorage{Volume: volume, StorageVolume: volume, FreeBytes: -1}
		}
		log.Warn("Windows had no room for the shadow copy", "volume", s.Volume, "storageVolume", s.StorageVolume,
			"limitBytes", s.LimitBytes, "usedBytes", s.UsedBytes, "olderCopies", s.OlderCopies, "eventFound", loss != vss.ShadowLossUnknown, "error", err.Error())
		return &shadowSpaceLostError{cause: err, storage: s, loss: loss}
	}
}

// lossOf is what Windows wrote down about the loss of the copy of a volume since
// it was last seen.
func (w *shadowSpaceWatch) lossOf(volume string) vss.ShadowLoss {
	w.lossMu.Lock()
	defer w.lossMu.Unlock()
	if loss, asked := w.losses[volume]; asked {
		return loss
	}
	w.mu.Lock()
	since := w.seen[volume]
	w.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), shadowLossTimeout)
	defer cancel()
	var loss vss.ShadowLoss
	for try := range 2 {
		if try > 0 {
			select {
			case <-time.After(shadowLossRetry):
			case <-ctx.Done():
			}
		}
		if ctx.Err() != nil {
			break
		}
		var err error
		if loss, err = w.reader.ShadowCopyLoss(ctx, volume, w.shadows[volume], since); err != nil {
			log.Debug("could not look up why the shadow copy was lost", "volume", volume, "error", err.Error())
			break
		}
		if loss != vss.ShadowLossUnknown {
			break
		}
	}
	w.losses[volume] = loss
	return loss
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
	close(w.stop)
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
	text := fmt.Sprintf("The VSS shadow copy of %s was lost during the backup", s.Volume)
	if e.loss == vss.ShadowLossBusy {
		// A higher limit does not make the drive faster.
		return text + fmt.Sprintf(" because %s was too busy for Windows to make room for the copy in time.%s Plan the backup for a time when %s is less busy",
			s.StorageVolume, e.progress, s.StorageVolume)
	}
	if e.loss == vss.ShadowLossUnknown {
		text += ", most likely"
	}
	text += " because the space that Windows allows for shadow copies ran out"
	if s.LimitBytes == 0 {
		return text + "." + e.progress + " Raise the limit with vssadmin resize shadowstorage"
	}
	text += fmt.Sprintf(" (%s of %s used%s at the last check).%s", windowsSize(s.UsedBytes), windowsSize(s.LimitBytes), onOtherDrive(s), e.progress)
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
	return &shadowSpaceLostError{cause: e.cause, storage: e.storage, loss: e.loss, progress: progress + "."}
}
