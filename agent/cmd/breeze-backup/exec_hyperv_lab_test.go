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

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup"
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
