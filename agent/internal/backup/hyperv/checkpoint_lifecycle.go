package hyperv

// Platform-neutral half of the backup checkpoint lifecycle: script builders,
// parsers and the run-and-parse steps (checkpoint_run_windows.go runs them
// under runPSContext; checkpoint_run_stub.go answers ErrHyperVNotSupported
// elsewhere), so every script and parser is asserted on every OS.
//
// Every script binds the VM by Get-VM -Id and, once created, the checkpoint
// by Get-VMSnapshot -Id. A checkpoint name is only ever compared with -ceq
// (exact and case-sensitive) and never passed to a -Name parameter, which
// takes wildcards. Deciding whether a checkpoint is ours is the caller's job
// (the journal in cmd/breeze-backup); nothing here deletes by name.

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
)

// CheckpointNamePrefix starts the name of every backup checkpoint this agent
// creates. A name is never proof of ownership: an operator can create a
// checkpoint with any name.
const CheckpointNamePrefix = "breeze-backup-"

var backupCheckpointNamePattern = regexp.MustCompile(`^breeze-backup-[0-9a-f]{32}$`)

// NewBackupCheckpointName returns CheckpointNamePrefix followed by 32
// lowercase hex characters from crypto/rand.
func NewBackupCheckpointName() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		// crypto/rand.Read does not fail on supported platforms; a name
		// that is not random would break the ownership rule, so never
		// fall back to one.
		panic(fmt.Sprintf("crypto/rand: %v", err))
	}
	return CheckpointNamePrefix + hex.EncodeToString(b)
}

// ValidBackupCheckpointName reports whether name has the exact form
// NewBackupCheckpointName produces.
func ValidBackupCheckpointName(name string) bool {
	return backupCheckpointNamePattern.MatchString(name)
}

// ValidGUID reports whether id is a GUID in its canonical 8-4-4-4-12 form,
// as Hyper-V reports VM and checkpoint ids.
func ValidGUID(id string) bool { return validVMID(id) }

// Timeouts of the lifecycle steps.
const (
	// checkpointCreateTimeout bounds the create script: a production
	// checkpoint waits for the guest's VSS writers, then the script polls up
	// to 60 s for the drives to switch.
	checkpointCreateTimeout = 10 * time.Minute
	// checkpointCaptureTimeout bounds the capture: one Get-VHD per chain
	// file plus a CIM read.
	checkpointCaptureTimeout = 5 * time.Minute
	// checkpointDeleteTimeout bounds Remove-VMSnapshot, which returns before
	// the merge it starts is over.
	checkpointDeleteTimeout = 5 * time.Minute
	// checkpointQueryTimeout bounds the short reads and the type restore.
	checkpointQueryTimeout = 2 * time.Minute
)

// checkpointTypesForCreate are the only checkpoint types a backup creates.
// "Production" is never among them: on a failed production checkpoint it
// silently takes a standard one (with saved memory) instead.
var checkpointTypesForCreate = map[string]bool{"ProductionOnly": true, "Standard": true}

// checkpointTypesForRestore are the values a VM's own checkpoint type can be
// restored to. "Production" is allowed here only because it is the VM's
// original setting being put back.
var checkpointTypesForRestore = map[string]bool{"Disabled": true, "Production": true, "ProductionOnly": true, "Standard": true}

// ValidRestoreCheckpointType reports whether t is one of the checkpoint types
// a VM's own setting can be restored to, in Hyper-V's canonical spelling
// (case-sensitive): Disabled, Production, ProductionOnly or Standard.
func ValidRestoreCheckpointType(t string) bool { return checkpointTypesForRestore[t] }

// CheckpointRequest asks for one backup checkpoint of the VM with id VMID.
type CheckpointRequest struct {
	VMID string
	// Name must be a NewBackupCheckpointName name.
	Name string
	// Type is "ProductionOnly" or "Standard". "Production" is refused.
	Type string
}

// CreatedCheckpoint is what the create script reports.
type CreatedCheckpoint struct {
	CheckpointID string
	Name         string
	// OriginalCheckpointType is the VM's own checkpoint type before the
	// script changed it (and, in its finally, put it back).
	OriginalCheckpointType string
	// IsSaved is CIM's Msvm_VirtualSystemSettingData.IsSaved of the
	// checkpoint, nil when the script did not report a JSON boolean. Only
	// *false proves a checkpoint without saved memory.
	IsSaved *bool
	// LiveDiskPaths are the VM's live drive paths after they switched to the
	// differencing disks this checkpoint created. Deleting the checkpoint
	// merges them away; CheckpointMerging watches for that.
	LiveDiskPaths []string
	CreationTime  time.Time
}

// ErrCheckpointNotSwitched: a checkpoint was created but the create script
// could not confirm the rest (drives switched, a full report).
// CheckpointCreateIncompleteError wraps it.
var ErrCheckpointNotSwitched = errors.New("hyperv: backup checkpoint created but not confirmed")

// CheckpointCreateIncompleteError reports a checkpoint that exists (its id is
// known) but must not be used. The caller deletes it by CheckpointID.
type CheckpointCreateIncompleteError struct {
	CheckpointID string
	Reason       string
}

func (e *CheckpointCreateIncompleteError) Error() string {
	return fmt.Sprintf("hyperv: backup checkpoint %s was created, but %s", e.CheckpointID, e.Reason)
}

func (e *CheckpointCreateIncompleteError) Unwrap() error { return ErrCheckpointNotSwitched }

// ErrCheckpointCreateOutcomeUnknown: the create script ended without Hyper-V
// reporting whether Checkpoint-VM succeeded (it timed out and was killed, or
// ended without output of its own). Hyper-V can still finish the checkpoint
// after the script is gone, so the caller must not treat a checkpoint it does
// not find yet as never created.
var ErrCheckpointCreateOutcomeUnknown = errors.New("hyperv: the backup checkpoint's creation did not finish reporting")

// CheckpointCreateTimeout is how long the create script may run.
const CheckpointCreateTimeout = checkpointCreateTimeout

// checkpointCreateOutcomeUnknownError is a create failure whose outcome
// Hyper-V did not report. Its text is the original error's.
type checkpointCreateOutcomeUnknownError struct{ err error }

