package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/volinfo"
)

// fastHypervGuard makes the live guard sample every few milliseconds and the
// staging removal retry without waiting, for one test.
func fastHypervGuard(t *testing.T) {
	t.Helper()
	prevInterval, prevRetry := hypervStagingGuardInterval, hypervStagingRemoveRetry
	t.Cleanup(func() { hypervStagingGuardInterval, hypervStagingRemoveRetry = prevInterval, prevRetry })
	hypervStagingGuardInterval = 5 * time.Millisecond
	hypervStagingRemoveRetry.Interval = time.Millisecond
}

// stubSpaceSequence replaces hypervVolumeSpace with one that answers next()
// and counts its calls.
func stubSpaceSequence(t *testing.T, next func(call int64) (volinfo.Info, error)) *atomic.Int64 {
	t.Helper()
	prev := hypervVolumeSpace
	t.Cleanup(func() { hypervVolumeSpace = prev })
	var calls atomic.Int64
	hypervVolumeSpace = func(string) (volinfo.Info, error) {
		return next(calls.Add(1))
	}
	return &calls
}

func TestHypervGuardFloor(t *testing.T) {
	cases := []struct{ total, want int64 }{
		{0, 5 * gib},
		{50 * gib, 5 * gib},
		{200 * gib, 10 * gib},
	}
	for _, tc := range cases {
		if got := hypervGuardFloor(tc.total); got != tc.want {
			t.Errorf("hypervGuardFloor(%s) = %s, want %s", formatGiB(tc.total), formatGiB(got), formatGiB(tc.want))
		}
	}
}

func TestWatchStagingSpace_TripsBelowFloorAndCancelsWithCause(t *testing.T) {
	fastHypervGuard(t)
	stubSpaceSequence(t, func(call int64) (volinfo.Info, error) {
		free := 100 * gib
		if call >= 3 {
			free = 3 * gib
		}
		return volinfo.Info{Root: "/stub/volume", Free: free, Total: 50 * gib}, nil
	})

	ctx, stop := watchStagingSpace(context.Background(), t.TempDir(), "the test export", 12*gib, hypervStagingRemedyAgentYAML)
	defer stop()

	select {
	case <-ctx.Done():
	case <-time.After(time.Second):
		t.Fatal("guard did not trip within 1s of free space falling below the floor")
	}
	var low *stagingVolumeLowError
	if !errors.As(context.Cause(ctx), &low) {
		t.Fatalf("cause = %v, want a *stagingVolumeLowError", context.Cause(ctx))
	}
	if low.Free != 3*gib || low.Floor != 5*gib {
		t.Fatalf("low = %+v, want Free 3 GiB and Floor 5 GiB", low)
	}
}

func TestWatchStagingSpace_ReadErrorDoesNotTrip(t *testing.T) {
	fastHypervGuard(t)
	stubSpaceSequence(t, func(call int64) (volinfo.Info, error) {
		if call <= 20 {
			return volinfo.Info{}, errors.New("transient read failure")
		}
		return volinfo.Info{Root: "/stub/volume", Free: 100 * gib, Total: 200 * gib}, nil
	})

	ctx, stop := watchStagingSpace(context.Background(), t.TempDir(), "the test export", 0, hypervStagingRemedyAgentYAML)
	defer stop()

	select {
	case <-ctx.Done():
		t.Fatalf("guard tripped on a read error: %v", context.Cause(ctx))
	case <-time.After(100 * time.Millisecond):
	}
}

func TestWatchStagingSpace_StopEndsSampling(t *testing.T) {
	fastHypervGuard(t)
	calls := stubSpaceSequence(t, func(int64) (volinfo.Info, error) {
		return volinfo.Info{Root: "/stub/volume", Free: 100 * gib, Total: 200 * gib}, nil
	})

	_, stop := watchStagingSpace(context.Background(), t.TempDir(), "the test export", 0, hypervStagingRemedyAgentYAML)
	deadline := time.Now().Add(time.Second)
	for calls.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	stop()
	stop() // idempotent
	before := calls.Load()
	time.Sleep(50 * time.Millisecond)
	if after := calls.Load(); after != before {
		t.Fatalf("guard kept sampling after stop: %d -> %d", before, after)
	}
}

