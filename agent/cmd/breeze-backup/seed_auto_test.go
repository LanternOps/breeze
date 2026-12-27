package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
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
	for _, version := range []int{0, 2} {
		if _, err := p.seedConfig(version); !errors.Is(err, errAutoSliceUnsupported) {
			t.Errorf("seed version %d: %v", version, err)
		}
	}
	if _, err := managerFromBackupRunPayload(json.RawMessage(`{"seed":` + string(p.Seed) + `}`)); err == nil {
		t.Error("accepted without a storage session")
	}
	// This would otherwise be a valid legacy seed opening.
	legacy := strings.NewReplacer("reconcile", "seed", "28800", "3600")
	p.Seed = json.RawMessage(legacy.Replace(string(p.Seed)))
	if _, err := p.seedConfig(1); err == nil {
		t.Error("accepted automatic seed opening")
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
			cfg, err := p.seedConfig(1)
			if (err == nil) != tc.valid || tc.valid && (cfg == nil || cfg.Block == nil || !cfg.Block.AutoSlice) {
				t.Fatalf("cfg %+v, err %v", cfg, err)
			}
		})
	}
}

// The commands of a server that knows nothing of later backups in parts: an
// ordinary run has no block, and a part of a first backup has no autoSlice.
func TestPayloadsOfAnOlderServer(t *testing.T) {
	sha := strings.Repeat("a", 64)
	part := func(series, kind string, ordinal, seconds int, base string) string {
		id, digest := "null", "null"
		if base != "" {
			id, digest = strconv.Quote(base), strconv.Quote(sha)
		}
		return fmt.Sprintf(`,"seed":{"protocolVersion":1,"seriesId":%s,"baseEpoch":%d,"ordinal":%d,"sliceKind":%q,"baseSnapshotId":%s,"baseManifestSha256":%s,"layoutFingerprint":%q,"filterFingerprint":%q,"sliceMaxSeconds":%d,"windowClosesAt":null,"stopPublishSeconds":900,"reserveSeconds":7200,"lowWaterFraction":0.1}`,
			series, ordinal-1, ordinal, kind, id, digest, sha, sha, seconds)
	}
	const series = `"10101010-1234-4567-8abc-123456789abc"`
	for _, tc := range []struct{ name, base, seed, kind string }{
		{"ordinary", "base", "", ""},
		{"ordinary full", "", "", ""},
		{"explicit null", "base", `,"seed":null`, ""},
		{"first slice", "", part(series, "seed", 1, 3600, ""), "seed"},
		{"next slice", "base", part(series, "seed", 2, 28800, "base"), "seed"},
		{"closing slice", "base", part(series, "reconcile", 3, 28800, "base"), "reconcile"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, err := decodeBackupRunPayload([]byte(`{"configId":"cfg","baseSnapshotId":"` + tc.base + `"` + tc.seed + `}`))
			if err != nil {
				t.Fatal(err)
			}
			if tc.base != "" {
				p.BaseAttestation = &backup.BaseAttestation{ManifestSHA256: sha}
			}
			cfg, err := p.seedConfig(1)
			if err != nil || cfg == nil || (cfg.Block == nil) != (tc.kind == "") {
				t.Fatalf("cfg %+v, err %v", cfg, err)
			}
			if cfg.Block != nil && (cfg.Block.AutoSlice || cfg.Block.SliceKind != tc.kind) {
				t.Fatalf("block %+v", cfg.Block)
			}
		})
	}
}

func TestAutoSliceProtocolInfo(t *testing.T) {
	// A server of v0.133.0 ignores the added field. It must still find the
	// seed protocol it knows, so the version itself stays 1.
	for _, tc := range []struct {
		version   int
		advertise bool
	}{
		{0, false}, {1, true},
	} {
		data, err := json.Marshal(protocolInfoFor(tc.version))
		if err != nil {
			t.Fatal(err)
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(data, &fields); err != nil {
			t.Fatal(err)
		}
		value, present := fields["backupSeedAutoSlice"]
		if present != tc.advertise || present && (string(value) != "true" || string(fields["backupSeedProtocolVersion"]) != "1") {
			t.Errorf("version %d, got %s", tc.version, data)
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