func (e *checkpointCreateOutcomeUnknownError) Error() string { return e.err.Error() }

func (e *checkpointCreateOutcomeUnknownError) Unwrap() []error {
	return []error{ErrCheckpointCreateOutcomeUnknown, e.err}
}

// psExitedWithOutput matches runCmdContext's wrapper in front of the output of
// a script that exited non-zero; group 1 is that output.
var psExitedWithOutput = regexp.MustCompile(`(?s)failed: exit status \d+: (.*)$`)

// createOutcomeReported reports whether a failed create script's error
// carries Hyper-V's answer: the script exited non-zero with output of its own
// (Checkpoint-VM's error). A timeout never does: the script was killed, and
// Hyper-V may still finish the checkpoint.
func createOutcomeReported(runErr error) bool {
	msg := runErr.Error()
	if strings.Contains(msg, " timed out after ") {
		return false
	}
	m := psExitedWithOutput.FindStringSubmatch(msg)
	if m == nil {
		return false
	}
	for line := range strings.SplitSeq(m[1], "\n") {
		line = strings.TrimSpace(line)
		if line != "" && !strings.HasPrefix(line, "#< CLIXML") {
			return true
		}
	}
	return false
}

// psLifecycleHeader starts every lifecycle script: stop on any error, and
// let ConvertTo-Json render one-element collections as arrays (Windows
// PowerShell 5.1 otherwise wraps them as {"value":[...],"Count":n}).
const psLifecycleHeader = `$ErrorActionPreference = 'Stop'
try { Remove-TypeData System.Array -ErrorAction SilentlyContinue } catch { }
`

// psVMOrReport selects the VM with id $vmId into $vm. When no VM has that id
// it prints absentJSON's object and ends the script; listing the VMs throws
// when Hyper-V cannot be asked, so "gone" is never a failed query.
func psVMOrReport(absentFields string) string {
	return `if (@(Get-VM | Where-Object { $_.Id.Guid -eq $vmId }).Count -eq 0) { [pscustomobject]@{ ` + absentFields + ` } | ConvertTo-Json -Compress; return }
$vm = Get-VM -Id $vmId
`
}

func lifecycleScript(vmID string, lines ...string) string {
	var sb strings.Builder
	sb.WriteString(psLifecycleHeader)
	fmt.Fprintf(&sb, "$vmId = %s\n", psQuote(strings.ToLower(vmID)))
	for _, l := range lines {
		sb.WriteString(l)
	}
	return sb.String()
}

func requireVMID(vmID string) error {
	if !validVMID(vmID) {
		return fmt.Errorf("invalid VM id %q", vmID)
	}
	return nil
}

func requireCheckpointID(id string) error {
	if !validVMID(id) {
		return fmt.Errorf("invalid checkpoint id %q", id)
	}
	return nil
}

func requireBackupCheckpointName(name string) error {
	if !ValidBackupCheckpointName(name) {
		return fmt.Errorf("invalid backup checkpoint name %q (want %s + 32 lowercase hex)", name, CheckpointNamePrefix)
	}
	return nil
}

// psCreateBackupCheckpointBody creates the checkpoint and waits for it; see
// buildCreateBackupCheckpointScript. %s is the checkpoint type.
const psCreateBackupCheckpointBody = `$vm = Get-VM -Id $vmId
$orig = $vm.CheckpointType
if (@(Get-VMSnapshot -VM $vm | Where-Object { $_.Name -ceq $cpName }).Count -ne 0) { throw ("a checkpoint named '" + $cpName + "' already exists on VM " + $vmId + "; refusing to create another") }
$before = @(Get-VMHardDiskDrive -VM $vm | ForEach-Object { [string]$_.Path } | Where-Object { $_ })
try {
  Set-VM -VM $vm -CheckpointType %s
  Checkpoint-VM -VM $vm -SnapshotName $cpName
} finally {
  Set-VM -VM $vm -CheckpointType $orig
}
$deadline = (Get-Date).AddSeconds(60)
$cp = $null
$now = @()
$switched = $false
while ($true) {
  $named = @(Get-VMSnapshot -VM $vm | Where-Object { $_.Name -ceq $cpName })
  if ($named.Count -gt 1) { throw ("" + $named.Count + " checkpoints named '" + $cpName + "' exist on VM " + $vmId + " after Checkpoint-VM") }
  if ($named.Count -eq 1) {
    $cp = $named[0]
    $now = @(Get-VMHardDiskDrive -VM $vm | ForEach-Object { [string]$_.Path } | Where-Object { $_ })
    $unchanged = @($now | Where-Object { $before -contains $_ })
    if ($unchanged.Count -eq 0 -and $now.Count -eq $before.Count) { $switched = $true; break }
  }
  if ((Get-Date) -ge $deadline) { break }
  Start-Sleep -Milliseconds 500
}
if ($null -eq $cp) { throw ("Checkpoint-VM returned, but no checkpoint named '" + $cpName + "' appeared on VM " + $vmId + " within 60 s") }
$cpId = $cp.Id.Guid
$isSaved = $null
try {
  $settings = @(Get-CimInstance -Namespace 'root\virtualization\v2' -ClassName 'Msvm_VirtualSystemSettingData' -Filter ("InstanceID='Microsoft:{0}'" -f $cpId.ToUpperInvariant()))
  if ($settings.Count -eq 1 -and $settings[0].IsSaved -is [bool]) { $isSaved = $settings[0].IsSaved }
} catch { $isSaved = $null }
[pscustomobject]@{
  checkpointId = $cpId
  checkpointName = [string]$cp.Name
  originalCheckpointType = [string]$orig
  isSaved = $isSaved
  switched = $switched
  liveDiskPaths = @($now)
  creationTime = $cp.CreationTime.ToUniversalTime().ToString('o')
} | ConvertTo-Json -Compress -Depth 4
`

