package main

// Free space for a checkpoint backup. A checkpoint copies nothing locally,
// but while its files upload every write the VM makes lands in a new
// differencing disk beside each current disk file, so those volumes must hold
// the growth until the checkpoint is deleted and merged. The preflight
// estimates that growth per volume; the guard (watchVolumesSpace) watches the
// same volumes while the upload runs.

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/volinfo"
)

// hypervCheckpointAssumedUploadRate is the upload speed the preflight assumes
// when it turns the upload size into a duration, in bytes per second (50
// Mbit/s; overview decision 4, recalibrated by W08).
const hypervCheckpointAssumedUploadRate = int64(6_250_000)

// checkpointVolumeNeed is one volume holding a current disk of the VM, where
// the checkpoint's new differencing disks grow.
type checkpointVolumeNeed struct {
	// Dir is the directory of the first current disk on the volume.
	Dir string
	// VirtualBytes sums the virtual sizes of the current disks on the
	// volume: no differencing disk grows past its disk's virtual size.
	VirtualBytes int64
	// WriteRate sums the write rates (bytes per second) of the volume's
	// disks, which write concurrently; nil when any of them is unknown.
	WriteRate *float64
}

// checkpointVolumeNeeds groups the probe's current disks by the volume of
// their directory (the new differencing disk is created beside the current
// file, not beside the base), in order of first appearance.
func checkpointVolumeNeeds(p hyperv.CheckpointProbe) []checkpointVolumeNeed {
	var order []string
	byKey := map[string]*checkpointVolumeNeed{}
	unknown := map[string]bool{}
	for _, d := range p.Disks {
		dir := filepath.Dir(d.Path)
		key := hypervVolumeKey(dir)
		n, ok := byKey[key]
		if !ok {
			n = &checkpointVolumeNeed{Dir: dir}
			byKey[key] = n
			order = append(order, key)
		}
		// The probe's parser guarantees Chain[0] is the current file.
		if len(d.Chain) > 0 {
			n.VirtualBytes += d.Chain[0].VirtualSize
		}
		r, known := p.WriteBytesPerSec[d.Path]
		if p.WriteBytesPerSec == nil || !known {
			unknown[key] = true
			continue
		}
		if n.WriteRate == nil {
			n.WriteRate = new(float64)
		}
		*n.WriteRate += r
	}
	needs := make([]checkpointVolumeNeed, 0, len(order))
	for _, key := range order {
		n := *byKey[key]
		if unknown[key] {
			n.WriteRate = nil
		}
		needs = append(needs, n)
	}
	return needs
}

// usableWriteRate is the rate as a known, sane value, or false.
func usableWriteRate(r *float64) (float64, bool) {
	if r == nil || *r < 0 || math.IsNaN(*r) || math.IsInf(*r, 0) {
		return 0, false
	}
	return *r, true
}

// preflightCheckpointVolumes refuses a checkpoint backup whose growth cannot
// fit on one of the volumes in needs. Per volume the growth estimate is the
// smaller of the disks' virtual sizes and their summed write rate times the
// upload's duration (uploadBytes at hypervCheckpointAssumedUploadRate), and
// the volume needs that plus hypervHeadroom free.
//
// An unknown write rate refuses on the system volume (a full system volume
// takes the host down) and elsewhere falls back to the virtual-size bound
// with a returned warning. A volume whose free space cannot be read is
// refused: unlike export staging, the growth cannot be moved elsewhere, and
// it runs for the whole upload. Every volume is checked in order; the first
// refusal is returned.
func preflightCheckpointVolumes(vmName string, needs []checkpointVolumeNeed, uploadBytes int64) (warnings []string, err error) {
	seconds := float64(uploadBytes) / float64(hypervCheckpointAssumedUploadRate)
	for _, n := range needs {
		info, readErr := hypervVolumeSpace(n.Dir)
		if readErr != nil {
			//nolint:staticcheck // ST1005: customer-facing copy made of whole sentences.
			return warnings, fmt.Errorf("%s: refusing the checkpoint backup of VM %q: free space on %s (the volume holding its virtual disks) cannot be read (%v). Back this VM up with the export method, or try again once the volume can be read.",
				hypervStagingLowToken, vmName, hypervVolumeKey(n.Dir), readErr)
		}
		root := info.Root
		if root == "" {
			root = n.Dir
		}
		system := hypervIsSystemVolume(root)
		estimate := n.VirtualBytes
		if r, ok := usableWriteRate(n.WriteRate); ok {
			if grow := r * seconds; grow < float64(estimate) {
				estimate = int64(math.Ceil(grow))
			}
		} else {
			if system {
				//nolint:staticcheck // ST1005: customer-facing copy made of whole sentences.
				return warnings, fmt.Errorf("%s: refusing the checkpoint backup of VM %q: the write rate of its disks cannot be read and they are on the system volume %s. Back this VM up with the export method.",
					hypervStagingLowToken, vmName, root)
			}
			msg := fmt.Sprintf("the write rate of the disks of VM %q on %s cannot be read; the free-space check assumed they could grow by their full virtual size (%s) while the backup uploads",
				vmName, root, formatGiB(n.VirtualBytes))
			slog.Warn("hyperv: "+msg, "dir", n.Dir)
			warnings = append(warnings, msg)
		}
		headroom := hypervHeadroom(info.Total, system)
		if need := estimate + headroom; info.Free < need {
			//nolint:staticcheck // ST1005: customer-facing copy made of whole sentences.
			return warnings, fmt.Errorf("%s: not enough free space for the checkpoint backup of VM %q: %s (the volume holding its virtual disks) needs about %s (an estimated %s of changes while it uploads, plus %s headroom) but has only %s free. Free up space on %s, or back this VM up with the export method.",
				hypervStagingLowToken, vmName, root, formatGiB(need), formatGiB(estimate), formatGiB(headroom), formatGiB(info.Free), root)
		}
	}
	return warnings, nil
}

