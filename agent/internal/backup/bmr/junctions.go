package bmr

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/securefs"
)

// NTFS junctions in a recovery (#13338).
//
// A Windows backup records each directory junction whose target is an
// ordinary drive path in the manifest's top-level "junctions" array
// (backup.SnapshotJunction, #7325), never in "files". This reader ignored
// that array until #13338, so a recovery finished without the junctions and
// without saying so.
//
// What is handled: exactly what the manifest records, i.e. junctions
// (IO_REPARSE_TAG_MOUNT_POINT with a drive-path target). Symlinks are file
// entries of kind "symlink" and restore with the files. Volume mount points
// and junctions with any other target shape are never captured by the
// backup (it names them on the backup job's warning instead), so there is
// nothing here to restore for them.
//
// Where a junction goes and what it points at:
//
//   - The junction itself is placed exactly like a file: through
//     RecoveryConfig.TargetPaths (planTargetPaths counts a junction toward
//     its mapping), or in place.
//   - Its target is put through the same mapping. A junction points at the
//     place this recovery restores its target to: in place when the target
//     is not mapped, the mapped location when it is (`C:\Data\X` restored
//     under `D:\Restore\Data` points at `D:\Restore\Data\X`).
//   - A MAPPED junction whose target is not mapped would point back into the
//     original location, outside everything the operator redirected this
//     recovery to. It is skipped with a warning, never created.
//
// Safety. The recorded target is manifest input, attacker-influenced. It
// must be an ordinary drive path (securefs.ValidJunctionTarget), before and
// after the mapping rewrites it. Every per-junction decision is made by
// planJunctions, before the recovery's first write. The junctions are
// created last, after every file, so no file is ever written through one.
// securefs.InstallJunction walks to the parent with handles that refuse a
// reparse point at every component and refuses (never replaces) anything
// already at the name, so an existing junction, symlink or directory at the
// destination is never followed. A rewritten target is also walked for
// reparse points just before the junction is created: lexical containment
// alone would let a restored symlink along it carry the junction elsewhere.
//
// Outcomes, mirroring the agent's own file restore (backup.restoreJunctions):
//
//   - recreated: counted in FilesRestored;
//   - skipped (warning only, status unchanged): a host that has no junctions
//     (a Windows snapshot recovered on Linux or macOS), a target the mapping
//     cannot place, a rewritten target found to resolve through a reparse
//     point;
//   - failed (FailedFiles, run is partial with a terminal reason): an
//     invalid recorded path or target (a corrupt or tampered entry), a
//     destination that cannot hold a junction, a rewritten target that
//     could not be checked for reparse points, a creation error;
//   - not attempted (the recovery stopped before the junction pass): one
//     warning with the count, from RunRecoveryContext.

// manifestJunction mirrors backup.SnapshotJunction, the same deliberately
// independent JSON mirror as manifestFile.
type manifestJunction struct {
	SourcePath   string    `json:"sourcePath"`
	OriginalPath string    `json:"originalPath,omitempty"`
	Target       string    `json:"target"`
	ModTime      time.Time `json:"modTime"`
	WinAttrs     uint32    `json:"winAttrs,omitempty"`
}

// restorePath is OriginalPath when VSS rewrote SourcePath, else SourcePath
// (restoreSourcePath's rule for files).
func (j manifestJunction) restorePath() string {
	if j.OriginalPath != "" {
		return j.OriginalPath
	}
	return j.SourcePath
}

// maxJunctionWarnings bounds how many junctions one recovery names
// individually; the rest are counted in a summary line.
const maxJunctionWarnings = 10

// Seams over securefs so the junction pass can be driven on any host.
var (
	installJunctionFn = securefs.InstallJunction
	reparseWalkFn     = securefs.EnsureNoReparsePointsAlong
)

// junctionAction is one junction planJunctions decided to create.
type junctionAction struct {
	display string
	// base and relative locate the junction for securefs.InstallJunction:
	// the destination's volume root and the rest of its path.
	base, relative string
	target         string
	// walkBase/walkRelative is the rewritten target to check for reparse
	// points just before creation; empty when the target is kept as
	// recorded or is a volume root.
	walkBase, walkRelative string
	winAttrs               uint32
}

