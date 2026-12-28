package hyperv

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// #13218: an application-consistent export of a Running VM asks Hyper-V for
// a data-consistent (production checkpoint) export instead of Export-VM's
// default, which captures the VM's memory.
func TestPlanApplicationExport(t *testing.T) {
	cases := []struct {
		state     string
		wantLive  string
		wantErrIn []string
	}{
		{state: "Running", wantLive: liveStateDataConsistent},
		{state: "Off", wantLive: ""},
		{state: "Saved", wantErrIn: []string{"Saved", "not running", "saved state", "crash-consistent", exportConsistencyToken}},
		{state: "Paused", wantErrIn: []string{"Paused", "not running", "crash-consistent", exportConsistencyToken}},
		{state: "Starting", wantErrIn: []string{"Starting", "retry"}},
		{state: "RunningCritical", wantErrIn: []string{"RunningCritical"}},
		{state: "", wantErrIn: []string{"web"}},
	}
	for _, tc := range cases {
		t.Run(tc.state, func(t *testing.T) {
			live, err := planApplicationExport("web", tc.state)
			if len(tc.wantErrIn) == 0 {
				if err != nil {
					t.Fatalf("planApplicationExport(%q): %v", tc.state, err)
				}
				if live != tc.wantLive {
					t.Fatalf("live state = %q, want %q", live, tc.wantLive)
				}
				return
			}
			if err == nil {
				t.Fatalf("planApplicationExport(%q) = %q, want a refusal", tc.state, live)
			}
			for _, want := range tc.wantErrIn {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("refusal %q does not mention %q", err, want)
				}
			}
		})
	}
}

func TestBuildExportCommand(t *testing.T) {
	sel := "Get-VM -Id '" + testVMID + "'"
	if got, want := buildExportCommand(sel, `D:\Exp\it's`, liveStateDataConsistent),
		sel+" | Export-VM -Path 'D:\\Exp\\it''s' -CaptureLiveState CaptureDataConsistentState"; got != want {
		t.Fatalf("data-consistent export = %q, want %q", got, want)
	}
	// A VM that is not running has no live state to capture: no argument.
	if got, want := buildExportCommand(sel, `D:\Exp`, ""), sel+" | Export-VM -Path 'D:\\Exp'"; got != want {
		t.Fatalf("export of a stopped VM = %q, want %q", got, want)
	}
}

// The refusal text is VMMS's, recorded in the #13125 spike for a
// ProductionOnly checkpoint with the guest VSS requestor stopped
// (docs/superpowers/specs/backup/2026-12-04-hyperv-checkpoint-backup-spike-result.md,
// Q1 and appendix A.4). It was not observed for an export: the lab saw
// "Can not create an application consistent checkpoint." instead (the test
// below). The match is kept in case another Hyper-V version uses it.
func TestMapDataConsistentExportError(t *testing.T) {
	refusal := errors.New("powershell.exe failed: exit status 1: Export-VM : Checkpoint operation failed.\r\n" +
		"Production checkpoints cannot be created for 'web'.\r\n" +
		"At line:1 char:30")
	err := mapDataConsistentExportError("web", refusal)
	if !errors.Is(err, ErrDataConsistentExportRefused) {
		t.Fatalf("refusal not mapped: %v", err)
	}
	if !errors.Is(err, refusal) {
		t.Fatalf("mapped refusal must keep the original error: %v", err)
	}
	for _, want := range []string{
		exportConsistencyToken,
		`"web"`,
		"Volume Shadow Copy Requestor",
		"hv_vss_daemon",
		"crash-consistent",
		"Production checkpoints cannot be created",
	} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("refusal message %q does not mention %q", err, want)
		}
	}

	// Windows PowerShell's binding error on a Hyper-V module without the
	// parameter (Windows Server 2012 R2's): the standard ParameterBindingException
	// text, the parameter having first shipped with Windows Server 2016.
	noParam := errors.New("powershell.exe failed: exit status 1: Export-VM : A parameter cannot be found that matches parameter name 'CaptureLiveState'.")
	err = mapDataConsistentExportError("web", noParam)
	if !errors.Is(err, ErrCaptureLiveStateUnsupported) || !errors.Is(err, noParam) {
		t.Fatalf("missing parameter not mapped: %v", err)
	}
	for _, want := range []string{exportConsistencyToken, "Windows Server 2016", "crash-consistent"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("unsupported message %q does not mention %q", err, want)
		}
	}

	// Anything else is passed through untouched (out-of-space detection and
	// cancellation read the original error).
	other := errors.New("There is not enough space on the disk.")
	if got := mapDataConsistentExportError("web", other); got != other {
		t.Fatalf("unrelated error rewritten: %v", got)
	}
}

