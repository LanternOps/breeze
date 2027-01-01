package providers

import (
	"bytes"
	"errors"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The limit reaches a local store through every way a caller downloads, and
// neither it nor its absence turns a damaged object into a short file.
func TestDownloadLimit_LocalStore(t *testing.T) {
	base := t.TempDir()
	p := privateTestLocalProvider(t, base)
	body := strings.Repeat("0123456789", 100)
	src := filepath.Join(t.TempDir(), "src")
	if err := os.WriteFile(src, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"good.gz", "cut.gz", "tail.gz", "zeros.gz"} {
		if err := p.Upload(src, key); err != nil {
			t.Fatal(err)
		}
	}
	stored, err := os.ReadFile(filepath.Join(base, "good.gz"))
	if err != nil {
		t.Fatal(err)
	}
	for key, data := range map[string][]byte{
		"cut.gz":   stored[:len(stored)-4], // all of the content, half of the trailer
		"tail.gz":  append(bytes.Clone(stored), "other bytes"...),
		"zeros.gz": append(bytes.Clone(stored), make([]byte, 512)...),
	} {
		if err := os.WriteFile(filepath.Join(base, key), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	size := int64(len(body))
	sources := map[string]ContextDownloader{"store": p, "fallback": NewFallbackProvider(p)}
	for _, tc := range []struct {
		key      string
		limit    int64
		ok, over bool
	}{
		{key: "good.gz", limit: -1, ok: true},
		{key: "good.gz", limit: math.MaxInt64, ok: true},
		{key: "good.gz", limit: size + 1, ok: true},
		{key: "good.gz", limit: size, ok: true},
		{key: "good.gz", limit: size - 1, over: true},
		{key: "good.gz", limit: 0, over: true},
		{key: "cut.gz", limit: -1},
		{key: "cut.gz", limit: size},
		{key: "tail.gz", limit: -1},
		{key: "tail.gz", limit: size},
		{key: "zeros.gz", limit: -1},
		{key: "zeros.gz", limit: size},
	} {
		for name, source := range sources {
			dst := filepath.Join(t.TempDir(), "dst")
			err := source.DownloadContext(WithDownloadLimit(t.Context(), tc.limit), tc.key, dst)
			if (err == nil) != tc.ok || errors.Is(err, ErrDownloadLimit) != tc.over {
				t.Errorf("%s %s limit %d: %v", name, tc.key, tc.limit, err)
			}
			got, readErr := os.ReadFile(dst)
			if tc.ok && string(got) != body {
				t.Errorf("%s %s limit %d: %d bytes, want %d", name, tc.key, tc.limit, len(got), size)
			}
			if !tc.ok && !errors.Is(readErr, os.ErrNotExist) {
				t.Errorf("%s %s limit %d left a file of %d bytes: %v", name, tc.key, tc.limit, len(got), readErr)
			}
		}
	}
}
