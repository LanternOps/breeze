package backup

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/integrity"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

const mib = 1 << 20

// fakeVolume is a small drive: files below dir and what other programs use
// count against its size.
type fakeVolume struct {
	dir    string
	total  int64
	other  atomic.Int64
	lowest atomic.Int64
	// open, when set, holds the size of every file seen: another program
	// keeps removed files open, so their room does not come back.
	open map[string]int64
	mu   sync.Mutex
}

func (v *fakeVolume) free() int64 {
	v.mu.Lock()
	defer v.mu.Unlock()
	used := v.other.Load()
	_ = filepath.WalkDir(v.dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil // removed meanwhile
		}
		if info, err := d.Info(); err == nil && info.Mode().IsRegular() {
			if v.open != nil {
				v.open[path] = info.Size()
			} else {
				used += info.Size()
			}
		}
		return nil
	})
	for _, size := range v.open {
		used += size
	}
	free := max(v.total-used, 0)
	for low := v.lowest.Load(); free < low && !v.lowest.CompareAndSwap(low, free); low = v.lowest.Load() {
	}
	return free
}

// newFakeVolume makes a drive of 100 MiB, of which 10 MiB must stay free,
// with room for the given number of bytes beside that.
func newFakeVolume(t *testing.T, room int64) *fakeVolume {
	t.Helper()
	v := &fakeVolume{dir: t.TempDir(), total: 100 * mib}
	v.lowest.Store(v.total)
	v.other.Store(v.total - 10*mib - room)
	old := driveSpace
	driveSpace = func(string) (uint64, uint64, error) {
		return uint64(v.free()), uint64(v.total), nil
	}
	t.Cleanup(func() {
		driveSpace = old
		if n := len(workDrive.held); n != 0 {
			t.Errorf("%d files still hold room after the run", n)
		}
	})
	return v
}

// newLargeFakeVolume makes a drive of 1000 GiB, of which a test restore leaves
// 50 GiB free, with the given number of bytes free.
func newLargeFakeVolume(t *testing.T, free int64) *fakeVolume {
	v := newFakeVolume(t, 0)
	v.total = 1000 << 30
	v.lowest.Store(v.total)
	v.other.Store(v.total - free)
	return v
}

// fileStore only downloads into files, 1 MiB at a time, as every production
// provider does it.
type fileStore struct {
	vol      *fakeVolume
	manifest []byte
	sizes    map[string]int64
	// begin runs as an object's download starts, chunk after each MiB.
	begin         func(ctx context.Context, key, dest string) error
	chunk         func(key string, written int64)
	afterMain     func() // after the manifest
	manifestErr   error
	manifestRead  bool
	manifestBytes int
	mu            sync.Mutex
	started       map[string]int64 // key to bytes written
	running, top  int
}

func newFileStore(t *testing.T, vol *fakeVolume, sizes ...int64) *fileStore {
	t.Helper()
	s := &fileStore{vol: vol, sizes: map[string]int64{}, started: map[string]int64{}}
	snap := Snapshot{ID: "room"}
	for i, size := range sizes {
		key := path.Join("snapshots/room/files", fmt.Sprintf("f%04d", i))
		s.sizes[key] = size
		snap.Files = append(snap.Files, SnapshotFile{SourcePath: fmt.Sprintf("/data/f%04d", i), BackupPath: key, Size: size})
	}
	var err error
	if s.manifest, err = json.Marshal(snap); err != nil {
		t.Fatal(err)
	}
	return s
}

func fileKey(i int) string { return fmt.Sprintf("snapshots/room/files/f%04d", i) }

func (s *fileStore) Upload(string, string) error        { return nil }
func (s *fileStore) List(string) ([]string, error)      { return nil, nil }
func (s *fileStore) Delete(string) error                { return nil }
func (s *fileStore) Download(key, dest string) error    { return errors.New("not used") }
func (s *fileStore) written(i int) (n int64, some bool) { n, some = s.started[fileKey(i)]; return }

