package main

import (
	"fmt"
	"log/slog"
	"path/filepath"
	"sort"
	"strings"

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

// hypervStagingTier orders candidates: the VM's own volumes, then other
// non-system volumes, then the system volume.
func hypervStagingTier(c hypervStagingCandidate) int {
	switch {
	case c.Preferred:
		return 0
	case !c.System:
		return 1
	default:
		return 2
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
	var warnings []string
	if len(need.Extra) > 0 && need.BytesErr == nil {
		// A write that does not fit on its own volume fails whichever volume
		// staging picks: name that volume, not every candidate.
		w, err := checkHypervSpace(need.Operation, hypervStagingRemedyAgentYAML, need.Extra)
		if err != nil {
			return hypervStagingChoice{}, err
		}
		warnings = append(warnings, w...)
	}
	cands, err := evaluateHypervStagingCandidates(need)
	if err != nil {
		return hypervStagingChoice{}, err
	}
	if need.BytesErr != nil {
		return chooseHypervStagingWithoutSize(need, cands)
	}
	if ranked := rankHypervStagingCandidates(cands); len(ranked) > 0 {
		return hypervStagingChoice{Base: ranked[0].Dir, Source: hypervStagingSourceDefault, Warnings: warnings}, nil
	}
	parts := make([]string, 0, len(cands))
	for _, c := range cands {
		if !c.Verdict.Readable {
			parts = append(parts, c.Root+" free space cannot be read")
			continue
		}
		parts = append(parts, fmt.Sprintf("%s needs %s more", c.Root, formatGiB(c.Verdict.Shortfall())))
	}
	return hypervStagingChoice{}, fmt.Errorf(
		"%s: no volume on this host can stage %s (about %s): %s. "+
			"Free up space on one of them, or set backup_staging_dir in agent.yaml to a directory on a volume with more room",
		hypervStagingLowToken, need.Operation, formatGiB(need.Bytes), strings.Join(parts, "; "))
}

// chooseHypervStagingWithoutSize picks a location when the size is unknown,
// so nothing can be checked for fit: never the system volume (an unchecked
// export there can fill the host's own disk), else the VM's own volume, else
// the data volume with the most free space. The live guard still watches the
// run.
func chooseHypervStagingWithoutSize(need hypervStagingNeed, cands []hypervStagingCandidate) (hypervStagingChoice, error) {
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
		if err := refuseUnknownSizeOnSystemVolume(need.Operation, systemDir, need.BytesErr); err != nil {
			return hypervStagingChoice{}, err
		}
		return hypervStagingChoice{}, fmt.Errorf("%s: refusing %s: its size cannot be read (%v) and this host has no data volume to stage it on",
			hypervStagingLowToken, need.Operation, need.BytesErr)
	}
	sortHypervStagingCandidates(data)
	dir := data[0].Dir
	msg := fmt.Sprintf("staging location chosen without a size estimate (%v): %s", need.BytesErr, dir)
	slog.Warn("hyperv: " + msg)
	return hypervStagingChoice{Base: dir, Source: hypervStagingSourceDefault, Warnings: []string{msg}}, nil
}
