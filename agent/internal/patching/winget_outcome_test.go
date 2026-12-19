package patching

import (
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"
)

// harnessStart is the fake clock's start.
var harnessStart = time.Date(2026, 12, 19, 9, 0, 0, 0, time.UTC)

// verifiedHarness wires a SystemWingetProvider to a scripted winget, a
// recorded sleep, a fake clock and a real snapshot store in a temp dir.
type verifiedHarness struct {
	p      *SystemWingetProvider
	seen   [][]string
	sleeps []time.Duration
	clock  time.Time
	store  *FileSnapshotStore
}

// newVerifiedHarness answers winget calls from calls in order. advance, when
// non-nil, maps a call index to how far the fake clock moves during it.
func newVerifiedHarness(t *testing.T, calls []scriptedWingetCall, advance map[int]time.Duration) *verifiedHarness {
	t.Helper()
	h := &verifiedHarness{clock: harnessStart}
	inner := scriptedWingetRunner(t, calls, &h.seen)
	run := func(name string, args []string, timeout time.Duration) (string, string, int, error) {
		i := len(h.seen)
		h.clock = h.clock.Add(advance[i])
		return inner(name, args, timeout)
	}
	h.p = NewSystemWingetProvider(`C:\winget.exe`, run)
	h.p.sleep = func(d time.Duration) { h.sleeps = append(h.sleeps, d) }
	h.p.now = func() time.Time { return h.clock }
	h.store = newTestSnapshotStore(t, t.TempDir())
	h.p.SetSnapshotStore(h.store)
	return h
}

func (h *verifiedHarness) snapshots(t *testing.T, commandID string) []OutcomeSnapshot {
	t.Helper()
	got, err := h.store.ListByCommand(commandID)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

// stubUninstallSequence answers successive registry reads from lists, the last
// one repeating.
func stubUninstallSequence(t *testing.T, lists ...[]uninstallEntry) *int {
	t.Helper()
	prev := readUninstallEntries
	n := 0
	readUninstallEntries = func() ([]uninstallEntry, error) {
		i := n
		n++
		if i >= len(lists) {
			i = len(lists) - 1
		}
		return lists[i], nil
	}
	t.Cleanup(func() { readUninstallEntries = prev })
	return &n
}

var zipKey = []uninstallEntry{{DisplayName: "7-Zip 24.09 (x64)", DisplayVersion: "24.09", KeyName: "7-Zip", View: "64"}}

func zipRequest() VerifiedInstallRequest {
	return VerifiedInstallRequest{
		CommandID:        "cmd-1",
		PackageID:        "7zip.7zip",
		ExpectedVersion:  "26.06",
		RestoreOnMissing: false,
		PatchRef:         map[string]string{"id": "p-1", "source": "third_party", "externalId": "winget:7zip.7zip", "title": "7-Zip"},
	}
}

// Synthetic install failure: the lab saw no installer failure, so this line's
// format is not captured. winget's English text is "Installer failed with
// exit code: <n>".
var installFailed1603 = scriptedWingetCall{
	stdout: "Found 7-Zip [7zip.7zip] Version 26.06\r\nStarting package install...\r\nInstaller failed with exit code: 1603\r\n",
	code:   int(int32(-1978335226)), // 0x8A150006
}

func TestClassifyOutcome(t *testing.T) {
	present := func(installed, available string) PackageRead {
		return PackageRead{State: PackagePresent, Name: "App", InstalledVersion: installed, AvailableVersion: available}
	}
	absent := PackageRead{State: PackageAbsent}
	unknown := PackageRead{State: PackageUnknown}
	cases := []struct {
		name               string
		before, after      PackageRead
		recorded, goneRegs bool
		want               string
	}{
		{"not present before", absent, present("2", ""), true, true, OutcomeUnverified},
		{"unknown before", unknown, absent, true, true, OutcomeUnverified},
		{"unknown after", present("1", "2"), unknown, true, true, OutcomeUnverified},
		{"absent after, key recorded and gone", present("1", "2"), absent, true, true, OutcomeMissing},
		{"absent after, no key recorded", present("1", "2"), absent, false, true, OutcomeUnverified},
		{"absent after, key still there", present("1", "2"), absent, true, false, OutcomeUnverified},
		{"offer moved on", present("1", "2"), present("2", ""), true, false, OutcomeUpdated},
		{"offer moved to a newer one", present("1", "2"), present("2", "3"), true, false, OutcomeUpdated},
		{"same version, same offer", present("1", "2"), present("1", "2"), true, false, OutcomeUnchanged},
		{"version changed, offer still there", present("1", "2"), present("1.5", "2"), true, false, OutcomeOther},
		{"no offer before", present("1", ""), present("1", ""), true, false, OutcomeOther},
		{"no installed version before", present("", "2"), present("", "2"), true, false, OutcomeOther},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := classifyOutcome(c.before, c.after, c.recorded, c.goneRegs); got != c.want {
				t.Fatalf("got %s, want %s", got, c.want)
			}
		})
	}
}

func TestInstallVerifiedUpdated(t *testing.T) {
	stubUninstallSequence(t, zipKey)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		wingetFixture(t, "pinned-upgrade"),
		wingetFixture(t, "after-upgrade.A"),
	}, nil)
	hookCalls := 0
	req := zipRequest()
	req.BeforeInstall = func() { hookCalls++ }

	res := h.p.InstallVerified(req)

	if res.Err != nil || res.Skipped {
		t.Fatalf("err %v skipped %v", res.Err, res.Skipped)
	}
	if res.Outcome != OutcomeUpdated || res.FromVersion != "24.09" || res.ToVersion != "26.06" ||
		res.ActedVersion != "26.06" || res.ExpectedVersion != "26.06" || res.WingetCode != "0x00000000" {
		t.Fatalf("got %+v", res)
	}
	if res.InstallerExitCode != nil || res.TimedOut || res.Restore != nil {
		t.Fatalf("unexpected fields: %+v", res)
	}
	if hookCalls != 1 {
		t.Fatalf("hook called %d times", hookCalls)
	}
	want := append(systemInstallArgs("7zip.7zip"), "--version", "26.06")
	if !reflect.DeepEqual(h.seen[1], want) {
		t.Fatalf("install argv %q, want %q", h.seen[1], want)
	}
	if res.PatchID != "7zip.7zip" || res.Provider != "winget" {
		t.Fatalf("ids: %+v", res.InstallResult)
	}
}