// Hyper-V's own refusal of a data-consistent export, recorded on a Windows
// Server 2022 host (PR #13533 lab check) for a running VM whose integration
// services never answer and for a Linux guest without hv_vss_daemon. Export-VM
// reported NotSupported,Microsoft.HyperV.PowerShell.Commands.ExportVM. The
// match must not depend on the leading "failed to export" sentences, and must
// accept "Can not", "Cannot" and any letter case.
func TestMapDataConsistentExportError_HyperVApplicationConsistentRefusal(t *testing.T) {
	cases := map[string]string{
		"lab text": "powershell.exe failed: exit status 1: Export-VM : 'web' failed to export. Failed to export virtual machine. Can not create an application consistent checkpoint.\r\n" +
			"At line:1 char:30\r\n" +
			"    + CategoryInfo          : NotSupported: (:) [Export-VM], VirtualizationException\r\n" +
			"    + FullyQualifiedErrorId : NotSupported,Microsoft.HyperV.PowerShell.Commands.ExportVM",
		"cannot":            "Export-VM : Cannot create an application consistent checkpoint.",
		"other prefix":      "Export-VM : Échec de l'exportation. CAN NOT CREATE AN APPLICATION-CONSISTENT CHECKPOINT.",
		"production (VMMS)": "Export-VM : Production checkpoints cannot be created for 'web'.",
	}
	for name, raw := range cases {
		t.Run(name, func(t *testing.T) {
			refusal := errors.New(raw)
			err := mapDataConsistentExportError("web", refusal)
			if !errors.Is(err, ErrDataConsistentExportRefused) {
				t.Fatalf("refusal not mapped: %v", err)
			}
			if !errors.Is(err, refusal) {
				t.Fatalf("mapped refusal must keep the original error: %v", err)
			}
			if !strings.HasPrefix(err.Error(), exportConsistencyToken+":") {
				t.Fatalf("mapped refusal %q must start with %s", err, exportConsistencyToken)
			}
			for _, want := range []string{"Volume Shadow Copy Requestor", "hv_vss_daemon", "crash-consistent"} {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("refusal message %q does not mention %q", err, want)
				}
			}
		})
	}

	// A failure that does not say the application-consistent checkpoint was
	// refused keeps Hyper-V's raw error, even with the same error id.
	for _, raw := range []string{
		"Export-VM : Cannot create a checkpoint: there is not enough space on the disk.",
		"Export-VM : The operation is not supported. NotSupported,Microsoft.HyperV.PowerShell.Commands.ExportVM",
	} {
		other := errors.New(raw)
		if got := mapDataConsistentExportError("web", other); got != other {
			t.Fatalf("unrelated error %q rewritten: %v", raw, got)
		}
	}
}

func TestExportVMWith_ApplicationMapsTheHyperVRefusalText(t *testing.T) {
	ps := &fakePS{
		outputs: []string{testVMID, "Running"},
		errs:    []error{nil, nil, errors.New("Export-VM : 'web' failed to export. Failed to export virtual machine. Can not create an application consistent checkpoint.")},
	}
	_, _, err := exportVMWith(context.Background(), ps.runCtx, "web", `D:\Exp`, "application")
	if !errors.Is(err, ErrDataConsistentExportRefused) || !strings.Contains(err.Error(), exportConsistencyToken) {
		t.Fatalf("err = %v, want the mapped hyperv_export_consistency refusal", err)
	}
	if len(ps.scripts) != 3 {
		t.Fatalf("nothing may run after a refused export (no fallback); ran %q", ps.scripts)
	}
}

func TestExportVMWith_ApplicationPassesDataConsistentForRunningVM(t *testing.T) {
	sel := "Get-VM -Id '" + testVMID + "'"
	ps := &fakePS{outputs: []string{testVMID, "noise\r\nRunning\r\n", ""}}
	id, left, err := exportVMWith(context.Background(), ps.runCtx, "web", `D:\Exp`, "application")
	if err != nil || id != testVMID || left != nil {
		t.Fatalf("exportVMWith = %q, %+v, %v", id, left, err)
	}
	want := []string{
		"(" + sel + ").State.ToString()",
		sel + " | Export-VM -Path 'D:\\Exp' -CaptureLiveState CaptureDataConsistentState",
	}
	if got := ps.scripts[1:]; strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("scripts:\n got  %q\n want %q", got, want)
	}
}

