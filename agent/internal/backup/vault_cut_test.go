package backup

import (
	"bytes"
	"errors"
	"log/slog"
	"os"
	"path"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

const testCutLength = 1024

func lowerVaultCutLength(t *testing.T) {
	t.Helper()
	old := vaultCutLength
	vaultCutLength = testCutLength
	t.Cleanup(func() { vaultCutLength = old })
}

// storeCalls records what a sync does with the objects of a local store.
type storeCalls struct {
	*providers.LocalProvider
	downloads, uploads, trailers []string
	failDownload, failUpload     string
	onUpload                     func(key string)
}

func (s *storeCalls) Download(key, dst string) error {
	s.downloads = append(s.downloads, key)
	if key == s.failDownload {
		return errors.New("simulated read failure")
	}
	return s.LocalProvider.Download(key, dst)
}

func (s *storeCalls) Upload(src, key string) error {
	s.uploads = append(s.uploads, key)
	if s.onUpload != nil {
		s.onUpload(key)
	}
	if key == s.failUpload {
		return errors.New("simulated full disk")
	}
	return s.LocalProvider.Upload(src, key)
}

func (s *storeCalls) GzipTrailer(key string) (providers.GzipTrailer, error) {
	s.trailers = append(s.trailers, key)
	return s.LocalProvider.GzipTrailer(key)
}

func putString(t *testing.T, store *providers.LocalProvider, key, content string) {
	t.Helper()
	src := filepath.Join(t.TempDir(), "src")
	if err := os.WriteFile(src, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := store.Upload(src, key); err != nil {
		t.Fatal(err)
	}
}

func readObject(t *testing.T, store *providers.LocalProvider, key string) string {
	t.Helper()
	dst := filepath.Join(t.TempDir(), "dst")
	if err := store.Download(key, dst); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(dst)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func keyOf(t *testing.T, snap *Snapshot, name string) string {
	t.Helper()
	for _, f := range snap.Files {
		if filepath.Base(f.SourcePath) == name {
			return f.BackupPath
		}
	}
	t.Fatalf("no entry %s", name)
	return ""
}

func countKey(keys []string, key string) (n int) {
	for _, k := range keys {
		if k == key {
			n++
		}
	}
	return n
}

// cutVault is a primary with one snapshot, big.bin of 3000 bytes and
// small.txt, and a vault that holds it with big.bin cut at testCutLength.
type cutVault struct {
	vm             *VaultManager
	primary, vault *storeCalls
	files          map[string]string
	src            string
	snap           *Snapshot
	big, small     string // keys
	cut            string // what the vault holds for big
}

func newCutVault(t *testing.T) *cutVault {
	t.Helper()
	lowerVaultCutLength(t)
	c := &cutVault{src: t.TempDir(), files: map[string]string{"big.bin": strings.Repeat("0123456789", 300), "small.txt": "small"}}
	c.primary = &storeCalls{LocalProvider: privateTestLocalProvider(t, t.TempDir())}
	c.snap = vaultTestRun(t, c.primary.LocalProvider, c.src, c.files, nil)
	vm, vault := newVaultTestManager(t, c.primary, 5)
	c.vm, c.vault = vm, &storeCalls{LocalProvider: vault}
	vm.vault = c.vault
	if _, err := vm.SyncSnapshot(c.snap.ID); err != nil {
		t.Fatal(err)
	}
	c.big, c.small = keyOf(t, c.snap, "big.bin"), keyOf(t, c.snap, "small.txt")
	c.cut = c.files["big.bin"][:testCutLength]
	putString(t, vault, c.big, c.cut)
	c.forget()
	return c
}

func (c *cutVault) forget() {
	for _, s := range []*storeCalls{c.primary, c.vault} {
		s.downloads, s.uploads, s.trailers = nil, nil, nil
	}
}

func TestVaultSync_ReplacesACutCopyOnce(t *testing.T) {
	c := newCutVault(t)
	var logged bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logged, nil)))
	defer slog.SetDefault(old)

	result, err := c.vm.SyncSnapshot(c.snap.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got := restoreVaultSnapshot(t, c.vault.LocalProvider, c.snap.ID); !reflect.DeepEqual(got, c.files) {
		t.Fatal("the restore from the vault alone differs")
	}
	if size, ok := c.vm.vaultTotalSize(snapshotRootDir); !ok || result.TotalBytes != size {
		t.Errorf("result says %d bytes, the vault holds %d", result.TotalBytes, size)
	}
	if n := strings.Count(logged.String(), c.big); n != 1 {
		t.Errorf("%d log lines for the object:\n%s", n, logged.String())
	}

	// The next sync finds the right copy and leaves it alone.
	c.forget()
	if _, err := c.vm.SyncSnapshot(c.snap.ID); err != nil {
		t.Fatal(err)
	}
	if n := countKey(c.primary.downloads, c.big) + countKey(c.vault.uploads, c.big); n != 0 {
		t.Errorf("the right copy was read or written again: %v %v", c.primary.downloads, c.vault.uploads)
	}
	if len(c.vault.trailers) != 1 || c.vault.trailers[0] != c.big || len(c.primary.trailers) != 0 {
		t.Errorf("trailers read: vault %v, primary %v", c.vault.trailers, c.primary.trailers)
	}
}

// The cut object lies under an older snapshot's prefix, and that snapshot is
// complete in the vault as well: both restore afterwards.
func TestVaultSync_ReplacesACutCopyOfAnOlderSnapshot(t *testing.T) {
	c := newCutVault(t)
	c.files["new.txt"] = "new in the second run"
	incr := vaultTestRun(t, c.primary.LocalProvider, c.src, c.files, c.snap)
	if keyOf(t, incr, "big.bin") != c.big {
		t.Fatal("control: the second run must reference the first run's object")
	}

	// A sync that fails for another object never deletes the cut copy.
	c.primary.failDownload = keyOf(t, incr, "new.txt")
	if _, err := c.vm.SyncSnapshot(incr.ID); err == nil {
		t.Fatal("control: the sync must fail on new.txt")
	}
	if got := readObject(t, c.vault.LocalProvider, c.big); got != c.cut {
		t.Fatalf("the failed sync left %d bytes", len(got))
	}
	c.primary.failDownload = ""

	if _, err := c.vm.SyncSnapshot(incr.ID); err != nil {
		t.Fatal(err)
	}
	if got := restoreVaultSnapshot(t, c.vault.LocalProvider, incr.ID); !reflect.DeepEqual(got, c.files) {
		t.Fatal("the restore of the new snapshot differs")
	}
	delete(c.files, "new.txt")
	if got := restoreVaultSnapshot(t, c.vault.LocalProvider, c.snap.ID); !reflect.DeepEqual(got, c.files) {
		t.Fatal("the restore of the older snapshot differs")
	}
}

// A copy that fails leaves the old one, the sync still succeeds as it did
// before, and the next sync tries again.
func TestVaultSync_FailedReplacementKeepsTheOldCopy(t *testing.T) {
	for _, tc := range []struct {
		name string
		fail func(*cutVault, string)
	}{
		{"primary cannot be read", func(c *cutVault, key string) { c.primary.failDownload = key }},
		{"vault cannot be written", func(c *cutVault, key string) { c.vault.failUpload = key }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := newCutVault(t)
			tc.fail(c, c.big)
			if _, err := c.vm.SyncSnapshot(c.snap.ID); err != nil {
				t.Fatal(err)
			}
			if countKey(c.primary.downloads, c.big) != 1 {
				t.Fatal("control: no copy was tried")
			}
			if got := readObject(t, c.vault.LocalProvider, c.big); got != c.cut {
				t.Fatalf("the vault holds %d bytes", len(got))
			}
			tc.fail(c, "")
			if _, err := c.vm.SyncSnapshot(c.snap.ID); err != nil {
				t.Fatal(err)
			}
			if got := readObject(t, c.vault.LocalProvider, c.big); got != c.files["big.bin"] {
				t.Fatalf("the vault holds %d bytes after the second sync", len(got))
			}
		})
	}
}