// blockingExport writes one file of the export, signals started, then holds
// until its context ends, like Export-VM until VMMS is stopped.
func blockingExport(started chan<- struct{}) func(ctx context.Context, vmName, exportPath, consistencyType string) (*hyperv.BackupResult, error) {
	var once sync.Once
	return func(ctx context.Context, vmName, exportPath, consistencyType string) (*hyperv.BackupResult, error) {
		vmDir := filepath.Join(exportPath, vmName, "Virtual Hard Disks")
		if err := os.MkdirAll(vmDir, 0o755); err != nil {
			return nil, err
		}
		if err := os.WriteFile(filepath.Join(vmDir, "disk.vhdx"), []byte("partial"), 0o644); err != nil {
			return nil, err
		}
		once.Do(func() { close(started) })
		<-ctx.Done()
		return nil, ctx.Err()
	}
}

// spaceTripsAfter answers 100 GiB free until started is closed, then 3 GiB.
func spaceTripsAfter(t *testing.T, started <-chan struct{}) {
	t.Helper()
	stubSpaceSequence(t, func(int64) (volinfo.Info, error) {
		free := 100 * gib
		select {
		case <-started:
			free = 3 * gib
		default:
		}
		return volinfo.Info{Root: "/stub/volume", Free: free, Total: 50 * gib}, nil
	})
}

func runHypervBackupWithin(t *testing.T, ctx context.Context, mgr *backup.BackupManager, limit time.Duration) (string, bool) {
	t.Helper()
	type outcome struct {
		stderr  string
		success bool
	}
	done := make(chan outcome, 1)
	go func() {
		r := execHypervBackup(ctx, hypervBackupPayload(t), mgr)
		done <- outcome{r.Stderr, r.Success}
	}()
	select {
	case o := <-done:
		return o.stderr, o.success
	case <-time.After(limit):
		t.Fatalf("execHypervBackup did not return within %s", limit)
		return "", false
	}
}

func TestExecHypervBackup_GuardAbortsExportRemovesStagingAndReportsVolume(t *testing.T) {
	mgr, _, stagingBase := newStagedManager(t)
	fastHypervGuard(t)
	started := make(chan struct{})
	stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(0), nil, blockingExport(started))
	spaceTripsAfter(t, started)

	stderr, success := runHypervBackupWithin(t, context.Background(), mgr, 2*time.Second)

	if success {
		t.Fatal("expected the guard to fail the backup")
	}
	if !strings.HasPrefix(stderr, "staging_volume_low: ") {
		t.Fatalf("error %q does not start with the staging_volume_low token", stderr)
	}
	for _, want := range []string{"/stub/volume", "fell to 3.0 GiB"} {
		if !strings.Contains(stderr, want) {
			t.Fatalf("error %q does not mention %q", stderr, want)
		}
	}
	assertNoHypervStagingLeft(t, stagingBase)
}

// guardUploadProvider is a provider whose uploads hold until their context
// ends, signalling started on the first one.
type guardUploadProvider struct {
	providers.BackupProvider
	started chan struct{}
	once    sync.Once
}

func (p *guardUploadProvider) UploadWithDigest(ctx context.Context, localPath, remotePath string) (providers.UploadDigest, error) {
	p.once.Do(func() { close(p.started) })
	<-ctx.Done()
	return providers.UploadDigest{}, ctx.Err()
}

func TestExecHypervBackup_GuardAbortDuringUploadFailsTheJob(t *testing.T) {
	stagingBase := t.TempDir()
	provider := &guardUploadProvider{BackupProvider: privateTestLocalProvider(t, t.TempDir()), started: make(chan struct{})}
	mgr := backup.NewBackupManager(backup.BackupConfig{Provider: provider, StagingDir: stagingBase})
	fastHypervGuard(t)
	stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(0), nil, fakeExport(false))
	spaceTripsAfter(t, provider.started)

	stderr, success := runHypervBackupWithin(t, context.Background(), mgr, 2*time.Second)

	if success {
		t.Fatal("expected the guard to fail the backup during its upload")
	}
	if !strings.HasPrefix(stderr, "staging_volume_low: ") {
		t.Fatalf("error %q does not start with the staging_volume_low token", stderr)
	}
	assertNoHypervStagingLeft(t, stagingBase)
}

func TestExecHypervBackup_CancelledContextReportsBackupStopped(t *testing.T) {
	mgr, _, stagingBase := newStagedManager(t)
	fastHypervGuard(t)
	started := make(chan struct{})
	stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(100*gib), nil, blockingExport(started))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		<-started
		cancel()
	}()

	stderr, success := runHypervBackupWithin(t, ctx, mgr, 2*time.Second)

	if success {
		t.Fatal("expected the cancelled backup to fail")
	}
	if !strings.HasPrefix(stderr, "backup stopped:") {
		t.Fatalf("error %q does not start with %q", stderr, "backup stopped:")
	}
	assertNoHypervStagingLeft(t, stagingBase)
}