// buildCreateBackupCheckpointScript creates one checkpoint named r.Name of the
// VM r.VMID, of type r.Type, and reports it as one JSON line.
//
// The VM's own checkpoint type is read first and put back in a finally, so
// the VM keeps its setting even when Checkpoint-VM fails (a crash of the
// whole script is the journal's job: it records the original type before
// this runs). The live drive paths are recorded BEFORE Checkpoint-VM; after
// it returns, the script polls every 500 ms, for up to 60 s, until exactly
// one checkpoint has the name and every live drive has moved to a new file
// (lab, 2026-12-04: the name is listed at once, the drives switch 0.7 to
// 4.7 s later, Running or Off). If the drives do not switch in time it still
// reports the checkpoint, with switched false, so the caller can delete it
// by id. IsSaved comes from CIM by the checkpoint's id (InstanceID
// 'Microsoft:<ID>', upper case) and is null unless CIM gives a boolean.
func buildCreateBackupCheckpointScript(r CheckpointRequest) (string, error) {
	if err := requireVMID(r.VMID); err != nil {
		return "", err
	}
	if err := requireBackupCheckpointName(r.Name); err != nil {
		return "", err
	}
	if strings.EqualFold(r.Type, "Production") {
		return "", fmt.Errorf("checkpoint type Production is never used for a backup (it falls back to a standard checkpoint silently); use ProductionOnly")
	}
	if !checkpointTypesForCreate[r.Type] {
		return "", fmt.Errorf("unsupported backup checkpoint type %q (want ProductionOnly or Standard)", r.Type)
	}
	return lifecycleScript(r.VMID,
		fmt.Sprintf("$cpName = %s\n", psQuote(r.Name)),
		fmt.Sprintf(psCreateBackupCheckpointBody, r.Type),
	), nil
}

// lastJSONObjectLine returns the last line of out that looks like a JSON
// object: runPSContext returns stdout and stderr combined, so warnings can
// precede it.
func lastJSONObjectLine(out, what string) ([]byte, error) {
	lines := strings.Split(strings.TrimSpace(out), "\n")
	for _, l := range slices.Backward(lines) {
		line := strings.TrimSpace(l)
		if strings.HasPrefix(line, "{") {
			return []byte(line), nil
		}
	}
	return nil, fmt.Errorf("%s produced no JSON: %q", what, strings.TrimSpace(out))
}

// psJSONBool reads a JSON boolean; anything else (missing, null, a string, a
// number) is nil.
func psJSONBool(raw json.RawMessage) *bool {
	switch string(bytes.TrimSpace(raw)) {
	case "true":
		v := true
		return &v
	case "false":
		v := false
		return &v
	}
	return nil
}

// psJSONStrings reads a PowerShell collection of strings (psJSONList's forms,
// or a single bare string).
func psJSONStrings(raw json.RawMessage) ([]string, error) {
	t := bytes.TrimSpace(raw)
	if len(t) > 0 && t[0] == '"' {
		var s string
		if err := json.Unmarshal(t, &s); err != nil {
			return nil, err
		}
		return []string{s}, nil
	}
	items, err := psJSONList(t)
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(items))
	for _, it := range items {
		var s string
		if err := json.Unmarshal(it, &s); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, nil
}

func parsePSTime(s string) (time.Time, error) {
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return time.Time{}, err
	}
	return t.UTC(), nil
}

type createdCheckpointJSON struct {
	CheckpointID           string          `json:"checkpointId"`
	CheckpointName         string          `json:"checkpointName"`
	OriginalCheckpointType string          `json:"originalCheckpointType"`
	IsSaved                json.RawMessage `json:"isSaved"`
	Switched               *bool           `json:"switched"`
	LiveDiskPaths          json.RawMessage `json:"liveDiskPaths"`
	CreationTime           string          `json:"creationTime"`
}

// parseCheckpointCreated reads the create script's report. Once a valid
// checkpoint id is read, every further problem is returned as a
// *CheckpointCreateIncompleteError carrying it, together with what was read,
// so the caller can always delete the checkpoint by id.
func parseCheckpointCreated(out string) (CreatedCheckpoint, error) {
	line, err := lastJSONObjectLine(out, "create backup checkpoint")
	if err != nil {
		return CreatedCheckpoint{}, err
	}
	var raw createdCheckpointJSON
	if err := json.Unmarshal(line, &raw); err != nil {
		return CreatedCheckpoint{}, fmt.Errorf("parse create backup checkpoint report: %w", err)
	}
	if !validVMID(raw.CheckpointID) {
		return CreatedCheckpoint{}, fmt.Errorf("create backup checkpoint reported an invalid checkpoint id %q", raw.CheckpointID)
	}
	c := CreatedCheckpoint{
		CheckpointID:           strings.ToLower(raw.CheckpointID),
		Name:                   raw.CheckpointName,
		OriginalCheckpointType: raw.OriginalCheckpointType,
		IsSaved:                psJSONBool(raw.IsSaved),
	}
	incomplete := func(format string, args ...any) (CreatedCheckpoint, error) {
		return c, &CheckpointCreateIncompleteError{CheckpointID: c.CheckpointID, Reason: fmt.Sprintf(format, args...)}
	}
	paths, err := psJSONStrings(raw.LiveDiskPaths)
	if err != nil {
		return incomplete("its live disk paths could not be read: %v", err)
	}
	for _, p := range paths {
		if strings.TrimSpace(p) == "" {
			return incomplete("it reported an empty live disk path")
		}
	}
	c.LiveDiskPaths = paths
	if raw.CreationTime != "" {
		t, err := parsePSTime(raw.CreationTime)
		if err != nil {
			return incomplete("its creation time %q could not be read", raw.CreationTime)
		}
		c.CreationTime = t
	}
	if raw.Switched == nil || !*raw.Switched {
		return incomplete("the VM's live disks did not all switch to new differencing disks within 60 s (live disks now: %s)", strings.Join(paths, ", "))
	}
	if strings.TrimSpace(raw.OriginalCheckpointType) == "" {
		return incomplete("the VM's original checkpoint type was not reported")
	}
	return c, nil
}

// CheckpointCandidate is what FindOwnedCheckpoint saw: how many checkpoints
// of the VM have exactly the name, and the first one's id, name and creation
// time. It proves nothing by itself; the caller applies the ownership rule.
type CheckpointCandidate struct {
	// VMFound is false when no VM has the id (it and its checkpoints are
	// gone); Count is then 0.
	VMFound      bool
	Count        int
	CheckpointID string
	Name         string
	CreationTime time.Time
}