// preflightSavedMemory refuses a Standard (crash-consistent) checkpoint whose
// saved memory (memoryBytes) plus hypervHeadroom does not fit on the volume
// of snapshotDir (the VM's SnapshotFileLocation). Called before a Standard
// attempt only; an unreadable volume is refused.
func preflightSavedMemory(vmName, snapshotDir string, memoryBytes int64) error {
	info, err := hypervVolumeSpace(snapshotDir)
	if err != nil {
		//nolint:staticcheck // ST1005: customer-facing copy made of whole sentences.
		return fmt.Errorf("%s: refusing a crash-consistent checkpoint of VM %q: free space on %s cannot be read (%v). Back this VM up with the export method, or try again once the volume can be read.",
			hypervStagingLowToken, vmName, hypervVolumeKey(snapshotDir), err)
	}
	root := info.Root
	if root == "" {
		root = snapshotDir
	}
	need := hypervHeadroom(info.Total, hypervIsSystemVolume(root)) + max(memoryBytes, 0)
	if info.Free < need {
		//nolint:staticcheck // ST1005: customer-facing copy made of whole sentences.
		return fmt.Errorf("%s: not enough free space on %s to save the memory of VM %q for a crash-consistent checkpoint (needs about %s). Free up space there, or back this VM up with the export method.",
			hypervStagingLowToken, root, vmName, formatGiB(need))
	}
	return nil
}

// guardTarget is one directory the live guard watches. Operation names what
// is running, for the log; Need is its estimated size (0 = unknown), kept for
// Low. Low builds the error the guard cancels with when the directory's
// volume falls below floor; it must not be nil.
type guardTarget struct {
	Dir, Operation string
	Need           int64
	Low            func(info volinfo.Info, floor int64) error
	// MaxReadFailures: after this many consecutive failed reads of the
	// volume the guard cancels with the error Unreadable builds from the
	// last one; 0 never trips on a failed read (export staging).
	MaxReadFailures int
	Unreadable      func(readErr error) error
}

// guardVolume is the targets sharing one volume, read once per sample.
type guardVolume struct {
	targets []guardTarget
	lastErr string
	// readFailures counts consecutive failed reads; a good read resets it.
	readFailures int
}

// watchVolumesSpace samples the volume of every target once per
// hypervStagingGuardInterval (targets on one volume, by hypervVolumeKey,
// share one read) and cancels the returned context with the error the
// target's Low builds once that volume's free space falls below
// hypervGuardFloor; the first such target, in order, wins. A failed read is
// logged once per distinct error per volume; it trips the guard only for a
// target with MaxReadFailures, once that many reads in a row have failed.
// stop is idempotent and returns once sampling has ended.
func watchVolumesSpace(parent context.Context, targets []guardTarget) (ctx context.Context, stop func()) {
	ctx, cancel := context.WithCancelCause(parent)
	var volumes []*guardVolume
	byKey := map[string]*guardVolume{}
	for _, t := range targets {
		// One target needs no grouping, so watchStagingSpace makes no
		// volume lookup beyond its samples.
		key := ""
		if len(targets) > 1 {
			key = hypervVolumeKey(t.Dir)
		}
		v, ok := byKey[key]
		if !ok {
			v = &guardVolume{}
			byKey[key] = v
			volumes = append(volumes, v)
		}
		v.targets = append(v.targets, t)
	}
	interval := hypervStagingGuardInterval
	done := make(chan struct{})
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
			for _, v := range volumes {
				if low := v.sample(); low != nil {
					cancel(low)
					return
				}
			}
		}
	}()
	var once sync.Once
	return ctx, func() {
		once.Do(func() {
			close(done)
			<-finished
			cancel(nil)
		})
	}
}

