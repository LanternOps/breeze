package main

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup"
)

func TestOrdinaryProgressBytes(t *testing.T) {
	b, err := json.Marshal(backupRunProgressFrame("cmd", backup.RunProgress{BytesDone: 1, BytesTotal: 3}))
	if err != nil || string(b) != `{"commandId":"cmd","phase":"uploading","current":1,"total":3}` {
		t.Fatal(string(b), err)
	}
}

func TestSeedCommandGate(t *testing.T) {
	const id = "10101010-1234-4567-8abc-123456789abc"
	sha := strings.Repeat("a", 64)
	raw := `{"protocolVersion":1,"seriesId":"` + id + `","baseEpoch":0,"ordinal":1,"sliceKind":"seed","baseSnapshotId":null,"baseManifestSha256":null,"layoutFingerprint":"` + sha + `","filterFingerprint":"` + sha + `","sliceMaxSeconds":349,"windowClosesAt":"2027-01-01T00:00:00Z","stopPublishSeconds":900,"reserveSeconds":7200,"lowWaterFraction":0.1}`
	parse := func(block, base string, version int) (*backup.SeedConfig, error) {
		p, err := decodeBackupRunPayload([]byte(`{"configId":"cfg","baseSnapshotId":"` + base + `","seed":` + block + `}`))
		if err != nil {
			t.Fatal(err)
		}
		if base != "" {
			p.BaseAttestation = &backup.BaseAttestation{ManifestSHA256: sha}
		}
		return p.seedConfig(version)
	}
	for _, block := range []string{"", "null"} {
		p := backupRunPayload{ConfigID: json.RawMessage(`"cfg"`), Seed: json.RawMessage(block)}
		for _, version := range []int{0, 1} {
			if got, err := p.seedConfig(version); err != nil || got == nil || got.ConfigID != "cfg" || got.Block != nil {
				t.Fatalf("helper v%d missed ordinary retention check: %+v, %v", version, got, err)
			}
		}
	}
	for _, block := range []string{raw, `"invalid"`} {
		if got, err := parse(block, "", 0); err != nil || got != nil {
			t.Fatal("disabled", got, err)
		}
	}
	got, err := parse(raw, "", 1)
	if err != nil || got == nil || got.Block == nil || got.Block.SliceMaxSeconds != 349 || got.ConfigID != "cfg" {
		t.Fatal(got, err)
	}
	var obj map[string]any
	if err := json.Unmarshal([]byte(raw), &obj); err != nil {
		t.Fatal(err)
	}
	for key, bad := range map[string]any{"protocolVersion": 2, "seriesId": "bad", "baseEpoch": -1, "ordinal": 2, "sliceKind": "other", "baseSnapshotId": "snap", "baseManifestSha256": sha, "layoutFingerprint": "", "filterFingerprint": "bad", "sliceMaxSeconds": 3601, "windowClosesAt": "bad", "stopPublishSeconds": 0, "reserveSeconds": -1, "lowWaterFraction": 1} {
		old := obj[key]
		for _, missing := range []bool{true, false} {
			if missing {
				delete(obj, key)
			} else {
				obj[key] = bad
			}
			data, err := json.Marshal(obj)
			if err != nil {
				t.Fatal(err)
			}
			if _, err = parse(string(data), "", 1); err == nil {
				t.Errorf("accepted invalid %s, missing=%v", key, missing)
			}
		}
		obj[key] = old
	}
	obj["seriesId"] = nil
	obj["baseSnapshotId"] = "base"
	obj["baseManifestSha256"] = sha
	obj["windowClosesAt"] = nil
	data, _ := json.Marshal(obj)
	if s, err := parse(string(data), "base", 1); err != nil || s.Block.SeriesID != nil {
		t.Fatal(s, err)
	}
	if _, err := parse(string(data), "other", 1); err == nil {
		t.Fatal("mismatched pin")
	}
	badKey := strings.Replace(string(data), `"base"`, `"../bad"`, 1)
	if _, err := parse(badKey, "../bad", 1); err == nil {
		t.Fatal("accepted invalid snapshot key")
	}
	obj["seriesId"] = id
	obj["ordinal"] = 2
	obj["baseEpoch"] = 1
	obj["sliceKind"] = "reconcile"
	obj["sliceMaxSeconds"] = 28800
	data, _ = json.Marshal(obj)
	if _, err := parse(string(data), "base", 1); err != nil {
		t.Fatal(err)
	}
}

func TestSeedProgressWire(t *testing.T) {
	p := backup.RunProgress{SeedPhase: "inventorying", SeedFilesInventoried: 7, SeedBytesInventoried: 44, SeedInventoryComplete: true}
	b, err := json.Marshal(backupRunProgressFrame("cmd", p))
	if err != nil || !strings.Contains(string(b), `"seedPhase":"inventorying","seedFilesInventoried":7,"seedBytesInventoried":44,"seedInventoryComplete":true`) {
		t.Fatal(string(b), err)
	}
}

func TestSeedDeclineBounded(t *testing.T) {
	for _, reason := range []string{"unsupported_destination", "ordinary_run"} {
		raw := `{"seedSeriesId":null,"seedDeclinedReason":"` + reason + `"}`
		for _, s := range []string{raw, strings.Replace(raw, "null", `"series"`, 1)} {
			out := lastResortStdout(s, deliveryLimit{})
			if !strings.Contains(out, `"seedDeclinedReason":"`+reason+`"`) || !strings.Contains(out, strings.Split(s, ",")[0][1:]) {
				t.Fatal(out)
			}
		}
	}
	if out := lastResortStdout(`{"seedDeclinedReason":"something else"}`, deliveryLimit{}); strings.Contains(out, "seedDeclinedReason") {
		t.Fatal(out)
	}
}
