package hyperv

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
)

// ErrCheckpointUnsupported: the VM cannot be backed up by checkpoint (a fact
// about the VM, refused before anything is created). CheckpointRefusal's
// errors wrap it.
var ErrCheckpointUnsupported = errors.New("hyperv: VM does not support a checkpoint backup")

// hypervCheckpointUnsupportedToken starts every CheckpointRefusal message so
// the server can classify the failure.
const hypervCheckpointUnsupportedToken = "hyperv_checkpoint_unsupported"

// checkpointConfigFilesAllowance is what UniqueUploadBytes adds for the
// checkpoint's configuration files (.vmcx, .vmgs, .VMRS of a production
// checkpoint), which the probe does not measure.
const checkpointConfigFilesAllowance int64 = 64 << 20

// CheckpointProbe is what a checkpoint backup needs to know about a VM before
// it creates anything: the facts the up-front refusals read, and the current
// disks' chains and write rates the volume preflight reads.
type CheckpointProbe struct {
	VMID                 string
	Name                 string
	State                string // Get-VM State, e.g. "Running", "Off", "Saved"
	CheckpointType       string // "Disabled", "Production", "ProductionOnly", "Standard"
	ReplicationMode      string // "None", "Primary", "Replica", "ExtendedReplica"
	ConfigurationVersion string // e.g. "9.0"
	// ConfigurationFile is the realized VM's configuration file, full path
	// (".vmcx" from version 6.2; ".xml" before).
	ConfigurationFile string
	// GuestOS is the guest's OS name from the KVP exchange, "" when the
	// guest did not report one (VM off, integration services missing).
	GuestOS              string
	SnapshotFileLocation string
	Generation           int
	VTPM                 bool
	MemoryAssigned       int64
	// Checkpoints is the number of checkpoints Hyper-V lists for the VM
	// (Get-VMSnapshot). A VM with any is refused (CheckpointRefusal): the
	// backed-up configuration would name a parent checkpoint the restore
	// cannot recreate (W06 lab, Step 0).
	Checkpoints int
	// PassThroughDisks, SharedVHDX and VHDSets count current hard disk
	// drives of each unsupported kind; Disks holds only the others.
	PassThroughDisks int
	SharedVHDX       int
	VHDSets          int
	Disks            []ProbeDisk
	// WriteBytesPerSec is the average write rate per current disk, keyed by
	// ProbeDisk.Path. nil when the counter could not be read or any disk
	// could not be matched to a counter instance: the caller then uses the
	// conservative (virtual size) bound.
	WriteBytesPerSec map[string]float64
}

// ProbeDisk is one current virtual hard disk of the VM. Chain[0] is the
// current file (Path), the last element the base disk.
type ProbeDisk struct {
	Path  string
	Chain []ProbeVHD
}

// ProbeVHD is one file of a disk's parent chain.
type ProbeVHD struct {
	Path        string
	FileSize    int64 // bytes on disk
	VirtualSize int64 // the disk's maximum (virtual) size
}

// UniqueUploadBytes is the sum of FileSize over the distinct files of every
// current disk's chain (Windows paths compare case-insensitively, and two
// disks may share a base), plus an allowance for the configuration files.
func (p CheckpointProbe) UniqueUploadBytes() int64 {
	seen := make(map[string]bool)
	total := checkpointConfigFilesAllowance
	for _, d := range p.Disks {
		for _, f := range d.Chain {
			key := strings.ToLower(f.Path)
			if seen[key] {
				continue
			}
			seen[key] = true
			total += f.FileSize
		}
	}
	return total
}

