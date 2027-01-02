package backup

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/integrity"
)

// restoreWithRoom restores three small files and one of 4,000 bytes while the
// drive for temporary files reports the given free space.
func restoreWithRoom(t *testing.T, free uint64, spaceErr error, fail func(key string) error) (*RestoreResult, *gatedProvider, string, RestoreConfig) {
	t.Helper()
	oldBudget, oldSpace := restoreStagedBytesBudget, driveSpace
	restoreStagedBytesBudget = 2500
	t.Cleanup(func() { restoreStagedBytesBudget, driveSpace = oldBudget, oldSpace })

	entries := numberedEntries(3)
	entries = append(entries[:1:1], append([]restoreEntry{{source: "big", key: "big", content: strings.Repeat("B", 4000)}}, entries[1:]...)...)
	base, snapID := writeRestoreSnapshot(t, entries)
	provider := newGatedProvider(base)
	provider.fail = fail
	cfg := RestoreConfig{SnapshotID: snapID, TargetPath: t.TempDir(), WorkRoot: t.TempDir()}
	measured := ""
	driveSpace = func(dir string) (uint64, uint64, error) {
		measured = dir
		return free, 1 << 40, spaceErr
	}
	result, err := RestoreFromSnapshot(provider, cfg, nil)
	if err != nil {
		t.Fatalf("restore: %v", err)
	}
	if !strings.HasPrefix(measured, cfg.WorkRoot+string(filepath.Separator)) {
		t.Errorf("measured %q, want the folder for temporary files below %q", measured, cfg.WorkRoot)
	}
	return result, provider, resolveTargetPath(cfg.TargetPath, "/original/big"), cfg
}

const bigKey = "snapshots/test-snap-content/files/big.gz"

func wantNoRoomWarning(t *testing.T, result *RestoreResult, path, size string) {
	t.Helper()
	if result.Status != "partial" || result.FilesRestored != 3 || result.FilesFailed != 1 || len(result.FailedFiles) != 1 || result.FailedFiles[0] != path {
		t.Fatalf("status=%s restored=%d failed=%d %v, want partial with only %s failed", result.Status, result.FilesRestored, result.FilesFailed, result.FailedFiles, path)
	}
	all := strings.Join(result.Warnings, "\n")
	for _, want := range []string{
		"Could not restore " + path + " because ",
		" does not have enough free space for its temporary copy (" + size + ").",
		"Free up space on this drive, then run the restore again.",
	} {
		if strings.Count(all, want) != 1 {
			t.Errorf("warnings %q, want once: %q", all, want)
		}
	}
}

// A file that cannot fit on the drive for temporary files is not downloaded:
// it would fill the drive and fail anyway. The others are restored, the result
// names the reason, and the same restore later brings the file.
func TestRestoreContent_FileThatCannotFitIsNotDownloaded(t *testing.T) {
	result, provider, target, cfg := restoreWithRoom(t, 3999, nil, nil)
	wantNoRoomWarning(t, result, "/original/big", "3.9 KiB")
	if n := provider.count(bigKey); n != 0 {
		t.Errorf("downloaded %d times, want 0", n)
	}

	driveSpace = func(string) (uint64, uint64, error) { return 1 << 30, 1 << 40, nil }
	again, err := RestoreFromSnapshot(provider, cfg, nil)
	if err != nil || again.Status != "completed" || again.FilesRestored != 4 {
		t.Fatalf("second run: %+v (err %v), want completed with 4 files", again, err)
	}
	if got, err := os.ReadFile(target); err != nil || len(got) != 4000 {
		t.Fatalf("big file: %d bytes (err %v)", len(got), err)
	}
}

// Nothing that could be restored before is refused now.
func TestRestoreContent_FileThatJustFitsIsRestored(t *testing.T) {
	for name, c := range map[string]struct {
		free uint64
		err  error
	}{
		"exactly as large as the free space": {free: 4000},
		"free space not known":               {err: errors.New("no answer")},
	} {
		t.Run(name, func(t *testing.T) {
			result, _, target, _ := restoreWithRoom(t, c.free, c.err, nil)
			if result.Status != "completed" || result.FilesRestored != 4 || len(result.Warnings) != 0 {
				t.Fatalf("status=%s restored=%d failed=%v warnings=%v", result.Status, result.FilesRestored, result.FailedFiles, result.Warnings)
			}
			if got, err := os.ReadFile(target); err != nil || len(got) != 4000 {
				t.Fatalf("big file: %d bytes (err %v)", len(got), err)
			}
		})
	}
}

// Another program can take the room while a file is downloading.
func TestRestoreContent_DriveFullDuringDownloadIsNamed(t *testing.T) {
	result, _, _, _ := restoreWithRoom(t, 1<<30, nil, func(key string) error {
		if key == bigKey {
			return &fs.PathError{Op: "write", Path: "staged", Err: syscall.ENOSPC}
		}
		return nil
	})
	wantNoRoomWarning(t, result, "/original/big", "3.9 KiB")
}

