package oemupdates

import (
	"context"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/procident"
)

// #14541 item 7. In the lab the Intel graphics package's Installer.exe logged
// "Bitlocker cannot be enabled" and then sat idle in silent mode for more than
// 12 minutes: no output from dcu-cli, no CPU. A run would have held the flash
// guard until the command timeout. The lane now ends a package that shows no
// output and no CPU for installerHangAfter and reports its item failed.

func TestInstallerHangBounds(t *testing.T) {
	// The lab hang was idle for 12+ minutes before it was killed by hand, and a
	// working graphics driver install uses CPU throughout. Changing these is a
	// decision, not a tidy-up.
	if installerHangAfter != 15*time.Minute || installerHangCPU != 2*time.Second || installerHangPoll != 30*time.Second {
		t.Fatalf("bounds = %v / %v / %v", installerHangAfter, installerHangCPU, installerHangPoll)
	}
}

func TestHangWatchNeedsQuietOutputAndCPU(t *testing.T) {
	t0 := time.Date(2026, 12, 19, 8, 48, 0, 0, time.UTC)
	pkg := []procident.Ref{{PID: 9628, CreatedMs: 1}}
	var w hangWatch
	if w.observe(t0, 100, "GPXYY", installerSample{CPU: 4 * time.Second, Packages: pkg}) {
		t.Fatal("hung on the first sample")
	}
	if w.observe(t0.Add(14*time.Minute), 100, "GPXYY", installerSample{CPU: 5 * time.Second, Packages: pkg}) {
		t.Fatal("hung before the bound")
	}
	if !w.observe(t0.Add(15*time.Minute), 100, "GPXYY", installerSample{CPU: 5500 * time.Millisecond, Packages: pkg}) {
		t.Fatal("15 minutes with no output and under 2 s of CPU must read as hung")
	}

	resets := map[string]func(*hangWatch, time.Time) bool{
		"output grew": func(w *hangWatch, at time.Time) bool {
			return w.observe(at, 101, "GPXYY", installerSample{CPU: 4 * time.Second, Packages: pkg})
		},
		"cpu used": func(w *hangWatch, at time.Time) bool {
			return w.observe(at, 100, "GPXYY", installerSample{CPU: 6 * time.Second, Packages: pkg})
		},
		"next item": func(w *hangWatch, at time.Time) bool {
			return w.observe(at, 100, "NP58K", installerSample{CPU: 4 * time.Second, Packages: pkg})
		},
		"new package": func(w *hangWatch, at time.Time) bool {
			return w.observe(at, 100, "GPXYY", installerSample{CPU: 4 * time.Second, Packages: []procident.Ref{{PID: 7, CreatedMs: 2}}})
		},
	}
	for name, step := range resets {
		var w hangWatch
		w.observe(t0, 100, "GPXYY", installerSample{CPU: 4 * time.Second, Packages: pkg})
		if step(&w, t0.Add(10*time.Minute)) {
			t.Fatalf("%s: hung", name)
		}
		// 10 minutes after the reset is under the bound.
		if w.observe(t0.Add(20*time.Minute), 100, "GPXYY", installerSample{CPU: 4 * time.Second, Packages: pkg}) {
			t.Fatalf("%s: the window did not restart", name)
		}
	}

	var none hangWatch
	none.observe(t0, 100, "GPXYY", installerSample{CPU: time.Second})
	if none.observe(t0.Add(time.Hour), 100, "GPXYY", installerSample{CPU: time.Second}) {
		t.Fatal("with no package process running there is nothing to end")
	}
}

// fakeInstallers stands in for the package process table.
type fakeInstallers struct {
	mu     sync.Mutex
	sample installerSample
	asked  map[string]bool
	ended  [][]procident.Ref
	endCh  chan struct{}
}

func (f *fakeInstallers) Sample(releaseID string) (installerSample, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.asked == nil {
		f.asked = map[string]bool{}
	}
	f.asked[releaseID] = true
	return f.sample, nil
}

func (f *fakeInstallers) End(pkgs []procident.Ref) error {
	f.mu.Lock()
	f.ended = append(f.ended, pkgs)
	f.mu.Unlock()
	select {
	case f.endCh <- struct{}{}:
	default:
	}
	return nil
}

const hangScan = "NP58K: Intel Management Engine Components Installer - Driver -- Recommended -- CS\r\n" +
	"GPXYY: Intel UHD/Iris Plus Graphics Driver - Driver -- Urgent -- VI\r\n" +
	"MWYXY: Dell OptiPlex 7060 System BIOS - BIOS -- Urgent -- BI\r\n" +
	"The program exited with return code: 0\r\n"