func TestInstallVerifiedUnchanged(t *testing.T) {
	stubUninstallSequence(t, zipKey)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		installFailed1603,
		wingetFixture(t, "upgrade-offered.A"),
	}, nil)
	res := h.p.InstallVerified(zipRequest())
	if res.Err == nil {
		t.Fatal("a failed install must carry its error")
	}
	if res.Outcome != OutcomeUnchanged || res.WingetCode != "0x8A150006" {
		t.Fatalf("got %+v", res)
	}
	if res.InstallerExitCode == nil || *res.InstallerExitCode != 1603 {
		t.Fatalf("installer exit code %v", res.InstallerExitCode)
	}
}

func TestInstallVerifiedMissingAfterThreeNegativesAndRegistryGone(t *testing.T) {
	regReads := stubUninstallSequence(t, zipKey, nil)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		installFailed1603,
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
	}, nil)
	res := h.p.InstallVerified(zipRequest())
	if res.Outcome != OutcomeMissing {
		t.Fatalf("got %+v", res)
	}
	if res.ToVersion != "" || res.FromVersion != "24.09" {
		t.Fatalf("versions: %+v", res)
	}
	if !reflect.DeepEqual(h.sleeps, []time.Duration{15 * time.Second, 45 * time.Second}) {
		t.Fatalf("sleeps %v (reads at +0, +15 s, +60 s)", h.sleeps)
	}
	if *regReads != 2 {
		t.Fatalf("registry read %d times, want before and after", *regReads)
	}
}

func TestInstallVerifiedEarlyReturnIsNotMissing(t *testing.T) {
	stubUninstallSequence(t, zipKey, nil)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		wingetFixture(t, "pinned-upgrade"),
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "after-upgrade.A"),
	}, nil)
	res := h.p.InstallVerified(zipRequest())
	if res.Outcome != OutcomeUpdated {
		t.Fatalf("got %+v", res)
	}
	if !reflect.DeepEqual(h.sleeps, []time.Duration{15 * time.Second}) {
		t.Fatalf("sleeps %v", h.sleeps)
	}
}

// A detector failure on a re-read ends the reads: unverified, never missing.
func TestInstallVerifiedDetectorErrorIsUnverified(t *testing.T) {
	stubUninstallSequence(t, zipKey, nil)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		installFailed1603,
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "source-unreachable-no-index.A"),
	}, nil)
	res := h.p.InstallVerified(zipRequest())
	if res.Outcome != OutcomeUnverified {
		t.Fatalf("got %+v", res)
	}
}

func TestInstallVerifiedRunnerErrorOnAfterReadIsUnverified(t *testing.T) {
	stubUninstallSequence(t, zipKey, nil)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		wingetFixture(t, "pinned-upgrade"),
		{err: errors.New("exec failed")},
	}, nil)
	res := h.p.InstallVerified(zipRequest())
	if res.Outcome != OutcomeUnverified {
		t.Fatalf("got %+v", res)
	}
}

// DefaultRunner kills winget at the deadline and reports the killed process's
// exit code with no error, so a timeout is recognised by the elapsed time.
func TestInstallVerifiedTimeoutStillReadsAfter(t *testing.T) {
	stubUninstallSequence(t, zipKey)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		{code: 1},
		wingetFixture(t, "upgrade-offered.A"),
	}, map[int]time.Duration{1: systemWingetInstallTimeout})
	res := h.p.InstallVerified(zipRequest())
	if !res.TimedOut || res.Err == nil {
		t.Fatalf("timedOut %v err %v", res.TimedOut, res.Err)
	}
	if len(h.seen) != 3 || res.Outcome != OutcomeUnchanged {
		t.Fatalf("after-read missing: %d calls, %+v", len(h.seen), res)
	}
}

func TestInstallVerifiedRunnerErrorOnInstallStillReadsAfter(t *testing.T) {
	stubUninstallSequence(t, zipKey)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		{err: errors.New("exec failed")},
		wingetFixture(t, "upgrade-offered.A"),
	}, nil)
	res := h.p.InstallVerified(zipRequest())
	if res.Err == nil || len(h.seen) != 3 || res.Outcome != OutcomeUnchanged || res.WingetCode != "" {
		t.Fatalf("%d calls, %+v", len(h.seen), res)
	}
}

// Plan P10: no machine-wide key recorded → the absence cannot be corroborated.
func TestInstallVerifiedNoRegistryKeyNeverMissing(t *testing.T) {
	stubUninstallSequence(t, nil)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		installFailed1603,
		wingetFixture(t, "not-installed.A"),
	}, nil)
	res := h.p.InstallVerified(zipRequest())
	if res.Outcome != OutcomeUnverified {
		t.Fatalf("got %+v", res)
	}
	if len(h.sleeps) != 0 {
		t.Fatalf("re-read although no outcome could be missing: %v", h.sleeps)
	}
}

func TestInstallVerifiedRegistryKeyStillThereIsNotMissing(t *testing.T) {
	stubUninstallSequence(t, zipKey)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		installFailed1603,
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
	}, nil)
	if res := h.p.InstallVerified(zipRequest()); res.Outcome != OutcomeUnverified {
		t.Fatalf("got %+v", res)
	}
}