// junctionPlan is the outcome of planning: what to create, and what was
// already decided not to be (warnings plus counts).
type junctionPlan struct {
	total    int
	actions  []junctionAction
	skipped  int
	failed   int
	warnings junctionWarningList
	// links says which junctions give way to their content (links.go).
	links *recoveryLinks
}

// junctionWarningList names at most maxJunctionWarnings junctions and counts
// the rest.
type junctionWarningList struct {
	lines   []string
	dropped int
}

func (l *junctionWarningList) add(format string, args ...any) {
	if len(l.lines) >= maxJunctionWarnings {
		l.dropped++
		return
	}
	l.lines = append(l.lines, fmt.Sprintf(format, args...))
}

func (l *junctionWarningList) finish() []string {
	out := l.lines
	if l.dropped > 0 {
		out = append(out, fmt.Sprintf("... and %d more junction(s) not recreated", l.dropped))
	}
	return out
}

// planJunctions decides, before the recovery writes anything, where every
// recorded junction goes and what it points at. plan is the recovery's
// checked target-path plan (nil restores in place).
func planJunctions(junctions []manifestJunction, plan *targetPathPlan, hostGOOS string) *junctionPlan {
	jp := &junctionPlan{total: len(junctions)}
	if len(junctions) == 0 {
		return jp
	}
	if hostGOOS != "windows" {
		jp.skipped = len(junctions)
		names := make([]string, 0, maxJunctionWarnings)
		for i, j := range junctions {
			if i == maxJunctionWarnings {
				break
			}
			names = append(names, fmt.Sprintf("%s -> %s", j.restorePath(), j.Target))
		}
		more := ""
		if n := len(junctions) - len(names); n > 0 {
			more = fmt.Sprintf(" (+%d more)", n)
		}
		jp.warnings.lines = append(jp.warnings.lines, fmt.Sprintf(
			"%d junction(s) recorded in the snapshot were not recreated: junctions can only be recreated on Windows: %s%s",
			len(junctions), strings.Join(names, "; "), more))
		return jp
	}
	fail := func(format string, args ...any) {
		jp.failed++
		jp.warnings.add(format, args...)
	}
	skip := func(format string, args ...any) {
		jp.skipped++
		jp.warnings.add(format, args...)
	}
	for _, j := range junctions {
		display := j.restorePath()
		if err := securefs.ValidJunctionTarget(j.Target); err != nil {
			fail("junction %s has an invalid recorded target: %v", display, err)
			continue
		}
		dest, err := plan.resolve(display)
		if err != nil {
			fail("junction restore refused for %s: %v", display, err)
			continue
		}
		destVolume, destRest, err := splitDrivePath(dest.path)
		if err != nil {
			fail("junction %s cannot be recreated at %s: %v", display, dest.path, err)
			continue
		}
		if destRest == "" {
			fail("junction %s cannot be recreated at %s: a volume root cannot be a junction", display, dest.path)
			continue
		}
		if err := windowsRestorePathError(dest.path); err != nil {
			fail("junction restore refused for %s: %v", display, err)
			continue
		}

		targetDest, err := plan.resolve(j.Target)
		if err != nil {
			skip("junction %s not recreated: its target %s cannot be placed by this recovery's mappings: %v", display, j.Target, err)
			continue
		}
		if dest.mapped && !targetDest.mapped {
			skip("junction %s not recreated: its target %s is not under any path this recovery maps, so the restored junction would point back into the original location", display, j.Target)
			continue
		}
		target := j.Target
		var walkBase, walkRelative string
		if targetDest.mapped {
			volume, rest, splitErr := splitDrivePath(targetDest.path)
			if splitErr == nil {
				target = volume + rest
				splitErr = securefs.ValidJunctionTarget(target)
			}
			if splitErr == nil {
				splitErr = windowsRestorePathError(target)
			}
			if splitErr != nil {
				skip("junction %s not recreated: its target %s maps to %s, which a junction cannot point at: %v", display, j.Target, targetDest.path, splitErr)
				continue
			}
			walkBase, walkRelative = volume, rest
		}
		jp.actions = append(jp.actions, junctionAction{
			display:      display,
			base:         destVolume,
			relative:     destRest,
			target:       target,
			walkBase:     walkBase,
			walkRelative: walkRelative,
			winAttrs:     j.WinAttrs,
		})
	}
	return jp
}