// psCounterInstanceKey matches a current disk to its instance of the
// "Hyper-V Virtual Storage Device" performance counter set (the lab rule
// recorded on buildCheckpointProbeScript).
//
// Get-BreezeCounterInstanceKey derives an instance name from a file path: the
// full path lowercased, every '\' replaced by '-', spaces kept
// ("C:\VMs\Second Dir\Data.vhdx" -> "c:-vms-second dir-data.vhdx").
// Find-BreezeCounterInstance walks the disk's chain from the current file to
// the base and returns the first file whose key names an instance with valid
// samples: the instance keeps the name of the file that was current when the
// VM started, so after a checkpoint taken while it runs the live .avhdx has no
// instance of its own. No match returns $null, and the caller reports
// writeBytesPerSec null for the whole VM (the preflight then uses the
// virtual-size bound). The per-VM ".vmgs" instance never matches a disk.
const psCounterInstanceKey = `function Get-BreezeCounterInstanceKey([string]$path) {
  return $path.ToLowerInvariant().Replace('\', '-')
}
function Find-BreezeCounterInstance($disk, $counts) {
  foreach ($f in @($disk.chain)) {
    $key = Get-BreezeCounterInstanceKey ([string]$f.path)
    if ($key -and $counts.ContainsKey($key) -and $counts[$key] -gt 0) { return $key }
  }
  return $null
}
`

