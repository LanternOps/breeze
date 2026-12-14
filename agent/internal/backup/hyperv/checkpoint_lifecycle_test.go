package hyperv

import (
	"context"
	"errors"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"
)

const (
	lcVMID = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
	lcCPID = "85d69e56-1f2a-4b3c-9d4e-5f6a7b8c9d0e"
)

var lcCPName = CheckpointNamePrefix + "0123456789abcdef0123456789abcdef"

// assertNoNameSelection fails when a script selects a VM or checkpoint by a
// name parameter (wildcard-aware), compares names with -like / -match, or
// carries a quoted wildcard.
func assertNoNameSelection(t *testing.T, s string) {
	t.Helper()
	if selectsByNameParameter(s) {
		t.Fatalf("script selects by a wildcard-aware -Name/-VMName parameter:\n%s", s)
	}
	for _, bad := range []string{"-Name ", "-VMName ", "Name -like", "Name -match", "Name -clike", "Name -eq ", "*'"} {
		if strings.Contains(s, bad) {
			t.Fatalf("script contains %q:\n%s", bad, s)
		}
	}
}

func TestNewBackupCheckpointName(t *testing.T) {
	re := regexp.MustCompile(`^breeze-backup-[0-9a-f]{32}$`)
	a, b := NewBackupCheckpointName(), NewBackupCheckpointName()
	if !re.MatchString(a) || !re.MatchString(b) {
		t.Fatalf("names %q %q do not match %s", a, b, re)
	}
	if a == b {
		t.Fatal("two names are equal")
	}
	if !strings.HasPrefix(a, CheckpointNamePrefix) {
		t.Fatalf("name %q lacks the prefix", a)
	}
}

func TestBuildCreateBackupCheckpointScript_UsesProductionOnlyNeverProduction(t *testing.T) {
	s, err := buildCreateBackupCheckpointScript(CheckpointRequest{VMID: lcVMID, Name: lcCPName, Type: "ProductionOnly"})
	if err != nil {
		t.Fatalf("build: %v", err)
	}
	if !strings.Contains(s, "Set-VM -VM $vm -CheckpointType ProductionOnly\n") {
		t.Fatalf("script does not set ProductionOnly:\n%s", s)
	}
	if regexp.MustCompile(`-CheckpointType Production\b`).MatchString(s) {
		t.Fatalf("script sets the Production checkpoint type:\n%s", s)
	}
	for _, want := range []string{
		"$ErrorActionPreference = 'Stop'",
		"$vmId = '" + lcVMID + "'",
		"$vm = Get-VM -Id $vmId",
		"$cpName = '" + lcCPName + "'",
		"Checkpoint-VM -VM $vm -SnapshotName $cpName",
	} {
		if !strings.Contains(s, want) {
			t.Fatalf("script lacks %q:\n%s", want, s)
		}
	}
	assertNoNameSelection(t, s)

	std, err := buildCreateBackupCheckpointScript(CheckpointRequest{VMID: lcVMID, Name: lcCPName, Type: "Standard"})
	if err != nil {
		t.Fatalf("build Standard: %v", err)
	}
	if !strings.Contains(std, "Set-VM -VM $vm -CheckpointType Standard\n") {
		t.Fatalf("Standard script does not set Standard:\n%s", std)
	}

	for _, tc := range []struct {
		name string
		req  CheckpointRequest
	}{
		{"production", CheckpointRequest{VMID: lcVMID, Name: lcCPName, Type: "Production"}},
		{"production lower", CheckpointRequest{VMID: lcVMID, Name: lcCPName, Type: "production"}},
		{"disabled", CheckpointRequest{VMID: lcVMID, Name: lcCPName, Type: "Disabled"}},
		{"empty type", CheckpointRequest{VMID: lcVMID, Name: lcCPName}},
		{"injected type", CheckpointRequest{VMID: lcVMID, Name: lcCPName, Type: "Standard; Remove-VM"}},
		{"invalid vm id", CheckpointRequest{VMID: "x'; Remove-VM -Force; '", Name: lcCPName, Type: "ProductionOnly"}},
		{"empty vm id", CheckpointRequest{Name: lcCPName, Type: "ProductionOnly"}},
		{"name without prefix", CheckpointRequest{VMID: lcVMID, Name: "nightly", Type: "ProductionOnly"}},
		{"name wildcard", CheckpointRequest{VMID: lcVMID, Name: CheckpointNamePrefix + "*", Type: "ProductionOnly"}},
		{"name upper hex", CheckpointRequest{VMID: lcVMID, Name: CheckpointNamePrefix + "0123456789ABCDEF0123456789ABCDEF", Type: "ProductionOnly"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if s, err := buildCreateBackupCheckpointScript(tc.req); err == nil {
				t.Fatalf("want an error, got script:\n%s", s)
			}
		})
	}
	_, err = buildCreateBackupCheckpointScript(CheckpointRequest{VMID: lcVMID, Name: lcCPName, Type: "Production"})
	if err == nil || !strings.Contains(err.Error(), "Production") {
		t.Fatalf("Production refusal = %v, want it named", err)
	}
}

