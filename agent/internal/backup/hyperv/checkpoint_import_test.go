package hyperv

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path"
	"regexp"
	"strings"
	"testing"
	"time"
)

const (
	ciDest    = `D:\VMs\breeze-restore-app01-x`
	ciVHDDest = ciDest + `\Virtual Hard Disks`
	ciStaging = `E:\stage\breeze-hyperv-restore-1\vm\Virtual Hard Disks`
	ciConfig  = `E:\stage\breeze-hyperv-restore-1\vm\Virtual Machines\3F2504E0-4F89-41D3-9A0C-0305E82C3301.vmcx`
	ciVMID    = "1b4e28ba-2fa1-41d2-883f-0016d3cca427"
	ciParents = ciDest + `\Parents`
	// ciAVHDX is the restorable stand-in for the fixture's .avhdx leaf (a
	// snapshot of a VM with its own checkpoints is refused); ciBase is its base.
	ciAVHDX = "APP01.vhdx"
	ciBase  = ciParents + `\APP01-base.vhdx`
)

// fixtureImportParams builds import params from the shared golden fixture the
// way the restore planner does: ancestors under ParentsDir, attachment leaves
// under StagingVHD, each slot's expected chain = the leaf's copied path under
// VHDDest then its ancestors under ParentsDir. The fixture's .avhdx leaf is
// renamed to a plain .vhdx (APP01.vhdx, base APP01-base.vhdx).
func fixtureImportParams(t *testing.T) CheckpointImportParams {
	t.Helper()
	raw, err := os.ReadFile("../../../../packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json")
	if err != nil {
		t.Fatalf("read shared fixture: %v", err)
	}
	var m CheckpointManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("decode shared fixture: %v", err)
	}
	if err := m.Validate(m.ID); err != nil {
		t.Fatalf("shared fixture rejected: %v", err)
	}
	return paramsFromManifest(t, &m)
}

