package main

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/volinfo"
)

// These tests use slash paths whose first element stands for a volume
// ("/D/VMs/a.vhdx" lives on volume "/D"), so the grouping and the messages
// can be checked off Windows.

const checkpointTestVM = "Accounting VM"

// stubVolumeRoot is the stub volume of dir: its first path element.
func stubVolumeRoot(dir string) string {
	return "/" + strings.SplitN(strings.TrimPrefix(filepath.ToSlash(dir), "/"), "/", 2)[0]
}

// stubCheckpointVolumes routes the volume seams to space, keyed by stub
// volume root; systemRoot is the system volume. It returns a per-root count
// of free-space reads.
func stubCheckpointVolumes(t *testing.T, systemRoot string, space func(root string) (volinfo.Info, error)) func(root string) int {
	t.Helper()
	prevSpace, prevSystem, prevKey := hypervVolumeSpace, hypervIsSystemVolume, hypervVolumeKey
	t.Cleanup(func() { hypervVolumeSpace, hypervIsSystemVolume, hypervVolumeKey = prevSpace, prevSystem, prevKey })
	var mu sync.Mutex
	calls := map[string]int{}
	hypervVolumeKey = stubVolumeRoot
	hypervIsSystemVolume = func(root string) bool { return root == systemRoot }
	hypervVolumeSpace = func(dir string) (volinfo.Info, error) {
		root := stubVolumeRoot(dir)
		mu.Lock()
		calls[root]++
		mu.Unlock()
		return space(root)
	}
	return func(root string) int {
		mu.Lock()
		defer mu.Unlock()
		return calls[root]
	}
}

// fixedVolumes answers each root's free bytes from free, on volumes of total
// bytes; a root missing from free is a read error.
func fixedVolumes(total int64, free map[string]int64) func(root string) (volinfo.Info, error) {
	return func(root string) (volinfo.Info, error) {
		n, ok := free[root]
		if !ok {
			return volinfo.Info{}, errors.New("stub: no such volume " + root)
		}
		return volinfo.Info{Root: root, Free: n, Total: total}, nil
	}
}

func rate(r float64) *float64 { return new(r) }

func TestPreflightCheckpointVolumes_WriteRateRule(t *testing.T) {
	const upload = int64(6_250_000_000) // 1,000 s at the assumed upload rate
	// 200 GiB volumes: headroom 20 GiB on a data volume, 30 GiB on the
	// system volume (hypervHeadroom).
	cases := []struct {
		name    string
		need    checkpointVolumeNeed
		free    int64
		wantErr string
	}{
		{
			name:    "rate bound, short",
			need:    checkpointVolumeNeed{Dir: "/D/VMs", VirtualBytes: 40 * gib, WriteRate: rate(2_000_000)},
			free:    21 * gib,
			wantErr: `staging_volume_low: not enough free space for the checkpoint backup of VM "Accounting VM": /D (the volume holding its virtual disks) needs about 21.9 GiB (an estimated 1.9 GiB of changes while it uploads, plus 20.0 GiB headroom) but has only 21.0 GiB free. Free up space on /D, or back this VM up with the export method.`,
		},
		{
			name: "rate bound, exactly fits",
			need: checkpointVolumeNeed{Dir: "/D/VMs", VirtualBytes: 40 * gib, WriteRate: rate(2_000_000)},
			free: 20*gib + 2_000_000_000,
		},
		{
			name:    "capped at the virtual size, short",
			need:    checkpointVolumeNeed{Dir: "/D/VMs", VirtualBytes: 40 * gib, WriteRate: rate(100_000_000)},
			free:    59 * gib,
			wantErr: `staging_volume_low: not enough free space for the checkpoint backup of VM "Accounting VM": /D (the volume holding its virtual disks) needs about 60.0 GiB (an estimated 40.0 GiB of changes while it uploads, plus 20.0 GiB headroom) but has only 59.0 GiB free. Free up space on /D, or back this VM up with the export method.`,
		},
		{
			name: "capped at the virtual size, fits",
			need: checkpointVolumeNeed{Dir: "/D/VMs", VirtualBytes: 40 * gib, WriteRate: rate(100_000_000)},
			free: 60 * gib,
		},
		{
			name:    "system volume headroom",
			need:    checkpointVolumeNeed{Dir: "/C/VMs", VirtualBytes: 40 * gib, WriteRate: rate(2_000_000)},
			free:    31 * gib,
			wantErr: `staging_volume_low: not enough free space for the checkpoint backup of VM "Accounting VM": /C (the volume holding its virtual disks) needs about 31.9 GiB (an estimated 1.9 GiB of changes while it uploads, plus 30.0 GiB headroom) but has only 31.0 GiB free. Free up space on /C, or back this VM up with the export method.`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			stubCheckpointVolumes(t, "/C", fixedVolumes(200*gib, map[string]int64{"/C": tc.free, "/D": tc.free}))

			warnings, err := preflightCheckpointVolumes(checkpointTestVM, []checkpointVolumeNeed{tc.need}, upload)

			if len(warnings) != 0 {
				t.Errorf("warnings = %q, want none", warnings)
			}
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("err = %v, want nil", err)
				}
				return
			}
			if err == nil || err.Error() != tc.wantErr {
				t.Fatalf("err = %v\nwant  %s", err, tc.wantErr)
			}
		})
	}
}