// buildFindOwnedCheckpointScript counts the VM's checkpoints named exactly
// (case-sensitively) name and reports the first one's id, name and creation
// time (UTC, round-trip format).
func buildFindOwnedCheckpointScript(vmID, name string) (string, error) {
	if err := requireVMID(vmID); err != nil {
		return "", err
	}
	if err := requireBackupCheckpointName(name); err != nil {
		return "", err
	}
	return lifecycleScript(vmID,
		fmt.Sprintf("$cpName = %s\n", psQuote(name)),
		psVMOrReport("vmFound = $false; count = 0"),
		`$named = @(Get-VMSnapshot -VM $vm | Where-Object { $_.Name -ceq $cpName })
$firstId = $null
$firstName = $null
$created = $null
if ($named.Count -gt 0) {
  $firstId = $named[0].Id.Guid
  $firstName = [string]$named[0].Name
  $created = $named[0].CreationTime.ToUniversalTime().ToString('o')
}
[pscustomobject]@{ vmFound = $true; count = $named.Count; checkpointId = $firstId; name = $firstName; creationTime = $created } | ConvertTo-Json -Compress
`), nil
}

type checkpointCandidateJSON struct {
	VMFound      *bool   `json:"vmFound"`
	Count        int     `json:"count"`
	CheckpointID *string `json:"checkpointId"`
	Name         *string `json:"name"`
	CreationTime *string `json:"creationTime"`
}

func parseCheckpointCandidate(out string) (CheckpointCandidate, error) {
	line, err := lastJSONObjectLine(out, "find backup checkpoint")
	if err != nil {
		return CheckpointCandidate{}, err
	}
	var raw checkpointCandidateJSON
	if err := json.Unmarshal(line, &raw); err != nil {
		return CheckpointCandidate{}, fmt.Errorf("parse find backup checkpoint report: %w", err)
	}
	if raw.VMFound == nil {
		return CheckpointCandidate{}, fmt.Errorf("find backup checkpoint did not say whether the VM exists: %s", line)
	}
	if raw.Count < 0 {
		return CheckpointCandidate{}, fmt.Errorf("find backup checkpoint reported count %d", raw.Count)
	}
	c := CheckpointCandidate{VMFound: *raw.VMFound, Count: raw.Count}
	if c.Count == 0 {
		return c, nil
	}
	if raw.CheckpointID == nil || !validVMID(*raw.CheckpointID) {
		return CheckpointCandidate{}, fmt.Errorf("find backup checkpoint reported an invalid checkpoint id: %s", line)
	}
	if raw.Name == nil || *raw.Name == "" {
		return CheckpointCandidate{}, fmt.Errorf("find backup checkpoint reported no name: %s", line)
	}
	if raw.CreationTime == nil {
		return CheckpointCandidate{}, fmt.Errorf("find backup checkpoint reported no creation time: %s", line)
	}
	t, err := parsePSTime(*raw.CreationTime)
	if err != nil {
		return CheckpointCandidate{}, fmt.Errorf("find backup checkpoint reported creation time %q: %w", *raw.CreationTime, err)
	}
	c.CheckpointID, c.Name, c.CreationTime = strings.ToLower(*raw.CheckpointID), *raw.Name, t
	return c, nil
}

// CapturedAttachment is one hard disk drive of the checkpoint: its controller
// slot and the virtual hard disk file the checkpoint's configuration names.
type CapturedAttachment struct {
	ControllerType     string // "SCSI" or "IDE"
	ControllerNumber   int
	ControllerLocation int
	Path               string
}

// CapturedVHD is one file of a disk's parent chain.
type CapturedVHD struct {
	Path      string
	VHDFormat string // "VHDX", "VHD"
	VHDType   string // "Differencing", "Dynamic", "Fixed"
	FileSize  int64  // bytes on disk
	Size      int64  // virtual size
}

// CapturedCheckpoint is the upload set of a checkpoint: its drives, each
// drive's full parent chain (Chains[path][0] is the drive's own file, the
// last element the base disk) and the checkpoint's own configuration files,
// as absolute paths (.vmcx first, then .vmgs and .VMRS when present).
type CapturedCheckpoint struct {
	Attachments          []CapturedAttachment
	Chains               map[string][]CapturedVHD
	ConfigFiles          []string
	Generation           int
	ConfigurationVersion string
	VTPM                 bool
}

// psCaptureCheckpointBody reads the checkpoint $cpId of $vm; see
// buildCaptureCheckpointScript.
const psCaptureCheckpointBody = `$vm = Get-VM -Id $vmId
$cp = @(Get-VMSnapshot -Id $cpId)
if ($cp.Count -ne 1) { throw ("found {0} checkpoints with id {1}" -f $cp.Count, $cpId) }
$cp = $cp[0]
if ([string]$cp.VMId.Guid -ne $vmId) { throw ("checkpoint {0} belongs to VM {1}, not {2}" -f $cpId, [string]$cp.VMId.Guid, $vmId) }
$attachments = @()
foreach ($d in @(Get-VMHardDiskDrive -VMSnapshot $cp)) {
  $path = [string]$d.Path
  if (-not $path) { throw ("the checkpoint's drive at {0} {1}:{2} has no virtual hard disk file" -f [string]$d.ControllerType, [int]$d.ControllerNumber, [int]$d.ControllerLocation) }
  $chain = @()
  $p = $path
  while ($p) {
    if ($chain.Count -ge 256) { throw ("parent chain of {0} is longer than 256 files" -f $path) }
    $vhd = Get-VHD -Path $p
    $chain += [pscustomobject]@{ path = $p; vhdFormat = [string]$vhd.VhdFormat; vhdType = [string]$vhd.VhdType; fileSize = [int64]$vhd.FileSize; size = [int64]$vhd.Size }
    $p = [string]$vhd.ParentPath
  }
  $attachments += [pscustomobject]@{ controllerType = [string]$d.ControllerType; controllerNumber = [int]$d.ControllerNumber; controllerLocation = [int]$d.ControllerLocation; path = $path; chain = $chain }
}
$settings = @(Get-CimInstance -Namespace 'root\virtualization\v2' -ClassName 'Msvm_VirtualSystemSettingData' -Filter ("InstanceID='Microsoft:{0}'" -f $cpId.ToUpperInvariant()))
if ($settings.Count -ne 1) { throw ("found {0} settings objects for checkpoint {1}" -f $settings.Count, $cpId) }
$root = [string]$settings[0].ConfigurationDataRoot
$rel = [string]$settings[0].ConfigurationFile
if (-not $root -or -not $rel) { throw ("checkpoint {0} reports no configuration file" -f $cpId) }
$vmcx = [System.IO.Path]::Combine($root, $rel)
if (-not (Test-Path -LiteralPath $vmcx -PathType Leaf)) { throw ("checkpoint configuration file {0} does not exist" -f $vmcx) }
$stem = [System.IO.Path]::Combine([System.IO.Path]::GetDirectoryName($vmcx), [System.IO.Path]::GetFileNameWithoutExtension($vmcx))
$configFiles = @($vmcx)
foreach ($ext in @('.vmgs', '.VMRS')) {
  $f = $stem + $ext
  if (Test-Path -LiteralPath $f -PathType Leaf) { $configFiles += $f }
}
$version = [string]$cp.Version
if (-not $version) { $version = [string]$vm.Version }
$vtpm = $false
if ([int]$vm.Generation -ge 2) { $vtpm = [bool](Get-VMSecurity -VM $vm).TpmEnabled }
[pscustomobject]@{
  generation = [int]$vm.Generation
  configurationVersion = $version
  vtpm = $vtpm
  configFiles = $configFiles
  attachments = $attachments
} | ConvertTo-Json -Compress -Depth 8
`