func paramsFromManifest(t *testing.T, m *CheckpointManifest) CheckpointImportParams {
	t.Helper()
	leaf := map[string]bool{}
	for _, a := range m.Attachments {
		leaf[a.LeafNodeID] = true
	}
	byID := map[string]CheckpointDisk{}
	nodePath := map[string]string{}
	p := CheckpointImportParams{
		VMName: "APP01-restored", Dest: ciDest, VHDDest: ciVHDDest, ParentsDir: ciParents, StagingVHD: ciStaging,
		ConfigPath: ciConfig, OriginalCheckpointType: m.OriginalCheckpointType,
	}
	for _, d := range m.Disks {
		byID[d.NodeID] = d
		name := restorableName(path.Base(d.RestorePath))
		dir := ciParents
		if leaf[d.NodeID] {
			dir = ciStaging
		}
		nodePath[d.NodeID] = dir + `\` + name
		parent := ""
		if d.ParentNodeID != nil {
			parent = *d.ParentNodeID
		}
		p.Nodes = append(p.Nodes, PlannedNode{NodeID: d.NodeID, ParentNodeID: parent, Path: nodePath[d.NodeID]})
	}
	for _, a := range m.Attachments {
		d := byID[a.LeafNodeID]
		chain := []string{ciVHDDest + `\` + restorableName(path.Base(d.RestorePath))}
		for d.ParentNodeID != nil {
			d = byID[*d.ParentNodeID]
			chain = append(chain, nodePath[d.NodeID])
		}
		p.Slots = append(p.Slots, PlannedSlot{
			ControllerType: a.ControllerType, ControllerNumber: a.ControllerNumber, ControllerLocation: a.ControllerLocation,
			LeafPath: nodePath[a.LeafNodeID], ExpectedChain: chain,
		})
	}
	return p
}

func restorableName(n string) string {
	switch {
	case IsCheckpointDiskName(n):
		return "APP01.vhdx"
	case n == "APP01.vhdx":
		return "APP01-base.vhdx"
	}
	return n
}

func mustImportScript(t *testing.T, p CheckpointImportParams) string {
	t.Helper()
	s, err := buildCheckpointImportScript(p)
	if err != nil {
		t.Fatalf("buildCheckpointImportScript: %v", err)
	}
	return s
}

func mustFinishScript(t *testing.T, p CheckpointImportParams) string {
	t.Helper()
	s, err := buildCheckpointFinishScript(ciVMID, p)
	if err != nil {
		t.Fatalf("buildCheckpointFinishScript: %v", err)
	}
	return s
}

func mustIndex(t *testing.T, s, sub string) int {
	t.Helper()
	i := strings.Index(s, sub)
	if i < 0 {
		t.Fatalf("script lacks %q:\n%s", sub, s)
	}
	return i
}

func TestFixtureImportParams_Shape(t *testing.T) {
	p := fixtureImportParams(t)
	if len(p.Nodes) != 4 || len(p.Slots) != 3 {
		t.Fatalf("fixture params: %d nodes, %d slots", len(p.Nodes), len(p.Slots))
	}
	want := []string{ciVHDDest + `\` + ciAVHDX, ciBase}
	if strings.Join(p.Slots[0].ExpectedChain, "|") != strings.Join(want, "|") {
		t.Fatalf("slot 0 chain = %v, want %v", p.Slots[0].ExpectedChain, want)
	}
}

func TestBuildCheckpointImportScript_ReparentsAndVerifiesBeforeCompare(t *testing.T) {
	s := mustImportScript(t, fixtureImportParams(t))
	compare := mustIndex(t, s, "Compare-VM -Path $config")
	setVHD := mustIndex(t, s, "Set-VHD -Path '"+ciStaging+`\`+ciAVHDX+"' -ParentPath '"+ciBase+"'")
	check := mustIndex(t, s, "(Get-VHD -Path '"+ciStaging+`\`+ciAVHDX+"').ParentPath")
	if setVHD >= check || check >= compare {
		t.Fatalf("order: Set-VHD %d, ParentPath check %d, Compare-VM %d", setVHD, check, compare)
	}
	if strings.Count(s, "Set-VHD ") != 1 {
		t.Fatalf("fixture has exactly one child; got %d Set-VHD:\n%s", strings.Count(s, "Set-VHD "), s)
	}
	if strings.Contains(s, "IgnoreIdMismatch") {
		t.Fatal("Set-VHD must not pass -IgnoreIdMismatch")
	}
	// The comparison is case-insensitive and its throw names the node.
	mustIndex(t, s, "OrdinalIgnoreCase")
	mustIndex(t, s, "'d1'")
	if mustIndex(t, s, psRequireVMNameFree) > setVHD {
		t.Fatal("the VM name must be checked before the disks are touched")
	}
	if !strings.HasPrefix(s, "$ErrorActionPreference = 'Stop'\n") {
		t.Fatalf("script must stop on any error:\n%s", s)
	}
}

func TestBuildCheckpointImportScript_ReparentsParentsBeforeChildren(t *testing.T) {
	p := fixtureImportParams(t)
	// Three-deep chain on slot 0: base APP01.vhdx <- mid.avhdx <- leaf, listed
	// leaf first so input order would re-parent the child first.
	mid := ciParents + `\mid.vhdx`
	p.Nodes = append([]PlannedNode{{NodeID: "m", ParentNodeID: "d0", Path: mid}}, p.Nodes...)
	for i := range p.Nodes {
		if p.Nodes[i].NodeID == "d1" {
			p.Nodes[i].ParentNodeID = "m"
		}
	}
	p.Slots[0].ExpectedChain = []string{ciVHDDest + `\` + ciAVHDX, mid, ciBase}
	s := mustImportScript(t, p)
	first := mustIndex(t, s, "Set-VHD -Path '"+mid+"'")
	second := mustIndex(t, s, "Set-VHD -Path '"+ciStaging+`\`+ciAVHDX+"' -ParentPath '"+mid+"'")
	if first > second {
		t.Fatal("a child was re-parented before its parent")
	}
}

func TestBuildCheckpointImportScript_UsesVhdSourcePath(t *testing.T) {
	s := mustImportScript(t, fixtureImportParams(t))
	mustIndex(t, s, "$report = Compare-VM -Path $config -Copy -GenerateNewId -VirtualMachinePath $dest -SnapshotFilePath $dest -SmartPagingFilePath $dest -VhdDestinationPath $vhdDest -VhdSourcePath $stagingVhd")
	mustIndex(t, s, "$imported = @(Import-VM -CompatibilityReport $report)")
	for v, want := range map[string]string{"dest": ciDest, "vhdDest": ciVHDDest, "stagingVhd": ciStaging, "config": ciConfig, "name": "APP01-restored"} {
		mustIndex(t, s, "$"+v+" = "+psQuote(want)+"\n")
	}
	mustIndex(t, s, "$imported.Count -ne 1")
	mustIndex(t, s, "[pscustomobject]@{ Id = $imported[0].Id.Guid } | ConvertTo-Json -Compress")
	if strings.Index(s, "Import-VM") < strings.LastIndex(s, "Compare-VM") {
		t.Fatal("Import-VM must follow the last Compare-VM")
	}
}

func TestBuildCheckpointImportScript_BindsEverySlotToItsManifestLeaf(t *testing.T) {
	s := mustImportScript(t, fixtureImportParams(t))
	// Every drive of the report's VM, not only the ones Compare-VM flagged.
	loop := mustIndex(t, s, "foreach ($d in @(Get-VMHardDiskDrive -VM $report.VM))")
	if strings.Contains(s, "Incompatibilities |") || strings.Contains(s, "in $report.Incompatibilities)") || strings.Contains(s, ".Source | Set-VMHardDiskDrive") {
		t.Fatal("drives must be bound from the VM's drive list, not from the incompatibilities")
	}
	for _, want := range []string{
		"[pscustomobject]@{ Type = 'SCSI'; Number = 0; Location = 0; Leaf = '" + ciStaging + `\` + ciAVHDX + "'; Bound = 0 }",
		"[pscustomobject]@{ Type = 'SCSI'; Number = 0; Location = 1; Leaf = '" + ciStaging + `\data.vhdx'; Bound = 0 }`,
		"[pscustomobject]@{ Type = 'SCSI'; Number = 0; Location = 2; Leaf = '" + ciStaging + `\data~3.vhdx'; Bound = 0 }`,
	} {
		if mustIndex(t, s, want) > loop {
			t.Fatalf("slot table must precede the loop: %s", want)
		}
	}
	setDrive := mustIndex(t, s, "Set-VMHardDiskDrive -VMHardDiskDrive $d -Path $slot[0].Leaf")
	noSlot := mustIndex(t, s, "that the backup manifest does not list")
	bound := mustIndex(t, s, "if ($s.Bound -ne 1)")
	if loop >= noSlot || noSlot >= setDrive || setDrive >= bound {
		t.Fatalf("binding order: loop %d, no-slot throw %d, Set-VMHardDiskDrive %d, bound check %d", loop, noSlot, setDrive, bound)
	}
	mustIndex(t, s, "was bound ")
	// Bound before the compatibility report is re-checked.
	if bound > strings.Index(s, "Compare-VM -CompatibilityReport $report") {
		t.Fatal("every slot must be bound before the report is re-checked")
	}
	// The two slots whose original files were both data.vhdx are bound to two
	// different staging files.
	if strings.Count(s, "Leaf = '"+ciStaging+`\data.vhdx'`) != 1 || strings.Count(s, "Leaf = '"+ciStaging+`\data~3.vhdx'`) != 1 {
		t.Fatal("the two data.vhdx slots must bind distinct files")
	}
	// Slot match is on all three of type, number and location.
	mustIndex(t, s, "$_.Type -eq [string]$d.ControllerType -and $_.Number -eq [int]$d.ControllerNumber -and $_.Location -eq [int]$d.ControllerLocation")
}