// sample reads the volume through its first target and returns the trip
// error of the first target below its floor (or, after failed reads, the
// first whose MaxReadFailures is reached), or nil.
func (v *guardVolume) sample() error {
	first := v.targets[0]
	info, err := hypervVolumeSpace(first.Dir)
	if err != nil {
		v.readFailures++
		if msg := err.Error(); msg != v.lastErr {
			v.lastErr = msg
			slog.Warn("hyperv: staging free-space guard cannot read free space; still watching",
				"dir", first.Dir, "operation", first.Operation, "error", msg)
		}
		for _, t := range v.targets {
			if t.MaxReadFailures <= 0 || v.readFailures < t.MaxReadFailures {
				continue
			}
			slog.Error("hyperv: free space cannot be read, stopping", "dir", t.Dir, "operation", t.Operation,
				"failedReads", v.readFailures, "error", err.Error())
			if t.Unreadable == nil {
				return fmt.Errorf("free space on %s could not be read: %w", t.Dir, err)
			}
			return t.Unreadable(err)
		}
		return nil
	}
	v.readFailures = 0
	floor := hypervGuardFloor(info.Total)
	if info.Free >= floor {
		return nil
	}
	slog.Error("hyperv: staging volume low, stopping", "dir", first.Dir, "root", info.Root,
		"free", info.Free, "floor", floor, "operation", first.Operation)
	return first.Low(info, floor)
}

// checkpointVolumeLowError is the cause the guard cancels a checkpoint
// backup with. It records why the run stopped; the job's message, which must
// also say what cleanup achieved, is checkpointVolumeLowMessage.
type checkpointVolumeLowError struct {
	VMName, Root string
	Free, Floor  int64
}

func (e *checkpointVolumeLowError) Error() string {
	return fmt.Sprintf("checkpoint guard: free space on %s fell to %s, below the %s floor (VM %q)",
		e.Root, formatGiB(e.Free), formatGiB(e.Floor), e.VMName)
}

// checkpointVolumeUnreadableError is the cause the guard cancels a checkpoint
// backup with when free space on Root could not be read
// checkpointGuardMaxReadFailures times in a row; Err is the last read's
// error. The job's message is checkpointVolumeUnreadableMessage.
type checkpointVolumeUnreadableError struct {
	VMName, Root string
	Err          error
}

func (e *checkpointVolumeUnreadableError) Error() string {
	return fmt.Sprintf("checkpoint guard: free space on %s could not be read %d times in a row (VM %q): %v",
		e.Root, checkpointGuardMaxReadFailures, e.VMName, e.Err)
}

func (e *checkpointVolumeUnreadableError) Unwrap() error { return e.Err }

// checkpointGuardMaxReadFailures: the checkpoint's guard fails closed after
// this many consecutive failed reads of a volume holding its differencing
// disks, which keep growing there unwatched.
const checkpointGuardMaxReadFailures = 3

// checkpointVolumeUnreadableMessage is the job's failure for a guard stop on
// a volume that could not be read: why it stopped, then the same cleanup
// sentences as checkpointVolumeLowMessage.
func checkpointVolumeUnreadableMessage(u *checkpointVolumeUnreadableError, cleanup checkpointCleanupOutcome) string {
	cause := "no error was reported"
	if u.Err != nil {
		cause = firstMeaningfulLine(u.Err.Error())
	}
	return fmt.Sprintf("%s: the checkpoint backup of VM %q was stopped because free space on %s (the volume holding its virtual disks) could not be read (%s).",
		hypervStagingLowToken, u.VMName, u.Root, cause) + checkpointGuardCleanupSentences(u.Root, cleanup)
}

