//go:build lab && windows

package main

// Lab-only end-to-end run of a Hyper-V backup on a real Hyper-V host: real
// PowerShell, real Export-VM, real volumes. Nothing is faked: the command goes
// through executeCommand (and runTrackedHyperv) exactly as the helper runs it,
// into a local storage directory. It is excluded from every normal build and
// test run by the "lab" tag.
//
// Build on any machine and copy the binary to the host:
//
//	GOOS=windows GOARCH=amd64 go test -c -tags lab -o breeze-backup-lab.test.exe ./cmd/breeze-backup/
//
// Run it as Administrator (Hyper-V cmdlets need an elevated token):
//
//	breeze-backup-lab.test.exe -test.run TestLabHypervBackup -test.v -test.timeout 30m
//
// Everything host-specific comes from the environment:
//
//	BREEZE_LAB_HV_VM          VM name to back up (a name no VM has, for the missing-VM case)
//	BREEZE_LAB_HV_STAGING     staging base directory (agent.yaml backup_staging_dir), or
//	                          "default" for none: the helper picks a volume (#13127)
//	BREEZE_LAB_HV_EXPECT_STAGING_ROOT optional, with "default": the volume root the
//	                          helper must stage on (e.g. D:\); checked on success
//	BREEZE_LAB_HV_POLICY_STAGING optional: a staging location sent as stagingDir in
//	                          the payload, as a backup policy sets it (#13125 W03). It
//	                          wins over BREEZE_LAB_HV_STAGING; success then expects
//	                          stagingSource=policy and staging under this directory
//	BREEZE_LAB_HV_STORE       local storage directory the snapshot is written to
//	BREEZE_LAB_HV_EXPECT      success | staging_volume_low | stopped | vm_missing |
//	                          policy_refused (the policy location cannot be used: a
//	                          configuration failure without the staging_volume_low token)
//	BREEZE_LAB_HV_CONSISTENCY application (default) | crash
//	BREEZE_LAB_HV_STOP_AFTER  optional Go duration: send backup_stop for the job this long after the start
//	BREEZE_LAB_HV_FILL_FILE   optional: path of a filler file a second process (fsutil) creates
//	BREEZE_LAB_HV_FILL_BYTES  size of the filler file in bytes
//	BREEZE_LAB_HV_FILL_AFTER  Go duration after the start at which the filler is created
//
// The filler file is deleted when the test ends.
//
// TestLabHypervCheckpointBackup (the checkpoint method, #13227) runs a
// hyperv_backup {"backupMethod":"checkpoint"} through executeCommand and then
// checks, on every outcome, that no checkpoint of ours is left, every
// checkpoint that existed before is still there, the VM's checkpoint type is
// unchanged and the journal holds no entry for the VM. Run it with
// -test.run TestLabHypervCheckpointBackup. Environment:
//
//	BREEZE_LAB_HV_VM          VM name to back up (required)
//	BREEZE_LAB_HV_STORE       local storage directory the snapshot is written to (required)
//	BREEZE_LAB_HV_DATA_DIR    required: directory under which the test puts the checkpoint
//	                          state folder (hyperv-checkpoints: the journal and the per-VM
//	                          lock files; created private by the agent), so the agent's own
//	                          data dir is never touched; reuse it for
//	                          TestLabHypervCheckpointRecovery
//	BREEZE_LAB_HV_EXPECT      success | hyperv_checkpoint_unsupported |
//	                          hyperv_checkpoint_consistency | staging_volume_low | stopped |
//	                          busy | refused_leftover (required)
//	BREEZE_LAB_HV_JOB_ID      job id sent in the payload (default a fixed UUID)
//	BREEZE_LAB_HV_ALLOW_CRASH 1: payload allowCrashConsistent=true
//	BREEZE_LAB_HV_RESTORABLE  1: sets checkpointCrashConsistentRestorable for this run
//	                          only (lab only; production never assigns it)
//	BREEZE_LAB_HV_EXPECT_DISK_FILES optional comma-separated file names expected as the
//	                          manifest's disk nodes (restorePath base names), compared as
//	                          a sorted set, case-insensitive
//	BREEZE_LAB_HV_EXPECT_CONSISTENCY optional: application | crash (manifest consistencyType)
//	BREEZE_LAB_HV_STOP_AFTER  optional Go duration: send backup_stop this long after the start
//	BREEZE_LAB_HV_FILL_FILE / _BYTES / _AFTER  the filler, as for TestLabHypervBackup
//
// TestLabHypervCheckpointRecovery calls recoverCheckpointJournal against the
// journal in BREEZE_LAB_HV_DATA_DIR (left by a killed run) and reads:
//
//	BREEZE_LAB_HV_VM, BREEZE_LAB_HV_DATA_DIR (required)
//	BREEZE_LAB_HV_EXPECT_RECOVERY cleared | kept (required)
//	BREEZE_LAB_HV_EXPECT_TYPE     optional: the VM's CheckpointType must equal it afterwards
//	BREEZE_LAB_HV_PRESERVE_IDS    optional comma-separated checkpoint ids that must still
//	                              exist after recovery (an operator's own checkpoints)

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/securefs"
	"github.com/breeze-rmm/agent/internal/volinfo"
)

