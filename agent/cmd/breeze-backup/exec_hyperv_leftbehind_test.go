package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// #13126 finding 1: a stop or a guard abort is reported in its own words, and
// those words used to drop what the stopped export left behind on the host —
// a VM still Saved, an export job still running.

// syncBuffer is a log sink the helper's goroutines may write concurrently.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// captureLog sends slog's default logger to a buffer for one test.
func captureLog(t *testing.T) *syncBuffer {
	t.Helper()
	buf := &syncBuffer{}
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return buf
}

// exportLeavingBehind blocks like Export-VM until its context ends, then fails
// the way exportVMWith does when its cleanup after the stop also failed.
func exportLeavingBehind(started chan<- struct{}, left func(vmName string) *hyperv.ExportLeftBehind) func(ctx context.Context, vmName, exportPath, consistencyType string) (*hyperv.BackupResult, error) {
	block := blockingExport(started)
	return func(ctx context.Context, vmName, exportPath, consistencyType string) (*hyperv.BackupResult, error) {
		_, err := block(ctx, vmName, exportPath, consistencyType)
		return nil, fmt.Errorf("%w: %w; %w", hyperv.ErrExportFailed, err, left(vmName))
	}
}

func TestExecHypervBackup_StopReportsAVMLeftSavedAndLogsTheError(t *testing.T) {
	logs := captureLog(t)
	mgr, _, stagingBase := newStagedManager(t)
	fastHypervGuard(t)
	started := make(chan struct{})
	stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(100*gib), nil,
		exportLeavingBehind(started, func(vm string) *hyperv.ExportLeftBehind {
			return &hyperv.ExportLeftBehind{VMName: vm, RestartErr: errors.New("Start-VM : start refused")}
		}))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		<-started
		cancel()
	}()

	stderr, success := runHypervBackupWithin(t, ctx, mgr, 2*time.Second)

	if success || !strings.HasPrefix(stderr, "backup stopped:") {
		t.Fatalf("success=%v stderr=%q, want a 'backup stopped:' failure", success, stderr)
	}
	for _, want := range []string{`VM "Accounting VM"`, "still in the Saved state", "start it in Hyper-V Manager"} {
		if !strings.Contains(stderr, want) {
			t.Errorf("stop message %q does not say %q", stderr, want)
		}
	}
	if strings.Contains(stderr, "start refused") {
		t.Errorf("stop message %q quotes the raw PowerShell error", stderr)
	}
	if !strings.Contains(logs.String(), "start refused") {
		t.Errorf("the underlying error was not logged; log:\n%s", logs.String())
	}
	assertNoHypervStagingLeft(t, stagingBase)
}

func TestExecHypervBackup_GuardAbortReportsAnExportJobStillRunning(t *testing.T) {
	mgr, _, stagingBase := newStagedManager(t)
	fastHypervGuard(t)
	started := make(chan struct{})
	stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(0), nil,
		exportLeavingBehind(started, func(vm string) *hyperv.ExportLeftBehind {
			return &hyperv.ExportLeftBehind{VMName: vm, JobStopErr: errors.New("the Hyper-V export job did not stop within 60 seconds")}
		}))
	spaceTripsAfter(t, started)

	stderr, success := runHypervBackupWithin(t, context.Background(), mgr, 2*time.Second)

	if success || !strings.HasPrefix(stderr, "staging_volume_low: ") {
		t.Fatalf("success=%v stderr=%q, want a staging_volume_low failure", success, stderr)
	}
	for _, want := range []string{"fell to 3.0 GiB", "could not be stopped and may still be running", "Hyper-V Manager"} {
		if !strings.Contains(stderr, want) {
			t.Errorf("guard message %q does not say %q", stderr, want)
		}
	}
	assertNoHypervStagingLeft(t, stagingBase)
}