// psCheckpointProbeBody reports, for the VM already selected into $vm, every
// fact CheckpointProbe holds as one compressed JSON line.
//
// Windows PowerShell 5.1 quirks it guards against: collections are wrapped
// in @(...) so one element is still an array; System.Array's type data is
// removed so ConvertTo-Json never renders an array as {"value":[...],"Count":n};
// ConvertTo-Json gets an explicit -Depth (its default of 2 truncates the
// chains to strings). parseCheckpointProbe still accepts a single object
// where an array is expected, and the value/Count wrapper.
//
// Facts that must be right fail the whole probe ($ErrorActionPreference is
// Stop): the configuration file, the chains, the vTPM of a generation 2 VM.
// Facts that are only advice do not: the guest OS ("" when the KVP exchange
// is unreadable) and the write rates (null when the counter is unreadable or
// any disk has no matching instance).
const psCheckpointProbeBody = `try { Remove-TypeData System.Array -ErrorAction SilentlyContinue } catch { }
$vmId = $vm.Id.Guid
$vssd = @(Get-CimInstance -Namespace 'root\virtualization\v2' -ClassName 'Msvm_VirtualSystemSettingData' -Filter ("InstanceID='Microsoft:{0}'" -f $vmId))
if ($vssd.Count -ne 1) { throw ("found {0} realized settings for VM {1}" -f $vssd.Count, $vmId) }
$configurationFile = [System.IO.Path]::Combine([string]$vssd[0].ConfigurationDataRoot, [string]$vssd[0].ConfigurationFile)
$guestOS = ''
try {
  $cs = @(Get-CimInstance -Namespace 'root\virtualization\v2' -ClassName 'Msvm_ComputerSystem' -Filter ("Name='{0}'" -f $vmId))
  if ($cs.Count -eq 1) {
    $kvp = @(Get-CimAssociatedInstance -InputObject $cs[0] -ResultClassName 'Msvm_KvpExchangeComponent')
    $items = @{}
    foreach ($k in $kvp) {
      foreach ($item in @($k.GuestIntrinsicExchangeItems)) {
        $x = [xml][string]$item
        $n = $x.SelectSingleNode("/INSTANCE/PROPERTY[@NAME='Name']/VALUE")
        $v = $x.SelectSingleNode("/INSTANCE/PROPERTY[@NAME='Data']/VALUE")
        if ($n -and $v) { $items[[string]$n.InnerText] = [string]$v.InnerText }
      }
    }
    if ($items['OSName']) { $guestOS = [string]$items['OSName'] }
    elseif ([string]$items['OSPlatformId'] -eq '2') { $guestOS = 'Windows' }
  }
} catch { $guestOS = '' }
$vtpm = $false
if ([int]$vm.Generation -ge 2) { $vtpm = [bool](Get-VMSecurity -VM $vm).TpmEnabled }
$isVhd = { param($d) ([string]$d.Path) -match '\.a?vhd[xs]?$' }
$checkpoints = @(Get-VMSnapshot -VM $vm)
$drives = @(Get-VMHardDiskDrive -VM $vm)
$passThrough = @($drives | Where-Object { ($null -ne $_.DiskNumber) -or (([string]$_.Path) -and -not (& $isVhd $_)) })
$shared = @($drives | Where-Object { $_.SupportPersistentReservations })
$vhdSets = @($drives | Where-Object { ([string]$_.Path) -match '\.vhds$' })
$chainDrives = @($drives | Where-Object { ($null -eq $_.DiskNumber) -and (& $isVhd $_) -and -not $_.SupportPersistentReservations -and -not (([string]$_.Path) -match '\.vhds$') })
$disks = @()
foreach ($d in $chainDrives) {
  $chain = @()
  $p = [string]$d.Path
  while ($p) {
    if ($chain.Count -ge 256) { throw ("parent chain of {0} is longer than 256 files" -f [string]$d.Path) }
    $vhd = Get-VHD -Path $p
    $chain += [pscustomobject]@{ path = $p; fileSize = [int64]$vhd.FileSize; size = [int64]$vhd.Size }
    $p = [string]$vhd.ParentPath
  }
  $disks += [pscustomobject]@{ path = [string]$d.Path; chain = $chain }
}
$writeRates = $null
if ([string]$vm.State -eq 'Off') {
  $writeRates = @{}
  foreach ($d in $disks) { $writeRates[$d.path] = [double]0 }
} else {
try {
  $sum = @{}
  $cnt = @{}
  $samples = @(Get-Counter -Counter '\Hyper-V Virtual Storage Device(*)\Write Bytes/sec' -SampleInterval 5 -MaxSamples 12 -ErrorAction Stop)
  foreach ($s in $samples) {
    foreach ($c in @($s.CounterSamples)) {
      $value = [double]$c.CookedValue
      if ($c.Status -ne 0 -or [double]::IsNaN($value) -or [double]::IsInfinity($value)) { continue }
      $inst = [string]$c.InstanceName
      if (-not $sum.ContainsKey($inst)) { $sum[$inst] = [double]0; $cnt[$inst] = 0 }
      $sum[$inst] += $value
      $cnt[$inst] += 1
    }
  }
  $rates = @{}
  $matchedAll = $true
  foreach ($d in $disks) {
    $key = Find-BreezeCounterInstance $d $cnt
    if ($key) { $rates[$d.path] = $sum[$key] / $cnt[$key] } else { $matchedAll = $false }
  }
  if ($matchedAll) { $writeRates = $rates }
} catch { $writeRates = $null }
}
[pscustomobject]@{
  vmId = $vmId
  name = [string]$vm.Name
  state = [string]$vm.State
  checkpointType = [string]$vm.CheckpointType
  replicationMode = [string]$vm.ReplicationMode
  configurationVersion = [string]$vm.Version
  configurationFile = $configurationFile
  guestOS = $guestOS
  snapshotFileLocation = [string]$vm.SnapshotFileLocation
  generation = [int]$vm.Generation
  vtpm = $vtpm
  memoryAssigned = [int64]$vm.MemoryAssigned
  checkpoints = $checkpoints.Count
  passThroughDisks = $passThrough.Count
  sharedVhdx = $shared.Count
  vhdSets = $vhdSets.Count
  disks = $disks
  writeBytesPerSec = $writeRates
} | ConvertTo-Json -Compress -Depth 8`

