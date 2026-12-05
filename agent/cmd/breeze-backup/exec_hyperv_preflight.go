package main

import (
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/volinfo"
)

// Seams over the Hyper-V PowerShell calls and the disk query, so the command
// handlers are testable off Windows.
var (
	exportHypervVM        = hyperv.ExportVM
	importHypervVM        = hyperv.ImportVM
	estimateHypervExport  = hyperv.EstimateExport
	// hypervImportTargetDir is the host's virtual machine path: a restore's
	// folder is created there and Import-VM -Copy writes the disks under it
	// (#13125 W06; it was the virtual hard disk path, which the import never
	// writes to).
	hypervImportTargetDir = hyperv.DefaultVirtualMachinePath
	hypervVolumeSpace     = volinfo.Space
	hypervIsSystemVolume  = volinfo.IsSystemVolume
	hypervVolumeKey       = stagingVolumeKey

	// The checkpoint restore's import runners (#13125 W06).
	importCheckpointTree   = hyperv.ImportCheckpointTree
	finishCheckpointImport = hyperv.FinishCheckpointImport
	removeImportedVM       = hyperv.RemoveImportedVM
	findVMsUnder           = hyperv.FindVMsUnder
)

// Headroom required on top of every estimate: the export's configuration
// files, filesystem slack, and not driving the volume to zero free bytes. On
// the system volume (where staging lands by default) the host itself needs
// room too, so it is larger there.
const (
	hypervHeadroomMinBytes       = int64(10) << 30
	hypervHeadroomPercent        = 10
	hypervSystemHeadroomMinBytes = int64(20) << 30
	hypervSystemHeadroomPercent  = 15
)

// hypervStagingLowToken starts every staging space refusal and abort, so the
// server classifies them as one failure category.
const hypervStagingLowToken = "staging_volume_low"

// hypervStagingDirPrefix is shared by the export ("breeze-hyperv-*") and
// restore ("breeze-hyperv-restore-*") staging dirs.
const hypervStagingDirPrefix = "breeze-hyperv-"

// hypervSpaceNeed is one write the operation will make: bytes into dir.
// staging marks the helper's own staging dir (as opposed to Import-VM's
// destination): only a staging volume is refused for being unreadable.
type hypervSpaceNeed struct {
	dir     string
	bytes   int64
	what    string
	staging bool
}

// hypervHeadroom is the free space a volume of total bytes must keep on top
// of the operation's needs: the larger of a fixed minimum and a percentage of
// the volume. An unknown total (0) leaves the minimum.
func hypervHeadroom(total int64, system bool) int64 {
	minBytes, percent := hypervHeadroomMinBytes, int64(hypervHeadroomPercent)
	if system {
		minBytes, percent = hypervSystemHeadroomMinBytes, hypervSystemHeadroomPercent
	}
	return max(minBytes, total/100*percent)
}

// volumeKey is the fallback grouping when a directory's volume cannot be
// resolved: its drive letter or UNC share, else the directory itself.
func volumeKey(dir string) string {
	if vol := filepath.VolumeName(dir); vol != "" {
		return strings.ToUpper(vol)
	}
	return filepath.Clean(dir)
}

// stagingVolumeKey groups directories that share a volume by the volume's
// root (a volume mounted as a folder is its own volume). Windows paths are
// case-insensitive, so the key is upper-cased there.
func stagingVolumeKey(dir string) string {
	root, err := volinfo.VolumeRoot(dir)
	if err != nil {
		return volumeKey(dir)
	}
	if runtime.GOOS == "windows" {
		return strings.ToUpper(root)
	}
	return root
}

func formatGiB(n int64) string {
	return fmt.Sprintf("%.1f GiB", float64(n)/float64(1<<30))
}

// hypervVolumeVerdict is the space check for one volume: what the operation
// writes there (Need, the What parts) against what it has (Free).
type hypervVolumeVerdict struct {
	Key, Root, Dir string
	What           []string
	Staging        bool
	Need, Headroom int64
	Free, Total    int64
	System         bool
	Readable       bool
	ReadErr        error
}

// Shortfall is how many more bytes the volume needs; zero or less fits.
func (v hypervVolumeVerdict) Shortfall() int64 {
	return v.Need + v.Headroom - v.Free
}

