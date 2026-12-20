package oemupdates

import (
	"context"
	"strings"
	"testing"
)

// Decision 2026-12-20 (#14673): Dell Command | Update restarts the device by
// itself after an install that needs one when nobody is signed in, even with
// -reboot=disable. Every Dell category therefore needs a restart Breeze
// controls, and a Dell run without one is refused in full, whatever it asks for.
func TestDellRefusesEveryCategoryWithoutRebootControl(t *testing.T) {
	for _, category := range []string{CategoryBIOS, CategoryFirmware, CategoryDriver, CategoryApplication} {
		t.Run(category, func(t *testing.T) {
			f := newRunFixture(t)
			l := testDellLane(t, map[string]string{dcu64: "5.7.2"})
			f.req.Categories = []string{category}
			f.req.RebootControlled = false
			r := Run(context.Background(), f.req, l, f.deps)
			if got := skipped(r, category); got != SkipNoRebootControl {
				t.Fatalf("skip for %s = %q, want %q (skips %+v)", category, got, SkipNoRebootControl, r.SkippedCategories)
			}
			if r.Outcome != OutcomeFailed || errCode(r) != "all_categories_skipped" {
				t.Fatalf("result = %+v, want a refusal of the whole run", r)
			}
			for _, c := range f.exec.Calls() {
				if len(c.Args) > 0 && strings.EqualFold(c.Args[0], "/applyUpdates") {
					t.Fatalf("dcu-cli /applyUpdates ran without reboot control: %+v", c)
				}
			}
		})
	}
}

// With reboot control the same single-category runs go ahead, and the tool is
// still told not to restart: Breeze schedules the restart, never the tool.
func TestDellRunsEachCategoryWithRebootControlAndKeepsRebootDisabled(t *testing.T) {
	for _, category := range []string{CategoryDriver, CategoryApplication} {
		t.Run(category, func(t *testing.T) {
			f := newRunFixture(t)
			l := testDellLane(t, map[string]string{dcu64: "5.7.2"})
			f.req.Categories = []string{category}
			f.req.RebootControlled = true
			r := Run(context.Background(), f.req, l, f.deps)
			if skipped(r, category) != "" {
				t.Fatalf("skips = %+v", r.SkippedCategories)
			}
			var apply []string
			for _, c := range f.exec.Calls() {
				if len(c.Args) > 0 && c.Args[0] == "/applyUpdates" {
					apply = c.Args
				}
			}
			if apply == nil {
				t.Fatalf("no /applyUpdates call: %+v", f.exec.Calls())
			}
			joined := strings.ToLower(strings.Join(apply, " "))
			if !strings.Contains(joined, "-reboot=disable") || strings.Contains(joined, "-reboot=enable") {
				t.Fatalf("applyUpdates args = %v, want -reboot=disable and never -reboot=enable", apply)
			}
		})
	}
}

func TestDellSkippedForNoRebootIsEveryCategory(t *testing.T) {
	l := testDellLane(t, nil)
	want := strings.Join([]string{CategoryBIOS, CategoryFirmware, CategoryDriver, CategoryApplication}, ",")
	if got := strings.Join(l.SkippedForNoReboot(), ","); got != want {
		t.Fatalf("SkippedForNoReboot = %s, want %s", got, want)
	}
}