// The new snapshot is visible and retention has made room before a second
// copy of the large file takes any.
func TestVaultSync_ReplacesCutCopiesLast(t *testing.T) {
	c := newCutVault(t)
	c.vm.config.RetentionCount = 1
	incr := vaultTestRun(t, c.primary.LocalProvider, c.src, c.files, c.snap)
	replaced := false
	c.vault.onUpload = func(key string) {
		if key != c.big {
			return
		}
		replaced = true
		if !vaultHas(t, c.vault, path.Join(snapshotRootDir, incr.ID, snapshotManifestKey)) {
			t.Error("the new snapshot is not visible yet")
		}
		if vaultHas(t, c.vault, path.Join(snapshotRootDir, c.snap.ID, snapshotManifestKey)) {
			t.Error("retention has not run yet")
		}
	}
	result, err := c.vm.SyncAfterBackupFrom(c.primary, incr.ID)
	if err != nil || !replaced {
		t.Fatalf("replaced %v: %v", replaced, err)
	}
	if size, ok := c.vm.vaultTotalSize(snapshotRootDir); !ok || result.TotalBytes != size {
		t.Errorf("result says %d bytes, the vault holds %d", result.TotalBytes, size)
	}
	if got := restoreVaultSnapshot(t, c.vault.LocalProvider, incr.ID); !reflect.DeepEqual(got, c.files) {
		t.Fatal("the restore from the vault alone differs")
	}
}

// Without room to unpack the file, nothing is read from primary storage.
func TestVaultSync_NoRoomToUnpackKeepsTheOldCopy(t *testing.T) {
	c := newCutVault(t)
	free := uint64(1<<30 + 3000)
	c.vm.free = func(string) (uint64, uint64, error) { return free, 0, nil }
	if _, err := c.vm.SyncAfterBackupFrom(c.primary, c.snap.ID); err != nil {
		t.Fatal(err)
	}
	if countKey(c.primary.downloads, c.big) != 0 || readObject(t, c.vault.LocalProvider, c.big) != c.cut {
		t.Fatal("the object was copied")
	}
	free++
	if _, err := c.vm.SyncAfterBackupFrom(c.primary, c.snap.ID); err != nil {
		t.Fatal(err)
	}
	if readObject(t, c.vault.LocalProvider, c.big) != c.files["big.bin"] {
		t.Fatal("the object was not copied")
	}
}