// buildCaptureCheckpointScript reads the upload set of checkpoint checkpointID
// of VM vmID: the drives come from the checkpoint object (Get-VMHardDiskDrive
// -VMSnapshot), never from the live VM, whose drives now point at the new
// differencing disks; each drive's chain is walked through Get-VHD
// ParentPath. The configuration file comes from CIM: the checkpoint's
// ConfigurationDataRoot (the VM's folder) joined with its ConfigurationFile
// (relative, e.g. Snapshots\<ID>.vmcx, lab 2026-12-04); the .vmgs and .VMRS
// beside it with the same stem are included when they exist.
func buildCaptureCheckpointScript(vmID, checkpointID string) (string, error) {
	if err := requireVMID(vmID); err != nil {
		return "", err
	}
	if err := requireCheckpointID(checkpointID); err != nil {
		return "", err
	}
	return lifecycleScript(vmID,
		fmt.Sprintf("$cpId = %s\n", psQuote(strings.ToLower(checkpointID))),
		psCaptureCheckpointBody,
	), nil
}

type capturedCheckpointJSON struct {
	Generation           int             `json:"generation"`
	ConfigurationVersion string          `json:"configurationVersion"`
	VTPM                 bool            `json:"vtpm"`
	ConfigFiles          json.RawMessage `json:"configFiles"`
	Attachments          json.RawMessage `json:"attachments"`
}

type capturedAttachmentJSON struct {
	ControllerType     string          `json:"controllerType"`
	ControllerNumber   int             `json:"controllerNumber"`
	ControllerLocation int             `json:"controllerLocation"`
	Path               string          `json:"path"`
	Chain              json.RawMessage `json:"chain"`
}

type capturedVHDJSON struct {
	Path      string `json:"path"`
	VHDFormat string `json:"vhdFormat"`
	VHDType   string `json:"vhdType"`
	FileSize  int64  `json:"fileSize"`
	Size      int64  `json:"size"`
}

var windowsAbsPathPattern = regexp.MustCompile(`^(?:[A-Za-z]:\\|\\\\[^\\]+\\[^\\]+)`)

// isWindowsAbsPath reports whether p is an absolute Windows path (drive or
// UNC), whatever OS this runs on.
func isWindowsAbsPath(p string) bool { return windowsAbsPathPattern.MatchString(p) }

func parseCapturedCheckpoint(out string) (CapturedCheckpoint, error) {
	line, err := lastJSONObjectLine(out, "capture backup checkpoint")
	if err != nil {
		return CapturedCheckpoint{}, err
	}
	var raw capturedCheckpointJSON
	if err := json.Unmarshal(line, &raw); err != nil {
		return CapturedCheckpoint{}, fmt.Errorf("parse checkpoint capture: %w", err)
	}
	c := CapturedCheckpoint{
		Chains:               map[string][]CapturedVHD{},
		Generation:           raw.Generation,
		ConfigurationVersion: raw.ConfigurationVersion,
		VTPM:                 raw.VTPM,
	}

	cfg, err := psJSONStrings(raw.ConfigFiles)
	if err != nil {
		return CapturedCheckpoint{}, fmt.Errorf("parse checkpoint configuration files: %w", err)
	}
	if len(cfg) == 0 {
		return CapturedCheckpoint{}, errors.New("checkpoint capture reported no configuration file")
	}
	vmcx := cfg[0]
	if !isWindowsAbsPath(vmcx) || !strings.EqualFold(windowsExt(vmcx), ".vmcx") {
		return CapturedCheckpoint{}, fmt.Errorf("checkpoint configuration file %q is not an absolute .vmcx path", vmcx)
	}
	stem := strings.ToLower(vmcx[:len(vmcx)-len(".vmcx")])
	for _, f := range cfg[1:] {
		ext := strings.ToLower(windowsExt(f))
		if (ext != ".vmgs" && ext != ".vmrs") || strings.ToLower(f[:len(f)-len(ext)]) != stem {
			return CapturedCheckpoint{}, fmt.Errorf("unexpected checkpoint configuration file %q beside %q", f, vmcx)
		}
	}
	c.ConfigFiles = cfg

	atts, err := psJSONList(raw.Attachments)
	if err != nil {
		return CapturedCheckpoint{}, fmt.Errorf("parse checkpoint drives: %w", err)
	}
	if len(atts) == 0 {
		return CapturedCheckpoint{}, errors.New("checkpoint capture reported no virtual hard disk")
	}
	for _, item := range atts {
		var a capturedAttachmentJSON
		if err := json.Unmarshal(item, &a); err != nil {
			return CapturedCheckpoint{}, fmt.Errorf("parse checkpoint drive: %w", err)
		}
		if strings.TrimSpace(a.ControllerType) == "" || a.ControllerNumber < 0 || a.ControllerLocation < 0 {
			return CapturedCheckpoint{}, fmt.Errorf("checkpoint drive %q has an invalid controller slot (%q %d:%d)", a.Path, a.ControllerType, a.ControllerNumber, a.ControllerLocation)
		}
		if !isWindowsAbsPath(a.Path) {
			return CapturedCheckpoint{}, fmt.Errorf("checkpoint drive path %q is not absolute", a.Path)
		}
		for _, seen := range c.Attachments {
			if strings.EqualFold(seen.Path, a.Path) {
				return CapturedCheckpoint{}, fmt.Errorf("checkpoint drive %q is attached twice", a.Path)
			}
		}
		files, err := psJSONList(a.Chain)
		if err != nil {
			return CapturedCheckpoint{}, fmt.Errorf("parse chain of %s: %w", a.Path, err)
		}
		var chain []CapturedVHD
		for _, f := range files {
			var v capturedVHDJSON
			if err := json.Unmarshal(f, &v); err != nil {
				return CapturedCheckpoint{}, fmt.Errorf("parse chain of %s: %w", a.Path, err)
			}
			if !isWindowsAbsPath(v.Path) || v.FileSize < 0 || v.Size < 0 {
				return CapturedCheckpoint{}, fmt.Errorf("chain of %s has an invalid file %q (fileSize %d, size %d)", a.Path, v.Path, v.FileSize, v.Size)
			}
			chain = append(chain, CapturedVHD(v))
		}
		if len(chain) == 0 {
			return CapturedCheckpoint{}, fmt.Errorf("checkpoint drive %s has an empty chain", a.Path)
		}
		if !strings.EqualFold(chain[0].Path, a.Path) {
			return CapturedCheckpoint{}, fmt.Errorf("chain of checkpoint drive %s starts at %s", a.Path, chain[0].Path)
		}
		c.Attachments = append(c.Attachments, CapturedAttachment{
			ControllerType: a.ControllerType, ControllerNumber: a.ControllerNumber, ControllerLocation: a.ControllerLocation, Path: a.Path,
		})
		c.Chains[a.Path] = chain
	}
	return c, nil
}

