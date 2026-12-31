package backup

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// Contract test for the built-in application-cache exclusions (issue #14580).
//
// The server merges a built-in list of cache folders into the exclusions it
// sends with every file backup. No agent change ships with that list, so the
// only thing that makes it work is this package's existing matcher. If a
// built-in pattern were one the matcher drops as invalid, the agent would log
// "ignoring invalid exclusion pattern" and back the folder up anyway, with no
// signal anywhere else.
//
// The fixture's `groups` is generated from the shared constant
// (packages/shared/src/utils/backupAppCacheExclusions.ts) and kept current by
// the TS suite; `cases` is replayed here against the REAL matcher and in TS
// against the pinned port.

const appCacheFixturePath = "../../../packages/shared/src/fixtures/backup-app-cache-exclusions.json"

type appCacheFixture struct {
	Groups []struct {
		ID       string   `json:"id"`
		OS       string   `json:"os"`
		Patterns []string `json:"patterns"`
	} `json:"groups"`
	Cases []struct {
		RelPath         string `json:"relPath"`
		CaseInsensitive bool   `json:"caseInsensitive"`
		Expected        bool   `json:"expected"`
		Note            string `json:"note"`
	} `json:"cases"`
}

func loadAppCacheFixture(t *testing.T) (appCacheFixture, []string) {
	t.Helper()
	raw, err := os.ReadFile(filepath.FromSlash(appCacheFixturePath))
	if err != nil {
		t.Fatalf("read app-cache fixture: %v", err)
	}
	var fx appCacheFixture
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatalf("parse app-cache fixture: %v", err)
	}
	var all []string
	for _, g := range fx.Groups {
		all = append(all, g.Patterns...)
	}
	if len(all) == 0 || len(fx.Cases) == 0 {
		t.Fatalf("app-cache fixture is empty (patterns=%d cases=%d) — a vacuous contract test is worse than none",
			len(all), len(fx.Cases))
	}
	return fx, all
}

// Every built-in pattern must survive compilation on its own, on Windows
// (case-insensitive) and on macOS/Linux (case-sensitive).
func TestAppCacheExclusionsAllCompile(t *testing.T) {
	_, all := loadAppCacheFixture(t)
	for _, p := range all {
		for _, ci := range []bool{true, false} {
			if m := newExcludeMatcherForOS([]string{p}, ci); m == nil {
				t.Errorf("agent DROPS built-in app-cache pattern %q (caseInsensitive=%v): it would back the folder up anyway", p, ci)
			}
		}
	}
}

// Real-shaped paths against the whole list, as the server sends it.
func TestAppCacheExclusionsMatching(t *testing.T) {
	fx, all := loadAppCacheFixture(t)
	for _, tc := range fx.Cases {
		t.Run(tc.RelPath+" "+tc.Note, func(t *testing.T) {
			m := newExcludeMatcherForOS(all, tc.CaseInsensitive)
			if got := m.matches(tc.RelPath); got != tc.Expected {
				t.Fatalf("built-in app-cache list: matches(%q, caseInsensitive=%v) = %v, want %v (%s)",
					tc.RelPath, tc.CaseInsensitive, got, tc.Expected, tc.Note)
			}
		})
	}
}
