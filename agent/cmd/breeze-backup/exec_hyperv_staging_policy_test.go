package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/hyperv"
	"github.com/breeze-rmm/agent/internal/volinfo"
)

// W03 of #13125: a backup policy can set the Hyper-V staging location. It
// arrives as stagingDir on hyperv_backup and hyperv_restore and wins over
// agent.yaml's backup_staging_dir and the W02 default. A location that fails
// the preflight is refused, never relocated.

// stubPolicyStagingState points the remembered-policy-directories file at a
// temp file, so no test writes to the real agent data directory.
func stubPolicyStagingState(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "hyperv-policy-staging-dirs.json")
	prev := hypervPolicyStagingStatePath
	t.Cleanup(func() { hypervPolicyStagingStatePath = prev })
	hypervPolicyStagingStatePath = func() string { return path }
	return path
}

// recordPolicyEnsure replaces the private-directory creator used for a
// missing policy directory with a recorder (failing with err when set).
func recordPolicyEnsure(t *testing.T, err error) *[]string {
	t.Helper()
	var calls []string
	prev := hypervEnsurePrivateDir
	t.Cleanup(func() { hypervEnsurePrivateDir = prev })
	hypervEnsurePrivateDir = func(dir string) error {
		calls = append(calls, dir)
		if err != nil {
			return err
		}
		return os.MkdirAll(dir, 0o700)
	}
	return &calls
}

// privateTempDir is an existing folder in the state preparePolicyStagingDir
// requires: private to its owner (POSIX modes stand in for the Windows DACL).
func privateTempDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func hypervPayloadWith(t *testing.T, fields map[string]any) json.RawMessage {
	t.Helper()
	payload, err := json.Marshal(fields)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	return payload
}

func policyBackupPayload(t *testing.T, stagingDir string) json.RawMessage {
	return hypervPayloadWith(t, map[string]any{"vmName": "Accounting VM", "consistencyType": "application", "stagingDir": stagingDir})
}

// spaceFor reports free bytes per directory prefix, falling back to roomy.
func spaceFor(t *testing.T, free map[string]int64) {
	t.Helper()
	prev := hypervVolumeSpace
	t.Cleanup(func() { hypervVolumeSpace = prev })
	hypervVolumeSpace = func(dir string) (volinfo.Info, error) {
		for prefix, n := range free {
			if dir == prefix || strings.HasPrefix(dir, prefix+string(filepath.Separator)) {
				return volinfo.Info{Root: prefix, Free: n, Total: 1000 * gib}, nil
			}
		}
		return volinfo.Info{Root: dir, Free: 900 * gib, Total: 1000 * gib}, nil
	}
}