func TestBuildCheckpointImportScript_OtherIncompatibilityFails(t *testing.T) {
	s := mustImportScript(t, fixtureImportParams(t))
	recheck := mustIndex(t, s, "$report = Compare-VM -CompatibilityReport $report")
	incompat := mustIndex(t, s, "$left = @($report.Incompatibilities)")
	throw := mustIndex(t, s, "$_.MessageId + ': ' + $_.Message")
	imp := mustIndex(t, s, "Import-VM -CompatibilityReport")
	if recheck >= incompat || incompat >= throw || throw >= imp {
		t.Fatalf("order: recheck %d, incompat %d, throw %d, import %d", recheck, incompat, throw, imp)
	}
	mustIndex(t, s, "if ($left.Count -gt 0) { throw")
}

func TestBuildCheckpointImportScript_NeverMovesOrDeletes(t *testing.T) {
	s := mustImportScript(t, fixtureImportParams(t))
	for _, bad := range []string{"Move-Item", "Copy-Item", "Remove-Item", "Remove-VM", "Rename-Item", "Rename-VM", "Remove-VMHardDiskDrive", "Delete(", "-Force"} {
		if strings.Contains(s, bad) {
			t.Fatalf("import script contains %q:\n%s", bad, s)
		}
	}
	if selectsByNameParameter(s) {
		t.Fatal("import script selects a VM by a wildcard-aware name parameter")
	}
}

func TestBuildCheckpointFinishScript_VerifiesEachChainAgainstTheGraph(t *testing.T) {
	s := mustFinishScript(t, fixtureImportParams(t))
	mustIndex(t, s, "$vm = Get-VM -Id '"+ciVMID+"'")
	for _, want := range []string{
		"[pscustomobject]@{ Type = 'SCSI'; Number = 0; Location = 0; Chain = @('" + ciVHDDest + `\` + ciAVHDX + "', '" + ciBase + "'); Seen = 0 }",
		"[pscustomobject]@{ Type = 'SCSI'; Number = 0; Location = 1; Chain = @('" + ciVHDDest + `\data.vhdx'); Seen = 0 }`,
		"[pscustomobject]@{ Type = 'SCSI'; Number = 0; Location = 2; Chain = @('" + ciVHDDest + `\data~3.vhdx'); Seen = 0 }`,
	} {
		mustIndex(t, s, want)
	}
	loop := mustIndex(t, s, "foreach ($d in @(Get-VMHardDiskDrive -VM $vm))")
	mustIndex(t, s, "that the backup manifest does not list")
	walk := mustIndex(t, s, "$p = [string](Get-VHD -Path $p).ParentPath")
	mustIndex(t, s, "$walk.Count -ge 64")
	length := mustIndex(t, s, "if ($walk.Count -ne $s.Chain.Count)")
	elem := mustIndex(t, s, "[string]::Equals($walk[$i], [string]$s.Chain[$i], [System.StringComparison]::OrdinalIgnoreCase)")
	mustIndex(t, s, "$parentsDir = "+psQuote(ciParents)+"\n")
	under := mustIndex(t, s, "$walk[$i].StartsWith($vhdDest + '\\', [System.StringComparison]::OrdinalIgnoreCase)")
	underParents := mustIndex(t, s, "$walk[$i].StartsWith($parentsDir + '\\', [System.StringComparison]::OrdinalIgnoreCase)")
	mustIndex(t, s, "is outside ' + $parentsDir")
	test := mustIndex(t, s, "Test-VHD -Path $walk[$i]")
	seen := mustIndex(t, s, "if ($s.Seen -ne 1)")
	if !ascending(loop, walk, length, elem, under, underParents, test, seen) {
		t.Fatalf("order: loop %d walk %d length %d elem %d under %d test %d seen %d", loop, walk, length, elem, under, test, seen)
	}
	// An explicit comparison is a verdict (collected, then printed as a
	// mismatch); any other failure (a command) still fails the script.
	mustIndex(t, s, "$mm = "+psQuote(psMismatchMarker)+"\n")
	mustIndex(t, s, "throw ($mm + 'disk ' + $i + ' of its chain is '")
	rethrow := mustIndex(t, s, "if (-not $msg.StartsWith($mm)) { throw ('slot ' + $label + ': ' + $msg) }")
	verdict := mustIndex(t, s, "[pscustomobject]@{ verdict = 'mismatch'; reasons = ($mismatch -join '; '); state = [string]$vm.State; checkpoints = @(Get-VMSnapshot -VM $vm).Count } | ConvertTo-Json -Compress")
	setType := strings.Index(s, "Set-VM -VM $vm -CheckpointType")
	if !(rethrow < verdict && (setType < 0 || verdict < setType)) {
		t.Fatalf("the verdict must follow the checks and precede any change: rethrow %d verdict %d Set-VM %d", rethrow, verdict, setType)
	}
	if strings.Contains(s, "throw ('the restored VM ' + $vm.Id.Guid + ' keeps files at '") {
		t.Fatal("a VM file outside the folder must be a verdict, not a thrown error")
	}
	// The VM's own files sit in the new folder, never in staging.
	for _, loc := range []string{"$vm.Path", "$vm.ConfigurationLocation", "$vm.SnapshotFileLocation", "$vm.SmartPagingFilePath"} {
		if mustIndex(t, s, loc) > loop {
			t.Fatalf("%s must be checked before the chains", loc)
		}
	}
	mustIndex(t, s, "[pscustomobject]@{ Id = $vm.Id.Guid; Name = $vm.Name; Path = $dest } | ConvertTo-Json -Compress")
}