func TestCheckpointVolumeNeeds_SumsConcurrentRatesPerVolume(t *testing.T) {
	stubCheckpointVolumes(t, "/C", fixedVolumes(200*gib, nil))
	probe := hyperv.CheckpointProbe{
		Disks: []hyperv.ProbeDisk{
			{Path: "/D/VMs/a.vhdx", Chain: []hyperv.ProbeVHD{{Path: "/D/VMs/a.vhdx", FileSize: 1 * gib, VirtualSize: 10 * gib}}},
			{Path: "/D/Other/b_1234.avhdx", Chain: []hyperv.ProbeVHD{
				{Path: "/D/Other/b_1234.avhdx", FileSize: 1 * gib, VirtualSize: 20 * gib},
				{Path: "/F/Base/b.vhdx", FileSize: 5 * gib, VirtualSize: 20 * gib},
			}},
			{Path: "/E/VMs/c.vhdx", Chain: []hyperv.ProbeVHD{{Path: "/E/VMs/c.vhdx", FileSize: 1 * gib, VirtualSize: 5 * gib}}},
		},
		WriteBytesPerSec: map[string]float64{
			"/D/VMs/a.vhdx":         30_000_000,
			"/D/Other/b_1234.avhdx": 50_000_000,
			"/E/VMs/c.vhdx":         10_000_000,
		},
	}

	got := checkpointVolumeNeeds(probe)

	// The base disk on /F is not a volume the checkpoint grows on: the new
	// differencing disk is created beside the current file.
	assertNeeds(t, got, []checkpointVolumeNeed{
		{Dir: "/D/VMs", VirtualBytes: 30 * gib, WriteRate: rate(80_000_000)},
		{Dir: "/E/VMs", VirtualBytes: 5 * gib, WriteRate: rate(10_000_000)},
	})

	t.Run("one unknown rate on a volume", func(t *testing.T) {
		p := probe
		p.WriteBytesPerSec = map[string]float64{"/D/VMs/a.vhdx": 30_000_000, "/E/VMs/c.vhdx": 10_000_000}
		assertNeeds(t, checkpointVolumeNeeds(p), []checkpointVolumeNeed{
			{Dir: "/D/VMs", VirtualBytes: 30 * gib, WriteRate: nil},
			{Dir: "/E/VMs", VirtualBytes: 5 * gib, WriteRate: rate(10_000_000)},
		})
	})

	t.Run("no rates for the VM", func(t *testing.T) {
		p := probe
		p.WriteBytesPerSec = nil
		assertNeeds(t, checkpointVolumeNeeds(p), []checkpointVolumeNeed{
			{Dir: "/D/VMs", VirtualBytes: 30 * gib, WriteRate: nil},
			{Dir: "/E/VMs", VirtualBytes: 5 * gib, WriteRate: nil},
		})
	})
}

