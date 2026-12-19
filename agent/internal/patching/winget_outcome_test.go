package patching

import (
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"
)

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
	h := &verifiedHarness{clock: time.Date(2026, 12, 19, 9, 0, 0, 0, time.UTC)}
	inner := scriptedWingetRunner(t, calls, &h.seen)
	run := func(name string, args []string, timeout time.Duration) (string, string, int, error) {
		i := len(h.seen)
		h.clock = h.clock.Add(advance[i])
		return inner(name, args, timeout)
	}
	h.p = NewSystemWingetProvider(`C:\winget.exe`, run)
	h.p.sleep = func(d time.Duration) { h.sleeps = append(h.sleeps, d) }
	h.p.now = func() time.Time { return h.clock }
	h.store = NewFileSnapshotStore(t.TempDir())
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
		"Installer failed with exit code: 1603":         intPtr(1603),
		"installer failed with exit code: -2147024891": intPtr(-2147024891),
		"Installer failed with exit code: 0x80070005":  intPtr(int(int32(-2147024891))),
		"Successfully installed":                        nil,
		"Installer failed with exit code: banana":       nil,
	}
	for in, want := range cases {
		got := parseInstallerExitCode(in)
		if (got == nil) != (want == nil) || (got != nil && *got != *want) {
			t.Errorf("%q: got %v, want %v", in, deref(got), deref(want))
		}
	}
}

func intPtr(v int) *int { return &v }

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
