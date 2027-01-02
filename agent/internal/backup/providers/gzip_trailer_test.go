package providers

import (
	"errors"
	"hash/crc32"
	"os"
	"path/filepath"
	"testing"
)

func TestLocalStoreGzipTrailer(t *testing.T) {
	root := privateStoreTempDir(t)
	p := NewLocalProvider(root)
	src := filepath.Join(t.TempDir(), "src")
	for _, content := range []string{"", "content"} {
		if err := os.WriteFile(src, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := p.Upload(src, "snapshots/s/a.gz"); err != nil {
			t.Fatal(err)
		}
		want := GzipTrailer{CRC32: crc32.ChecksumIEEE([]byte(content)), Length: uint32(len(content))}
		if got, err := p.GzipTrailer("snapshots/s/a.gz"); err != nil || got != want {
			t.Errorf("%q: %+v %v, want %+v", content, got, err, want)
		}
	}

	if _, err := p.GzipTrailer("snapshots/s/none.gz"); !errors.Is(err, ErrObjectNotFound) {
		t.Errorf("missing object: %v", err)
	}
	for _, key := range []string{"", "snapshots/s", "../outside.gz"} {
		if _, err := p.GzipTrailer(key); err == nil {
			t.Errorf("%q was read", key)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "snapshots", "s", "short.gz"), []byte("1234567890"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := p.GzipTrailer("snapshots/s/short.gz"); err == nil {
		t.Error("an object too short for gzip was read")
	}
	if err := os.Symlink(src, filepath.Join(root, "snapshots", "s", "link.gz")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if _, err := p.GzipTrailer("snapshots/s/link.gz"); err == nil {
		t.Error("a link was followed")
	}
}
