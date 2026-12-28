package backup

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// Older fixtures deliberately co-locate the journal and state for restart,
// swap and expiry tests. Production managers have no such setting.
func seedFixtureManager(p providers.BackupProvider, src, dir, job string) *BackupManager {
	m := brokeredManager(p, src, dir, job)
	m.seedJournalForTest = dir
	return m
}

type swappingProbe struct {
	*digestIssuer
	swap func()
}

func (p swappingProbe) ProbeDigests(ctx context.Context) (string, string, error) {
	p.swap()
	return p.digestIssuer.ProbeDigests(ctx)
}

func seedStateManager(t *testing.T, stage string, swap func()) *BackupManager {
	t.Helper()
	src := t.TempDir()
	createTempFile(t, src, "file", "content")
	p := &digestIssuer{fakeIssuer: newFakeIssuer(brokeredIssuedID), t: t, identity: "dest", single: "B"}
	m := seedFixtureManager(swappingProbe{p, swap}, src, stage, "job")
	m.config.Seed = &SeedConfig{ConfigID: "cfg", Block: &SeedBlock{LayoutFingerprint: "new", FilterFingerprint: "filter"}}
	return m
}

func TestSeedStateSwap(t *testing.T) {
	for _, kind := range []string{"directory", "symlink", "config"} {
		t.Run(kind, func(t *testing.T) {
			stage := privateStreamStage(t, t.TempDir())
			dir := seedStateDir(stage, "cfg")
			old := inventoryDir(dir, "old")
			if _, err := TrustedStateDir(filepath.Dir(dir)); err != nil {
				t.Fatal(err)
			}
			if _, err := TrustedStateDir(dir); err != nil {
				t.Fatal(err)
			}
			if _, err := TrustedStateDir(old); err != nil {
				t.Fatal(err)
			}
			createTempFile(t, dir, "active.json", `{"Layout":"old"}`)
			createTempFile(t, old, "segments", "old")
			path := filepath.Dir(dir)
			if kind == "config" {
				path = dir
			}
			moved := path + ".original"
			replacement := path
			swapped := false
			m := seedStateManager(t, stage, func() {
				if err := os.Rename(path, moved); err != nil {
					if runtime.GOOS == "windows" && errors.Is(err, os.ErrPermission) {
						t.Skipf("Windows protects the open seed directory by refusing the swap: %v", err)
					}
					t.Fatal(err)
				}
				if kind == "symlink" {
					replacement = privateStreamStage(t, t.TempDir())
					if err := os.Symlink(replacement, path); err != nil {
						t.Skip(err)
					}
				} else if _, err := TrustedStateDir(path); err != nil {
					t.Fatal(err)
				}
				swapped = true
			})
			_, err := m.RunBackupContext(t.Context(), nil)
			if !swapped {
				t.Fatalf("probe did not run: %v", err)
			}
			if entries, e := os.ReadDir(replacement); e != nil || len(entries) != 0 {
				t.Fatalf("replacement changed: %v %v", entries, e)
			}
			if err != nil {
				t.Fatal(err)
			}
			original := moved
			if kind != "config" {
				original = filepath.Join(moved, filepath.Base(dir))
				if _, e := os.Stat(filepath.Join(moved, fmt.Sprintf("digest-%x.json", sha256.Sum256([]byte("dest"))))); e != nil {
					t.Fatal(e)
				}
			}
			if _, e := os.Stat(inventoryDir(original, "old")); !errors.Is(e, os.ErrNotExist) {
				t.Fatalf("old layout retained: %v", e)
			}
			for _, file := range []string{"series.lock", "active.json", filepath.Join(inventoryDir("", "new"), "cursor")} {
				if _, e := os.Stat(filepath.Join(original, file)); e != nil {
					t.Fatal(e)
				}
			}
		})
	}
}

