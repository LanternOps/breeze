package hyperv

// Platform-neutral half of the checkpoint restore's import: parameter
// validation, the four PowerShell scripts (import, finish, remove, find),
// their parsers and the run-and-parse steps. checkpoint_import_windows.go
// runs them under runPSContext; checkpoint_import_stub.go answers
// ErrHyperVNotSupported elsewhere, so every script is asserted on every OS.
//
// Layout (overview "Restore layout (W06)"): ancestor disks already sit in the
// sibling folder <Dest>\Parents (never in <Dest>\Virtual Hard Disks, where
// Compare-VM -Copy fails with "file already exists"); attachment leaves and
// the configuration sit in staging. Import-VM -Copy copies the leaves into
// <Dest>\Virtual Hard Disks; their parents stay in <Dest>\Parents, so nothing
// else is moved. Every drive is bound to its manifest leaf by controller
// slot, and the finish script proves each imported chain is exactly the
// planned one: the leaf copy under <Dest>\Virtual Hard Disks, every ancestor
// under <Dest>\Parents. A snapshot of a VM that had its own checkpoints (any
// .avhdx/.avhd disk) is refused. No script removes
// anything except the VM it imported (by id) and <Dest> (by literal path).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"time"
)

// Timeouts of the import steps. Each step changes the host and runs to its
// end once started (runUncancelled); only the timeout can stop it.
const (
	// checkpointImportTimeout bounds the import script: Import-VM -Copy
	// copies every leaf, which for a VM without user checkpoints is the
	// whole base disk.
	checkpointImportTimeout = 24 * time.Hour
	// checkpointFinishTimeout bounds rename, chain verification (one Get-VHD
	// and one Test-VHD per chain file) and the checkpoint type reset.
	checkpointFinishTimeout = 30 * time.Minute
	// checkpointRemoveTimeout bounds Remove-VM and the recursive removal of
	// the destination folder.
	checkpointRemoveTimeout = 30 * time.Minute
	// checkpointFindTimeout bounds the read that lists VMs under a folder.
	checkpointFindTimeout = 5 * time.Minute
)

// maxCheckpointChainWalk caps the finish script's ParentPath walk, so a
// parent loop on disk cannot hang it.
const maxCheckpointChainWalk = 64

// CheckpointImportParams describes the import of one checkpoint tree.
type CheckpointImportParams struct {
	// VMName is the name the restored VM must end up with.
	VMName string
	// Dest is the new VM's own folder; VHDDest is Dest + `\Virtual Hard Disks`.
	Dest, VHDDest string
	// ParentsDir is Dest + `\Parents`; it holds every ancestor disk. It is a
	// sibling of VHDDest, not inside it: Compare-VM -Copy fails with "file
	// already exists" when an ancestor sits in the folder it copies leaves to.
	ParentsDir string
	// StagingVHD is the staging folder holding the attachment leaves.
	StagingVHD string
	// ConfigPath is the staged checkpoint configuration (.vmcx).
	ConfigPath string
	// OriginalCheckpointType is the source VM's own checkpoint type, set
	// back on the restored VM when it is one Hyper-V accepts.
	OriginalCheckpointType string
	Nodes                  []PlannedNode
	Slots                  []PlannedSlot
}

// PlannedNode is one disk of the manifest graph where it is now.
type PlannedNode struct {
	NodeID string
	// ParentNodeID is "" for a base disk.
	ParentNodeID string
	// Path is ParentsDir\name for an ancestor, StagingVHD\name for a leaf.
	Path string
}

// PlannedSlot is one manifest attachment: the controller slot, the staged
// leaf the drive is bound to before Import-VM -Copy, and the chain the
// imported drive must have afterwards.
type PlannedSlot struct {
	ControllerType     string
	ControllerNumber   int
	ControllerLocation int
	// LeafPath is the leaf's staging path.
	LeafPath string
	// ExpectedChain runs leaf to base: the leaf's copied path
	// (VHDDest\<leaf name>) first, then every ancestor at its planned
	// ParentsDir\name.
	ExpectedChain []string
}

// checkImportPath refuses anything but a canonical absolute Windows path:
// drive-rooted or UNC, backslashes only, no empty, ".", ".." or
// trailing-dot/space component (Win32 aliases), no stream or wildcard
// characters, and not a bare root.
func checkImportPath(field, p string) error {
	if err := refuseControlChars(field, p); err != nil {
		return err
	}
	if !isAbsWindowsPath(p) {
		return fmt.Errorf("%s %q is not an absolute Windows path", field, p)
	}
	if strings.Contains(p, "/") {
		return fmt.Errorf("%s %q must use backslashes only", field, p)
	}
	unc := strings.HasPrefix(p, `\\`)
	rest := p[3:]
	if unc {
		rest = p[2:]
	}
	if rest == "" {
		return fmt.Errorf("%s %q is a root, not a folder or file", field, p)
	}
	comps := strings.Split(rest, `\`)
	if unc && len(comps) < 3 {
		return fmt.Errorf("%s %q names no folder or file under its share", field, p)
	}
	for _, c := range comps {
		switch {
		case c == "":
			return fmt.Errorf("%s %q has an empty path component", field, p)
		case c == "." || c == "..":
			return fmt.Errorf("%s %q has a %q component", field, p, c)
		case strings.ContainsAny(c, `:*?"<>|`):
			return fmt.Errorf("%s %q has a component with a reserved character", field, p)
		case strings.HasSuffix(c, ".") || strings.HasSuffix(c, " "):
			return fmt.Errorf("%s %q has a component ending in a dot or space", field, p)
		}
	}
	return nil
}

