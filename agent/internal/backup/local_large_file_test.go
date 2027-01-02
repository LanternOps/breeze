package backup

import (
	"context"
	"os"
	"path"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// A file over 2 GiB comes back complete from a local store. The object is
// small (the file is sparse), but each reader below unpacks all of it: about
// 20 s and 2 GiB of disk at a time, so -short skips it. CI runs it once: under
// -race it takes over 3 minutes and shows nothing more.
func TestLocalStore_FileOver2GiB(t *testing.T) {
	if testing.Short() || raceEnabled {
		t.Skip("unpacks a 2 GiB file several times (about 20 s, 3 minutes with -race)")
	}
	src := filepath.Join(t.TempDir(), "disk.img")
	const size = 2<<30 + 5<<20
	writeSparseFile(t, src, size)
	store := privateTestLocalProvider(t, t.TempDir())
	snap, err := CreateSnapshot(store, []backupFile{{sourcePath: src, snapshotPath: "disk.img", size: size}})
	if err != nil {
		t.Fatal(err)
	}

	if v, err := VerifyIntegrity(store, snap.ID); err != nil || v.Status != "passed" {
		t.Errorf("check: %+v %v", v, err)
	}
	if r, err := TestRestore(store, snap.ID, t.TempDir(), nil); err != nil || r.Status != "passed" {
		t.Errorf("test restore: %+v %v", r, err)
	}
	target := t.TempDir()
	res, err := restoreWith(t, store, snap.ID, nil, target, t.TempDir())
	if err != nil || res.Status != "completed" {
		t.Fatalf("restore: %+v %v", res, err)
	}
	want, err := SHA256File(src)
	if err != nil {
		t.Fatal(err)
	}
	if sum, err := SHA256File(findFile(t, target, "disk.img")); err != nil || sum != want {
		t.Fatalf("restored file differs: %s %v", sum, err)
	}
}

// writeSparseFile makes a file of zeros with a mark at its start, across the
// 2 GiB limit and at its end.
func writeSparseFile(t *testing.T, name string, size int64) {
	t.Helper()
	f, err := os.Create(name)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(size); err != nil {
		t.Fatal(err)
	}
	for _, at := range []int64{0, 2<<30 - 3, size - 6} {
		if _, err := f.WriteAt([]byte("marker"), at); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
}

func findFile(t *testing.T, root, name string) (found string) {
	t.Helper()
	err := filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err == nil && d.Name() == name {
			found = p
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return found
}

// countingStore counts the bytes a download writes to the disk.
type countingStore struct {
	*providers.LocalProvider
	written atomic.Int64
}

func (c *countingStore) DownloadContext(ctx context.Context, key, dst string) error {
	return c.LocalProvider.DownloadContext(providers.WithDownloadProgress(ctx, func(n int64) { c.written.Add(n) }), key, dst)
}

// A small object that unpacks to far more than its entry says is stopped at
// the entry's size, and the result names the same code as before.
func TestLocalStore_ObjectLargerThanItsEntry(t *testing.T) {
	s := setupIntegritySnapshot(t, []integrityFile{{name: "a.gz", content: "alpha"}, {name: "b.gz", content: "bravo"}})
	key := path.Join("snapshots", s.snapshotID, "files", "b.gz")
	big := filepath.Join(t.TempDir(), "zeros")
	if err := os.WriteFile(big, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(big, 32<<20); err != nil {
		t.Fatal(err)
	}
	if err := s.provider.Upload(big, key); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, code string
		e          *integrity.Expectation
	}{
		{"attested", "integrity_mismatch", s.attested(t)},
		{"override", "size_mismatch", overrideExpectation(t, s.snapshotID)},
		{"no expectation", "", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := &countingStore{LocalProvider: s.provider}
			bounded := func(what string) {
				t.Helper()
				if n := store.written.Swap(0); n > 1<<20 {
					t.Errorf("%s wrote %d bytes", what, n)
				}
			}
			v, err := VerifyIntegrityWithOptions(t.Context(), store, s.snapshotID, VerifyOptions{Integrity: tc.e})
			if err != nil || v.FilesVerified != 1 || v.FilesFailed != 1 || v.Code != tc.code {
				t.Errorf("check: %+v %v", v, err)
			}
			bounded("check")
			r, err := TestRestoreWithOptions(t.Context(), store, s.snapshotID, t.TempDir(), VerifyOptions{Integrity: tc.e})
			if err != nil || r.FilesVerified != 1 || r.FilesFailed != 1 || r.Code != tc.code {
				t.Errorf("test restore: %+v %v", r, err)
			}
			bounded("test restore")
			target := t.TempDir()
			res, err := restoreWith(t, store, s.snapshotID, tc.e, target, t.TempDir())
			if err != nil || res.FilesFailed != 1 || !hasWarning(res.Warnings, "size") {
				t.Errorf("restore: %+v %v", res, err)
			}
			if names := restoredNames(t, target); len(names) != 1 || names[0] != "a.gz" {
				t.Errorf("restored %v", names)
			}
			bounded("restore")
		})
	}
}

// A vault copy that unpacks to too much is replaced from primary storage
// with the usual warning.
func TestLocalStore_VaultObjectLargerThanItsEntry(t *testing.T) {
	primary := setupIntegritySnapshot(t, []integrityFile{{name: "b.gz", content: "bravo"}})
	vault := &integritySnapshot{provider: privateTestLocalProvider(t, t.TempDir()), snapshotID: primary.snapshotID}
	vault.putObject(t, primary.manifestKey(), string(primary.storedManifest(t)))
	vault.putObject(t, primary.manifest.Files[0].BackupPath, "bravo and more")
	target := t.TempDir()
	res, err := restoreWith(t, providers.NewFallbackProvider(vault.provider, primary.provider), primary.snapshotID, primary.attested(t), target, t.TempDir())
	if err != nil || res.Status != "completed" || !hasWarning(res.Warnings, "vault copy differs from backup") {
		t.Fatalf("%+v %v", res, err)
	}
	if got, err := os.ReadFile(filepath.Join(target, "original", "b.gz")); err != nil || string(got) != "bravo" {
		t.Fatalf("%q %v", got, err)
	}
}