func assertNeeds(t *testing.T, got, want []checkpointVolumeNeed) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("got %d needs %+v, want %d", len(got), got, len(want))
	}
	for i := range want {
		g, w := got[i], want[i]
		if g.Dir != w.Dir || g.VirtualBytes != w.VirtualBytes {
			t.Errorf("need %d = {Dir %q, VirtualBytes %s}, want {Dir %q, VirtualBytes %s}",
				i, g.Dir, formatGiB(g.VirtualBytes), w.Dir, formatGiB(w.VirtualBytes))
		}
		switch {
		case w.WriteRate == nil && g.WriteRate != nil:
			t.Errorf("need %d WriteRate = %v, want nil (unknown)", i, *g.WriteRate)
		case w.WriteRate != nil && g.WriteRate == nil:
			t.Errorf("need %d WriteRate = nil, want %v", i, *w.WriteRate)
		case w.WriteRate != nil && *g.WriteRate != *w.WriteRate:
			t.Errorf("need %d WriteRate = %v, want %v", i, *g.WriteRate, *w.WriteRate)
		}
	}
}

func TestPreflightCheckpointVolumes_UnknownRate(t *testing.T) {
	const upload = int64(6_250_000_000)

	t.Run("system volume refuses", func(t *testing.T) {
		stubCheckpointVolumes(t, "/C", fixedVolumes(200*gib, map[string]int64{"/C": 150 * gib}))

		_, err := preflightCheckpointVolumes(checkpointTestVM,
			[]checkpointVolumeNeed{{Dir: "/C/VMs", VirtualBytes: 40 * gib}}, upload)

		const want = `staging_volume_low: refusing the checkpoint backup of VM "Accounting VM": the write rate of its disks cannot be read and they are on the system volume /C. Back this VM up with the export method.`
		if err == nil || err.Error() != want {
			t.Fatalf("err = %v\nwant  %s", err, want)
		}
	})

	t.Run("data volume warns and uses the virtual size", func(t *testing.T) {
		stubCheckpointVolumes(t, "/C", fixedVolumes(200*gib, map[string]int64{"/D": 60 * gib}))

		warnings, err := preflightCheckpointVolumes(checkpointTestVM,
			[]checkpointVolumeNeed{{Dir: "/D/VMs", VirtualBytes: 40 * gib}}, upload)

		if err != nil {
			t.Fatalf("err = %v, want nil", err)
		}
		const want = `the write rate of the disks of VM "Accounting VM" on /D cannot be read; the free-space check assumed they could grow by their full virtual size (40.0 GiB) while the backup uploads`
		if len(warnings) != 1 || warnings[0] != want {
			t.Fatalf("warnings = %q\nwant [%s]", warnings, want)
		}
	})

	t.Run("data volume short of the virtual size", func(t *testing.T) {
		stubCheckpointVolumes(t, "/C", fixedVolumes(200*gib, map[string]int64{"/D": 59 * gib}))

		_, err := preflightCheckpointVolumes(checkpointTestVM,
			[]checkpointVolumeNeed{{Dir: "/D/VMs", VirtualBytes: 40 * gib}}, upload)

		const want = `staging_volume_low: not enough free space for the checkpoint backup of VM "Accounting VM": /D (the volume holding its virtual disks) needs about 60.0 GiB (an estimated 40.0 GiB of changes while it uploads, plus 20.0 GiB headroom) but has only 59.0 GiB free. Free up space on /D, or back this VM up with the export method.`
		if err == nil || err.Error() != want {
			t.Fatalf("err = %v\nwant  %s", err, want)
		}
	})
}

