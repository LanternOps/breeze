package hyperv

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
)

// selectsByNameParameter reports whether a script hands a VM or checkpoint name
// to a Hyper-V cmdlet's wildcard-aware -Name/-VMName parameter.
func selectsByNameParameter(script string) bool {
	for _, p := range []string{"-Name '", "-Name $", "-VMName '", "-VMName $"} {
		if strings.Contains(script, p) {
			return true
		}
	}
	return false
}

func TestBuildSelectVMByNameScript_ExactMatchRefusesAmbiguity(t *testing.T) {
	for _, tc := range hostileNames {
		t.Run(tc.name, func(t *testing.T) {
			s, err := buildSelectVMByNameScript(tc.in, "$vm.Id.Guid")
			if err != nil {
				t.Fatalf("buildSelectVMByNameScript: %v", err)
			}
			if selectsByNameParameter(s) {
				t.Fatalf("script selects via a wildcard-aware -Name parameter:\n%s", s)
			}
			for _, want := range []string{
				"$ErrorActionPreference = 'Stop'",
				"@(Get-VM | Where-Object { $_.Name -eq $name })",
				"$found.Count -eq 0",
				"$found.Count -gt 1",
				"$vm = $found[0]",
				"$vm.Id.Guid",
			} {
				if !strings.Contains(s, want) {
					t.Errorf("script missing %q\n%s", want, s)
				}
			}
			got, rest := assignedLiteral(t, s, "name")
			if got != tc.in || rest != "" {
				t.Fatalf("name literal decoded %q (rest %q), want %q", got, rest, tc.in)
			}
		})
	}
	if _, err := buildSelectVMByNameScript("  ", "x"); err == nil {
		t.Fatal("expected error for blank name")
	}
}

func TestResolveVMIDWith(t *testing.T) {
	ps := &fakePS{outputs: []string{"noise\r\n" + testVMID + "\r\n"}}
	id, err := resolveVMIDWith(ps.run, "prod*")
	if err != nil || id != testVMID {
		t.Fatalf("resolveVMIDWith = %q, %v", id, err)
	}

	ps = &fakePS{errs: []error{errors.New("2 VMs are named 'web' on this host")}}
	if _, err := resolveVMIDWith(ps.run, "web"); err == nil || !strings.Contains(err.Error(), "2 VMs") {
		t.Fatalf("expected ambiguity error to surface, got %v", err)
	}

	ps = &fakePS{outputs: []string{"'; Remove-VM"}}
	if _, err := resolveVMIDWith(ps.run, "web"); err == nil {
		t.Fatal("expected error for non-GUID output")
	}
}

func TestExportVMWith_BindsEveryStepToResolvedID(t *testing.T) {
	cases := []struct {
		name        string
		consistency string
		outputs     []string
		wantScripts []string
	}{
		{
			name:        "application",
			consistency: "application",
			outputs:     []string{testVMID, "Running", ""},
			wantScripts: []string{
				"",
				"(Get-VM -Id '" + testVMID + "').State.ToString()",
				"Get-VM -Id '" + testVMID + "' | Export-VM -Path 'D:\\Exp\\it''s' -CaptureLiveState CaptureDataConsistentState",
			},
		},
		{
			name:        "crash",
			consistency: "crash",
			outputs:     []string{testVMID, "Running\r\n", "", "", ""},
			wantScripts: []string{
				"",
				"(Get-VM -Id '" + testVMID + "').State.ToString()",
				"Get-VM -Id '" + testVMID + "' | Save-VM",
				"Get-VM -Id '" + testVMID + "' | Export-VM -Path 'D:\\Exp\\it''s'",
				"Get-VM -Id '" + testVMID + "' | Start-VM",
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ps := &fakePS{outputs: tc.outputs}
			id, left, err := exportVMWith(context.Background(), ps.runCtx, "web*", `D:\Exp\it's`, tc.consistency)
			warnings := left.Warnings()
			if err != nil {
				t.Fatalf("exportVMWith: %v", err)
			}
			if id != testVMID || len(warnings) != 0 {
				t.Fatalf("id=%q warnings=%v", id, warnings)
			}
			if len(ps.scripts) != len(tc.wantScripts) {
				t.Fatalf("ran %d scripts, want %d: %q", len(ps.scripts), len(tc.wantScripts), ps.scripts)
			}
			for i, want := range tc.wantScripts {
				if i == 0 {
					if !strings.Contains(ps.scripts[0], "Where-Object { $_.Name -eq $name }") {
						t.Errorf("first script must resolve the VM by exact name:\n%s", ps.scripts[0])
					}
					continue
				}
				if ps.scripts[i] != want {
					t.Errorf("script %d = %q, want %q", i, ps.scripts[i], want)
				}
			}
		})
	}
}

