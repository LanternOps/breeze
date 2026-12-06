package main

import (
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/securefs"
	"github.com/breeze-rmm/agent/internal/volinfo"
)

// Default Hyper-V staging location (#13125 W02). When agent.yaml sets no
// backup_staging_dir, the helper picks a volume per VM instead of the OS temp
// dir (on the system drive): the volume holding the VM's virtual disks, then
// the non-system volume with the most free space, then the system volume —
// the first of those that passes the W01 space preflight. A configured
// directory is always used as is and never relocated.

// hypervStagingSource says where a run's staging location came from; it is
// recorded in the backup's metadata.
type hypervStagingSource string

const (
	hypervStagingSourceAgentYAML hypervStagingSource = "agent_yaml"
	hypervStagingSourceDefault   hypervStagingSource = "default"
	// hypervStagingSourcePolicy: the device's backup policy set it (#13125
	// W03, exec_hyperv_staging_policy.go).
	hypervStagingSourcePolicy hypervStagingSource = "policy"
)

// Seams over the volume enumeration, for tests.
var (
	hypervFixedVolumes = volinfo.FixedMounts
	hypervIsFixedDrive = volinfo.IsFixedDrive
)

// hypervStagingNeed is what one operation stages, for choosing a location.
type hypervStagingNeed struct {
	// Operation names the operation in messages ("the Hyper-V export of VM
	// \"x\"").
	Operation string
	// What labels the staged bytes ("VM export", "download").
	What string
	// Bytes is the size to stage; BytesErr is set when it is unknown.
	Bytes    int64
	BytesErr error
	// PreferredPaths are the VM's current virtual disk files: the volumes
	// holding them are tried first. Empty for a restore.
	PreferredPaths []string
	// Extra are the operation's other writes (a restore's Import-VM copy). A
	// candidate on the same volume must hold them too.
	Extra []hypervSpaceNeed
}

// hypervStagingCandidate is one fixed volume judged as a staging location.
type hypervStagingCandidate struct {
	Root, Dir string
	System    bool
	Preferred bool
	Verdict   hypervVolumeVerdict
}

// hypervStagingChoice is where a run stages and why.
type hypervStagingChoice struct {
	Base     string
	Source   hypervStagingSource
	Warnings []string
	// system is set when a default Base is on the system volume.
	system bool
}

// hypervVolumeRootDir turns a bare drive ("D:", as the partition list names
// it) into its root ("D:\"): filepath.Join("D:", "x") is the drive-relative
// "D:x", not a path under the root.
func hypervVolumeRootDir(root string) string {
	if root != "" && filepath.VolumeName(root) == root {
		return root + string(filepath.Separator)
	}
	return root
}

// hypervDefaultStagingDir is the staging directory on a volume:
// ProgramData\Breeze\backup-staging on the system volume (beside the agent's
// own data), Breeze\backup-staging at the root of any other.
func hypervDefaultStagingDir(root string, system bool) string {
	root = hypervVolumeRootDir(root)
	if system {
		return filepath.Join(root, "ProgramData", "Breeze", "backup-staging")
	}
	return filepath.Join(root, "Breeze", "backup-staging")
}

// hypervStagingCandidateVolumes lists the fixed volumes: their roots and
// whether each is the system volume.
func hypervStagingCandidateVolumes() ([]hypervStagingCandidate, error) {
	mounts, err := hypervFixedVolumes()
	if err != nil {
		return nil, fmt.Errorf("cannot list this host's volumes: %w", err)
	}
	var out []hypervStagingCandidate
	for _, mount := range mounts {
		if !hypervIsFixedDrive(mount) {
			continue
		}
		root := hypervVolumeRootDir(mount)
		system := hypervIsSystemVolume(root)
		out = append(out, hypervStagingCandidate{Root: root, Dir: hypervDefaultStagingDir(root, system), System: system})
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("found no local fixed volume on this host")
	}
	return out, nil
}