func TestBuildCreateBackupCheckpointScript_RestoresTypeInFinally(t *testing.T) {
	s, err := buildCreateBackupCheckpointScript(CheckpointRequest{VMID: lcVMID, Name: lcCPName, Type: "ProductionOnly"})
	if err != nil {
		t.Fatal(err)
	}
	orig := strings.Index(s, "$orig = $vm.CheckpointType")
	try := strings.Index(s, "\ntry {\n")
	set := strings.Index(s, "Set-VM -VM $vm -CheckpointType ProductionOnly")
	cp := strings.Index(s, "Checkpoint-VM -VM $vm -SnapshotName $cpName")
	fin := strings.Index(s, "} finally {")
	restore := strings.Index(s, "Set-VM -VM $vm -CheckpointType $orig")
	if orig < 0 || try < 0 || set < 0 || cp < 0 || fin < 0 || restore < 0 {
		t.Fatalf("script lacks the try/finally restore:\n%s", s)
	}
	if orig >= try || try >= set || set >= cp || cp >= fin || fin >= restore {
		t.Fatalf("order must be $orig, try { Set-VM, Checkpoint-VM } finally { Set-VM $orig }:\n%s", s)
	}
	if strings.Count(s, "Set-VM ") != 2 {
		t.Fatalf("want exactly two Set-VM calls (set and restore):\n%s", s)
	}
}

func TestBuildCreateBackupCheckpointScript_RecordsLivePathsBeforeCheckpoint(t *testing.T) {
	s, err := buildCreateBackupCheckpointScript(CheckpointRequest{VMID: lcVMID, Name: lcCPName, Type: "ProductionOnly"})
	if err != nil {
		t.Fatal(err)
	}
	before := strings.Index(s, "$before = @(Get-VMHardDiskDrive -VM $vm")
	cp := strings.Index(s, "Checkpoint-VM -VM $vm")
	if before < 0 || cp < 0 || before > cp {
		t.Fatalf("live disk paths must be recorded before Checkpoint-VM:\n%s", s)
	}
	// A checkpoint already named $cpName before we create one is refused, so
	// the one found afterwards is ours.
	pre := strings.Index(s, "Where-Object { $_.Name -ceq $cpName }")
	if pre < 0 || pre > cp {
		t.Fatalf("script must refuse a pre-existing checkpoint with the name before Checkpoint-VM:\n%s", s)
	}
}

func TestBuildCreateBackupCheckpointScript_WaitsUntilListedAndSwitched(t *testing.T) {
	s, err := buildCreateBackupCheckpointScript(CheckpointRequest{VMID: lcVMID, Name: lcCPName, Type: "ProductionOnly"})
	if err != nil {
		t.Fatal(err)
	}
	cp := strings.Index(s, "Checkpoint-VM -VM $vm")
	for _, want := range []string{
		"$deadline = (Get-Date).AddSeconds(60)",
		"Get-VMSnapshot -VM $vm | Where-Object { $_.Name -ceq $cpName }",
		"$named.Count -eq 1",
		"$before -contains $_",
		"Start-Sleep -Milliseconds 500",
		"switched = $switched",
		"Msvm_VirtualSystemSettingData",
		"IsSaved",
		"ToUpperInvariant()",
		"ToUniversalTime().ToString('o')",
		"ConvertTo-Json -Compress",
	} {
		i := strings.LastIndex(s, want)
		if i < 0 {
			t.Fatalf("script lacks %q:\n%s", want, s)
		}
		if i < cp {
			t.Fatalf("%q must follow Checkpoint-VM:\n%s", want, s)
		}
	}
}

func TestParseCheckpointCreated_IsSavedMustBeAnExplicitBoolean(t *testing.T) {
	line := func(isSaved string) string {
		s := `{"checkpointId":"` + lcCPID + `","checkpointName":"` + lcCPName + `","originalCheckpointType":"Production",`
		if isSaved != "<missing>" {
			s += `"isSaved":` + isSaved + `,`
		}
		return s + `"switched":true,"liveDiskPaths":["C:\\VMs\\APP01\\APP01_` + strings.ToUpper(lcCPID) + `.avhdx"],"creationTime":"2026-12-04T10:00:00.0000000Z"}`
	}
	f, tr := false, true
	for _, tc := range []struct {
		in   string
		want *bool
	}{
		{"false", &f},
		{"true", &tr},
		{"<missing>", nil},
		{"null", nil},
		{`"False"`, nil},
		{`"false"`, nil},
		{"0", nil},
	} {
		t.Run(tc.in, func(t *testing.T) {
			got, err := parseCheckpointCreated("WARNING: noise\n" + line(tc.in) + "\n")
			if err != nil {
				t.Fatalf("parse: %v", err)
			}
			if !reflect.DeepEqual(got.IsSaved, tc.want) {
				t.Fatalf("IsSaved = %v, want %v", ptrStr(got.IsSaved), ptrStr(tc.want))
			}
			if got.CheckpointID != lcCPID || got.OriginalCheckpointType != "Production" || got.Name != lcCPName {
				t.Fatalf("parsed %+v", got)
			}
			if len(got.LiveDiskPaths) != 1 || !strings.HasSuffix(got.LiveDiskPaths[0], ".avhdx") {
				t.Fatalf("LiveDiskPaths = %v", got.LiveDiskPaths)
			}
			if !got.CreationTime.Equal(time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)) {
				t.Fatalf("CreationTime = %v", got.CreationTime)
			}
		})
	}
}

func ptrStr(b *bool) string {
	if b == nil {
		return "nil"
	}
	if *b {
		return "*true"
	}
	return "*false"
}