// windowsExt is the extension of the last element of a Windows path.
func windowsExt(p string) string {
	base := p[strings.LastIndexAny(p, `\/`)+1:]
	if i := strings.LastIndex(base, "."); i >= 0 {
		return base[i:]
	}
	return ""
}

// CheckpointDeletion is the delete script's outcome: exactly one of Deleted
// (Remove-VMSnapshot ran; its merge may still be running) and Absent (no such
// checkpoint on the VM, or no such VM: already gone).
type CheckpointDeletion struct {
	Deleted bool
	Absent  bool
}

// psRoundTripUTC formats a time as .NET's round-trip ("o") form of a UTC
// DateTime, which [DateTime]::Parse reads back exactly, whatever the host's
// culture, with InvariantCulture and RoundtripKind.
const psRoundTripUTC = "2006-01-02T15:04:05.0000000Z"

// buildDeleteBackupCheckpointScript removes checkpoint checkpointID of VM vmID,
// by id only: it is looked up among the VM's checkpoints by id and fetched
// with Get-VMSnapshot -Id. A journal entry is never enough by itself: the
// checkpoint is removed only when its VMId is vmID, its name is exactly
// expectedName (-ceq) and its creation time (UTC) is not before notBefore.
// Otherwise the script reports which of "vm", "name" or "creationTime" did
// not match, and deletes nothing; a checkpoint with the id that is on another
// VM is a "vm" mismatch, not absent. Only that checkpoint is removed (never
// -IncludeAllChildSnapshots: a checkpoint an operator took after ours keeps
// its own state).
func buildDeleteBackupCheckpointScript(vmID, checkpointID, expectedName string, notBefore time.Time) (string, error) {
	if err := requireVMID(vmID); err != nil {
		return "", err
	}
	if err := requireCheckpointID(checkpointID); err != nil {
		return "", err
	}
	if err := requireBackupCheckpointName(expectedName); err != nil {
		return "", err
	}
	if notBefore.IsZero() {
		return "", errors.New("no lower bound on the checkpoint's creation time; refusing to delete")
	}
	return lifecycleScript(vmID,
		fmt.Sprintf("$cpId = %s\n", psQuote(strings.ToLower(checkpointID))),
		fmt.Sprintf("$expectedName = %s\n", psQuote(expectedName)),
		fmt.Sprintf("$notBefore = [DateTime]::Parse(%s, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind)\n",
			psQuote(notBefore.UTC().Format(psRoundTripUTC))),
		psVMOrReport("deleted = $false; absent = $true; vmFound = $false"),
		`if (@(Get-VMSnapshot -VM $vm | Where-Object { $_.Id.Guid -eq $cpId }).Count -eq 0) {
  $elsewhere = @()
  try { $elsewhere = @(Get-VMSnapshot -Id $cpId -ErrorAction SilentlyContinue) } catch { $elsewhere = @() }
  if ($elsewhere.Count -gt 0) { [pscustomobject]@{ deleted = $false; absent = $false; vmFound = $true; mismatch = 'vm' } | ConvertTo-Json -Compress; return }
  [pscustomobject]@{ deleted = $false; absent = $true; vmFound = $true } | ConvertTo-Json -Compress; return
}
$cp = @(Get-VMSnapshot -Id $cpId)
if ($cp.Count -ne 1) { throw ("found {0} checkpoints with id {1}" -f $cp.Count, $cpId) }
$cp = $cp[0]
$mismatch = $null
if ([string]$cp.VMId.Guid -ne $vmId) { $mismatch = 'vm' } elseif (-not ([string]$cp.Name -ceq $expectedName)) { $mismatch = 'name' } elseif (-not ($cp.CreationTime.ToUniversalTime() -ge $notBefore)) { $mismatch = 'creationTime' }
if ($null -ne $mismatch) { [pscustomobject]@{ deleted = $false; absent = $false; vmFound = $true; mismatch = $mismatch } | ConvertTo-Json -Compress; return }
Remove-VMSnapshot -VMSnapshot $cp -Confirm:$false
[pscustomobject]@{ deleted = $true; absent = $false; vmFound = $true } | ConvertTo-Json -Compress
`), nil
}

