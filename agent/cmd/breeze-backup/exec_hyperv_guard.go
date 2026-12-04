package main

// The live free-space guard for Hyper-V staging. The preflight cannot see
// other writers, and Export-VM allocates each virtual disk at full size the
// moment it starts (lab, 2026-12-03), so a volume that runs low mid-run is
// caught within one sample and the run is stopped before the host's disk is
// full.

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/backupipc"
)

// hypervStagingGuardInterval is how often the guard samples the staging
// volume.
var hypervStagingGuardInterval = 10 * time.Second

// The guard's floor: the larger of 5 GiB and 5% of the volume.
const (
	hypervGuardFloorMinBytes = int64(5) << 30
	hypervGuardFloorPercent  = 5
)

func hypervGuardFloor(total int64) int64 {
	return max(hypervGuardFloorMinBytes, total/100*hypervGuardFloorPercent)
}

// stagingVolumeLowError is the cause the guard cancels a run with.
type stagingVolumeLowError struct {
	Operation, Dir, Root string
	Free, Floor, Need    int64
	Remedy               string // the fix, already naming the volume
}

func (e *stagingVolumeLowError) Error() string {
	// Without an estimate the size clause is left out rather than guessed.
	staging := "staging in " + e.Dir
	if e.Need > 0 {
		staging += " needs about " + formatGiB(e.Need)
	}
	return fmt.Sprintf("%s: %s was stopped because free space on %s fell to %s, below the %s floor (%s). The partial copy was removed. ",
		hypervStagingLowToken, e.Operation, e.Root, formatGiB(e.Free), formatGiB(e.Floor), staging) + e.Remedy
}

// hypervExportRanOutOfSpace reports whether an export failed because the
// staging volume filled (Windows ERROR_DISK_FULL, 0x80070070). An export can
// fill the volume and fail between two guard samples, and VMMS then deletes
// its partial files, so free space read afterwards looks fine: the error
// text is the only evidence left.
func hypervExportRanOutOfSpace(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "not enough space on the disk") || strings.Contains(msg, "0x80070070")
}

// hypervExportOutOfSpaceMessage is the failure for such an export, carrying
// the staging_volume_low token, the volume and the fix (remedy, with %s for
// the volume).
func hypervExportOutOfSpaceMessage(operation, dir string, cause error, remedy string) string {
	root := dir
	if info, err := hypervVolumeSpace(dir); err == nil && info.Root != "" {
		root = info.Root
	}
	return fmt.Sprintf("%s: %s ran out of space on %s (staging in %s). The partial copy was removed. ",
		hypervStagingLowToken, operation, root, dir) +
		fmt.Sprintf(remedy, root) +
		" (" + hypervDiskFullLine(cause.Error()) + ")"
}

// hypervDiskFullLine picks the line of an export error that names the full
// disk; Export-VM leads with a generic "Failed to copy files during export."
func hypervDiskFullLine(msg string) string {
	for line := range strings.SplitSeq(msg, "\n") {
		if l := strings.ToLower(line); strings.Contains(l, "not enough space on the disk") || strings.Contains(l, "0x80070070") {
			return strings.TrimSpace(line)
		}
	}
	return firstMeaningfulLine(msg)
}