// evaluateHypervSpace sums the needs per volume and reads each volume once.
// A volume whose free space cannot be read is still judged system or not
// (fail safe: an undeterminable system volume counts as one).
func evaluateHypervSpace(needs []hypervSpaceNeed) []hypervVolumeVerdict {
	var order []string
	byKey := map[string]*hypervVolumeVerdict{}
	for _, need := range needs {
		key := hypervVolumeKey(need.dir)
		v, ok := byKey[key]
		if !ok {
			v = &hypervVolumeVerdict{Key: key, Dir: need.dir}
			byKey[key] = v
			order = append(order, key)
		}
		v.Need += need.bytes
		v.What = append(v.What, need.what)
		v.Staging = v.Staging || need.staging
	}
	verdicts := make([]hypervVolumeVerdict, 0, len(order))
	for _, key := range order {
		v := byKey[key]
		info, err := hypervVolumeSpace(v.Dir)
		if err != nil {
			v.Root, v.ReadErr = key, err
			v.System = hypervIsSystemVolume(key)
		} else {
			v.Root, v.Free, v.Total, v.Readable = info.Root, info.Free, info.Total, true
			v.System = hypervIsSystemVolume(info.Root)
		}
		v.Headroom = hypervHeadroom(v.Total, v.System)
		verdicts = append(verdicts, *v)
	}
	return verdicts
}

// checkHypervSpace refuses when a volume has less free space than its needs
// plus headroom. A volume whose free space cannot be read is skipped with a
// returned warning, unless it is the system volume holding staging: there an
// unchecked export can fill the host's own disk, so it is refused. remedy is
// the fix to name, with %s for the volume.
func checkHypervSpace(operation, remedy string, needs []hypervSpaceNeed) (warnings []string, err error) {
	for _, v := range evaluateHypervSpace(needs) {
		if !v.Readable {
			if v.System && v.Staging {
				return warnings, fmt.Errorf("%s: refusing %s: free space on the system volume %s cannot be read (%v). "+remedy,
					hypervStagingLowToken, operation, v.Root, v.ReadErr, v.Root)
			}
			msg := fmt.Sprintf("free-space preflight skipped for %s: cannot read free space: %v", v.Dir, v.ReadErr)
			slog.Warn("hyperv: "+msg, "operation", operation)
			warnings = append(warnings, msg)
			continue
		}
		if v.Shortfall() > 0 {
			return warnings, fmt.Errorf(
				"%s: not enough free space for %s: %s (volume %s) needs about %s (%s, plus %s headroom) but has only %s free. "+remedy,
				hypervStagingLowToken, operation, v.Dir, v.Root, formatGiB(v.Need+v.Headroom), strings.Join(v.What, " + "),
				formatGiB(v.Headroom), formatGiB(v.Free), v.Root)
		}
	}
	return warnings, nil
}

// refuseUnknownSizeOnSystemVolume is the error for an operation whose size
// cannot be read when stagingBase is on the system volume, or nil (with the
// skipped-preflight warning logged by the caller) elsewhere. remedy names the
// fix for the source that chose stagingBase.
func refuseUnknownSizeOnSystemVolume(operation, stagingBase string, sizeErr error, remedy hypervRemedy) error {
	v := evaluateHypervSpace([]hypervSpaceNeed{{dir: stagingBase, staging: true}})[0]
	if !v.System {
		return nil
	}
	return fmt.Errorf("%s: refusing %s: its size cannot be read (%v) and staging is on the system volume %s. %s",
		hypervStagingLowToken, operation, sizeErr, v.Root, remedy.otherVolume)
}

// preflightHypervExport refuses an export of estimate bytes that cannot fit in
// stagingBase. When the size could not be estimated (estimateErr) it refuses
// on the system volume and elsewhere lets the export run with a warning.
//
// A VM the estimate could not use — none or several with that name, or no
// virtual hard disk files — fails with its own message on every volume: it is
// a fact about the VM, not a space problem, and no staging setting fixes it.
func preflightHypervExport(vmName string, estimate int64, estimateErr error, stagingBase string, remedy hypervRemedy) ([]string, error) {
	operation := fmt.Sprintf("the Hyper-V export of VM %q", vmName)
	if estimateErr != nil {
		if isHypervVMFact(estimateErr) {
			return nil, hypervVMFactError(vmName, estimateErr)
		}
		slog.Warn("hyperv: cannot estimate export size", "vm", vmName, "error", estimateErr.Error())
		estimateErr = errors.New(firstMeaningfulLine(estimateErr.Error()))
		if err := refuseUnknownSizeOnSystemVolume(operation, stagingBase, estimateErr, remedy); err != nil {
			return nil, err
		}
		msg := fmt.Sprintf("free-space preflight skipped: cannot estimate the size of VM %q: %v", vmName, estimateErr)
		slog.Warn("hyperv: " + msg)
		return []string{msg}, nil
	}
	return checkHypervSpace(operation, remedy.space, []hypervSpaceNeed{{
		dir:     stagingBase,
		bytes:   estimate,
		what:    fmt.Sprintf("%s VM export", formatGiB(estimate)),
		staging: true,
	}})
}

