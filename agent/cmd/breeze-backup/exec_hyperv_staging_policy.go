package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"

	"github.com/breeze-rmm/agent/internal/config"
)

// Policy staging location (#13125 W03). A backup policy can set where the
// Hyper-V host stages its copy of a VM; it arrives as stagingDir on
// hyperv_backup and hyperv_restore and wins over agent.yaml's
// backup_staging_dir and the W02 default. The operator chose it, so a
// location that cannot be used or fails the space preflight refuses the run;
// it is never relocated.
//
// The directory is created private to SYSTEM and Administrators when it is
// missing, like the W02 default directories. An existing directory must
// already be private, and must not be a link or reparse point; otherwise the
// run is refused and the folder is left as it is (it may not be ours, so it is
// never re-permissioned). The same holds for every folder between the drive
// root and it: Windows lets an account that can modify a folder rename its
// children, so a private staging folder under a folder others can modify can
// be swapped for theirs, or a junction, after the check. A location directly
// under the drive root has no such folder and needs nothing more; a missing
// path is created one private level at a time. The helper runs as SYSTEM: Export-VM (the Virtual
// Machine Management Service) writes the VM's disks there and the orphan
// sweeps delete whole trees there, so a folder other accounts can write to
// would expose the exported disks and let a user swap a staging directory for
// a junction between the check and the write or the delete.

// hypervRemedy is the fix a staging failure names. space has %s for the
// volume; otherVolume is for a run that must stage off the system volume.
type hypervRemedy struct {
	space       string
	otherVolume string
}

var (
	hypervRemedyPolicy = hypervRemedy{
		space:       "Free up space on %s, or change the Staging location on this device's backup policy to a directory on a volume with more room",
		otherVolume: "Change the Staging location on this device's backup policy to a directory on another volume",
	}
	hypervRemedyDefault = hypervRemedy{
		space:       "Free up space on %s, or set a Staging location on this device's backup policy (or backup_staging_dir in agent.yaml) to a directory on a volume with more room",
		otherVolume: "Set a Staging location on this device's backup policy (or backup_staging_dir in agent.yaml) to a directory on another volume",
	}
)

// remedy is the fix to name for a run whose staging location came from s: a
// policy location names only the policy; agent.yaml and default runs name the
// policy first and agent.yaml second.
func (s hypervStagingSource) remedy() hypervRemedy {
	if s == hypervStagingSourcePolicy {
		return hypervRemedyPolicy
	}
	return hypervRemedyDefault
}

// hypervPolicyStagingFix ends every policy-location configuration failure.
const hypervPolicyStagingFix = "Change the Staging location on this device's backup policy"

// hypervStagingDirMaxLen matches HYPERV_STAGING_DIR_MAX_LENGTH in
// @breeze/shared (packages/shared/src/validators/backupTargets.ts).
const hypervStagingDirMaxLen = 260

