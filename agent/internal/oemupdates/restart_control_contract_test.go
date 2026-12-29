package oemupdates

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// Contract test for the per-lane "categories that need a restart Breeze
// controls" list (#14673). The server decides from
// OEM_RESTART_CONTROLLED_CATEGORIES (packages/shared/src/utils/oemUpdates.ts)
// which categories it may send without reboot control; this agent refuses the
// ones its lane lists in SkippedForNoReboot. If the two drift, the server sends
// a run the agent refuses (or worse, the agent runs a category the server
// thinks it held back). The fixture is generated from the shared constant and
// kept current by the TS suite (src/utils/oemRestartControl.test.ts).

const restartControlFixturePath = "../../../packages/shared/src/fixtures/oem-restart-controlled-categories.json"

func TestRestartControlledCategoriesMatchSharedList(t *testing.T) {
	raw, err := os.ReadFile(filepath.FromSlash(restartControlFixturePath))
	if err != nil {
		t.Fatalf("read restart-control fixture: %v", err)
	}
	var fx struct {
		Lanes map[string][]string `json:"lanes"`
	}
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatalf("parse restart-control fixture: %v", err)
	}
	built := []string{LaneDell, LaneHP, LaneSurface}
	checked := 0
	for _, id := range built {
		want, ok := fx.Lanes[id]
		if !ok || len(want) == 0 {
			t.Errorf("fixture has no list for built lane %s", id)
			continue
		}
		lane, ok := LaneFor(id)
		if !ok {
			t.Fatalf("lane %s is not built", id)
		}
		got := append([]string(nil), lane.SkippedForNoReboot()...)
		w := append([]string(nil), want...)
		sort.Strings(got)
		sort.Strings(w)
		if strings.Join(got, ",") != strings.Join(w, ",") {
			t.Errorf("lane %s SkippedForNoReboot = %v, shared list = %v", id, lane.SkippedForNoReboot(), want)
		}
		checked++
	}
	if checked != len(built) {
		t.Fatalf("checked %d of %d lanes: a vacuous contract test is worse than none", checked, len(built))
	}
	// A lane the shared list names that this agent builds must be in `built`.
	for id := range fx.Lanes {
		if _, ok := LaneFor(id); ok && !contains(built, id) {
			t.Errorf("lane %s is built but not checked against the shared list", id)
		}
	}
}