func TestPreflightCheckpointVolumes_ChecksEachVolume(t *testing.T) {
	stubCheckpointVolumes(t, "/C", fixedVolumes(200*gib, map[string]int64{"/D": 150 * gib, "/E": 21 * gib}))

	_, err := preflightCheckpointVolumes(checkpointTestVM, []checkpointVolumeNeed{
		{Dir: "/D/VMs", VirtualBytes: 40 * gib, WriteRate: rate(2_000_000)},
		{Dir: "/E/VMs", VirtualBytes: 40 * gib, WriteRate: rate(2_000_000)},
	}, 6_250_000_000)

	const want = `staging_volume_low: not enough free space for the checkpoint backup of VM "Accounting VM": /E (the volume holding its virtual disks) needs about 21.9 GiB (an estimated 1.9 GiB of changes while it uploads, plus 20.0 GiB headroom) but has only 21.0 GiB free. Free up space on /E, or back this VM up with the export method.`
	if err == nil || err.Error() != want {
		t.Fatalf("err = %v\nwant  %s", err, want)
	}
}

// A volume whose free space cannot be read is refused: the checkpoint's
// differencing disk grows there for the whole upload, unwatched by any
// estimate.
func TestPreflightCheckpointVolumes_UnreadableVolumeFailsClosed(t *testing.T) {
	stubCheckpointVolumes(t, "/C", fixedVolumes(200*gib, map[string]int64{"/D": 150 * gib}))

	_, err := preflightCheckpointVolumes(checkpointTestVM, []checkpointVolumeNeed{
		{Dir: "/D/VMs", VirtualBytes: 40 * gib, WriteRate: rate(2_000_000)},
		{Dir: "/E/VMs", VirtualBytes: 40 * gib, WriteRate: rate(2_000_000)},
	}, 6_250_000_000)

	const want = `staging_volume_low: refusing the checkpoint backup of VM "Accounting VM": free space on /E (the volume holding its virtual disks) cannot be read (stub: no such volume /E). Back this VM up with the export method, or try again once the volume can be read.`
	if err == nil || err.Error() != want {
		t.Fatalf("err = %v\nwant  %s", err, want)
	}
}

func TestPreflightSavedMemory(t *testing.T) {
	// 200 GiB data volume: headroom 20 GiB.
	t.Run("short", func(t *testing.T) {
		stubCheckpointVolumes(t, "/C", fixedVolumes(200*gib, map[string]int64{"/S": 20*gib + 4*gib}))

		err := preflightSavedMemory(checkpointTestVM, "/S/Snapshots", 8*gib)

		const want = `staging_volume_low: not enough free space on /S to save the memory of VM "Accounting VM" for a crash-consistent checkpoint (needs about 28.0 GiB). Free up space there, or back this VM up with the export method.`
		if err == nil || err.Error() != want {
			t.Fatalf("err = %v\nwant  %s", err, want)
		}
	})

	t.Run("enough", func(t *testing.T) {
		stubCheckpointVolumes(t, "/C", fixedVolumes(200*gib, map[string]int64{"/S": 28 * gib}))

		if err := preflightSavedMemory(checkpointTestVM, "/S/Snapshots", 8*gib); err != nil {
			t.Fatalf("err = %v, want nil", err)
		}
	})

	t.Run("unreadable", func(t *testing.T) {
		stubCheckpointVolumes(t, "/C", fixedVolumes(200*gib, nil))

		err := preflightSavedMemory(checkpointTestVM, "/S/Snapshots", 8*gib)

		const want = `staging_volume_low: refusing a crash-consistent checkpoint of VM "Accounting VM": free space on /S cannot be read (stub: no such volume /S). Back this VM up with the export method, or try again once the volume can be read.`
		if err == nil || err.Error() != want {
			t.Fatalf("err = %v\nwant  %s", err, want)
		}
	})
}