// watchStagingSpace samples the volume holding dir every
// hypervStagingGuardInterval and cancels the returned context with a
// *stagingVolumeLowError once its free space falls below hypervGuardFloor. A
// failed read is logged (once per distinct error) and never trips the guard.
// need is the operation's estimated size (0 = unknown); remedy is a format
// with %s for the volume. stop is idempotent and returns once sampling has
// ended.
func watchStagingSpace(parent context.Context, dir, operation string, need int64, remedy string) (ctx context.Context, stop func()) {
	ctx, cancel := context.WithCancelCause(parent)
	interval := hypervStagingGuardInterval
	done := make(chan struct{})
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		var lastErr string
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
			info, err := hypervVolumeSpace(dir)
			if err != nil {
				if msg := err.Error(); msg != lastErr {
					lastErr = msg
					slog.Warn("hyperv: staging free-space guard cannot read free space; still watching",
						"dir", dir, "operation", operation, "error", msg)
				}
				continue
			}
			floor := hypervGuardFloor(info.Total)
			if info.Free < floor {
				low := &stagingVolumeLowError{
					Operation: operation, Dir: dir, Root: info.Root,
					Free: info.Free, Floor: floor, Need: need,
					Remedy: fmt.Sprintf(remedy, info.Root),
				}
				slog.Error("hyperv: staging volume low, stopping", "dir", dir, "root", info.Root,
					"free", info.Free, "floor", floor, "operation", operation)
				cancel(low)
				return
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

// hypervStagingRemoveRetry: a just-stopped export can hold its files open
// for a moment, so removal is retried before it is left to the startup
// orphan sweep.
var hypervStagingRemoveRetry = struct {
	Attempts int
	Interval time.Duration
}{6, 5 * time.Second}

var removeAllFn = os.RemoveAll

// removeHypervStagingDir removes dir, retrying per hypervStagingRemoveRetry.
func removeHypervStagingDir(dir string) error {
	var err error
	for i := 0; i < hypervStagingRemoveRetry.Attempts; i++ {
		if i > 0 {
			time.Sleep(hypervStagingRemoveRetry.Interval)
		}
		if err = removeAllFn(dir); err == nil {
			return nil
		}
	}
	return fmt.Errorf("remove %s after %d attempts: %w", dir, hypervStagingRemoveRetry.Attempts, err)
}

// hypervStoppedResult maps a failure that follows a stop to the message that
// names why: the guard's *stagingVolumeLowError when it tripped, else
// stoppedMsg when the caller cancelled parent (backup_stop). ok is false when
// neither happened and the failure is the operation's own.
func hypervStoppedResult(parent, guardCtx context.Context, stoppedMsg string) (backupipc.BackupCommandResult, bool) {
	if low, ok := errors.AsType[*stagingVolumeLowError](context.Cause(guardCtx)); ok {
		return fail(low.Error()), true
	}
	if parent.Err() != nil {
		return fail(stoppedMsg), true
	}
	return backupipc.BackupCommandResult{}, false
}

// hypervLeftBehindNotice is the plain-words notice of what a failed export
// left behind (a VM still Saved, an export job still running), or "" when
// err carries none. Every failure of a run reports it, not only a stop.
func hypervLeftBehindNotice(err error) string {
	if left, ok := errors.AsType[*hyperv.ExportLeftBehind](err); ok {
		return left.Notice()
	}
	return ""
}

// appendHypervNotice adds notice (whole sentences) to msg as further
// sentences on the same line, so the failure keeps its category. An empty
// notice leaves msg as it is.
func appendHypervNotice(msg, notice string) string {
	if notice == "" {
		return msg
	}
	if !strings.HasSuffix(msg, ".") {
		msg += "."
	}
	return msg + " " + notice
}

// finishHypervStaging runs stops (the guard, the heartbeat) and then removes
// the staging directory. A directory that cannot be removed is logged with
// the error and, on a failed result, named in a note on the same line; the
// startup orphan sweep removes it later.
//
// The note never quotes the removal error: the server classifies the whole
// line, and the error's own words ("being used by another process", "Access
// is denied") would turn a stop or an export failure into a file-access one.
func finishHypervStaging(res *backupipc.BackupCommandResult, dir string, stops ...func()) {
	for _, stop := range stops {
		stop()
	}
	if err := removeHypervStagingDir(dir); err != nil {
		slog.Warn("failed to clean up Hyper-V staging dir", "dir", dir, "error", err.Error())
		if !res.Success {
			res.Stderr += fmt.Sprintf(" (The staging directory %s could not be removed yet; the agent removes it when its backup component next starts.)", dir)
		}
	}
}