func labHVEnv(t *testing.T, key string) string {
	t.Helper()
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		t.Skipf("%s is not set; this test runs only on a prepared Hyper-V lab host", key)
	}
	return v
}

func labHVDuration(t *testing.T, key string) time.Duration {
	t.Helper()
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return 0
	}
	d, err := time.ParseDuration(v)
	if err != nil {
		t.Fatalf("%s=%q: %v", key, v, err)
	}
	return d
}

func labHVLogSpace(t *testing.T, label, dir string) {
	t.Helper()
	info, err := volinfo.Space(dir)
	if err != nil {
		t.Logf("%s: free space of %s cannot be read: %v", label, dir, err)
		return
	}
	t.Logf("%s: volume %s free %s of %s (%d bytes free)", label, info.Root, formatGiB(info.Free), formatGiB(info.Total), info.Free)
}

// mustLabHVCandidates lists the fixed volumes the helper would consider, and
// logs each one with its default staging dir.
func mustLabHVCandidates(t *testing.T) []hypervStagingCandidate {
	t.Helper()
	cands, err := hypervStagingCandidateVolumes()
	if err != nil {
		t.Fatalf("list fixed volumes: %v", err)
	}
	for _, c := range cands {
		t.Logf("candidate volume %s system=%t default staging dir %s", c.Root, c.System, c.Dir)
	}
	return cands
}

func labHVUnique(dirs []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, d := range dirs {
		k := strings.ToLower(filepath.Clean(d))
		if d == "" || seen[k] {
			continue
		}
		seen[k] = true
		out = append(out, d)
	}
	return out
}

// labHVLogSpaces logs free space for the volume of each dir.
func labHVLogSpaces(t *testing.T, label string, dirs []string) {
	t.Helper()
	for _, dir := range dirs {
		labHVLogSpace(t, label, dir)
	}
}

// labHVStagingLeftovers lists the Hyper-V staging dirs under the bases. A
// default staging directory that was never created is not an error.
func labHVStagingLeftovers(t *testing.T, bases []string) []string {
	t.Helper()
	var left []string
	for _, base := range bases {
		entries, err := os.ReadDir(base)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			t.Fatalf("list staging base %s: %v", base, err)
		}
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), hypervStagingDirPrefix) {
				left = append(left, filepath.Join(base, e.Name()))
			}
		}
	}
	return left
}