func TestWatchVolumesSpace_TripsOnAnyVolume(t *testing.T) {
	fastHypervGuard(t)
	var mu sync.Mutex
	eReads := 0
	stubCheckpointVolumes(t, "/C", func(root string) (volinfo.Info, error) {
		free := 100 * gib
		if root == "/E" {
			mu.Lock()
			eReads++
			if eReads >= 3 {
				free = 3 * gib
			}
			mu.Unlock()
		}
		return volinfo.Info{Root: root, Free: free, Total: 50 * gib}, nil
	})

	ctx, stop := watchVolumesSpace(context.Background(),
		checkpointGuardTargets(checkpointTestVM, []string{"/D/VMs/a_1.avhdx", "/E/VMs/b_1.avhdx"}))
	defer stop()

	select {
	case <-ctx.Done():
	case <-time.After(time.Second):
		t.Fatal("guard did not trip within 1s of the second volume falling below its floor")
	}
	low, ok := errors.AsType[*checkpointVolumeLowError](context.Cause(ctx))
	if !ok {
		t.Fatalf("cause = %v, want a *checkpointVolumeLowError", context.Cause(ctx))
	}
	want := checkpointVolumeLowError{VMName: checkpointTestVM, Root: "/E", Free: 3 * gib, Floor: 5 * gib}
	if *low != want {
		t.Fatalf("low = %+v, want %+v", *low, want)
	}
}

func TestWatchVolumesSpace_SamplesEachVolumeOncePerInterval(t *testing.T) {
	fastHypervGuard(t)
	reads := stubCheckpointVolumes(t, "/C", fixedVolumes(200*gib, map[string]int64{"/D": 100 * gib, "/E": 100 * gib}))

	// Two directories on /D, one on /E.
	_, stop := watchVolumesSpace(context.Background(),
		checkpointGuardTargets(checkpointTestVM, []string{"/D/VMs/a_1.avhdx", "/D/More/b_1.avhdx", "/E/VMs/c_1.avhdx"}))
	deadline := time.Now().Add(time.Second)
	for reads("/E") < 5 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	stop()
	stop() // idempotent

	d, e := reads("/D"), reads("/E")
	if e < 5 {
		t.Fatalf("/E read %d times within 1s, want at least 5", e)
	}
	if d < e-1 || d > e+1 {
		t.Fatalf("/D read %d times and /E %d: each volume must be read once per interval", d, e)
	}
	before := reads("/D") + reads("/E")
	time.Sleep(30 * time.Millisecond)
	if after := reads("/D") + reads("/E"); after != before {
		t.Fatalf("guard kept sampling after stop: %d -> %d", before, after)
	}
}

func TestWatchVolumesSpace_ReadErrorsLoggedOnceAndNeverTrip(t *testing.T) {
	logs := captureLog(t)
	fastHypervGuard(t)
	stubCheckpointVolumes(t, "/C", fixedVolumes(200*gib, map[string]int64{"/D": 100 * gib}))

	// MaxReadFailures 0: read errors never trip (the checkpoint's own
	// targets trip after 3; TestWatchVolumesSpace_CheckpointTargetsFailClosed).
	targets := checkpointGuardTargets(checkpointTestVM, []string{"/D/VMs/a_1.avhdx", "/E/VMs/b_1.avhdx"})
	for i := range targets {
		targets[i].MaxReadFailures = 0
	}
	ctx, stop := watchVolumesSpace(context.Background(), targets)
	defer stop()

	select {
	case <-ctx.Done():
		t.Fatalf("guard tripped on a read error: %v", context.Cause(ctx))
	case <-time.After(100 * time.Millisecond):
	}
	if n := strings.Count(logs.String(), "stub: no such volume /E"); n != 1 {
		t.Fatalf("the read error was logged %d times, want once; log:\n%s", n, logs.String())
	}
}