func TestRemoveHypervStagingDir_RetriesUntilRemoved(t *testing.T) {
	fastHypervGuard(t)
	prev := removeAllFn
	t.Cleanup(func() { removeAllFn = prev })

	calls := 0
	removeAllFn = func(string) error {
		calls++
		if calls <= 2 {
			return errors.New("the process cannot access the file because it is being used by another process")
		}
		return nil
	}
	if err := removeHypervStagingDir("staging"); err != nil {
		t.Fatalf("removeHypervStagingDir: %v", err)
	}
	if calls != 3 {
		t.Fatalf("removeAll called %d times, want 3", calls)
	}

	calls = 0
	removeAllFn = func(string) error {
		calls++
		return errors.New("still in use")
	}
	if err := removeHypervStagingDir("staging"); err == nil {
		t.Fatal("expected an error when the directory never goes away")
	}
	if calls != hypervStagingRemoveRetry.Attempts {
		t.Fatalf("removeAll called %d times, want %d", calls, hypervStagingRemoveRetry.Attempts)
	}
}

// blockingDownloadProvider is a provider whose cancellable downloads hold
// until their context ends, signalling started on the first one. Plain
// Download (the manifest read) passes through; downloads counts every call to
// it.
type blockingDownloadProvider struct {
	providers.BackupProvider
	started   chan struct{}
	once      sync.Once
	ctxCalls  atomic.Int64
	downloads atomic.Int64
}

func (p *blockingDownloadProvider) Download(remotePath, localPath string) error {
	p.downloads.Add(1)
	return p.BackupProvider.Download(remotePath, localPath)
}

func (p *blockingDownloadProvider) DownloadContext(ctx context.Context, remotePath, localPath string) error {
	p.ctxCalls.Add(1)
	p.once.Do(func() { close(p.started) })
	<-ctx.Done()
	return ctx.Err()
}

// newBlockingRestoreManager publishes a 1 GiB-sized test snapshot and returns
// a manager whose provider blocks every export-file download.
func newBlockingRestoreManager(t *testing.T, snapshotID string) (*backup.BackupManager, *blockingDownloadProvider, string) {
	t.Helper()
	stagingBase := t.TempDir()
	provider := &blockingDownloadProvider{BackupProvider: privateTestLocalProvider(t, t.TempDir()), started: make(chan struct{})}
	uploadHypervTestSnapshot(t, provider.BackupProvider, snapshotID, 1*gib)
	mgr := backup.NewBackupManager(backup.BackupConfig{Provider: provider, StagingDir: stagingBase})
	return mgr, provider, stagingBase
}

func runHypervRestoreWithin(t *testing.T, ctx context.Context, payload []byte, mgr *backup.BackupManager, limit time.Duration) (string, bool) {
	t.Helper()
	type outcome struct {
		stderr  string
		success bool
	}
	done := make(chan outcome, 1)
	go func() {
		r := execHypervRestore(ctx, payload, mgr)
		done <- outcome{r.Stderr, r.Success}
	}()
	select {
	case o := <-done:
		return o.stderr, o.success
	case <-time.After(limit):
		t.Fatalf("execHypervRestore did not return within %s", limit)
		return "", false
	}
}

func TestExecHypervRestore_GuardAbortsDownloadAndRemovesStaging(t *testing.T) {
	mgr, provider, stagingBase := newBlockingRestoreManager(t, "hv-restore-guard")
	importDir := t.TempDir()
	fastHypervGuard(t)
	rec := stubHypervSeams(t, nil, constFree(0), func() (string, error) { return importDir, nil }, nil)
	spaceTripsAfter(t, provider.started)

	stderr, success := runHypervRestoreWithin(t, context.Background(), hypervRestorePayload(t, "hv-restore-guard"), mgr, 2*time.Second)

	if success {
		t.Fatal("expected the guard to fail the restore")
	}
	if !strings.HasPrefix(stderr, "staging_volume_low: ") {
		t.Fatalf("error %q does not start with the staging_volume_low token", stderr)
	}
	for _, want := range []string{"/stub/volume", "fell to 3.0 GiB", `snapshot "hv-restore-guard"`} {
		if !strings.Contains(stderr, want) {
			t.Fatalf("error %q does not mention %q", stderr, want)
		}
	}
	if rec.importCalls != 0 {
		t.Fatalf("Import-VM ran %d time(s) after the guard stopped the download", rec.importCalls)
	}
	assertNoHypervStagingLeft(t, stagingBase)
}