func (s *fileStore) DownloadContext(ctx context.Context, key, dest string) error {
	if path.Base(key) == snapshotManifestKey {
		if s.manifestErr != nil {
			return s.manifestErr
		}
		if s.afterMain != nil {
			defer s.afterMain()
		}
		f, err := os.Create(dest)
		if err != nil {
			return err
		}
		defer func() { _ = f.Close() }()
		w := providers.DownloadProgressWriter(ctx, f)
		for part := range slices.Chunk(s.manifest, mib) {
			if _, err := w.Write(part); err != nil {
				return err
			}
			s.manifestBytes += len(part)
			if s.chunk != nil {
				s.chunk(key, int64(s.manifestBytes))
			}
			if err := ctx.Err(); err != nil && s.manifestBytes < len(s.manifest) {
				return err
			}
		}
		return nil
	}
	s.mu.Lock()
	s.running++
	s.top = max(s.top, s.running)
	s.started[key] = 0
	s.mu.Unlock()
	defer func() { s.mu.Lock(); s.running--; s.mu.Unlock() }()
	if s.begin != nil {
		if err := s.begin(ctx, key, dest); err != nil {
			return err
		}
	}
	f, err := os.Create(dest)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	w := providers.DownloadProgressWriter(ctx, f)
	for left := s.sizes[key]; left > 0; {
		n, err := w.Write(make([]byte, min(left, mib)))
		if err != nil {
			return err
		}
		left -= int64(n)
		s.mu.Lock()
		s.started[key] += int64(n)
		written := s.started[key]
		s.mu.Unlock()
		if s.vol.free() == 0 {
			return &fs.PathError{Op: "write", Path: dest, Err: syscall.ENOSPC}
		}
		if s.chunk != nil {
			s.chunk(key, written)
		}
		// The last bytes of an HTTP body come with its end.
		if err := ctx.Err(); err != nil && left > 0 {
			return err
		}
	}
	return nil
}

// roomResult is what a check and a test restore both report.
type roomResult struct {
	status, err, code           string
	verified, failed, unchecked int
}

// eachWriter runs body for the two operations that write files.
func eachWriter(t *testing.T, body func(t *testing.T, run func(ctx context.Context, p providers.BackupProvider, vol *fakeVolume, opts VerifyOptions) (roomResult, error))) {
	t.Run("check", func(t *testing.T) {
		body(t, func(ctx context.Context, p providers.BackupProvider, vol *fakeVolume, opts VerifyOptions) (roomResult, error) {
			opts.WorkRoot = vol.dir
			r, err := VerifyIntegrityWithOptions(ctx, p, "room", opts)
			return roomResult{r.Status, r.Error, r.Code, r.FilesVerified, r.FilesFailed, r.FilesUnchecked}, err
		})
	})
	t.Run("test restore", func(t *testing.T) {
		body(t, func(ctx context.Context, p providers.BackupProvider, vol *fakeVolume, opts VerifyOptions) (roomResult, error) {
			r, err := TestRestoreWithOptions(ctx, p, "room", vol.dir, opts)
			return roomResult{r.Status, r.Error, r.Code, r.FilesVerified, r.FilesFailed, r.FilesUnchecked}, err
		})
	})
}

type roomRun = func(ctx context.Context, p providers.BackupProvider, vol *fakeVolume, opts VerifyOptions) (roomResult, error)

func TestKeepFree(t *testing.T) {
	const gib = 1 << 30
	for total, want := range map[uint64]uint64{
		0: 0, 50 * gib: 5 * gib, 100 * gib: 10 * gib, 150 * gib: 10 * gib,
		400 * gib: 20 * gib, 1000 * gib: 50 * gib, 8000 * gib: 50 * gib,
	} {
		if got := keepFree(total); got != want {
			t.Errorf("volume of %d GiB keeps %d, want %d", total/gib, got, want)
		}
	}
}

func TestEightLargeFilesWithRoomForTwo(t *testing.T) {
	eachWriter(t, func(t *testing.T, run roomRun) {
		vol := newFakeVolume(t, 17*mib)
		s := newFileStore(t, vol, 8*mib, 8*mib, 8*mib, 8*mib, 8*mib, 8*mib, 8*mib, 8*mib)
		two := make(chan struct{})
		var once sync.Once
		s.begin = func(ctx context.Context, _, _ string) error {
			s.mu.Lock()
			if s.running == 2 {
				once.Do(func() { close(two) })
			}
			s.mu.Unlock()
			select {
			case <-two:
			case <-time.After(20 * time.Second):
				t.Error("the second file did not start beside the first")
			}
			return nil
		}
		got, err := run(t.Context(), s, vol, VerifyOptions{})
		if err != nil || got != (roomResult{status: "passed", verified: 8}) {
			t.Fatalf("%+v, %v", got, err)
		}
		if s.top != 2 {
			t.Errorf("%d files at once, want 2", s.top)
		}
		if low := vol.lowest.Load(); low < 10*mib {
			t.Errorf("only %d bytes stayed free, want 10 MiB", low)
		}
	})
}

