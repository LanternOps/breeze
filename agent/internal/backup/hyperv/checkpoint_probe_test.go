package hyperv

import (
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

func TestBuildCheckpointProbeScript_SelectsByExactNameAndReportsFacts(t *testing.T) {
	if _, err := buildCheckpointProbeScript("  "); err == nil {
		t.Fatal("blank VM name: want an error")
	}
	for _, tc := range hostileNames {
		t.Run(tc.name, func(t *testing.T) {
			s, err := buildCheckpointProbeScript(tc.in)
			if err != nil {
				t.Fatalf("buildCheckpointProbeScript: %v", err)
			}
			if selectsByNameParameter(s) {
				t.Fatalf("script selects via a wildcard-aware -Name parameter:\n%s", s)
			}
			if !strings.Contains(s, "$name = "+psQuote(tc.in)+"\n") {
				t.Fatalf("script does not bind $name to the quoted VM name:\n%s", s)
			}
		})
	}
	s, err := buildCheckpointProbeScript("APP01")
	if err != nil {
		t.Fatalf("buildCheckpointProbeScript: %v", err)
	}
	for _, want := range []string{
		"$ErrorActionPreference = 'Stop'",
		"$_.Name -eq $name",
		"vmSelection = 'not_found'",
		"vmSelection = 'ambiguous'",
		"$vm.Id.Guid",
		"$vm.State",
		"$vm.CheckpointType",
		"$vm.ReplicationMode",
		"$vm.Version",
		"configurationVersion =",
		"Msvm_VirtualSystemSettingData",
		"ConfigurationDataRoot",
		"ConfigurationFile",
		"Msvm_KvpExchangeComponent",
		"GuestIntrinsicExchangeItems",
		"OSName",
		"$vm.SnapshotFileLocation",
		"$vm.Generation",
		"Get-VMSecurity",
		"TpmEnabled",
		"$vm.MemoryAssigned",
		"DiskNumber",
		"SupportPersistentReservations",
		".vhds",
		"Get-VHD -Path $p",
		"ParentPath",
		"fileSize = [int64]$vhd.FileSize",
		"size = [int64]$vhd.Size",
		`Get-Counter -Counter '\Hyper-V Virtual Storage Device(*)\Write Bytes/sec' -SampleInterval 5 -MaxSamples 12`,
		"function Get-BreezeCounterInstanceKey",
		"writeBytesPerSec = $writeRates",
		"Remove-TypeData System.Array",
		"ConvertTo-Json -Compress -Depth",
		"Get-VMSnapshot -VM $vm",
		"checkpoints = $checkpoints.Count",
	} {
		if !strings.Contains(s, want) {
			t.Errorf("probe script lacks %q", want)
		}
	}
	// The probe runs the VM's selection first and prints exactly one result.
	if !strings.Contains(s, psEstimateSelectVM) {
		t.Error("probe script does not select the VM with psEstimateSelectVM")
	}
	if got := strings.Count(s, "ConvertTo-Json"); got != 3 {
		t.Errorf("ConvertTo-Json appears %d times; want 3 (two selection markers, one result)", got)
	}
	// The counter-instance rule is isolated in its own const so the lab rule
	// replaces one place.
	if !strings.Contains(s, psCounterInstanceKey) {
		t.Error("probe script does not embed psCounterInstanceKey")
	}
	if strings.Count(s, "{") != strings.Count(s, "}") {
		t.Errorf("unbalanced braces: %d '{' vs %d '}'", strings.Count(s, "{"), strings.Count(s, "}"))
	}
	if strings.Count(s, "(") != strings.Count(s, ")") {
		t.Errorf("unbalanced parentheses: %d '(' vs %d ')'", strings.Count(s, "("), strings.Count(s, ")"))
	}
}

// The lab rule (2026-12-04): an instance is the file path lowercased with '\'
// replaced by '-', and it keeps the name of the file current at VM start, so a
// drive is matched by walking its chain from the current file to the base.
func TestBuildCheckpointProbeScript_CounterInstanceRuleWalksTheChain(t *testing.T) {
	s, err := buildCheckpointProbeScript("APP01")
	if err != nil {
		t.Fatalf("buildCheckpointProbeScript: %v", err)
	}
	for _, want := range []string{
		// Key: lowercase, '\' -> '-'.
		"function Get-BreezeCounterInstanceKey([string]$path) {\n  return $path.ToLowerInvariant().Replace('\\', '-')\n}",
		// Match: walk the chain in order (Chain[0] first), first instance with samples wins.
		"function Find-BreezeCounterInstance($disk, $counts) {",
		"foreach ($f in @($disk.chain)) {",
		"$key = Get-BreezeCounterInstanceKey ([string]$f.path)",
		"if ($key -and $counts.ContainsKey($key) -and $counts[$key] -gt 0) { return $key }",
		// The rate loop matches through the chain walk, never the drive path alone.
		"$key = Find-BreezeCounterInstance $d $cnt",
		// Any unmatched drive leaves the whole VM's rates null.
		"else { $matchedAll = $false }",
		"if ($matchedAll) { $writeRates = $rates }",
		// Averages per instance, never across instances.
		"$rates[$d.path] = $sum[$key] / $cnt[$key]",
	} {
		if !strings.Contains(s, want) {
			t.Errorf("probe script lacks %q", want)
		}
	}
	if strings.Contains(s, "LAB RULE PENDING") || strings.Contains(psCounterInstanceKey, "LAB RULE PENDING") {
		t.Error("the pending-lab-rule marker is still present")
	}
	if strings.Contains(s, "Get-BreezeCounterInstanceKey $d.path") {
		t.Error("the rate loop keys a drive by its current path only")
	}
}

// An Off VM has no storage-device counter instances (lab, 2026-12-04: the
// counter read failed at once and the preflight refused every Off VM on the
// system volume). Its guest writes nothing, so its rate is a known 0 for
// every disk, without sampling; the live guard still covers a VM started
// during the backup.
func TestBuildCheckpointProbeScript_OffVMReportsZeroRatesWithoutSampling(t *testing.T) {
	s, err := buildCheckpointProbeScript("APP01")
	if err != nil {
		t.Fatalf("buildCheckpointProbeScript: %v", err)
	}
	off := "if ([string]$vm.State -eq 'Off') {\n  $writeRates = @{}\n  foreach ($d in $disks) { $writeRates[$d.path] = [double]0 }\n} else {\ntry {"
	if !strings.Contains(s, off) {
		t.Fatalf("probe script lacks the Off-VM zero-rate branch %q", off)
	}
	if strings.Index(s, off) > strings.Index(s, "Get-Counter -Counter") {
		t.Error("the Off-VM branch must come before (and skip) the counter sampling")
	}
}

const probeVMID = "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"

func TestParseCheckpointProbe(t *testing.T) {
	full := `WARNING: something chatty
{"vmId":"` + probeVMID + `","name":"APP01","state":"Running","checkpointType":"Production","replicationMode":"None","configurationVersion":"9.0","configurationFile":"D:\\VMs\\APP01\\Virtual Machines\\` + strings.ToUpper(probeVMID) + `.vmcx","guestOS":"Windows Server 2022 Datacenter","snapshotFileLocation":"D:\\VMs\\APP01","generation":2,"vtpm":true,"memoryAssigned":4294967296,"checkpoints":0,"passThroughDisks":0,"sharedVhdx":0,"vhdSets":0,` +
		`"disks":[{"path":"D:\\VMs\\APP01\\os_A.avhdx","chain":[{"path":"D:\\VMs\\APP01\\os_A.avhdx","fileSize":1000,"size":64424509440},{"path":"D:\\VMs\\base.vhdx","fileSize":5000,"size":64424509440}]},` +
		`{"path":"D:\\VMs\\APP01\\data.avhdx","chain":[{"path":"D:\\VMs\\APP01\\data.avhdx","fileSize":300,"size":107374182400},{"path":"d:\\vms\\BASE.vhdx","fileSize":5000,"size":64424509440}]}],` +
		`"writeBytesPerSec":{"D:\\VMs\\APP01\\os_A.avhdx":1048576.5,"D:\\VMs\\APP01\\data.avhdx":0}}`
	got, err := parseCheckpointProbe(full)
	if err != nil {
		t.Fatalf("parseCheckpointProbe: %v", err)
	}
	want := CheckpointProbe{
		VMID: probeVMID, Name: "APP01", State: "Running", CheckpointType: "Production", ReplicationMode: "None",
		ConfigurationVersion: "9.0", ConfigurationFile: `D:\VMs\APP01\Virtual Machines\` + strings.ToUpper(probeVMID) + `.vmcx`,
		GuestOS: "Windows Server 2022 Datacenter", SnapshotFileLocation: `D:\VMs\APP01`,
		Generation: 2, VTPM: true, MemoryAssigned: 4294967296,
		Disks: []ProbeDisk{
			{Path: `D:\VMs\APP01\os_A.avhdx`, Chain: []ProbeVHD{
				{Path: `D:\VMs\APP01\os_A.avhdx`, FileSize: 1000, VirtualSize: 64424509440},
				{Path: `D:\VMs\base.vhdx`, FileSize: 5000, VirtualSize: 64424509440},
			}},
			{Path: `D:\VMs\APP01\data.avhdx`, Chain: []ProbeVHD{
				{Path: `D:\VMs\APP01\data.avhdx`, FileSize: 300, VirtualSize: 107374182400},
				{Path: `d:\vms\BASE.vhdx`, FileSize: 5000, VirtualSize: 64424509440},
			}},
		},
		WriteBytesPerSec: map[string]float64{`D:\VMs\APP01\os_A.avhdx`: 1048576.5, `D:\VMs\APP01\data.avhdx`: 0},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("parsed probe:\n got %#v\nwant %#v", got, want)
	}

	base := `"vmId":"` + probeVMID + `","name":"APP01","state":"Off","checkpointType":"ProductionOnly","replicationMode":"None","configurationVersion":"10.0","configurationFile":"C:\\x.vmcx","guestOS":"","snapshotFileLocation":"C:\\","generation":1,"vtpm":false,"memoryAssigned":0,"checkpoints":0,"passThroughDisks":0,"sharedVhdx":0,"vhdSets":0`

	t.Run("write rate null is nil", func(t *testing.T) {
		p, err := parseCheckpointProbe(`{` + base + `,"disks":[{"path":"C:\\a.vhdx","chain":[{"path":"C:\\a.vhdx","fileSize":1,"size":2}]}],"writeBytesPerSec":null}`)
		if err != nil {
			t.Fatal(err)
		}
		if p.WriteBytesPerSec != nil {
			t.Fatalf("WriteBytesPerSec = %#v; want nil", p.WriteBytesPerSec)
		}
	})
	t.Run("write rate missing a disk is nil", func(t *testing.T) {
		p, err := parseCheckpointProbe(`{` + base + `,"disks":[{"path":"C:\\a.vhdx","chain":[{"path":"C:\\a.vhdx","fileSize":1,"size":2}]}],"writeBytesPerSec":{"C:\\other.vhdx":5}}`)
		if err != nil {
			t.Fatal(err)
		}
		if p.WriteBytesPerSec != nil {
			t.Fatalf("WriteBytesPerSec = %#v; want nil (a disk has no rate)", p.WriteBytesPerSec)
		}
	})
	t.Run("single-element arrays rendered as objects", func(t *testing.T) {
		p, err := parseCheckpointProbe(`{` + base + `,"disks":{"path":"C:\\a.vhdx","chain":{"path":"C:\\a.vhdx","fileSize":1,"size":2}},"writeBytesPerSec":{"C:\\a.vhdx":7}}`)
		if err != nil {
			t.Fatal(err)
		}
		want := []ProbeDisk{{Path: `C:\a.vhdx`, Chain: []ProbeVHD{{Path: `C:\a.vhdx`, FileSize: 1, VirtualSize: 2}}}}
		if !reflect.DeepEqual(p.Disks, want) {
			t.Fatalf("Disks = %#v; want %#v", p.Disks, want)
		}
		if p.WriteBytesPerSec[`C:\a.vhdx`] != 7 {
			t.Fatalf("WriteBytesPerSec = %#v", p.WriteBytesPerSec)
		}
	})
	t.Run("PS 5.1 value/Count array wrapper", func(t *testing.T) {
		p, err := parseCheckpointProbe(`{` + base + `,"disks":{"value":[{"path":"C:\\a.vhdx","chain":{"value":[{"path":"C:\\a.vhdx","fileSize":1,"size":2}],"Count":1}}],"Count":1},"writeBytesPerSec":null}`)
		if err != nil {
			t.Fatal(err)
		}
		want := []ProbeDisk{{Path: `C:\a.vhdx`, Chain: []ProbeVHD{{Path: `C:\a.vhdx`, FileSize: 1, VirtualSize: 2}}}}
		if !reflect.DeepEqual(p.Disks, want) {
			t.Fatalf("Disks = %#v; want %#v", p.Disks, want)
		}
	})
	t.Run("no disks", func(t *testing.T) {
		p, err := parseCheckpointProbe(`{` + base + `,"disks":[],"writeBytesPerSec":{}}`)
		if err != nil {
			t.Fatal(err)
		}
		if len(p.Disks) != 0 {
			t.Fatalf("Disks = %#v; want none", p.Disks)
		}
	})
	t.Run("checkpoint count parsed", func(t *testing.T) {
		p, err := parseCheckpointProbe(strings.Replace(`{`+base+`,"disks":[]}`, `"checkpoints":0`, `"checkpoints":3`, 1))
		if err != nil {
			t.Fatal(err)
		}
		if p.Checkpoints != 3 {
			t.Fatalf("Checkpoints = %d; want 3", p.Checkpoints)
		}
	})
	t.Run("not found", func(t *testing.T) {
		_, err := parseCheckpointProbe(`{"vmSelection":"not_found","vmCount":0}`)
		if !errors.Is(err, ErrVMNotFound) {
			t.Fatalf("err = %v; want ErrVMNotFound", err)
		}
	})
	t.Run("ambiguous", func(t *testing.T) {
		_, err := parseCheckpointProbe(`{"vmSelection":"ambiguous","vmCount":2}`)
		if !errors.Is(err, ErrVMAmbiguous) || !strings.Contains(err.Error(), "2 VMs") {
			t.Fatalf("err = %v; want ErrVMAmbiguous naming 2 VMs", err)
		}
	})

	for _, bad := range []struct{ name, out string }{
		{"no JSON", "Get-VM : access denied"},
		{"unknown selection", `{"vmSelection":"weird"}`},
		{"malformed JSON", `{"vmId":`},
		{"invalid VM id", `{"vmId":"not-a-guid","name":"APP01","state":"Off","checkpointType":"Production","replicationMode":"None","configurationVersion":"9.0","disks":[]}`},
		{"missing state", strings.Replace(`{`+base+`,"disks":[]}`, `"state":"Off"`, `"state":""`, 1)},
		{"missing replication mode", strings.Replace(`{`+base+`,"disks":[]}`, `"replicationMode":"None"`, `"replicationMode":""`, 1)},
		{"missing checkpoint type", strings.Replace(`{`+base+`,"disks":[]}`, `"checkpointType":"ProductionOnly"`, `"checkpointType":""`, 1)},
		{"missing configuration version", strings.Replace(`{`+base+`,"disks":[]}`, `"configurationVersion":"10.0"`, `"configurationVersion":""`, 1)},
		{"negative file size", `{` + base + `,"disks":[{"path":"C:\\a.vhdx","chain":[{"path":"C:\\a.vhdx","fileSize":-1,"size":2}]}]}`},
		{"empty chain", `{` + base + `,"disks":[{"path":"C:\\a.vhdx","chain":[]}]}`},
		{"chain does not start at the disk", `{` + base + `,"disks":[{"path":"C:\\a.vhdx","chain":[{"path":"C:\\b.vhdx","fileSize":1,"size":2}]}]}`},
		// The checkpoint count decides a refusal: it must be reported.
		{"missing checkpoint count", strings.Replace(`{`+base+`,"disks":[]}`, `"checkpoints":0,`, ``, 1)},
		{"null checkpoint count", strings.Replace(`{`+base+`,"disks":[]}`, `"checkpoints":0`, `"checkpoints":null`, 1)},
		{"negative checkpoint count", strings.Replace(`{`+base+`,"disks":[]}`, `"checkpoints":0`, `"checkpoints":-1`, 1)},
		{"negative write rate", `{` + base + `,"disks":[{"path":"C:\\a.vhdx","chain":[{"path":"C:\\a.vhdx","fileSize":1,"size":2}]}],"writeBytesPerSec":{"C:\\a.vhdx":-3}}`},
	} {
		t.Run(bad.name, func(t *testing.T) {
			if _, err := parseCheckpointProbe(bad.out); err == nil {
				t.Fatalf("want an error for %s", bad.out)
			}
		})
	}
}

func TestCheckpointProbe_UniqueUploadBytes(t *testing.T) {
	p := CheckpointProbe{Disks: []ProbeDisk{
		{Path: `D:\VMs\os_A.avhdx`, Chain: []ProbeVHD{
			{Path: `D:\VMs\os_A.avhdx`, FileSize: 1000, VirtualSize: 1 << 40},
			{Path: `D:\VMs\base.vhdx`, FileSize: 5000, VirtualSize: 1 << 40},
		}},
		{Path: `D:\VMs\data_A.avhdx`, Chain: []ProbeVHD{
			{Path: `D:\VMs\data_A.avhdx`, FileSize: 300, VirtualSize: 1 << 40},
			{Path: `d:\vms\BASE.VHDX`, FileSize: 5000, VirtualSize: 1 << 40},
		}},
	}}
	const want = 1000 + 5000 + 300 + 64<<20
	if got := p.UniqueUploadBytes(); got != want {
		t.Fatalf("UniqueUploadBytes = %d; want %d (shared base counted once, plus 64 MiB)", got, want)
	}
	if got := (CheckpointProbe{}).UniqueUploadBytes(); got != 64<<20 {
		t.Fatalf("no disks: UniqueUploadBytes = %d; want 64 MiB", got)
	}
}

func supportedProbe(state string) CheckpointProbe {
	return CheckpointProbe{
		VMID: probeVMID, Name: "APP01", State: state, CheckpointType: "Production", ReplicationMode: "None",
		ConfigurationVersion: "9.0", ConfigurationFile: `D:\VMs\APP01\Virtual Machines\` + probeVMID + `.vmcx`,
		Generation: 2,
	}
}

func TestCheckpointRefusal(t *testing.T) {
	const (
		passThrough = `hyperv_checkpoint_unsupported: VM "APP01" has %d pass-through disk(s), which a checkpoint cannot include. Back it up with the export method, or back up that disk's data from inside the VM.`
		shared      = `hyperv_checkpoint_unsupported: VM "APP01" has a shared virtual hard disk (shared VHDX or VHD Set), which checkpoint backups do not support yet. Back it up with the export method.`
		replica     = `hyperv_checkpoint_unsupported: VM "APP01" takes part in Hyper-V Replica (replication mode %s), which checkpoint backups do not support yet. Back it up with the export method.`
		disabled    = `hyperv_checkpoint_unsupported: checkpoints are disabled for VM "APP01". Enable production checkpoints for it in Hyper-V Manager, or back it up with the export method.`
		state       = `hyperv_checkpoint_unsupported: VM "APP01" is %s; a checkpoint backup needs it Running or Off. Start or shut down the VM, or back it up with the export method.`
		xml         = `hyperv_checkpoint_unsupported: VM "APP01" uses configuration version %s, which stores its configuration as XML; checkpoint backups need version 6.2 or later. Upgrade its configuration version, or back it up with the export method.`
		hasCps      = `hyperv_checkpoint_unsupported: VM "APP01" has %d checkpoint(s). A checkpoint backup of a VM that has its own checkpoints could not be restored, so none was taken. Delete the VM's checkpoints in Hyper-V Manager, or back it up with the export method.`
		cpDisk      = `hyperv_checkpoint_unsupported: VM "APP01" runs on the checkpoint disk file %q although Hyper-V lists no checkpoint for it (a hidden checkpoint of another backup product, or a merge that has not finished). A checkpoint backup of it could not be restored, so none was taken. Let the merge finish or remove the other product's checkpoint, or back it up with the export method.`
	)
	chain := func(paths ...string) []ProbeDisk {
		d := ProbeDisk{Path: paths[0]}
		for _, p := range paths {
			d.Chain = append(d.Chain, ProbeVHD{Path: p})
		}
		return []ProbeDisk{d}
	}
	with := func(f func(*CheckpointProbe)) CheckpointProbe {
		p := supportedProbe("Running")
		f(&p)
		return p
	}
	for _, tc := range []struct {
		name string
		p    CheckpointProbe
		want string // "" = supported
	}{
		{"running supported", supportedProbe("Running"), ""},
		{"off supported", supportedProbe("Off"), ""},
		{"production only supported", with(func(p *CheckpointProbe) { p.CheckpointType = "ProductionOnly" }), ""},
		{"standard supported", with(func(p *CheckpointProbe) { p.CheckpointType = "Standard" }), ""},
		{"version 8.0 supported", with(func(p *CheckpointProbe) { p.ConfigurationVersion = "8.0" }), ""},
		{"version 6.2 supported", with(func(p *CheckpointProbe) { p.ConfigurationVersion = "6.2" }), ""},
		{"version 10.0 supported", with(func(p *CheckpointProbe) { p.ConfigurationVersion = "10.0" }), ""},
		{"version 254.0 supported", with(func(p *CheckpointProbe) { p.ConfigurationVersion = "254.0" }), ""},
		{"vmcx extension any case", with(func(p *CheckpointProbe) { p.ConfigurationFile = `D:\X.VMCX` }), ""},
		{"lowercase state and mode", with(func(p *CheckpointProbe) { p.State = "running"; p.ReplicationMode = "none" }), ""},
		// A disk that is a differencing child of a base image, with no
		// checkpoint, restores (W06 lab): it is supported.
		{"differencing disk without checkpoint supported", with(func(p *CheckpointProbe) { p.Disks = chain(`D:\VMs\APP01\os.vhdx`, `D:\Base\base.vhdx`) }), ""},

		{"has checkpoints", with(func(p *CheckpointProbe) { p.Checkpoints = 2 }), fmt.Sprintf(hasCps, 2)},
		{"has one checkpoint and runs on its avhdx", with(func(p *CheckpointProbe) {
			p.Checkpoints = 1
			p.Disks = chain(`D:\VMs\APP01\os_8B2C.avhdx`, `D:\VMs\APP01\os.vhdx`)
		}), fmt.Sprintf(hasCps, 1)},
		{"hidden checkpoint: avhdx in the chain, none listed", with(func(p *CheckpointProbe) {
			p.Disks = chain(`D:\VMs\APP01\os_8B2C.AVHDX`, `D:\VMs\APP01\os.vhdx`)
		}), fmt.Sprintf(cpDisk, `D:\VMs\APP01\os_8B2C.AVHDX`)},
		{"avhd ancestor in the chain", with(func(p *CheckpointProbe) {
			p.Disks = chain(`D:\VMs\APP01\os.vhd`, `D:\VMs\APP01\old_1.avhd`, `D:\VMs\base.vhd`)
		}), fmt.Sprintf(cpDisk, `D:\VMs\APP01\old_1.avhd`)},

		{"pass-through", with(func(p *CheckpointProbe) { p.PassThroughDisks = 2 }), fmt.Sprintf(passThrough, 2)},
		{"shared VHDX", with(func(p *CheckpointProbe) { p.SharedVHDX = 1 }), shared},
		{"VHD Set", with(func(p *CheckpointProbe) { p.VHDSets = 1 }), shared},
		{"replica primary", with(func(p *CheckpointProbe) { p.ReplicationMode = "Primary" }), fmt.Sprintf(replica, "Primary")},
		{"replica replica", with(func(p *CheckpointProbe) { p.ReplicationMode = "Replica" }), fmt.Sprintf(replica, "Replica")},
		{"extended replica", with(func(p *CheckpointProbe) { p.ReplicationMode = "ExtendedReplica" }), fmt.Sprintf(replica, "ExtendedReplica")},
		{"checkpoints disabled", with(func(p *CheckpointProbe) { p.CheckpointType = "Disabled" }), disabled},
		{"saved", supportedProbe("Saved"), fmt.Sprintf(state, "Saved")},
		{"paused", supportedProbe("Paused"), fmt.Sprintf(state, "Paused")},
		{"starting", supportedProbe("Starting"), fmt.Sprintf(state, "Starting")},
		{"version 5.0", with(func(p *CheckpointProbe) { p.ConfigurationVersion = "5.0" }), fmt.Sprintf(xml, "5.0")},
		{"version 6.0", with(func(p *CheckpointProbe) { p.ConfigurationVersion = "6.0" }), fmt.Sprintf(xml, "6.0")},
		{"version 6.1", with(func(p *CheckpointProbe) { p.ConfigurationVersion = "6.1" }), fmt.Sprintf(xml, "6.1")},
		{"version unparseable", with(func(p *CheckpointProbe) { p.ConfigurationVersion = "nine" }), fmt.Sprintf(xml, "nine")},
		{"xml configuration file", with(func(p *CheckpointProbe) { p.ConfigurationFile = `D:\VMs\APP01\Virtual Machines\` + probeVMID + `.xml` }), fmt.Sprintf(xml, "9.0")},
		{"no configuration file", with(func(p *CheckpointProbe) { p.ConfigurationFile = "" }), fmt.Sprintf(xml, "9.0")},

		// Rule order: pass-through, shared, replica, disabled, state, xml.
		{"pass-through wins over state", func() CheckpointProbe { p := supportedProbe("Saved"); p.PassThroughDisks = 1; return p }(), fmt.Sprintf(passThrough, 1)},
		{"pass-through wins over shared", with(func(p *CheckpointProbe) { p.PassThroughDisks = 1; p.SharedVHDX = 1 }), fmt.Sprintf(passThrough, 1)},
		{"shared wins over replica", with(func(p *CheckpointProbe) { p.VHDSets = 1; p.ReplicationMode = "Primary" }), shared},
		{"replica wins over disabled", with(func(p *CheckpointProbe) { p.ReplicationMode = "Primary"; p.CheckpointType = "Disabled" }), fmt.Sprintf(replica, "Primary")},
		{"disabled wins over state", func() CheckpointProbe { p := supportedProbe("Paused"); p.CheckpointType = "Disabled"; return p }(), disabled},
		{"state wins over xml", func() CheckpointProbe { p := supportedProbe("Saved"); p.ConfigurationVersion = "5.0"; return p }(), fmt.Sprintf(state, "Saved")},
		{"xml wins over checkpoints", with(func(p *CheckpointProbe) { p.ConfigurationVersion = "5.0"; p.Checkpoints = 1 }), fmt.Sprintf(xml, "5.0")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := CheckpointRefusal(tc.p)
			if tc.want == "" {
				if err != nil {
					t.Fatalf("CheckpointRefusal = %v; want nil", err)
				}
				return
			}
			if err == nil {
				t.Fatalf("CheckpointRefusal = nil; want %q", tc.want)
			}
			if err.Error() != tc.want {
				t.Fatalf("CheckpointRefusal:\n got %q\nwant %q", err.Error(), tc.want)
			}
			if !errors.Is(err, ErrCheckpointUnsupported) {
				t.Fatalf("refusal does not wrap ErrCheckpointUnsupported: %v", err)
			}
			if !strings.HasPrefix(err.Error(), hypervCheckpointUnsupportedToken+": ") {
				t.Fatalf("refusal does not start with the token: %q", err.Error())
			}
		})
	}
}