// The checkpoint's guard fails closed: 3 consecutive failed reads of a
// target's volume stop the run; a good read in between resets the count.
func TestWatchVolumesSpace_CheckpointTargetsFailClosed(t *testing.T) {
	t.Run("three failed reads in a row trip", func(t *testing.T) {
		fastHypervGuard(t)
		reads := stubCheckpointVolumes(t, "/C", fixedVolumes(200*gib, map[string]int64{"/D": 100 * gib}))
		ctx, stop := watchVolumesSpace(context.Background(),
			checkpointGuardTargets(checkpointTestVM, []string{"/D/VMs/a_1.avhdx", "/E/VMs/b_1.avhdx"}))
		defer stop()
		select {
		case <-ctx.Done():
		case <-time.After(time.Second):
			t.Fatal("guard did not trip on a volume that cannot be read")
		}
		u, ok := errors.AsType[*checkpointVolumeUnreadableError](context.Cause(ctx))
		if !ok {
			t.Fatalf("cause = %v, want a *checkpointVolumeUnreadableError", context.Cause(ctx))
		}
		if u.VMName != checkpointTestVM || u.Root != "/E" || u.Err == nil || u.Err.Error() != "stub: no such volume /E" {
			t.Fatalf("unreadable = %+v", u)
		}
		if n := reads("/E"); n != 3 {
			t.Fatalf("/E read %d times before the trip, want 3", n)
		}
	})
	t.Run("a good read in between resets the count", func(t *testing.T) {
		fastHypervGuard(t)
		var mu sync.Mutex
		n := 0
		reads := stubCheckpointVolumes(t, "/C", func(root string) (volinfo.Info, error) {
			mu.Lock()
			defer mu.Unlock()
			n++
			if n%3 == 0 {
				return volinfo.Info{Root: root, Free: 100 * gib, Total: 200 * gib}, nil
			}
			return volinfo.Info{}, errors.New("stub: transient")
		})
		ctx, stop := watchVolumesSpace(context.Background(), checkpointGuardTargets(checkpointTestVM, []string{"/D/VMs/a_1.avhdx"}))
		defer stop()
		deadline := time.Now().Add(2 * time.Second)
		for reads("/D") < 12 && time.Now().Before(deadline) {
			time.Sleep(time.Millisecond)
		}
		if reads("/D") < 12 {
			t.Fatalf("control: only %d reads", reads("/D"))
		}
		if ctx.Err() != nil {
			t.Fatalf("guard tripped on failures interleaved with good reads: %v", context.Cause(ctx))
		}
	})
}

// The export's guard never trips on a read error, however many.
func TestWatchStagingSpace_ReadErrorsNeverTrip(t *testing.T) {
	fastHypervGuard(t)
	calls := stubSpaceSequence(t, func(int64) (volinfo.Info, error) { return volinfo.Info{}, errors.New("stub: unreadable") })
	ctx, stop := watchStagingSpace(context.Background(), t.TempDir(), "the test export", 0, hypervRemedyDefault.space)
	defer stop()
	deadline := time.Now().Add(2 * time.Second)
	for calls.Load() < 10 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if calls.Load() < 10 {
		t.Fatalf("control: only %d reads", calls.Load())
	}
	if ctx.Err() != nil {
		t.Fatalf("export guard tripped on read errors: %v", context.Cause(ctx))
	}
}

func TestCheckpointVolumeUnreadableMessage(t *testing.T) {
	u := &checkpointVolumeUnreadableError{VMName: checkpointTestVM, Root: `D:\`, Err: errors.New("GetDiskFreeSpaceEx: The device is not ready.\nAt line:1")}
	const stopped = `staging_volume_low: the checkpoint backup of VM "Accounting VM" was stopped because free space on D:\ (the volume holding its virtual disks) could not be read (GetDiskFreeSpaceEx: The device is not ready.).`
	for _, tc := range []struct {
		name    string
		cleanup checkpointCleanupOutcome
		want    string
	}{
		{
			name:    "deleted and merged",
			cleanup: checkpointCleanupOutcome{CheckpointName: "breeze-backup-0123456789abcdef0123456789abcdef", Deleted: true, Merged: true},
			want:    stopped + ` The backup checkpoint was deleted and its changes merged back into the VM's disks. Free up space on D:\, or back this VM up with the export method.`,
		},
		{
			name:    "not deleted",
			cleanup: checkpointCleanupOutcome{CheckpointName: "breeze-backup-0123456789abcdef0123456789abcdef", DeleteErr: errors.New("Remove-VMSnapshot : in use")},
			want:    stopped + ` The backup checkpoint "breeze-backup-0123456789abcdef0123456789abcdef" could not be deleted (Remove-VMSnapshot : in use); its disk keeps growing on D:\ until it is. The agent retries; you can also delete it in Hyper-V Manager.`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := checkpointVolumeUnreadableMessage(u, tc.cleanup); got != tc.want {
				t.Fatalf("message =\n%s\nwant\n%s", got, tc.want)
			}
		})
	}
}