// buildCheckpointProbeScript selects the VM named exactly vmName (never through
// Get-VM -Name, which takes wildcards) and probes it for a checkpoint backup.
// The write-rate sample takes about a minute (12 samples, 5 s apart).
//
// Lab measurement (plan Task 3 Step 0), 2026-12-04, Windows Server 2022 build
// 20348 (nested Hyper-V), a test VM with two disks under write load:
//   - A "Hyper-V Virtual Storage Device" instance is named after a disk file's
//     full path, lowercased, with every '\' replaced by '-' (spaces kept).
//     Get-Counter -ListSet shows the original case; CounterSamples.InstanceName
//     is lowercase. Each VM also has a "--?-<path>-<guid>.vmgs" instance,
//     which matches no disk and is ignored.
//   - The instance keeps the name of the file that was current when the VM
//     started: after a checkpoint taken while the VM runs, the drive switches
//     to the new .avhdx but the instance keeps the pre-checkpoint file's name.
//     Hence the chain walk in psCounterInstanceKey.
//   - ProductionOnly on an Off VM succeeds with IsSaved = False.
//   - Checkpoint-VM returns in 0.5 to 0.8 s; the live drives switch to the
//     new .avhdx 0.7 to 4.7 s later (Running and Off), within the 500 ms
//     poll / 60 s limit.
func buildCheckpointProbeScript(vmName string) (string, error) {
	if strings.TrimSpace(vmName) == "" {
		return "", fmt.Errorf("vmName is required")
	}
	var sb strings.Builder
	sb.WriteString("$ErrorActionPreference = 'Stop'\n")
	fmt.Fprintf(&sb, "$name = %s\n", psQuote(vmName))
	sb.WriteString(psEstimateSelectVM)
	sb.WriteString(psCounterInstanceKey)
	sb.WriteString(psCheckpointProbeBody)
	sb.WriteString("\n")
	return sb.String(), nil
}

// checkpointProbeJSON is the JSON the probe script prints.
type checkpointProbeJSON struct {
	VMSelection string `json:"vmSelection"`
	VMCount     int    `json:"vmCount"`

	VMID                 string             `json:"vmId"`
	Name                 string             `json:"name"`
	State                string             `json:"state"`
	CheckpointType       string             `json:"checkpointType"`
	ReplicationMode      string             `json:"replicationMode"`
	ConfigurationVersion string             `json:"configurationVersion"`
	ConfigurationFile    string             `json:"configurationFile"`
	GuestOS              string             `json:"guestOS"`
	SnapshotFileLocation string             `json:"snapshotFileLocation"`
	Generation           int                `json:"generation"`
	VTPM                 bool               `json:"vtpm"`
	MemoryAssigned       int64              `json:"memoryAssigned"`
	Checkpoints          *int               `json:"checkpoints"`
	PassThroughDisks     int                `json:"passThroughDisks"`
	SharedVHDX           int                `json:"sharedVhdx"`
	VHDSets              int                `json:"vhdSets"`
	Disks                json.RawMessage    `json:"disks"`
	WriteBytesPerSec     map[string]float64 `json:"writeBytesPerSec"`
}

type probeDiskJSON struct {
	Path  string          `json:"path"`
	Chain json.RawMessage `json:"chain"`
}

type probeVHDJSON struct {
	Path     string `json:"path"`
	FileSize int64  `json:"fileSize"`
	Size     int64  `json:"size"`
}

// psJSONList reads a JSON value ConvertTo-Json produced for a PowerShell
// collection: an array; a single object (a one-element collection unrolled);
// the Windows PowerShell 5.1 {"value":[...],"Count":n} wrapper; or null /
// absent (empty).
func psJSONList(raw json.RawMessage) ([]json.RawMessage, error) {
	t := bytes.TrimSpace(raw)
	if len(t) == 0 || string(t) == "null" {
		return nil, nil
	}
	switch t[0] {
	case '[':
		var list []json.RawMessage
		if err := json.Unmarshal(t, &list); err != nil {
			return nil, err
		}
		return list, nil
	case '{':
		var keys map[string]json.RawMessage
		if err := json.Unmarshal(t, &keys); err != nil {
			return nil, err
		}
		value, hasValue := keys["value"]
		_, hasCount := keys["Count"]
		if hasValue && hasCount && len(keys) == 2 {
			return psJSONList(value)
		}
		return []json.RawMessage{t}, nil
	default:
		return nil, fmt.Errorf("expected a JSON array or object, got %.40s", t)
	}
}

