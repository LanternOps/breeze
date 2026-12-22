package backup

import (
	"slices"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

func TestSeedCoverageRunWithPass(t *testing.T) {
	root := t.TempDir()
	covered := createTempFile(t, root, "covered", "abc")
	createTempFile(t, root, "uncovered", "abc")
	p := &digestIssuer{fakeIssuer: newFakeIssuer(brokeredIssuedID), t: t, single: "B"}
	m := seedFixtureManager(p, root, privateStreamStage(t, t.TempDir()), "job")
	base, series := brokeredJournalID, "series"
	m.config.BaseSnapshotID = &base
	att := seedAttestedBase(t, p.backing, m, base, covered)
	m.config.BaseAttestation = att
	m.config.Seed = &SeedConfig{ConfigID: "cfg", Block: &SeedBlock{
		SeriesID: &series, Ordinal: 2, LayoutFingerprint: "layout", FilterFingerprint: "filter",
		BaseSnapshotID: &base, BaseManifestSHA256: &att.ManifestSHA256,
	}}
	var complete RunProgress
	m.SetProgressFn(func(r RunProgress) {
		if r.SeedInventoryComplete {
			complete = r
		}
	})
	// Observe the pending stream during the run. Reopening the inventory
	// would recompute coverage and miss a broken handoff from preflight.
	var pending []string
	run := &streamRun{seedVisit: func(r seedinventory.Record) error {
		pending = append(pending, r.Path)
		return nil
	}}
	job, err := m.runWithPass(t.Context(), nil, run)
	if err != nil {
		t.Fatal(err)
	}
	if job == nil || job.SeedDecline != nil || !p.seed || complete.SeedFilesInventoried != 2 {
		t.Fatalf("expected accepted seed with both files inventoried, job=%+v enabled=%t progress=%+v", job, p.seed, complete)
	}
	if !slices.Equal(pending, []string{"path_0/uncovered"}) {
		t.Fatalf("pending=%q, want only path_0/uncovered", pending)
	}
}