func TestExportVMWith_ApplicationExportsOffVMWithoutLiveState(t *testing.T) {
	sel := "Get-VM -Id '" + testVMID + "'"
	ps := &fakePS{outputs: []string{testVMID, "Off", ""}}
	if _, _, err := exportVMWith(context.Background(), ps.runCtx, "web", `D:\Exp`, "application"); err != nil {
		t.Fatalf("exportVMWith: %v", err)
	}
	if len(ps.scripts) != 3 || ps.scripts[2] != sel+" | Export-VM -Path 'D:\\Exp'" {
		t.Fatalf("scripts = %q", ps.scripts)
	}
}

// Nothing is saved, started or exported when the state rules a
// data-consistent export out.
func TestExportVMWith_ApplicationRefusesSavedAndPausedVMs(t *testing.T) {
	for _, state := range []string{"Saved", "Paused", "Stopping"} {
		t.Run(state, func(t *testing.T) {
			ps := &fakePS{outputs: []string{testVMID, state}}
			_, _, err := exportVMWith(context.Background(), ps.runCtx, "web", `D:\Exp`, "application")
			if err == nil || !strings.Contains(err.Error(), state) {
				t.Fatalf("err = %v, want a refusal naming %q", err, state)
			}
			if len(ps.scripts) != 2 {
				t.Fatalf("ran %q after the refusal", ps.scripts)
			}
		})
	}
}

func TestExportVMWith_ApplicationMapsTheRefusal(t *testing.T) {
	ps := &fakePS{
		outputs: []string{testVMID, "Running"},
		errs:    []error{nil, nil, errors.New("Export-VM : Production checkpoints cannot be created for 'web'.")},
	}
	_, _, err := exportVMWith(context.Background(), ps.runCtx, "web", `D:\Exp`, "application")
	if !errors.Is(err, ErrDataConsistentExportRefused) {
		t.Fatalf("err = %v, want ErrDataConsistentExportRefused", err)
	}
	if len(ps.scripts) != 3 {
		t.Fatalf("nothing may run after a refused export (no fallback); ran %q", ps.scripts)
	}
}

// The state query failing stops an application export too.
func TestExportVMWith_ApplicationStateQueryFailureStops(t *testing.T) {
	ps := &fakePS{outputs: []string{testVMID}, errs: []error{nil, errors.New("Get-VM failed")}}
	if _, _, err := exportVMWith(context.Background(), ps.runCtx, "web", `D:\Exp`, "application"); err == nil || !strings.Contains(err.Error(), "Get-VM failed") {
		t.Fatalf("err = %v", err)
	}
	if len(ps.scripts) != 2 || ps.scripts[1] != "(Get-VM -Id '"+testVMID+"').State.ToString()" {
		t.Fatalf("want the state query and nothing after it; ran %q", ps.scripts)
	}
}

func writeSized(t *testing.T, path string, size int64) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(size); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
}