func TestParseCheckpointCreated_NotSwitchedCarriesTheCheckpointID(t *testing.T) {
	for _, tc := range []struct{ name, in string }{
		{"switched false", `{"checkpointId":"` + lcCPID + `","checkpointName":"` + lcCPName + `","originalCheckpointType":"Standard","isSaved":false,"switched":false,"liveDiskPaths":["C:\\VMs\\a.vhdx"]}`},
		{"switched missing", `{"checkpointId":"` + lcCPID + `","checkpointName":"` + lcCPName + `","originalCheckpointType":"Standard","isSaved":false,"liveDiskPaths":"C:\\VMs\\a.avhdx"}`},
		{"no original type", `{"checkpointId":"` + lcCPID + `","checkpointName":"` + lcCPName + `","isSaved":false,"switched":true,"liveDiskPaths":["C:\\VMs\\a.avhdx"]}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := parseCheckpointCreated(tc.in)
			if err == nil {
				t.Fatal("want an error")
			}
			var inc *CheckpointCreateIncompleteError
			if !errors.As(err, &inc) || inc.CheckpointID != lcCPID {
				t.Fatalf("error %v does not carry the checkpoint id", err)
			}
			if got.CheckpointID != lcCPID {
				t.Fatalf("partial result lacks the checkpoint id: %+v", got)
			}
			if !strings.Contains(err.Error(), lcCPID) {
				t.Fatalf("error text %q does not name the checkpoint", err)
			}
		})
	}
	// A single live path rendered as a bare string still parses.
	got, err := parseCheckpointCreated(`{"checkpointId":"` + lcCPID + `","checkpointName":"` + lcCPName + `","originalCheckpointType":"Standard","isSaved":false,"switched":true,"liveDiskPaths":"C:\\VMs\\a.avhdx"}`)
	if err != nil || !reflect.DeepEqual(got.LiveDiskPaths, []string{`C:\VMs\a.avhdx`}) {
		t.Fatalf("single live path: %+v %v", got, err)
	}
	for _, bad := range []string{"", "no json here", `{"checkpointId":"nope","switched":true}`, `{"checkpointId":"` + lcCPID + `x"}`} {
		if _, err := parseCheckpointCreated(bad); err == nil {
			t.Fatalf("parse %q: want an error", bad)
		}
	}
}

func TestBuildFindOwnedCheckpointScript_ExactNameOnly(t *testing.T) {
	s, err := buildFindOwnedCheckpointScript(lcVMID, lcCPName)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"$ErrorActionPreference = 'Stop'",
		"$vmId = '" + lcVMID + "'",
		"Get-VM -Id $vmId",
		"$cpName = '" + lcCPName + "'",
		"Get-VMSnapshot -VM $vm | Where-Object { $_.Name -ceq $cpName }",
		"count = $named.Count",
		"ToUniversalTime().ToString('o')",
		"vmFound",
	} {
		if !strings.Contains(s, want) {
			t.Fatalf("script lacks %q:\n%s", want, s)
		}
	}
	assertNoNameSelection(t, s)
	for _, tc := range [][2]string{{"bad", lcCPName}, {lcVMID, "nightly"}, {lcVMID, CheckpointNamePrefix + "*"}, {lcVMID, ""}} {
		if _, err := buildFindOwnedCheckpointScript(tc[0], tc[1]); err == nil {
			t.Fatalf("build(%q, %q): want an error", tc[0], tc[1])
		}
	}
}

func TestParseCheckpointCandidate(t *testing.T) {
	got, err := parseCheckpointCandidate(`{"vmFound":true,"count":1,"checkpointId":"` + lcCPID + `","name":"` + lcCPName + `","creationTime":"2026-12-04T10:00:00.1234567Z"}`)
	if err != nil {
		t.Fatal(err)
	}
	want := CheckpointCandidate{VMFound: true, Count: 1, CheckpointID: lcCPID, Name: lcCPName,
		CreationTime: time.Date(2026, 12, 4, 10, 0, 0, 123456700, time.UTC)}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v\nwant %+v", got, want)
	}
	none, err := parseCheckpointCandidate(`{"vmFound":true,"count":0,"checkpointId":null,"name":null,"creationTime":null}`)
	if err != nil || none.Count != 0 || none.CheckpointID != "" || !none.CreationTime.IsZero() {
		t.Fatalf("no match: %+v %v", none, err)
	}
	gone, err := parseCheckpointCandidate(`{"vmFound":false,"count":0}`)
	if err != nil || gone.VMFound {
		t.Fatalf("VM gone: %+v %v", gone, err)
	}
	for _, bad := range []string{
		`{"vmFound":true,"count":1,"checkpointId":"nope","name":"x","creationTime":"2026-12-04T10:00:00Z"}`,
		`{"vmFound":true,"count":1,"checkpointId":"` + lcCPID + `","name":"x","creationTime":"yesterday"}`,
		`{"vmFound":true,"count":-1}`,
		`garbage`,
	} {
		if _, err := parseCheckpointCandidate(bad); err == nil {
			t.Fatalf("parse %q: want an error", bad)
		}
	}
}

func TestBuildCaptureCheckpointScript_ReadsDisksFromTheCheckpointObject(t *testing.T) {
	s, err := buildCaptureCheckpointScript(lcVMID, lcCPID)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"$ErrorActionPreference = 'Stop'",
		"$vm = Get-VM -Id $vmId",
		"$cpId = '" + lcCPID + "'",
		"Get-VMSnapshot -Id $cpId",
		"$cp.VMId.Guid -ne $vmId",
		"Get-VMHardDiskDrive -VMSnapshot $cp",
		"ControllerType", "ControllerNumber", "ControllerLocation",
		"Get-VHD -Path $p",
		"ParentPath",
		"VhdFormat", "VhdType", "FileSize", ".Size",
		"Msvm_VirtualSystemSettingData",
		"ConfigurationDataRoot",
		"ConfigurationFile",
		"'.vmgs'", "'.VMRS'",
		"Test-Path -LiteralPath",
		"Get-VMSecurity -VM $vm",
		"ConvertTo-Json -Compress",
	} {
		if !strings.Contains(s, want) {
			t.Fatalf("script lacks %q:\n%s", want, s)
		}
	}
	if strings.Contains(s, "Get-VMHardDiskDrive -VM ") {
		t.Fatalf("script reads the live drives (Get-VMHardDiskDrive -VM):\n%s", s)
	}
	assertNoNameSelection(t, s)
	for _, tc := range [][2]string{{"bad", lcCPID}, {lcVMID, "bad"}, {lcVMID, lcCPID + "'"}} {
		if _, err := buildCaptureCheckpointScript(tc[0], tc[1]); err == nil {
			t.Fatalf("build(%q, %q): want an error", tc[0], tc[1])
		}
	}
}

func TestParseCapturedCheckpoint(t *testing.T) {
	out := `WARNING: noise
{"generation":2,"configurationVersion":"10.0","vtpm":true,` +
		`"configFiles":["C:\\VMs\\APP01\\Snapshots\\85D69E56.vmcx","C:\\VMs\\APP01\\Snapshots\\85D69E56.vmgs","C:\\VMs\\APP01\\Snapshots\\85D69E56.VMRS"],` +
		`"attachments":[` +
		`{"controllerType":"SCSI","controllerNumber":0,"controllerLocation":0,"path":"C:\\VMs\\APP01\\B.avhdx","chain":[` +
		`{"path":"C:\\VMs\\APP01\\B.avhdx","vhdFormat":"VHDX","vhdType":"Differencing","fileSize":4194304,"size":136365211648},` +
		`{"path":"C:\\VMs\\APP01\\A.avhdx","vhdFormat":"VHDX","vhdType":"Differencing","fileSize":8388608,"size":136365211648},` +
		`{"path":"C:\\VMs\\APP01\\APP01.vhdx","vhdFormat":"VHDX","vhdType":"Dynamic","fileSize":10737418240,"size":136365211648}]},` +
		`{"controllerType":"SCSI","controllerNumber":0,"controllerLocation":1,"path":"D:\\Data\\data.vhdx","chain":` +
		`{"path":"D:\\Data\\data.vhdx","vhdFormat":"VHDX","vhdType":"Fixed","fileSize":1073741824,"size":1073741824}}]}
`
	got, err := parseCapturedCheckpoint(out)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	want := CapturedCheckpoint{
		Attachments: []CapturedAttachment{
			{ControllerType: "SCSI", ControllerNumber: 0, ControllerLocation: 0, Path: `C:\VMs\APP01\B.avhdx`},
			{ControllerType: "SCSI", ControllerNumber: 0, ControllerLocation: 1, Path: `D:\Data\data.vhdx`},
		},
		Chains: map[string][]CapturedVHD{
			`C:\VMs\APP01\B.avhdx`: {
				{Path: `C:\VMs\APP01\B.avhdx`, VHDFormat: "VHDX", VHDType: "Differencing", FileSize: 4194304, Size: 136365211648},
				{Path: `C:\VMs\APP01\A.avhdx`, VHDFormat: "VHDX", VHDType: "Differencing", FileSize: 8388608, Size: 136365211648},
				{Path: `C:\VMs\APP01\APP01.vhdx`, VHDFormat: "VHDX", VHDType: "Dynamic", FileSize: 10737418240, Size: 136365211648},
			},
			`D:\Data\data.vhdx`: {
				{Path: `D:\Data\data.vhdx`, VHDFormat: "VHDX", VHDType: "Fixed", FileSize: 1073741824, Size: 1073741824},
			},
		},
		ConfigFiles: []string{
			`C:\VMs\APP01\Snapshots\85D69E56.vmcx`,
			`C:\VMs\APP01\Snapshots\85D69E56.vmgs`,
			`C:\VMs\APP01\Snapshots\85D69E56.VMRS`,
		},
		Generation:           2,
		ConfigurationVersion: "10.0",
		VTPM:                 true,
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got  %+v\nwant %+v", got, want)
	}

	base := func(mut string) string {
		return `{"generation":2,"configurationVersion":"10.0","vtpm":false,` + mut + `}`
	}
	okAtt := `"attachments":{"controllerType":"SCSI","controllerNumber":0,"controllerLocation":0,"path":"C:\\a.vhdx","chain":{"path":"C:\\a.vhdx","vhdFormat":"VHDX","vhdType":"Dynamic","fileSize":1,"size":2}}`
	okCfg := `"configFiles":"C:\\VMs\\x.vmcx"`
	if _, err := parseCapturedCheckpoint(base(okAtt + "," + okCfg)); err != nil {
		t.Fatalf("minimal capture (single objects): %v", err)
	}
	for _, tc := range []struct{ name, in string }{
		{"no attachments", base(`"attachments":[],` + okCfg)},
		{"no config", base(okAtt + `,"configFiles":[]`)},
		{"first config not vmcx", base(okAtt + `,"configFiles":["C:\\VMs\\x.vmgs"]`)},
		{"relative config", base(okAtt + `,"configFiles":["Snapshots\\x.vmcx"]`)},
		{"unexpected config extension", base(okAtt + `,"configFiles":["C:\\VMs\\x.vmcx","C:\\VMs\\x.xml"]`)},
		{"empty chain", base(`"attachments":{"controllerType":"SCSI","controllerNumber":0,"controllerLocation":0,"path":"C:\\a.vhdx","chain":[]},` + okCfg)},
		{"chain starts elsewhere", base(`"attachments":{"controllerType":"SCSI","controllerNumber":0,"controllerLocation":0,"path":"C:\\a.vhdx","chain":{"path":"C:\\b.vhdx","vhdFormat":"VHDX","vhdType":"Dynamic","fileSize":1,"size":2}},` + okCfg)},
		{"relative disk", base(`"attachments":{"controllerType":"SCSI","controllerNumber":0,"controllerLocation":0,"path":"a.vhdx","chain":{"path":"a.vhdx","vhdFormat":"VHDX","vhdType":"Dynamic","fileSize":1,"size":2}},` + okCfg)},
		{"negative size", base(`"attachments":{"controllerType":"SCSI","controllerNumber":0,"controllerLocation":0,"path":"C:\\a.vhdx","chain":{"path":"C:\\a.vhdx","vhdFormat":"VHDX","vhdType":"Dynamic","fileSize":-1,"size":2}},` + okCfg)},
		{"no controller type", base(`"attachments":{"controllerNumber":0,"controllerLocation":0,"path":"C:\\a.vhdx","chain":{"path":"C:\\a.vhdx","vhdFormat":"VHDX","vhdType":"Dynamic","fileSize":1,"size":2}},` + okCfg)},
		{"garbage", "nope"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := parseCapturedCheckpoint(tc.in); err == nil {
				t.Fatalf("want an error for %s", tc.in)
			}
		})
	}
}

// lcNotBefore is a delete's lower bound on the checkpoint's creation time.
var lcNotBefore = time.Date(2026, 12, 4, 9, 59, 0, 0, time.UTC)

func TestBuildDeleteBackupCheckpointScript_ByGUIDOnly(t *testing.T) {
	s, err := buildDeleteBackupCheckpointScript(lcVMID, lcCPID, lcCPName, lcNotBefore)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"$ErrorActionPreference = 'Stop'",
		"$vmId = '" + lcVMID + "'",
		"$cpId = '" + lcCPID + "'",
		"Get-VM -Id $vmId",
		"Get-VMSnapshot -Id $cpId",
		"[string]$cp.VMId.Guid -ne $vmId",
		"Remove-VMSnapshot -VMSnapshot $cp -Confirm:$false",
		`absent = $true`,
		`deleted = $true`,
	} {
		if !strings.Contains(s, want) {
			t.Fatalf("script lacks %q:\n%s", want, s)
		}
	}
	if strings.Index(s, "[string]$cp.VMId.Guid -ne $vmId") > strings.Index(s, "Remove-VMSnapshot") {
		t.Fatalf("the VM-id check must come before Remove-VMSnapshot:\n%s", s)
	}
	for _, bad := range []string{"-Name", "-VMName", "*", "-like", "-match", "IncludeAllChildSnapshots", "$_.Name"} {
		if strings.Contains(s, bad) {
			t.Fatalf("delete script contains %q:\n%s", bad, s)
		}
	}
	for _, tc := range [][2]string{{"", lcCPID}, {lcVMID, ""}, {lcVMID, CheckpointNamePrefix + "0123456789abcdef0123456789abcdef"}, {"x'; Remove-VM; '", lcCPID}} {
		if _, err := buildDeleteBackupCheckpointScript(tc[0], tc[1], lcCPName, lcNotBefore); err == nil {
			t.Fatalf("build(%q, %q): want an error", tc[0], tc[1])
		}
	}
}

// A journal entry alone never deletes a checkpoint: the script deletes the
// checkpoint with the journaled id only when Hyper-V still reports it on the
// journaled VM, with exactly the journaled name, created no earlier than
// notBefore. Any mismatch is reported, and nothing is deleted.
func TestBuildDeleteBackupCheckpointScript_ChecksNameAndCreationTimeBeforeDeleting(t *testing.T) {
	// notBefore in another zone is written as the same instant in UTC.
	local := lcNotBefore.In(time.FixedZone("UTC+5", 5*3600))
	s, err := buildDeleteBackupCheckpointScript(lcVMID, lcCPID, lcCPName, local)
	if err != nil {
		t.Fatal(err)
	}
	checks := []string{
		"$expectedName = '" + lcCPName + "'",
		"$notBefore = [DateTime]::Parse('2026-12-04T09:59:00.0000000Z', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind)",
		"[string]$cp.VMId.Guid -ne $vmId",
		"[string]$cp.Name -ceq $expectedName",
		"$cp.CreationTime.ToUniversalTime() -ge $notBefore",
	}
	remove := strings.Index(s, "Remove-VMSnapshot")
	for _, want := range checks {
		i := strings.Index(s, want)
		if i < 0 {
			t.Fatalf("script lacks %q:\n%s", want, s)
		}
		if i > remove {
			t.Fatalf("%q must come before Remove-VMSnapshot:\n%s", want, s)
		}
	}
	report := "[pscustomobject]@{ deleted = $false; absent = $false; vmFound = $true; mismatch = $mismatch } | ConvertTo-Json -Compress; return"
	for _, want := range []string{"$mismatch = 'vm'", "$mismatch = 'name'", "$mismatch = 'creationTime'", report} {
		if i := strings.Index(s, want); i < 0 || i > remove {
			t.Fatalf("script lacks %q before Remove-VMSnapshot:\n%s", want, s)
		}
	}
	// A checkpoint with the id that is not on this VM is another VM's: a
	// mismatch, never "absent".
	if !strings.Contains(s, "Get-VMSnapshot -Id $cpId -ErrorAction SilentlyContinue") ||
		!strings.Contains(s, "[pscustomobject]@{ deleted = $false; absent = $false; vmFound = $true; mismatch = 'vm' }") {
		t.Fatalf("script does not report another VM's checkpoint as a mismatch:\n%s", s)
	}
	if strings.Count(s, "Remove-VMSnapshot") != 1 {
		t.Fatalf("script removes more than once:\n%s", s)
	}

	for name, tc := range map[string]struct {
		name      string
		notBefore time.Time
	}{
		"empty name":        {"", lcNotBefore},
		"not a backup name": {"nightly", lcNotBefore},
		"quote in name":     {"breeze-backup-'; Remove-VM; '", lcNotBefore},
		"zero notBefore":    {lcCPName, time.Time{}},
	} {
		if got, err := buildDeleteBackupCheckpointScript(lcVMID, lcCPID, tc.name, tc.notBefore); err == nil {
			t.Fatalf("%s: want an error, got a script:\n%s", name, got)
		}
	}
}

func TestParseCheckpointDeletion(t *testing.T) {
	for _, tc := range []struct {
		in   string
		want CheckpointDeletion
	}{
		{`{"deleted":true}`, CheckpointDeletion{Deleted: true}},
		{`{"deleted":false,"absent":true}`, CheckpointDeletion{Absent: true}},
		{`{"deleted":false,"absent":true,"vmFound":false}`, CheckpointDeletion{Absent: true}},
	} {
		got, err := parseCheckpointDeletion("noise\n" + tc.in)
		if err != nil || got != tc.want {
			t.Fatalf("parse %s = %+v %v, want %+v", tc.in, got, err, tc.want)
		}
	}
	for _, bad := range []string{`{"deleted":false}`, `{}`, ``, `{"deleted":true,"absent":true}`} {
		if _, err := parseCheckpointDeletion(bad); err == nil {
			t.Fatalf("parse %q: want an error", bad)
		}
	}
}

// Each mismatch the delete script reports is a *CheckpointNotOursError
// carrying its reason; an inconsistent or unknown one is a plain error.
func TestParseCheckpointDeletion_Mismatch(t *testing.T) {
	for _, reason := range []string{"vm", "name", "creationTime"} {
		got, err := parseCheckpointDeletion(`{"deleted":false,"absent":false,"vmFound":true,"mismatch":"` + reason + `"}`)
		var no *CheckpointNotOursError
		if !errors.As(err, &no) || no.Mismatch != reason || !errors.Is(err, ErrCheckpointNotOurs) {
			t.Fatalf("mismatch %q: got %+v, %v; want a CheckpointNotOursError", reason, got, err)
		}
		if got.Deleted || got.Absent {
			t.Fatalf("mismatch %q reported %+v", reason, got)
		}
	}
	for _, bad := range []string{
		`{"deleted":true,"absent":false,"mismatch":"name"}`,
		`{"deleted":false,"absent":true,"mismatch":"vm"}`,
		`{"deleted":false,"absent":false,"mismatch":"other"}`,
	} {
		_, err := parseCheckpointDeletion(bad)
		if err == nil || errors.Is(err, ErrCheckpointNotOurs) {
			t.Fatalf("parse %s = %v; want a malformed-report error", bad, err)
		}
	}
}

func TestBuildMergeStatusScript(t *testing.T) {
	leaves := []string{`C:\VMs\APP01\APP01_` + strings.ToUpper(lcCPID) + `.avhdx`, `D:\it's\data.avhdx`}
	s, err := buildMergeStatusScript(lcVMID, leaves)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"$ErrorActionPreference = 'Stop'",
		"Get-VM -Id $vmId",
		"$leaf = @(" + psQuote(leaves[0]) + ", " + psQuote(leaves[1]) + ")",
		"Get-VMHardDiskDrive -VM $vm",
		"$leaf -contains $_",
		"-like '*erg*'",
		"vmFound = $false",
		"merging = $false",
	} {
		if !strings.Contains(s, want) {
			t.Fatalf("script lacks %q:\n%s", want, s)
		}
	}
	if strings.Contains(s, ".avhdx'") && strings.Contains(s, "-like '*.avhdx'") {
		t.Fatalf("merge status must not use the .avhdx suffix test:\n%s", s)
	}
	none, err := buildMergeStatusScript(lcVMID, nil)
	if err != nil || !strings.Contains(none, "$leaf = @()") {
		t.Fatalf("no leaves: %v\n%s", err, none)
	}
	if _, err := buildMergeStatusScript("bad", leaves); err == nil {
		t.Fatal("invalid VM id: want an error")
	}
	if _, err := buildMergeStatusScript(lcVMID, []string{""}); err == nil {
		t.Fatal("empty leaf path: want an error")
	}
}

func TestParseMergeStatus(t *testing.T) {
	for _, tc := range []struct {
		in   string
		want CheckpointMergeStatus
	}{
		{`{"merging":true,"vmFound":true,"status":"Merging disks (40 %)"}`, CheckpointMergeStatus{Merging: true, VMFound: true, Status: "Merging disks (40 %)"}},
		{`{"merging":false,"vmFound":true,"status":"Operating normally"}`, CheckpointMergeStatus{VMFound: true, Status: "Operating normally"}},
		{`{"merging":false,"vmFound":false}`, CheckpointMergeStatus{}},
	} {
		got, err := parseCheckpointMergeStatus(tc.in)
		if err != nil || got != tc.want {
			t.Fatalf("parse %s = %+v %v", tc.in, got, err)
		}
	}
	for _, bad := range []string{`{"vmFound":true}`, `{"merging":"no","vmFound":true}`, ``} {
		if _, err := parseCheckpointMergeStatus(bad); err == nil {
			t.Fatalf("parse %q: want an error", bad)
		}
	}
}

func TestBuildRestoreCheckpointTypeScript(t *testing.T) {
	for _, typ := range []string{"Production", "ProductionOnly", "Standard", "Disabled"} {
		s, err := buildRestoreCheckpointTypeScript(lcVMID, typ)
		if err != nil {
			t.Fatalf("%s: %v", typ, err)
		}
		for _, want := range []string{
			"$ErrorActionPreference = 'Stop'",
			"Get-VM -Id $vmId",
			"$want = '" + typ + "'",
			"if ($current -ne $want) {",
			"Set-VM -VM $vm -CheckpointType $want",
			"vmFound = $false",
		} {
			if !strings.Contains(s, want) {
				t.Fatalf("%s: script lacks %q:\n%s", typ, want, s)
			}
		}
		if strings.Index(s, "if ($current -ne $want) {") > strings.Index(s, "Set-VM") {
			t.Fatalf("Set-VM must only run when the type differs:\n%s", s)
		}
	}
	for _, tc := range [][2]string{{lcVMID, ""}, {lcVMID, "production; Remove-VM"}, {lcVMID, "Other"}, {"bad", "Standard"}} {
		if _, err := buildRestoreCheckpointTypeScript(tc[0], tc[1]); err == nil {
			t.Fatalf("build(%q, %q): want an error", tc[0], tc[1])
		}
	}
}

// Only the four canonical Hyper-V checkpoint types, spelled exactly, are ever
// restored.
func TestValidRestoreCheckpointType(t *testing.T) {
	for _, ok := range []string{"Disabled", "Production", "ProductionOnly", "Standard"} {
		if !ValidRestoreCheckpointType(ok) {
			t.Fatalf("%q refused", ok)
		}
	}
	for _, bad := range []string{"", "production", "PRODUCTIONONLY", "Standard ", "Other", "Production; Remove-VM"} {
		if ValidRestoreCheckpointType(bad) {
			t.Fatalf("%q accepted", bad)
		}
		if _, err := buildRestoreCheckpointTypeScript(lcVMID, bad); err == nil {
			t.Fatalf("buildRestoreCheckpointTypeScript(%q): want an error", bad)
		}
	}
}

func TestParseCheckpointTypeRestore(t *testing.T) {
	got, err := parseCheckpointTypeRestore(`{"vmFound":true,"changed":true,"previous":"ProductionOnly"}`)
	if err != nil || got != (CheckpointTypeRestore{VMFound: true, Changed: true, Previous: "ProductionOnly"}) {
		t.Fatalf("got %+v %v", got, err)
	}
	if _, err := parseCheckpointTypeRestore(`{"changed":true}`); err == nil {
		t.Fatal("missing vmFound: want an error")
	}
}

// fakePSRunner records each script, its timeout and whether its context
// could be cancelled.
type fakePSRunner struct {
	out         string
	err         error
	timeout     time.Duration
	cancellable bool
	calls       int
}

func (f *fakePSRunner) run(ctx context.Context, script string, timeout time.Duration) (string, error) {
	f.calls++
	f.timeout = timeout
	f.cancellable = ctx.Done() != nil
	return f.out, f.err
}

func TestCheckpointRunners_TimeoutsAndCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	create := &fakePSRunner{out: `{"checkpointId":"` + lcCPID + `","checkpointName":"` + lcCPName + `","originalCheckpointType":"Standard","isSaved":false,"switched":true,"liveDiskPaths":["C:\\a.avhdx"]}`}
	if _, err := createBackupCheckpointWith(ctx, create.run, CheckpointRequest{VMID: lcVMID, Name: lcCPName, Type: "ProductionOnly"}); err != nil {
		t.Fatalf("create: %v", err)
	}
	if create.timeout <= 60*time.Second || create.timeout != checkpointCreateTimeout {
		t.Fatalf("create timeout = %s; must exceed the 60 s switch poll", create.timeout)
	}
	// Killing the create script mid-way would skip its finally (the VM's
	// checkpoint type would stay changed): it runs on an uncancellable context.
	if create.cancellable {
		t.Fatal("create ran on a cancellable context")
	}
	del := &fakePSRunner{out: `{"deleted":true}`}
	if _, err := deleteBackupCheckpointWith(ctx, del.run, lcVMID, lcCPID, lcCPName, lcNotBefore); err != nil || del.cancellable {
		t.Fatalf("delete: %v (cancellable %v)", err, del.cancellable)
	}
	restore := &fakePSRunner{out: `{"vmFound":true,"changed":false,"previous":"Standard"}`}
	if _, err := restoreCheckpointTypeWith(ctx, restore.run, lcVMID, "Standard"); err != nil || restore.cancellable {
		t.Fatalf("restore: %v (cancellable %v)", err, restore.cancellable)
	}
	// The reads stay cancellable: a stopped run need not wait for them.
	find := &fakePSRunner{out: `{"vmFound":true,"count":0}`}
	if _, err := findOwnedCheckpointWith(ctx, find.run, lcVMID, lcCPName); err != nil || !find.cancellable {
		t.Fatalf("find: %v (cancellable %v)", err, find.cancellable)
	}
	capture := &fakePSRunner{out: `{"generation":2,"configurationVersion":"10.0","vtpm":false,"configFiles":"C:\\VMs\\x.vmcx",` +
		`"attachments":{"controllerType":"SCSI","controllerNumber":0,"controllerLocation":0,"path":"C:\\a.vhdx","chain":{"path":"C:\\a.vhdx","vhdFormat":"VHDX","vhdType":"Dynamic","fileSize":1,"size":2}}}`}
	if _, err := captureCheckpointWith(ctx, capture.run, lcVMID, lcCPID); err != nil || !capture.cancellable {
		t.Fatalf("capture: %v (cancellable %v)", err, capture.cancellable)
	}
	merge := &fakePSRunner{out: `{"merging":false,"vmFound":true,"status":"Operating normally"}`}
	if _, err := checkpointMergingWith(ctx, merge.run, lcVMID, []string{`C:\a.avhdx`}); err != nil || !merge.cancellable {
		t.Fatalf("merge status: %v (cancellable %v)", err, merge.cancellable)
	}
	for name, got := range map[string][2]time.Duration{
		"delete":  {del.timeout, checkpointDeleteTimeout},
		"restore": {restore.timeout, checkpointQueryTimeout},
		"find":    {find.timeout, checkpointQueryTimeout},
		"capture": {capture.timeout, checkpointCaptureTimeout},
		"merge":   {merge.timeout, checkpointQueryTimeout},
	} {
		if got[0] <= 0 || got[0] != got[1] {
			t.Fatalf("%s timeout = %s, want %s", name, got[0], got[1])
		}
	}

	// A create report whose name is not the requested one is incomplete:
	// the caller deletes that checkpoint by id.
	other := &fakePSRunner{out: strings.Replace(create.out, lcCPName, CheckpointNamePrefix+"ffffffffffffffffffffffffffffffff", 1)}
	var inc *CheckpointCreateIncompleteError
	if _, err := createBackupCheckpointWith(ctx, other.run, CheckpointRequest{VMID: lcVMID, Name: lcCPName, Type: "ProductionOnly"}); !errors.As(err, &inc) || inc.CheckpointID != lcCPID {
		t.Fatalf("create reporting another name = %v; want an incomplete error carrying the id", err)
	}

	// Once the caller has cancelled, a mutating step does not start.
	cancel()
	notStarted := &fakePSRunner{out: create.out}
	if _, err := createBackupCheckpointWith(ctx, notStarted.run, CheckpointRequest{VMID: lcVMID, Name: lcCPName, Type: "ProductionOnly"}); err == nil || notStarted.calls != 0 {
		t.Fatalf("create after cancel: err %v, calls %d", err, notStarted.calls)
	}

	// Script errors are returned wrapped.
	boom := &fakePSRunner{err: errors.New("powershell failed: boom")}
	if _, err := deleteBackupCheckpointWith(context.Background(), boom.run, lcVMID, lcCPID, lcCPName, lcNotBefore); err == nil || !strings.Contains(err.Error(), "boom") {
		t.Fatalf("delete error = %v", err)
	}

	// A mismatch the script reports reaches the caller as ErrCheckpointNotOurs.
	notOurs := &fakePSRunner{out: `{"deleted":false,"absent":false,"vmFound":true,"mismatch":"creationTime"}`}
	if _, err := deleteBackupCheckpointWith(context.Background(), notOurs.run, lcVMID, lcCPID, lcCPName, lcNotBefore); !errors.Is(err, ErrCheckpointNotOurs) {
		t.Fatalf("delete of a checkpoint that is not ours = %v, want ErrCheckpointNotOurs", err)
	}
	// Without a creation-time bound no script runs.
	unbounded := &fakePSRunner{out: `{"deleted":true}`}
	if _, err := deleteBackupCheckpointWith(context.Background(), unbounded.run, lcVMID, lcCPID, lcCPName, time.Time{}); err == nil || unbounded.calls != 0 {
		t.Fatalf("delete without notBefore: err %v, calls %d", err, unbounded.calls)
	}
}