// hypervVMFactError is the failure for a VM the estimate could not use.
func hypervVMFactError(vmName string, err error) error {
	return fmt.Errorf("cannot back up VM %q: %s", vmName, firstMeaningfulLine(err.Error()))
}

// isHypervVMFact reports whether an estimate failure is a fact about the VM
// (hyperv.ErrVMNotFound, ErrVMAmbiguous, ErrVMNoVirtualDisks) rather than a
// failure to measure it.
func isHypervVMFact(err error) bool {
	return errors.Is(err, hyperv.ErrVMNotFound) || errors.Is(err, hyperv.ErrVMAmbiguous) || errors.Is(err, hyperv.ErrVMNoVirtualDisks)
}

// firstMeaningfulLine reduces a PowerShell failure to one line: its first
// non-blank line, joined with the next one when it only introduces it
// ("...: exit status 1:"). PowerShell's position and category lines ("At
// line:", "+ ...") and a CLIXML header are skipped.
func firstMeaningfulLine(msg string) string {
	var kept []string
	for line := range strings.SplitSeq(msg, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#< CLIXML") || strings.HasPrefix(line, "At line:") ||
			strings.HasPrefix(line, "At ") && strings.Contains(line, " char:") || strings.HasPrefix(line, "+") {
			continue
		}
		kept = append(kept, line)
		if !strings.HasSuffix(line, ":") || len(kept) == 2 {
			break
		}
	}
	return strings.Join(kept, " ")
}

// hypervPassThroughWarning tells the customer which of the VM's disks the
// export leaves out, or is empty when there are none.
func hypervPassThroughWarning(vmName string, n int) string {
	switch {
	case n <= 0:
		return ""
	case n == 1:
		return fmt.Sprintf("VM %q has a pass-through disk, which a Hyper-V export does not copy: that disk is not in this backup", vmName)
	default:
		return fmt.Sprintf("VM %q has %d pass-through disks, which a Hyper-V export does not copy: those disks are not in this backup", vmName, n)
	}
}

// preflightHypervRestore refuses a restore whose download (into stagingBase)
// and Import-VM -Copy (into the host's virtual hard disk path) cannot both fit.
// When they share a volume, that volume needs two copies. Off the system
// volume it fails open, returning a warning for each check it could not make.
func preflightHypervRestore(manifest *hypervSnapshotManifest, stagingBase string, remedy hypervRemedy) ([]string, error) {
	if manifest == nil {
		return nil, nil
	}
	size := hypervManifestSize(manifest)
	operation := fmt.Sprintf("the Hyper-V restore of snapshot %q", manifest.ID)
	if size <= 0 {
		if err := refuseUnknownSizeOnSystemVolume(operation, stagingBase, errors.New("the snapshot records no size"), remedy); err != nil {
			return nil, err
		}
		msg := fmt.Sprintf("free-space preflight skipped: snapshot %q records no size", manifest.ID)
		slog.Warn("hyperv: " + msg)
		return []string{msg}, nil
	}
	needs := []hypervSpaceNeed{{
		dir:     stagingBase,
		bytes:   size,
		what:    fmt.Sprintf("%s download", formatGiB(size)),
		staging: true,
	}}
	var warnings []string
	importDir, err := hypervImportTargetDir()
	if err != nil {
		msg := fmt.Sprintf("free-space preflight skipped for the import destination: %v", err)
		slog.Warn("hyperv: " + msg)
		warnings = append(warnings, msg)
	} else {
		needs = append(needs, hypervSpaceNeed{
			dir:   importDir,
			bytes: size,
			what:  fmt.Sprintf("%s Import-VM copy", formatGiB(size)),
		})
	}
	spaceWarnings, err := checkHypervSpace(operation, remedy.space, needs)
	return append(warnings, spaceWarnings...), err
}