func TestRestoreHypervSnapshotFiles_UsesContextDownloader(t *testing.T) {
	storeDir := t.TempDir()
	provider := &blockingDownloadProvider{BackupProvider: privateTestLocalProvider(t, storeDir), started: make(chan struct{})}
	uploadHypervTestSnapshot(t, provider.BackupProvider, "hv-ctx-download", 1*gib)
	manifest, err := downloadHypervSnapshotManifest("hv-ctx-download", provider.BackupProvider)
	if err != nil {
		t.Fatalf("manifest: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	_, err = restoreHypervSnapshotFiles(ctx, provider, manifest, t.TempDir(), nil)

	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want one wrapping context.Canceled", err)
	}
	if provider.ctxCalls.Load() == 0 {
		t.Fatal("the cancellable DownloadContext was never used")
	}
	if n := provider.downloads.Load(); n != 0 {
		t.Fatalf("the uncancellable Download ran %d time(s)", n)
	}
}

func TestExecHypervRestore_CancelledContextReportsBackupStopped(t *testing.T) {
	mgr, provider, stagingBase := newBlockingRestoreManager(t, "hv-restore-cancel")
	importDir := t.TempDir()
	fastHypervGuard(t)
	rec := stubHypervSeams(t, nil, constFree(100*gib), func() (string, error) { return importDir, nil }, nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		<-provider.started
		cancel()
	}()

	stderr, success := runHypervRestoreWithin(t, ctx, hypervRestorePayload(t, "hv-restore-cancel"), mgr, 2*time.Second)

	if success {
		t.Fatal("expected the cancelled restore to fail")
	}
	if !strings.HasPrefix(stderr, "backup stopped:") {
		t.Fatalf("error %q does not start with %q", stderr, "backup stopped:")
	}
	if rec.importCalls != 0 {
		t.Fatalf("Import-VM ran %d time(s) after the restore was cancelled", rec.importCalls)
	}
	assertNoHypervStagingLeft(t, stagingBase)
}

// cancelAfterDownloadProvider completes each download, then cancels the run,
// so the stop lands between the download and Import-VM.
type cancelAfterDownloadProvider struct {
	providers.BackupProvider
	cancel context.CancelFunc
}

func (p *cancelAfterDownloadProvider) DownloadContext(ctx context.Context, remotePath, localPath string) error {
	err := p.Download(remotePath, localPath)
	p.cancel()
	return err
}

func TestExecHypervRestore_CancelledAfterDownloadDoesNotStartImport(t *testing.T) {
	stagingBase := t.TempDir()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	provider := &cancelAfterDownloadProvider{BackupProvider: privateTestLocalProvider(t, t.TempDir()), cancel: cancel}
	uploadHypervTestSnapshot(t, provider.BackupProvider, "hv-restore-late-cancel", 1*gib)
	mgr := backup.NewBackupManager(backup.BackupConfig{Provider: provider, StagingDir: stagingBase})
	importDir := t.TempDir()
	rec := stubHypervSeams(t, nil, constFree(100*gib), func() (string, error) { return importDir, nil }, nil)

	stderr, success := runHypervRestoreWithin(t, ctx, hypervRestorePayload(t, "hv-restore-late-cancel"), mgr, 2*time.Second)

	if success || !strings.HasPrefix(stderr, "backup stopped:") {
		t.Fatalf("success=%v stderr=%q, want a 'backup stopped:' failure", success, stderr)
	}
	if rec.importCalls != 0 {
		t.Fatalf("Import-VM ran %d time(s) after the restore was cancelled", rec.importCalls)
	}
	assertNoHypervStagingLeft(t, stagingBase)
}

// #13126 finding 5: the note for a staging directory that could not be
// removed is appended to the failure's own line, which the server classifies
// as a whole. It must not quote the removal error ("being used by another
// process", "Access is denied"), or a stop or an ordinary export failure
// reads as "Files could not be read". The error goes to the log.
func TestFinishHypervStaging_CleanupNoteKeepsTheFailureCategory(t *testing.T) {
	logs := captureLog(t)
	fastHypervGuard(t)
	prev := removeAllFn
	t.Cleanup(func() { removeAllFn = prev })
	const removeErr = "The process cannot access the file because it is being used by another process."
	removeAllFn = func(dir string) error { return errors.New("remove " + dir + ": " + removeErr) }
	dir := filepath.Join(t.TempDir(), "breeze-hyperv-1234567890")
	const stopMsg = `backup stopped: the Hyper-V export of VM "Accounting VM" was cancelled; the partial export was removed`

	res := fail(stopMsg)
	finishHypervStaging(&res, dir)

	if !strings.HasPrefix(res.Stderr, stopMsg) {
		t.Fatalf("stderr %q no longer starts with the stop message", res.Stderr)
	}
	if !strings.Contains(res.Stderr, dir) || !strings.Contains(res.Stderr, "could not be removed yet") {
		t.Fatalf("stderr %q does not name the staging directory left behind", res.Stderr)
	}
	for _, banned := range []string{removeErr, "being used by another process", "Access is denied", "\n"} {
		if strings.Contains(res.Stderr, banned) {
			t.Errorf("stderr %q contains %q", res.Stderr, banned)
		}
	}
	if !strings.Contains(logs.String(), "being used by another process") {
		t.Errorf("the removal error was not logged; log:\n%s", logs.String())
	}

	succeeded := ok("{}")
	finishHypervStaging(&succeeded, dir)
	if succeeded.Stderr != "" {
		t.Fatalf("a successful result gained a note: %q", succeeded.Stderr)
	}
}

// #13126 finding 6: with no size estimate the abort read "needs about
// unknown"; it drops the size clause instead.
func TestStagingVolumeLowError_WordsAnUnknownSizeNaturally(t *testing.T) {
	base := stagingVolumeLowError{
		Operation: `the Hyper-V export of VM "Accounting VM"`, Dir: `D:\Staging\breeze-hyperv-1`, Root: `D:\`,
		Free: 3 * gib, Floor: 25 * gib, Remedy: `Free up space on D:\`,
	}

	unknown := base
	msg := unknown.Error()
	if strings.Contains(msg, "unknown") || strings.Contains(msg, "needs about") {
		t.Fatalf("message %q still states a size it does not know", msg)
	}
	if !strings.Contains(msg, `below the 25.0 GiB floor (staging in D:\Staging\breeze-hyperv-1). The partial copy was removed.`) {
		t.Fatalf("message %q does not name the staging directory on its own", msg)
	}

	known := base
	known.Need = 41 * gib
	if msg := known.Error(); !strings.Contains(msg, `(staging in D:\Staging\breeze-hyperv-1 needs about 41.0 GiB)`) {
		t.Fatalf("message %q lost the known size", msg)
	}
}

// An export can fill the volume and fail on its own between two guard
// samples; VMMS then deletes its partial files, so a later sample sees
// plenty of room. The disk-full error itself must decide the category.
func TestExecHypervBackup_ExportThatRanOutOfSpaceIsStagingVolumeLow(t *testing.T) {
	for _, msg := range []string{
		"Export-VM : Failed to copy files during export.\nThere is not enough disk space for copy under 'S:\\staging\\x'.\nFailed to copy files: There is not enough space on the disk. (0x80070070).\nRequired space is 6148.05 MB and available space is 1024.00 MB.",
		"export failed: Virtual machine failed to export: THERE IS NOT ENOUGH SPACE ON THE DISK",
		"Export-VM : An error occurred (0x80070070)",
	} {
		mgr, _, stagingBase := newStagedManager(t)
		export := func(context.Context, string, string, string) (*hyperv.BackupResult, error) {
			return nil, errors.New(msg)
		}
		stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(100*gib), nil, export)

		stderr, success := runHypervBackupWithin(t, context.Background(), mgr, 2*time.Second)

		if success {
			t.Fatalf("%q: expected the backup to fail", msg)
		}
		if !strings.HasPrefix(stderr, "staging_volume_low: ") {
			t.Fatalf("error %q does not start with the staging_volume_low token", stderr)
		}
		if strings.Contains(msg, "0x80070070") && !strings.Contains(stderr, "0x80070070") {
			t.Fatalf("error %q does not quote the disk-full line of %q", stderr, msg)
		}
		if !strings.Contains(stderr, "ran out of space") || !strings.Contains(stderr, "backup_staging_dir") {
			t.Fatalf("error %q does not say the volume ran out of space and how to fix it", stderr)
		}
		assertNoHypervStagingLeft(t, stagingBase)
	}
}

func TestExecHypervBackup_OtherExportFailureIsNotStagingVolumeLow(t *testing.T) {
	mgr, _, _ := newStagedManager(t)
	export := func(context.Context, string, string, string) (*hyperv.BackupResult, error) {
		return nil, errors.New("Export-VM : The virtual machine is in an invalid state for this operation")
	}
	stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(100*gib), nil, export)

	stderr, _ := runHypervBackupWithin(t, context.Background(), mgr, 2*time.Second)

	if strings.Contains(stderr, "staging_volume_low") {
		t.Fatalf("error %q wrongly carries the staging_volume_low token", stderr)
	}
}