// A stop during the upload comes after a successful export, which may have
// left a Paused VM Saved: that must survive the stop message too.
func TestExecHypervBackup_StopDuringUploadReportsAPausedVMLeftSaved(t *testing.T) {
	stagingBase := t.TempDir()
	provider := &guardUploadProvider{BackupProvider: privateTestLocalProvider(t, t.TempDir()), started: make(chan struct{})}
	mgr := backup.NewBackupManager(backup.BackupConfig{Provider: provider, StagingDir: stagingBase})
	fastHypervGuard(t)
	export := fakeExport(false)
	stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(100*gib), nil,
		func(ctx context.Context, vmName, exportPath, consistencyType string) (*hyperv.BackupResult, error) {
			res, err := export(ctx, vmName, exportPath, consistencyType)
			if err != nil {
				return nil, err
			}
			left := &hyperv.ExportLeftBehind{VMName: vmName, PausedLeftSaved: true}
			res.LeftBehind, res.Warnings = left, left.Warnings()
			return res, nil
		})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		<-provider.started
		cancel()
	}()

	stderr, success := runHypervBackupWithin(t, ctx, mgr, 2*time.Second)

	if success || !strings.HasPrefix(stderr, "backup stopped:") {
		t.Fatalf("success=%v stderr=%q, want a 'backup stopped:' failure", success, stderr)
	}
	if !strings.Contains(stderr, "was Paused and has been left in the Saved state") {
		t.Errorf("stop message %q does not say the Paused VM was left Saved", stderr)
	}
	assertNoHypervStagingLeft(t, stagingBase)
}

// A failure that is not a stop must also say when the VM was left down.
func TestExecHypervBackup_DiskFullExportReportsAVMLeftSaved(t *testing.T) {
	mgr, _, _ := newStagedManager(t)
	export := func(_ context.Context, vmName, _, _ string) (*hyperv.BackupResult, error) {
		left := &hyperv.ExportLeftBehind{VMName: vmName, RestartErr: errors.New("Start-VM : start refused")}
		return nil, fmt.Errorf("%w: %w; %w", hyperv.ErrExportFailed,
			errors.New("Export-VM : Failed to copy files: There is not enough space on the disk. (0x80070070)."), left)
	}
	stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(100*gib), nil, export)

	stderr, success := runHypervBackupWithin(t, context.Background(), mgr, 2*time.Second)

	if success || !strings.HasPrefix(stderr, "staging_volume_low: ") {
		t.Fatalf("success=%v stderr=%q, want a staging_volume_low failure", success, stderr)
	}
	if !strings.Contains(stderr, "still in the Saved state") {
		t.Errorf("failure %q does not say the VM is still in the Saved state", stderr)
	}
}

// hypervFailingUploadProvider fails every upload with an ordinary error.
type hypervFailingUploadProvider struct {
	providers.BackupProvider
}

func (p *hypervFailingUploadProvider) UploadWithDigest(context.Context, string, string) (providers.UploadDigest, error) {
	return providers.UploadDigest{}, errors.New("connection reset by peer")
}

func TestExecHypervBackup_UploadFailureReportsAVMLeftSaved(t *testing.T) {
	provider := &hypervFailingUploadProvider{BackupProvider: privateTestLocalProvider(t, t.TempDir())}
	mgr := backup.NewBackupManager(backup.BackupConfig{Provider: provider, StagingDir: t.TempDir()})
	ok := fakeExport(false)
	export := func(ctx context.Context, vmName, exportPath, consistencyType string) (*hyperv.BackupResult, error) {
		res, err := ok(ctx, vmName, exportPath, consistencyType)
		if err == nil {
			res.LeftBehind = &hyperv.ExportLeftBehind{VMName: vmName, RestartErr: errors.New("Start-VM : start refused")}
		}
		return res, err
	}
	stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(100*gib), nil, export)

	stderr, success := runHypervBackupWithin(t, context.Background(), mgr, 2*time.Second)

	if success || !strings.Contains(stderr, "failed to upload Hyper-V export") {
		t.Fatalf("success=%v stderr=%q, want an upload failure", success, stderr)
	}
	if !strings.Contains(stderr, "still in the Saved state") {
		t.Errorf("failure %q does not say the VM is still in the Saved state", stderr)
	}
}