// ErrCheckpointNotOurs: the checkpoint with the journaled id is not the one
// the journal describes (another VM's, another name, or created before the
// intent), so it was not deleted. *CheckpointNotOursError wraps it.
var ErrCheckpointNotOurs = errors.New("hyperv: the checkpoint is not the one this helper created")

// CheckpointNotOursError is the delete script's refusal; Mismatch is "vm",
// "name" or "creationTime".
type CheckpointNotOursError struct{ Mismatch string }

func (e *CheckpointNotOursError) Error() string {
	return fmt.Sprintf("%s (%s), so it was not deleted", ErrCheckpointNotOurs.Error(), e.Reason())
}

func (e *CheckpointNotOursError) Unwrap() error { return ErrCheckpointNotOurs }

// Reason says, in a few words, what did not match.
func (e *CheckpointNotOursError) Reason() string {
	switch e.Mismatch {
	case "vm":
		return "Hyper-V reports the checkpoint with the journaled id on another VM"
	case "name":
		return "Hyper-V reports another name for the checkpoint with the journaled id"
	case "creationTime":
		return "Hyper-V reports the checkpoint with the journaled id was created before this helper set out to create it"
	}
	return "it does not match the journal"
}

// checkpointDeleteMismatches are the delete script's mismatch reasons.
var checkpointDeleteMismatches = map[string]bool{"vm": true, "name": true, "creationTime": true}

type checkpointDeletionJSON struct {
	Deleted  bool   `json:"deleted"`
	Absent   bool   `json:"absent"`
	Mismatch string `json:"mismatch"`
}

func parseCheckpointDeletion(out string) (CheckpointDeletion, error) {
	line, err := lastJSONObjectLine(out, "delete backup checkpoint")
	if err != nil {
		return CheckpointDeletion{}, err
	}
	var raw checkpointDeletionJSON
	if err := json.Unmarshal(line, &raw); err != nil {
		return CheckpointDeletion{}, fmt.Errorf("parse delete backup checkpoint report: %w", err)
	}
	if raw.Mismatch != "" {
		if raw.Deleted || raw.Absent || !checkpointDeleteMismatches[raw.Mismatch] {
			return CheckpointDeletion{}, fmt.Errorf("delete backup checkpoint reported an inconsistent mismatch: %s", line)
		}
		return CheckpointDeletion{}, &CheckpointNotOursError{Mismatch: raw.Mismatch}
	}
	if raw.Deleted == raw.Absent {
		return CheckpointDeletion{}, fmt.Errorf("delete backup checkpoint reported neither deleted nor absent: %s", line)
	}
	return CheckpointDeletion{Deleted: raw.Deleted, Absent: raw.Absent}, nil
}

// CheckpointMergeStatus is whether the merge a delete started is still
// running.
type CheckpointMergeStatus struct {
	Merging bool
	// VMFound is false when no VM has the id: nothing is merging.
	VMFound bool
	// Status is the VM's Status text, e.g. "Merging disks (40 %)".
	Status string
}

// buildMergeStatusScript reports the VM as merging while its Status reads
// like a merge OR any live drive is still one of checkpointLeafPaths (the
// differencing disks the checkpoint created, CreatedCheckpoint.LiveDiskPaths):
// the delete is over only when the drives are back off them. A ".avhdx" live
// drive by itself proves nothing: an operator's own checkpoints leave one.
func buildMergeStatusScript(vmID string, checkpointLeafPaths []string) (string, error) {
	if err := requireVMID(vmID); err != nil {
		return "", err
	}
	quoted := make([]string, 0, len(checkpointLeafPaths))
	for _, p := range checkpointLeafPaths {
		if strings.TrimSpace(p) == "" {
			return "", errors.New("empty checkpoint leaf path")
		}
		quoted = append(quoted, psQuote(p))
	}
	return lifecycleScript(vmID,
		"$leaf = @("+strings.Join(quoted, ", ")+")\n",
		psVMOrReport("merging = $false; vmFound = $false"),
		`$status = [string]$vm.Status
$live = @(Get-VMHardDiskDrive -VM $vm | ForEach-Object { [string]$_.Path } | Where-Object { $_ })
$onLeaf = @($live | Where-Object { $leaf -contains $_ })
[pscustomobject]@{ merging = [bool](($status -like '*erg*') -or ($onLeaf.Count -gt 0)); vmFound = $true; status = $status } | ConvertTo-Json -Compress
`), nil
}

type checkpointMergeStatusJSON struct {
	Merging *bool  `json:"merging"`
	VMFound *bool  `json:"vmFound"`
	Status  string `json:"status"`
}

func parseCheckpointMergeStatus(out string) (CheckpointMergeStatus, error) {
	line, err := lastJSONObjectLine(out, "checkpoint merge status")
	if err != nil {
		return CheckpointMergeStatus{}, err
	}
	var raw checkpointMergeStatusJSON
	if err := json.Unmarshal(line, &raw); err != nil {
		return CheckpointMergeStatus{}, fmt.Errorf("parse checkpoint merge status: %w", err)
	}
	if raw.Merging == nil || raw.VMFound == nil {
		return CheckpointMergeStatus{}, fmt.Errorf("checkpoint merge status is incomplete: %s", line)
	}
	return CheckpointMergeStatus{Merging: *raw.Merging, VMFound: *raw.VMFound, Status: raw.Status}, nil
}

// CheckpointTypeRestore is the outcome of putting a VM's checkpoint type back.
type CheckpointTypeRestore struct {
	// VMFound is false when no VM has the id: nothing to restore.
	VMFound bool
	// Changed is true when Set-VM ran (the type differed).
	Changed bool
	// Previous is the type the VM had before.
	Previous string
}