// Sizes from the #13125 spike (appendix A.4 and Q2.1): an export of a running
// Windows guest held a 646 MB .VMRS; production checkpoint .VMRS files were
// 45 to 82 KB.
func TestCheckExportHasNoMemoryState(t *testing.T) {
	const id = "6B2F0B5A-0E5B-4C1F-9C2B-6F7E1D2C3B4A"
	vmDir := func(t *testing.T) string { return filepath.Join(t.TempDir(), "web") }

	t.Run("data-consistent export passes", func(t *testing.T) {
		dir := vmDir(t)
		writeSized(t, filepath.Join(dir, "Virtual Machines", id+".vmcx"), 41_000)
		writeSized(t, filepath.Join(dir, "Virtual Machines", id+".vmgs"), 4_194_816)
		writeSized(t, filepath.Join(dir, "Virtual Machines", id+".VMRS"), 82_010)
		writeSized(t, filepath.Join(dir, "Virtual Hard Disks", "web.vhdx"), 1<<20)
		if err := checkExportHasNoMemoryState("web", dir); err != nil {
			t.Fatalf("check: %v", err)
		}
	})

	t.Run("saved-state VMRS fails", func(t *testing.T) {
		dir := vmDir(t)
		writeSized(t, filepath.Join(dir, "Virtual Machines", id+".vmcx"), 41_000)
		writeSized(t, filepath.Join(dir, "Virtual Machines", id+".VMRS"), 646_197_248)
		err := checkExportHasNoMemoryState("web", dir)
		if !errors.Is(err, ErrExportHasMemoryState) {
			t.Fatalf("err = %v, want ErrExportHasMemoryState", err)
		}
		for _, want := range []string{exportConsistencyToken, `"web"`, id + ".VMRS", "crash-consistent"} {
			if !strings.Contains(err.Error(), want) {
				t.Errorf("message %q does not mention %q", err, want)
			}
		}
	})

	t.Run("older configuration version saved state fails", func(t *testing.T) {
		dir := vmDir(t)
		writeSized(t, filepath.Join(dir, "Virtual Machines", id, id+".vsv"), 20_000)
		if err := checkExportHasNoMemoryState("web", dir); !errors.Is(err, ErrExportHasMemoryState) {
			t.Fatalf(".vsv: err = %v", err)
		}
		dir = vmDir(t)
		writeSized(t, filepath.Join(dir, "Virtual Machines", id, id+".bin"), 1<<30)
		if err := checkExportHasNoMemoryState("web", dir); !errors.Is(err, ErrExportHasMemoryState) {
			t.Fatalf(".bin: err = %v", err)
		}
	})

	// A VM's existing standard checkpoints keep their own memory under
	// Snapshots; they are the customer's, not this export's state.
	t.Run("checkpoint memory under Snapshots is ignored", func(t *testing.T) {
		dir := vmDir(t)
		writeSized(t, filepath.Join(dir, "Virtual Machines", id+".VMRS"), 45_092)
		writeSized(t, filepath.Join(dir, "Snapshots", "cp.VMRS"), 700<<20)
		if err := checkExportHasNoMemoryState("web", dir); err != nil {
			t.Fatalf("check: %v", err)
		}
	})

	t.Run("no Virtual Machines folder fails closed", func(t *testing.T) {
		dir := vmDir(t)
		writeSized(t, filepath.Join(dir, "Virtual Hard Disks", "web.vhdx"), 1<<20)
		err := checkExportHasNoMemoryState("web", dir)
		if err == nil || errors.Is(err, ErrExportHasMemoryState) {
			t.Fatalf("err = %v, want a could-not-verify failure", err)
		}
		if !strings.Contains(err.Error(), exportConsistencyToken) {
			t.Errorf("message %q lacks the token", err)
		}
	})
}

// ExportVM's post-export step: application mode (and any value but "crash")
// checks <exportPath>\<vmName>; crash mode, whose export of a saved VM
// legitimately holds its state, is not checked.
func TestVerifyExportConsistency(t *testing.T) {
	exportPath := t.TempDir()
	writeSized(t, filepath.Join(exportPath, "web", "Virtual Machines", "id.VMRS"), 600<<20)

	if err := verifyExportConsistency("crash", "web", exportPath); err != nil {
		t.Fatalf("crash: %v", err)
	}
	for _, mode := range []string{"application", "", "Crash", "foo"} {
		err := verifyExportConsistency(mode, "web", exportPath)
		if !errors.Is(err, ErrExportFailed) || !errors.Is(err, ErrExportHasMemoryState) {
			t.Fatalf("%q: err = %v, want ErrExportFailed wrapping ErrExportHasMemoryState", mode, err)
		}
	}

	// The check reads the VM's folder under exportPath, not exportPath itself.
	clean := t.TempDir()
	writeSized(t, filepath.Join(clean, "web", "Virtual Machines", "id.VMRS"), 45_092)
	if err := verifyExportConsistency("application", "web", clean); err != nil {
		t.Fatalf("clean export: %v", err)
	}
	if err := verifyExportConsistency("application", "other", clean); err == nil {
		t.Fatal("a VM folder that is not there must fail closed")
	}
}

func TestIsApplicationConsistency(t *testing.T) {
	if isApplicationConsistency("crash") {
		t.Fatal(`"crash" is not application`)
	}
	for _, v := range []string{"application", "", "Crash", "foo"} {
		if !isApplicationConsistency(v) {
			t.Fatalf("%q must be treated as application (the stricter mode)", v)
		}
	}
}