func TestLabHypervBackup(t *testing.T) {
	vmName := labHVEnv(t, "BREEZE_LAB_HV_VM")
	stagingBase := labHVEnv(t, "BREEZE_LAB_HV_STAGING")
	storeDir := labHVEnv(t, "BREEZE_LAB_HV_STORE")
	expect := labHVEnv(t, "BREEZE_LAB_HV_EXPECT")
	consistency := strings.TrimSpace(os.Getenv("BREEZE_LAB_HV_CONSISTENCY"))
	if consistency == "" {
		consistency = "application"
	}
	stopAfter := labHVDuration(t, "BREEZE_LAB_HV_STOP_AFTER")
	fillFile := strings.TrimSpace(os.Getenv("BREEZE_LAB_HV_FILL_FILE"))
	fillAfter := labHVDuration(t, "BREEZE_LAB_HV_FILL_AFTER")
	var fillBytes int64
	if fillFile != "" {
		var err error
		fillBytes, err = strconv.ParseInt(strings.TrimSpace(os.Getenv("BREEZE_LAB_HV_FILL_BYTES")), 10, 64)
		if err != nil || fillBytes <= 0 {
			t.Fatalf("BREEZE_LAB_HV_FILL_BYTES must be a positive byte count: %v", err)
		}
	}

	// With "default" no staging dir is configured: the helper chooses one
	// (#13127), so every place it could stage is watched.
	defaultStaging := strings.EqualFold(stagingBase, "default")
	configured := stagingBase
	watchDirs := []string{stagingBase}
	if defaultStaging {
		// TestMain hides the host's volumes from unit tests; this run is
		// about the real ones.
		prevFixed := hypervFixedVolumes
		hypervFixedVolumes = volinfo.FixedMounts
		t.Cleanup(func() { hypervFixedVolumes = prevFixed })
		configured = ""
		watchDirs = []string{os.TempDir()}
		for _, c := range mustLabHVCandidates(t) {
			watchDirs = append(watchDirs, c.Dir)
		}
		watchDirs = labHVUnique(watchDirs)
	} else if err := os.MkdirAll(stagingBase, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := securefs.EnsurePrivateDir(storeDir); err != nil {
		t.Fatal(err)
	}
	policyStaging := strings.TrimSpace(os.Getenv("BREEZE_LAB_HV_POLICY_STAGING"))
	if policyStaging != "" {
		watchDirs = labHVUnique(append(watchDirs, policyStaging))
	}
	if left := labHVStagingLeftovers(t, watchDirs); len(left) > 0 {
		t.Fatalf("staging already holds Hyper-V staging dirs before the run: %v", left)
	}
	mgr := backup.NewBackupManager(backup.BackupConfig{
		Provider:   providers.NewLocalProvider(storeDir),
		StagingDir: configured,
	})

	// An on-demand run: the command id differs from the job id that
	// backup_stop names, so the stop goes through the job-id alias.
	const commandID = "lab-hv-command"
	const jobID = "lab-hv-job"
	fields := map[string]string{"jobId": jobID, "vmName": vmName, "consistencyType": consistency}
	if policyStaging != "" {
		fields["stagingDir"] = policyStaging
	}
	payload, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	canceller := newActiveCommandCanceller()

	t.Logf("vm=%q consistency=%s staging=%s policyStaging=%q store=%s expect=%s stopAfter=%s fill=%q fillBytes=%d fillAfter=%s",
		vmName, consistency, stagingBase, policyStaging, storeDir, expect, stopAfter, fillFile, fillBytes, fillAfter)
	labHVLogSpaces(t, "before", watchDirs)

	start := time.Now()
	resCh := make(chan backupipc.BackupCommandResult, 1)
	go func() {
		resCh <- executeCommand(backupipc.BackupCommandRequest{
			CommandID: commandID, CommandType: "hyperv_backup", Payload: payload,
		}, mgr, nil, nil, canceller)
	}()

	var fillDone chan error
	if fillFile != "" {
		t.Cleanup(func() {
			if err := os.Remove(fillFile); err != nil && !os.IsNotExist(err) {
				t.Errorf("remove filler %s: %v", fillFile, err)
				return
			}
			labHVLogSpaces(t, "after the filler was deleted", watchDirs)
		})
		fillDone = make(chan error, 1)
		go func() {
			time.Sleep(fillAfter)
			// A second process takes the space, as another writer on the
			// host would.
			out, err := exec.Command("fsutil", "file", "createnew", fillFile, strconv.FormatInt(fillBytes, 10)).CombinedOutput()
			t.Logf("filler at +%s: fsutil: %s", time.Since(start).Round(time.Second), strings.TrimSpace(string(out)))
			labHVLogSpaces(t, "after the filler", watchDirs)
			fillDone <- err
		}()
	}

	var stopTimer <-chan time.Time
	if stopAfter > 0 {
		stopTimer = time.After(stopAfter)
	}
	var res backupipc.BackupCommandResult
	for done := false; !done; {
		select {
		case res = <-resCh:
			done = true
		case <-stopTimer:
			stopTimer = nil
			labHVLogSpaces(t, "at the stop", watchDirs)
			stopStart := time.Now()
			stopPayload, _ := json.Marshal(map[string]string{"jobId": jobID})
			stopRes := executeCommand(backupipc.BackupCommandRequest{
				CommandID: "lab-hv-stop", CommandType: "backup_stop", Payload: stopPayload,
			}, mgr, nil, nil, canceller)
			t.Logf("backup_stop at +%s returned after %s: success=%t stdout=%s stderr=%s",
				stopAfter, time.Since(stopStart).Round(time.Millisecond), stopRes.Success, stopRes.Stdout, stopRes.Stderr)
		}
	}
	elapsed := time.Since(start)
	if fillDone != nil {
		if err := <-fillDone; err != nil {
			t.Errorf("filler process failed: %v", err)
		}
	}

	t.Logf("result after %s: success=%t", elapsed.Round(time.Millisecond), res.Success)
	t.Logf("result stderr: %s", res.Stderr)
	t.Logf("result stdout: %s", res.Stdout)
	labHVLogSpaces(t, "after", watchDirs)
	left := labHVStagingLeftovers(t, watchDirs)
	t.Logf("staging dirs left under %v: %d %v", watchDirs, len(left), left)
	if len(left) > 0 {
		t.Errorf("the run left Hyper-V staging dirs behind: %v", left)
	}

	switch expect {
	case "success":
		if !res.Success {
			t.Fatalf("want success, got failure: %s", res.Stderr)
		}
		var out struct {
			SnapshotID    string `json:"snapshotId"`
			FilesBackedUp int    `json:"filesBackedUp"`
			BytesBackedUp int64  `json:"bytesBackedUp"`
			Warning       string `json:"warning"`
			Metadata      struct {
				StagingDir    string `json:"stagingDir"`
				StagingSource string `json:"stagingSource"`
			} `json:"metadata"`
		}
		if err := json.Unmarshal([]byte(res.Stdout), &out); err != nil {
			t.Fatalf("parse result: %v", err)
		}
		t.Logf("helper staged in %s (stagingSource=%s); warning: %q", out.Metadata.StagingDir, out.Metadata.StagingSource, out.Warning)
		wantSource := "agent_yaml"
		switch {
		case policyStaging != "":
			wantSource = "policy"
			if !strings.EqualFold(out.Metadata.StagingDir, policyStaging) {
				t.Errorf("staged in %s, want the policy location %s", out.Metadata.StagingDir, policyStaging)
			}
		case defaultStaging:
			wantSource = "default"
		}
		if out.Metadata.StagingSource != wantSource || out.Metadata.StagingDir == "" {
			t.Errorf("metadata stagingDir=%q stagingSource=%q, want a dir from %s", out.Metadata.StagingDir, out.Metadata.StagingSource, wantSource)
		}
		if root := strings.TrimSpace(os.Getenv("BREEZE_LAB_HV_EXPECT_STAGING_ROOT")); root != "" &&
			!strings.HasPrefix(strings.ToLower(out.Metadata.StagingDir), strings.ToLower(root)) {
			t.Errorf("staged in %s, want a dir on %s", out.Metadata.StagingDir, root)
		}
		manifest := filepath.Join(storeDir, "snapshots", out.SnapshotID, "manifest.json")
		if _, err := os.Stat(manifest); err != nil {
			t.Errorf("snapshot manifest missing from the store: %v", err)
		}
		t.Logf("snapshot %s: %d files, %s", out.SnapshotID, out.FilesBackedUp, formatGiB(out.BytesBackedUp))
		if out.FilesBackedUp == 0 || out.BytesBackedUp == 0 {
			t.Errorf("snapshot holds nothing: %d files, %d bytes", out.FilesBackedUp, out.BytesBackedUp)
		}
	case "staging_volume_low":
		if res.Success || !strings.Contains(res.Stderr, hypervStagingLowToken) {
			t.Fatalf("want a %s failure, got success=%t: %s", hypervStagingLowToken, res.Success, res.Stderr)
		}
	case "stopped":
		if res.Success || !strings.HasPrefix(res.Stderr, "backup stopped") || strings.Contains(res.Stderr, hypervStagingLowToken) {
			t.Fatalf("want a 'backup stopped' failure, got success=%t: %s", res.Success, res.Stderr)
		}
	case "policy_refused":
		if res.Success || !strings.Contains(res.Stderr, "Staging location on this device's backup policy") || strings.Contains(res.Stderr, hypervStagingLowToken) {
			t.Fatalf("want a policy staging location configuration failure without %s, got success=%t: %s", hypervStagingLowToken, res.Success, res.Stderr)
		}
	case "vm_missing":
		if res.Success || !strings.Contains(res.Stderr, "no VM with this name") || strings.Contains(res.Stderr, hypervStagingLowToken) {
			t.Fatalf("want a missing-VM failure without %s, got success=%t: %s", hypervStagingLowToken, res.Success, res.Stderr)
		}
	default:
		t.Fatalf("unknown BREEZE_LAB_HV_EXPECT %q", expect)
	}
}

// labHVVMState is what PowerShell reports about the VM under test.
type labHVVMState struct {
	ID          string `json:"id"`
	Type        string `json:"type"`
	Checkpoints []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"checkpoints"`
	Paths []string `json:"paths"`
}

func (s labHVVMState) checkpointIDs() map[string]string {
	m := map[string]string{}
	for _, c := range s.Checkpoints {
		m[strings.ToLower(c.ID)] = c.Name
	}
	return m
}

const labHVStateScript = `$ErrorActionPreference = 'Stop'
$vms = @(Get-VM | Where-Object { $_.Name -ceq $env:BREEZE_LAB_PS_VM })
if ($vms.Count -ne 1) { throw "expected exactly one VM named $($env:BREEZE_LAB_PS_VM), found $($vms.Count)" }
$vm = $vms[0]
$o = [ordered]@{
  id = $vm.Id.ToString().ToLower()
  type = $vm.CheckpointType.ToString()
  checkpoints = @(Get-VMSnapshot -VM $vm | ForEach-Object { [ordered]@{ id = $_.Id.ToString().ToLower(); name = $_.Name } })
  paths = @(Get-VMHardDiskDrive -VM $vm | ForEach-Object { $_.Path } | Where-Object { $_ })
}
ConvertTo-Json -InputObject $o -Depth 4 -Compress`

// labHVReadVM reads the VM's id, checkpoint type, checkpoints and live drive
// paths with the host's own Windows PowerShell.
func labHVReadVM(vmName string) (labHVVMState, error) {
	var st labHVVMState
	ps := filepath.Join(os.Getenv("SystemRoot"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	cmd := exec.Command(ps, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", labHVStateScript)
	cmd.Env = append(os.Environ(), "BREEZE_LAB_PS_VM="+vmName)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return st, fmt.Errorf("read VM state: %v: %s", err, strings.TrimSpace(stderr.String()))
	}
	if err := json.Unmarshal(bytes.TrimSpace(out), &st); err != nil {
		return st, fmt.Errorf("parse VM state %q: %w", strings.TrimSpace(string(out)), err)
	}
	return st, nil
}

func labHVMustReadVM(t *testing.T, vmName string) labHVVMState {
	t.Helper()
	st, err := labHVReadVM(vmName)
	if err != nil {
		t.Fatal(err)
	}
	return st
}

func labHVSplit(v string) []string {
	var out []string
	for _, p := range strings.Split(v, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// labHVBase is the lower-cased file name of a Windows or slash path.
func labHVBase(p string) string {
	p = strings.ReplaceAll(p, "\\", "/")
	return strings.ToLower(p[strings.LastIndex(p, "/")+1:])
}

// labHVPointJournal points the checkpoint state folder (journal, its lock,
// the per-VM lock files) at dir\hyperv-checkpoints for the test and restores
// the seam afterwards. The agent creates that folder private to SYSTEM and
// Administrators on first use and refuses it when it is not, as in
// production; dir itself may be any folder.
func labHVPointJournal(t *testing.T, dir string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	prev := hypervCheckpointStateDir
	hypervCheckpointStateDir = func() string { return filepath.Join(dir, "hyperv-checkpoints") }
	t.Cleanup(func() { hypervCheckpointStateDir = prev })
}

func labHVSortedKeys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// labHVAssertCommonInvariants checks, on every outcome, that the run left the
// VM as it found it. seenJournaled holds every checkpoint id the journal held
// at any poll during the run.
func labHVAssertCommonInvariants(t *testing.T, before, after labHVVMState, seenJournaled map[string]bool, expect string) {
	t.Helper()
	beforeIDs, afterIDs := before.checkpointIDs(), after.checkpointIDs()

	var lost []string
	for id := range beforeIDs {
		if _, ok := afterIDs[id]; !ok {
			lost = append(lost, id)
		}
	}
	t.Logf("pre-existing checkpoints: %d before, %d of them present after (missing: %v)", len(beforeIDs), len(beforeIDs)-len(lost), lost)
	if len(lost) > 0 {
		t.Errorf("pre-existing checkpoints are gone after the run: %v", lost)
	}

	var journaledLeft []string
	for id := range seenJournaled {
		if _, ok := afterIDs[id]; ok {
			journaledLeft = append(journaledLeft, id)
		}
	}
	sort.Strings(journaledLeft)
	t.Logf("checkpoint ids the journal held during the run: %v; of those still present after: %v", labHVSortedKeys(seenJournaled), journaledLeft)
	if len(journaledLeft) > 0 {
		t.Errorf("checkpoints this run journaled still exist: %v", journaledLeft)
	}

	var newOurs []string
	for id, name := range afterIDs {
		if _, ok := beforeIDs[id]; !ok && strings.HasPrefix(name, "breeze-backup-") {
			newOurs = append(newOurs, id+" ("+name+")")
		}
	}
	t.Logf("new breeze-backup- checkpoints after the run: %d %v", len(newOurs), newOurs)
	if len(newOurs) > 0 {
		t.Errorf("breeze-backup- checkpoints that did not exist before remain: %v", newOurs)
	}

	t.Logf("CheckpointType before=%s after=%s", before.Type, after.Type)
	if after.Type != before.Type {
		t.Errorf("CheckpointType is %s after the run, was %s before", after.Type, before.Type)
	}

	entry, found, err := journalGet(strings.ToLower(before.ID))
	if err != nil {
		t.Errorf("read the journal: %v", err)
		return
	}
	t.Logf("journal entry for VM %s after the run: present=%t state=%q checkpointId=%q", before.ID, found, entry.State, entry.CheckpointID)
	if expect == "refused_leftover" {
		if !found {
			t.Errorf("want the journal to still hold the VM's earlier entry, it holds none")
		}
	} else if found {
		t.Errorf("the journal still holds an entry for the VM: %+v", entry)
	}
}

func TestLabHypervCheckpointBackup(t *testing.T) {
	vmName := labHVEnv(t, "BREEZE_LAB_HV_VM")
	storeDir := labHVEnv(t, "BREEZE_LAB_HV_STORE")
	dataDir := labHVEnv(t, "BREEZE_LAB_HV_DATA_DIR")
	expect := labHVEnv(t, "BREEZE_LAB_HV_EXPECT")
	jobID := strings.TrimSpace(os.Getenv("BREEZE_LAB_HV_JOB_ID"))
	if jobID == "" {
		jobID = "6f1d2c3a-4b5e-4f60-8a71-0b2c3d4e5f60"
	}
	allowCrash := os.Getenv("BREEZE_LAB_HV_ALLOW_CRASH") == "1"
	expectFiles := labHVSplit(os.Getenv("BREEZE_LAB_HV_EXPECT_DISK_FILES"))
	expectConsistency := strings.TrimSpace(os.Getenv("BREEZE_LAB_HV_EXPECT_CONSISTENCY"))
	stopAfter := labHVDuration(t, "BREEZE_LAB_HV_STOP_AFTER")
	fillFile := strings.TrimSpace(os.Getenv("BREEZE_LAB_HV_FILL_FILE"))
	fillAfter := labHVDuration(t, "BREEZE_LAB_HV_FILL_AFTER")
	var fillBytes int64
	if fillFile != "" {
		var err error
		fillBytes, err = strconv.ParseInt(strings.TrimSpace(os.Getenv("BREEZE_LAB_HV_FILL_BYTES")), 10, 64)
		if err != nil || fillBytes <= 0 {
			t.Fatalf("BREEZE_LAB_HV_FILL_BYTES must be a positive byte count: %v", err)
		}
	}

	labHVPointJournal(t, dataDir)
	// TestMain hides the host's volumes from unit tests; this run is about
	// the real ones.
	prevFixed := hypervFixedVolumes
	hypervFixedVolumes = volinfo.FixedMounts
	t.Cleanup(func() { hypervFixedVolumes = prevFixed })
	if os.Getenv("BREEZE_LAB_HV_RESTORABLE") == "1" {
		prev := checkpointCrashConsistentRestorable
		checkpointCrashConsistentRestorable = true
		t.Cleanup(func() { checkpointCrashConsistentRestorable = prev })
	}
	if err := securefs.EnsurePrivateDir(storeDir); err != nil {
		t.Fatal(err)
	}
	provider := providers.NewLocalProvider(storeDir)
	// AgentID is required: without it the engine refuses (no attestation).
	mgr := backup.NewBackupManager(backup.BackupConfig{Provider: provider, AgentID: "lab-hv-agent"})

	before := labHVMustReadVM(t, vmName)
	t.Logf("before: vm id=%s CheckpointType=%s checkpoints=%d live drive paths=%v", before.ID, before.Type, len(before.Checkpoints), before.Paths)
	beforePaths := map[string]bool{}
	for _, p := range before.Paths {
		beforePaths[strings.ToLower(p)] = true
	}

	fields := map[string]any{"backupMethod": "checkpoint", "vmName": vmName, "jobId": jobID, "allowCrashConsistent": allowCrash}
	payload, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	canceller := newActiveCommandCanceller()
	t.Logf("vm=%q job=%s allowCrash=%t store=%s expect=%s stopAfter=%s fill=%q fillBytes=%d fillAfter=%s",
		vmName, jobID, allowCrash, storeDir, expect, stopAfter, fillFile, fillBytes, fillAfter)

	// Pollers: the journal every 500 ms (checkpoint ids, leaf paths), and the
	// live drive paths back to back (each PowerShell read takes about a second).
	var mu sync.Mutex
	seenJournaled := map[string]bool{}
	ourLive := map[string]bool{} // lower-cased base names of live AVHDX files this run created
	pollCtx, stopPoll := context.WithCancel(context.Background())
	var pollWG sync.WaitGroup
	pollWG.Add(2)
	go func() {
		defer pollWG.Done()
		tick := time.NewTicker(500 * time.Millisecond)
		defer tick.Stop()
		for {
			if entries, err := journalEntries(); err == nil {
				mu.Lock()
				for _, e := range entries {
					if e.CheckpointID != "" {
						seenJournaled[strings.ToLower(e.CheckpointID)] = true
					}
					for _, lp := range e.LeafPaths {
						if !beforePaths[strings.ToLower(lp)] {
							ourLive[labHVBase(lp)] = true
						}
					}
				}
				mu.Unlock()
			}
			select {
			case <-pollCtx.Done():
				return
			case <-tick.C:
			}
		}
	}()
	go func() {
		defer pollWG.Done()
		for pollCtx.Err() == nil {
			st, err := labHVReadVM(vmName)
			if err != nil {
				continue
			}
			mu.Lock()
			for _, p := range st.Paths {
				if strings.HasSuffix(strings.ToLower(p), ".avhdx") && !beforePaths[strings.ToLower(p)] {
					ourLive[labHVBase(p)] = true
				}
			}
			mu.Unlock()
		}
	}()

	start := time.Now()
	resCh := make(chan backupipc.BackupCommandResult, 1)
	go func() {
		resCh <- executeCommand(backupipc.BackupCommandRequest{
			CommandID: "lab-hv-checkpoint-command", CommandType: "hyperv_backup", Payload: payload,
		}, mgr, nil, nil, canceller)
	}()

	var fillDone chan error
	if fillFile != "" {
		t.Cleanup(func() {
			if err := os.Remove(fillFile); err != nil && !os.IsNotExist(err) {
				t.Errorf("remove filler %s: %v", fillFile, err)
			}
		})
		fillDone = make(chan error, 1)
		go func() {
			time.Sleep(fillAfter)
			out, err := exec.Command("fsutil", "file", "createnew", fillFile, strconv.FormatInt(fillBytes, 10)).CombinedOutput()
			t.Logf("filler at +%s: fsutil: %s", time.Since(start).Round(time.Second), strings.TrimSpace(string(out)))
			fillDone <- err
		}()
	}

	var stopTimer <-chan time.Time
	if stopAfter > 0 {
		stopTimer = time.After(stopAfter)
	}
	var res backupipc.BackupCommandResult
	for done := false; !done; {
		select {
		case res = <-resCh:
			done = true
		case <-stopTimer:
			stopTimer = nil
			stopStart := time.Now()
			stopPayload, _ := json.Marshal(map[string]string{"jobId": jobID})
			stopRes := executeCommand(backupipc.BackupCommandRequest{
				CommandID: "lab-hv-checkpoint-stop", CommandType: "backup_stop", Payload: stopPayload,
			}, mgr, nil, nil, canceller)
			t.Logf("backup_stop at +%s returned after %s: success=%t stdout=%s stderr=%s",
				stopAfter, time.Since(stopStart).Round(time.Millisecond), stopRes.Success, stopRes.Stdout, stopRes.Stderr)
		}
	}
	elapsed := time.Since(start)
	if fillDone != nil {
		if err := <-fillDone; err != nil {
			t.Errorf("filler process failed: %v", err)
		}
	}
	stopPoll()
	pollWG.Wait()

	t.Logf("result after %s: success=%t", elapsed.Round(time.Millisecond), res.Success)
	t.Logf("result stderr: %s", res.Stderr)
	t.Logf("result stdout: %s", res.Stdout)

	after := labHVMustReadVM(t, vmName)
	t.Logf("after: CheckpointType=%s checkpoints=%d live drive paths=%v", after.Type, len(after.Checkpoints), after.Paths)
	mu.Lock()
	seen := map[string]bool{}
	for id := range seenJournaled {
		seen[id] = true
	}
	live := map[string]bool{}
	for n := range ourLive {
		live[n] = true
	}
	mu.Unlock()
	labHVAssertCommonInvariants(t, before, after, seen, expect)
	t.Logf("live AVHDX base names created by this run (polled drive paths and journaled leaf paths): %v", labHVSortedKeys(live))

	switch expect {
	case "success":
		if !res.Success {
			t.Fatalf("want success, got failure: %s", res.Stderr)
		}
		labHVAssertCheckpointSuccess(t, res, provider, storeDir, expectFiles, expectConsistency, live)
	case "hyperv_checkpoint_unsupported", "hyperv_checkpoint_consistency":
		if res.Success || !strings.HasPrefix(res.Stderr, expect) {
			t.Fatalf("want a failure starting with %q, got success=%t: %s", expect, res.Success, res.Stderr)
		}
	case "staging_volume_low":
		if res.Success || !strings.Contains(res.Stderr, hypervStagingLowToken) {
			t.Fatalf("want a %s failure, got success=%t: %s", hypervStagingLowToken, res.Success, res.Stderr)
		}
	case "stopped":
		if res.Success || !strings.HasPrefix(res.Stderr, "backup stopped") {
			t.Fatalf("want a 'backup stopped' failure, got success=%t: %s", res.Success, res.Stderr)
		}
	case "busy":
		if res.Success || !strings.HasPrefix(res.Stderr, "another backup of VM") || !strings.Contains(res.Stderr, "is running on this host") {
			t.Fatalf("want the busy failure, got success=%t: %s", res.Success, res.Stderr)
		}
	case "refused_leftover":
		if res.Success || !strings.Contains(res.Stderr, "is still being cleaned up") {
			t.Fatalf("want the 'still being cleaned up' failure, got success=%t: %s", res.Success, res.Stderr)
		}
	default:
		t.Fatalf("unknown BREEZE_LAB_HV_EXPECT %q", expect)
	}
}

// labHVAssertCheckpointSuccess checks the published snapshot.
func labHVAssertCheckpointSuccess(t *testing.T, res backupipc.BackupCommandResult, provider *providers.LocalProvider, storeDir string, expectFiles []string, expectConsistency string, liveAVHDX map[string]bool) {
	t.Helper()
	var out struct {
		SnapshotID  string          `json:"snapshotId"`
		Attestation json.RawMessage `json:"attestation"`
	}
	if err := json.Unmarshal([]byte(res.Stdout), &out); err != nil {
		t.Fatalf("parse result: %v", err)
	}
	if out.SnapshotID == "" {
		t.Fatalf("result carries no snapshotId: %s", res.Stdout)
	}
	att := strings.TrimSpace(string(out.Attestation))
	t.Logf("attestation present=%t (%d bytes)", att != "" && att != "null", len(att))
	if att == "" || att == "null" {
		t.Errorf("the result carries no attestation")
	}

	tmp := t.TempDir()
	manifestLocal := filepath.Join(tmp, "manifest.json")
	if err := provider.Download("snapshots/"+out.SnapshotID+"/manifest.json", manifestLocal); err != nil {
		t.Fatalf("download the manifest from the store %s: %v", storeDir, err)
	}
	data, err := os.ReadFile(manifestLocal)
	if err != nil {
		t.Fatal(err)
	}
	var m hyperv.CheckpointManifest
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatalf("parse the manifest: %v", err)
	}
	verr := m.Validate(out.SnapshotID)
	t.Logf("manifest %s: kind=%s checkpointType=%s consistencyType=%s disks=%d files=%d size=%s Validate=%v",
		out.SnapshotID, m.BackupKind, m.CheckpointType, m.ConsistencyType, len(m.Disks), len(m.Files), formatGiB(m.Size), verr)
	if verr != nil {
		t.Errorf("manifest does not validate: %v", verr)
	}

	for i, f := range m.Files {
		dst := filepath.Join(tmp, fmt.Sprintf("obj-%d", i))
		if err := provider.Download(f.BackupPath, dst); err != nil {
			t.Errorf("files[%d] %s (%s): not in the store: %v", i, f.BackupPath, f.Role, err)
			continue
		}
		size, sum, err := labHVSizeAndSHA256(dst)
		if err != nil {
			t.Errorf("files[%d] %s: %v", i, f.BackupPath, err)
		} else {
			t.Logf("files[%d] role=%s %s: stored size=%d (manifest %d) sha256 match=%t", i, f.Role, f.BackupPath, size, f.Size, sum == f.Checksum)
			if size != f.Size || sum != f.Checksum {
				t.Errorf("files[%d] %s: stored size=%d sha256=%s, manifest size=%d sha256=%s", i, f.BackupPath, size, sum, f.Size, f.Checksum)
			}
		}
		_ = os.Remove(dst)
	}

	var names []string
	for _, d := range m.Disks {
		names = append(names, labHVBase(d.RestorePath))
	}
	sort.Strings(names)
	t.Logf("manifest disk node file names: %v", names)
	if len(expectFiles) > 0 {
		want := make([]string, 0, len(expectFiles))
		for _, n := range expectFiles {
			want = append(want, strings.ToLower(n))
		}
		sort.Strings(want)
		if strings.Join(names, "\n") != strings.Join(want, "\n") {
			t.Errorf("manifest disk node file names %v, want %v", names, want)
		}
	}
	if expectConsistency != "" && m.ConsistencyType != expectConsistency {
		t.Errorf("manifest consistencyType %q, want %q", m.ConsistencyType, expectConsistency)
	}

	// The live AVHDX our checkpoint created takes the VM's writes while the
	// checkpoint is uploaded; it must never be in the snapshot.
	var leaked []string
	for _, f := range m.Files {
		if liveAVHDX[labHVBase(f.SourcePath)] {
			leaked = append(leaked, f.SourcePath)
		}
	}
	for _, d := range m.Disks {
		if liveAVHDX[labHVBase(d.RestorePath)] {
			leaked = append(leaked, d.RestorePath)
		}
	}
	t.Logf("manifest entries whose base name is one of our live AVHDX files: %d %v", len(leaked), leaked)
	if len(leaked) > 0 {
		t.Errorf("the manifest lists the VM's live differencing disk: %v", leaked)
	}
	if len(liveAVHDX) == 0 {
		t.Logf("note: no live AVHDX of this run was observed (VM Off, or the polls missed it), so that assertion is vacuous for this run")
	}
}

func labHVSizeAndSHA256(path string) (int64, string, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, "", err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return 0, "", err
	}
	return n, hex.EncodeToString(h.Sum(nil)), nil
}

// TestLabHypervCheckpointRecovery runs the helper's start-up recovery against
// the journal a killed TestLabHypervCheckpointBackup run left behind.
func TestLabHypervCheckpointRecovery(t *testing.T) {
	vmName := labHVEnv(t, "BREEZE_LAB_HV_VM")
	dataDir := labHVEnv(t, "BREEZE_LAB_HV_DATA_DIR")
	expect := labHVEnv(t, "BREEZE_LAB_HV_EXPECT_RECOVERY")
	expectType := strings.TrimSpace(os.Getenv("BREEZE_LAB_HV_EXPECT_TYPE"))
	preserve := labHVSplit(os.Getenv("BREEZE_LAB_HV_PRESERVE_IDS"))
	if expect != "cleared" && expect != "kept" {
		t.Fatalf("BREEZE_LAB_HV_EXPECT_RECOVERY must be cleared or kept, got %q", expect)
	}
	labHVPointJournal(t, dataDir)
	prevFixed := hypervFixedVolumes
	hypervFixedVolumes = volinfo.FixedMounts
	t.Cleanup(func() { hypervFixedVolumes = prevFixed })

	before := labHVMustReadVM(t, vmName)
	entries, err := journalEntries()
	if err != nil {
		t.Fatalf("read the journal: %v", err)
	}
	named := map[string]bool{}
	for _, e := range entries {
		t.Logf("journal entry before recovery: vm=%s name=%s checkpointId=%q state=%s originalType=%q leaf=%v", e.VMID, e.CheckpointName, e.CheckpointID, e.State, e.OriginalCheckpointType, e.LeafPaths)
		if e.CheckpointID != "" {
			named[strings.ToLower(e.CheckpointID)] = true
		}
	}
	t.Logf("before recovery: CheckpointType=%s checkpoints=%d journal entries=%d", before.Type, len(before.Checkpoints), len(entries))

	ctx, cancel := context.WithTimeout(context.Background(), hypervCheckpointStartupRecoveryTimeout)
	defer cancel()
	recovered, rerr := recoverCheckpointJournal(ctx)
	t.Logf("recoverCheckpointJournal: recovered=%d err=%v", recovered, rerr)

	after := labHVMustReadVM(t, vmName)
	remaining, err := journalEntries()
	if err != nil {
		t.Fatalf("read the journal after recovery: %v", err)
	}
	afterIDs := after.checkpointIDs()
	t.Logf("after recovery: CheckpointType=%s checkpoints=%d journal entries=%d", after.Type, len(after.Checkpoints), len(remaining))

	switch expect {
	case "cleared":
		if len(remaining) != 0 {
			t.Errorf("the journal still holds %d entries: %+v", len(remaining), remaining)
		}
		left := 0
		for id := range named {
			if _, ok := afterIDs[id]; ok {
				left++
				t.Errorf("checkpoint %s named by the journal still exists", id)
			}
		}
		t.Logf("journal-named checkpoints that remain: %d of %d", left, len(named))
		if expectType != "" && after.Type != expectType {
			t.Errorf("CheckpointType is %s after recovery, want %s", after.Type, expectType)
		}
	case "kept":
		if len(remaining) == 0 {
			t.Errorf("want the journal entry kept, the journal is empty")
		}
	}
	for _, id := range preserve {
		_, ok := afterIDs[strings.ToLower(id)]
		t.Logf("preserved checkpoint %s present=%t", id, ok)
		if !ok {
			t.Errorf("checkpoint %s no longer exists after recovery", id)
		}
	}
}
