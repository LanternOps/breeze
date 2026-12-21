package backup

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

func seedTestHome(t *testing.T, home string) string {
	t.Helper()
	old := journalHomeDirFn
	journalHomeDirFn = func() (string, error) { return home, nil }
	t.Cleanup(func() { journalHomeDirFn = old })
	return filepath.Join(home, ".breeze", "backup-journal")
}

func TestSeedSharedStageResume(t *testing.T) {
	s := newSeriesServer(t, 6)
	s.defaultState = true
	state := seedTestHome(t, s.root)
	s.stage = filepath.Join(s.root, "stage")
	if err := os.Mkdir(s.stage, 0755); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		if err := os.Chmod(s.stage, 0755); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := TrustedStateDir(state); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{s.stage, state} {
		createTempFile(t, dir, "private-data", "secret")
	}
	cfg := seedStateDir(state, "cfg")
	segments := filepath.Join(inventoryDir(cfg, s.next.LayoutFingerprint), "segments")
	var first os.FileInfo
	for i := range 2 {
		job, err := s.run(t, 3, "paced")
		if err != nil {
			t.Fatal(err)
		}
		if job.SeedResult.FilesInventoried != 6 {
			t.Fatalf("inventory included private data: %+v", job.SeedResult)
		}
		wire := s.promote(t, job)
		if wire == nil || wire.Size != []int64{6, 21}[i] || s.probes != 1 {
			t.Fatalf("publication %d: %+v probes %d", i, wire, s.probes)
		}
		info, err := os.Stat(segments)
		if err != nil {
			t.Fatal(err)
		}
		if first != nil && !os.SameFile(first, info) {
			t.Fatal("inventory was replaced")
		}
		first = info
		layout := filepath.Dir(segments)
		for _, p := range []string{
			filepath.Join(cfg, "active.json"), filepath.Join(cfg, "publish-time.json"), filepath.Join(cfg, "series.lock"), filepath.Join(cfg, "inventory.lock"),
			filepath.Join(layout, "cursor"), filepath.Join(layout, "rate"), filepath.Join(layout, "outstanding"), filepath.Join(layout, "inventory.lock"),
			filepath.Join(s.stage, ".breeze-file-spool"),
		} {
			if _, err := os.Stat(p); err != nil {
				t.Fatal(err)
			}
		}
		for _, p := range []string{filepath.Join(s.stage, "seed"), filepath.Join(state, ".breeze-file-spool")} {
			if _, err := os.Stat(p); !os.IsNotExist(err) {
				t.Fatalf("%s: %v", p, err)
			}
		}
	}
	s.once(t, 6)
	s.seedNow = func() time.Time { return time.Now().Add(90 * 24 * time.Hour) }
	job, err := s.run(t, 20, "ordinary")
	if err != nil || job.Snapshot == nil || job.SeedResult != nil || job.Snapshot.Size != 21 {
		t.Fatal(job, err)
	}
	if _, err := os.Stat(filepath.Join(cfg, "active.json")); !os.IsNotExist(err) {
		t.Fatal("ordinary cleanup missed seed state", err)
	}
}

func TestSeedRefuseSharedState(t *testing.T) {
	state := seedTestHome(t, t.TempDir())
	if _, err := TrustedStateDir(state); err != nil {
		t.Fatal(err)
	}
	cfg := seedStateDir(state, "cfg")
	if err := os.MkdirAll(cfg, 0700); err != nil {
		t.Fatal(err)
	}
	createTempFile(t, cfg, "active.json", "invalid")
	verify := shareSeedParent(t, state)
	old := checkSeedSpace
	t.Cleanup(func() { checkSeedSpace = old })
	checkSeedSpace = func(*os.Root, uint64) error {
		t.Fatal("passed parent verification before refusing state")
		return nil
	}
	m := seedStateManager(t, privateStreamStage(t, t.TempDir()), func() { t.Fatal("probe before refusal") })
	m.seedJournalForTest = ""
	_, err := m.RunBackupContext(t.Context(), nil)
	refusal, ok := errors.AsType[*StateDirError](err)
	if !ok || refusal.Path != state || !errors.Is(err, ErrUntrustedStateDir) || !strings.Contains(err.Error(), state) || !strings.Contains(err.Error(), "administrator") || !strings.Contains(err.Error(), "(reason: ") {
		t.Fatalf("refusal: %v", err)
	}
	verify()
	data, err := os.ReadFile(filepath.Join(cfg, "active.json"))
	if err != nil || string(data) != "invalid" {
		t.Fatal(string(data), err)
	}
	entries, err := os.ReadDir(cfg)
	if err != nil || len(entries) != 1 {
		t.Fatal(entries, err)
	}
}