func TestFileLargerThanTheVolumeIsNotChecked(t *testing.T) {
	eachWriter(t, func(t *testing.T, run roomRun) {
		vol := newFakeVolume(t, 17*mib)
		s := newFileStore(t, vol, 8*mib, 3<<40, mib, 1<<40)
		progress := 0
		got, err := run(t.Context(), s, vol, VerifyOptions{Progress: func(done, _ int) { progress = done }})
		if err != nil {
			t.Fatal(err)
		}
		if _, some := s.written(1); some {
			t.Error("a file without room was started")
		}
		if got.status != "partial" || got.verified != 2 || got.failed != 0 || got.unchecked != 2 || progress != 4 {
			t.Errorf("%+v, progress %d", got, progress)
		}
		if want := "2 files (4.0 TiB) were not checked because " + driveName(vol.dir) + " does not have enough free space. Free up space on this drive, then run the"; !strings.HasPrefix(got.err, want) {
			t.Errorf("got  %q\nwant %q", got.err, want)
		}
	})
}

func TestFreeSpaceFallsDuringADownload(t *testing.T) {
	eachWriter(t, func(t *testing.T, run roomRun) {
		vol := newFakeVolume(t, 60*mib)
		s := newFileStore(t, vol, 50*mib, mib)
		s.chunk = func(key string, written int64) {
			if key == fileKey(0) && written == 16*mib-mib {
				vol.other.Add(vol.free() - 5*mib) // another program: below half of the reserve after this MiB
			}
		}
		got, err := run(t.Context(), s, vol, VerifyOptions{})
		if err != nil || got.status != "partial" || got.failed != 0 || got.unchecked == 0 {
			t.Fatalf("%+v, %v", got, err)
		}
		if n, _ := s.written(0); n > 17*mib {
			t.Errorf("wrote %d MiB after the drive ran low", n/mib)
		}
		if !strings.Contains(got.err, "does not have enough free space") {
			t.Error(got.err)
		}
	})
}

func TestDriveFullDuringAWriteIsNotAFailedFile(t *testing.T) {
	eachWriter(t, func(t *testing.T, run roomRun) {
		vol := newFakeVolume(t, 17*mib)
		s := newFileStore(t, vol, mib, mib)
		s.begin = func(_ context.Context, key, dest string) error {
			if key == fileKey(1) {
				return fmt.Errorf("failed to write s3 object to local file: %w", &fs.PathError{Op: "write", Path: dest, Err: syscall.ENOSPC})
			}
			return nil
		}
		got, err := run(t.Context(), s, vol, VerifyOptions{})
		if err != nil || got.status != "partial" || got.verified != 1 || got.failed != 0 || got.unchecked != 1 ||
			!strings.HasPrefix(got.err, "1 file (1.0 MiB) was not checked because ") {
			t.Fatalf("%+v, %v", got, err)
		}
	})
}

func TestOnlyALocalFileTakenAwayIsNotAFailedFile(t *testing.T) {
	eachWriter(t, func(t *testing.T, run roomRun) {
		vol := newFakeVolume(t, 17*mib)
		s := newFileStore(t, vol, mib, mib, mib)
		s.begin = func(_ context.Context, key, dest string) error {
			switch key {
			case fileKey(0): // the virus scanner has the temporary file
				return fmt.Errorf("local file: %w", &fs.PathError{Op: "open", Path: dest, Err: fs.ErrPermission})
			case fileKey(1): // the share with the backup refuses
				return fmt.Errorf("open backup object: %w", &fs.PathError{Op: "openat", Path: key, Err: fs.ErrPermission})
			}
			return nil
		}
		got, err := run(t.Context(), s, vol, VerifyOptions{})
		if err != nil || got.status != "partial" || got.verified != 1 || got.failed != 1 || got.unchecked != 1 ||
			!strings.HasPrefix(got.err, "1 file failed. 1 file was not checked because another program on this computer blocked the temporary files. Check the antivirus software") {
			t.Fatalf("%+v, %v", got, err)
		}
	})
}