const hangSelected = "3 updates were selected. Download Size: 600.0 MB\r\n" +
	"[1] GPXYY, Intel UHD/Iris Plus Graphics Driver, 31.0.101.2114\r\n" +
	"[2] NP58K, Intel Management Engine Components Installer, 2423.6.40.0\r\n" +
	"[3] MWYXY, Dell OptiPlex 7060 System BIOS, 1.32.0\r\n"

type hangRig struct {
	lane  *dellLane
	inst  *fakeInstallers
	clock *fixedClock
	ticks chan time.Time
}

func newHangRig(t *testing.T) *hangRig {
	t.Helper()
	rig := &hangRig{
		lane:  testDellLane(t, nil),
		inst:  &fakeInstallers{endCh: make(chan struct{}, 4), sample: installerSample{CPU: 4 * time.Second, Packages: []procident.Ref{{PID: 9628, CreatedMs: 1}}}},
		clock: &fixedClock{t: time.Date(2026, 12, 19, 8, 48, 0, 0, time.UTC)},
		ticks: make(chan time.Time),
	}
	rig.lane.host.installers = rig.inst
	rig.lane.hangTicks = func() (<-chan time.Time, func()) { return rig.ticks, func() {} }
	return rig
}

// idleFor drives the watch through d of quiet, one poll at a time.
func (rig *hangRig) idleFor(d time.Duration) {
	for step := time.Duration(0); step <= d; step += installerHangPoll {
		rig.clock.Set(rig.clock.Now().Add(installerHangPoll))
		rig.ticks <- rig.clock.Now()
	}
}