func TestInstallVerifiedRegistryErrorAfterIsNotMissing(t *testing.T) {
	prev := readUninstallEntries
	n := 0
	readUninstallEntries = func() ([]uninstallEntry, error) {
		n++
		if n == 1 {
			return zipKey, nil
		}
		return nil, errors.New("access denied")
	}
	t.Cleanup(func() { readUninstallEntries = prev })
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		installFailed1603,
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
	}, nil)
	if res := h.p.InstallVerified(zipRequest()); res.Outcome != OutcomeUnverified {
		t.Fatalf("got %+v", res)
	}
}

// Review Focus 2: installed but winget cannot see it. The install runs
// (legacy arguments: nothing offered, nothing held) and the outcome is
// unverified whatever the after-read says.
func TestInstallVerifiedNotPresentBeforeNeverMissing(t *testing.T) {
	stubUninstallSequence(t, zipKey, nil)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "not-installed.A"),
		installFailed1603,
		wingetFixture(t, "not-installed.A"),
	}, nil)
	res := h.p.InstallVerified(zipRequest())
	if res.Outcome != OutcomeUnverified || res.ActedVersion != "" {
		t.Fatalf("got %+v", res)
	}
	if !reflect.DeepEqual(h.seen[1], systemInstallArgs("7zip.7zip")) {
		t.Fatalf("install argv %q", h.seen[1])
	}
}

// Review Focus 5: the version winget offers now is held → nothing runs.
func TestInstallVerifiedHeldVersionSkips(t *testing.T) {
	stubUninstallSequence(t, zipKey)
	h := newVerifiedHarness(t, []scriptedWingetCall{wingetFixture(t, "upgrade-offered.A")}, nil)
	hookCalls := 0
	req := zipRequest()
	req.HeldVersions = []string{"1.0", " 26.06 "}
	req.BeforeInstall = func() { hookCalls++ }
	res := h.p.InstallVerified(req)
	if !res.Skipped || res.SkipReason != SkipReasonVersionHeld || res.Err != nil {
		t.Fatalf("got %+v", res)
	}
	if res.Outcome != OutcomeUnverified || res.ActedVersion != "" || res.FromVersion != "24.09" || res.WingetCode != "" {
		t.Fatalf("got %+v", res)
	}
	if hookCalls != 0 || len(h.seen) != 1 {
		t.Fatalf("hook %d, winget calls %q", hookCalls, h.seen)
	}
	if snaps := h.snapshots(t, "cmd-1"); len(snaps) != 0 {
		t.Fatalf("snapshot kept after a held skip: %+v", snaps)
	}
}

func TestInstallVerifiedUnreadableOfferWithHoldSkips(t *testing.T) {
	for name, before := range map[string]string{"current": "after-upgrade.A", "not installed": "not-installed.A", "source error": "source-unreachable-no-index.A"} {
		t.Run(name, func(t *testing.T) {
			stubUninstallSequence(t, zipKey)
			h := newVerifiedHarness(t, []scriptedWingetCall{wingetFixture(t, before)}, nil)
			req := zipRequest()
			req.HeldVersions = []string{"27.0"}
			res := h.p.InstallVerified(req)
			if !res.Skipped || res.SkipReason != SkipReasonVersionUnreadable || res.Outcome != OutcomeUnverified || len(h.seen) != 1 {
				t.Fatalf("got %+v after %q", res, h.seen)
			}
		})
	}
}

func TestInstallVerifiedPinsVersionOnInstallAndRetry(t *testing.T) {
	stubUninstallSequence(t, zipKey)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		{stdout: "No applicable upgrade found.\r\n", code: 2316632107},
		wingetFixture(t, "pinned-upgrade"),
		wingetFixture(t, "after-upgrade.A"),
	}, nil)
	res := h.p.InstallVerified(zipRequest())
	if res.Outcome != OutcomeUpdated || res.WingetCode != "0x00000000" {
		t.Fatalf("got %+v", res)
	}
	if want := append(systemInstallArgs("7zip.7zip"), "--version", "26.06"); !reflect.DeepEqual(h.seen[1], want) {
		t.Fatalf("install argv %q", h.seen[1])
	}
	if want := append(systemUnscopedUpgradeArgs("7zip.7zip"), "--version", "26.06"); !reflect.DeepEqual(h.seen[2], want) {
		t.Fatalf("retry argv %q", h.seen[2])
	}
}

// Nothing offered and nothing held: today's exact argv, unpinned.
func TestInstallVerifiedNoOfferNoHoldRunsLegacyArgs(t *testing.T) {
	stubUninstallSequence(t, zipKey)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "after-upgrade.A"),
		{stdout: "No applicable upgrade found.\r\n", code: 2316632107},
		{stdout: "No applicable upgrade found.\r\n", code: 2316632107},
		wingetFixture(t, "after-upgrade.A"),
	}, nil)
	res := h.p.InstallVerified(zipRequest())
	if !reflect.DeepEqual(h.seen[1], systemInstallArgs("7zip.7zip")) || !reflect.DeepEqual(h.seen[2], systemUnscopedUpgradeArgs("7zip.7zip")) {
		t.Fatalf("argv %q", h.seen)
	}
	if !res.Skipped || res.SkipReason != SkipReasonAlreadyCurrent || res.ActedVersion != "" || res.Outcome != OutcomeOther {
		t.Fatalf("got %+v", res)
	}
}

// The installer may finish, or fail, only after the reboot; the snapshot is
// kept so verify_packages can settle it then.
func TestInstallVerifiedKeepsSnapshotWhenRebootPendingAndUnchanged(t *testing.T) {
	stubUninstallSequence(t, zipKey)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		{stdout: "Successfully installed. Restart your PC to finish installation.\r\n"},
		wingetFixture(t, "upgrade-offered.A"),
	}, nil)
	res := h.p.InstallVerified(zipRequest())
	if res.Outcome != OutcomeUnchanged || !res.RebootRequired {
		t.Fatalf("got %+v", res)
	}
	snaps := h.snapshots(t, "cmd-1")
	if len(snaps) != 1 || snaps[0].Phase != SnapshotPhaseInstalling || snaps[0].ActedVersion != "26.06" ||
		snaps[0].Before.InstalledVersion != "24.09" || len(snaps[0].Registry) != 1 || snaps[0].PatchRef["externalId"] != "winget:7zip.7zip" {
		t.Fatalf("snapshot %+v", snaps)
	}
}