func TestCheckpointGuardTargets(t *testing.T) {
	targets := checkpointGuardTargets(checkpointTestVM, []string{"/D/VMs/a_1.avhdx", "/D/VMs/b_1.avhdx", "/E/VMs/c_1.avhdx"})

	if len(targets) != 2 || targets[0].Dir != "/D/VMs" || targets[1].Dir != "/E/VMs" {
		t.Fatalf("targets = %+v, want one per directory: /D/VMs, /E/VMs", targets)
	}
	for _, tg := range targets {
		if tg.Operation != `the checkpoint backup of VM "Accounting VM"` || tg.Need != 0 || tg.Low == nil || tg.MaxReadFailures != 3 || tg.Unreadable == nil {
			t.Fatalf("target = %+v", tg)
		}
	}

	err := targets[1].Low(volinfo.Info{Root: "/E", Free: 3 * gib, Total: 50 * gib}, 5*gib)
	low, ok := errors.AsType[*checkpointVolumeLowError](err)
	if !ok {
		t.Fatalf("Low = %T %v, want a *checkpointVolumeLowError", err, err)
	}
	if want := (checkpointVolumeLowError{VMName: checkpointTestVM, Root: "/E", Free: 3 * gib, Floor: 5 * gib}); *low != want {
		t.Fatalf("low = %+v, want %+v", *low, want)
	}
	const wantText = `checkpoint guard: free space on /E fell to 3.0 GiB, below the 5.0 GiB floor (VM "Accounting VM")`
	if low.Error() != wantText {
		t.Fatalf("Error() = %q, want %q", low.Error(), wantText)
	}

	// A read without a root names the watched directory.
	err = targets[0].Low(volinfo.Info{Free: 3 * gib}, 5*gib)
	if low, _ := errors.AsType[*checkpointVolumeLowError](err); low == nil || low.Root != "/D/VMs" {
		t.Fatalf("Low without a root = %+v, want Root /D/VMs", low)
	}
}