// Each case syncs twice; copies is how often the object is copied in all.
func TestVaultSync_WhichCopiesItReplaces(t *testing.T) {
	lowerVaultCutLength(t)
	long := strings.Repeat("0123456789", 300)
	for _, tc := range []struct {
		name           string
		leaf           string
		size           int64
		volatile       bool
		primary, vault string
		looked         bool
		copies         int
	}{
		{"file up to the threshold", "f.gz", testCutLength, false, long, long[:testCutLength], false, 0},
		{"object stored uncompressed", "f", 3000, false, long, long[:testCutLength], false, 0},
		{"length the old limit did not produce", "f.gz", 3000, false, long, long[:500], true, 0},
		{"changing file, cut", "f.gz", 3000, true, long[:2500], long[:testCutLength], true, 1},
		{"changing file without the mark, cut", "f.gz", 3000, false, long[:2500], long[:testCutLength], true, 1},
		// The length of a cut copy modulo 2^32 can equal the right one (6 GiB).
		{"cut copy of the right length", "f.gz", 3000, false, long[:testCutLength], long[1 : testCutLength+1], true, 1},
		// The entry says 3000, but this is all primary storage holds. A right
		// copy of a 6 GiB file looks the same: its length ends in 2 GiB.
		{"changing file, right copy", "f.gz", 3000, true, long[:testCutLength], long[:testCutLength], true, 0},
		{"changing file without the mark, right copy", "f.gz", 3000, false, long[:testCutLength], long[:testCutLength], true, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			primary := &storeCalls{LocalProvider: privateTestLocalProvider(t, t.TempDir())}
			vm, store := newVaultTestManager(t, primary, 5)
			vault := &storeCalls{LocalProvider: store}
			vm.vault = vault
			id := newSnapshotID()
			key := path.Join(snapshotRootDir, id, "files", tc.leaf)
			putString(t, primary.LocalProvider, key, tc.primary)
			putString(t, store, key, tc.vault)
			uploadVaultJSON(t, primary.LocalProvider, path.Join(snapshotRootDir, id, snapshotManifestKey), &Snapshot{
				ID: id, Files: []SnapshotFile{{SourcePath: "/f", BackupPath: key, Size: tc.size, Volatile: tc.volatile}},
			})
			for range 2 {
				if _, err := vm.SyncSnapshot(id); err != nil {
					t.Fatal(err)
				}
			}
			if r, w := countKey(primary.downloads, key), countKey(vault.uploads, key); r != tc.copies || w != tc.copies {
				t.Errorf("read %d and written %d times, want %d", r, w, tc.copies)
			}
			if looked := len(vault.trailers) > 0; looked != tc.looked {
				t.Errorf("trailers read: %v", vault.trailers)
			}
		})
	}
}

// Only a local primary ever returned a cut object, so with any other one the
// sync reads nothing more than before.
func TestVaultSync_OtherPrimaryCostsNoRead(t *testing.T) {
	c := newCutVault(t)
	primary := &syncDownloadRecorder{BackupProvider: c.primary}
	if _, err := c.vm.SyncAfterBackupFrom(primary, c.snap.ID); err != nil {
		t.Fatal(err)
	}
	if len(c.vault.trailers) != 0 || countKey(c.primary.downloads, c.big) != 0 {
		t.Errorf("trailers %v, downloads %v", c.vault.trailers, c.primary.downloads)
	}
}

// The real sizes: a vault copy an earlier version cut at 2 GiB is replaced,
// and the vault alone restores the file.
func TestVaultSync_ReplacesACopyCutAt2GiB(t *testing.T) {
	if testing.Short() || raceEnabled {
		t.Skip("packs and unpacks a 2 GiB file several times")
	}
	src := filepath.Join(t.TempDir(), "disk.img")
	const size = 2<<30 + 5<<20
	writeSparseFile(t, src, size)
	primary := privateTestLocalProvider(t, t.TempDir())
	snap, err := CreateSnapshot(primary, []backupFile{{sourcePath: src, snapshotPath: "disk.img", size: size}})
	if err != nil {
		t.Fatal(err)
	}
	want, err := SHA256File(src)
	if err != nil {
		t.Fatal(err)
	}
	vm, vault := newVaultTestManager(t, primary, 5)
	if err := os.Truncate(src, 2<<30); err != nil {
		t.Fatal(err)
	}
	if err := vault.Upload(src, snap.Files[0].BackupPath); err != nil {
		t.Fatal(err)
	}
	if _, err := vm.SyncSnapshot(snap.ID); err != nil {
		t.Fatal(err)
	}
	target := t.TempDir()
	res, err := restoreWith(t, vault, snap.ID, nil, target, t.TempDir())
	if err != nil || res.Status != "completed" {
		t.Fatalf("restore: %+v %v", res, err)
	}
	if sum, err := SHA256File(findFile(t, target, "disk.img")); err != nil || sum != want {
		t.Fatalf("restored file differs: %s %v", sum, err)
	}
}