func TestInstallVerifiedDeletesSnapshotWhenUpdated(t *testing.T) {
	stubUninstallSequence(t, zipKey)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		{stdout: "Successfully installed. Restart your PC to finish installation.\r\n"},
		wingetFixture(t, "after-upgrade.A"),
	}, nil)
	res := h.p.InstallVerified(zipRequest())
	if res.Outcome != OutcomeUpdated {
		t.Fatalf("got %+v", res)
	}
	if snaps := h.snapshots(t, "cmd-1"); len(snaps) != 0 {
		t.Fatalf("snapshot kept: %+v", snaps)
	}
}

// The snapshot exists on disk before the install runs.
func TestInstallVerifiedSavesSnapshotBeforeInstalling(t *testing.T) {
	stubUninstallSequence(t, zipKey)
	var h *verifiedHarness
	var atInstall []OutcomeSnapshot
	h = newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		wingetFixture(t, "pinned-upgrade"),
		wingetFixture(t, "after-upgrade.A"),
	}, nil)
	req := zipRequest()
	req.BeforeInstall = func() {}
	inner := h.p.run
	h.p.run = func(name string, args []string, timeout time.Duration) (string, string, int, error) {
		if args[0] == "install" {
			atInstall = h.snapshots(t, "cmd-1")
		}
		return inner(name, args, timeout)
	}
	h.p.InstallVerified(req)
	if len(atInstall) != 1 || atInstall[0].Phase != SnapshotPhaseInstalling || atInstall[0].ActedVersion != "26.06" {
		t.Fatalf("snapshot at install time: %+v", atInstall)
	}
}

func TestInstallVerifiedWithoutStoreStillWorks(t *testing.T) {
	stubUninstallSequence(t, zipKey)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		wingetFixture(t, "pinned-upgrade"),
		wingetFixture(t, "after-upgrade.A"),
	}, nil)
	h.p.SetSnapshotStore(nil)
	if res := h.p.InstallVerified(zipRequest()); res.Outcome != OutcomeUpdated {
		t.Fatalf("got %+v", res)
	}
}

func TestInstallVerifiedInvalidIDRunsNothing(t *testing.T) {
	h := newVerifiedHarness(t, nil, nil)
	req := zipRequest()
	req.PackageID = "bad id"
	res := h.p.InstallVerified(req)
	if res.Err == nil || res.Outcome != OutcomeUnverified || len(h.seen) != 0 {
		t.Fatalf("got %+v", res)
	}
}

func TestParseInstallerExitCode(t *testing.T) {
	cases := map[string]*int{
		"Installer failed with exit code: 1603":        new(1603),
		"installer failed with exit code: -2147024891": new(-2147024891),
		"Installer failed with exit code: 0x80070005":  new(int(int32(-2147024891))),
		"Successfully installed":                       nil,
		"Installer failed with exit code: banana":      nil,
		"Installer failed with exit code: 2147942405":  new(-2147024891),
		"Installer failed with exit code: 4294967296":  nil,
	}
	for in, want := range cases {
		got := parseInstallerExitCode(in)
		if (got == nil) != (want == nil) || (got != nil && *got != *want) {
			t.Errorf("%q: got %v, want %v", in, deref(got), deref(want))
		}
	}
}

func deref(p *int) any {
	if p == nil {
		return nil
	}
	return *p
}

// errResultProvider returns a populated result alongside its error.
type errResultProvider struct{ fakeProvider }

func (p *errResultProvider) Install(string) (InstallResult, error) {
	return InstallResult{PatchID: "pkg", Message: "winget said no"}, errors.New("install failed")
}

func TestManagerKeepsProviderResultOnError(t *testing.T) {
	m := NewPatchManager(&errResultProvider{fakeProvider{id: "fake"}})
	res, err := m.InstallWithHook("fake:pkg", nil)
	if err == nil || !strings.Contains(err.Error(), "install failed") {
		t.Fatalf("err %v", err)
	}
	if res.PatchID != "fake:pkg" || res.Provider != "fake" || res.Message != "winget said no" {
		t.Fatalf("got %+v", res)
	}
}

// ---- Task 5: restore, settle, repair ----

func restoreRequest() VerifiedInstallRequest {
	req := zipRequest()
	req.RestoreOnMissing = true
	return req
}

func missingScript(t *testing.T, tail ...scriptedWingetCall) []scriptedWingetCall {
	return append([]scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		installFailed1603,
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
	}, tail...)
}

func countArgv(seen [][]string, verb, version string) int {
	n := 0
	for _, args := range seen {
		if args[0] == verb && argsContain(args, version) {
			n++
		}
	}
	return n
}

func TestRestoreRunsOnceAndReportsRestored(t *testing.T) {
	stubUninstallSequence(t, zipKey, nil)
	h := newVerifiedHarness(t, missingScript(t,
		wingetFixture(t, "pinned-upgrade"),
		wingetFixture(t, "upgrade-offered.A"),
	), nil)
	res := h.p.InstallVerified(restoreRequest())
	if res.Outcome != OutcomeMissing {
		t.Fatalf("outcome %s: the original outcome is kept whatever the restore does", res.Outcome)
	}
	want := RestoreReport{Attempted: true, Version: "24.09", Result: RestoreResultRestored, WingetCode: "0x00000000"}
	if res.Restore == nil || res.Restore.Attempted != want.Attempted || res.Restore.Version != want.Version ||
		res.Restore.Result != want.Result || res.Restore.WingetCode != want.WingetCode || res.Restore.InstallerExitCode != nil {
		t.Fatalf("restore %+v", res.Restore)
	}
	if wantArgs := append(systemInstallArgs("7zip.7zip"), "--version", "24.09"); !reflect.DeepEqual(h.seen[5], wantArgs) {
		t.Fatalf("restore argv %q", h.seen[5])
	}
	if n := countArgv(h.seen, "install", "26.06"); n != 1 {
		t.Fatalf("the failed version ran %d times", n)
	}
	if snaps := h.snapshots(t, "cmd-1"); len(snaps) != 0 {
		t.Fatalf("snapshot kept: %+v", snaps)
	}
}