// whileOneWaits runs then in the first file's download, long after the second
// worker has found no room.
func whileOneWaits(s *fileStore, then func() error) {
	s.begin = func(context.Context, string, string) error {
		time.Sleep(200 * time.Millisecond)
		return then()
	}
}

func TestCancelWhileAFileWaitsForRoom(t *testing.T) {
	eachWriter(t, func(t *testing.T, run roomRun) {
		vol := newFakeVolume(t, 9*mib)
		s := newFileStore(t, vol, 8*mib, 8*mib)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		whileOneWaits(s, func() error { cancel(); return ctx.Err() })
		runWithWatchdog(t, 30*time.Second, func() {
			if _, err := run(ctx, s, vol, VerifyOptions{}); !errors.Is(err, context.Canceled) {
				t.Errorf("err = %v", err)
			}
		})
		if len(s.started) != 1 {
			t.Errorf("%d files started, want 1", len(s.started))
		}
	})
}

func TestSessionEndsWhileAFileWaitsForRoom(t *testing.T) {
	eachWriter(t, func(t *testing.T, run roomRun) {
		vol := newFakeVolume(t, 9*mib)
		s := newFileStore(t, vol, 8*mib, 8*mib)
		whileOneWaits(s, func() error { return providers.ErrStorageSessionUnavailable })
		runWithWatchdog(t, 30*time.Second, func() {
			got, err := run(t.Context(), s, vol, VerifyOptions{})
			if err != nil || got.code != ResultCodeStorageSessionLost || got.failed != 0 || got.unchecked != 2 {
				t.Errorf("%+v, %v", got, err)
			}
		})
	})
}

func TestNoRoomForTheManifestOrTheLists(t *testing.T) {
	eachWriter(t, func(t *testing.T, run roomRun) {
		for name, prepare := range map[string]func(*fileStore){
			"manifest": func(s *fileStore) {
				s.vol.other.Add(mib)
				s.afterMain = func() { s.manifestRead = true }
			},
			// Below the reserve, but not below half of it: no write is stopped.
			"lists": func(s *fileStore) { s.afterMain = func() { s.manifestRead = true; s.vol.other.Add(2 * mib) } },
		} {
			t.Run(name, func(t *testing.T) {
				vol := newFakeVolume(t, mib/2)
				s := newFileStore(t, vol, make([]int64, 1500)...)
				prepare(s)
				got, err := run(t.Context(), s, vol, VerifyOptions{})
				if err != nil || got.status != "partial" || got.verified+got.failed != 0 ||
					!strings.HasPrefix(got.err, "Nothing was checked because "+driveName(vol.dir)+" does not have enough free space.") {
					t.Fatalf("%+v, %v", got, err)
				}
				if s.manifestRead != (name == "lists") {
					t.Errorf("manifest downloaded: %v", s.manifestRead)
				}
				if left, _ := filepath.Glob(filepath.Join(vol.dir, "restore-work", "*")); len(left) != 0 {
					t.Errorf("left behind: %v", left)
				}
			})
		}
	})
}

func TestDriveRunsLowBetweenTwoBatches(t *testing.T) {
	eachWriter(t, func(t *testing.T, run roomRun) {
		vol := newFakeVolume(t, 17*mib)
		s := newFileStore(t, vol, make([]int64, restoreBatch+300)...)
		var n atomic.Int64
		s.begin = func(context.Context, string, string) error {
			if n.Add(1) == restoreBatch {
				vol.other.Add(24 * mib)
			}
			return nil
		}
		got, err := run(t.Context(), s, vol, VerifyOptions{})
		if err != nil || got.status != "partial" || got.failed != 0 || got.verified != restoreBatch || got.unchecked != 300 ||
			!strings.HasPrefix(got.err, "300 files (0 B) were not checked") {
			t.Fatalf("%+v, %v", got, err)
		}
	})
}

