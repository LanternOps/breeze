package main

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backupipc"
)

func autoSlicePayload(t *testing.T) backupRunPayload {
	t.Helper()
	sha := strings.Repeat("a", 64)
	raw := `{"configId":"cfg","baseSnapshotId":"base","seed":{"autoSlice":true,"protocolVersion":1,"seriesId":null,"baseEpoch":0,"ordinal":1,"sliceKind":"reconcile","baseSnapshotId":"base","baseManifestSha256":"` + sha + `","layoutFingerprint":"` + sha + `","filterFingerprint":"` + sha + `","sliceMaxSeconds":28800,"windowClosesAt":null,"stopPublishSeconds":900,"reserveSeconds":7200,"lowWaterFraction":0.1}}`
	p, err := decodeBackupRunPayload([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	p.BaseAttestation = &backup.BaseAttestation{ManifestSHA256: sha}
	return p
}

func TestAutoSliceUnsupported(t *testing.T) {
	p := autoSlicePayload(t)
	for _, version := range []int{0, 1} {
		if _, err := p.seedConfigFor(version, false); err == nil {
			t.Errorf("accepted disabled block at seed version %d", version)
		}
		want := backup.SeedAutoSliceEnabled && version == 1
		if _, err := p.seedConfig(version); (err == nil) != want {
			t.Errorf("built-in gate at version %d: want accepted %v, got %v", version, want, err)
		}
	}
	if _, err := managerFromBackupRunPayload(json.RawMessage(`{"seed":` + string(p.Seed) + `}`)); err == nil {
		t.Error("accepted without a storage session")
	}
	// This would otherwise be a valid legacy seed opening.
	legacy := strings.NewReplacer("reconcile", "seed", "28800", "3600")
	p.Seed = json.RawMessage(legacy.Replace(string(p.Seed)))
	for _, enabled := range []bool{false, true} {
		if _, err := p.seedConfigFor(1, enabled); err == nil {
			t.Errorf("accepted automatic seed opening with gate %v", enabled)
		}
	}
	p.SystemImage = true
	if _, err := p.seedConfig(1); err == nil {
		t.Error("accepted as system image")
	}
}

const fitEchoes = `"seedSeriesId":null,"seedOrdinal":1,"seedBaseEpoch":0,"seedFit":true`

func TestAutoSliceResultBounding(t *testing.T) {
	limit := limitServerResult
	limit.budget = 2048
	padding := strings.Repeat("z", limit.budget)
	for _, tc := range []struct{ name, extra, note string }{
		{"files", `,"snapshot":{"id":"fit","files":[{"path":"` + padding + `"}]}`, "snapshot file index dropped"},
		{"scalars", `,"detail":["` + padding + `"]`, "result reduced to summary scalars only"},
		{"minimal", `,"padding":"` + padding + `"`, "minimal terminal status"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := backupipc.BackupCommandResult{Success: true, Stdout: "{" + fitEchoes + tc.extra + "}"}
			got, notes, _ := fitBackupResultAgainst(raw, limit)
			if !got.Success || !strings.Contains(notes, tc.note) || exceededLimitAgainst(got, limit).fired() {
				t.Fatal(notes)
			}
			checkSeedResult(t, got, fitEchoes)
		})
	}
}

func TestAutoSliceDispatch(t *testing.T) {
	p := autoSlicePayload(t)
	block := string(p.Seed)
	for _, tc := range []struct {
		name, from, to string
		valid          bool
	}{
		{"eight hours", "", "", true},
		{"clamped", "28800", "1", true},
		{"too long", "28800", "28801", false},
		{"too short", "28800", "0", false},
		{"absent", `"autoSlice":true,`, "", false},
		{"wrong type", "true", `"true"`, false},
		{"null", "true", "null", false},
		{"disabled", "true", "false", false},
		{"series", "null", `"10101010-1234-4567-8abc-123456789abc"`, false},
		{"ordinal", `"baseEpoch":0,"ordinal":1`, `"baseEpoch":1,"ordinal":2`, false},
		{"epoch", `"baseEpoch":0`, `"baseEpoch":1`, false},
		{"seed", `"sliceKind":"reconcile"`, `"sliceKind":"seed"`, false},
		{"missing base", `"base"`, `null`, false},
		{"mismatch", `"base"`, `"other"`, false},
		{"digest", strings.Repeat("a", 64), strings.Repeat("b", 64), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p.Seed = json.RawMessage(strings.Replace(block, tc.from, tc.to, 1))
			cfg, err := p.seedConfigFor(1, true)
			if (err == nil) != tc.valid || tc.valid && (cfg == nil || cfg.Block == nil || !cfg.Block.AutoSlice) {
				t.Fatalf("cfg %+v, err %v", cfg, err)
			}
		})
	}
}

func TestAutoSliceProtocolInfo(t *testing.T) {
	for _, tc := range []struct {
		version            int
		enabled, advertise bool
	}{
		{0, true, false}, {1, false, false}, {1, true, true},
	} {
		data, err := json.Marshal(protocolInfoFor(tc.version, tc.enabled))
		if err != nil {
			t.Fatal(err)
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(data, &fields); err != nil {
			t.Fatal(err)
		}
		value, present := fields["backupSeedAutoSlice"]
		if present != tc.advertise || present && (string(value) != "true" || string(fields["backupSeedProtocolVersion"]) != "1") {
			t.Errorf("version %d, enabled %v, got %s", tc.version, tc.enabled, data)
		}
	}
}

func TestAutoSliceFitResult(t *testing.T) {
	for _, status := range []string{"completed", "completed_with_errors", "partial"} {
		job := &backup.BackupJob{Status: status, Snapshot: &backup.Snapshot{ID: "fit"}, FilesBackedUp: 1, BytesBackedUp: 2}
		builder := runBuilder{commandID: "cmd"}
		ordinary := builder.finishBackupRun(job, nil, nil).result
		job.SeedResult = &backup.SeedResult{Fit: true, Block: &backup.SeedBlock{AutoSlice: true, Ordinal: 1, SliceKind: "reconcile"}, FilesInventoried: 1, StopReason: "inventory_exhausted"}
		fit := builder.finishBackupRun(job, nil, nil).result
		checkSeedResult(t, fit, fitEchoes)
		if !fit.Success || !strings.HasPrefix(fit.Stdout, strings.TrimSuffix(ordinary.Stdout, "}")+",") {
			t.Errorf("fit %s, ordinary %s", fit.Stdout, ordinary.Stdout)
		}
	}
}

func TestAutoSliceDeclinedEmptySelection(t *testing.T) {
	job := &backup.BackupJob{Status: "skipped", SeedResult: &backup.SeedResult{Block: &backup.SeedBlock{AutoSlice: true, Ordinal: 1, SliceKind: "reconcile"}}, SeedDecline: &backup.SeedDecline{SeedDeclinedReason: backup.SeedDeclineOrdinaryRun}}
	got := (runBuilder{}).finishBackupRun(job, nil, nil).result
	if !got.Success || !strings.Contains(got.Stdout, `"seedDeclinedReason":"ordinary_run"`) || !strings.Contains(got.Stdout, `"seedOrdinal":1`) || strings.Contains(got.Stdout, "seedFit") {
		t.Fatalf("decline %+v", got)
	}
}