func TestRestoreFailureKeepsMissing(t *testing.T) {
	stubUninstallSequence(t, zipKey, nil)
	h := newVerifiedHarness(t, missingScript(t,
		installFailed1603,
		wingetFixture(t, "not-installed.A"),
	), nil)
	res := h.p.InstallVerified(restoreRequest())
	if res.Outcome != OutcomeMissing || res.Restore == nil || !res.Restore.Attempted ||
		res.Restore.Result != RestoreResultFailed || res.Restore.WingetCode != "0x8A150006" {
		t.Fatalf("got %+v / %+v", res, res.Restore)
	}
	if res.Restore.InstallerExitCode == nil || *res.Restore.InstallerExitCode != 1603 {
		t.Fatalf("restore installer exit %v", res.Restore.InstallerExitCode)
	}
	if n := countArgv(h.seen, "install", "24.09"); n != 1 {
		t.Fatalf("restore ran %d times", n)
	}
	if len(h.seen) != 7 {
		t.Fatalf("calls %q", h.seen)
	}
}

// A restore install that reports success but leaves the app absent is failed.
func TestRestoreSucceededInstallButStillAbsentIsFailed(t *testing.T) {
	stubUninstallSequence(t, zipKey, nil)
	h := newVerifiedHarness(t, missingScript(t,
		wingetFixture(t, "pinned-upgrade"),
		wingetFixture(t, "not-installed.A"),
	), nil)
	res := h.p.InstallVerified(restoreRequest())
	if res.Restore == nil || res.Restore.Result != RestoreResultFailed {
		t.Fatalf("restore %+v", res.Restore)
	}
}

func TestRestoreNotAttemptedWithoutFlag(t *testing.T) {
	stubUninstallSequence(t, zipKey, nil)
	h := newVerifiedHarness(t, missingScript(t), nil)
	res := h.p.InstallVerified(zipRequest())
	if res.Outcome != OutcomeMissing || res.Restore != nil {
		t.Fatalf("got %+v / %+v", res, res.Restore)
	}
}

func TestRestoreNotAttemptedUnlessMissing(t *testing.T) {
	stubUninstallSequence(t, zipKey)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		installFailed1603,
		wingetFixture(t, "upgrade-offered.A"),
	}, nil)
	if res := h.p.InstallVerified(restoreRequest()); res.Restore != nil || len(h.seen) != 3 {
		t.Fatalf("got %+v after %q", res.Restore, h.seen)
	}
}

func savedMissingSnapshot(before PackageRead) OutcomeSnapshot {
	return OutcomeSnapshot{
		CommandID: "cmd-9", Provider: "winget", PackageID: "7zip.7zip",
		Before:           before,
		Registry:         []RegistryRef{{View: "64", KeyName: "7-Zip", DisplayName: "7-Zip 24.09 (x64)"}},
		ExpectedVersion:  "26.06",
		ActedVersion:     "26.06",
		RestoreOnMissing: true,
		Phase:            SnapshotPhaseInstalling,
		SavedAt:          harnessStart.Add(-time.Hour),
	}
}

func TestRestoreNotAttemptedWithoutBeforeVersion(t *testing.T) {
	for name, version := range map[string]string{"empty": "", "unknown": "Unknown", "less than": "< 24.0", "same as acted": "26.06"} {
		t.Run(name, func(t *testing.T) {
			stubUninstallSequence(t, nil)
			h := newVerifiedHarness(t, []scriptedWingetCall{
				wingetFixture(t, "not-installed.A"),
				wingetFixture(t, "not-installed.A"),
				wingetFixture(t, "not-installed.A"),
			}, nil)
			snap := savedMissingSnapshot(PackageRead{State: PackagePresent, Name: "7-Zip 24.09 (x64)", InstalledVersion: version, AvailableVersion: "26.06"})
			res := h.p.SettleSnapshot(snap)
			if res.Outcome != OutcomeMissing || res.Restore != nil || len(h.seen) != 3 {
				t.Fatalf("got %+v / %+v after %q", res, res.Restore, h.seen)
			}
		})
	}
}

// Plan P5: after a restart the snapshot saved before the install is the
// before-read; the after-read and classification happen now.
func TestSettleSnapshotClassifiesFromSavedBefore(t *testing.T) {
	stubUninstallSequence(t, zipKey)
	h := newVerifiedHarness(t, []scriptedWingetCall{wingetFixture(t, "after-upgrade.A")}, nil)
	snap := savedMissingSnapshot(PackageRead{State: PackagePresent, Name: "7-Zip 24.09 (x64)", InstalledVersion: "24.09", AvailableVersion: "26.06"})
	if err := h.store.Save(snap); err != nil {
		t.Fatal(err)
	}
	res := h.p.SettleSnapshot(snap)
	if res.Outcome != OutcomeUpdated || res.FromVersion != "24.09" || res.ToVersion != "26.06" ||
		res.ActedVersion != "26.06" || res.ExpectedVersion != "26.06" || res.WingetCode != "" || res.Err != nil {
		t.Fatalf("got %+v", res)
	}
	if snaps := h.snapshots(t, "cmd-9"); len(snaps) != 0 {
		t.Fatalf("snapshot kept: %+v", snaps)
	}
}

