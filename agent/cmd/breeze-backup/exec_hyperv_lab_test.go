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
//	BREEZE_LAB_HV_STAGING     staging base directory (agent.yaml backup_staging_dir)
//	BREEZE_LAB_HV_STORE       local storage directory the snapshot is written to
//	BREEZE_LAB_HV_EXPECT      success | staging_volume_low | stopped | vm_missing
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

// labHVStagingLeftovers lists the Hyper-V staging dirs under base.
func labHVStagingLeftovers(t *testing.T, base string) []string {
	t.Helper()
	entries, err := os.ReadDir(base)
	if err != nil {
		t.Fatalf("list staging base %s: %v", base, err)
	}
	var left []string
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), hypervStagingDirPrefix) {
			left = append(left, e.Name())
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

	if err := os.MkdirAll(stagingBase, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := securefs.EnsurePrivateDir(storeDir); err != nil {
		t.Fatal(err)
	}
	if left := labHVStagingLeftovers(t, stagingBase); len(left) > 0 {
		t.Fatalf("staging base already holds Hyper-V staging dirs before the run: %v", left)
	}
	mgr := backup.NewBackupManager(backup.BackupConfig{
		Provider:   providers.NewLocalProvider(storeDir),
		StagingDir: stagingBase,
	})

	// An on-demand run: the command id differs from the job id that
	// backup_stop names, so the stop goes through the job-id alias.
	const commandID = "lab-hv-command"
	const jobID = "lab-hv-job"
	payload, err := json.Marshal(map[string]string{
		"jobId": jobID, "vmName": vmName, "consistencyType": consistency,
	})
	if err != nil {
		t.Fatal(err)
	}
	canceller := newActiveCommandCanceller()

	t.Logf("vm=%q consistency=%s staging=%s store=%s expect=%s stopAfter=%s fill=%q fillBytes=%d fillAfter=%s",
		vmName, consistency, stagingBase, storeDir, expect, stopAfter, fillFile, fillBytes, fillAfter)
	labHVLogSpace(t, "before", stagingBase)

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
			labHVLogSpace(t, "after the filler was deleted", stagingBase)
		})
		fillDone = make(chan error, 1)
		go func() {
			time.Sleep(fillAfter)
			// A second process takes the space, as another writer on the
			// host would.
			out, err := exec.Command("fsutil", "file", "createnew", fillFile, strconv.FormatInt(fillBytes, 10)).CombinedOutput()
			t.Logf("filler at +%s: fsutil: %s", time.Since(start).Round(time.Second), strings.TrimSpace(string(out)))
			labHVLogSpace(t, "after the filler", stagingBase)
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
			labHVLogSpace(t, "at the stop", stagingBase)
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
	labHVLogSpace(t, "after", stagingBase)
	left := labHVStagingLeftovers(t, stagingBase)
	t.Logf("staging dirs left under %s: %d %v", stagingBase, len(left), left)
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
		}
		if err := json.Unmarshal([]byte(res.Stdout), &out); err != nil {
			t.Fatalf("parse result: %v", err)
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
	case "vm_missing":
		if res.Success || !strings.Contains(res.Stderr, "no VM with this name") || strings.Contains(res.Stderr, hypervStagingLowToken) {
			t.Fatalf("want a missing-VM failure without %s, got success=%t: %s", hypervStagingLowToken, res.Success, res.Stderr)
		}
	default:
		t.Fatalf("unknown BREEZE_LAB_HV_EXPECT %q", expect)
	}
}