func TestValidateWindowsStagingDir(t *testing.T) {
	accept := []string{`D:\Staging`, `d:\a b\c`, `E:\`, `D:\` + strings.Repeat("a", 257)}
	for _, dir := range accept {
		if err := validateWindowsStagingDir(dir); err != nil {
			t.Errorf("validateWindowsStagingDir(%q) = %v, want nil", dir, err)
		}
	}
	reject := []string{
		``, `\\server\share`, `\\?\D:\x`, `\\.\D:\x`, `D:relative`, `/var/tmp`, `C:/x`,
		`D:\a\..\b`, `D:\a\.\b`, `D:\a\..`, `D:\a|b`, `D:\a:b`, `D:\a<b`, `D:\a>b`, `D:\a"b`,
		`D:\a?b`, `D:\a*b`, `D:\` + strings.Repeat("a", 258), "D:\\a\nb", "D:\\a\x00b", `1:\x`,
	}
	for _, dir := range reject {
		if err := validateWindowsStagingDir(dir); err == nil {
			t.Errorf("validateWindowsStagingDir(%q) = nil, want an error", dir)
		}
	}
}

func TestHypervStagingSourceRemedies(t *testing.T) {
	policy := hypervStagingSourcePolicy.remedy()
	if !strings.Contains(policy.space, "Staging location on this device's backup policy") || strings.Contains(policy.space, "agent.yaml") {
		t.Fatalf("policy remedy %q must name only the policy setting", policy.space)
	}
	for _, src := range []hypervStagingSource{hypervStagingSourceAgentYAML, hypervStagingSourceDefault} {
		r := src.remedy()
		if !strings.Contains(r.space, "Staging location on this device's backup policy") || !strings.Contains(r.space, "backup_staging_dir in agent.yaml") {
			t.Fatalf("%s remedy %q must name the policy setting and agent.yaml", src, r.space)
		}
		if !strings.Contains(r.otherVolume, "backup_staging_dir in agent.yaml") {
			t.Fatalf("%s other-volume remedy %q must name agent.yaml", src, r.otherVolume)
		}
	}
}

func TestExecHypervBackup_PolicyStagingDirWinsOverAgentYAML(t *testing.T) {
	stubPolicyStagingState(t)
	mgr, _, agentYAML := newStagedManager(t)
	var exportPath string
	stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(500*gib), nil,
		func(ctx context.Context, vmName, path, consistency string) (*hyperv.BackupResult, error) {
			exportPath = path
			return fakeExport(false)(ctx, vmName, path, consistency)
		})
	policy := privateTempDir(t)
	ensured := recordPolicyEnsure(t, nil)

	result := execHypervBackup(context.Background(), policyBackupPayload(t, policy), mgr)

	if !result.Success {
		t.Fatalf("backup failed: %s", result.Stderr)
	}
	if filepath.Dir(exportPath) != policy {
		t.Fatalf("exported into %q, want under the policy dir %q (not agent.yaml's %q)", exportPath, policy, agentYAML)
	}
	if len(*ensured) != 0 {
		t.Fatalf("an existing policy dir must be used as is, never re-permissioned: ensure calls %v", *ensured)
	}
	meta, _ := decodeHypervBackupResult(t, result.Stdout)["metadata"].(map[string]any)
	if meta["stagingDir"] != policy || meta["stagingSource"] != "policy" {
		t.Fatalf("metadata stagingDir=%v stagingSource=%v, want %s / policy", meta["stagingDir"], meta["stagingSource"], policy)
	}
	assertNoHypervStagingLeft(t, policy)
}

func TestExecHypervBackup_PolicyStagingDirFailingPreflightIsRefusedNotRelocated(t *testing.T) {
	stubPolicyStagingState(t)
	mgr, _, agentYAML := newStagedManager(t)
	rec := stubHypervSeams(t, nil, constFree(0), nil, fakeExport(false))
	stubStagingHost(t,
		fakeStagingVolume{name: "C", free: 900 * gib, total: 1000 * gib, system: true},
		fakeStagingVolume{name: "D", free: 900 * gib, total: 1000 * gib})
	ensured := recordEnsure(t, nil)
	stubEstimate(t, hyperv.ExportEstimate{Bytes: 40 * gib}, nil, nil)
	policy := privateTempDir(t)
	spaceFor(t, map[string]int64{policy: 5 * gib})

	result := execHypervBackup(context.Background(), policyBackupPayload(t, policy), mgr)

	if result.Success || rec.exportCalls != 0 {
		t.Fatalf("want a refusal before Export-VM, got success=%t exports=%d", result.Success, rec.exportCalls)
	}
	for _, want := range []string{"staging_volume_low: not enough free space", policy, "Staging location on this device's backup policy"} {
		if !strings.Contains(result.Stderr, want) {
			t.Fatalf("refusal %q does not mention %q", result.Stderr, want)
		}
	}
	if strings.Contains(result.Stderr, "agent.yaml") {
		t.Fatalf("a policy run's remedy must name the policy, not agent.yaml: %q", result.Stderr)
	}
	if len(*ensured) != 0 {
		t.Fatalf("a refused policy dir must never fall through to the default chooser: %v", *ensured)
	}
	assertNoHypervStagingLeft(t, agentYAML)
}

func TestExecHypervBackup_PolicyStagingDirOnMissingVolumeIsRefused(t *testing.T) {
	stubPolicyStagingState(t)
	mgr := newDefaultStagingManager(t)
	rec := stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(500*gib), nil, fakeExport(false))
	ensuredDefault := recordEnsure(t, nil)
	recordPolicyEnsure(t, errors.New("The system cannot find the path specified."))
	policy := filepath.Join(t.TempDir(), "missing-volume", "Staging")

	result := execHypervBackup(context.Background(), policyBackupPayload(t, policy), mgr)

	if result.Success || rec.exportCalls != 0 {
		t.Fatalf("want a refusal before Export-VM, got success=%t exports=%d", result.Success, rec.exportCalls)
	}
	for _, want := range []string{"cannot use the Hyper-V staging location", policy, "Staging location on this device's backup policy"} {
		if !strings.Contains(result.Stderr, want) {
			t.Fatalf("refusal %q does not mention %q", result.Stderr, want)
		}
	}
	if strings.Contains(result.Stderr, hypervStagingLowToken) {
		t.Fatalf("a directory that cannot be created is a configuration problem, not a space one: %q", result.Stderr)
	}
	if len(*ensuredDefault) != 0 {
		t.Fatalf("a refused policy dir must never fall through to the default chooser: %v", *ensuredDefault)
	}
}

func TestExecHypervBackup_PolicyStagingDirNotOnAFixedDriveIsRefused(t *testing.T) {
	stubPolicyStagingState(t)
	mgr := newDefaultStagingManager(t)
	rec := stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(500*gib), nil, fakeExport(false))
	h := stubStagingHost(t, fakeStagingVolume{name: "R", free: 900 * gib, total: 1000 * gib, notFixed: true})
	ensured := recordPolicyEnsure(t, nil)
	prev := hypervStagingRootOf
	t.Cleanup(func() { hypervStagingRootOf = prev })
	hypervStagingRootOf = func(dir string) string { return h.volumeOf(dir) }
	policy := filepath.Join(h.root("R"), "Staging")

	result := execHypervBackup(context.Background(), policyBackupPayload(t, policy), mgr)

	if result.Success || rec.exportCalls != 0 || len(*ensured) != 0 {
		t.Fatalf("want a refusal before anything is created, got success=%t exports=%d ensured=%v", result.Success, rec.exportCalls, *ensured)
	}
	for _, want := range []string{"is not on a local fixed drive", policy, "Staging location on this device's backup policy"} {
		if !strings.Contains(result.Stderr, want) {
			t.Fatalf("refusal %q does not mention %q", result.Stderr, want)
		}
	}
}

func TestExecHypervBackup_InvalidPolicyStagingDirRefused(t *testing.T) {
	stubPolicyStagingState(t)
	mgr := newDefaultStagingManager(t)
	rec := stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(500*gib), nil, fakeExport(false))
	ensured := recordPolicyEnsure(t, nil)

	result := execHypervBackup(context.Background(), policyBackupPayload(t, `relative\dir`), mgr)

	if result.Success || rec.exportCalls != 0 || len(*ensured) != 0 {
		t.Fatalf("want a refusal before anything is created, got success=%t exports=%d ensured=%v", result.Success, rec.exportCalls, *ensured)
	}
	for _, want := range []string{"invalid Hyper-V staging location", `relative\dir`, "Staging location on this device's backup policy"} {
		if !strings.Contains(result.Stderr, want) {
			t.Fatalf("refusal %q does not mention %q", result.Stderr, want)
		}
	}
}

func TestExecHypervBackup_MissingPolicyStagingDirIsCreatedPrivate(t *testing.T) {
	stubPolicyStagingState(t)
	mgr := newDefaultStagingManager(t)
	stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(500*gib), nil, fakeExport(false))
	ensured := recordPolicyEnsure(t, nil)
	policy := filepath.Join(t.TempDir(), "BreezeStaging")

	result := execHypervBackup(context.Background(), policyBackupPayload(t, policy), mgr)

	if !result.Success {
		t.Fatalf("backup failed: %s", result.Stderr)
	}
	if len(*ensured) != 1 || (*ensured)[0] != policy {
		t.Fatalf("private dir creator called with %v, want exactly [%s]", *ensured, policy)
	}
}

func TestExecHypervBackup_PolicyStagingDirThatIsALinkIsRefused(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation needs a privilege on Windows; the lab covers junctions")
	}
	stubPolicyStagingState(t)
	mgr := newDefaultStagingManager(t)
	rec := stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(500*gib), nil, fakeExport(false))
	recordPolicyEnsure(t, nil)
	target := t.TempDir()
	link := filepath.Join(t.TempDir(), "Staging")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}

	result := execHypervBackup(context.Background(), policyBackupPayload(t, link), mgr)

	if result.Success || rec.exportCalls != 0 {
		t.Fatalf("want a refusal before Export-VM, got success=%t exports=%d", result.Success, rec.exportCalls)
	}
	if !strings.Contains(result.Stderr, "is a link or reparse point") {
		t.Fatalf("refusal %q does not say the directory is a link", result.Stderr)
	}
}

// SYSTEM stages VM exports in the policy directory and sweeps it with
// recursive deletes: a folder other accounts can write to would expose the
// exported disks and let a user swap a staging dir for a junction. An existing
// folder must already be private; it is never re-permissioned.
func TestExecHypervBackup_ExistingPolicyStagingDirThatIsNotPrivateIsRefused(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX modes stand in for the Windows DACL here; the lab covers Windows")
	}
	stubPolicyStagingState(t)
	mgr := newDefaultStagingManager(t)
	rec := stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(500*gib), nil, fakeExport(false))
	ensured := recordPolicyEnsure(t, nil)
	policy := privateTempDir(t)
	if err := os.Chmod(policy, 0o777); err != nil {
		t.Fatal(err)
	}

	result := execHypervBackup(context.Background(), policyBackupPayload(t, policy), mgr)

	if result.Success || rec.exportCalls != 0 || len(*ensured) != 0 {
		t.Fatalf("want a refusal before Export-VM, got success=%t exports=%d ensured=%v", result.Success, rec.exportCalls, *ensured)
	}
	for _, want := range []string{"is not private to SYSTEM and Administrators", policy, "Staging location on this device's backup policy"} {
		if !strings.Contains(result.Stderr, want) {
			t.Fatalf("refusal %q does not mention %q", result.Stderr, want)
		}
	}
	if info, err := os.Stat(policy); err != nil || info.Mode().Perm() != 0o777 {
		t.Fatalf("the existing folder must never be re-permissioned: %v %v", info.Mode(), err)
	}
	if got := rememberedHypervPolicyStagingDirs(); len(got) != 0 {
		t.Fatalf("a refused folder must not be remembered for the SYSTEM sweep: %q", got)
	}
}

func TestHypervSweepBases_SkipsARememberedPolicyDirThatIsNotPrivate(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX modes stand in for the Windows DACL here; the lab covers Windows")
	}
	stubPolicyStagingState(t)
	stubStagingHost(t)
	hypervFixedVolumes = func() ([]string, error) { return nil, errors.New("no partitions") }
	private := privateTempDir(t)
	open := t.TempDir()
	rememberHypervPolicyStagingDir(private)
	rememberHypervPolicyStagingDir(open)
	if err := os.Chmod(open, 0o777); err != nil {
		t.Fatal(err)
	}

	bases := hypervSweepBases("")
	if !slices.Contains(bases, private) || slices.Contains(bases, open) {
		t.Fatalf("sweep bases %q: want the private remembered dir and never the open one", bases)
	}
}

func TestExecHypervBackup_PolicyStagingDirSweptBeforeRun(t *testing.T) {
	stubPolicyStagingState(t)
	mgr := newDefaultStagingManager(t)
	stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(500*gib), nil, fakeExport(false))
	recordPolicyEnsure(t, nil)
	policy := privateTempDir(t)
	stale := filepath.Join(policy, "breeze-hyperv-old")
	if err := os.MkdirAll(stale, 0o700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(stale, hypervStagingAliveMarker)
	if err := os.WriteFile(marker, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(marker, old, old); err != nil {
		t.Fatal(err)
	}

	result := execHypervBackup(context.Background(), policyBackupPayload(t, policy), mgr)

	if !result.Success {
		t.Fatalf("backup failed: %s", result.Stderr)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("stale staging dir in the policy location still there: %v", err)
	}
}

// The startup sweep knows agent.yaml and the default directories; a policy
// directory is only known at run time, so the helper remembers each one it
// used and the next startup sweeps it too (a helper killed mid-export).
func TestExecHypervBackup_PolicyStagingDirIsRememberedForTheStartupSweep(t *testing.T) {
	statePath := stubPolicyStagingState(t)
	mgr := newDefaultStagingManager(t)
	stubHypervSeams(t, func(string) (int64, error) { return 1 * gib, nil }, constFree(500*gib), nil, fakeExport(false))
	recordPolicyEnsure(t, nil)
	stubStagingHost(t)
	hypervFixedVolumes = func() ([]string, error) { return nil, errors.New("no partitions") }
	policy := privateTempDir(t)

	if result := execHypervBackup(context.Background(), policyBackupPayload(t, policy), mgr); !result.Success {
		t.Fatalf("backup failed: %s", result.Stderr)
	}
	if _, err := os.Stat(statePath); err != nil {
		t.Fatalf("policy staging dirs were not remembered: %v", err)
	}

	// A crashed run left a staging dir behind in the policy location.
	orphan := filepath.Join(policy, "breeze-hyperv-crashed")
	if err := os.MkdirAll(orphan, 0o700); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-2 * time.Hour)
	if err := os.WriteFile(filepath.Join(orphan, hypervStagingAliveMarker), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(filepath.Join(orphan, hypervStagingAliveMarker), old, old); err != nil {
		t.Fatal(err)
	}

	if bases := hypervSweepBases(""); !slices.Contains(bases, policy) {
		t.Fatalf("sweep bases %q do not include the remembered policy dir %q", bases, policy)
	}
	if n := sweepOrphanedHypervStagingAtStartup(""); n != 1 {
		t.Fatalf("startup sweep removed %d, want 1", n)
	}
	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		t.Fatalf("orphan in the policy dir survived the startup sweep: %v", err)
	}
}

func TestHypervSweepBases_SkipsARememberedPolicyDirThatIsNowALink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation needs a privilege on Windows; the lab covers junctions")
	}
	stubPolicyStagingState(t)
	stubStagingHost(t)
	hypervFixedVolumes = func() ([]string, error) { return nil, errors.New("no partitions") }
	real := privateTempDir(t)
	rememberHypervPolicyStagingDir(real)
	link := filepath.Join(t.TempDir(), "Staging")
	if err := os.Symlink(t.TempDir(), link); err != nil {
		t.Fatal(err)
	}
	rememberHypervPolicyStagingDir(link)

	bases := hypervSweepBases("")
	if !slices.Contains(bases, real) || slices.Contains(bases, link) {
		t.Fatalf("sweep bases %q: want the real remembered dir and never the link", bases)
	}
}

func TestRememberHypervPolicyStagingDir_KeepsTheMostRecentFew(t *testing.T) {
	stubPolicyStagingState(t)
	var dirs []string
	for range hypervPolicyStagingRememberMax + 3 {
		d := t.TempDir()
		dirs = append(dirs, d)
		rememberHypervPolicyStagingDir(d)
	}
	rememberHypervPolicyStagingDir(dirs[len(dirs)-1]) // repeat: no duplicate
	got := rememberedHypervPolicyStagingDirs()
	if len(got) != hypervPolicyStagingRememberMax {
		t.Fatalf("remembered %d dirs, want %d", len(got), hypervPolicyStagingRememberMax)
	}
	if slices.Contains(got, dirs[0]) || !slices.Contains(got, dirs[len(dirs)-1]) {
		t.Fatalf("remembered %q: want the oldest dropped and the newest kept", got)
	}
}

// A malformed list is set aside, not silently overwritten: the directories it
// named may hold orphans an operator wants to find.
func TestRememberHypervPolicyStagingDir_SetsAsideAMalformedList(t *testing.T) {
	statePath := stubPolicyStagingState(t)
	if err := os.WriteFile(statePath, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	dir := privateTempDir(t)
	rememberHypervPolicyStagingDir(dir)

	if got := rememberedHypervPolicyStagingDirs(); len(got) != 1 || got[0] != dir {
		t.Fatalf("remembered %q, want just %q", got, dir)
	}
	kept, err := os.ReadFile(statePath + ".corrupt")
	if err != nil || string(kept) != "{not json" {
		t.Fatalf("the malformed list was not kept aside: %q %v", kept, err)
	}
}

func TestExecHypervRestore_PolicyStagingDirUsedForDownload(t *testing.T) {
	stubPolicyStagingState(t)
	mgr, _, agentYAML := newStagedManager(t)
	uploadHypervTestSnapshot(t, mgr.GetProvider(), "hv-restore-policy", 1*gib)
	rec := stubHypervSeams(t, nil, constFree(500*gib), func() (string, error) { return t.TempDir(), nil }, nil)
	importRoot := stubImport(t, rec)
	recordPolicyEnsure(t, nil)
	policy := privateTempDir(t)

	payload := hypervPayloadWith(t, map[string]any{"snapshotId": "hv-restore-policy", "vmName": "Recovered VM", "stagingDir": policy})
	result := execHypervRestore(context.Background(), payload, mgr)

	if !result.Success {
		t.Fatalf("restore failed: %s", result.Stderr)
	}
	if !strings.HasPrefix(*importRoot, policy+string(filepath.Separator)) {
		t.Fatalf("staged at %q, want under the policy dir %q (not agent.yaml's %q)", *importRoot, policy, agentYAML)
	}
}

func TestExecHypervRestore_PolicyStagingDirFailingPreflightIsRefused(t *testing.T) {
	stubPolicyStagingState(t)
	mgr := newDefaultStagingManager(t)
	uploadHypervTestSnapshot(t, mgr.GetProvider(), "hv-restore-policy-small", 40*gib)
	rec := stubHypervSeams(t, nil, constFree(500*gib), func() (string, error) { return t.TempDir(), nil }, nil)
	stubImport(t, rec)
	recordPolicyEnsure(t, nil)
	policy := privateTempDir(t)
	spaceFor(t, map[string]int64{policy: 5 * gib})

	payload := hypervPayloadWith(t, map[string]any{"snapshotId": "hv-restore-policy-small", "stagingDir": policy})
	result := execHypervRestore(context.Background(), payload, mgr)

	if result.Success || rec.importCalls != 0 {
		t.Fatalf("want a refusal before the download, got success=%t imports=%d", result.Success, rec.importCalls)
	}
	if !strings.Contains(result.Stderr, "staging_volume_low") || !strings.Contains(result.Stderr, "Staging location on this device's backup policy") {
		t.Fatalf("refusal %q must carry the token and the policy remedy", result.Stderr)
	}
}