// Every ordinary backup looks for old seed state. Without any, a journal
// folder that older versions left shared must not cause a warning each time.
func TestSeedOrdinaryCleanupWithoutState(t *testing.T) {
	state := seedTestHome(t, t.TempDir())
	if err := os.MkdirAll(state, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(state, 0755); err != nil {
		t.Fatal(err)
	}
	cutoff := time.Now()
	if err := finishSeedInventory(seedStateDir(state, "cfg"), nil, &cutoff); err != nil {
		t.Fatal(err)
	}
}

func TestSeedFullStateVolume(t *testing.T) {
	state := seedTestHome(t, t.TempDir())
	if _, err := TrustedStateDir(state); err != nil {
		t.Fatal(err)
	}
	old := checkSeedSpace
	t.Cleanup(func() { checkSeedSpace = old })
	checkSeedSpace = func(dir *os.Root, need uint64) error {
		if dir.Name() != state {
			t.Errorf("checked %s before state parent", dir.Name())
		}
		return extsort.CheckSpace(dir.Name(), need, func(string) (uint64, uint64, error) { return 2 << 30, 100 << 30, nil })
	}
	m, _, _ := checkpointManager(t)
	m.seedJournalForTest = ""
	job, err := m.RunBackupContext(t.Context(), nil)
	if !errors.Is(err, extsort.ErrDiskFull) || !strings.HasPrefix(err.Error(), "disk_full: ") || job.Snapshot != nil {
		t.Fatalf("expected disk_full before publication: %v", err)
	}
	if entries, err := os.ReadDir(state); err != nil || len(entries) != 0 {
		t.Fatal(entries, err)
	}
}

func TestSeedShadowExclusions(t *testing.T) {
	live := t.TempDir()
	state := seedTestHome(t, live)
	stage := filepath.Join(live, "stage")
	shadows := map[string]string{filepath.VolumeName(live): t.TempDir()}
	scratch := filepath.Join(live, "scratch")
	ctx := context.WithValue(t.Context(), backupScratchKey{}, scratch)
	paths, _ := rewritePathsForVSS([]string{live, stage, state, scratch}, shadows, noStagingIdx)
	for _, dir := range paths[1:] {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		createTempFile(t, dir, "secret", "private")
	}
	createTempFile(t, paths[0], "visible", "ok")
	m := NewBackupManager(BackupConfig{Paths: []string{live}, StagingDir: stage})
	files, err := m.collectBackupFilesFromPaths(t.Context(), paths[:1], newExcludeMatcher(nil), withJournalShadows(m.runExclusions(ctx), shadows))
	if err != nil {
		t.Fatal(err)
	}
	visible := 0
	for _, file := range files {
		if file.kind == "" {
			if filepath.Base(file.sourcePath) != "visible" {
				t.Fatal("backed up private data", file.sourcePath)
			}
			visible++
		}
	}
	if visible != 1 {
		t.Fatalf("visible files: %d", visible)
	}
	var seen []string
	err = m.collectInventory(&inventoryRequest{
		ctx: ctx, stateDir: privateStreamStage(t, t.TempDir()),
		layout: "layout", filter: "filter", shadows: shadows,
		visit: func(r seedinventory.Record) error { seen = append(seen, r.Path); return nil },
	})
	if err != nil || len(seen) != 1 || seen[0] != "path_0/visible" {
		t.Fatal(seen, err)
	}
}

func TestSeedStateWriteReserve(t *testing.T) {
	root := digestTestRoot(t)
	c, err := openSeedCrashes(root)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.close() }()
	old := checkSeedSpace
	t.Cleanup(func() { checkSeedSpace = old })
	checkSeedSpace = func(dir *os.Root, need uint64) error {
		if dir != root || need == 0 {
			t.Fatalf("wrong state write: %s, %d", dir.Name(), need)
		}
		return extsort.CheckSpace(dir.Name(), need, func(string) (uint64, uint64, error) { return (1 << 30) + need, 0, nil })
	}
	for name, write := range map[string]func() error{
		"flight":      func() error { return c.begin("a") },
		"rate":        func() error { return c.saveRate(20) },
		"outstanding": func() error { return c.record("a", "unreadable") },
		"probe":       func() error { return (probeRecord{}).save(root, "probe") },
	} {
		if err := write(); !errors.Is(err, extsort.ErrDiskFull) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if info, err := c.log.Stat(); err != nil || info.Size() != 0 {
		t.Fatal(info, err)
	}
}

func TestSeedFreshState(t *testing.T) {
	state := seedTestHome(t, t.TempDir())
	m, _, _ := checkpointManager(t)
	m.seedJournalForTest = ""
	block := m.config.Seed.Block
	m.config.Seed.Block = nil
	if _, err := m.beginSeedRun(m.config.Seed, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(state); !os.IsNotExist(err) {
		t.Fatalf("ordinary run created state: %v", err)
	}
	m.config.Seed.Block = block
	job, err := m.RunBackupContext(t.Context(), nil)
	if err != nil || job.Snapshot == nil {
		t.Fatal(job, err)
	}
	if created, err := TrustedStateDir(state); err != nil || created {
		t.Fatalf("missing or unsafe journal: %v", err)
	}
}