// foldHasDirPrefix reports whether p sits somewhere under dir
// (case-insensitive).
func foldHasDirPrefix(p, dir string) bool {
	return len(p) > len(dir)+1 && strings.EqualFold(p[:len(dir)], dir) && p[len(dir)] == '\\'
}

// directChild reports whether p is exactly dir\<one component>
// (case-insensitive).
func directChild(p, dir string) bool {
	return foldHasDirPrefix(p, dir) && !strings.Contains(p[len(dir)+1:], `\`)
}

func baseName(p string) string { return p[strings.LastIndex(p, `\`)+1:] }

func slotLabel(s PlannedSlot) string {
	return fmt.Sprintf("%s %d:%d", s.ControllerType, s.ControllerNumber, s.ControllerLocation)
}

// validateCheckpointImport checks p and returns the nodes that need a
// re-parent, parents first.
func validateCheckpointImport(p CheckpointImportParams) ([]reparentStep, error) {
	if strings.TrimSpace(p.VMName) == "" {
		return nil, fmt.Errorf("restored VM name is required")
	}
	if err := refuseControlChars("restored VM name", p.VMName); err != nil {
		return nil, err
	}
	for _, f := range []struct{ name, v string }{
		{"destination", p.Dest}, {"destination disk folder", p.VHDDest}, {"parents folder", p.ParentsDir},
		{"staging disk folder", p.StagingVHD}, {"configuration path", p.ConfigPath},
	} {
		if err := checkImportPath(f.name, f.v); err != nil {
			return nil, err
		}
	}
	if !strings.EqualFold(p.VHDDest, p.Dest+`\Virtual Hard Disks`) {
		return nil, fmt.Errorf("destination disk folder %q is not %q", p.VHDDest, p.Dest+`\Virtual Hard Disks`)
	}
	if !strings.EqualFold(p.ParentsDir, p.Dest+`\Parents`) {
		return nil, fmt.Errorf("parents folder %q is not %q", p.ParentsDir, p.Dest+`\Parents`)
	}
	if strings.EqualFold(p.StagingVHD, p.Dest) || foldHasDirPrefix(p.StagingVHD, p.Dest) || foldHasDirPrefix(p.Dest, p.StagingVHD) {
		return nil, fmt.Errorf("staging disk folder %q and destination %q overlap", p.StagingVHD, p.Dest)
	}

	if len(p.Nodes) == 0 {
		return nil, fmt.Errorf("no disk nodes planned")
	}
	byID := make(map[string]PlannedNode, len(p.Nodes))
	byPath := make(map[string]string, len(p.Nodes)) // folded path → node id
	for _, n := range p.Nodes {
		if n.NodeID == "" {
			return nil, fmt.Errorf("a disk node has no id")
		}
		if err := refuseControlChars("disk node id", n.NodeID); err != nil {
			return nil, err
		}
		if _, dup := byID[n.NodeID]; dup {
			return nil, fmt.Errorf("disk node id %q is planned twice", n.NodeID)
		}
		if err := checkImportPath("disk node "+n.NodeID+" path", n.Path); err != nil {
			return nil, err
		}
		if IsCheckpointDiskName(n.Path) {
			return nil, fmt.Errorf("disk node %q is a checkpoint disk file (%q); a snapshot of a VM with its own checkpoints cannot be restored", n.NodeID, n.Path)
		}
		key := strings.ToLower(n.Path)
		if other, dup := byPath[key]; dup {
			return nil, fmt.Errorf("disk nodes %q and %q share the path %q", other, n.NodeID, n.Path)
		}
		byID[n.NodeID] = n
		byPath[key] = n.NodeID
	}
	isParent := make(map[string]bool, len(p.Nodes))
	for _, n := range p.Nodes {
		if n.ParentNodeID == "" {
			continue
		}
		if n.ParentNodeID == n.NodeID {
			return nil, fmt.Errorf("disk node %q is its own parent", n.NodeID)
		}
		if _, ok := byID[n.ParentNodeID]; !ok {
			return nil, fmt.Errorf("disk node %q names parent %q, which is not planned", n.NodeID, n.ParentNodeID)
		}
		isParent[n.ParentNodeID] = true
	}
	// Every ancestor sits directly in the parents folder, never in VHDDest.
	for _, n := range p.Nodes {
		if isParent[n.NodeID] && !directChild(n.Path, p.ParentsDir) {
			return nil, fmt.Errorf("ancestor disk node %q at %q is not directly under %q", n.NodeID, n.Path, p.ParentsDir)
		}
	}
	// ancestors returns the node's ancestors, nearest first; a cycle is an
	// error.
	ancestors := func(id string) ([]PlannedNode, error) {
		var out []PlannedNode
		for cur := byID[id]; cur.ParentNodeID != ""; {
			if len(out) >= len(p.Nodes) {
				return nil, fmt.Errorf("the parent chain of disk node %q has a cycle", id)
			}
			cur = byID[cur.ParentNodeID]
			out = append(out, cur)
		}
		return out, nil
	}
	depth := make(map[string]int, len(p.Nodes))
	for _, n := range p.Nodes {
		a, err := ancestors(n.NodeID)
		if err != nil {
			return nil, err
		}
		depth[n.NodeID] = len(a)
	}

	if len(p.Slots) == 0 {
		return nil, fmt.Errorf("no attachment slots planned")
	}
	type slotKey struct {
		kind     string
		num, loc int
	}
	seenSlot := make(map[slotKey]bool, len(p.Slots))
	leafOf := make(map[string]string, len(p.Slots)) // node id → slot label
	copied := make(map[string]string, len(p.Slots)) // folded copied path → slot label
	for _, s := range p.Slots {
		label := slotLabel(s)
		if s.ControllerType != "SCSI" && s.ControllerType != "IDE" {
			return nil, fmt.Errorf("slot %s: controller type must be SCSI or IDE", label)
		}
		if s.ControllerNumber < 0 || s.ControllerLocation < 0 {
			return nil, fmt.Errorf("slot %s is negative", label)
		}
		k := slotKey{s.ControllerType, s.ControllerNumber, s.ControllerLocation}
		if seenSlot[k] {
			return nil, fmt.Errorf("slot %s is planned twice", label)
		}
		seenSlot[k] = true
		if err := checkImportPath("slot "+label+" leaf", s.LeafPath); err != nil {
			return nil, err
		}
		if !directChild(s.LeafPath, p.StagingVHD) {
			return nil, fmt.Errorf("slot %s leaf %q is not directly under the staging disk folder %q", label, s.LeafPath, p.StagingVHD)
		}
		leafID, ok := byPath[strings.ToLower(s.LeafPath)]
		if !ok {
			return nil, fmt.Errorf("slot %s leaf %q is not a planned disk node", label, s.LeafPath)
		}
		if isParent[leafID] {
			return nil, fmt.Errorf("slot %s leaf node %q is another node's parent", label, leafID)
		}
		if other, dup := leafOf[leafID]; dup {
			return nil, fmt.Errorf("slots %s and %s share the leaf node %q", other, label, leafID)
		}
		leafOf[leafID] = label

		if len(s.ExpectedChain) == 0 {
			return nil, fmt.Errorf("slot %s has no expected chain", label)
		}
		for i, e := range s.ExpectedChain {
			if err := checkImportPath(fmt.Sprintf("slot %s expected chain[%d]", label, i), e); err != nil {
				return nil, err
			}
			dir := p.ParentsDir
			if i == 0 {
				dir = p.VHDDest // the leaf's copy
			}
			if !directChild(e, dir) {
				return nil, fmt.Errorf("slot %s expected chain[%d] %q is not directly under %q", label, i, e, dir)
			}
		}
		// The chain must be the graph: the leaf's copy, then its ancestors.
		want := p.VHDDest + `\` + baseName(s.LeafPath)
		if !strings.EqualFold(s.ExpectedChain[0], want) {
			return nil, fmt.Errorf("slot %s expected chain starts at %q, but its leaf is copied to %q", label, s.ExpectedChain[0], want)
		}
		anc, _ := ancestors(leafID) // cycles already refused
		if len(s.ExpectedChain) != len(anc)+1 {
			return nil, fmt.Errorf("slot %s expected chain has %d disks, the graph %d", label, len(s.ExpectedChain), len(anc)+1)
		}
		for i, a := range anc {
			if !strings.EqualFold(s.ExpectedChain[i+1], a.Path) {
				return nil, fmt.Errorf("slot %s expected chain[%d] %q is not disk node %q at %q", label, i+1, s.ExpectedChain[i+1], a.NodeID, a.Path)
			}
		}
		key := strings.ToLower(want)
		if other, dup := copied[key]; dup {
			return nil, fmt.Errorf("slots %s and %s would both copy their leaf to %q", other, label, want)
		}
		if id, clash := byPath[key]; clash {
			return nil, fmt.Errorf("slot %s leaf would be copied onto disk node %q at %q", label, id, want)
		}
		copied[key] = label
	}

	// Parents were checked above, leaves with their slot.
	for _, n := range p.Nodes {
		if !isParent[n.NodeID] && leafOf[n.NodeID] == "" {
			return nil, fmt.Errorf("disk node %q is on no slot's chain", n.NodeID)
		}
	}

	var reparent []reparentStep
	for _, n := range p.Nodes {
		if n.ParentNodeID != "" {
			reparent = append(reparent, reparentStep{NodeID: n.NodeID, Path: n.Path, ParentPath: byID[n.ParentNodeID].Path, depth: depth[n.NodeID]})
		}
	}
	// Parents first: Set-VHD opens the parent, whose own parent link must
	// already be the planned one.
	sort.SliceStable(reparent, func(i, j int) bool { return reparent[i].depth < reparent[j].depth })
	return reparent, nil
}

// reparentStep is one Set-VHD -ParentPath of the import script.
type reparentStep struct {
	NodeID, Path, ParentPath string
	depth                    int
}

// psImportHeader assigns the values every import and finish script uses.
func psImportHeader(sb *strings.Builder, p CheckpointImportParams) {
	sb.WriteString("$ErrorActionPreference = 'Stop'\n")
	fmt.Fprintf(sb, "$name = %s\n", psQuote(p.VMName))
	fmt.Fprintf(sb, "$dest = %s\n", psQuote(p.Dest))
	fmt.Fprintf(sb, "$vhdDest = %s\n", psQuote(p.VHDDest))
	fmt.Fprintf(sb, "$parentsDir = %s\n", psQuote(p.ParentsDir))
}

// psSlotMatch selects into $slot the planned slots matching drive $d.
const psSlotMatch = `  $label = [string]$d.ControllerType + ' ' + $d.ControllerNumber + ':' + $d.ControllerLocation
  $slot = @($slots | Where-Object { $_.Type -eq [string]$d.ControllerType -and $_.Number -eq [int]$d.ControllerNumber -and $_.Location -eq [int]$d.ControllerLocation })
`

// buildCheckpointImportScript re-parents the planned chains and proves each
// parent link, compares the staged configuration as a copy with a new id,
// binds every drive to its manifest leaf by slot, refuses any remaining
// incompatibility, imports and prints {"Id"}. It moves, copies (other than
// Import-VM -Copy itself) and removes nothing.
func buildCheckpointImportScript(p CheckpointImportParams) (string, error) {
	reparent, err := validateCheckpointImport(p)
	if err != nil {
		return "", err
	}
	var sb strings.Builder
	psImportHeader(&sb, p)
	fmt.Fprintf(&sb, "$stagingVhd = %s\n", psQuote(p.StagingVHD))
	fmt.Fprintf(&sb, "$config = %s\n", psQuote(p.ConfigPath))
	sb.WriteString(psRequireVMNameFree)

	// 1. Re-parent, then prove every parent link before Compare-VM.
	for _, n := range reparent {
		fmt.Fprintf(&sb, "Set-VHD -Path %s -ParentPath %s\n", psQuote(n.Path), psQuote(n.ParentPath))
	}
	for _, n := range reparent {
		child, parent := psQuote(n.Path), psQuote(n.ParentPath)
		fmt.Fprintf(&sb, "$actualParent = [string](Get-VHD -Path %s).ParentPath\n", child)
		fmt.Fprintf(&sb, "if (-not [string]::Equals($actualParent, %s, [System.StringComparison]::OrdinalIgnoreCase)) { throw ('disk node ' + %s + ' (' + %s + ') has parent ' + $actualParent + ', expected ' + %s + '; nothing was imported') }\n",
			parent, psQuote(n.NodeID), child, parent)
	}

	// 2. Compare as a copy with a new id; leaves come from staging.
	sb.WriteString("$report = Compare-VM -Path $config -Copy -GenerateNewId -VirtualMachinePath $dest -SnapshotFilePath $dest -SmartPagingFilePath $dest -VhdDestinationPath $vhdDest -VhdSourcePath $stagingVhd\n")

	// 3. Bind every drive by slot. Two slots can hold leaves whose original
	// names were the same (data.vhdx, data~3.vhdx); a name-based lookup
	// would bind both to one file, so no drive keeps the path Compare-VM
	// chose for it.
	sb.WriteString("$slots = @(\n")
	for _, s := range p.Slots {
		fmt.Fprintf(&sb, "  [pscustomobject]@{ Type = %s; Number = %d; Location = %d; Leaf = %s; Bound = 0 }\n",
			psQuote(s.ControllerType), s.ControllerNumber, s.ControllerLocation, psQuote(s.LeafPath))
	}
	sb.WriteString(")\n")
	sb.WriteString("foreach ($d in @(Get-VMHardDiskDrive -VM $report.VM)) {\n")
	sb.WriteString(psSlotMatch)
	sb.WriteString(`  if ($slot.Count -ne 1) { throw ('the backed-up configuration has a hard disk drive at ' + $label + ' that the backup manifest does not list; nothing was imported') }
  Set-VMHardDiskDrive -VMHardDiskDrive $d -Path $slot[0].Leaf
  $slot[0].Bound = $slot[0].Bound + 1
}
foreach ($s in $slots) {
  if ($s.Bound -ne 1) { throw ('manifest slot ' + $s.Type + ' ' + $s.Number + ':' + $s.Location + ' was bound ' + $s.Bound + ' times, expected exactly once; nothing was imported') }
}
`)

	// 4. Nothing else may be left to fix.
	sb.WriteString(`$report = Compare-VM -CompatibilityReport $report
$left = @($report.Incompatibilities)
if (@($left | Where-Object { $_.MessageId -eq 40002 }).Count -gt 0) { throw ('the backed-up configuration names a parent checkpoint (the VM had its own checkpoints), which this restore cannot recreate; nothing was imported') }
if ($left.Count -gt 0) { throw ('the VM cannot be imported as backed up: ' + (($left | ForEach-Object { [string]$_.MessageId + ': ' + $_.Message }) -join '; ')) }
`)

	// 5. Import exactly one VM and report its id.
	sb.WriteString(`$imported = @(Import-VM -CompatibilityReport $report)
if ($imported.Count -ne 1) { throw ('Import-VM returned ' + $imported.Count + ' VMs; expected exactly one') }
[pscustomobject]@{ Id = $imported[0].Id.Guid } | ConvertTo-Json -Compress
`)
	return sb.String(), nil
}

// psMismatchMarker prefixes a finish-script failure that is a verdict (the
// VM does not match the plan), as opposed to a command that failed.
const psMismatchMarker = "BREEZE-MISMATCH: "

// buildCheckpointFinishScript renames the imported VM vmID to p.VMName (when
// no other VM has that name), proves the VM's own files are in p.Dest and
// that every drive's chain is exactly its slot's ExpectedChain under
// p.VHDDest/p.ParentsDir with Test-VHD true, puts the checkpoint type back
// and prints {"Id","Name","Path"}. When the VM does not match it prints a
// verdict instead, {"verdict":"mismatch","reasons","state","checkpoints"},
// and changes nothing more; a command that fails (Get-VM, Get-VHD, a
// timeout) fails the script, which is never a verdict. Start-up recovery
// re-runs it on a VM a killed helper imported, so every step is safe to
// repeat.
func buildCheckpointFinishScript(vmID string, p CheckpointImportParams) (string, error) {
	sel, err := vmByID(vmID)
	if err != nil {
		return "", err
	}
	if _, err := validateCheckpointImport(p); err != nil {
		return "", err
	}
	var sb strings.Builder
	psImportHeader(&sb, p)
	fmt.Fprintf(&sb, "$vm = %s\n", sel)
	fmt.Fprintf(&sb, "$mm = %s\n", psQuote(psMismatchMarker))
	fmt.Fprintf(&sb, `if ($vm.Name -cne $name) {
  if (@(Get-VM | Where-Object { $_.Name -eq $name -and $_.Id.Guid -ne $vm.Id.Guid }).Count -gt 0) {
    throw ('A VM named ' + $name + ' already exists on this host; the restored VM ' + $vm.Id.Guid + ' was not renamed')
  }
  Rename-VM -VM $vm -NewName $name
  $vm = %s
}
$mismatch = @()
foreach ($loc in @([string]$vm.Path, [string]$vm.ConfigurationLocation, [string]$vm.SnapshotFileLocation, [string]$vm.SmartPagingFilePath)) {
  if ([string]::IsNullOrEmpty($loc)) { continue }
  $t = $loc.TrimEnd('\')
  if (-not ([string]::Equals($t, $dest, [System.StringComparison]::OrdinalIgnoreCase) -or $t.StartsWith($dest + '\', [System.StringComparison]::OrdinalIgnoreCase))) {
    $mismatch += ('the restored VM ' + $vm.Id.Guid + ' keeps files at ' + $loc + ', outside ' + $dest)
  }
}
`, sel)

	sb.WriteString("$slots = @(\n")
	for _, s := range p.Slots {
		chain := make([]string, len(s.ExpectedChain))
		for i, e := range s.ExpectedChain {
			chain[i] = psQuote(e)
		}
		fmt.Fprintf(&sb, "  [pscustomobject]@{ Type = %s; Number = %d; Location = %d; Chain = @(%s); Seen = 0 }\n",
			psQuote(s.ControllerType), s.ControllerNumber, s.ControllerLocation, strings.Join(chain, ", "))
	}
	sb.WriteString(")\n")
	sb.WriteString("foreach ($d in @(Get-VMHardDiskDrive -VM $vm)) {\n")
	sb.WriteString(psSlotMatch)
	fmt.Fprintf(&sb, `  try {
    if ($slot.Count -ne 1) { throw ($mm + 'the restored VM has a hard disk drive here that the backup manifest does not list') }
    $s = $slot[0]
    $s.Seen = $s.Seen + 1
    $walk = @()
    $p = [string]$d.Path
    while (-not [string]::IsNullOrEmpty($p)) {
      if ($walk.Count -ge %d) { throw ($mm + 'its disk chain is longer than %d files') }
      $walk += $p
      $p = [string](Get-VHD -Path $p).ParentPath
    }
    if ($walk.Count -ne $s.Chain.Count) { throw ($mm + 'its disk chain has ' + $walk.Count + ' files (' + ($walk -join ' <- ') + '), the backup has ' + $s.Chain.Count + ' (' + ($s.Chain -join ' <- ') + ')') }
    for ($i = 0; $i -lt $walk.Count; $i++) {
      if (-not [string]::Equals($walk[$i], [string]$s.Chain[$i], [System.StringComparison]::OrdinalIgnoreCase)) { throw ($mm + 'disk ' + $i + ' of its chain is ' + $walk[$i] + ', the backup expects ' + $s.Chain[$i]) }
      if ($i -eq 0) {
        if (-not $walk[$i].StartsWith($vhdDest + '\', [System.StringComparison]::OrdinalIgnoreCase)) { throw ($mm + 'disk ' + $walk[$i] + ' is outside ' + $vhdDest) }
      } elseif (-not $walk[$i].StartsWith($parentsDir + '\', [System.StringComparison]::OrdinalIgnoreCase)) { throw ($mm + 'disk ' + $walk[$i] + ' is outside ' + $parentsDir) }
      if (-not (Test-VHD -Path $walk[$i])) { throw ($mm + 'Test-VHD reports ' + $walk[$i] + ' as not usable') }
    }
  } catch {
    $msg = [string]$_.Exception.Message
    # Only an explicit comparison is a verdict; a failed command fails the script.
    if (-not $msg.StartsWith($mm)) { throw ('slot ' + $label + ': ' + $msg) }
    $mismatch += ('slot ' + $label + ': ' + $msg.Substring($mm.Length))
  }
}
foreach ($s in $slots) {
  if ($s.Seen -ne 1) { $mismatch += ('slot ' + $s.Type + ' ' + $s.Number + ':' + $s.Location + ': the restored VM has ' + $s.Seen + ' hard disk drives there, expected exactly one') }
}
if ($mismatch.Count -gt 0) {
  [pscustomobject]@{ verdict = 'mismatch'; reasons = ($mismatch -join '; '); state = [string]$vm.State; checkpoints = @(Get-VMSnapshot -VM $vm).Count } | ConvertTo-Json -Compress
  return
}
`, maxCheckpointChainWalk, maxCheckpointChainWalk)

	if ValidRestoreCheckpointType(p.OriginalCheckpointType) {
		fmt.Fprintf(&sb, "Set-VM -VM $vm -CheckpointType %s\n", psQuote(p.OriginalCheckpointType))
	}
	sb.WriteString("[pscustomobject]@{ Id = $vm.Id.Guid; Name = $vm.Name; Path = $dest } | ConvertTo-Json -Compress\n")
	return sb.String(), nil
}

// checkDest validates a destination folder for the remove and find scripts.
func checkDest(dest string) error { return checkImportPath("destination", dest) }

// psUnderDest defines Test-UnderDest: whether a path is $dest or under it
// (case-insensitive). $dest has no trailing separator (checkImportPath).
const psUnderDest = `$prefix = $dest + '\'
function Test-UnderDest([string]$p) {
  if ([string]::IsNullOrEmpty($p)) { return $false }
  $t = $p.TrimEnd('\')
  return ([string]::Equals($t, $dest, [System.StringComparison]::OrdinalIgnoreCase) -or $t.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase))
}
`

// psVMUsesDest is a Where-Object filter: VM $_ keeps any file in $dest.
const psVMUsesDest = `{ $v = $_; (Test-UnderDest $v.Path) -or (Test-UnderDest $v.ConfigurationLocation) -or (Test-UnderDest $v.SnapshotFileLocation) -or (Test-UnderDest $v.SmartPagingFilePath) -or (@(Get-VMHardDiskDrive -VM $v | Where-Object { Test-UnderDest ([string]$_.Path) }).Count -gt 0) }`

// buildRemoveImportedVMScript removes the VM with id vmID (when present)
// and then, only when that VM is gone and no other VM keeps a file there,
// the folder dest. It prints {"vmRemoved","destRemoved","destError"}. A
// failed Get-VM fails the script: "removed" is never concluded from an
// error.
func buildRemoveImportedVMScript(vmID, dest string) (string, error) {
	sel, err := vmByID(vmID)
	if err != nil {
		return "", err
	}
	if err := checkDest(dest); err != nil {
		return "", err
	}
	var sb strings.Builder
	sb.WriteString("$ErrorActionPreference = 'Stop'\n")
	fmt.Fprintf(&sb, "$vmId = %s\n", psQuote(strings.ToLower(vmID)))
	fmt.Fprintf(&sb, "$dest = %s\n", psQuote(dest))
	sb.WriteString(psUnderDest)
	fmt.Fprintf(&sb, `if (@(Get-VM | Where-Object { $_.Id.Guid -eq $vmId }).Count -gt 0) {
  Remove-VM -VM (%s) -Force
}
$vmRemoved = (@(Get-VM | Where-Object { $_.Id.Guid -eq $vmId }).Count -eq 0)
$destRemoved = $false
$destError = ''
if ($vmRemoved) {
  $users = @(Get-VM | Where-Object %s)
  if ($users.Count -eq 0) {
    try {
      if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force }
    } catch {
      $destError = $_.Exception.Message
    }
    $destRemoved = -not (Test-Path -LiteralPath $dest)
  } else {
    $destError = 'kept: still used by VM ' + (($users | ForEach-Object { $_.Id.Guid }) -join ', ')
  }
}
[pscustomobject]@{ vmRemoved = $vmRemoved; destRemoved = $destRemoved; destError = $destError } | ConvertTo-Json -Compress
`, sel, psVMUsesDest)
	return sb.String(), nil
}

// buildFindVMsUnderScript prints {"ids":[...]}: the ids of every VM that
// keeps a file (path, configuration, snapshot or smart paging location, or a
// hard disk drive) in dest or under it. The JSON is built by hand so one id
// stays an array on Windows PowerShell 5.1.
func buildFindVMsUnderScript(dest string) (string, error) {
	if err := checkDest(dest); err != nil {
		return "", err
	}
	var sb strings.Builder
	sb.WriteString("$ErrorActionPreference = 'Stop'\n")
	fmt.Fprintf(&sb, "$dest = %s\n", psQuote(dest))
	sb.WriteString(psUnderDest)
	fmt.Fprintf(&sb, "$ids = @(Get-VM | Where-Object %s | ForEach-Object { [string]$_.Id.Guid })\n", psVMUsesDest)
	sb.WriteString(`'{"ids":[' + (($ids | ForEach-Object { '"' + $_ + '"' }) -join ',') + ']}'` + "\n")
	return sb.String(), nil
}

func parseCheckpointImportOutput(out string) (string, error) {
	line, err := lastJSONObjectLine(out, "checkpoint import")
	if err != nil {
		return "", err
	}
	var raw struct {
		ID string `json:"Id"`
	}
	if err := json.Unmarshal(line, &raw); err != nil {
		return "", fmt.Errorf("decode checkpoint import result: %w", err)
	}
	if !validVMID(raw.ID) {
		return "", fmt.Errorf("checkpoint import returned invalid VM id %q", raw.ID)
	}
	return raw.ID, nil
}

// ErrCheckpointChainMismatch is a finish verification verdict: the VM does
// not match the restore plan. Only a verdict may justify removing a VM that
// recovery found; a failed command never does.
var ErrCheckpointChainMismatch = errors.New("the restored VM does not match the backup")

// CheckpointMismatchError is the finish script's mismatch verdict, with the
// VM's state and checkpoint count when it was judged.
type CheckpointMismatchError struct {
	VMID, Reasons, State string
	Checkpoints          int
}

func (e *CheckpointMismatchError) Error() string {
	return fmt.Sprintf("restored VM %s does not match the backup: %s", e.VMID, e.Reasons)
}

// Unwrap makes the verdict both an ErrCheckpointChainMismatch and an
// ErrImportFailed.
func (e *CheckpointMismatchError) Unwrap() []error {
	return []error{ErrCheckpointChainMismatch, ErrImportFailed}
}

// Untouched reports whether the VM was Off with no checkpoints when judged:
// nobody has started or protected it, so removing it loses nothing but the
// restore itself.
func (e *CheckpointMismatchError) Untouched() bool {
	return strings.EqualFold(e.State, "Off") && e.Checkpoints == 0
}

// parseCheckpointMismatch returns the verdict when the finish script's last
// JSON line is one, nil when it is not.
func parseCheckpointMismatch(out, vmID string) (*CheckpointMismatchError, error) {
	line, err := lastJSONObjectLine(out, "checkpoint finish")
	if err != nil {
		return nil, nil // parseImportVMOutput reports the missing result
	}
	var raw struct {
		Verdict     *string `json:"verdict"`
		Reasons     string  `json:"reasons"`
		State       string  `json:"state"`
		Checkpoints *int    `json:"checkpoints"`
	}
	if err := json.Unmarshal(line, &raw); err != nil || raw.Verdict == nil {
		return nil, nil
	}
	if *raw.Verdict != "mismatch" || raw.Checkpoints == nil || strings.TrimSpace(raw.State) == "" {
		return nil, fmt.Errorf("unreadable finish verdict: %s", line)
	}
	return &CheckpointMismatchError{VMID: vmID, Reasons: raw.Reasons, State: raw.State, Checkpoints: *raw.Checkpoints}, nil
}

type removeImportedVMReport struct {
	VMRemoved   *bool  `json:"vmRemoved"`
	DestRemoved *bool  `json:"destRemoved"`
	DestError   string `json:"destError"`
}

func parseRemoveImportedVMReport(out string) (removeImportedVMReport, error) {
	line, err := lastJSONObjectLine(out, "remove imported VM")
	if err != nil {
		return removeImportedVMReport{}, err
	}
	var r removeImportedVMReport
	if err := json.Unmarshal(line, &r); err != nil {
		return removeImportedVMReport{}, fmt.Errorf("decode remove imported VM report: %w", err)
	}
	if r.VMRemoved == nil || r.DestRemoved == nil {
		return removeImportedVMReport{}, fmt.Errorf("remove imported VM report is incomplete: %s", line)
	}
	return r, nil
}

func parseRemoveImportedVMOutput(out string) (vmRemoved, destRemoved bool, err error) {
	r, err := parseRemoveImportedVMReport(out)
	if err != nil {
		return false, false, err
	}
	return *r.VMRemoved, *r.DestRemoved, nil
}

func parseFindVMsUnderOutput(out string) ([]string, error) {
	line, err := lastJSONObjectLine(out, "find VMs under folder")
	if err != nil {
		return nil, err
	}
	var raw struct {
		IDs *[]string `json:"ids"`
	}
	if err := json.Unmarshal(line, &raw); err != nil {
		return nil, fmt.Errorf("decode find VMs report: %w", err)
	}
	if raw.IDs == nil {
		return nil, fmt.Errorf("find VMs report has no ids: %s", line)
	}
	ids := make([]string, 0, len(*raw.IDs))
	for _, id := range *raw.IDs {
		if !validVMID(id) {
			return nil, fmt.Errorf("find VMs report has invalid VM id %q", id)
		}
		ids = append(ids, id)
	}
	return ids, nil
}

// importCheckpointTreeWith runs the import script and returns the new VM's
// id. A failure after Import-VM registered the VM (unparseable output, a
// timeout) leaves a VM whose id is not returned: the caller finds it with
// findVMsUnderWith(p.Dest).
func importCheckpointTreeWith(ctx context.Context, run psContextRunner, p CheckpointImportParams) (string, error) {
	script, err := buildCheckpointImportScript(p)
	if err != nil {
		return "", fmt.Errorf("%w: %w", ErrImportFailed, err)
	}
	out, err := runUncancelled(ctx, run, script, checkpointImportTimeout)
	if err != nil {
		return "", fmt.Errorf("%w: import checkpoint tree as VM %q into %s: %w", ErrImportFailed, p.VMName, p.Dest, err)
	}
	id, err := parseCheckpointImportOutput(out)
	if err != nil {
		return "", fmt.Errorf("%w: import checkpoint tree as VM %q into %s: %w", ErrImportFailed, p.VMName, p.Dest, err)
	}
	return id, nil
}

// finishCheckpointImportWith runs the finish script on VM vmID and checks
// that it reports that VM, renamed to p.VMName, in p.Dest.
func finishCheckpointImportWith(ctx context.Context, run psContextRunner, vmID string, p CheckpointImportParams) (*RestoreResult, error) {
	start := time.Now()
	script, err := buildCheckpointFinishScript(vmID, p)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrImportFailed, err)
	}
	out, err := runUncancelled(ctx, run, script, checkpointFinishTimeout)
	if err != nil {
		return nil, fmt.Errorf("%w: verify restored VM %s in %s: %w", ErrImportFailed, vmID, p.Dest, err)
	}
	if m, err := parseCheckpointMismatch(out, vmID); err != nil || m != nil {
		if err != nil {
			return nil, fmt.Errorf("%w: verify restored VM %s: %w", ErrImportFailed, vmID, err)
		}
		return nil, m
	}
	parsed, err := parseImportVMOutput(out)
	if err != nil {
		return nil, fmt.Errorf("%w: verify restored VM %s: %w", ErrImportFailed, vmID, err)
	}
	if !strings.EqualFold(parsed.ID, vmID) {
		return nil, fmt.Errorf("%w: verification reported VM %s, expected %s", ErrImportFailed, parsed.ID, vmID)
	}
	if parsed.Name != p.VMName {
		return nil, fmt.Errorf("%w: restored VM %s has name %q, expected %q", ErrImportFailed, parsed.ID, parsed.Name, p.VMName)
	}
	if parsed.Path != p.Dest {
		return nil, fmt.Errorf("%w: restored VM %s reported folder %q, expected %q", ErrImportFailed, parsed.ID, parsed.Path, p.Dest)
	}
	return &RestoreResult{
		VMName:      parsed.Name,
		NewVMID:     parsed.ID,
		RestorePath: parsed.Path,
		Status:      "completed",
		DurationMs:  time.Since(start).Milliseconds(),
	}, nil
}

// removeImportedVMWith runs the remove script. The flags are those the
// script reported; on any error both are false (nothing is assumed removed).
func removeImportedVMWith(ctx context.Context, run psContextRunner, vmID, dest string) (vmRemoved, destRemoved bool, err error) {
	script, err := buildRemoveImportedVMScript(vmID, dest)
	if err != nil {
		return false, false, err
	}
	out, err := runUncancelled(ctx, run, script, checkpointRemoveTimeout)
	if err != nil {
		return false, false, fmt.Errorf("remove imported VM %s and folder %s: %w", vmID, dest, err)
	}
	r, err := parseRemoveImportedVMReport(out)
	if err != nil {
		return false, false, fmt.Errorf("remove imported VM %s and folder %s: %w", vmID, dest, err)
	}
	if !*r.DestRemoved && r.DestError != "" {
		slog.Warn("hyperv: restore folder not removed", "vmId", vmID, "dest", dest, "vmRemoved", *r.VMRemoved, "reason", r.DestError)
	}
	return *r.VMRemoved, *r.DestRemoved, nil
}

// findVMsUnderWith lists the ids of VMs keeping a file in dest or under it.
func findVMsUnderWith(ctx context.Context, run psContextRunner, dest string) ([]string, error) {
	script, err := buildFindVMsUnderScript(dest)
	if err != nil {
		return nil, err
	}
	out, err := runUncancelled(ctx, run, script, checkpointFindTimeout)
	if err != nil {
		return nil, fmt.Errorf("find VMs under %s: %w", dest, err)
	}
	ids, err := parseFindVMsUnderOutput(out)
	if err != nil {
		return nil, fmt.Errorf("find VMs under %s: %w", dest, err)
	}
	return ids, nil
}