// TestExportVMWith_CrashConsistencyFollowsVMState covers #7623: Save-VM only
// accepts a Running or Paused VM, so an Off or Saved VM (already consistent on
// disk) must be exported directly and must not be started afterwards.
func TestExportVMWith_CrashConsistencyFollowsVMState(t *testing.T) {
	sel := "Get-VM -Id '" + testVMID + "'"
	stateQuery := "(" + sel + ").State.ToString()"
	save := sel + " | Save-VM"
	export := sel + " | Export-VM -Path 'D:\\Exp'"
	start := sel + " | Start-VM"
	cases := []struct {
		state        string
		wantScripts  []string
		wantWarnings []string
	}{
		{state: "Running", wantScripts: []string{stateQuery, save, export, start}},
		{state: "Off", wantScripts: []string{stateQuery, export}},
		{state: "Saved", wantScripts: []string{stateQuery, export}},
		{
			state:        "Paused",
			wantScripts:  []string{stateQuery, save, export},
			wantWarnings: []string{"was Paused", "left in the Saved state"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.state, func(t *testing.T) {
			ps := &fakePS{outputs: []string{testVMID, "noise\r\n" + tc.state + "\r\n"}}
			id, left, err := exportVMWith(context.Background(), ps.runCtx, "web", `D:\Exp`, "crash")
			warnings := left.Warnings()
			if err != nil {
				t.Fatalf("exportVMWith(%s): %v", tc.state, err)
			}
			if id != testVMID {
				t.Fatalf("id = %q", id)
			}
			got := ps.scripts[1:]
			if strings.Join(got, "\n") != strings.Join(tc.wantScripts, "\n") {
				t.Fatalf("scripts for %s VM:\n got  %q\n want %q", tc.state, got, tc.wantScripts)
			}
			if len(tc.wantWarnings) == 0 && len(warnings) != 0 {
				t.Fatalf("unexpected warnings: %v", warnings)
			}
			for _, w := range tc.wantWarnings {
				if len(warnings) != 1 || !strings.Contains(warnings[0], w) {
					t.Fatalf("warnings %v missing %q", warnings, w)
				}
			}
		})
	}
}

func TestExportVMWith_CrashRefusesTransitionalAndCriticalStates(t *testing.T) {
	for _, state := range []string{"Starting", "Stopping", "Saving", "Pausing", "Resuming", "Reset", "Other", "RunningCritical", "OffCritical", "FastSaved", ""} {
		t.Run(state, func(t *testing.T) {
			ps := &fakePS{outputs: []string{testVMID, state}}
			_, _, err := exportVMWith(context.Background(), ps.runCtx, "web", `D:\Exp`, "crash")
			if err == nil {
				t.Fatalf("expected refusal for state %q", state)
			}
			if state != "" && !strings.Contains(err.Error(), state) {
				t.Errorf("error should name the state %q: %v", state, err)
			}
			if len(ps.scripts) != 2 {
				t.Fatalf("nothing may be saved or exported in state %q; ran %q", state, ps.scripts)
			}
		})
	}
}

func TestExportVMWith_CrashStateQueryFailureStops(t *testing.T) {
	ps := &fakePS{outputs: []string{testVMID}, errs: []error{nil, errors.New("Get-VM failed")}}
	if _, _, err := exportVMWith(context.Background(), ps.runCtx, "web", `D:\Exp`, "crash"); err == nil || !strings.Contains(err.Error(), "Get-VM failed") {
		t.Fatalf("expected state query error to surface, got %v", err)
	}
	if len(ps.scripts) != 2 {
		t.Fatalf("nothing may be saved or exported after a failed state query; ran %q", ps.scripts)
	}
}

// A crash backup that saved a Running VM must restart it even when the export
// fails, or the backup leaves a production VM down.
func TestExportVMWith_CrashRestartsRunningVMWhenExportFails(t *testing.T) {
	sel := "Get-VM -Id '" + testVMID + "'"
	ps := &fakePS{
		outputs: []string{testVMID, "Running"},
		errs:    []error{nil, nil, nil, errors.New("disk full")},
	}
	_, _, err := exportVMWith(context.Background(), ps.runCtx, "web", `D:\Exp`, "crash")
	if err == nil || !strings.Contains(err.Error(), "disk full") {
		t.Fatalf("expected export error, got %v", err)
	}
	if len(ps.scripts) != 5 || ps.scripts[4] != sel+" | Start-VM" {
		t.Fatalf("Running VM not restarted after a failed export; ran %q", ps.scripts)
	}

	ps = &fakePS{
		outputs: []string{testVMID, "Running"},
		errs:    []error{nil, nil, nil, errors.New("disk full"), errors.New("start refused")},
	}
	_, _, err = exportVMWith(context.Background(), ps.runCtx, "web", `D:\Exp`, "crash")
	if err == nil || !strings.Contains(err.Error(), "disk full") || !strings.Contains(err.Error(), "start refused") {
		t.Fatalf("expected both export and restart errors, got %v", err)
	}

	for _, state := range []string{"Off", "Saved", "Paused"} {
		ps = &fakePS{outputs: []string{testVMID, state}}
		ps.errs = make([]error, 5)
		failAt := 2
		if state == "Paused" {
			failAt = 3
		}
		ps.errs[failAt] = errors.New("disk full")
		_, _, err := exportVMWith(context.Background(), ps.runCtx, "web", `D:\Exp`, "crash")
		if err == nil || !strings.Contains(err.Error(), "disk full") {
			t.Fatalf("%s: expected export error, got %v", state, err)
		}
		// A Paused VM was saved before the export failed: the error must say
		// it is now Saved, not Paused.
		if leftSaved := strings.Contains(err.Error(), "left in the Saved state"); leftSaved != (state == "Paused") {
			t.Fatalf("%s: error %q mentions left-Saved=%v", state, err, leftSaved)
		}
		for _, s := range ps.scripts {
			if strings.HasSuffix(s, "| Start-VM") {
				t.Fatalf("%s VM must not be started after a failed export; ran %q", state, ps.scripts)
			}
		}
	}
}

// A Running VM whose restart fails after a successful export is reported as a
// warning (the backup itself succeeded), never dropped.
func TestExportVMWith_CrashRestartFailureAfterExportIsAWarning(t *testing.T) {
	ps := &fakePS{
		outputs: []string{testVMID, "Running"},
		errs:    []error{nil, nil, nil, nil, errors.New("start refused")},
	}
	_, left, err := exportVMWith(context.Background(), ps.runCtx, "web", `D:\Exp`, "crash")
	warnings := left.Warnings()
	if err != nil {
		t.Fatalf("exportVMWith: %v", err)
	}
	if len(warnings) != 1 || !strings.Contains(warnings[0], "failed to restart VM") || !strings.Contains(warnings[0], "start refused") {
		t.Fatalf("warnings = %v", warnings)
	}
}

func TestExportVMWith_StopsWhenNameIsAmbiguous(t *testing.T) {
	ps := &fakePS{errs: []error{errors.New("2 VMs are named 'web'")}}
	if _, _, err := exportVMWith(context.Background(), ps.runCtx, "web", `D:\Exp`, "crash"); err == nil {
		t.Fatal("expected error")
	}
	if len(ps.scripts) != 1 {
		t.Fatalf("no VM may be saved or exported after a failed resolve; ran %d scripts", len(ps.scripts))
	}
}

var errSentinel = errors.New("staging volume low (test cause)")

// A cancelled export leaves VMMS still writing (killing powershell.exe does
// not stop the job), so the job is stopped through CIM, and a VM that crash
// mode saved is started again. Both run on a context that is still live.
func TestExportVMWith_CancelledExportStopsTheVMMSJobThenRestartsTheVM(t *testing.T) {
	sel := "Get-VM -Id '" + testVMID + "'"
	stop, err := buildStopVMExportScript(testVMID)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ps := &fakePS{outputs: []string{testVMID, "Running", "", "", "stopped:1"}}
	ps.onRun = func(i int, _ context.Context) (string, error) {
		if i == 3 { // Export-VM
			cancel()
			return "", context.Canceled
		}
		return ps.canned(i)
	}

	_, _, err = exportVMWith(ctx, ps.runCtx, "web", `D:\Exp`, "crash")

	if err == nil || !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want the cancellation", err)
	}
	want := []string{
		"",
		"(" + sel + ").State.ToString()",
		sel + " | Save-VM",
		sel + " | Export-VM -Path 'D:\\Exp'",
		stop,
		sel + " | Start-VM",
	}
	if len(ps.scripts) != len(want) {
		t.Fatalf("ran %d scripts, want %d: %q", len(ps.scripts), len(want), ps.scripts)
	}
	for i := 1; i < len(want); i++ {
		if ps.scripts[i] != want[i] {
			t.Errorf("script %d = %q, want %q", i, ps.scripts[i], want[i])
		}
	}
	if ps.ctxErrs[4] != nil || ps.ctxErrs[5] != nil {
		t.Fatalf("job stop / Start-VM ran on a dead context: %v, %v", ps.ctxErrs[4], ps.ctxErrs[5])
	}
}

