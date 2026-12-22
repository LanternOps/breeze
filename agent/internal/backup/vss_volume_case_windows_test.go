//go:build windows

package backup

import (
	"reflect"
	"testing"
)

const caseTestShadowRoot = `\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy7`

// #13803: `C:` and `c:` are one volume. Asking VSS to add it twice failed the
// whole snapshot set on every run.
func TestRewritePathsForVSS_ExtractVolumesFoldsCase(t *testing.T) {
	got := extractVolumes([]string{`C:\Users`, `c:\`, `D:\`})
	if want := []string{`C:`, `D:`}; !reflect.DeepEqual(got, want) {
		t.Fatalf("extractVolumes = %q, want %q (first spelling kept)", got, want)
	}
}

// The issue's selection end to end through the production functions: the
// session map is keyed exactly as extractVolumes returned the volumes, and
// every root, in either spelling, reads the shadow copy.
func TestRewritePathsForVSS_IssueSelectionReachesTheShadowCopy(t *testing.T) {
	roots := []string{`C:\Users`, `c:\`, `D:\`}
	const shadowD = `\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy8`
	volumes := extractVolumes(roots)
	shadowPaths := make(map[string]string, len(volumes))
	for _, vol := range volumes {
		switch foldVolumeKey(vol) {
		case "C:":
			shadowPaths[vol] = caseTestShadowRoot
		case "D:":
			shadowPaths[vol] = shadowD
		default:
			t.Fatalf("unexpected volume %q", vol)
		}
	}
	if len(shadowPaths) != 2 {
		t.Fatalf("session map = %v, want one entry per volume", shadowPaths)
	}

	got, unmapped := rewritePathsForVSS(roots, shadowPaths, noStagingIdx)
	want := []string{caseTestShadowRoot + `\Users`, caseTestShadowRoot + `\`, shadowD + `\`}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("rewritten = %q, want %q", got, want)
	}
	if len(unmapped) != 0 {
		t.Fatalf("unmapped = %v, want none: a root fell back to the live volume", unmapped)
	}
}

// A bare drive-relative root behaves the same in either spelling: on main a
// bare `C:` is rewritten to the shadow root (TestRewritePathsForVSS_
// RoutesPathsThroughShadowRoot, "bare volume name"), so `c:` against a map
// keyed `C:` is too, and a drive-relative `c:foo` stays live and reported.
func TestRewritePathsForVSS_BareDriveRootIgnoresCase(t *testing.T) {
	shadowPaths := map[string]string{`C:`: caseTestShadowRoot}
	got, unmapped := rewritePathsForVSS([]string{`C:`, `c:`, `c:foo`}, shadowPaths, noStagingIdx)
	if want := []string{caseTestShadowRoot, caseTestShadowRoot, `c:foo`}; !reflect.DeepEqual(got, want) {
		t.Fatalf("rewritten = %q, want %q", got, want)
	}
	if want := []int{2}; !reflect.DeepEqual(unmapped, want) {
		t.Fatalf("unmapped = %v, want %v", unmapped, want)
	}
}