// A create whose outcome Hyper-V did not report (the script timed out and was
// killed, or ended without output of its own) may still produce a checkpoint
// after the runner returns: it wraps ErrCheckpointCreateOutcomeUnknown and
// keeps its text. Hyper-V's own refusal, and a create that never started, do
// not.
func TestCreateBackupCheckpoint_OutcomeUnknownOnlyWhenHyperVDidNotReport(t *testing.T) {
	req := CheckpointRequest{VMID: lcVMID, Name: lcCPName, Type: "ProductionOnly"}
	for _, tc := range []struct {
		name    string
		err     error
		unknown bool
	}{
		{"timed out", errors.New(`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe timed out after 10m0s: `), true},
		{"timed out after some output", errors.New("powershell.exe timed out after 10m0s: WARNING: waiting for the guest"), true},
		{"exited without output", errors.New("powershell.exe failed: exit status 1: \r\n "), true},
		{"exited with only a CLIXML header", errors.New("powershell.exe failed: exit status 1: #< CLIXML\r\n"), true},
		{"could not start", errors.New(`powershell.exe failed: exec: "powershell.exe": executable file not found in %PATH%: `), true},
		{"killed by a signal", errors.New("powershell.exe failed: signal: killed: "), true},
		{"Hyper-V refused", errors.New("powershell.exe failed: exit status 1: Checkpoint-VM : Checkpoint operation failed.\r\nProduction checkpoints cannot be created.\r\n"), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			run := &fakePSRunner{err: tc.err}
			_, err := createBackupCheckpointWith(context.Background(), run.run, req)
			if err == nil {
				t.Fatal("create succeeded")
			}
			if got := errors.Is(err, ErrCheckpointCreateOutcomeUnknown); got != tc.unknown {
				t.Fatalf("errors.Is(%q, ErrCheckpointCreateOutcomeUnknown) = %v, want %v", err, got, tc.unknown)
			}
			if !errors.Is(err, tc.err) {
				t.Fatalf("error %v does not wrap the runner's error", err)
			}
			if want := "create backup checkpoint " + lcCPName + " of VM " + lcVMID + ": " + tc.err.Error(); err.Error() != want {
				t.Fatalf("error text = %q, want %q", err.Error(), want)
			}
		})
	}

	t.Run("not started after cancel", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		run := &fakePSRunner{}
		_, err := createBackupCheckpointWith(ctx, run.run, req)
		if err == nil || run.calls != 0 || errors.Is(err, ErrCheckpointCreateOutcomeUnknown) {
			t.Fatalf("create after cancel = %v (calls %d); want a not-started error that is not outcome-unknown", err, run.calls)
		}
	})
	t.Run("finished but unparseable report", func(t *testing.T) {
		run := &fakePSRunner{out: "not a report"}
		if _, err := createBackupCheckpointWith(context.Background(), run.run, req); err == nil || errors.Is(err, ErrCheckpointCreateOutcomeUnknown) {
			t.Fatalf("unparseable report = %v; the script finished, so its outcome is known to Hyper-V", err)
		}
	})
	if CheckpointCreateTimeout != checkpointCreateTimeout {
		t.Fatalf("CheckpointCreateTimeout = %s, want %s", CheckpointCreateTimeout, checkpointCreateTimeout)
	}
}