// checkpointGuardTargets is one guard target per distinct directory of the
// checkpoint's live differencing disks (liveDiskPaths); each trips with a
// *checkpointVolumeLowError.
func checkpointGuardTargets(vmName string, liveDiskPaths []string) []guardTarget {
	operation := fmt.Sprintf("the checkpoint backup of VM %q", vmName)
	seen := map[string]bool{}
	var targets []guardTarget
	for _, p := range liveDiskPaths {
		dir := filepath.Dir(p)
		key := strings.ToLower(dir) // Windows paths compare case-insensitively
		if seen[key] {
			continue
		}
		seen[key] = true
		targets = append(targets, guardTarget{
			Dir:       dir,
			Operation: operation,
			Low: func(info volinfo.Info, floor int64) error {
				root := info.Root
				if root == "" {
					root = dir
				}
				return &checkpointVolumeLowError{VMName: vmName, Root: root, Free: info.Free, Floor: floor}
			},
			MaxReadFailures: checkpointGuardMaxReadFailures,
			Unreadable: func(readErr error) error {
				return &checkpointVolumeUnreadableError{VMName: vmName, Root: hypervVolumeKey(dir), Err: readErr}
			},
		})
	}
	return targets
}

// checkpointCleanupOutcome is what deleting the backup checkpoint achieved
// after a failure or stop: Deleted when Remove-VMSnapshot succeeded, Merged
// when Hyper-V finished merging its differencing disks back, DeleteErr when
// the delete failed, MergeErr when the end of the merge was not confirmed (a
// *checkpointStillMergingError when Hyper-V still reported it running at the
// end of the wait). NotProvable: DeleteErr is a checkpoint with the intent's
// name that is not provably this helper's, so it was left in place and no
// retry can delete it. CheckpointName names it in the message.
type checkpointCleanupOutcome struct {
	CheckpointName string
	Deleted        bool
	Merged         bool
	DeleteErr      error
	MergeErr       error
	NotProvable    bool
}

// mergeUnconfirmed returns why the end of the merge could not be confirmed
// when its status could not be read (not when Hyper-V still reported it
// running at the end of the wait, nor when no reason is known).
func (o checkpointCleanupOutcome) mergeUnconfirmed() (string, bool) {
	if o.MergeErr == nil {
		return "", false
	}
	if _, ok := errors.AsType[*checkpointStillMergingError](o.MergeErr); ok {
		return "", false
	}
	return firstMeaningfulLine(o.MergeErr.Error()), true
}

// checkpointVolumeLowMessage is the job's failure for a guard trip: why it
// stopped, then exactly what cleanup achieved and what the customer should
// do. One line, starting with the staging_volume_low token.
func checkpointVolumeLowMessage(low *checkpointVolumeLowError, cleanup checkpointCleanupOutcome) string {
	msg := fmt.Sprintf("%s: the checkpoint backup of VM %q was stopped because free space on %s (the volume holding its virtual disks) fell to %s, below the %s floor.",
		hypervStagingLowToken, low.VMName, low.Root, formatGiB(low.Free), formatGiB(low.Floor))
	return msg + checkpointGuardCleanupSentences(low.Root, cleanup)
}

// checkpointGuardCleanupSentences say, after a guard stop on volume root,
// exactly what cleanup achieved and what the customer should do. Each starts
// with a space.
func checkpointGuardCleanupSentences(root string, cleanup checkpointCleanupOutcome) string {
	switch {
	case cleanup.Deleted && cleanup.Merged:
		return fmt.Sprintf(" The backup checkpoint was deleted and its changes merged back into the VM's disks. Free up space on %s, or back this VM up with the export method.", root)
	case cleanup.Deleted:
		if why, ok := cleanup.mergeUnconfirmed(); ok {
			return fmt.Sprintf(" The backup checkpoint was deleted; the end of the merge could not be confirmed (%s); the agent keeps checking. Free up space on %s now.", why, root)
		}
		return fmt.Sprintf(" The backup checkpoint was deleted; Hyper-V is still merging its changes back into the VM's disks, which needs more space on %s. Free up space there now.", root)
	case cleanup.NotProvable && cleanup.DeleteErr != nil:
		return " " + checkpointNotDeletedNotice(cleanup)
	default:
		cause := "no error was reported"
		if cleanup.DeleteErr != nil {
			cause = firstMeaningfulLine(cleanup.DeleteErr.Error())
		}
		return fmt.Sprintf(" The backup checkpoint %q could not be deleted (%s); its disk keeps growing on %s until it is. The agent retries; you can also delete it in Hyper-V Manager.",
			cleanup.CheckpointName, cause, root)
	}
}