func TestExportVMWith_CancelledApplicationExportStopsJobWithoutStart(t *testing.T) {
	sel := "Get-VM -Id '" + testVMID + "'"
	stop, err := buildStopVMExportScript(testVMID)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ps := &fakePS{outputs: []string{testVMID, "Running", "", "stopped:1"}}
	ps.onRun = func(i int, _ context.Context) (string, error) {
		if i == 2 { // Export-VM
			cancel()
			return "", context.Canceled
		}
		return ps.canned(i)
	}

	if _, _, err := exportVMWith(ctx, ps.runCtx, "web", `D:\Exp`, "application"); err == nil {
		t.Fatal("expected the cancellation to fail the export")
	}
	want := []string{"", "(" + sel + ").State.ToString()", sel + " | Export-VM -Path 'D:\\Exp' -CaptureLiveState CaptureDataConsistentState", stop}
	if len(ps.scripts) != len(want) {
		t.Fatalf("ran %d scripts, want %d: %q", len(ps.scripts), len(want), ps.scripts)
	}
	for i := 1; i < len(want); i++ {
		if ps.scripts[i] != want[i] {
			t.Errorf("script %d = %q, want %q", i, ps.scripts[i], want[i])
		}
	}
	if ps.ctxErrs[3] != nil {
		t.Fatalf("job stop ran on a dead context: %v", ps.ctxErrs[3])
	}
}