// junctionOutcome is what the junction pass adds to a RecoveryResult.
type junctionOutcome struct {
	restored int
	skipped  int
	failed   int
	warnings []string
	// fidelity holds reduced-fidelity notes on junctions that WERE
	// recreated, capped on their own so they never crowd out (or get
	// counted as) junctions that were not.
	fidelity        []string
	fidelityDropped int
}

func (o *junctionOutcome) addFidelity(line string) {
	if len(o.fidelity) >= maxJunctionWarnings {
		o.fidelityDropped++
		return
	}
	o.fidelity = append(o.fidelity, line)
}

// err is the terminal reason a run with failed junctions carries, or nil.
func (o junctionOutcome) err(total int) error {
	if o.failed == 0 {
		return nil
	}
	return fmt.Errorf("%d of %d junction(s) could not be recreated", o.failed, total)
}

// install creates the planned junctions. It runs after every file is in
// place. A cancelled context stops it; the junctions not yet attempted are
// reported as skipped.
func (jp *junctionPlan) install(ctx context.Context) junctionOutcome {
	if jp == nil || jp.total == 0 {
		return junctionOutcome{}
	}
	out := junctionOutcome{skipped: jp.skipped, failed: jp.failed}
	// A copy, so install never appends into the plan's own backing array.
	warnings := junctionWarningList{lines: append([]string(nil), jp.warnings.lines...), dropped: jp.warnings.dropped}
	for i, a := range jp.actions {
		if ctx != nil && ctx.Err() != nil {
			n := len(jp.actions) - i
			out.skipped += n
			warnings.lines = append(warnings.lines, fmt.Sprintf("%d junction(s) not recreated: %v", n, ctx.Err()))
			break
		}
		if jp.links.leftOutJunction(a) {
			continue
		}
		if jp.links.keepsJunction(a) {
			out.restored++
			continue
		}
		if a.walkRelative != "" {
			err := reparseWalkFn(a.walkBase, a.walkRelative)
			switch {
			case errors.Is(err, securefs.ErrReparsePointAlong):
				out.skipped++
				warnings.add("junction %s not recreated: its target %s resolves through a link: %v", a.display, a.target, err)
				continue
			case err != nil:
				// Not a refusal on the merits: the target could not be
				// checked at all, so it is a failure, never a quiet skip.
				out.failed++
				warnings.add("could not recreate junction %s: could not check its target %s for links: %v", a.display, a.target, err)
				continue
			}
		}
		fidelity, err := installJunctionFn(a.base, a.relative, a.target, a.winAttrs)
		if errors.Is(err, securefs.ErrJunctionUnsupported) {
			out.skipped++
			warnings.add("junction %s not recreated: %v", a.display, err)
			continue
		}
		if err != nil {
			out.failed++
			warnings.add("could not recreate junction %s: %v", a.display, err)
			continue
		}
		for _, w := range fidelity {
			out.addFidelity(fmt.Sprintf("recreated junction %s with reduced fidelity: %v", a.display, w))
		}
		out.restored++
	}
	out.warnings = append(warnings.finish(), out.fidelity...)
	if out.fidelityDropped > 0 {
		out.warnings = append(out.warnings, fmt.Sprintf("... and %d more junction fidelity warning(s)", out.fidelityDropped))
	}
	if out.skipped > 0 || out.failed > 0 {
		slog.Warn("bmr: junctions not recreated",
			"recorded", jp.total,
			"recreated", out.restored,
			"skipped", out.skipped,
			"failed", out.failed,
		)
	}
	return out
}

// splitDrivePath splits a Windows drive path into its volume root ("C:\")
// and the rest ("Users\a"), with `/` read as `\`, doubled separators
// collapsed and a `\\?\` prefix removed. It refuses anything that is not a
// drive path (UNC, volume GUID) and any `.` or `..` component.
func splitDrivePath(p string) (volume, rest string, err error) {
	p = stripWindowsNamespacePrefix(strings.ReplaceAll(p, "/", `\`))
	if len(p) < 3 || !isASCIILetter(p[0]) || p[1] != ':' || p[2] != '\\' {
		return "", "", fmt.Errorf("%s is not a drive-letter absolute path", p)
	}
	var comps []string
	for c := range strings.SplitSeq(p[3:], `\`) {
		switch c {
		case "":
			continue
		case ".", "..":
			return "", "", fmt.Errorf("%s has a relative component %q", p, c)
		}
		comps = append(comps, c)
	}
	return p[:3], strings.Join(comps, `\`), nil
}