func TestSettleSnapshotMissingRestoresOnce(t *testing.T) {
	stubUninstallSequence(t, nil)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "pinned-upgrade"),
		wingetFixture(t, "upgrade-offered.A"),
	}, nil)
	res := h.p.SettleSnapshot(savedMissingSnapshot(PackageRead{State: PackagePresent, Name: "7-Zip 24.09 (x64)", InstalledVersion: "24.09", AvailableVersion: "26.06"}))
	if res.Outcome != OutcomeMissing || res.Restore == nil || res.Restore.Result != RestoreResultRestored {
		t.Fatalf("got %+v / %+v", res, res.Restore)
	}
}

// A snapshot still in phase "before" means no install ran: an absence then
// was not caused by Breeze and nothing is restored.
func TestSettleSnapshotPhaseBeforeNeverRestores(t *testing.T) {
	stubUninstallSequence(t, nil)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
	}, nil)
	snap := savedMissingSnapshot(PackageRead{State: PackagePresent, Name: "7-Zip 24.09 (x64)", InstalledVersion: "24.09", AvailableVersion: "26.06"})
	snap.Phase = SnapshotPhaseBefore
	snap.ActedVersion = ""
	if res := h.p.SettleSnapshot(snap); res.Restore != nil || len(h.seen) != 3 {
		t.Fatalf("got %+v after %q", res.Restore, h.seen)
	}
}

func TestRepairPackageNamedVersion(t *testing.T) {
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "pinned-upgrade"),
		wingetFixture(t, "upgrade-offered.A"),
	}, nil)
	res := h.p.RepairPackage("7zip.7zip", "24.09", nil)
	if res.Err != nil || res.Outcome != OutcomeUpdated || res.ActedVersion != "24.09" || res.ToVersion != "24.09" || res.WingetCode != "0x00000000" {
		t.Fatalf("got %+v", res)
	}
	if want := append(systemInstallArgs("7zip.7zip"), "--version", "24.09"); !reflect.DeepEqual(h.seen[0], want) {
		t.Fatalf("argv %q", h.seen[0])
	}
}

func TestRepairPackageNamedVersionStillAbsentIsMissing(t *testing.T) {
	h := newVerifiedHarness(t, []scriptedWingetCall{installFailed1603,
		wingetFixture(t, "not-installed.A"), wingetFixture(t, "not-installed.A"), wingetFixture(t, "not-installed.A")}, nil)
	res := h.p.RepairPackage("7zip.7zip", "24.09", nil)
	if res.Err == nil || res.Outcome != OutcomeMissing || res.InstallerExitCode == nil || *res.InstallerExitCode != 1603 {
		t.Fatalf("got %+v", res)
	}
	if !reflect.DeepEqual(h.sleeps, []time.Duration{15 * time.Second, 45 * time.Second}) {
		t.Fatalf("sleeps %v: still absent needs reads at +0, +15 s, +60 s", h.sleeps)
	}
}

func TestRepairPackageNamedHeldSkips(t *testing.T) {
	h := newVerifiedHarness(t, nil, nil)
	res := h.p.RepairPackage("7zip.7zip", "26.06", []string{"26.06"})
	if !res.Skipped || res.SkipReason != SkipReasonVersionHeld || len(h.seen) != 0 || res.Outcome != OutcomeUnverified {
		t.Fatalf("got %+v after %q", res, h.seen)
	}
}

func TestRepairPackageLatestHeldSkips(t *testing.T) {
	h := newVerifiedHarness(t, []scriptedWingetCall{wingetFixture(t, "upgrade-offered.A")}, nil)
	res := h.p.RepairPackage("7zip.7zip", "", []string{"26.06"})
	if !res.Skipped || res.SkipReason != SkipReasonVersionHeld || len(h.seen) != 1 {
		t.Fatalf("got %+v after %q", res, h.seen)
	}
}

func TestRepairPackageLatestUnreadableWithHoldSkips(t *testing.T) {
	h := newVerifiedHarness(t, []scriptedWingetCall{wingetFixture(t, "not-installed.A")}, nil)
	res := h.p.RepairPackage("7zip.7zip", "", []string{"26.06"})
	if !res.Skipped || res.SkipReason != SkipReasonVersionUnreadable || len(h.seen) != 1 {
		t.Fatalf("got %+v after %q", res, h.seen)
	}
}

func TestRepairPackageLatestOfferedIsPinned(t *testing.T) {
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		wingetFixture(t, "pinned-upgrade"),
		wingetFixture(t, "after-upgrade.A"),
	}, nil)
	res := h.p.RepairPackage("7zip.7zip", "", nil)
	if res.Outcome != OutcomeUpdated || res.ActedVersion != "26.06" {
		t.Fatalf("got %+v", res)
	}
	if want := append(systemInstallArgs("7zip.7zip"), "--version", "26.06"); !reflect.DeepEqual(h.seen[1], want) {
		t.Fatalf("argv %q", h.seen[1])
	}
}

func TestRepairPackageLatestAbsentInstallsUnpinned(t *testing.T) {
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "pinned-upgrade"),
		wingetFixture(t, "after-upgrade.A"),
	}, nil)
	res := h.p.RepairPackage("7zip.7zip", "", nil)
	if res.Outcome != OutcomeUpdated || res.ActedVersion != "" || res.ToVersion != "26.06" {
		t.Fatalf("got %+v", res)
	}
	if !reflect.DeepEqual(h.seen[1], systemInstallArgs("7zip.7zip")) {
		t.Fatalf("argv %q", h.seen[1])
	}
}

func TestRepairPackageDetectorErrorIsUnverified(t *testing.T) {
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "pinned-upgrade"),
		wingetFixture(t, "source-unreachable-no-index.A"),
	}, nil)
	if res := h.p.RepairPackage("7zip.7zip", "24.09", nil); res.Outcome != OutcomeUnverified {
		t.Fatalf("got %+v", res)
	}
}

func TestRepairPackageRejectsBadInput(t *testing.T) {
	h := newVerifiedHarness(t, nil, nil)
	for _, c := range [][2]string{{"bad id", ""}, {"7zip.7zip", "1.0 --force"}, {"7zip.7zip", "--override x"}} {
		if res := h.p.RepairPackage(c[0], c[1], nil); res.Err == nil || len(h.seen) != 0 {
			t.Fatalf("%q: got %+v", c, res)
		}
	}
}