// The guard cancels with a typed cause; the caller must be able to find it.
func TestExportVMWith_ErrorCarriesTheCancelCause(t *testing.T) {
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	ps := &fakePS{outputs: []string{testVMID, "Running"}}
	ps.onRun = func(i int, _ context.Context) (string, error) {
		if i == 2 { // Export-VM
			cancel(errSentinel)
			return "", context.Canceled
		}
		return ps.canned(i)
	}

	_, _, err := exportVMWith(ctx, ps.runCtx, "web", `D:\Exp`, "application")

	if !errors.Is(err, errSentinel) {
		t.Fatalf("err = %v, want it to wrap the cancel cause", err)
	}
}

// Export-VM runs as long as the VM takes to copy (bounded only by ctx); every
// other step has a fixed bound so a hung cmdlet cannot hold the backup.
func TestExportVMWith_StepsUseBoundedTimeouts(t *testing.T) {
	ps := &fakePS{outputs: []string{testVMID, "Running", "", "", ""}}
	if _, _, err := exportVMWith(context.Background(), ps.runCtx, "web", `D:\Exp`, "crash"); err != nil {
		t.Fatalf("exportVMWith: %v", err)
	}
	if len(ps.scripts) != 5 {
		t.Fatalf("ran %d scripts, want 5: %q", len(ps.scripts), ps.scripts)
	}
	for i, s := range ps.scripts {
		want := psStepTimeout
		if strings.Contains(s, "Export-VM") {
			want = 0
		}
		if ps.timeouts[i] != want {
			t.Errorf("script %d (%q) timeout = %v, want %v", i, s, ps.timeouts[i], want)
		}
	}
}

