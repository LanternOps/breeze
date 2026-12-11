//go:build windows

package backup

import (
	"reflect"
	"testing"
)

// Decision 1 of #13803: one VSS add per volume, first spelling kept.
func TestExtractVolumes_CaseInsensitiveOnWindows(t *testing.T) {
	got := extractVolumes([]string{`C:\Users`, `c:\`, `D:\`})
	if want := []string{`C:`, `D:`}; !reflect.DeepEqual(got, want) {
		t.Fatalf("extractVolumes = %q, want %q", got, want)
	}
}

// Decision 2 of #13803: the shadow copy is keyed on the first spelling, and a
// root written in the other case must still be rewritten to it, not read live.
func TestRewritePathsForVSS_BothSpellingsReachTheShadowCopy(t *testing.T) {
	const shadowRoot = `\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy7`
	paths := []string{`C:\Users`, `c:\`}
	// What the provider returns once extractVolumes asks for the volume once:
	// keyed on the first spelling only.
	shadowPaths := map[string]string{`C:`: shadowRoot}
	got, unmapped := rewritePathsForVSS(paths, shadowPaths, noStagingIdx)
	if want := []string{shadowRoot + `\Users`, shadowRoot + `\`}; !reflect.DeepEqual(got, want) {
		t.Fatalf("rewritten = %q, want %q", got, want)
	}
	if len(unmapped) != 0 {
		t.Fatalf("unmapped = %v, want none: a root in the other case fell back to the live volume", unmapped)
	}
}

// The host options really are case-insensitive Windows syntax, so the
// issue's selection is simplified on a Windows agent.
func TestEffectiveBackupRoots_IssueSelectionOnWindows(t *testing.T) {
	opts := hostRootCompareOptions()
	kept, dropped := pruneCoveredRoots([]string{`C:\Users`, `c:\`, `D:\`}, opts, allowDrop)
	if want := []string{`c:\`, `D:\`}; !reflect.DeepEqual(kept, want) {
		t.Fatalf("kept = %q, want %q", kept, want)
	}
	if len(dropped) != 1 || dropped[0].Root != `C:\Users` || dropped[0].CoveredBy != `c:\` {
		t.Fatalf("dropped = %+v", dropped)
	}
}