func TestSnapshotsAccessor(t *testing.T) {
	h := newVerifiedHarness(t, nil, nil)
	if h.p.Snapshots() != SnapshotStore(h.store) {
		t.Fatal("Snapshots() does not return the store")
	}
	var _ PackageVerifier = h.p
}

// ---- in-flight guard: verify_packages must not settle a running install ----

func TestSettleSnapshotRefusesSnapshotOfRunningInstall(t *testing.T) {
	stubUninstallSequence(t, zipKey)
	var h *verifiedHarness
	var settleDuring VerifiedInstallResult
	var discardDuring error
	h = newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		wingetFixture(t, "pinned-upgrade"),
		wingetFixture(t, "after-upgrade.A"),
	}, nil)
	inner := h.p.run
	h.p.run = func(name string, args []string, timeout time.Duration) (string, string, int, error) {
		if args[0] == "install" {
			snaps := h.snapshots(t, "cmd-1")
			// Old enough that only the in-flight mark can refuse it.
			snap := snaps[0]
			snap.SavedAt = harnessStart.Add(-time.Hour)
			settleDuring = h.p.SettleSnapshot(snap)
			discardDuring = h.p.DiscardSnapshot(snap)
		}
		return inner(name, args, timeout)
	}
	res := h.p.InstallVerified(zipRequest())
	if !errors.Is(settleDuring.Err, ErrSnapshotInFlight) || !errors.Is(discardDuring, ErrSnapshotInFlight) {
		t.Fatalf("settle %v, discard %v during the install", settleDuring.Err, discardDuring)
	}
	if res.Outcome != OutcomeUpdated || len(h.seen) != 3 {
		t.Fatalf("install disturbed: %+v after %q", res, h.seen)
	}
	if h.p.inFlightCount() != 0 {
		t.Fatal("in-flight mark left behind")
	}
}

func TestDiscardSnapshotDeletes(t *testing.T) {
	h := newVerifiedHarness(t, nil, nil)
	snap := savedMissingSnapshot(PackageRead{State: PackagePresent, InstalledVersion: "24.09"})
	if err := h.store.Save(snap); err != nil {
		t.Fatal(err)
	}
	if err := h.p.DiscardSnapshot(snap); err != nil {
		t.Fatal(err)
	}
	if snaps := h.snapshots(t, "cmd-9"); len(snaps) != 0 {
		t.Fatalf("kept %+v", snaps)
	}
}

// ---- review follow-ups ----

// An absence after a repair that ends on a later read is not "still absent".
func TestRepairPackageAbsentThenPresentIsUpdated(t *testing.T) {
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "pinned-upgrade"),
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "upgrade-offered.A"),
	}, nil)
	if res := h.p.RepairPackage("7zip.7zip", "24.09", nil); res.Outcome != OutcomeUpdated || len(h.sleeps) != 1 {
		t.Fatalf("got %+v, sleeps %v", res, h.sleeps)
	}
}

// The third read failing after two negatives is unverified: no restore.
func TestInstallVerifiedThirdReadUnknownIsUnverified(t *testing.T) {
	stubUninstallSequence(t, zipKey, nil)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		installFailed1603,
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "source-unreachable-no-index.A"),
	}, nil)
	res := h.p.InstallVerified(restoreRequest())
	if res.Outcome != OutcomeUnverified || res.Restore != nil || len(h.seen) != 5 {
		t.Fatalf("got %+v / %+v after %q", res, res.Restore, h.seen)
	}
}

func TestSettleSnapshotKeyStillPresentNoRestore(t *testing.T) {
	stubUninstallSequence(t, zipKey)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
	}, nil)
	res := h.p.SettleSnapshot(savedMissingSnapshot(PackageRead{State: PackagePresent, Name: "7-Zip 24.09 (x64)", InstalledVersion: "24.09", AvailableVersion: "26.06"}))
	if res.Outcome != OutcomeUnverified || res.Restore != nil || len(h.seen) != 3 {
		t.Fatalf("got %+v after %q", res, h.seen)
	}
}

// After a restart the original installer may still be running: a snapshot
// younger than the install timeout is left for a later verify.
func TestSettleSnapshotTooYoungIsLeftForLater(t *testing.T) {
	h := newVerifiedHarness(t, nil, nil)
	snap := savedMissingSnapshot(PackageRead{State: PackagePresent, Name: "7-Zip 24.09 (x64)", InstalledVersion: "24.09", AvailableVersion: "26.06"})
	snap.SavedAt = harnessStart.Add(-5 * time.Minute)
	if err := h.store.Save(snap); err != nil {
		t.Fatal(err)
	}
	res := h.p.SettleSnapshot(snap)
	if !errors.Is(res.Err, ErrSnapshotTooYoung) || len(h.seen) != 0 {
		t.Fatalf("got %+v after %q", res, h.seen)
	}
	if snaps := h.snapshots(t, "cmd-9"); len(snaps) != 1 {
		t.Fatal("young snapshot deleted")
	}
}

// A snapshot older than a day may predate a deliberate uninstall: it is
// classified, but nothing is reinstalled.
func TestSettleSnapshotOlderThanADayNeverRestores(t *testing.T) {
	stubUninstallSequence(t, nil)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
	}, nil)
	snap := savedMissingSnapshot(PackageRead{State: PackagePresent, Name: "7-Zip 24.09 (x64)", InstalledVersion: "24.09", AvailableVersion: "26.06"})
	snap.SavedAt = harnessStart.Add(-25 * time.Hour)
	res := h.p.SettleSnapshot(snap)
	if res.Outcome != OutcomeMissing || res.Restore != nil || len(h.seen) != 3 {
		t.Fatalf("got %+v / %+v after %q", res, res.Restore, h.seen)
	}
}