func (rig *hangRig) apply(t *testing.T, cats []string, during func(write func(string)), tail string, code int64) RunResult {
	t.Helper()
	plan := dellPlan(t, rig.lane, cats, nil)
	plan.WorkDir = t.TempDir()
	ex := &fakeExec{run: func(ctx context.Context, spec ExecSpec) (ExecResult, error) {
		if spec.Args[0] == "/scan" {
			return ExecResult{Stdout: []byte(hangScan)}, nil
		}
		f, err := os.OpenFile(spec.StdoutFile, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
		if err != nil {
			t.Error(err)
			return ExecResult{}, err
		}
		write := func(s string) { _, _ = f.WriteString(s) }
		write(hangSelected)
		during(write)
		write(tail)
		_ = f.Close()
		out, _ := os.ReadFile(spec.StdoutFile)
		return ExecResult{ExitCode: code, Stdout: out}, nil
	}}
	r, err := rig.lane.Apply(context.Background(), ToolState{Present: true, Path: dcu64, Version: "5.7.2"}, plan, ex)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestDellEndsAHungDriverPackageAndFailsItsItem(t *testing.T) {
	rig := newHangRig(t)
	r := rig.apply(t, []string{CategoryDriver, CategoryBIOS}, func(write func(string)) {
		write("Installing updates (1 of 3). Update Name: Intel UHD/Iris Plus Graphics Driver \r\n")
		rig.idleFor(installerHangAfter)
		select {
		case <-rig.inst.endCh:
		case <-time.After(5 * time.Second):
			t.Error("the hung package was not ended")
		}
		write("Installing updates (2 of 3). Update Name: Intel Management Engine Components Installer \r\n")
		write("Installing updates (3 of 3). Update Name: Dell OptiPlex 7060 System BIOS \r\n")
	}, "Finished installing the updates.\r\n3 of 3 update(s) successfully installed.\r\n"+
		"The system has been updated and requires a reboot to complete the process.\r\nThe program exited with return code: 1\r\n", 1)

	if len(rig.inst.ended) != 1 || rig.inst.ended[0][0].PID != 9628 || !rig.inst.asked["GPXYY"] {
		t.Fatalf("ended = %+v, asked = %v", rig.inst.ended, rig.inst.asked)
	}
	if r.Outcome != OutcomePartial || errCode(r) != "installer_hung" || !r.RebootRequired {
		t.Fatalf("result = %+v", r)
	}
	want := map[string]string{"Intel UHD/Iris Plus Graphics Driver": ItemFailed,
		"Intel Management Engine Components Installer": ItemInstalled, "Dell OptiPlex 7060 System BIOS": ItemInstalled}
	if len(r.Items) != 3 {
		t.Fatalf("items = %+v", r.Items)
	}
	for _, it := range r.Items {
		if it.Result != want[it.Title] {
			t.Errorf("%s = %s, want %s (DCU's own success for a package Breeze ended does not stand)", it.Title, it.Result, want[it.Title])
		}
	}
}

// Never a BIOS or firmware package: a flash can be quiet and must not be cut.
func TestDellNeverEndsABiosPackage(t *testing.T) {
	rig := newHangRig(t)
	r := rig.apply(t, []string{CategoryDriver, CategoryBIOS}, func(write func(string)) {
		write("Installing updates (3 of 3). Update Name: Dell OptiPlex 7060 System BIOS \r\n")
		rig.idleFor(2 * installerHangAfter)
	}, "Finished installing the updates.\r\n3 of 3 update(s) successfully installed.\r\nThe program exited with return code: 1\r\n", 1)
	if len(rig.inst.ended) != 0 {
		t.Fatalf("ended a BIOS package: %+v", rig.inst.ended)
	}
	if errCode(r) == "installer_hung" {
		t.Fatalf("result = %+v", r)
	}
}

// An item the scan did not label may be dock firmware (Dell docks ignore the
// category filter): it is left alone too.
func TestDellNeverEndsAnUnlabelledPackage(t *testing.T) {
	rig := newHangRig(t)
	rig.apply(t, []string{CategoryDriver}, func(write func(string)) {
		write("Installing updates (1 of 1). Update Name: Dell WD19 Dock Firmware \r\n")
		rig.idleFor(2 * installerHangAfter)
	}, "The program exited with return code: 0\r\n", 0)
	if len(rig.inst.ended) != 0 {
		t.Fatalf("ended an unlabelled package: %+v", rig.inst.ended)
	}
}

// A slow package that keeps using CPU is working, not hung.
func TestDellLeavesABusyQuietPackageAlone(t *testing.T) {
	rig := newHangRig(t)
	rig.apply(t, []string{CategoryDriver}, func(write func(string)) {
		write("Installing updates (1 of 3). Update Name: Intel UHD/Iris Plus Graphics Driver \r\n")
		for i := 0; i < 2*int(installerHangAfter/installerHangPoll); i++ {
			rig.inst.mu.Lock()
			rig.inst.sample.CPU += time.Second
			rig.inst.mu.Unlock()
			rig.clock.Set(rig.clock.Now().Add(installerHangPoll))
			rig.ticks <- rig.clock.Now()
		}
	}, "The program exited with return code: 0\r\n", 0)
	if len(rig.inst.ended) != 0 {
		t.Fatalf("ended a package that was using CPU: %+v", rig.inst.ended)
	}
}

// The probe only matches a package whose file name carries the item's release
// id; names from the lab captures.
func TestPackageNamesRelease(t *testing.T) {
	cases := map[string]bool{
		"Intel-UHD-Iris-Plus-Graphics-Driver_GPXYY_WIN64_31.0.101.2114_A00.EXE": true,
		"intel-uhd-iris-plus-graphics-driver_gpxyy_win64_31.0.101.2114_a00.exe": true,
		"OptiPlex_7060_1.32.0.exe":   false,
		"Intel-UHD_GPXYYZ_WIN64.EXE": false,
	}
	for name, want := range cases {
		if got := packageNamesRelease(name, "GPXYY"); got != want {
			t.Errorf("%s = %v, want %v", name, got, want)
		}
	}
	if packageNamesRelease("OptiPlex_7060_1.32.0.exe", "MWYXY") || packageNamesRelease("X_GPXYY_Y.EXE", "") {
		t.Fatal("matched a BIOS package or an empty id")
	}
}

func TestDellHangWatchNeedsTheOutputFile(t *testing.T) {
	rig := newHangRig(t)
	plan := dellPlan(t, rig.lane, []string{CategoryDriver}, nil)
	plan.WorkDir = ""
	// No WorkDir: no file to watch, so no watch, and nothing is ended.
	_, err := rig.lane.Apply(context.Background(), ToolState{Present: true, Path: dcu64, Version: "5.7.2"}, plan,
		&fakeExec{run: func(ctx context.Context, spec ExecSpec) (ExecResult, error) {
			if spec.StdoutFile != "" {
				t.Errorf("stdout file %q without a work dir", spec.StdoutFile)
			}
			return ExecResult{ExitCode: 500}, nil
		}})
	if err != nil || len(rig.inst.ended) != 0 {
		t.Fatalf("err=%v ended=%v", err, rig.inst.ended)
	}
}
