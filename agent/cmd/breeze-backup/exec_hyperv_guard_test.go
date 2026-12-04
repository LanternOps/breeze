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