// evaluateHypervStagingCandidates judges every fixed volume as a staging
// location for need. A candidate's verdict is for its own volume, counting any
// Extra write that lands on the same volume. It errs only when no volume can
// be listed.
func evaluateHypervStagingCandidates(need hypervStagingNeed) ([]hypervStagingCandidate, error) {
	cands, err := hypervStagingCandidateVolumes()
	if err != nil {
		return nil, err
	}
	preferred := map[string]bool{}
	for _, p := range need.PreferredPaths {
		preferred[hypervVolumeKey(p)] = true
	}
	for i := range cands {
		c := &cands[i]
		needs := append([]hypervSpaceNeed{{
			dir:     c.Dir,
			bytes:   need.Bytes,
			what:    fmt.Sprintf("%s %s", formatGiB(need.Bytes), need.What),
			staging: true,
		}}, need.Extra...)
		// The staging need comes first, so the first verdict is this
		// candidate's own volume.
		c.Verdict = evaluateHypervSpace(needs)[0]
		c.Preferred = preferred[c.Verdict.Key]
	}
	return cands, nil
}

// hypervStagingTier orders candidates: the VM's own data volumes, then other
// data volumes, then the system volume. The system volume is last even when
// it holds the VM's disks: keeping a full copy of a VM off the system drive
// is the point of the default.
func hypervStagingTier(c hypervStagingCandidate) int {
	switch {
	case c.System:
		return 2
	case c.Preferred:
		return 0
	default:
		return 1
	}
}

// rankHypervStagingCandidates keeps the candidates that fit and orders them by
// preference, most free space first within a tier.
func rankHypervStagingCandidates(cands []hypervStagingCandidate) []hypervStagingCandidate {
	fits := make([]hypervStagingCandidate, 0, len(cands))
	for _, c := range cands {
		if c.Verdict.Readable && c.Verdict.Shortfall() <= 0 {
			fits = append(fits, c)
		}
	}
	sortHypervStagingCandidates(fits)
	return fits
}

func sortHypervStagingCandidates(cands []hypervStagingCandidate) {
	sort.SliceStable(cands, func(i, j int) bool {
		if ti, tj := hypervStagingTier(cands[i]), hypervStagingTier(cands[j]); ti != tj {
			return ti < tj
		}
		return cands[i].Verdict.Free > cands[j].Verdict.Free
	})
}

// chooseDefaultHypervStaging picks the staging location for need when nothing
// configures one, or refuses with every volume's shortfall.
func chooseDefaultHypervStaging(need hypervStagingNeed) (hypervStagingChoice, error) {
	order, err := defaultHypervStagingOrder(need)
	if err != nil {
		return hypervStagingChoice{}, err
	}
	return order[0], nil
}

// defaultHypervStagingOrder is every usable default location for need, best
// first (never empty), or the refusal when none qualifies. Later entries are
// the fallbacks when an earlier directory cannot be created.
func defaultHypervStagingOrder(need hypervStagingNeed) ([]hypervStagingChoice, error) {
	var warnings []string
	if len(need.Extra) > 0 && need.BytesErr == nil {
		// A write that does not fit on its own volume fails whichever volume
		// staging picks: name that volume, not every candidate.
		w, err := checkHypervSpace(need.Operation, hypervRemedyDefault.space, need.Extra)
		if err != nil {
			return nil, err
		}
		warnings = append(warnings, w...)
	}
	cands, err := evaluateHypervStagingCandidates(need)
	if err != nil {
		return nil, err
	}
	if need.BytesErr != nil {
		return hypervStagingOrderWithoutSize(need, cands)
	}
	if ranked := rankHypervStagingCandidates(cands); len(ranked) > 0 {
		order := make([]hypervStagingChoice, 0, len(ranked))
		for _, c := range ranked {
			order = append(order, hypervStagingChoice{Base: c.Dir, Source: hypervStagingSourceDefault, Warnings: warnings, system: c.System})
		}
		return order, nil
	}
	parts := make([]string, 0, len(cands))
	for _, c := range cands {
		if !c.Verdict.Readable {
			parts = append(parts, c.Root+" free space cannot be read")
			continue
		}
		parts = append(parts, fmt.Sprintf("%s needs %s more", c.Root, formatGiB(c.Verdict.Shortfall())))
	}
	return nil, fmt.Errorf(
		"%s: no volume on this host can stage %s (about %s): %s. "+
			"Free up space on one of them, or set a Staging location on this device's backup policy (or backup_staging_dir in agent.yaml) to a directory on a volume with more room",
		hypervStagingLowToken, need.Operation, formatGiB(need.Bytes), strings.Join(parts, "; "))
}