// The restore is once overall, not once per process: the snapshot is moved to
// phase "restoring" before the restore install runs, and a snapshot in that
// phase is never restored again.
func TestRestorePersistsRestoringPhaseBeforeInstalling(t *testing.T) {
	stubUninstallSequence(t, zipKey, nil)
	h := newVerifiedHarness(t, missingScript(t,
		wingetFixture(t, "pinned-upgrade"),
		wingetFixture(t, "upgrade-offered.A"),
	), nil)
	var atRestore []OutcomeSnapshot
	inner := h.p.run
	h.p.run = func(name string, args []string, timeout time.Duration) (string, string, int, error) {
		if args[0] == "install" && argsContain(args, "24.09") {
			atRestore = h.snapshots(t, "cmd-1")
		}
		return inner(name, args, timeout)
	}
	h.p.InstallVerified(restoreRequest())
	if len(atRestore) != 1 || atRestore[0].Phase != SnapshotPhaseRestoring {
		t.Fatalf("snapshot at restore time: %+v", atRestore)
	}
}

func TestSettleSnapshotPhaseRestoringNeverRestoresAgain(t *testing.T) {
	stubUninstallSequence(t, nil)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
		wingetFixture(t, "not-installed.A"),
	}, nil)
	snap := savedMissingSnapshot(PackageRead{State: PackagePresent, Name: "7-Zip 24.09 (x64)", InstalledVersion: "24.09", AvailableVersion: "26.06"})
	snap.Phase = SnapshotPhaseRestoring
	if res := h.p.SettleSnapshot(snap); res.Outcome != OutcomeMissing || res.Restore != nil || len(h.seen) != 3 {
		t.Fatalf("got %+v after %q", res.Restore, h.seen)
	}
}

// Hold matching is exact on winget's own version string (trimmed,
// case-insensitive), the same string the server learns from actedVersion.
// Nothing is normalised: "26.6" does not hold "26.06".
func TestInstallVerifiedHoldMatchesWingetVersionStringExactly(t *testing.T) {
	stubUninstallSequence(t, zipKey)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		wingetFixture(t, "pinned-upgrade"),
		wingetFixture(t, "after-upgrade.A"),
	}, nil)
	req := zipRequest()
	req.HeldVersions = []string{"26.6", "v26.06"}
	if res := h.p.InstallVerified(req); res.Skipped || res.ActedVersion != "26.06" {
		t.Fatalf("got %+v", res)
	}
}

// An Available cell that is not one version token is never passed to
// --version: with holds it is unreadable (skip); without, the legacy unpinned
// install runs.
func TestInstallVerifiedOfferedValueNotAVersionToken(t *testing.T) {
	table := "Name              Id        Version Available\r\n" +
		"---------------------------------------------\r\n" +
		"7-Zip 24.09 (x64) 7zip.7zip 24.09   -force\r\n"
	t.Run("held", func(t *testing.T) {
		stubUninstallSequence(t, zipKey)
		h := newVerifiedHarness(t, []scriptedWingetCall{{stdout: table}}, nil)
		req := zipRequest()
		req.HeldVersions = []string{"26.06"}
		if res := h.p.InstallVerified(req); res.SkipReason != SkipReasonVersionUnreadable || len(h.seen) != 1 {
			t.Fatalf("got %+v after %q", res, h.seen)
		}
	})
	t.Run("not held", func(t *testing.T) {
		stubUninstallSequence(t, zipKey)
		h := newVerifiedHarness(t, []scriptedWingetCall{{stdout: table}, wingetFixture(t, "pinned-upgrade"), wingetFixture(t, "after-upgrade.A")}, nil)
		res := h.p.InstallVerified(zipRequest())
		if res.ActedVersion != "" || !reflect.DeepEqual(h.seen[1], systemInstallArgs("7zip.7zip")) {
			t.Fatalf("got %+v after %q", res, h.seen)
		}
	})
}

// The machine-scope install ran (0x8A15002B) and the retry could not start:
// the code of the invocation that did run is kept.
func TestInstallVerifiedRetryStartFailureKeepsScopedCode(t *testing.T) {
	stubUninstallSequence(t, zipKey)
	h := newVerifiedHarness(t, []scriptedWingetCall{
		wingetFixture(t, "upgrade-offered.A"),
		{stdout: "No applicable upgrade found.\r\n", code: 2316632107},
		{err: errors.New("exec failed")},
		wingetFixture(t, "upgrade-offered.A"),
	}, nil)
	res := h.p.InstallVerified(zipRequest())
	if res.Err == nil || res.WingetCode != "0x8A15002B" {
		t.Fatalf("got %+v", res)
	}
}

// Review (#14130): a snapshot dated in the future, or older than the store's
// maximum age, is discarded, never settled.
func TestSettleSnapshotOutOfRangeSavedAtIsDiscarded(t *testing.T) {
	for name, savedAt := range map[string]time.Time{
		"future":          harnessStart.Add(time.Hour),
		"older than kept": harnessStart.Add(-SnapshotMaxAge - time.Hour),
	} {
		t.Run(name, func(t *testing.T) {
			h := newVerifiedHarness(t, nil, nil)
			snap := savedMissingSnapshot(PackageRead{State: PackagePresent, Name: "7-Zip 24.09 (x64)", InstalledVersion: "24.09", AvailableVersion: "26.06"})
			snap.SavedAt = savedAt
			if err := h.store.Save(snap); err != nil {
				t.Fatal(err)
			}
			res := h.p.SettleSnapshot(snap)
			if !errors.Is(res.Err, ErrSnapshotDiscarded) || len(h.seen) != 0 || res.Restore != nil {
				t.Fatalf("got %+v after %q", res, h.seen)
			}
			if snaps := h.snapshots(t, "cmd-9"); len(snaps) != 0 {
				t.Fatalf("out-of-range snapshot kept: %+v", snaps)
			}
		})
	}
}