// Cancelled while Save-VM runs: VMMS finishes the save whatever happens to
// powershell.exe, so the save is not killed, the export never starts, and the
// VM is started again.
func TestExportVMWith_CancelDuringSaveStillRestartsTheVM(t *testing.T) {
	sel := "Get-VM -Id '" + testVMID + "'"
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ps := &fakePS{outputs: []string{testVMID, "Running"}}
	ps.onRun = func(i int, runCtx context.Context) (string, error) {
		if i == 2 { // Save-VM
			cancel()
			if runCtx.Err() != nil {
				return "", runCtx.Err()
			}
			return "", nil
		}
		if runCtx.Err() != nil {
			return "", fmt.Errorf("not started: %w", context.Cause(runCtx))
		}
		return ps.canned(i)
	}

	_, _, err := exportVMWith(ctx, ps.runCtx, "web", `D:\Exp`, "crash")

	if err == nil || !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want the cancellation", err)
	}
	if last := ps.scripts[len(ps.scripts)-1]; last != sel+" | Start-VM" {
		t.Fatalf("VM saved by the backup was not started after the cancel; ran %q", ps.scripts)
	}
	for i, s := range ps.scripts {
		if strings.Contains(s, "Export-VM") && ps.ctxErrs[i] == nil {
			t.Fatalf("Export-VM was started after the cancel; ran %q", ps.scripts)
		}
	}
}

func TestBuildStopVMExportScript_TargetsOnlyExportJobsOfThatVM(t *testing.T) {
	s, err := buildStopVMExportScript(testVMID)
	if err != nil {
		t.Fatalf("buildStopVMExportScript: %v", err)
	}
	for _, want := range []string{
		"$vmId = '" + testVMID + "'",
		`-Filter "Name='$vmId'"`,
		"-Association Msvm_AffectedJobElement -ResultClassName Msvm_ConcreteJob",
		fmt.Sprintf("$j.JobType -eq %d", hypervExportJobType),
		"$j.JobState -in 2,3,4,5,6",
		"RequestedState = [uint16]4",
		// The fallback keeps only jobs whose affected element is this VM.
		"-ClassName Msvm_ConcreteJob",
		"-ResultClassName Msvm_ComputerSystem",
		"Where-Object { $_.Name -eq $vmId }",
		// Counts are taken on @()-wrapped results (PowerShell 5.1 unrolls one).
		"$jobs = @(Get-LiveExportJobs)",
		"$live = @(Get-LiveExportJobs)",
		"'" + stopVMExportPrefix + "' + $jobs.Count",
	} {
		if !strings.Contains(s, want) {
			t.Errorf("stop script missing %q:\n%s", want, s)
		}
	}
	if _, err := buildStopVMExportScript("x'; Remove-VM"); err == nil {
		t.Fatal("expected a non-GUID VM id to be refused")
	}
}