// vmSelectionError turns the vmSelection marker of psEstimateSelectVM into the
// same customer-facing errors as parseExportEstimate.
func vmSelectionError(selection string, count int) error {
	switch selection {
	case "not_found":
		return &estimateError{kind: ErrVMNotFound,
			msg: "no VM with this name exists on this host (if it was renamed, update the backup to its new name)"}
	case "ambiguous":
		return &estimateError{kind: ErrVMAmbiguous,
			msg: fmt.Sprintf("%d VMs on this host have this name; give each one a unique name in Hyper-V Manager", count)}
	default:
		return fmt.Errorf("checkpoint probe reported an unknown VM selection %q", selection)
	}
}

// parseCheckpointProbe reads the probe's output. runPSContext returns stdout
// and stderr combined, so a stray warning line can precede the JSON: the LAST
// line that looks like a JSON object is the result.
func parseCheckpointProbe(out string) (CheckpointProbe, error) {
	lines := strings.Split(strings.TrimSpace(out), "\n")
	for _, l := range slices.Backward(lines) {
		line := strings.TrimSpace(l)
		if !strings.HasPrefix(line, "{") {
			continue
		}
		var raw checkpointProbeJSON
		if err := json.Unmarshal([]byte(line), &raw); err != nil {
			return CheckpointProbe{}, fmt.Errorf("parse checkpoint probe: %w", err)
		}
		if raw.VMSelection != "" {
			return CheckpointProbe{}, vmSelectionError(raw.VMSelection, raw.VMCount)
		}
		return checkpointProbeFromJSON(raw)
	}
	return CheckpointProbe{}, fmt.Errorf("checkpoint probe produced no JSON: %q", strings.TrimSpace(out))
}

func checkpointProbeFromJSON(raw checkpointProbeJSON) (CheckpointProbe, error) {
	if !validVMID(raw.VMID) {
		return CheckpointProbe{}, fmt.Errorf("checkpoint probe reported an invalid VM id %q", raw.VMID)
	}
	for field, v := range map[string]string{
		"state": raw.State, "checkpointType": raw.CheckpointType,
		"replicationMode": raw.ReplicationMode, "configurationVersion": raw.ConfigurationVersion,
	} {
		if strings.TrimSpace(v) == "" {
			return CheckpointProbe{}, fmt.Errorf("checkpoint probe of VM %s reported no %s", raw.VMID, field)
		}
	}
	if raw.Checkpoints == nil {
		return CheckpointProbe{}, fmt.Errorf("checkpoint probe of VM %s reported no checkpoint count", raw.VMID)
	}
	if *raw.Checkpoints < 0 || raw.MemoryAssigned < 0 || raw.PassThroughDisks < 0 || raw.SharedVHDX < 0 || raw.VHDSets < 0 {
		return CheckpointProbe{}, fmt.Errorf("checkpoint probe of VM %s reported a negative count or size", raw.VMID)
	}
	p := CheckpointProbe{
		VMID: raw.VMID, Name: raw.Name, State: raw.State, CheckpointType: raw.CheckpointType,
		ReplicationMode: raw.ReplicationMode, ConfigurationVersion: raw.ConfigurationVersion,
		ConfigurationFile: raw.ConfigurationFile, GuestOS: raw.GuestOS,
		SnapshotFileLocation: raw.SnapshotFileLocation, Generation: raw.Generation, VTPM: raw.VTPM,
		MemoryAssigned: raw.MemoryAssigned, Checkpoints: *raw.Checkpoints, PassThroughDisks: raw.PassThroughDisks,
		SharedVHDX: raw.SharedVHDX, VHDSets: raw.VHDSets,
	}
	disks, err := parseProbeDisks(raw.Disks)
	if err != nil {
		return CheckpointProbe{}, fmt.Errorf("checkpoint probe of VM %s: %w", raw.VMID, err)
	}
	p.Disks = disks
	if raw.WriteBytesPerSec != nil {
		for path, rate := range raw.WriteBytesPerSec {
			if rate < 0 || math.IsNaN(rate) || math.IsInf(rate, 0) {
				return CheckpointProbe{}, fmt.Errorf("checkpoint probe of VM %s reported write rate %v for %s", raw.VMID, rate, path)
			}
		}
		// The rates are used only when every current disk has one; a
		// partial map would understate the growth of the unmatched disks.
		complete := true
		for _, d := range disks {
			if _, ok := raw.WriteBytesPerSec[d.Path]; !ok {
				complete = false
				break
			}
		}
		if complete {
			p.WriteBytesPerSec = raw.WriteBytesPerSec
		}
	}
	return p, nil
}