// Any other failed download is still only listed as failed.
func TestRestoreContent_OtherFailureDoesNotBlameTheDrive(t *testing.T) {
	result, _, _, _ := restoreWithRoom(t, 1<<30, nil, func(key string) error {
		if key == bigKey {
			return errors.New("injected download failure")
		}
		return nil
	})
	if result.Status != "partial" || result.FilesFailed != 1 || len(result.Warnings) != 0 {
		t.Fatalf("status=%s failed=%v warnings=%v", result.Status, result.FailedFiles, result.Warnings)
	}
}

// A computer that went down during a large download leaves part of the file
// behind. The next run writes over it, so its bytes count as free.
func TestRestoreContent_LeftoverOfTheSameFileCountsAsFree(t *testing.T) {
	oldBudget, oldSpace := restoreStagedBytesBudget, driveSpace
	restoreStagedBytesBudget = 2500
	defer func() { restoreStagedBytesBudget, driveSpace = oldBudget, oldSpace }()
	base, snapID := writeRestoreSnapshot(t, []restoreEntry{{source: "big", key: "big", content: strings.Repeat("B", 4000)}})
	cfg := RestoreConfig{SnapshotID: snapID, TargetPath: t.TempDir(), WorkRoot: t.TempDir()}
	stagingDir, err := restoreStagingDir(cfg, filepath.Join(cfg.WorkRoot, "restore-work"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(stagingDir, 0o700); err != nil {
		t.Fatal(err)
	}
	leftover := filepath.Join(stagingDir, stagingFileName(bigKey))
	if err := os.WriteFile(leftover, make([]byte, 3000), 0o600); err != nil {
		t.Fatal(err)
	}
	driveSpace = func(string) (uint64, uint64, error) {
		return 5000 - uint64(max(localFileSize(leftover), 0)), 1 << 40, nil
	}
	result, err := RestoreFromSnapshot(base, cfg, nil)
	if err != nil || result.Status != "completed" || result.FilesRestored != 1 {
		t.Fatalf("result %+v (err %v), want completed", result, err)
	}
}

// Small files are staged beside each other and give their room back, so the
// free space of one moment says nothing about them.
func TestRestoreContent_SmallFilesAreAlwaysTried(t *testing.T) {
	oldSpace := driveSpace
	driveSpace = func(string) (uint64, uint64, error) { return 1, 1 << 40, nil }
	defer func() { driveSpace = oldSpace }()
	base, snapID := writeRestoreSnapshot(t, numberedEntries(12))
	result, err := RestoreFromSnapshot(base, RestoreConfig{SnapshotID: snapID, TargetPath: t.TempDir(), WorkRoot: t.TempDir()}, nil)
	if err != nil || result.Status != "completed" || result.FilesRestored != 12 {
		t.Fatalf("result %+v (err %v), want completed with 12 files", result, err)
	}
}

// A file that fails its content check keeps that reason.
func TestRestoreContent_ContentCheckComesBeforeTheDrive(t *testing.T) {
	result, _, _, _ := restoreWithRoom(t, 1<<30, nil, func(key string) error {
		if key == bigKey {
			return errors.Join(integrity.ErrSizeMismatch, syscall.ENOSPC)
		}
		return nil
	})
	if len(result.Warnings) != 1 || !strings.Contains(result.Warnings[0], "failed size check") {
		t.Fatalf("warnings %q, want only the size check", result.Warnings)
	}
}

func TestContentRestorer_Fits(t *testing.T) {
	oldBudget, oldSpace := restoreStagedBytesBudget, driveSpace
	restoreStagedBytesBudget = 2500
	driveSpace = func(string) (uint64, uint64, error) { return 3000, 1 << 40, nil }
	defer func() { restoreStagedBytesBudget, driveSpace = oldBudget, oldSpace }()
	c := &contentRestorer{stagingDir: t.TempDir()}
	slot := func(f SnapshotFile) contentSlot {
		return contentSlot{file: f, stagingFile: filepath.Join(c.stagingDir, "f")}
	}
	if err := c.fits(slot(SnapshotFile{Size: 4000})); !errors.Is(err, errNoRoom) {
		t.Errorf("4,000 bytes with 3,000 free: %v, want errNoRoom", err)
	}
	// A file that changed during the backup can be stored with fewer bytes
	// than its entry says.
	if err := c.fits(slot(SnapshotFile{Size: 4000, Volatile: true})); err != nil {
		t.Errorf("volatile file: %v, want it tried", err)
	}

	// Once the run has ended, the file has no verdict.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if got := c.fetchAndVerify(ctx, slot(SnapshotFile{Size: 4000})); !got.interrupted || got.failed {
		t.Errorf("after a stop: %+v, want interrupted", got)
	}
}

func TestDriveName_VolumeWithoutLetter(t *testing.T) {
	if got := driveName(`\\?\Volume{0b1c}\work`); got != "the drive for temporary files" {
		t.Errorf("driveName = %q", got)
	}
}