func TestBuildCheckpointFinishScript_RenamesOnlyWhenNameIsFree(t *testing.T) {
	s := mustFinishScript(t, fixtureImportParams(t))
	cond := mustIndex(t, s, "if ($vm.Name -cne $name)")
	free := mustIndex(t, s, "$_.Name -eq $name -and $_.Id.Guid -ne $vm.Id.Guid")
	rename := mustIndex(t, s, "Rename-VM -VM $vm -NewName $name")
	verify := mustIndex(t, s, "foreach ($d in @(Get-VMHardDiskDrive -VM $vm))")
	if !ascending(cond, free, rename, verify) {
		t.Fatalf("rename order: cond %d free %d rename %d verify %d", cond, free, rename, verify)
	}
	for _, bad := range []string{"Remove-Item", "Remove-VM", "Move-Item", "Copy-Item", "Set-VHD", "Import-VM"} {
		if strings.Contains(s, bad) {
			t.Fatalf("finish script contains %q", bad)
		}
	}
	if selectsByNameParameter(s) {
		t.Fatal("finish script selects a VM by a wildcard-aware name parameter")
	}
}

func TestBuildCheckpointFinishScript_ResetsCheckpointType(t *testing.T) {
	p := fixtureImportParams(t)
	p.OriginalCheckpointType = "Production"
	s := mustFinishScript(t, p)
	set := mustIndex(t, s, "Set-VM -VM $vm -CheckpointType 'Production'")
	if set < strings.Index(s, "if ($s.Seen -ne 1)") {
		t.Fatal("the checkpoint type must be reset after the chains are verified")
	}
	for _, unknown := range []string{"", "production", "Banana", "Production'; Remove-VM"} {
		p.OriginalCheckpointType = unknown
		if s := mustFinishScript(t, p); strings.Contains(s, "Set-VM") {
			t.Fatalf("checkpoint type %q produced Set-VM:\n%s", unknown, s)
		}
	}
}

func TestBuildRemoveImportedVMScript_OnlyTheVMAndDest(t *testing.T) {
	s, err := buildRemoveImportedVMScript(ciVMID, ciDest)
	if err != nil {
		t.Fatal(err)
	}
	list := mustIndex(t, s, "@(Get-VM | Where-Object { $_.Id.Guid -eq $vmId })")
	rm := mustIndex(t, s, "Remove-VM -VM (Get-VM -Id '"+ciVMID+"') -Force")
	relist := mustIndex(t, s, "$vmRemoved = (@(Get-VM | Where-Object { $_.Id.Guid -eq $vmId }).Count -eq 0)")
	guard := mustIndex(t, s, "if ($vmRemoved)")
	users := mustIndex(t, s, "$users.Count -eq 0")
	rmDest := mustIndex(t, s, "Remove-Item -LiteralPath $dest -Recurse -Force")
	gone := mustIndex(t, s, "$destRemoved = -not (Test-Path -LiteralPath $dest)")
	if !ascending(list, rm, relist, guard, users, rmDest, gone) {
		t.Fatalf("order: list %d rm %d relist %d guard %d users %d rmDest %d gone %d", list, rm, relist, guard, users, rmDest, gone)
	}
	mustIndex(t, s, "$dest = "+psQuote(ciDest)+"\n")
	if strings.Count(s, "Remove-Item") != 1 || strings.Count(s, "Remove-VM") != 1 {
		t.Fatalf("exactly one Remove-Item and one Remove-VM expected:\n%s", s)
	}
	for _, bad := range []string{"Move-Item", "Copy-Item", "Remove-VHD", "Remove-VMSnapshot", "Remove-Item -Path", "Delete("} {
		if strings.Contains(s, bad) {
			t.Fatalf("remove script contains %q", bad)
		}
	}
	// Other VMs using the folder keep it: path, configuration, snapshot and
	// smart paging locations, and every hard disk drive.
	for _, want := range []string{"$v.Path", "$v.ConfigurationLocation", "$v.SnapshotFileLocation", "$v.SmartPagingFilePath", "Get-VMHardDiskDrive -VM $v"} {
		mustIndex(t, s, want)
	}
	mustIndex(t, s, "ConvertTo-Json -Compress")
	if !strings.HasPrefix(s, "$ErrorActionPreference = 'Stop'\n") {
		t.Fatal("remove script must stop on a failed Get-VM rather than conclude 'removed'")
	}
}

func TestBuildFindVMsUnderScript(t *testing.T) {
	s, err := buildFindVMsUnderScript(ciDest)
	if err != nil {
		t.Fatal(err)
	}
	mustIndex(t, s, "$dest = "+psQuote(ciDest)+"\n")
	for _, want := range []string{"$v.Path", "$v.ConfigurationLocation", "Get-VMHardDiskDrive -VM $v", "OrdinalIgnoreCase", "'{\"ids\":[' +"} {
		mustIndex(t, s, want)
	}
	for _, bad := range []string{"Remove-", "Move-Item", "Set-", "Rename-"} {
		if strings.Contains(s, bad) {
			t.Fatalf("find script contains %q", bad)
		}
	}
}

