package providers

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestManifestDownloadGolden(t *testing.T) {
	p := privateTestLocalProvider(t, t.TempDir())
	file := filepath.Join(t.TempDir(), "input")
	if err := os.WriteFile(file, []byte("root\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"snapshots/s1/manifest.json", "snapshots/s1/manifest-parts/part.bin", "snapshots/s1/files/a.gz"} {
		if err := p.Upload(file, key); err != nil {
			t.Fatal(err)
		}
		dst := filepath.Join(t.TempDir(), "out")
		if err := p.Download(key, dst); err != nil {
			t.Fatal(err)
		}
		if b, e := os.ReadFile(dst); e != nil || string(b) != "root\n" {
			t.Fatalf("%q %v", b, e)
		}
	}
}

func TestLimitedManifest(t *testing.T) {
	p := privateTestLocalProvider(t, t.TempDir())
	file := filepath.Join(t.TempDir(), "input")
	if err := os.WriteFile(file, []byte("root\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := p.Upload(file, "manifest.json"); err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(t.TempDir(), "output")
	if err := p.DownloadLimited(t.Context(), "manifest.json", dst, 4); !errors.Is(err, ErrDownloadLimit) {
		t.Fatal(err)
	}
	if _, err := os.Stat(dst); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("partial file")
	}
	if err := p.DownloadLimited(t.Context(), "manifest.json", dst, 5); err != nil {
		t.Fatal(err)
	}
}

func TestManifestSpoolCrash(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	a, releaseA, err := ManifestSpool("")
	if err != nil {
		t.Fatal(err)
	}
	defer releaseA()
	stale := filepath.Join(filepath.Dir(a), "9")
	if err := os.Mkdir(stale, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stale, "crashed"), []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	_, releaseB, err := ManifestSpool("")
	if err != nil {
		t.Fatal(err)
	}
	defer releaseB()
	if _, err := os.Stat(stale); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("stale slot retained")
	}
	if _, err := os.Stat(a); err != nil {
		t.Fatal("active slot removed")
	}
	if err := CheckManifestSpace(a, 1<<62); err == nil || !strings.HasPrefix(err.Error(), "disk_full: ") {
		t.Fatalf("unexpected disk check %v", err)
	}
}
