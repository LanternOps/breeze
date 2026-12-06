package bmr

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/securefs"
)

// Planner tests for #13338. Plans are built the way a Windows host builds
// them (backslash separator, drive paths absolute), so they run anywhere.

func winPlan(t *testing.T, files []manifestFile, junctions []manifestJunction, mappings map[string]string) *targetPathPlan {
	t.Helper()
	isAbs := func(p string) bool { return pathStyleOf(p) == windowsPathStyle }
	plan, err := planTargetPathsFor(&snapshotManifest{Files: files, Junctions: junctions}, mappings, '\\', isAbs)
	if err != nil {
		t.Fatalf("planTargetPathsFor: %v", err)
	}
	return plan
}

func winFile(p string) manifestFile {
	return manifestFile{SourcePath: p, BackupPath: "snapshots/s/files/x"}
}

func TestPlanJunctions_FolderMappingRewritesTargetIntoRestoredLocation(t *testing.T) {
	j := []manifestJunction{{SourcePath: `C:\Users\a\Documents\My Music`, Target: `C:\Users\a\Music`, WinAttrs: 6}}
	plan := winPlan(t, []manifestFile{winFile(`C:\Users\a\Music\song.mp3`)}, j, map[string]string{`C:\Users`: `D:\Restore\Users`})

	jp := planJunctions(j, plan, "windows")
	if jp.failed != 0 || jp.skipped != 0 || len(jp.actions) != 1 {
		t.Fatalf("plan = %+v, want one action", jp)
	}
	want := junctionAction{
		display: `C:\Users\a\Documents\My Music`, base: `D:\`, relative: `Restore\Users\a\Documents\My Music`,
		target: `D:\Restore\Users\a\Music`, walkBase: `D:\`, walkRelative: `Restore\Users\a\Music`, winAttrs: 6,
	}
	if jp.actions[0] != want {
		t.Fatalf("action = %+v, want %+v", jp.actions[0], want)
	}
}

func TestPlanJunctions_ForwardSlashMappingTargetIsNormalised(t *testing.T) {
	j := []manifestJunction{{SourcePath: `C:\Data\link`, Target: `C:\Data\real`}}
	plan := winPlan(t, nil, j, map[string]string{`C:\Data`: `D:/Restore//Data/`})
	jp := planJunctions(j, plan, "windows")
	if len(jp.actions) != 1 || jp.actions[0].target != `D:\Restore\Data\real` || jp.actions[0].relative != `Restore\Data\link` {
		t.Fatalf("plan = %+v", jp)
	}
}

// A mapped junction whose target is not under any mapping would point back
// into the original tree: skipped with a warning, never created.
func TestPlanJunctions_MappedJunctionWithUnmappedTargetIsSkipped(t *testing.T) {
	j := []manifestJunction{
		{SourcePath: `C:\Users\a\Shortcut`, Target: `C:\Data\X`},
		{SourcePath: `C:\Users\a\OtherDrive`, Target: `E:\Elsewhere`},
	}
	plan := winPlan(t, nil, j, map[string]string{`C:\Users`: `D:\Restore\Users`})
	jp := planJunctions(j, plan, "windows")
	if len(jp.actions) != 0 || jp.skipped != 2 || jp.failed != 0 {
		t.Fatalf("plan = %+v, want both skipped", jp)
	}
	got := strings.Join(jp.warnings.finish(), "\n")
	for _, want := range []string{`C:\Users\a\Shortcut`, `C:\Data\X`, `C:\Users\a\OtherDrive`, "point back into the original location"} {
		if !strings.Contains(got, want) {
			t.Fatalf("warnings %q do not mention %q", got, want)
		}
	}
}

// An in-place junction whose target was mapped points at the mapped copy;
// with no mappings at all, at the recorded target.
func TestPlanJunctions_InPlaceJunction(t *testing.T) {
	j := []manifestJunction{{SourcePath: `C:\Users\a\Link`, Target: `C:\Data\X`}}

	jp := planJunctions(j, nil, "windows")
	if len(jp.actions) != 1 || jp.actions[0].target != `C:\Data\X` || jp.actions[0].walkRelative != "" ||
		jp.actions[0].base != `C:\` || jp.actions[0].relative != `Users\a\Link` {
		t.Fatalf("no mappings: plan = %+v", jp)
	}

	plan := winPlan(t, []manifestFile{winFile(`C:\Data\X\f`)}, j, map[string]string{`C:\Data`: `D:\R`})
	jp = planJunctions(j, plan, "windows")
	if len(jp.actions) != 1 || jp.actions[0].target != `D:\R\X` || jp.actions[0].relative != `Users\a\Link` || jp.actions[0].walkRelative != `R\X` {
		t.Fatalf("target mapped: plan = %+v", jp)
	}
}

// Manifest input that is not a junction this build creates fails the entry.
func TestPlanJunctions_InvalidEntriesFail(t *testing.T) {
	j := []manifestJunction{
		{SourcePath: `C:\a\unc`, Target: `\\server\share\x`},
		{SourcePath: `C:\a\dots`, Target: `C:\a\..\Windows`},
		{SourcePath: `C:\a\nt`, Target: `\??\C:\x`},
		{SourcePath: `/home/a/link`, Target: `C:\x`},
		{SourcePath: `C:\`, Target: `C:\x`},
		{SourcePath: `C:\a\stream:ads`, Target: `C:\x`},
	}
	jp := planJunctions(j, nil, "windows")
	if len(jp.actions) != 0 || jp.failed != len(j) {
		t.Fatalf("plan = %+v, want every entry failed", jp)
	}
}

// A junction mapped onto a UNC destination cannot be created there.
func TestPlanJunctions_UNCDestinationFails(t *testing.T) {
	j := []manifestJunction{{SourcePath: `C:\Data\link`, Target: `C:\Data\real`}}
	plan := winPlan(t, nil, j, map[string]string{`C:\Data`: `\\nas\share\Data`})
	jp := planJunctions(j, plan, "windows")
	if len(jp.actions) != 0 || jp.failed != 1 {
		t.Fatalf("plan = %+v, want the entry failed", jp)
	}
}

// A mapping that names only a junction matches: the recovery is not
// refused with "matched no file".
func TestPlanTargetPaths_MappingMatchingOnlyAJunctionIsMatched(t *testing.T) {
	j := []manifestJunction{{SourcePath: `C:\OnlyLinks\link`, Target: `C:\OnlyLinks\real`}}
	plan := winPlan(t, []manifestFile{winFile(`C:\Other\f`)}, j, map[string]string{`C:\OnlyLinks`: `D:\R`})
	if plan == nil || len(plan.folderTargets) != 1 || plan.folderTargets[0].target != `D:\R` {
		t.Fatalf("plan = %+v, want the junction's folder target registered", plan)
	}
}

// A mapped file at or below a mapped junction's destination is refused like
// one below a mapped symlink.
func TestPlanTargetPaths_MappedJunctionIsAPlannedLink(t *testing.T) {
	j := []manifestJunction{{SourcePath: `C:\Data\link`, Target: `C:\Data\real`}}
	plan := winPlan(t, nil, j, map[string]string{`C:\Data`: `D:\R`})
	if _, ok := plan.linkDests[hostPathKey(`D:\R\link`, '\\')]; !ok {
		t.Fatalf("linkDests = %v, want the mapped junction destination", plan.linkDests)
	}
}

func TestPlanJunctions_NonWindowsHostWarningIsBounded(t *testing.T) {
	var j []manifestJunction
	for i := 0; i < 25; i++ {
		j = append(j, manifestJunction{SourcePath: fmt.Sprintf(`C:\j\%02d`, i), Target: `C:\t`})
	}
	jp := planJunctions(j, nil, "darwin")
	out := jp.install(context.Background())
	if out.skipped != 25 || out.failed != 0 || out.restored != 0 || len(out.warnings) != 1 {
		t.Fatalf("outcome = %+v, want 25 skipped in one warning", out)
	}
	w := out.warnings[0]
	if !strings.Contains(w, "25 junction(s)") || !strings.Contains(w, `C:\j\09`) || strings.Contains(w, `C:\j\10`) || !strings.Contains(w, "(+15 more)") {
		t.Fatalf("warning = %q, want the count, the first 10 names and (+15 more)", w)
	}
	if out.err(25) != nil {
		t.Fatalf("err = %v, want none for a host without junctions", out.err(25))
	}
}

func TestJunctionInstall_PerJunctionWarningsAreBounded(t *testing.T) {
	stubJunctionInstall(t, errors.New("boom"))
	var j []manifestJunction
	for i := 0; i < 15; i++ {
		j = append(j, manifestJunction{SourcePath: fmt.Sprintf(`C:\j\%02d`, i), Target: `C:\t`})
	}
	out := planJunctions(j, nil, "windows").install(context.Background())
	if out.failed != 15 || len(out.warnings) != maxJunctionWarnings+1 || !strings.Contains(out.warnings[maxJunctionWarnings], "5 more") {
		t.Fatalf("outcome = %+v", out)
	}
	if err := out.err(15); err == nil || !strings.Contains(err.Error(), "15 of 15 junction(s)") {
		t.Fatalf("err = %v", err)
	}
}

// A rewritten target that resolves through a reparse point is refused before
// the junction is created; a target kept as recorded is not walked.
func TestJunctionInstall_RewrittenTargetThroughReparsePointIsSkipped(t *testing.T) {
	calls := stubJunctionInstall(t, nil)
	walks := stubReparseWalk(t, fmt.Errorf(`%w: path component "Data" is a reparse point`, securefs.ErrReparsePointAlong))
	j := []manifestJunction{{SourcePath: `C:\Data\link`, Target: `C:\Data\real`}}
	plan := winPlan(t, nil, j, map[string]string{`C:\Data`: `D:\R\Data`})

	out := planJunctions(j, plan, "windows").install(context.Background())
	if len(*calls) != 0 {
		t.Fatalf("junction created despite the reparse point: %+v", *calls)
	}
	if len(*walks) != 1 || (*walks)[0] != `D:\|R\Data\real` {
		t.Fatalf("walks = %v", *walks)
	}
	if out.skipped != 1 || out.failed != 0 || !strings.Contains(strings.Join(out.warnings, "\n"), "resolves through a link") {
		t.Fatalf("outcome = %+v", out)
	}
}

// Cancellation before the pass creates nothing and says how many were left.
func TestJunctionInstall_CancelledContextCreatesNothing(t *testing.T) {
	calls := stubJunctionInstall(t, nil)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	j := []manifestJunction{{SourcePath: `C:\a\l1`, Target: `C:\t`}, {SourcePath: `C:\a\l2`, Target: `C:\t`}}
	out := planJunctions(j, nil, "windows").install(ctx)
	if len(*calls) != 0 || out.skipped != 2 || !strings.Contains(strings.Join(out.warnings, "\n"), "2 junction(s) not recreated") {
		t.Fatalf("calls=%v outcome=%+v", *calls, out)
	}
}

// #13338 (same lab run): a Windows path in a refusal is printed as typed,
// not with every backslash doubled by %q.
func TestPlanTargetPaths_RefusalPrintsWindowsPathsAsTyped(t *testing.T) {
	isAbs := func(p string) bool { return pathStyleOf(p) == windowsPathStyle }
	_, err := planTargetPathsFor(&snapshotManifest{Files: []manifestFile{winFile(`C:\Users\a\f`)}},
		map[string]string{`C:\Folder\name`: `D:\R`}, '\\', isAbs)
	if err == nil || !strings.Contains(err.Error(), `"C:\Folder\name" matched no file`) {
		t.Fatalf("err = %v, want the source printed with single backslashes", err)
	}
	if got := quotePath("a\"b\n"); got != `"a\"b\n"` {
		t.Fatalf("quotePath with a quote and newline = %s, want Go quoting", got)
	}
}

// Only a reparse point found on the rewritten target is a skip; any other
// failure to check it (access denied, a volume that cannot be opened) fails
// the junction instead of passing as a safe skip.
func TestJunctionInstall_TargetWalkErrorThatIsNotAReparsePointFails(t *testing.T) {
	calls := stubJunctionInstall(t, nil)
	stubReparseWalk(t, errors.New("open path component \"R\": Access is denied."))
	j := []manifestJunction{{SourcePath: `C:\Data\link`, Target: `C:\Data\real`}}
	plan := winPlan(t, nil, j, map[string]string{`C:\Data`: `D:\R\Data`})

	out := planJunctions(j, plan, "windows").install(context.Background())
	if len(*calls) != 0 || out.failed != 1 || out.skipped != 0 || !strings.Contains(strings.Join(out.warnings, "\n"), "could not check") {
		t.Fatalf("calls=%v outcome=%+v, want the junction failed", *calls, out)
	}
}

// Fidelity warnings on recreated junctions never crowd out, or get counted
// as, junctions that were not recreated.
func TestJunctionInstall_FidelityWarningsCappedSeparately(t *testing.T) {
	orig := installJunctionFn
	installJunctionFn = func(base, relative, target string, attrs uint32) ([]error, error) {
		return []error{errors.New("could not apply attributes")}, nil
	}
	t.Cleanup(func() { installJunctionFn = orig })
	var j []manifestJunction
	for i := 0; i < 12; i++ {
		j = append(j, manifestJunction{SourcePath: fmt.Sprintf(`C:\j\%02d`, i), Target: `C:\t`})
	}
	j = append(j, manifestJunction{SourcePath: `C:\j\bad`, Target: `\\srv\share`})
	out := planJunctions(j, nil, "windows").install(context.Background())
	all := strings.Join(out.warnings, "\n")
	if out.restored != 12 || out.failed != 1 || !strings.Contains(all, `C:\j\bad`) || strings.Contains(all, "more junction(s) not recreated") ||
		!strings.Contains(all, "2 more junction fidelity warning(s)") {
		t.Fatalf("outcome = %+v", out)
	}
}