// hypervStagingOrderWithoutSize orders locations when the size is unknown, so
// nothing can be checked for fit: never the system volume (an unchecked export
// there can fill the host's own disk); the VM's own volume, then the data
// volume with the most free space. The live guard still watches the run.
func hypervStagingOrderWithoutSize(need hypervStagingNeed, cands []hypervStagingCandidate) ([]hypervStagingChoice, error) {
	var data []hypervStagingCandidate
	var systemDir string
	for _, c := range cands {
		if c.System {
			systemDir = c.Dir
			continue
		}
		data = append(data, c)
	}
	if len(data) == 0 {
		if err := refuseUnknownSizeOnSystemVolume(need.Operation, systemDir, need.BytesErr, hypervRemedyDefault); err != nil {
			return nil, err
		}
		return nil, fmt.Errorf("%s: refusing %s: its size cannot be read (%v) and this host has no data volume to stage it on",
			hypervStagingLowToken, need.Operation, need.BytesErr)
	}
	sortHypervStagingCandidates(data)
	order := make([]hypervStagingChoice, 0, len(data))
	for _, c := range data {
		msg := fmt.Sprintf("staging location chosen without a size estimate (%v): %s", need.BytesErr, c.Dir)
		order = append(order, hypervStagingChoice{Base: c.Dir, Source: hypervStagingSourceDefault, Warnings: []string{msg}, system: c.System})
	}
	return order, nil
}

// ensureHypervStagingDir creates a default staging directory private to
// SYSTEM and Administrators (seam for tests).
var ensureHypervStagingDir = ensureHypervDefaultStagingDir

// Seams over securefs for ensureHypervDefaultStagingDir's tests.
var (
	hypervEnsurePrivateDir = securefs.EnsurePrivateDir
	hypervCheckPrivateDir  = securefs.CheckPrivateDir
)

// ensureHypervDefaultStagingDir creates dir (a hypervDefaultStagingDir) as a
// private directory: SYSTEM and Administrators only, inheritance off, no
// junction or link anywhere in its path. Export-VM is performed by the Virtual
// Machine Management Service, which runs as SYSTEM, so it can write there;
// local users cannot read the exported disks.
//
// On a data volume the Breeze folder above it is made private too when the
// helper creates it, and must already be private when it exists: a folder a
// user created or can rename would let that user swap the staging directory
// for a junction between this check and Export-VM. An existing folder is
// never re-permissioned — it may not be ours.
func ensureHypervDefaultStagingDir(dir string, system bool) error {
	if !system {
		parent := filepath.Dir(dir)
		if _, err := os.Lstat(parent); err == nil {
			if err := hypervCheckPrivateDir(parent); err != nil {
				return fmt.Errorf("%s already exists and is not private to SYSTEM and Administrators (%v): "+
					"remove or rename it, or set backup_staging_dir in agent.yaml", parent, err)
			}
		} else if !os.IsNotExist(err) {
			return fmt.Errorf("cannot inspect %s: %w", parent, err)
		} else if err := hypervEnsurePrivateDir(parent); err != nil {
			return fmt.Errorf("cannot create %s: %w", parent, err)
		}
	}
	if err := hypervEnsurePrivateDir(dir); err != nil {
		return fmt.Errorf("cannot create %s: %w", dir, err)
	}
	return nil
}

// configuredHypervStagingDir is agent.yaml's backup_staging_dir, or "".
func configuredHypervStagingDir(mgr *backup.BackupManager) string {
	if mgr == nil {
		return ""
	}
	return strings.TrimSpace(mgr.GetStagingDir())
}