// validateWindowsStagingDir applies the console's rules for a staging
// location (isValidHypervStagingDir in @breeze/shared): a local drive-letter
// path ("D:\..."), at most 260 characters, no UNC or device path, no "/", no
// control characters, none of < > " | ? *, no second ":", and no "." or ".."
// segment. Pure string checks, so they are tested on every OS.
func validateWindowsStagingDir(dir string) error {
	switch {
	case dir == "":
		return errors.New("it is empty")
	case len([]rune(dir)) > hypervStagingDirMaxLen:
		return fmt.Errorf("it is longer than %d characters", hypervStagingDirMaxLen)
	case len(dir) < 3 || !isASCIILetter(dir[0]) || dir[1] != ':' || dir[2] != '\\':
		return errors.New(`it is not a local path such as D:\BackupStaging`)
	case strings.IndexByte(dir[2:], ':') >= 0:
		return errors.New(`it contains ":" after the drive letter`)
	}
	for _, r := range dir {
		if r < 0x20 || r == 0x7f || strings.ContainsRune(`<>"|?*/`, r) {
			return fmt.Errorf("it contains the character %q", r)
		}
	}
	for seg := range strings.SplitSeq(dir[3:], `\`) {
		if seg == "." || seg == ".." {
			return fmt.Errorf("it contains a %q segment", seg)
		}
	}
	return nil
}

func isASCIILetter(c byte) bool { return c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' }

// validateConfiguredStagingDir is validateWindowsStagingDir on Windows. Hyper-V
// never runs elsewhere; there an absolute path is enough, which lets tests use
// temp directories.
func validateConfiguredStagingDir(dir string) error {
	if runtime.GOOS == "windows" {
		return validateWindowsStagingDir(dir)
	}
	if !filepath.IsAbs(dir) {
		return errors.New("it is not an absolute path")
	}
	return nil
}

// hypervStagingRootOf is the drive root holding dir ("D:\"), or "" when the
// path names no drive (off Windows). Seam for tests.
var hypervStagingRootOf = func(dir string) string {
	v := filepath.VolumeName(dir)
	if v == "" {
		return ""
	}
	return hypervVolumeRootDir(v)
}

// hypervLstat inspects policy staging paths. Seam for tests.
var hypervLstat = os.Lstat

// preparePolicyStagingDir checks a policy staging location and creates it,
// private, when it is missing. Every failure is a configuration problem the
// operator fixes on the policy; none carries the staging_volume_low token.
func preparePolicyStagingDir(dir string) error {
	if err := validateConfiguredStagingDir(dir); err != nil {
		return fmt.Errorf("invalid Hyper-V staging location \"%s\" on this device's backup policy: %v. %s to a local path such as D:\\BackupStaging",
			dir, err, hypervPolicyStagingFix)
	}
	if root := hypervStagingRootOf(dir); root != "" && !hypervIsFixedDrive(root) {
		return fmt.Errorf("the Hyper-V staging location \"%s\" on this device's backup policy is not on a local fixed drive of this host (%s is missing, removable or a network drive). %s to a directory on a local fixed drive",
			dir, root, hypervPolicyStagingFix)
	}
	levels := hypervPolicyStagingLevels(dir)
	for i, level := range levels {
		info, err := hypervLstat(level)
		if os.IsNotExist(err) {
			// This level and every one below it are missing: create each
			// private, top down, so no folder on the path is ever open.
			for _, missing := range levels[i:] {
				if err := hypervEnsurePrivateDir(missing); err != nil {
					return fmt.Errorf("cannot use the Hyper-V staging location \"%s\" on this device's backup policy: it does not exist and could not be created (%v). %s, or create the folder on this host",
						dir, err, hypervPolicyStagingFix)
				}
			}
			slog.Info("hyperv: created the policy staging location", "dir", dir)
			return nil
		}
		if err != nil {
			return fmt.Errorf("cannot use the Hyper-V staging location \"%s\" on this device's backup policy: %v. %s",
				dir, err, hypervPolicyStagingFix)
		}
		if err := checkPolicyStagingLevel(dir, level, i == len(levels)-1, info); err != nil {
			return err
		}
	}
	return nil
}

// hypervPolicyStagingParentFix ends a refusal caused by a folder above the
// staging location.
const hypervPolicyStagingParentFix = "Change the Staging location on this device's backup policy to a folder directly under the drive root, or to one whose parent folders are restricted to SYSTEM and Administrators"

// hypervPolicyStagingLevels are the folders from the first one below the drive
// root down to dir itself, top down. With no drive root (off Windows, where
// Hyper-V never runs) it is dir alone.
func hypervPolicyStagingLevels(dir string) []string {
	root := hypervStagingRootOf(dir)
	if root == "" {
		return []string{dir}
	}
	rel, err := filepath.Rel(root, dir)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return []string{dir}
	}
	levels := make([]string, 0, strings.Count(rel, string(filepath.Separator))+1)
	cur := root
	for part := range strings.SplitSeq(rel, string(filepath.Separator)) {
		cur = filepath.Join(cur, part)
		levels = append(levels, cur)
	}
	return levels
}

// checkPolicyStagingLevel refuses an existing folder on the path to the policy
// staging location dir that is a link, not a folder, or not private to SYSTEM
// and Administrators. leaf marks dir itself.
func checkPolicyStagingLevel(dir, level string, leaf bool, info os.FileInfo) error {
	if leaf {
		if info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
			return fmt.Errorf("cannot use the Hyper-V staging location \"%s\" on this device's backup policy: it is a link or reparse point. %s, or replace the link with a folder",
				dir, hypervPolicyStagingFix)
		}
		if !info.IsDir() {
			return fmt.Errorf("cannot use the Hyper-V staging location \"%s\" on this device's backup policy: it is not a folder. %s",
				dir, hypervPolicyStagingFix)
		}
		if err := hypervCheckPrivateDir(level); err != nil {
			return fmt.Errorf("cannot use the Hyper-V staging location \"%s\" on this device's backup policy: the folder already exists and is not private to SYSTEM and Administrators (%v). %s to a folder that does not exist yet (the agent creates it private), or restrict this folder to SYSTEM and Administrators",
				dir, err, hypervPolicyStagingFix)
		}
		return nil
	}
	if info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
		return fmt.Errorf("cannot use the Hyper-V staging location \"%s\" on this device's backup policy: the folder above it, \"%s\", is a link or reparse point. %s",
			dir, level, hypervPolicyStagingParentFix)
	}
	if !info.IsDir() {
		return fmt.Errorf("cannot use the Hyper-V staging location \"%s\" on this device's backup policy: the folder above it, \"%s\", is not a folder. %s",
			dir, level, hypervPolicyStagingParentFix)
	}
	if err := hypervCheckPrivateDir(level); err != nil {
		return fmt.Errorf("cannot use the Hyper-V staging location \"%s\" on this device's backup policy: the folder above it, \"%s\", is not private to SYSTEM and Administrators (%v), so another account could replace the staging folder. %s",
			dir, level, err, hypervPolicyStagingParentFix)
	}
	return nil
}

// ── Remembered policy directories ────────────────────────────────────────────
//
// The startup orphan sweep (hypervSweepBases) knows agent.yaml's directory and
// the default ones; a policy directory is only known at run time. Each one a
// run uses is remembered in the helper's data directory, so a helper killed
// mid-export has its staging there reclaimed at the next start.

// hypervPolicyStagingRememberMax bounds the list: the most recent are kept.
const hypervPolicyStagingRememberMax = 8

// hypervPolicyStagingStatePath is the file the list lives in. Seam for tests.
var hypervPolicyStagingStatePath = func() string {
	return filepath.Join(config.GetDataDir(), "backup", "hyperv-policy-staging-dirs.json")
}

var hypervPolicyStagingMu sync.Mutex

// errHypervPolicyStagingStateMalformed marks a state file that is not a JSON
// list of paths.
var errHypervPolicyStagingStateMalformed = errors.New("malformed list of remembered policy staging locations")

// readHypervPolicyStagingState is the remembered list, oldest first. A missing
// file is an empty list.
func readHypervPolicyStagingState() ([]string, error) {
	data, err := os.ReadFile(hypervPolicyStagingStatePath())
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var dirs []string
	if err := json.Unmarshal(data, &dirs); err != nil {
		return nil, fmt.Errorf("%w: %v", errHypervPolicyStagingStateMalformed, err)
	}
	return dirs, nil
}

// rememberedHypervPolicyStagingDirs is the remembered list, oldest first. An
// unreadable or malformed file is logged and read as empty.
func rememberedHypervPolicyStagingDirs() []string {
	dirs, err := readHypervPolicyStagingState()
	if err != nil {
		slog.Warn("hyperv: cannot read the remembered policy staging locations", "error", err.Error())
	}
	return dirs
}

// rememberHypervPolicyStagingDir adds dir as the most recent entry. A failure
// to write is logged and does not fail the run: only the next startup sweep
// is affected, and each run sweeps its own policy directory first.
func rememberHypervPolicyStagingDir(dir string) {
	hypervPolicyStagingMu.Lock()
	defer hypervPolicyStagingMu.Unlock()
	dirs, err := readHypervPolicyStagingState()
	switch {
	case errors.Is(err, errHypervPolicyStagingStateMalformed):
		// Set it aside rather than overwrite it: the locations it named may
		// still hold orphans, and the next startup sweep will not know them.
		aside := hypervPolicyStagingStatePath() + ".corrupt"
		slog.Warn("hyperv: setting aside a malformed list of remembered policy staging locations; orphans in the locations it named are no longer swept at startup",
			"file", aside, "error", err.Error())
		if rerr := os.Rename(hypervPolicyStagingStatePath(), aside); rerr != nil {
			slog.Warn("hyperv: cannot set the malformed list aside; leaving it in place", "error", rerr.Error())
			return
		}
	case err != nil:
		// Unreadable but maybe intact: never overwrite it.
		slog.Warn("hyperv: cannot remember the policy staging location for the startup sweep", "dir", dir, "error", err.Error())
		return
	}
	dirs = slices.DeleteFunc(dirs, func(d string) bool { return d == dir })
	dirs = append(dirs, dir)
	if len(dirs) > hypervPolicyStagingRememberMax {
		evicted := dirs[:len(dirs)-hypervPolicyStagingRememberMax]
		slog.Info("hyperv: no longer sweeping older policy staging locations at startup", "dirs", strings.Join(evicted, "; "))
		dirs = dirs[len(dirs)-hypervPolicyStagingRememberMax:]
	}
	if err := writeHypervPolicyStagingState(dirs); err != nil {
		slog.Warn("hyperv: cannot remember the policy staging location for the startup sweep", "dir", dir, "error", err.Error())
	}
}

func writeHypervPolicyStagingState(dirs []string) error {
	path := hypervPolicyStagingStatePath()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, err := json.Marshal(dirs)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".hyperv-policy-staging-*.tmp")
	if err != nil {
		return err
	}
	_, werr := tmp.Write(data)
	cerr := tmp.Close()
	if werr == nil {
		werr = cerr
	}
	if werr == nil {
		werr = os.Rename(tmp.Name(), path)
	}
	if werr != nil {
		_ = os.Remove(tmp.Name())
	}
	return werr
}

// hypervSweepablePolicyDirs are the remembered policy directories the startup
// sweep may enter. The list is a file on disk, so each entry goes through the
// checks preparePolicyStagingDir applies before any filesystem call is made on
// it: a local drive-letter path (never a share, which SYSTEM would contact), on
// a local fixed drive, then every folder from below the drive root down to it
// a real folder private to SYSTEM and Administrators. An entry that fails is
// skipped with a warning (a missing one silently): the sweep runs as SYSTEM and
// removes whole trees.
func hypervSweepablePolicyDirs() []string {
	var out []string
	for _, dir := range rememberedHypervPolicyStagingDirs() {
		if err := hypervSweepablePolicyDir(dir); err != nil {
			if !os.IsNotExist(err) {
				slog.Warn("hyperv: orphan sweep skips a remembered policy staging location", "dir", dir, "error", err.Error())
			}
			continue
		}
		out = append(out, dir)
	}
	return out
}

// hypervSweepablePolicyDir is nil when the startup sweep may enter dir. A
// missing folder returns an os.IsNotExist error.
func hypervSweepablePolicyDir(dir string) error {
	if err := validateConfiguredStagingDir(dir); err != nil {
		return fmt.Errorf("not a local staging path: %v", err)
	}
	if root := hypervStagingRootOf(dir); root != "" && !hypervIsFixedDrive(root) {
		return fmt.Errorf("%s is not a local fixed drive", root)
	}
	levels := hypervPolicyStagingLevels(dir)
	for i, level := range levels {
		info, err := hypervLstat(level)
		if err != nil {
			return err
		}
		if err := checkPolicyStagingLevel(dir, level, i == len(levels)-1, info); err != nil {
			return err
		}
	}
	return nil
}