func TestBuildCheckpointScript(t *testing.T) {
	cases := []struct {
		action string
		cpName string
		want   []string
	}{
		{
			action: "create", cpName: "pre-patch [1]",
			want: []string{"$vm | Checkpoint-VM -SnapshotName $cpName"},
		},
		{
			action: "delete", cpName: "*",
			want: []string{
				"@(Get-VMSnapshot -VM $vm | Where-Object { $_.Name -eq $cpName })",
				"$cps.Count -eq 0", "$cps.Count -gt 1",
				"$cps[0] | Remove-VMSnapshot",
			},
		},
		{
			action: "apply", cpName: "before'; Remove-VM",
			want: []string{
				"@(Get-VMSnapshot -VM $vm | Where-Object { $_.Name -eq $cpName })",
				"$cps[0] | Restore-VMSnapshot -Confirm:$false",
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.action, func(t *testing.T) {
			s, err := buildCheckpointScript("web[01]", tc.action, tc.cpName)
			if err != nil {
				t.Fatalf("buildCheckpointScript: %v", err)
			}
			if selectsByNameParameter(s) {
				t.Fatalf("script selects via a wildcard-aware -Name parameter:\n%s", s)
			}
			if !strings.Contains(s, "Where-Object { $_.Name -eq $name }") {
				t.Errorf("VM not resolved by exact name:\n%s", s)
			}
			for _, w := range tc.want {
				if !strings.Contains(s, w) {
					t.Errorf("script missing %q\n%s", w, s)
				}
			}
			got, rest := assignedLiteral(t, s, "cpName")
			if got != tc.cpName || rest != "" {
				t.Errorf("cpName literal decoded %q (rest %q)", got, rest)
			}
		})
	}
	if _, err := buildCheckpointScript("vm", "explode", "x"); err == nil {
		t.Fatal("expected error for unsupported action")
	}
	if _, err := buildCheckpointScript("vm", "delete", ""); err == nil {
		t.Fatal("expected error for delete without a checkpoint name")
	}
}

func TestBuildVMStateScript(t *testing.T) {
	cases := map[string]string{
		"start":      "$vm | Start-VM",
		"stop":       "$vm | Stop-VM -Force:$false",
		"force_stop": "$vm | Stop-VM -Force -TurnOff",
		"pause":      "$vm | Suspend-VM",
		"resume":     "$vm | Resume-VM",
		"save":       "$vm | Save-VM",
	}
	for state, want := range cases {
		t.Run(state, func(t *testing.T) {
			s, err := buildVMStateScript("prod?", state)
			if err != nil {
				t.Fatalf("buildVMStateScript: %v", err)
			}
			if selectsByNameParameter(s) {
				t.Fatalf("script selects via a wildcard-aware -Name parameter:\n%s", s)
			}
			if !strings.Contains(s, "$found.Count -gt 1") || !strings.HasSuffix(strings.TrimSpace(s), want) {
				t.Errorf("script for %s:\n%s", state, s)
			}
		})
	}
	if _, err := buildVMStateScript("vm", "explode"); err == nil {
		t.Fatal("expected error for unsupported state")
	}
}

func TestPrepareVMRestoreWith_ChecksNameThenCreatesDirectory(t *testing.T) {
	ps := &fakePS{outputs: []string{"C:\\ProgramData\\Microsoft\\Windows\\Hyper-V\\breeze-restore-x\r\n"}}
	dir, err := prepareVMRestoreWith(ps.run, "x'; y", "", "breeze-restore-x")
	if err != nil {
		t.Fatalf("prepareVMRestoreWith: %v", err)
	}
	if dir != `C:\ProgramData\Microsoft\Windows\Hyper-V\breeze-restore-x` {
		t.Fatalf("dir = %q", dir)
	}
	s := ps.scripts[0]
	for _, want := range []string{
		"Where-Object { $_.Name -eq $name }",
		"(Get-VMHost).VirtualMachinePath",
		"Test-Path -LiteralPath $dest",
		"[System.IO.Directory]::CreateDirectory($dest)",
	} {
		if !strings.Contains(s, want) {
			t.Errorf("script missing %q\n%s", want, s)
		}
	}
	if strings.Index(s, "$_.Name -eq $name") > strings.Index(s, "CreateDirectory") {
		t.Errorf("name check must precede directory creation\n%s", s)
	}
	if strings.Contains(strings.ToLower(s), "temp") {
		t.Errorf("restore directory must not be derived from a temp path\n%s", s)
	}
}

func TestPrepareVMRestoreWith_Failures(t *testing.T) {
	ps := &fakePS{errs: []error{errors.New("A VM named 'x' already exists on this host")}}
	if _, err := prepareVMRestoreWith(ps.run, "x", "", "d"); err == nil || !strings.Contains(err.Error(), "already exists") {
		t.Fatalf("expected name-collision error, got %v", err)
	}
	ps = &fakePS{outputs: []string{"relative\\dir"}}
	if _, err := prepareVMRestoreWith(ps.run, "x", "", "d"); err == nil {
		t.Fatal("expected error for a non-absolute directory")
	}
	ps = &fakePS{}
	if _, err := prepareVMRestoreWith(ps.run, "x", "", `..\up`); err == nil || len(ps.scripts) != 0 {
		t.Fatalf("expected refusal without running PowerShell, err=%v scripts=%d", err, len(ps.scripts))
	}
}

func TestBuildCreateVMScript_PlacesConfigInRestoreDirectory(t *testing.T) {
	s, err := buildCreateVMScript("vm", `D:\VMs\r\Virtual Hard Disks\vm.vhdx`, 1024, `D:\VMs\r`)
	if err != nil {
		t.Fatalf("buildCreateVMScript: %v", err)
	}
	if !strings.Contains(s, "New-VM -Name $name -Path $vmPath -Generation 2") {
		t.Errorf("New-VM must place the VM config in the restore directory\n%s", s)
	}
	if got, rest := assignedLiteral(t, s, "vmPath"); got != `D:\VMs\r` || rest != "" {
		t.Errorf("vmPath literal = %q (rest %q)", got, rest)
	}
}

func TestRequireVMNameFreeWith(t *testing.T) {
	ps := &fakePS{}
	if err := requireVMNameFreeWith(ps.run, "a'b"); err != nil {
		t.Fatalf("requireVMNameFreeWith: %v", err)
	}
	if !strings.Contains(ps.scripts[0], "Where-Object { $_.Name -eq $name }") {
		t.Fatalf("script:\n%s", ps.scripts[0])
	}
	if got, rest := assignedLiteral(t, ps.scripts[0], "name"); got != "a'b" || rest != "" {
		t.Fatalf("name literal %q rest %q", got, rest)
	}
	ps = &fakePS{errs: []error{errors.New("A VM named 'a' already exists")}}
	if err := requireVMNameFreeWith(ps.run, "a"); err == nil {
		t.Fatal("expected collision error")
	}
	if err := requireVMNameFreeWith((&fakePS{}).run, " "); err == nil {
		t.Fatal("expected error for blank name")
	}
}

func TestNewRestoreDirName(t *testing.T) {
	a, err := newRestoreDirName("web")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := newRestoreDirName("web")
	if a == b || !isSafePathElement(a) || !strings.HasPrefix(a, "breeze-restore-web-") {
		t.Fatalf("newRestoreDirName: %q %q", a, b)
	}
}

// A stopped export that could not stop its VMMS job, or could not start the
// VM it saved, must say so in a form the caller can find (#13126): a caller
// reporting the stop in its own words would otherwise drop it.
func TestExportVMWith_CancelledExportReportsWhatItLeftBehind(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ps := &fakePS{outputs: []string{testVMID, "Running"}}
	ps.onRun = func(i int, _ context.Context) (string, error) {
		switch i {
		case 3: // Export-VM
			cancel()
			return "", context.Canceled
		case 4: // job stop
			return "", errors.New("Invoke-CimMethod : Access is denied.")
		case 5: // Start-VM
			return "", errors.New("start refused")
		}
		return ps.canned(i)
	}

	_, _, err := exportVMWith(ctx, ps.runCtx, "web", `D:\Exp`, "crash")

	left, ok := errors.AsType[*ExportLeftBehind](err)
	if !ok {
		t.Fatalf("err = %v, want it to carry an *ExportLeftBehind", err)
	}
	if left.JobStopErr == nil || left.RestartErr == nil || left.VMName != "web" {
		t.Fatalf("left = %+v, want the job stop and restart failures of VM web", left)
	}
	for _, want := range []string{"still in the Saved state", "start it in Hyper-V Manager", "may still be running"} {
		if !strings.Contains(left.Notice(), want) {
			t.Errorf("notice %q does not say %q", left.Notice(), want)
		}
	}
	if strings.Contains(left.Notice(), "Access is denied") || strings.Contains(left.Notice(), "start refused") {
		t.Errorf("notice %q quotes the raw PowerShell error", left.Notice())
	}
	// The technical detail stays in the error.
	for _, want := range []string{"additionally failed to stop the Hyper-V export job", "additionally failed to restart VM", "start refused"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q does not contain %q", err, want)
		}
	}
}