func parseProbeDisks(raw json.RawMessage) ([]ProbeDisk, error) {
	items, err := psJSONList(raw)
	if err != nil {
		return nil, fmt.Errorf("parse disks: %w", err)
	}
	var disks []ProbeDisk
	for _, item := range items {
		var d probeDiskJSON
		if err := json.Unmarshal(item, &d); err != nil {
			return nil, fmt.Errorf("parse disk: %w", err)
		}
		if strings.TrimSpace(d.Path) == "" {
			return nil, fmt.Errorf("a disk has no path")
		}
		files, err := psJSONList(d.Chain)
		if err != nil {
			return nil, fmt.Errorf("parse chain of %s: %w", d.Path, err)
		}
		disk := ProbeDisk{Path: d.Path}
		for _, f := range files {
			var v probeVHDJSON
			if err := json.Unmarshal(f, &v); err != nil {
				return nil, fmt.Errorf("parse chain of %s: %w", d.Path, err)
			}
			if strings.TrimSpace(v.Path) == "" || v.FileSize < 0 || v.Size < 0 {
				return nil, fmt.Errorf("chain of %s has an invalid file %q (fileSize %d, size %d)", d.Path, v.Path, v.FileSize, v.Size)
			}
			disk.Chain = append(disk.Chain, ProbeVHD{Path: v.Path, FileSize: v.FileSize, VirtualSize: v.Size})
		}
		if len(disk.Chain) == 0 {
			return nil, fmt.Errorf("disk %s has an empty chain", d.Path)
		}
		if !strings.EqualFold(disk.Chain[0].Path, disk.Path) {
			return nil, fmt.Errorf("chain of disk %s starts at %s", d.Path, disk.Chain[0].Path)
		}
		disks = append(disks, disk)
	}
	return disks, nil
}

// checkpointUnsupportedError is a CheckpointRefusal: its message is exactly the
// customer-facing copy, and it wraps ErrCheckpointUnsupported.
type checkpointUnsupportedError struct{ msg string }

func (e *checkpointUnsupportedError) Error() string { return e.msg }
func (e *checkpointUnsupportedError) Unwrap() error { return ErrCheckpointUnsupported }

func refuseCheckpoint(format string, args ...any) error {
	return &checkpointUnsupportedError{msg: hypervCheckpointUnsupportedToken + ": " + fmt.Sprintf(format, args...)}
}