// resolveHypervStaging decides where a run stages. A policy staging location
// (policyDir, from the command payload) wins: it is checked, created private
// when missing, swept of orphans and preflighted, and a failure refuses the
// run, never falling through. Next a configured backup_staging_dir is used as
// is after preflight (W01's check and refusal, unchanged). Otherwise
// buildNeed describes the run, a default location is chosen for it and
// created private, and buildNeed's warnings are kept. When the host's volumes
// cannot be listed it stages in the OS temp dir with preflight, as before W02,
// and says so. preflight is given the remedy for the source it checks.
func resolveHypervStaging(policyDir string, mgr *backup.BackupManager, preflight func(base string, remedy hypervRemedy) ([]string, error), buildNeed func() (hypervStagingNeed, []string)) (hypervStagingChoice, error) {
	if dir := strings.TrimSpace(policyDir); dir != "" {
		if err := preparePolicyStagingDir(dir); err != nil {
			return hypervStagingChoice{}, err
		}
		rememberHypervPolicyStagingDir(dir)
		// The startup sweep may not know this directory yet: reclaim what a
		// killed run left here before measuring its free space.
		if n := sweepOrphanedHypervStaging([]string{dir}, hypervOrphanMinAge, hypervOrphanLegacyMinAge); n > 0 {
			slog.Info("hyperv: removed orphaned staging dirs from the policy staging location", "dir", dir, "count", n)
		}
		warnings, err := preflight(dir, hypervStagingSourcePolicy.remedy())
		if err != nil {
			return hypervStagingChoice{}, err
		}
		return hypervStagingChoice{Base: dir, Source: hypervStagingSourcePolicy, Warnings: warnings}, nil
	}
	if dir := configuredHypervStagingDir(mgr); dir != "" {
		warnings, err := preflight(dir, hypervStagingSourceAgentYAML.remedy())
		if err != nil {
			return hypervStagingChoice{}, err
		}
		return hypervStagingChoice{Base: dir, Source: hypervStagingSourceAgentYAML, Warnings: warnings}, nil
	}
	if _, err := hypervStagingCandidateVolumes(); err != nil {
		tmp := os.TempDir()
		msg := fmt.Sprintf("staging in the temp folder %s: %v", tmp, err)
		slog.Warn("hyperv: " + msg)
		warnings, perr := preflight(tmp, hypervStagingSourceDefault.remedy())
		if perr != nil {
			return hypervStagingChoice{}, perr
		}
		return hypervStagingChoice{Base: tmp, Source: hypervStagingSourceDefault, Warnings: append([]string{msg}, warnings...)}, nil
	}
	need, needWarnings := buildNeed()
	order, err := defaultHypervStagingOrder(need)
	if err != nil {
		return hypervStagingChoice{}, err
	}
	// A directory that cannot be created private (a read-only volume, or a
	// Breeze folder someone else made) is skipped for the next location
	// that qualifies, and the run says so.
	var skipped []string
	for _, choice := range order {
		if err := ensureHypervStagingDir(choice.Base, choice.system); err != nil {
			skipped = append(skipped, fmt.Sprintf("staging directory %s could not be used: %v", choice.Base, err))
			continue
		}
		slog.Info("hyperv: staging location chosen", "operation", need.Operation, "dir", choice.Base)
		choice.Warnings = append(append(needWarnings, skipped...), choice.Warnings...)
		for _, w := range choice.Warnings {
			slog.Warn("hyperv: " + w)
		}
		return choice, nil
	}
	return hypervStagingChoice{}, fmt.Errorf("cannot prepare a Hyper-V staging directory for %s: %s. Set a Staging location on this device's backup policy (or backup_staging_dir in agent.yaml) to a directory the backup can use",
		need.Operation, strings.Join(skipped, "; "))
}

// resolveHypervExportStaging is resolveHypervStaging for a backup. A VM the
// estimate could not use fails with its own message before any location is
// considered: it is a fact about the VM, not a space problem.
func resolveHypervExportStaging(policyDir string, mgr *backup.BackupManager, vmName string, est hyperv.ExportEstimate, estErr error) (hypervStagingChoice, error) {
	if estErr != nil && isHypervVMFact(estErr) {
		return hypervStagingChoice{}, hypervVMFactError(vmName, estErr)
	}
	return resolveHypervStaging(policyDir, mgr,
		func(base string, remedy hypervRemedy) ([]string, error) {
			return preflightHypervExport(vmName, est.Bytes, estErr, base, remedy)
		},
		func() (hypervStagingNeed, []string) {
			need := hypervStagingNeed{
				Operation:      fmt.Sprintf("the Hyper-V export of VM %q", vmName),
				What:           "VM export",
				Bytes:          est.Bytes,
				PreferredPaths: est.VHDPaths,
			}
			if estErr != nil {
				slog.Warn("hyperv: cannot estimate export size", "vm", vmName, "error", estErr.Error())
				need.Bytes, need.BytesErr = 0, errors.New(firstMeaningfulLine(estErr.Error()))
			}
			return need, nil
		})
}

