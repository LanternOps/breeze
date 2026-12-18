package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"testing/cryptotest"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func TestSeedProtocolByPlatform(t *testing.T) {
	want := 0
	if runtime.GOOS == "windows" {
		want = 1
	}
	if backupSeedProtocolVersion != want {
		t.Fatalf("%s seed protocol = %d, want %d", runtime.GOOS, backupSeedProtocolVersion, want)
	}
}

func TestSeedNullIsAbsent(t *testing.T) {
	for _, id := range []json.RawMessage{nil, json.RawMessage(`"cfg"`)} {
		p := backupRunPayload{ConfigID: id}
		want, err := p.seedConfig(1)
		if err != nil {
			t.Fatal(err)
		}
		p.Seed = json.RawMessage("null")
		if got, err := p.seedConfig(1); err != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("config %s: got %+v, %v want %+v", id, got, err, want)
		}
	}
}

type darkProvider struct {
	*providers.LocalProvider
	t *testing.T
}

func (p darkProvider) EnableSeedBudget(float64) error { p.t.Error("enabled seed budget"); return nil }
func (p darkProvider) DisableSeedBudget()             { p.t.Error("disabled seed budget") }
func (p darkProvider) DigestCapable() bool            { p.t.Error("queried digest capability"); return true }
func (p darkProvider) DigestStorageIdentity() string  { return "" }
func (p darkProvider) ProbeDigests(context.Context) (string, string, error) {
	p.t.Error("probed digests")
	return "A", "A", nil
}
func (p darkProvider) EnableDigests(string, string) error { p.t.Error("enabled digests"); return nil }

func TestSeedBrokeredManagerByPlatform(t *testing.T) {
	// Private, like the service account's home on Windows. The ordinary run
	// below creates the journal folder in it with inherited permissions, and
	// the seed run must accept that folder.
	home := filepath.Join(t.TempDir(), "home")
	if _, err := backup.TrustedStateDir(home); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	src := filepath.Join(t.TempDir(), "sample")
	if err := os.WriteFile(src, []byte("data"), 0600); err != nil {
		t.Fatal(err)
	}
	payload := map[string]any{
		"configId": "cfg", "paths": []string{src}, "baseSnapshotId": "",
		"publishLeaseExpiresAt": time.Now().Add(24 * time.Hour).UTC(), "vss": false,
	}
	store := filepath.Join(t.TempDir(), "store")
	run := func(t *testing.T) string {
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		if payload["seed"] != nil {
			parsed, err := decodeBackupRunPayload(raw)
			if err != nil {
				t.Fatal(err)
			}
			if cfg, err := parsed.seedConfig(1); err != nil || cfg == nil || cfg.Block == nil {
				t.Fatalf("invalid fixture: %v", err)
			}
		}
		supported := payload["seed"] != nil && runtime.GOOS == "windows"
		local := providers.NewLocalProvider(store)
		var provider providers.BackupProvider = darkProvider{local, t}
		if supported {
			// A local destination lacks digests. Only an accepted block can produce this decline.
			provider = local
		}
		mgr, err := brokeredBackupRunManager(raw, provider)
		if err != nil {
			t.Fatal(err)
		}
		if mgr.GetVSSEnabled() {
			t.Fatal("deterministic replay must not create a real Windows shadow copy")
		}
		mgr.SetProgressFn(func(p backup.RunProgress) {
			if p.SeedPhase != "" {
				t.Errorf("seed progress %+v", p)
			}
		})
		completion := runCompletion{builder: runBuilder{commandID: "fixture"}}
		job, err := mgr.RunBackupContext(backup.WithResultConsumer(t.Context(), completion.consume), nil)
		if err != nil || job == nil || job.Snapshot == nil || job.FilesBackedUp != 1 {
			t.Fatalf("job %+v err %v", job, err)
		}
		if supported {
			return completion.finish(job, nil, nil).result.Stdout
		}
		if _, err := os.Stat(filepath.Join(home, ".breeze", "backup-journal", "seed")); !os.IsNotExist(err) {
			t.Fatalf("unexpected inventory directory: %v", err)
		}
		return completion.finish(job, nil, nil).result.Stdout
	}
	// Replay the same clock and generated IDs so the entire wire result
	// can be compared byte for byte without stripping any fields.
	replay := func() (result string) {
		cryptotest.SetGlobalRandom(t, 13557)
		synctest.Test(t, func(t *testing.T) { result = run(t) })
		return result
	}
	want := replay()
	series := "10101010-1234-4567-8abc-123456789abc"
	payload["seed"] = backup.SeedBlock{
		ProtocolVersion: 1, SeriesID: &series, Ordinal: 1, SliceKind: "seed",
		LayoutFingerprint: strings.Repeat("a", 64), FilterFingerprint: strings.Repeat("b", 64),
		SliceMaxSeconds: 3600, StopPublishSeconds: 900, ReserveSeconds: 7200, LowWaterFraction: .1,
	}
	got := replay()
	if runtime.GOOS == "windows" {
		if !strings.Contains(got, `"seedSeriesId":"`+series+`"`) || !strings.Contains(got, `"seedDeclinedReason":"unsupported_destination"`) {
			t.Fatalf("missing seed response: %s", got)
		}
	} else if got != want || got == "" {
		t.Fatalf("got %s want %s", got, want)
	}
}