func TestSeedStateUnsafeFile(t *testing.T) {
	digest := fmt.Sprintf("digest-%x.json", sha256.Sum256([]byte("dest")))
	for _, name := range []string{"active.json", "active.json.tmp", "series.lock", digest} {
		for _, kind := range []string{"directory", "symlink"} {
			t.Run(name+"/"+kind, func(t *testing.T) {
				stage := privateStreamStage(t, t.TempDir())
				dir := seedStateDir(stage, "cfg")
				if _, err := TrustedStateDir(filepath.Dir(dir)); err != nil {
					t.Fatal(err)
				}
				if _, err := TrustedStateDir(dir); err != nil {
					t.Fatal(err)
				}
				if name == digest {
					dir = filepath.Dir(dir)
				}
				path := filepath.Join(dir, name)
				createTempFile(t, dir, "target", "untouched")
				if kind == "symlink" {
					if err := os.Symlink("target", path); err != nil {
						t.Skip(err)
					}
				} else if err := os.Mkdir(path, 0700); err != nil {
					t.Fatal(err)
				}
				m := seedStateManager(t, stage, func() {})
				if _, err := m.RunBackupContext(t.Context(), nil); !errors.Is(err, ErrUntrustedStateDir) {
					t.Errorf("expected unsafe file refusal, got %v", err)
				}
				if fi, e := os.Lstat(path); e != nil || fi.Mode().IsRegular() {
					t.Errorf("entry replaced: %v %v", fi, e)
				}
				if data, e := os.ReadFile(filepath.Join(dir, "target")); e != nil || string(data) != "untouched" {
					t.Fatal(string(data), e)
				}
			})
		}
	}
}

type swappingIdentity struct {
	swappingProbe
	beforeRead func()
}

func (p swappingIdentity) DigestStorageIdentity() string {
	p.beforeRead()
	return p.identity
}

func TestSeedStatePinnedCacheRead(t *testing.T) {
	stage := privateStreamStage(t, t.TempDir())
	first := seedStateManager(t, stage, func() {})
	if _, err := first.RunBackupContext(t.Context(), nil); err != nil {
		t.Fatal(err)
	}
	probe := filepath.Join(stage, "seed")
	second := seedStateManager(t, stage, func() { t.Fatal("missed the valid cache in the pinned directory") })
	second.config.Provider = swappingIdentity{second.config.Provider.(swappingProbe), func() {
		if err := os.Rename(probe, probe+".moved"); err != nil {
			if runtime.GOOS == "windows" && errors.Is(err, os.ErrPermission) {
				t.Skipf("Windows protects the pinned cache by refusing to rename the open seed directory: %v", err)
			}
			t.Fatal(err)
		}
		if _, err := TrustedStateDir(probe); err != nil {
			t.Fatal(err)
		}
	}}
	if _, err := second.RunBackupContext(t.Context(), nil); err != nil {
		t.Fatal(err)
	}
	if entries, err := os.ReadDir(probe); err != nil || len(entries) != 0 {
		t.Fatalf("replacement changed: %v %v", entries, err)
	}
}

func TestSeedStateCacheChangedDuringProbe(t *testing.T) {
	stage := privateStreamStage(t, t.TempDir())
	dir := filepath.Join(stage, "seed")
	name := filepath.Join(dir, fmt.Sprintf("digest-%x.json", sha256.Sum256([]byte("dest"))))
	m := seedStateManager(t, stage, func() {
		createTempFile(t, dir, "target", "untouched")
		if err := os.Symlink("target", name); err != nil {
			t.Skip(err)
		}
	})
	if _, err := m.RunBackupContext(t.Context(), nil); !errors.Is(err, ErrUntrustedStateDir) {
		t.Errorf("unsafe cache destination: %v", err)
	}
	if link, err := os.Readlink(name); err != nil || link != "target" {
		t.Fatalf("cache link changed: %q %v", link, err)
	}
	if data, err := os.ReadFile(filepath.Join(dir, "target")); err != nil || string(data) != "untouched" {
		t.Fatal(string(data), err)
	}
}