func TestCheckpointImportScripts_QuoteEveryPath(t *testing.T) {
	p := fixtureImportParams(t)
	q := func(s string) string {
		return strings.Replace(s, `breeze-restore-app01-x`, `breeze-restore-o'brien`, 1)
	}
	qs := func(s string) string { return strings.Replace(s, `breeze-hyperv-restore-1`, `it's-staging`, 1) }
	p.VMName = "O'Brien's VM"
	p.Dest = q(p.Dest)
	p.VHDDest = q(p.VHDDest)
	p.ParentsDir = q(p.ParentsDir)
	p.StagingVHD = qs(p.StagingVHD)
	p.ConfigPath = qs(p.ConfigPath)
	for i := range p.Nodes {
		p.Nodes[i].Path = qs(q(p.Nodes[i].Path))
	}
	for i := range p.Slots {
		p.Slots[i].LeafPath = qs(p.Slots[i].LeafPath)
		for j := range p.Slots[i].ExpectedChain {
			p.Slots[i].ExpectedChain[j] = q(p.Slots[i].ExpectedChain[j])
		}
	}
	imp := mustImportScript(t, p)
	fin := mustFinishScript(t, p)
	rm, err := buildRemoveImportedVMScript(ciVMID, p.Dest)
	if err != nil {
		t.Fatal(err)
	}
	find, err := buildFindVMsUnderScript(p.Dest)
	if err != nil {
		t.Fatal(err)
	}
	raw := regexp.MustCompile(`[^']'(brien|s VM|s-staging)`)
	for name, s := range map[string]string{"import": imp, "finish": fin, "remove": rm, "find": find} {
		if m := raw.FindString(s); m != "" {
			t.Fatalf("%s script has an unescaped quote near %q:\n%s", name, m, s)
		}
		if !strings.Contains(s, "o''brien") {
			t.Fatalf("%s script lacks the escaped destination", name)
		}
	}
	for _, s := range []string{imp, fin} {
		mustIndex(t, s, "$name = 'O''Brien''s VM'\n")
	}
	mustIndex(t, imp, "it''s-staging")
}