// buildRestoreCheckpointTypeScript sets VM vmID's checkpoint type to
// checkpointType, only when it differs. checkpointType is the VM's own
// original setting (any Hyper-V checkpoint type, Production included).
func buildRestoreCheckpointTypeScript(vmID, checkpointType string) (string, error) {
	if err := requireVMID(vmID); err != nil {
		return "", err
	}
	if !ValidRestoreCheckpointType(checkpointType) {
		return "", fmt.Errorf("invalid checkpoint type %q to restore", checkpointType)
	}
	return lifecycleScript(vmID,
		fmt.Sprintf("$want = %s\n", psQuote(checkpointType)),
		psVMOrReport("vmFound = $false; changed = $false; previous = $null"),
		`$current = [string]$vm.CheckpointType
$changed = $false
if ($current -ne $want) {
  Set-VM -VM $vm -CheckpointType $want
  $changed = $true
}
[pscustomobject]@{ vmFound = $true; changed = $changed; previous = $current } | ConvertTo-Json -Compress
`), nil
}

type checkpointTypeRestoreJSON struct {
	VMFound  *bool  `json:"vmFound"`
	Changed  *bool  `json:"changed"`
	Previous string `json:"previous"`
}

func parseCheckpointTypeRestore(out string) (CheckpointTypeRestore, error) {
	line, err := lastJSONObjectLine(out, "restore checkpoint type")
	if err != nil {
		return CheckpointTypeRestore{}, err
	}
	var raw checkpointTypeRestoreJSON
	if err := json.Unmarshal(line, &raw); err != nil {
		return CheckpointTypeRestore{}, fmt.Errorf("parse restore checkpoint type report: %w", err)
	}
	if raw.VMFound == nil || raw.Changed == nil {
		return CheckpointTypeRestore{}, fmt.Errorf("restore checkpoint type report is incomplete: %s", line)
	}
	return CheckpointTypeRestore{VMFound: *raw.VMFound, Changed: *raw.Changed, Previous: raw.Previous}, nil
}

// runUncancelled runs a step that changes the host and must not be killed
// half-way: killing the create script between Set-VM and its finally would
// leave the VM's checkpoint type changed and a checkpoint whose id nobody
// recorded. It does not start once ctx is done; once started it runs to the
// end or its timeout.
func runUncancelled(ctx context.Context, run psContextRunner, script string, timeout time.Duration) (string, error) {
	if ctx.Err() != nil {
		return "", fmt.Errorf("not started: %w", context.Cause(ctx))
	}
	return run(context.WithoutCancel(ctx), script, timeout)
}

func createBackupCheckpointWith(ctx context.Context, run psContextRunner, r CheckpointRequest) (CreatedCheckpoint, error) {
	script, err := buildCreateBackupCheckpointScript(r)
	if err != nil {
		return CreatedCheckpoint{}, err
	}
	started := ctx.Err() == nil
	out, err := runUncancelled(ctx, run, script, checkpointCreateTimeout)
	if err != nil {
		err = fmt.Errorf("create backup checkpoint %s of VM %s: %w", r.Name, r.VMID, err)
		if started && !createOutcomeReported(err) {
			err = &checkpointCreateOutcomeUnknownError{err: err}
		}
		return CreatedCheckpoint{}, err
	}
	c, err := parseCheckpointCreated(out)
	if err != nil {
		return c, err
	}
	if c.Name != r.Name {
		return c, &CheckpointCreateIncompleteError{CheckpointID: c.CheckpointID,
			Reason: fmt.Sprintf("it is named %q, not %q", c.Name, r.Name)}
	}
	return c, nil
}

func findOwnedCheckpointWith(ctx context.Context, run psContextRunner, vmID, name string) (CheckpointCandidate, error) {
	script, err := buildFindOwnedCheckpointScript(vmID, name)
	if err != nil {
		return CheckpointCandidate{}, err
	}
	out, err := run(ctx, script, checkpointQueryTimeout)
	if err != nil {
		return CheckpointCandidate{}, fmt.Errorf("look up backup checkpoint %s of VM %s: %w", name, vmID, err)
	}
	return parseCheckpointCandidate(out)
}

func captureCheckpointWith(ctx context.Context, run psContextRunner, vmID, checkpointID string) (CapturedCheckpoint, error) {
	script, err := buildCaptureCheckpointScript(vmID, checkpointID)
	if err != nil {
		return CapturedCheckpoint{}, err
	}
	out, err := run(ctx, script, checkpointCaptureTimeout)
	if err != nil {
		return CapturedCheckpoint{}, fmt.Errorf("read backup checkpoint %s of VM %s: %w", checkpointID, vmID, err)
	}
	return parseCapturedCheckpoint(out)
}

func deleteBackupCheckpointWith(ctx context.Context, run psContextRunner, vmID, checkpointID, expectedName string, notBefore time.Time) (CheckpointDeletion, error) {
	script, err := buildDeleteBackupCheckpointScript(vmID, checkpointID, expectedName, notBefore)
	if err != nil {
		return CheckpointDeletion{}, err
	}
	out, err := runUncancelled(ctx, run, script, checkpointDeleteTimeout)
	if err != nil {
		return CheckpointDeletion{}, fmt.Errorf("delete backup checkpoint %s of VM %s: %w", checkpointID, vmID, err)
	}
	return parseCheckpointDeletion(out)
}

func checkpointMergingWith(ctx context.Context, run psContextRunner, vmID string, leafPaths []string) (CheckpointMergeStatus, error) {
	script, err := buildMergeStatusScript(vmID, leafPaths)
	if err != nil {
		return CheckpointMergeStatus{}, err
	}
	out, err := run(ctx, script, checkpointQueryTimeout)
	if err != nil {
		return CheckpointMergeStatus{}, fmt.Errorf("read the checkpoint merge status of VM %s: %w", vmID, err)
	}
	return parseCheckpointMergeStatus(out)
}

func restoreCheckpointTypeWith(ctx context.Context, run psContextRunner, vmID, checkpointType string) (CheckpointTypeRestore, error) {
	script, err := buildRestoreCheckpointTypeScript(vmID, checkpointType)
	if err != nil {
		return CheckpointTypeRestore{}, err
	}
	out, err := runUncancelled(ctx, run, script, checkpointQueryTimeout)
	if err != nil {
		return CheckpointTypeRestore{}, fmt.Errorf("restore the checkpoint type of VM %s to %s: %w", vmID, checkpointType, err)
	}
	return parseCheckpointTypeRestore(out)
}