func TestExportVMWith_FailedPausedExportReportsLeftSaved(t *testing.T) {
	ps := &fakePS{outputs: []string{testVMID, "Paused"}, errs: []error{nil, nil, nil, errors.New("disk full")}}

	_, _, err := exportVMWith(context.Background(), ps.runCtx, "web", `D:\Exp`, "crash")

	left, ok := errors.AsType[*ExportLeftBehind](err)
	if !ok || !left.PausedLeftSaved {
		t.Fatalf("err = %v, want an *ExportLeftBehind with PausedLeftSaved", err)
	}
	if !strings.Contains(left.Notice(), "left in the Saved state") {
		t.Fatalf("notice %q does not say the VM was left Saved", left.Notice())
	}
}

// cancelledAppExport runs an application-consistent export that is cancelled
// during Export-VM, with stopOut/stopErr as the job-stop script's result.
func cancelledAppExport(t *testing.T, stopOut string, stopErr error) error {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ps := &fakePS{outputs: []string{testVMID, "Running"}}
	ps.onRun = func(i int, _ context.Context) (string, error) {
		switch i {
		case 2: // Export-VM
			cancel()
			return "", context.Canceled
		case 3: // job stop
			return stopOut, stopErr
		}
		return ps.canned(i)
	}
	_, _, err := exportVMWith(ctx, ps.runCtx, "web", `D:\Exp`, "application")
	if err == nil || !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want the cancellation", err)
	}
	return err
}

