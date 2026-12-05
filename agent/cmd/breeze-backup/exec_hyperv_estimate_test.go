package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/hyperv"
)

// #13126 finding 3: with staging on the system volume every estimate failure
// was refused as "staging_volume_low ... its size cannot be read", including
// a VM that does not exist, an ambiguous name, a VM with no virtual hard disk
// files and a stop during the estimate. Only a genuine failure to measure
// keeps the space refusal.

// stubEstimate replaces the estimate seam (after stubHypervSeams) with one
// returning est, err; it calls during(ctx) first when set.
func stubEstimate(t *testing.T, est hyperv.ExportEstimate, err error, during func(ctx context.Context)) {
	t.Helper()
	prev := estimateHypervExport
	t.Cleanup(func() { estimateHypervExport = prev })
	estimateHypervExport = func(ctx context.Context, _ string) (hyperv.ExportEstimate, error) {
		if during != nil {
			during(ctx)
		}
		return est, err
	}
}

// selectionError is what hyperv.EstimateExport returns for a VM it cannot
// use: a customer-facing message wrapping the sentinel.
type selectionError struct {
	msg  string
	kind error
}

func (e *selectionError) Error() string { return e.msg }
func (e *selectionError) Unwrap() error { return e.kind }

func TestExecHypervBackup_VMFactsAreNotStagingRefusals(t *testing.T) {
	cases := []struct {
		name string
		err  error
		says string
	}{
		{"missing or renamed VM", &selectionError{"no VM with this name exists on this host (if it was renamed, update the backup to its new name)", hyperv.ErrVMNotFound}, "no VM with this name exists"},
		{"ambiguous name", &selectionError{"2 VMs on this host have this name; give each one a unique name in Hyper-V Manager", hyperv.ErrVMAmbiguous}, "2 VMs on this host have this name"},
		{"pass-through disks only", &selectionError{"it has no virtual hard disk files to export: its disk is a pass-through disk, which a Hyper-V export does not copy", hyperv.ErrVMNoVirtualDisks}, "pass-through disk"},
	}
	for _, tc := range cases {
		for _, system := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s/system=%v", tc.name, system), func(t *testing.T) {
				mgr, _, stagingBase := newStagedManager(t)
				rec := stubHypervSeams(t, func(string) (int64, error) { return 0, nil }, constFree(100*gib), nil, fakeExport(false))
				stubVolume(t, 0, system)
				stubEstimate(t, hyperv.ExportEstimate{}, tc.err, nil)

				result := execHypervBackup(context.Background(), hypervBackupPayloadJSON(t), mgr)

				if result.Success {
					t.Fatal("expected the backup to fail")
				}
				if rec.exportCalls != 0 {
					t.Fatalf("Export-VM ran %d time(s), want 0", rec.exportCalls)
				}
				for _, banned := range []string{"staging_volume_low", "backup_staging_dir", "cannot be read"} {
					if strings.Contains(result.Stderr, banned) {
						t.Errorf("error %q says %q: a fact about the VM is not a staging space problem", result.Stderr, banned)
					}
				}
				for _, want := range []string{`VM "Accounting VM"`, tc.says} {
					if !strings.Contains(result.Stderr, want) {
						t.Errorf("error %q does not say %q", result.Stderr, want)
					}
				}
				assertNoHypervStagingLeft(t, stagingBase)
			})
		}
	}
}

func TestExecHypervBackup_StopDuringEstimateReportsBackupStopped(t *testing.T) {
	mgr, _, stagingBase := newStagedManager(t)
	rec := stubHypervSeams(t, func(string) (int64, error) { return 0, nil }, constFree(100*gib), nil, fakeExport(false))
	stubVolume(t, 0, true)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stubEstimate(t, hyperv.ExportEstimate{}, fmt.Errorf(`estimate export size of VM "Accounting VM": powershell.exe canceled: %w`, context.Canceled),
		func(context.Context) { cancel() })

	result := execHypervBackup(ctx, hypervBackupPayloadJSON(t), mgr)

	if result.Success || !strings.HasPrefix(result.Stderr, "backup stopped:") {
		t.Fatalf("success=%v stderr=%q, want a 'backup stopped:' failure", result.Success, result.Stderr)
	}
	if strings.Contains(result.Stderr, "staging_volume_low") {
		t.Fatalf("a stop during the estimate was reported as a staging refusal: %q", result.Stderr)
	}
	if rec.exportCalls != 0 {
		t.Fatalf("Export-VM ran %d time(s) after the stop", rec.exportCalls)
	}
	assertNoHypervStagingLeft(t, stagingBase)
}

// A genuine failure to measure keeps the space refusal, quoting only the
// first line of the PowerShell error.
func TestExecHypervBackup_UnmeasurableSizeQuotesOneLineOfTheError(t *testing.T) {
	mgr, _, _ := newStagedManager(t)
	stubHypervSeams(t, func(string) (int64, error) { return 0, nil }, constFree(100*gib), nil, fakeExport(false))
	stubVolume(t, 0, true)
	psErr := "estimate export size of VM \"Accounting VM\": powershell.exe failed: exit status 1: \r\n" +
		"Get-VHD : Getting the mounted storage instance for the path 'D:\\VMs\\a.vhdx' failed.\r\n" +
		"At line:14 char:10\r\n+   $vhd = Get-VHD -Path $p\r\n+          ~~~~~~~~~~~~~~~~\r\n" +
		"    + CategoryInfo          : ObjectNotFound: (:) [Get-VHD], VirtualizationException\r\n"
	stubEstimate(t, hyperv.ExportEstimate{}, errors.New(psErr), nil)

	result := execHypervBackup(context.Background(), hypervBackupPayloadJSON(t), mgr)

	if result.Success || !strings.HasPrefix(result.Stderr, "staging_volume_low: ") {
		t.Fatalf("success=%v stderr=%q, want a staging_volume_low refusal", result.Success, result.Stderr)
	}
	if !strings.Contains(result.Stderr, "Get-VHD : Getting the mounted storage instance") {
		t.Errorf("error %q does not quote the PowerShell error's first meaningful line", result.Stderr)
	}
	for _, banned := range []string{"\n", "At line:", "CategoryInfo"} {
		if strings.Contains(result.Stderr, banned) {
			t.Errorf("error %q embeds more than one line of the PowerShell error (%q)", result.Stderr, banned)
		}
	}
}

// A VM with pass-through disks beside its virtual hard disks is exported, but
// the customer is told those disks are not in the backup.
func TestExecHypervBackup_WarnsAboutPassThroughDisksItCannotCopy(t *testing.T) {
	mgr, _, _ := newStagedManager(t)
	stubHypervSeams(t, func(string) (int64, error) { return 0, nil }, constFree(100*gib), nil, fakeExport(false))
	stubEstimate(t, hyperv.ExportEstimate{Bytes: 1 * gib, PassThroughDisks: 1}, nil, nil)

	result := execHypervBackup(context.Background(), hypervBackupPayloadJSON(t), mgr)

	if !result.Success {
		t.Fatalf("backup failed: %s", result.Stderr)
	}
	var out struct {
		Warning string `json:"warning"`
	}
	if err := json.Unmarshal([]byte(result.Stdout), &out); err != nil {
		t.Fatalf("result: %v", err)
	}
	if !strings.Contains(out.Warning, "pass-through") {
		t.Fatalf("warning %q does not say the pass-through disk is not backed up", out.Warning)
	}
}