// CheckpointRefusal returns why a checkpoint backup of the probed VM is refused
// up front, or nil when it is supported. Rules apply in this order and the
// first match wins: pass-through disks, shared virtual hard disk (shared VHDX
// or VHD Set), Hyper-V Replica, checkpoints disabled, VM state other than
// Running or Off, XML configuration (version below 6.2 or a configuration
// file that is not .vmcx), checkpoints (any listed, or a checkpoint disk
// file in a current disk's chain). The order puts what the operator cannot change by
// a VM setting first, so the message names the deepest obstacle.
func CheckpointRefusal(p CheckpointProbe) error {
	switch {
	case p.PassThroughDisks > 0:
		return refuseCheckpoint("VM %q has %d pass-through disk(s), which a checkpoint cannot include. Back it up with the export method, or back up that disk's data from inside the VM.", p.Name, p.PassThroughDisks)
	case p.SharedVHDX > 0 || p.VHDSets > 0:
		return refuseCheckpoint("VM %q has a shared virtual hard disk (shared VHDX or VHD Set), which checkpoint backups do not support yet. Back it up with the export method.", p.Name)
	case !strings.EqualFold(p.ReplicationMode, "None"):
		return refuseCheckpoint("VM %q takes part in Hyper-V Replica (replication mode %s), which checkpoint backups do not support yet. Back it up with the export method.", p.Name, p.ReplicationMode)
	case strings.EqualFold(p.CheckpointType, "Disabled"):
		return refuseCheckpoint("checkpoints are disabled for VM %q. Enable production checkpoints for it in Hyper-V Manager, or back it up with the export method.", p.Name)
	case !strings.EqualFold(p.State, "Running") && !strings.EqualFold(p.State, "Off"):
		return refuseCheckpoint("VM %q is %s; a checkpoint backup needs it Running or Off. Start or shut down the VM, or back it up with the export method.", p.Name, p.State)
	case !configVersionAtLeast(p.ConfigurationVersion, 6, 2) || !strings.HasSuffix(strings.ToLower(p.ConfigurationFile), ".vmcx"):
		return refuseCheckpoint("VM %q uses configuration version %s, which stores its configuration as XML; checkpoint backups need version 6.2 or later. Upgrade its configuration version, or back it up with the export method.", p.Name, p.ConfigurationVersion)
	case p.Checkpoints > 0:
		return refuseCheckpoint("VM %q has %d checkpoint(s). A checkpoint backup of a VM that has its own checkpoints could not be restored, so none was taken. Delete the VM's checkpoints in Hyper-V Manager, or back it up with the export method.", p.Name, p.Checkpoints)
	}
	if f := checkpointDiskInChains(p.Disks); f != "" {
		return refuseCheckpoint("VM %q runs on the checkpoint disk file %q although Hyper-V lists no checkpoint for it (a hidden checkpoint of another backup product, or a merge that has not finished). A checkpoint backup of it could not be restored, so none was taken. Let the merge finish or remove the other product's checkpoint, or back it up with the export method.", p.Name, f)
	}
	return nil
}

// configVersionAtLeast compares a Hyper-V configuration version ("major.minor",
// e.g. "5.0", "9.0", "10.0", "254.0") numerically. A version that does not
// parse is never "at least" anything: the caller refuses it.
func configVersionAtLeast(v string, major, minor int) bool {
	majStr, minStr, hasMinor := strings.Cut(strings.TrimSpace(v), ".")
	maj, err := strconv.Atoi(majStr)
	if err != nil || maj < 0 {
		return false
	}
	min := 0
	if hasMinor {
		if min, err = strconv.Atoi(minStr); err != nil || min < 0 {
			return false
		}
	}
	if maj != major {
		return maj > major
	}
	return min >= minor
}

// checkpointDiskInChains returns the first file of any current disk's chain
// whose extension is a checkpoint disk's (.avhdx, .avhd), or "". Hyper-V
// names every checkpoint differencing disk that way; a VM that runs on one,
// or whose chain passes through one, has (or had) a checkpoint.
func checkpointDiskInChains(disks []ProbeDisk) string {
	for _, d := range disks {
		for _, f := range d.Chain {
			if IsCheckpointDiskName(f.Path) {
				return f.Path
			}
		}
	}
	return ""
}

// IsCheckpointDiskName reports whether a disk file name or path has a
// checkpoint differencing disk's extension (.avhdx or .avhd, any case).
func IsCheckpointDiskName(name string) bool {
	l := strings.ToLower(name)
	return strings.HasSuffix(l, ".avhdx") || strings.HasSuffix(l, ".avhd")
}