// resolveHypervRestoreStaging is resolveHypervStaging for a restore: the
// download stages a full copy and Import-VM -Copy writes a second one into
// the host's virtual hard disk path, so a candidate on that volume must hold
// both.
func resolveHypervRestoreStaging(policyDir string, mgr *backup.BackupManager, manifest *hypervSnapshotManifest) (hypervStagingChoice, error) {
	return resolveHypervStaging(policyDir, mgr,
		func(base string, remedy hypervRemedy) ([]string, error) {
			return preflightHypervRestore(manifest, base, remedy)
		},
		func() (hypervStagingNeed, []string) {
			id := ""
			if manifest != nil {
				id = manifest.ID
			}
			size := hypervManifestSize(manifest)
			need := hypervStagingNeed{Operation: fmt.Sprintf("the Hyper-V restore of snapshot %q", id), What: "download", Bytes: size}
			if size <= 0 {
				need.Bytes, need.BytesErr = 0, errors.New("the snapshot records no size")
				return need, nil
			}
			importDir, err := hypervImportTargetDir()
			if err != nil {
				msg := fmt.Sprintf("free-space preflight skipped for the import destination: %v", err)
				slog.Warn("hyperv: " + msg)
				return need, []string{msg}
			}
			need.Extra = []hypervSpaceNeed{{dir: importDir, bytes: size, what: fmt.Sprintf("%s Import-VM copy", formatGiB(size))}}
			return need, nil
		})
}

// hypervSweepBases are the directories the startup orphan sweep looks in: the
// configured backup_staging_dir, the OS temp dir (where staging went before
// W02 and when no volume can be listed), every fixed volume's default
// staging directory that the helper could have made, and the policy staging
// locations recent runs used (W03, hypervSweepablePolicyDirs). The sweep runs as SYSTEM
// and removes whole trees, so a default directory is included only when it,
// and on a data volume the Breeze folder above it, pass the same privacy check
// ensureHypervDefaultStagingDir enforces: a directory another account controls
// or a link is skipped (with a warning), never entered. One that does not
// exist is skipped silently; nothing is created here.
func hypervSweepBases(configured string) []string {
	bases := []string{configured, os.TempDir()}
	cands, err := hypervStagingCandidateVolumes()
	if err != nil {
		slog.Warn("hyperv: orphan sweep covers only the configured, temp and policy staging dirs", "error", err.Error())
		return append(bases, hypervSweepablePolicyDirs()...)
	}
	for _, c := range cands {
		if err := hypervSweepableDefaultDir(c.Dir, c.System); err != nil {
			if !os.IsNotExist(err) {
				slog.Warn("hyperv: orphan sweep skips a staging dir that is not private", "dir", c.Dir, "error", err.Error())
			}
			continue
		}
		bases = append(bases, c.Dir)
	}
	return append(bases, hypervSweepablePolicyDirs()...)
}

// hypervSweepableDefaultDir checks dir (a hypervDefaultStagingDir) the way
// ensureHypervDefaultStagingDir left it: private, and on a data volume under
// a private Breeze folder. A missing directory returns an os.IsNotExist error.
func hypervSweepableDefaultDir(dir string, system bool) error {
	check := []string{dir}
	if !system {
		check = []string{filepath.Dir(dir), dir}
	}
	for _, d := range check {
		if _, err := os.Lstat(d); err != nil {
			return err
		}
		if err := hypervCheckPrivateDir(d); err != nil {
			return fmt.Errorf("%s: %w", d, err)
		}
	}
	return nil
}

// sweepOrphanedHypervStagingAtStartup removes the VM-sized staging dirs a
// helper killed mid-export or mid-restore left behind (#5460), from every
// place a run could have staged (hypervSweepBases). Returns how many.
func sweepOrphanedHypervStagingAtStartup(configured string) int {
	return sweepOrphanedHypervStaging(hypervSweepBases(configured), hypervOrphanMinAge, hypervOrphanLegacyMinAge)
}
