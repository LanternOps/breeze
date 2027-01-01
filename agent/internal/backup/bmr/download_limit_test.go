package bmr

import (
	"context"
	"errors"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// A system-state artifact whose name ends in .gz is compressed once more in a
// local store, so it has the limit of its recorded size.
func TestSystemStateArtifactLargerThanItsEntry(t *testing.T) {
	const id = "snap-ss-limit"
	fx := newStateFixture(t, id, map[string][]byte{"etc/rules.gz": []byte("rules")}, false)
	store := privateTestLocalProvider(t, t.TempDir())
	put := func(key string, data []byte) {
		t.Helper()
		src := filepath.Join(t.TempDir(), "src")
		if err := os.WriteFile(src, data, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := store.Upload(src, key); err != nil {
			t.Fatal(err)
		}
	}
	for key, data := range fx.provider.files {
		put(key, data)
	}
	e := fx.attested(t, true, nil)
	if _, _, err := DownloadSystemStateVerified(context.Background(), store, id, true, t.TempDir(), e); err != nil {
		t.Fatal(err)
	}
	put(path.Join("snapshots", id, "system-state", "etc", "rules.gz"), make([]byte, 32<<20))
	for _, tc := range []struct {
		name string
		e    *integrity.Expectation
		err  error
		code string
	}{
		{"attested", e, integrity.ErrIntegrityMismatch, "(integrity_mismatch)"},
		{"no expectation", nil, integrity.ErrSizeMismatch, "size differs"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			counted := &writeCounter{LocalProvider: store}
			_, _, err := DownloadSystemStateVerified(context.Background(), counted, id, true, t.TempDir(), tc.e)
			if !errors.Is(err, tc.err) || !strings.Contains(err.Error(), tc.code) {
				t.Fatal(err)
			}
			if n := counted.written.Load(); n > 1<<20 {
				t.Fatalf("wrote %d bytes", n)
			}
		})
	}
}

// writeCounter counts the bytes downloads write to the disk.
type writeCounter struct {
	*providers.LocalProvider
	written atomic.Int64
}

func (c *writeCounter) DownloadContext(ctx context.Context, key, dst string) error {
	return c.LocalProvider.DownloadContext(providers.WithDownloadProgress(ctx, func(n int64) { c.written.Add(n) }), key, dst)
}