// What a killed helper leaves must lie in the folder the sweep at start
// removes.
func TestTestRestoreWritesIntoItsOwnRunFolder(t *testing.T) {
	vol := newFakeVolume(t, 17*mib)
	s := newFileStore(t, vol, mib)
	root := filepath.Join(vol.dir, "restore-work")
	s.begin = func(_ context.Context, _, dest string) error {
		rel, err := filepath.Rel(root, dest)
		if err != nil || !strings.HasPrefix(rel, "restore-run-") {
			t.Errorf("wrote to %s", dest)
		}
		sweepRestoreScratch(root) // a second helper starts: the live run keeps its files
		if _, err := os.Stat(filepath.Dir(dest)); err != nil {
			t.Error(err)
		}
		return nil
	}
	if r, err := TestRestoreWithOptions(t.Context(), s, "room", vol.dir, VerifyOptions{}); err != nil || r.Status != "passed" || !r.CleanedUp {
		t.Fatalf("%+v, %v", r, err)
	}

	// Older helpers put the folder beside the runs.
	old := filepath.Join(root, restoreTestPrefix+"-123456")
	fresh := filepath.Join(root, restoreTestPrefix+"-654321")
	for _, dir := range []string{old, fresh} {
		if err := os.MkdirAll(filepath.Join(dir, "data"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	past := time.Now().Add(-9 * 24 * time.Hour)
	if err := os.Chtimes(old, past, past); err != nil {
		t.Fatal(err)
	}
	sweepRestoreScratch(root)
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Errorf("old test restore kept: %v", err)
	}
	if _, err := os.Stat(fresh); err != nil {
		t.Errorf("a test restore that may still run was removed: %v", err)
	}
}

// The parts of a large manifest go to the staging folder, on another drive.
func TestNoRoomNamesTheDriveThatIsFull(t *testing.T) {
	v := committedVector(t, "one")
	staging, work := t.TempDir(), t.TempDir()
	oldDir, oldSpace := providers.ManifestStagingDir, driveSpace
	t.Cleanup(func() { providers.ManifestStagingDir, driveSpace = oldDir, oldSpace })
	providers.ManifestStagingDir = func() string { return staging }
	driveSpace = func(dir string) (uint64, uint64, error) {
		if strings.HasPrefix(dir, staging) {
			return 9 * mib, 100 * mib, nil
		}
		return 90 * mib, 100 * mib, nil
	}
	r, err := VerifyIntegrityWithOptions(t.Context(), v.store(), "s1", VerifyOptions{WorkRoot: work})
	if err != nil || r.Status != "partial" || !strings.Contains(r.Error, staging) || strings.Contains(r.Error, work) {
		t.Fatalf("%+v, %v", r, err)
	}
}

// A helper that is killed during the sweep must not leave a folder that the
// next sweep does not recognize.
func TestInterruptedSweepCanBeRepeated(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs a folder this user cannot empty")
	}
	root := filepath.Join(t.TempDir(), "restore-work")
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "restore-run-0123")
	stuck := filepath.Join(dir, "breeze-restore-test-1", "data")
	if err := os.MkdirAll(stuck, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stuck, "f"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(stuck, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(stuck, 0o700) })
	owner, ready := filepath.Join(dir, "owner"), filepath.Join(dir, "ready")
	for _, mark := range []string{owner, ready} {
		if err := os.WriteFile(mark, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	sweepRestoreScratch(root)
	for _, mark := range []string{owner, ready} {
		if _, err := os.Stat(mark); err != nil {
			t.Fatalf("mark removed before the files: %v", err)
		}
	}
	if err := os.Chmod(stuck, 0o700); err != nil {
		t.Fatal(err)
	}
	sweepRestoreScratch(root)
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("folder kept: %v", err)
	}
}

func TestListsStopWhenTheDriveRunsLow(t *testing.T) {
	for name, tc := range map[string]struct {
		vol  func(*testing.T) *fakeVolume
		keep reserve
		use  int64 // what other programs write meanwhile
	}{
		"test restore": {func(t *testing.T) *fakeVolume { return newFakeVolume(t, mib) }, fileReserve, 7 * mib},
		"check":        {func(t *testing.T) *fakeVolume { return newLargeFakeVolume(t, 2<<30+mib) }, listReserve, 2 * mib},
	} {
		t.Run(name, func(t *testing.T) {
			vol := tc.vol(t)
			s := entrySpool{dir: vol.dir, room: tc.keep.left}
			defer s.close()
			add := func() {
				for range restoreBatch {
					s.add(&SnapshotFile{BackupPath: "a"})
				}
			}
			add()
			if s.err != nil {
				t.Fatal(s.err)
			}
			vol.other.Add(tc.use)
			add()
			if err := s.replay(func([]SnapshotFile) error { return nil }); !isNoRoom(err) {
				t.Fatalf("err = %v", err)
			}
		})
	}
}

func TestDriveRunsLowDuringTheManifest(t *testing.T) {
	eachWriter(t, func(t *testing.T, run roomRun) {
		vol := newFakeVolume(t, 60*mib)
		s := newFileStore(t, vol, mib)
		s.manifest = append(s.manifest, strings.Repeat(" ", 40*mib)...)
		s.chunk = func(_ string, written int64) {
			if written == 10*mib {
				vol.other.Add(56 * mib)
			}
		}
		got, err := run(t.Context(), s, vol, VerifyOptions{})
		if err != nil || got.status != "partial" || !strings.HasPrefix(got.err, "Nothing was checked because ") {
			t.Fatalf("%+v, %v", got, err)
		}
		if s.manifestBytes > 17*mib {
			t.Errorf("wrote %d MiB of the manifest", s.manifestBytes/mib)
		}
	})
}

func smallBackup(t *testing.T) providers.BackupProvider {
	t.Helper()
	content := []byte("content")
	const key = "snapshots/room/files/a"
	manifest, err := json.Marshal(Snapshot{ID: "room", Files: []SnapshotFile{{SourcePath: "/a", BackupPath: key,
		Size: int64(len(content)), Checksum: integrity.DigestBytes(content)}}})
	if err != nil {
		t.Fatal(err)
	}
	return rawStore{"snapshots/room/manifest.json": manifest, key: content}.local(t)
}

// The check writes only its lists. A test restore keeps the normal reserve.
func TestIntegrityCheckRunsOnADriveWithLittleRoom(t *testing.T) {
	p := smallBackup(t)
	vol := newLargeFakeVolume(t, 2<<30+mib)
	r, err := VerifyIntegrityWithOptions(t.Context(), p, "room", VerifyOptions{WorkRoot: vol.dir})
	if err != nil || r.Status != "passed" || r.FilesVerified != 1 {
		t.Errorf("check with little more than 2 GiB free: %+v, %v", r, err)
	}
	restored, err := TestRestoreWithOptions(t.Context(), p, "room", vol.dir, VerifyOptions{})
	if err != nil || restored.Status != "partial" || !strings.HasPrefix(restored.Error, "Nothing was checked because ") {
		t.Errorf("test restore: %+v, %v", restored, err)
	}
	vol.other.Add(2 * mib)
	r, err = VerifyIntegrityWithOptions(t.Context(), p, "room", VerifyOptions{WorkRoot: vol.dir})
	if err != nil || r.Status != "partial" || !strings.HasPrefix(r.Error, "Nothing was checked because ") {
		t.Errorf("check with less than 2 GiB free: %+v, %v", r, err)
	}
}

// A copy of a backed up file keeps the normal reserve, whatever the lists need.
func TestIntegrityCheckThroughFilesKeepsTheNormalReserve(t *testing.T) {
	vol := newLargeFakeVolume(t, 50<<30-mib)
	s := newFileStore(t, vol, mib, mib)
	r, err := VerifyIntegrityWithOptions(t.Context(), s, "room", VerifyOptions{WorkRoot: vol.dir})
	if err != nil || r.Status != "partial" || r.FilesUnchecked != 2 || !strings.HasPrefix(r.Error, "2 files (2.0 MiB) were not checked because ") {
		t.Errorf("%+v, %v", r, err)
	}
	if len(s.started) != 0 {
		t.Errorf("%d files started", len(s.started))
	}
}

// The lists never use the last 2 GiB: not the manifest while it arrives, and
// not the list made from it.
func TestIntegrityCheckMeasuresItsListsWhileWriting(t *testing.T) {
	for _, tc := range []struct {
		name  string
		room  int64 // beside the 2 GiB
		whole bool  // the manifest arrives completely
	}{{"manifest", 20 * mib, false}, {"list", 60 * mib, true}} {
		t.Run(tc.name, func(t *testing.T) {
			vol := newLargeFakeVolume(t, 2<<30+tc.room)
			s := newFileStore(t, vol, mib)
			s.manifest = append(s.manifest, strings.Repeat(" ", 40*mib)...)
			size := len(s.manifest)
			r, err := VerifyIntegrityWithOptions(t.Context(), s, "room", VerifyOptions{WorkRoot: vol.dir})
			if err != nil || r.Status != "partial" || !strings.HasPrefix(r.Error, "Nothing was checked because ") {
				t.Errorf("%+v, %v", r, err)
			}
			if (s.manifestBytes == size) != tc.whole {
				t.Errorf("wrote %d of %d bytes of the manifest", s.manifestBytes, size)
			}
			if low := vol.lowest.Load(); low < 2<<30-16*mib {
				t.Errorf("only %d MiB stayed free", low/mib)
			}
		})
	}
}

// Windows gives the room of a removed file back only when the last program
// that has it open closes it.
func TestRemovedFilesThatKeepTheirRoom(t *testing.T) {
	eachWriter(t, func(t *testing.T, run roomRun) {
		t.Run("for ever", func(t *testing.T) {
			vol := newFakeVolume(t, 18*mib)
			vol.open = map[string]int64{}
			s := newFileStore(t, vol, 8*mib, 8*mib, 8*mib, 8*mib, 8*mib, 8*mib, mib)
			runWithWatchdog(t, 30*time.Second, func() {
				got, err := run(t.Context(), s, vol, VerifyOptions{})
				if err != nil || got.status != "partial" || got.verified != 3 || got.failed != 0 || got.unchecked != 4 {
					t.Errorf("%+v, %v", got, err)
				}
			})
			if len(s.started) != 3 {
				t.Errorf("%d files started, want the 3 that fit", len(s.started))
			}
			if low := vol.lowest.Load(); low < 10*mib {
				t.Errorf("only %d bytes stayed free, want 10 MiB", low)
			}
		})
		t.Run("until another file is done", func(t *testing.T) {
			vol := newFakeVolume(t, 18*mib)
			vol.open = map[string]int64{}
			s := newFileStore(t, vol, 8*mib, 8*mib, 8*mib)
			var written atomic.Int64
			s.chunk = func(_ string, size int64) {
				if size != 8*mib {
					return
				}
				n := written.Add(1)
				for n == 1 && written.Load() < 2 {
					time.Sleep(time.Millisecond) // both use their room before the first ends
				}
				if n != 2 {
					return
				}
				for running := 2; running > 1; time.Sleep(time.Millisecond) {
					workDrive.mu.Lock()
					running = len(workDrive.held)
					workDrive.mu.Unlock()
				}
				time.Sleep(50 * time.Millisecond) // the third file looks for room and must wait
				vol.mu.Lock()
				defer vol.mu.Unlock()
				clear(vol.open) // the room of the first file comes back
			}
			runWithWatchdog(t, 30*time.Second, func() {
				got, err := run(t.Context(), s, vol, VerifyOptions{})
				if err != nil || got != (roomResult{status: "passed", verified: 3}) {
					t.Errorf("%+v, %v", got, err)
				}
			})
			if low := vol.lowest.Load(); low < 10*mib {
				t.Errorf("only %d bytes stayed free, want 10 MiB", low)
			}
		})
	})
}

// A file that arrived completely has a verdict, also when the drive ran low
// with its last bytes.
func TestDamagedFileIsFailedWhenTheDriveRunsLowAtItsEnd(t *testing.T) {
	eachWriter(t, func(t *testing.T, run roomRun) {
		vol := newFakeVolume(t, 60*mib)
		s := newFileStore(t, vol, 16*mib)
		s.manifest = bytes.Replace(s.manifest, []byte(`"size":16777216`), []byte(`"size":16777217`), 1)
		s.chunk = func(key string, written int64) {
			if key == fileKey(0) && written == 15*mib {
				vol.other.Add(vol.free() - 5*mib)
			}
		}
		got, err := run(t.Context(), s, vol, VerifyOptions{})
		if n, _ := s.written(0); n != 16*mib {
			t.Fatalf("test setup: %d bytes arrived", n)
		}
		if err != nil || got != (roomResult{status: "failed", failed: 1}) {
			t.Errorf("%+v, %v", got, err)
		}
	})
}

func TestDamagedManifestIsFailedWhenTheDriveRunsLowAtItsEnd(t *testing.T) {
	eachWriter(t, func(t *testing.T, run roomRun) {
		vol := newFakeVolume(t, 60*mib)
		s := newFileStore(t, vol, mib)
		s.manifest = append(s.manifest, bytes.Repeat([]byte(" "), 16*mib-len(s.manifest))...)
		raw := fmt.Sprintf(`{"v":1,"mode":"attested","trust":"server_verified","snapshotId":"room","objects":[
			{"role":"manifest","key":"snapshots/room/manifest.json","sha256":%q,"size":%d}]}`, integrity.DigestBytes(nil), len(s.manifest))
		e, err := integrity.Parse([]byte(raw))
		if err != nil {
			t.Fatal(err)
		}
		s.chunk = func(_ string, written int64) {
			if written == 15*mib {
				vol.other.Add(vol.free() - 5*mib)
			}
		}
		got, err := run(t.Context(), s, vol, VerifyOptions{Integrity: e})
		if err != nil || got.status != "failed" || got.code != "integrity_mismatch" {
			t.Errorf("%+v, %v", got, err)
		}
	})
}

// The vault copy is damaged and primary storage could not be read to its end:
// that says nothing about the copy in primary storage.
func TestUnreadPrimaryCopyIsNotAFailedFile(t *testing.T) {
	stores := func(t *testing.T, vol *fakeVolume, size int64) (providers.BackupProvider, *fileStore) {
		vault, primary := newFileStore(t, vol, size), newFileStore(t, vol, size)
		vault.sizes[fileKey(0)] = size - 1
		return providers.NewFallbackProvider(vault, primary), primary
	}
	e := overrideExpectation(t, "room")
	eachWriter(t, func(t *testing.T, run roomRun) {
		t.Run("session ends", func(t *testing.T) {
			vol := newFakeVolume(t, 60*mib)
			p, primary := stores(t, vol, mib)
			primary.begin = func(context.Context, string, string) error { return providers.ErrStorageSessionUnavailable }
			got, err := run(t.Context(), p, vol, VerifyOptions{Integrity: e})
			if err != nil || got.code != ResultCodeStorageSessionLost || got.failed != 0 || got.unchecked != 1 {
				t.Errorf("%+v, %v", got, err)
			}
		})
		t.Run("drive is full at the manifest", func(t *testing.T) {
			vol := newFakeVolume(t, 60*mib)
			p, primary := stores(t, vol, mib)
			raw := fmt.Sprintf(`{"v":1,"mode":"attested","trust":"server_verified","snapshotId":"room","objects":[
				{"role":"manifest","key":"snapshots/room/manifest.json","sha256":%q,"size":1}]}`, integrity.DigestBytes(nil))
			e, err := integrity.Parse([]byte(raw))
			if err != nil {
				t.Fatal(err)
			}
			primary.manifestErr = &fs.PathError{Op: "write", Path: vol.dir, Err: syscall.ENOSPC}
			got, err := run(t.Context(), p, vol, VerifyOptions{Integrity: e})
			if err != nil || got.status != "partial" || !strings.HasPrefix(got.err, "Nothing was checked because ") {
				t.Errorf("%+v, %v", got, err)
			}
		})
		t.Run("drive runs low", func(t *testing.T) {
			vol := newFakeVolume(t, 60*mib)
			p, primary := stores(t, vol, 40*mib)
			primary.chunk = func(_ string, written int64) {
				if written == mib {
					vol.other.Add(vol.free() - 5*mib)
				}
			}
			got, err := run(t.Context(), p, vol, VerifyOptions{Integrity: e})
			if err != nil || got.status != "partial" || got.failed != 0 || got.unchecked != 1 {
				t.Errorf("%+v, %v", got, err)
			}
		})
	})
	t.Run("streamed, session ends", func(t *testing.T) {
		primary := streamScript{newScriptedDownloadProvider(t, "room", 1)}
		primary.objectErr = sessionGoneFrom(0)
		vault := rawStore{primary.manifestKey: primary.manifest, "snapshots/room/files/f000.txt": []byte("damaged!!")}
		p := providers.NewFallbackProvider(vault.local(t), primary)
		r, err := VerifyIntegrityWithOptions(t.Context(), p, "room", VerifyOptions{Integrity: e})
		if err != nil || r.Code != ResultCodeStorageSessionLost || r.FilesFailed != 0 || r.FilesUnchecked != 1 {
			t.Errorf("%+v, %v", r, err)
		}
	})
}