// #13126 finding 2: the job stop reports how many export jobs it stopped. A
// stop that found none cannot confirm the export ended: that is not an error
// (the export may have finished on its own) but must reach the caller.
func TestExportVMWith_JobStopCountIsParsed(t *testing.T) {
	for _, out := range []string{"stopped:1", "stopped:1\r\n", "WARNING: noise\r\nstopped:2\r\n"} {
		err := cancelledAppExport(t, out, nil)
		if left, ok := errors.AsType[*ExportLeftBehind](err); ok {
			t.Errorf("stop output %q: left = %+v, want nothing left behind", out, left)
		}
	}
}

func TestExportVMWith_JobStopThatFoundNoJobIsReported(t *testing.T) {
	err := cancelledAppExport(t, "stopped:0\r\n", nil)

	left, ok := errors.AsType[*ExportLeftBehind](err)
	if !ok || !left.JobNotFound || left.JobStopErr != nil {
		t.Fatalf("err = %v, want an *ExportLeftBehind with JobNotFound and no JobStopErr", err)
	}
	if !strings.Contains(left.Notice(), "could not be confirmed stopped") {
		t.Fatalf("notice %q does not say the export job could not be confirmed stopped", left.Notice())
	}
}

// The pre-count script printed a bare "stopped" whether or not it found a
// job; output without a count is not a confirmed stop.
func TestExportVMWith_JobStopWithoutACountIsAFailure(t *testing.T) {
	for _, out := range []string{"stopped", "", "stopped:x", "stopped:-1"} {
		err := cancelledAppExport(t, out, nil)
		left, ok := errors.AsType[*ExportLeftBehind](err)
		if !ok || left.JobStopErr == nil {
			t.Errorf("stop output %q: err = %v, want a JobStopErr", out, err)
		}
	}
}

// A stop that lands while Save-VM runs: Export-VM never starts, so there is
// no export job to stop or to report as unconfirmed, and the VM is restarted.
func TestExportVMWith_StopDuringSaveSkipsExportAndRestartsVM(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ps := &fakePS{outputs: []string{testVMID, "Running"}}
	ps.onRun = func(i int, _ context.Context) (string, error) {
		if i == 2 { // Save-VM
			cancel()
		}
		return ps.canned(i)
	}

	_, _, err := exportVMWith(ctx, ps.runCtx, "web", `D:\Exp`, "crash")

	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want it to wrap context.Canceled", err)
	}
	if left, ok := errors.AsType[*ExportLeftBehind](err); ok {
		t.Fatalf("err carries %+v, want nothing left behind", left)
	}
	var sawStart bool
	for _, s := range ps.scripts {
		if strings.Contains(s, "Export-VM") || strings.Contains(s, "Msvm_ConcreteJob") {
			t.Fatalf("ran %q after a stop during Save-VM", s)
		}
		sawStart = sawStart || strings.Contains(s, "Start-VM")
	}
	if !sawStart {
		t.Fatalf("the saved VM was not started again; scripts: %q", ps.scripts)
	}
}