// hypervStagingAliveMarker is a file at the root of every live Hyper-V staging
// dir, touched every hypervStagingHeartbeatInterval while its owner runs. The
// directory's own mtime is no liveness signal: it freezes once Export-VM has
// created its subfolders, however long the copy then takes.
const hypervStagingAliveMarker = ".breeze-hyperv-alive"

const hypervStagingHeartbeatInterval = 5 * time.Minute

// hypervOrphanMinAge: a staging dir whose marker has not been touched for this
// long has no live owner (12 missed heartbeats).
const hypervOrphanMinAge = time.Hour

// hypervOrphanLegacyMinAge applies to a staging dir with no marker — written
// by a helper that predates it, which may still be running during an update.
// Only directories that old are treated as orphans.
const hypervOrphanLegacyMinAge = 24 * time.Hour

// startHypervStagingHeartbeat writes the liveness marker into dir now and
// refreshes it every interval until the returned stop func is called (safe to
// call more than once).
func startHypervStagingHeartbeat(dir string, interval time.Duration) (stop func()) {
	marker := filepath.Join(dir, hypervStagingAliveMarker)
	touch := func() {
		now := time.Now()
		if err := os.Chtimes(marker, now, now); err == nil {
			return
		}
		if err := os.WriteFile(marker, nil, 0o600); err != nil {
			slog.Warn("hyperv: cannot write staging liveness marker", "path", marker, "error", err.Error())
		}
	}
	touch()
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
			case <-ticker.C:
				touch()
			}
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			close(done)
			<-finished
		})
	}
}

// sweepOrphanedHypervStaging removes Breeze Hyper-V staging dirs left behind
// by a helper that was killed mid-export or mid-restore — its deferred cleanup
// never ran, and each one is the size of a VM. Only direct children of each
// base named breeze-hyperv-* are considered: one whose liveness marker is
// older than minAge, or, with no marker, whose own mtime is older than
// legacyMinAge. Returns how many were removed.
func sweepOrphanedHypervStaging(bases []string, minAge, legacyMinAge time.Duration) int {
	removed := 0
	seen := map[string]bool{}
	now := time.Now()
	for _, base := range bases {
		base = strings.TrimSpace(base)
		if base == "" {
			continue
		}
		base = filepath.Clean(base)
		if seen[base] {
			continue
		}
		seen[base] = true
		entries, err := os.ReadDir(base)
		if err != nil {
			if !os.IsNotExist(err) {
				slog.Warn("hyperv: cannot list staging base for orphan sweep", "dir", base, "error", err.Error())
			}
			continue
		}
		for _, entry := range entries {
			if !entry.IsDir() || !strings.HasPrefix(entry.Name(), hypervStagingDirPrefix) {
				continue
			}
			dir := filepath.Join(base, entry.Name())
			// A checkpoint restore's staging stays while the restore
			// journal pins it: a registered VM may still use its files.
			if hypervStagingDirPinned(dir) {
				continue
			}
			var lastAlive time.Time
			maxAge := minAge
			if info, err := os.Stat(filepath.Join(dir, hypervStagingAliveMarker)); err == nil {
				lastAlive = info.ModTime()
			} else if info, err := entry.Info(); err == nil {
				lastAlive = info.ModTime()
				maxAge = legacyMinAge
			} else {
				continue
			}
			if now.Sub(lastAlive) < maxAge {
				continue
			}
			if err := os.RemoveAll(dir); err != nil {
				slog.Warn("hyperv: failed to remove orphaned staging dir", "dir", dir, "error", err.Error())
				continue
			}
			slog.Info("hyperv: removed orphaned staging dir", "dir", dir, "lastAlive", lastAlive)
			removed++
		}
	}
	return removed
}

// hypervManifestSize is the snapshot's recorded size, or the sum of its
// files' sizes when the total is missing; 0 means unknown.
func hypervManifestSize(manifest *hypervSnapshotManifest) int64 {
	if manifest == nil {
		return 0
	}
	size := manifest.Size
	if size <= 0 {
		for _, f := range manifest.Files {
			size += f.Size
		}
	}
	return size
}