func TestCheckpointImportScripts_RefuseBadParams(t *testing.T) {
	cases := []struct {
		name string
		mut  func(p *CheckpointImportParams)
	}{
		{"empty VM name", func(p *CheckpointImportParams) { p.VMName = "  " }},
		{"VM name with newline", func(p *CheckpointImportParams) { p.VMName = "a\nb" }},
		{"relative dest", func(p *CheckpointImportParams) {
			p.Dest = `VMs\x`
			p.VHDDest = p.Dest + `\Virtual Hard Disks`
		}},
		{"dest with ..", func(p *CheckpointImportParams) {
			p.Dest = `D:\VMs\..\x`
			p.VHDDest = p.Dest + `\Virtual Hard Disks`
		}},
		{"dest with .", func(p *CheckpointImportParams) {
			p.Dest = `D:\VMs\.\x`
			p.VHDDest = p.Dest + `\Virtual Hard Disks`
		}},
		{"dest is a drive root", func(p *CheckpointImportParams) {
			p.Dest = `D:\`
			p.VHDDest = `D:\\Virtual Hard Disks`
		}},
		{"dest with forward slash", func(p *CheckpointImportParams) {
			p.Dest = `D:/VMs/x`
			p.VHDDest = p.Dest + `\Virtual Hard Disks`
		}},
		{"dest with stream", func(p *CheckpointImportParams) {
			p.Dest = `D:\VMs\x:stream`
			p.VHDDest = p.Dest + `\Virtual Hard Disks`
		}},
		{"device path", func(p *CheckpointImportParams) {
			p.Dest = `\\?\D:\VMs\x`
			p.VHDDest = p.Dest + `\Virtual Hard Disks`
		}},
		{"VHDDest not Dest\\Virtual Hard Disks", func(p *CheckpointImportParams) { p.VHDDest = ciDest + `\Disks` }},
		{"staging under dest", func(p *CheckpointImportParams) { p.StagingVHD = ciDest + `\stage` }},
		{"relative config", func(p *CheckpointImportParams) { p.ConfigPath = `vm\x.vmcx` }},
		{"config with ..", func(p *CheckpointImportParams) { p.ConfigPath = `E:\stage\..\x.vmcx` }},
		{"ancestor outside VHDDest", func(p *CheckpointImportParams) { p.Nodes[0].Path = `D:\Hyper-V\APP01\Virtual Hard Disks\APP01.vhdx` }},
		{"ancestor nested under VHDDest", func(p *CheckpointImportParams) { p.Nodes[0].Path = ciParents + `\sub\APP01.vhdx` }},
		{"ancestor in staging", func(p *CheckpointImportParams) { p.Nodes[0].Path = ciStaging + `\APP01.vhdx` }},
		{"leaf outside staging", func(p *CheckpointImportParams) {
			p.Nodes[2].Path = `D:\Elsewhere\data.vhdx`
			p.Slots[1].LeafPath = `D:\Elsewhere\data.vhdx`
		}},
		{"slot leaf not a node", func(p *CheckpointImportParams) { p.Slots[1].LeafPath = ciStaging + `\other.vhdx` }},
		{"duplicate node id", func(p *CheckpointImportParams) { p.Nodes[3].NodeID = "d2" }},
		{"parent names no node", func(p *CheckpointImportParams) { p.Nodes[1].ParentNodeID = "zz" }},
		{"self parent", func(p *CheckpointImportParams) { p.Nodes[0].ParentNodeID = "d0" }},
		{"no slots", func(p *CheckpointImportParams) { p.Slots = nil }},
		{"duplicate slot", func(p *CheckpointImportParams) { p.Slots[2].ControllerLocation = 1 }},
		{"bad controller type", func(p *CheckpointImportParams) { p.Slots[0].ControllerType = "NVMe" }},
		{"negative location", func(p *CheckpointImportParams) { p.Slots[0].ControllerLocation = -1 }},
		{"empty chain", func(p *CheckpointImportParams) { p.Slots[1].ExpectedChain = nil }},
		{"chain element outside VHDDest", func(p *CheckpointImportParams) { p.Slots[0].ExpectedChain[1] = `D:\Hyper-V\APP01\APP01-base.vhdx` }},
		{"chain element in staging", func(p *CheckpointImportParams) { p.Slots[1].ExpectedChain[0] = ciStaging + `\data.vhdx` }},
		{"chain too short", func(p *CheckpointImportParams) { p.Slots[0].ExpectedChain = p.Slots[0].ExpectedChain[:1] }},
		{"chain disagrees with graph", func(p *CheckpointImportParams) { p.Slots[0].ExpectedChain[1] = ciParents + `\other.vhdx` }},
		{"chain leaf is not the copied leaf", func(p *CheckpointImportParams) { p.Slots[1].ExpectedChain[0] = ciVHDDest + `\data~3.vhdx` }},
		{"orphan node", func(p *CheckpointImportParams) {
			p.Nodes = append(p.Nodes, PlannedNode{NodeID: "x", Path: ciParents + `\x.vhdx`})
		}},
		{"node path with newline", func(p *CheckpointImportParams) { p.Nodes[0].Path = ciParents + "\\a\nb.vhdx" }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := fixtureImportParams(t)
			tc.mut(&p)
			s, err := buildCheckpointImportScript(p)
			if err == nil {
				t.Fatalf("import script built:\n%s", s)
			}
			t.Logf("refused: %v", err)
			if s, err := buildCheckpointFinishScript(ciVMID, p); err == nil {
				t.Fatalf("finish script built:\n%s", s)
			}
		})
	}
	// The unmodified fixture builds (the table is not vacuous).
	if _, err := buildCheckpointImportScript(fixtureImportParams(t)); err != nil {
		t.Fatalf("fixture refused: %v", err)
	}
}

func TestCheckpointImportScripts_RefuseBadVMIDAndDest(t *testing.T) {
	p := fixtureImportParams(t)
	for _, id := range []string{"", "not-a-guid", ciVMID + "'", "{" + ciVMID + "}"} {
		if _, err := buildCheckpointFinishScript(id, p); err == nil {
			t.Fatalf("finish accepted vm id %q", id)
		}
		if _, err := buildRemoveImportedVMScript(id, ciDest); err == nil {
			t.Fatalf("remove accepted vm id %q", id)
		}
	}
	for _, dest := range []string{"", `VMs\x`, `D:\VMs\..\x`, `D:\`, `D:\VMs\x\`, `D:/VMs/x`} {
		if _, err := buildRemoveImportedVMScript(ciVMID, dest); err == nil {
			t.Fatalf("remove accepted dest %q", dest)
		}
		if _, err := buildFindVMsUnderScript(dest); err == nil {
			t.Fatalf("find accepted dest %q", dest)
		}
	}
}

func TestParseCheckpointImportOutput(t *testing.T) {
	id, err := parseCheckpointImportOutput("WARNING: something\n{\"Id\":\"" + ciVMID + "\"}\n")
	if err != nil || id != ciVMID {
		t.Fatalf("parse = %q, %v", id, err)
	}
	for _, bad := range []string{"", "no json", `{"Id":""}`, `{"Id":"nope"}`, `{"Id":`} {
		if _, err := parseCheckpointImportOutput(bad); err == nil {
			t.Fatalf("parsed %q", bad)
		}
	}
}

func TestParseRemoveImportedVMOutput(t *testing.T) {
	vm, dest, err := parseRemoveImportedVMOutput(`{"vmRemoved":true,"destRemoved":false}`)
	if err != nil || !vm || dest {
		t.Fatalf("parse = %v %v %v", vm, dest, err)
	}
	for _, bad := range []string{"", `{"vmRemoved":true}`, `{"destRemoved":true}`, `{"vmRemoved":"true","destRemoved":true}`, `{"vmRemoved":null,"destRemoved":true}`} {
		if _, _, err := parseRemoveImportedVMOutput(bad); err == nil {
			t.Fatalf("parsed incomplete %q", bad)
		}
	}
}

func TestParseFindVMsUnderOutput(t *testing.T) {
	other := "2c4f8a6e-1b3d-4e5f-8a9b-0c1d2e3f4a5b"
	for out, want := range map[string]string{
		`{"ids":[]}`:                                 "",
		`{"ids":["` + ciVMID + `"]}`:                 ciVMID,
		`{"ids":["` + ciVMID + `","` + other + `"]}`: ciVMID + "," + other,
	} {
		ids, err := parseFindVMsUnderOutput(out)
		if err != nil || strings.Join(ids, ",") != want {
			t.Fatalf("parse %s = %v, %v", out, ids, err)
		}
	}
	for _, bad := range []string{"", `{}`, `{"ids":null}`, `{"ids":"` + ciVMID + `"}`, `{"ids":["nope"]}`, `{"ids":{"value":[]}}`} {
		if _, err := parseFindVMsUnderOutput(bad); err == nil {
			t.Fatalf("parsed %q", bad)
		}
	}
}

func TestCheckpointImportRunners_ScriptsTimeoutsAndCancellation(t *testing.T) {
	p := fixtureImportParams(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	imp := &scriptRecorder{out: `{"Id":"` + ciVMID + `"}`}
	id, err := importCheckpointTreeWith(ctx, imp.run, p)
	if err != nil || id != ciVMID {
		t.Fatalf("import = %q, %v", id, err)
	}
	if imp.script != mustImportScript(t, p) || imp.timeout != checkpointImportTimeout || imp.cancellable {
		t.Fatalf("import ran wrong script/timeout %s/cancellable %v", imp.timeout, imp.cancellable)
	}
	if checkpointImportTimeout != 24*time.Hour {
		t.Fatalf("import timeout = %s", checkpointImportTimeout)
	}

	fin := &scriptRecorder{out: `{"Id":"` + ciVMID + `","Name":"APP01-restored","Path":"` + strings.ReplaceAll(ciDest, `\`, `\\`) + `"}`}
	res, err := finishCheckpointImportWith(ctx, fin.run, ciVMID, p)
	if err != nil {
		t.Fatalf("finish: %v", err)
	}
	if res.NewVMID != ciVMID || res.VMName != "APP01-restored" || res.RestorePath != ciDest || res.Status != "completed" {
		t.Fatalf("finish result = %+v", res)
	}
	if fin.script != mustFinishScript(t, p) || fin.timeout != checkpointFinishTimeout || fin.cancellable || checkpointFinishTimeout != 30*time.Minute {
		t.Fatalf("finish ran wrong script/timeout %s/cancellable %v", fin.timeout, fin.cancellable)
	}

	rm := &scriptRecorder{out: `{"vmRemoved":true,"destRemoved":true}`}
	vmGone, destGone, err := removeImportedVMWith(ctx, rm.run, ciVMID, ciDest)
	if err != nil || !vmGone || !destGone {
		t.Fatalf("remove = %v %v %v", vmGone, destGone, err)
	}
	wantRm, _ := buildRemoveImportedVMScript(ciVMID, ciDest)
	if rm.script != wantRm || rm.timeout != checkpointRemoveTimeout || rm.cancellable || checkpointRemoveTimeout != 30*time.Minute {
		t.Fatalf("remove ran wrong script/timeout %s/cancellable %v", rm.timeout, rm.cancellable)
	}

	find := &scriptRecorder{out: `{"ids":["` + ciVMID + `"]}`}
	ids, err := findVMsUnderWith(ctx, find.run, ciDest)
	if err != nil || len(ids) != 1 || ids[0] != ciVMID {
		t.Fatalf("find = %v %v", ids, err)
	}
	wantFind, _ := buildFindVMsUnderScript(ciDest)
	if find.script != wantFind || find.timeout != checkpointFindTimeout || find.cancellable || checkpointFindTimeout != 5*time.Minute {
		t.Fatalf("find ran wrong script/timeout %s/cancellable %v", find.timeout, find.cancellable)
	}
}

func TestCheckpointImportRunners_DoneContextDoesNotStart(t *testing.T) {
	p := fixtureImportParams(t)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	r := &scriptRecorder{out: `{}`}
	if _, err := importCheckpointTreeWith(ctx, r.run, p); err == nil || !errors.Is(err, context.Canceled) || !errors.Is(err, ErrImportFailed) {
		t.Fatalf("import on a done ctx: %v", err)
	}
	if _, err := finishCheckpointImportWith(ctx, r.run, ciVMID, p); err == nil || !errors.Is(err, context.Canceled) {
		t.Fatalf("finish on a done ctx: %v", err)
	}
	if vm, dest, err := removeImportedVMWith(ctx, r.run, ciVMID, ciDest); err == nil || vm || dest || !errors.Is(err, context.Canceled) {
		t.Fatalf("remove on a done ctx: %v %v %v", vm, dest, err)
	}
	if _, err := findVMsUnderWith(ctx, r.run, ciDest); err == nil || !errors.Is(err, context.Canceled) {
		t.Fatalf("find on a done ctx: %v", err)
	}
	if r.calls != 0 {
		t.Fatalf("%d scripts ran on a done context", r.calls)
	}
}

func TestCheckpointImportRunners_ErrorsAndBadOutput(t *testing.T) {
	p := fixtureImportParams(t)
	ctx := context.Background()
	boom := errors.New("powershell failed: exit status 1: Set-VHD : nope")

	if _, err := importCheckpointTreeWith(ctx, (&scriptRecorder{err: boom}).run, p); !errors.Is(err, ErrImportFailed) || !errors.Is(err, boom) {
		t.Fatalf("import error not wrapped: %v", err)
	}
	if _, err := importCheckpointTreeWith(ctx, (&scriptRecorder{out: "nothing"}).run, p); !errors.Is(err, ErrImportFailed) {
		t.Fatalf("import bad output: %v", err)
	}
	bad := p
	bad.Slots = nil
	r := &scriptRecorder{}
	if _, err := importCheckpointTreeWith(ctx, r.run, bad); !errors.Is(err, ErrImportFailed) || r.calls != 0 {
		t.Fatalf("import with bad params: %v (calls %d)", err, r.calls)
	}

	if _, err := finishCheckpointImportWith(ctx, (&scriptRecorder{err: boom}).run, ciVMID, p); !errors.Is(err, ErrImportFailed) || !errors.Is(err, boom) {
		t.Fatalf("finish error not wrapped: %v", err)
	}
	other := "2c4f8a6e-1b3d-4e5f-8a9b-0c1d2e3f4a5b"
	destJSON := strings.ReplaceAll(ciDest, `\`, `\\`)
	for name, out := range map[string]string{
		"other id":   `{"Id":"` + other + `","Name":"APP01-restored","Path":"` + destJSON + `"}`,
		"other name": `{"Id":"` + ciVMID + `","Name":"APP01","Path":"` + destJSON + `"}`,
		"other path": `{"Id":"` + ciVMID + `","Name":"APP01-restored","Path":"C:\\x"}`,
		"no json":    "done",
	} {
		if _, err := finishCheckpointImportWith(ctx, (&scriptRecorder{out: out}).run, ciVMID, p); !errors.Is(err, ErrImportFailed) {
			t.Fatalf("finish %s accepted: %v", name, err)
		}
	}
	upper := strings.ToUpper(ciVMID)
	if res, err := finishCheckpointImportWith(ctx, (&scriptRecorder{out: `{"Id":"` + ciVMID + `","Name":"APP01-restored","Path":"` + destJSON + `"}`}).run, upper, p); err != nil || res.NewVMID != ciVMID {
		t.Fatalf("finish with an upper-case id: %+v %v", res, err)
	}

	if vm, dest, err := removeImportedVMWith(ctx, (&scriptRecorder{err: boom}).run, ciVMID, ciDest); err == nil || vm || dest || !errors.Is(err, boom) {
		t.Fatalf("remove error: %v %v %v", vm, dest, err)
	}
	if vm, dest, err := removeImportedVMWith(ctx, (&scriptRecorder{out: `{"vmRemoved":true}`}).run, ciVMID, ciDest); err == nil || vm || dest {
		t.Fatalf("remove incomplete flags: %v %v %v", vm, dest, err)
	}
	if _, err := findVMsUnderWith(ctx, (&scriptRecorder{err: boom}).run, ciDest); err == nil || !errors.Is(err, boom) {
		t.Fatalf("find error: %v", err)
	}
}

// scriptRecorder records the script, timeout and cancellability of each run.
type scriptRecorder struct {
	out         string
	err         error
	script      string
	timeout     time.Duration
	cancellable bool
	calls       int
}

func (r *scriptRecorder) run(ctx context.Context, script string, timeout time.Duration) (string, error) {
	r.calls++
	r.script = script
	r.timeout = timeout
	r.cancellable = ctx.Done() != nil
	return r.out, r.err
}

func TestValidateCheckpointImport_AncestorsLiveInParents(t *testing.T) {
	if _, err := validateCheckpointImport(fixtureImportParams(t)); err != nil {
		t.Fatalf("fixture refused: %v", err)
	}
	cases := []struct {
		name string
		mut  func(p *CheckpointImportParams)
		want string
	}{
		{"ancestor under VHDDest", func(p *CheckpointImportParams) { p.Nodes[0].Path = ciVHDDest + `\APP01-base.vhdx` }, "is not directly under"},
		{"ParentsDir is not Dest\\Parents", func(p *CheckpointImportParams) { p.ParentsDir = ciDest + `\Ancestors` }, "is not"},
		{"ParentsDir empty", func(p *CheckpointImportParams) { p.ParentsDir = "" }, "parents folder"},
		{"ExpectedChain[1] under VHDDest", func(p *CheckpointImportParams) { p.Slots[0].ExpectedChain[1] = ciVHDDest + `\APP01-base.vhdx` }, "expected chain[1]"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := fixtureImportParams(t)
			tc.mut(&p)
			_, err := validateCheckpointImport(p)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want it to contain %q", err, tc.want)
			}
		})
	}
}

func TestValidateCheckpointImport_RefusesCheckpointDiskFiles(t *testing.T) {
	t.Run("leaf", func(t *testing.T) {
		p := fixtureImportParams(t)
		bad := ciStaging + `\x.avhdx`
		p.Nodes[1].Path = bad
		p.Slots[0].LeafPath = bad
		p.Slots[0].ExpectedChain[0] = ciVHDDest + `\x.avhdx`
		_, err := validateCheckpointImport(p)
		if err == nil || !strings.Contains(err.Error(), "checkpoint disk file") || !strings.Contains(err.Error(), "x.avhdx") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("ancestor", func(t *testing.T) {
		p := fixtureImportParams(t)
		bad := ciParents + `\y.AVHD`
		p.Nodes[0].Path = bad
		p.Slots[0].ExpectedChain[1] = bad
		_, err := validateCheckpointImport(p)
		if err == nil || !strings.Contains(err.Error(), "checkpoint disk file") || !strings.Contains(err.Error(), "y.AVHD") {
			t.Fatalf("err = %v", err)
		}
	})
}

func TestBuildCheckpointImportScript_MissingCheckpointHasItsOwnMessage(t *testing.T) {
	s := mustImportScript(t, fixtureImportParams(t))
	own := mustIndex(t, s, "40002")
	mustIndex(t, s, "names a parent checkpoint (the VM had its own checkpoints), which this restore cannot recreate; nothing was imported")
	generic := mustIndex(t, s, "cannot be imported as backed up")
	if own >= generic {
		t.Fatalf("the 40002 check (%d) must precede the generic throw (%d)", own, generic)
	}
}

// ascending reports whether the script offsets are strictly increasing.
func ascending(offsets ...int) bool {
	for i := 1; i < len(offsets); i++ {
		if offsets[i-1] >= offsets[i] {
			return false
		}
	}
	return true
}

// Only the finish script's printed verdict is a mismatch; a failed command
// (or a timeout) never is, so recovery never removes a VM on one.
func TestFinishCheckpointImport_VerdictIsDistinctFromAFailedCommand(t *testing.T) {
	ctx := context.Background()
	p := fixtureImportParams(t)
	verdict := `{"verdict":"mismatch","reasons":"slot SCSI 0:0: disk 0 of its chain is X","state":"Off","checkpoints":0}`
	_, err := finishCheckpointImportWith(ctx, (&scriptRecorder{out: "WARNING: x\n" + verdict}).run, ciVMID, p)
	var m *CheckpointMismatchError
	if !errors.As(err, &m) || !errors.Is(err, ErrCheckpointChainMismatch) || !errors.Is(err, ErrImportFailed) {
		t.Fatalf("verdict output: err = %v, want a CheckpointMismatchError (chain mismatch and import failed)", err)
	}
	if !m.Untouched() || !strings.Contains(m.Reasons, "disk 0 of its chain") {
		t.Fatalf("verdict = %+v, want untouched with the reason", m)
	}
	for _, tc := range []struct{ name, out string }{
		{"running", `{"verdict":"mismatch","reasons":"r","state":"Running","checkpoints":0}`},
		{"has checkpoints", `{"verdict":"mismatch","reasons":"r","state":"Off","checkpoints":1}`},
	} {
		_, err := finishCheckpointImportWith(ctx, (&scriptRecorder{out: tc.out}).run, ciVMID, p)
		if !errors.As(err, &m) || m.Untouched() {
			t.Fatalf("%s: err = %v, want a mismatch that is not untouched", tc.name, err)
		}
	}
	boom := errors.New("timed out")
	if _, err := finishCheckpointImportWith(ctx, (&scriptRecorder{err: boom}).run, ciVMID, p); errors.Is(err, ErrCheckpointChainMismatch) {
		t.Fatalf("a failed command must not be a verdict: %v", err)
	}
	for _, bad := range []string{
		`{"verdict":"mismatch","reasons":"r"}`,
		`{"verdict":"other","reasons":"r","state":"Off","checkpoints":0}`,
	} {
		_, err := finishCheckpointImportWith(ctx, (&scriptRecorder{out: bad}).run, ciVMID, p)
		if err == nil || errors.Is(err, ErrCheckpointChainMismatch) {
			t.Fatalf("incomplete verdict %s: err = %v, want a failure that is not a verdict", bad, err)
		}
	}
}
