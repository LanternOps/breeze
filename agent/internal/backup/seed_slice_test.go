package backup

import (
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestOrdinarySeedCompatibility(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	root := t.TempDir()
	createTempFile(t, root, "file", "ordinary")
	var pair resultPair
	memory := traceRun(t, []string{root}, "", -1, &pair)
	stream := traceRun(t, []string{root}, "", 4096, &pair)
	if memory.summary != stream.summary || memory.journal != stream.journal || !reflect.DeepEqual(memory.puts, stream.puts) || strings.Contains(memory.summary, `"seed`) {
		t.Fatalf("ordinary run differs: %s / %s", memory.summary, stream.summary)
	}
}

func TestSeedInventoryLifecycle(t *testing.T) {
	for _, end := range []string{"withdraw", "decline", "supersede", "replace", "protect"} {
		t.Run(end, func(t *testing.T) {
			root, state := t.TempDir(), privateStreamStage(t, t.TempDir())
			createTempFile(t, root, "file", "abc")
			id := "series"
			seed := &SeedBlock{SeriesID: &id, LayoutFingerprint: strings.Repeat("a", 64), FilterFingerprint: strings.Repeat("b", 64), LowWaterFraction: 0.1}
			run := func(block *SeedBlock, capable bool) (*BackupJob, RunProgress) {
				p := &digestIssuer{fakeIssuer: newFakeIssuer(brokeredIssuedID), t: t, single: "B", headOnly: !capable}
				m := brokeredManager(p, root, state, "job")
				m.config.Seed = &SeedConfig{ConfigID: "cfg", Block: block}
				var last RunProgress
				m.SetProgressFn(func(r RunProgress) {
					if r.SeedPhase != "" {
						last = r
					}
				})
				job, err := m.RunBackupContext(t.Context(), nil)
				if err != nil || job == nil || job.Snapshot == nil {
					t.Fatal(job, err)
				}
				if p.seed != (block != nil && capable) {
					t.Fatalf("digests enabled=%t", p.seed)
				}
				return job, last
			}
			_, progress := run(seed, true)
			if !progress.SeedInventoryComplete || progress.SeedFilesInventoried != 1 || progress.SeedBytesInventoried != 3 {
				t.Fatal(progress)
			}
			dir := seedStateDir(state, "cfg")
			path := inventoryDir(dir, seed.LayoutFingerprint)
			if _, err := os.Stat(path); err != nil {
				t.Fatal(err)
			}
			switch end {
			case "withdraw":
				run(nil, true)
			case "decline":
				next := *seed
				next.SeriesID = nil
				job, p := run(&next, false)
				data, err := json.Marshal(job)
				if err != nil || p.SeedPhase != "" || !strings.Contains(string(data), `"seedSeriesId":null`) || !strings.Contains(string(data), `"seedDeclinedReason":"unsupported_destination"`) {
					t.Fatal(p, string(data), err)
				}
			case "supersede":
				next := *seed
				next.LayoutFingerprint = strings.Repeat("c", 64)
				run(&next, true)
				if _, err := os.Stat(inventoryDir(dir, next.LayoutFingerprint)); err != nil {
					t.Fatal(err)
				}
			case "replace":
				next := *seed
				successor := "successor"
				next.SeriesID = &successor
				createTempFile(t, root, "new", "x")
				_, p := run(&next, true)
				if p.SeedFilesInventoried != 2 {
					t.Fatal("same layout inherited superseded inventory")
				}
				if err := finishSeedInventory(dir, seed); err != nil {
					t.Fatal(err)
				}
				if _, err := os.Stat(path); err != nil {
					t.Fatal("delayed completion removed successor", err)
				}
				run(nil, true)
			case "protect":
				if err := finishSeedInventory(dir, seed); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("old inventory", err)
			}
		})
	}
}

func TestSeedInventoryProgressSerialized(t *testing.T) {
	defer setProgressKeepaliveIntervalForTest(time.Millisecond)()
	root := t.TempDir()
	createTempFile(t, root, "file", "abc")
	p := &digestIssuer{fakeIssuer: newFakeIssuer(brokeredIssuedID), t: t, single: "B"}
	m := brokeredManager(p, root, privateStreamStage(t, t.TempDir()), "job")
	m.config.Seed = &SeedConfig{ConfigID: "cfg", Block: &SeedBlock{LayoutFingerprint: "layout", FilterFingerprint: "filter"}}
	var reporting, overlap atomic.Bool
	m.SetProgressFn(func(r RunProgress) {
		if r.SeedPhase != "" {
			reporting.Store(true)
			time.Sleep(20 * time.Millisecond)
			reporting.Store(false)
		} else if reporting.Load() {
			overlap.Store(true)
		}
	})
	if _, err := m.RunBackupContext(t.Context(), nil); err != nil {
		t.Fatal(err)
	}
	if overlap.Load() {
		t.Fatal("run keepalive called progress concurrently with inventory")
	}
}

func TestSeedInventoryLaterSeries(t *testing.T) {
	root, state := t.TempDir(), privateStreamStage(t, t.TempDir())
	createTempFile(t, root, "first", "abc")
	run := func(config string, block SeedBlock) (RunProgress, int) {
		p := &digestIssuer{fakeIssuer: newFakeIssuer(brokeredIssuedID), identity: "same-destination", t: t, single: "B"}
		m := brokeredManager(p, root, state, "job")
		m.config.Seed = &SeedConfig{ConfigID: config, Block: &block}
		var last RunProgress
		m.SetProgressFn(func(r RunProgress) {
			if r.SeedInventoryComplete {
				last = r
			}
		})
		if _, err := m.RunBackupContext(t.Context(), nil); err != nil {
			t.Fatal(err)
		}
		return last, p.probes
	}
	first := SeedBlock{Ordinal: 1, LayoutFingerprint: "layout", FilterFingerprint: "filter"}
	if p, n := run("one", first); p.SeedFilesInventoried != 1 || n != 1 {
		t.Fatal(p, n)
	}
	createTempFile(t, root, "later", "abc")
	id := "new-series"
	next := first
	next.Ordinal, next.SeriesID = 2, &id
	if p, n := run("one", next); p.SeedFilesInventoried != 1 || n != 0 {
		t.Fatal("lost first slice inventory", p, n)
	}
	if p, n := run("two", first); p.SeedFilesInventoried != 2 || n != 0 {
		t.Error("separate inventory, shared destination probe", p, n)
	}
	restart := first
	restart.SeriesID = &id
	createTempFile(t, root, "fresh", "abc")
	if p, _ := run("two", restart); p.SeedFilesInventoried != 3 {
		t.Error("a new first backup reused an unrelated later run", p)
	}
}