func TestCheckpointVolumeLowMessage(t *testing.T) {
	low := &checkpointVolumeLowError{VMName: checkpointTestVM, Root: `D:\`, Free: 3 * gib, Floor: 10 * gib}
	const stopped = `staging_volume_low: the checkpoint backup of VM "Accounting VM" was stopped because free space on D:\ (the volume holding its virtual disks) fell to 3.0 GiB, below the 10.0 GiB floor.`
	cases := []struct {
		name    string
		cleanup checkpointCleanupOutcome
		want    string
	}{
		{
			name:    "deleted and merged",
			cleanup: checkpointCleanupOutcome{CheckpointName: "breeze-backup-0123456789abcdef0123456789abcdef", Deleted: true, Merged: true},
			want:    stopped + ` The backup checkpoint was deleted and its changes merged back into the VM's disks. Free up space on D:\, or back this VM up with the export method.`,
		},
		{
			name:    "deleted, merge still running",
			cleanup: checkpointCleanupOutcome{CheckpointName: "breeze-backup-0123456789abcdef0123456789abcdef", Deleted: true},
			want:    stopped + ` The backup checkpoint was deleted; Hyper-V is still merging its changes back into the VM's disks, which needs more space on D:\. Free up space there now.`,
		},
		{
			name: "deleted, merge timed out still running",
			cleanup: checkpointCleanupOutcome{CheckpointName: "breeze-backup-0123456789abcdef0123456789abcdef", Deleted: true,
				MergeErr: &checkpointStillMergingError{msg: "the merge after deleting backup checkpoint was still running after 30m0s"}},
			want: stopped + ` The backup checkpoint was deleted; Hyper-V is still merging its changes back into the VM's disks, which needs more space on D:\. Free up space there now.`,
		},
		{
			name: "deleted, end of the merge not confirmed",
			cleanup: checkpointCleanupOutcome{CheckpointName: "breeze-backup-0123456789abcdef0123456789abcdef", Deleted: true,
				MergeErr: errors.New("could not tell whether the merge is over: Get-VM : The operation timed out.\nAt line:1 char:1")},
			want: stopped + ` The backup checkpoint was deleted; the end of the merge could not be confirmed (could not tell whether the merge is over: Get-VM : The operation timed out.); the agent keeps checking. Free up space on D:\ now.`,
		},
		{
			name: "left in place, not provably this helper's",
			cleanup: checkpointCleanupOutcome{CheckpointName: "breeze-backup-0123456789abcdef0123456789abcdef", NotProvable: true,
				DeleteErr: errors.New("a checkpoint with its name exists but is not provably this helper's: 2 checkpoints have that name")},
			want: stopped + ` The backup checkpoint "breeze-backup-0123456789abcdef0123456789abcdef" was left in place (a checkpoint with its name exists but is not provably this helper's: 2 checkpoints have that name). Delete it in Hyper-V Manager; this VM's next backup waits until it is gone.`,
		},
		{
			name: "not deleted",
			cleanup: checkpointCleanupOutcome{
				CheckpointName: "breeze-backup-0123456789abcdef0123456789abcdef",
				DeleteErr:      errors.New("Remove-VMSnapshot : The operation cannot be performed while the object is in use.\nAt line:1 char:1\n+ Remove-VMSnapshot -VMSnapshot $s"),
			},
			want: stopped + ` The backup checkpoint "breeze-backup-0123456789abcdef0123456789abcdef" could not be deleted (Remove-VMSnapshot : The operation cannot be performed while the object is in use.); its disk keeps growing on D:\ until it is. The agent retries; you can also delete it in Hyper-V Manager.`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := checkpointVolumeLowMessage(low, tc.cleanup); got != tc.want {
				t.Fatalf("message =\n%s\nwant\n%s", got, tc.want)
			}
		})
	}
}

// watchStagingSpace is now a one-target watchVolumesSpace; its log lines are
// what operators grep for, so they stay as they were.
func TestWatchStagingSpace_LogsAsBefore(t *testing.T) {
	logs := captureLog(t)
	fastHypervGuard(t)
	stubSpaceSequence(t, func(call int64) (volinfo.Info, error) {
		if call <= 3 {
			return volinfo.Info{}, errors.New("transient read failure")
		}
		return volinfo.Info{Root: "/stub/volume", Free: 3 * gib, Total: 50 * gib}, nil
	})

	ctx, stop := watchStagingSpace(context.Background(), t.TempDir(), "the test export", 0, hypervRemedyDefault.space)
	defer stop()
	select {
	case <-ctx.Done():
	case <-time.After(time.Second):
		t.Fatal("guard did not trip")
	}
	stop()

	out := logs.String()
	if n := strings.Count(out, `msg="hyperv: staging free-space guard cannot read free space; still watching"`); n != 1 {
		t.Fatalf("read-error line logged %d times, want once; log:\n%s", n, out)
	}
	for _, want := range []string{
		`msg="hyperv: staging volume low, stopping"`, `root=/stub/volume`, `free=3221225472`,
		`floor=5368709120`, `operation="the test export"`, `error="transient read failure"`,
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("log does not contain %s; log:\n%s", want, out)
		}
	}
}
