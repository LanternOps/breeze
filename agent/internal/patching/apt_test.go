package patching

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"
)

// fakeApt records every invocation and answers by the first argument that
// identifies the operation.
type fakeApt struct {
	calls     []aptExec
	responses map[string]fakeAptResponse
}

type fakeAptResponse struct {
	out []byte
	err error
}

func (f *fakeApt) key(e aptExec) string {
	switch {
	case e.Name == "apt" && slices.Contains(e.Args, "list"):
		return "list"
	case e.Name == "apt-get" && slices.Contains(e.Args, "update"):
		return "update"
	case e.Name == "apt-get" && slices.Contains(e.Args, "install"):
		return "install"
	case e.Name == "apt-get" && slices.Contains(e.Args, "remove"):
		return "remove"
	case e.Name == "apt-cache" && slices.Contains(e.Args, "policy"):
		return "policy"
	}
	return e.Name
}

func (f *fakeApt) run(e aptExec) ([]byte, error) {
	f.calls = append(f.calls, e)
	r, ok := f.responses[f.key(e)]
	if !ok && f.key(e) == "policy" {
		r.out = []byte(aptPolicyWith("500 http://archive.ubuntu.com/ubuntu noble/main amd64 Packages"))
	}
	return r.out, r.err
}

func (f *fakeApt) callKeys() []string {
	keys := make([]string, 0, len(f.calls))
	for _, c := range f.calls {
		keys = append(keys, f.key(c))
	}
	return keys
}

var aptTestNow = time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)

const aptUpgradableOutput = "Listing... Done\nopenssl/jammy-updates 3.0.2-0ubuntu1.18 amd64 [upgradable from: 3.0.2-0ubuntu1.17]\ncurl/jammy-security 7.81.0-1ubuntu1.20 amd64 [upgradable from: 7.81.0-1ubuntu1.19]\n"

// newTestApt builds a provider with a fixed clock. lastRefresh, when set, is
// the provider's own last clean refresh.
func newTestApt(f *fakeApt, lastRefresh *time.Time) *AptProvider {
	a := &AptProvider{run: f.run, now: func() time.Time { return aptTestNow }}
	if lastRefresh != nil {
		a.lastRefresh = *lastRefresh
	}
	return a
}

func envHas(env []string, kv string) bool { return slices.Contains(env, kv) }

func containsSeq(args []string, seq ...string) bool {
	for i := 0; i+len(seq) <= len(args); i++ {
		if slices.Equal(args[i:i+len(seq)], seq) {
			return true
		}
	}
	return false
}

func TestAptScanRefreshesIndexBeforeListing(t *testing.T) {
	f := &fakeApt{responses: map[string]fakeAptResponse{
		"list": {out: []byte(aptUpgradableOutput)},
	}}
	patches, err := newTestApt(f, nil).Scan()
	if err != nil {
		t.Fatalf("Scan() error = %v", err)
	}
	if got := f.callKeys(); !slices.Equal(got, []string{"update", "list", "policy"}) {
		t.Fatalf("calls = %v, want [update list policy]", got)
	}
	update := f.calls[0]
	if !containsSeq(update.Args, "-o", fmt.Sprintf("DPkg::Lock::Timeout=%d", aptUpdateLockWaitSeconds)) {
		t.Errorf("update args %v missing lock timeout", update.Args)
	}
	if update.Timeout <= 0 || update.Timeout > patchScanTimeout {
		t.Errorf("update timeout = %s, want bounded within the scan timeout", update.Timeout)
	}
	for _, kv := range []string{"DEBIAN_FRONTEND=noninteractive", "LC_ALL=C", "LANGUAGE=C"} {
		if !envHas(update.Env, kv) {
			t.Errorf("update env %v missing %s (output is matched in English)", update.Env, kv)
		}
	}
	if len(patches) != 2 || patches[0].ID != "openssl" || patches[1].ID != "curl" {
		t.Fatalf("patches = %+v", patches)
	}
}

func TestAptScanRefreshFailureIsNotAClean(t *testing.T) {
	for name, update := range map[string]fakeAptResponse{
		"non-zero exit": {out: []byte("E: Could not get lock /var/lib/apt/lists/lock"), err: errors.New("exit status 100")},
		// apt-get update exits 0 when a mirror is unreachable and only warns.
		"fetch warnings, exit 0": {out: []byte("Err:1 http://archive.example.invalid jammy InRelease\n  Temporary failure resolving 'archive.example.invalid'\nW: Failed to fetch http://archive.example.invalid/dists/jammy/InRelease  Temporary failure resolving\nW: Some index files failed to download. They have been ignored, or old ones used instead.\n")},
		"error line, exit 0":     {out: []byte("E: The repository 'http://archive.example.invalid jammy Release' is not signed.\n")},
		// apt <= 1.4 (Ubuntu 16.04, Debian 9) has no colon after Err.
		"old apt Err line":       {out: []byte("Err http://archive.example.invalid xenial InRelease\n  Could not resolve\n")},
		"gpg error":              {out: []byte("W: GPG error: http://archive.example.invalid jammy InRelease: The following signatures were invalid: EXPKEYSIG 0123456789ABCDEF\n")},
		"signature verification": {out: []byte("W: An error occurred during the signature verification. The repository is not updated and the previous index files will be used.\n")},
	} {
		t.Run(name, func(t *testing.T) {
			// Empty list: without the fix this is reported as "up to date".
			f := &fakeApt{responses: map[string]fakeAptResponse{"update": update, "list": {out: []byte("Listing... Done\n")}}}
			patches, err := newTestApt(f, nil).Scan()
			var degraded *ScanDegradedError
			if !errors.As(err, &degraded) {
				t.Fatalf("Scan() error = %v, want *ScanDegradedError", err)
			}
			if len(patches) != 0 {
				t.Fatalf("patches = %+v", patches)
			}
		})
	}
}

func TestAptScanRefreshFailureStillReportsKnownUpdates(t *testing.T) {
	f := &fakeApt{responses: map[string]fakeAptResponse{
		"update": {err: errors.New("exit status 100")},
		"list":   {out: []byte(aptUpgradableOutput)},
	}}
	patches, err := newTestApt(f, nil).Scan()
	var degraded *ScanDegradedError
	if !errors.As(err, &degraded) {
		t.Fatalf("Scan() error = %v, want *ScanDegradedError", err)
	}
	if len(patches) != 2 {
		t.Fatalf("patches = %+v, want the 2 updates the stale index knows", patches)
	}
}

func TestAptScanBenignUpdateWarningIsNotAFailure(t *testing.T) {
	f := &fakeApt{responses: map[string]fakeAptResponse{
		"update": {out: []byte("Hit:1 http://archive.example.invalid jammy InRelease\nW: Target Packages (main/binary-amd64/Packages) is configured multiple times in /etc/apt/sources.list:1 and /etc/apt/sources.list.d/x.list:1\n")},
		"list":   {out: []byte(aptUpgradableOutput)},
	}}
	if _, err := newTestApt(f, nil).Scan(); err != nil {
		t.Fatalf("Scan() error = %v, want nil for a duplicate-source warning", err)
	}
}

func TestAptScanListFailureIsAnError(t *testing.T) {
	f := &fakeApt{responses: map[string]fakeAptResponse{"list": {err: errors.New("exit status 1")}}}
	_, err := newTestApt(f, nil).Scan()
	var degraded *ScanDegradedError
	if err == nil || errors.As(err, &degraded) {
		t.Fatalf("Scan() error = %v, want a hard (not degraded) error", err)
	}
}

func TestAptScanRefreshFreshness(t *testing.T) {
	cases := []struct {
		name        string
		last        *time.Time
		wantRefresh bool
	}{
		{"never refreshed", nil, true},
		{"refreshed recently", new(aptTestNow.Add(-10 * time.Minute)), false},
		{"refreshed too long ago", new(aptTestNow.Add(-aptIndexMaxAge - time.Minute)), true},
		{"refresh time in the future", new(aptTestNow.Add(time.Hour)), true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := &fakeApt{responses: map[string]fakeAptResponse{"list": {out: []byte(aptUpgradableOutput)}}}
			if _, err := newTestApt(f, tc.last).Scan(); err != nil {
				t.Fatalf("Scan() error = %v", err)
			}
			refreshed := slices.Contains(f.callKeys(), "update")
			if refreshed != tc.wantRefresh {
				t.Fatalf("refreshed = %v, want %v (calls %v)", refreshed, tc.wantRefresh, f.callKeys())
			}
		})
	}
}

func TestAptScanReusesOwnRecentRefresh(t *testing.T) {
	f := &fakeApt{responses: map[string]fakeAptResponse{"list": {out: []byte(aptUpgradableOutput)}}}
	a := newTestApt(f, nil)
	for i := range 2 {
		if _, err := a.Scan(); err != nil {
			t.Fatalf("Scan() #%d error = %v", i, err)
		}
	}
	if got := f.callKeys(); !slices.Equal(got, []string{"update", "list", "policy", "list", "policy"}) {
		t.Fatalf("calls = %v, want one refresh across two scans", got)
	}
}

func TestAptScanRetriesAfterFailedRefresh(t *testing.T) {
	f := &fakeApt{responses: map[string]fakeAptResponse{
		"update": {err: errors.New("exit status 100")},
		"list":   {out: []byte(aptUpgradableOutput)},
	}}
	a := newTestApt(f, nil)
	_, _ = a.Scan()
	_, _ = a.Scan()
	if got := f.callKeys(); !slices.Equal(got, []string{"update", "list", "update", "list"}) {
		t.Fatalf("calls = %v, want a refresh attempt on every scan after a failure", got)
	}
}

func assertNoninteractiveMutation(t *testing.T, e aptExec, verb, pkg string) {
	t.Helper()
	if e.Name != "apt-get" || !e.Combined {
		t.Fatalf("exec = %+v", e)
	}
	for _, kv := range []string{"DEBIAN_FRONTEND=noninteractive", "UCF_FORCE_CONFFOLD=1", "NEEDRESTART_MODE=l"} {
		if !envHas(e.Env, kv) {
			t.Errorf("env %v missing %s", e.Env, kv)
		}
	}
	if !containsSeq(e.Args, "-o", "Dpkg::Options::=--force-confdef") || !containsSeq(e.Args, "-o", "Dpkg::Options::=--force-confold") {
		t.Errorf("args %v missing conffile options", e.Args)
	}
	if !containsSeq(e.Args, "-o", fmt.Sprintf("DPkg::Lock::Timeout=%d", aptMutateLockWaitSeconds)) {
		t.Errorf("args %v missing lock timeout", e.Args)
	}
	if !slices.Contains(e.Args, "-y") || !slices.Contains(e.Args, verb) {
		t.Errorf("args %v missing -y or %s", e.Args, verb)
	}
	if e.Args[len(e.Args)-1] != pkg {
		t.Errorf("package %q is not the last argument: %v", pkg, e.Args)
	}
	joined := strings.Join(e.Args, " ")
	for _, banned := range []string{"--allow-downgrades", "--force-yes", "--allow-unauthenticated", "AllowUnauthenticated"} {
		if strings.Contains(joined, banned) {
			t.Errorf("args contain %s: %v", banned, e.Args)
		}
	}
}

func TestAptInstallIsNoninteractive(t *testing.T) {
	f := &fakeApt{}
	if _, err := newTestApt(f, nil).Install("openssl"); err != nil {
		t.Fatalf("Install() error = %v", err)
	}
	if len(f.calls) != 1 {
		t.Fatalf("calls = %v", f.callKeys())
	}
	assertNoninteractiveMutation(t, f.calls[0], "install", "openssl")
	if !slices.Contains(f.calls[0].Args, "--only-upgrade") {
		t.Errorf("args %v missing --only-upgrade", f.calls[0].Args)
	}
}

func TestAptUninstallIsNoninteractive(t *testing.T) {
	f := &fakeApt{}
	if err := newTestApt(f, nil).Uninstall("openssl"); err != nil {
		t.Fatalf("Uninstall() error = %v", err)
	}
	if len(f.calls) != 1 {
		t.Fatalf("calls = %v", f.callKeys())
	}
	assertNoninteractiveMutation(t, f.calls[0], "remove", "openssl")
}

func TestAptRejectsOptionLikePackageNames(t *testing.T) {
	for _, name := range []string{"-oAPT::Update::Pre-Invoke::=touch /tmp/x", "--allow-unauthenticated", "-y", "", "pkg name", "pkg;id"} {
		f := &fakeApt{}
		a := newTestApt(f, nil)
		if _, err := a.Install(name); err == nil {
			t.Errorf("Install(%q) accepted", name)
		}
		if err := a.Uninstall(name); err == nil {
			t.Errorf("Uninstall(%q) accepted", name)
		}
		if len(f.calls) != 0 {
			t.Errorf("%q reached apt: %v", name, f.callKeys())
		}
	}
}

func TestParseAptUpgradable(t *testing.T) {
	cases := map[string][2]string{
		"openssl/jammy-updates 3.0.2 amd64 [upgradable from: 3.0.1]": {"openssl", "jammy-updates 3.0.2 amd64 [upgradable from: 3.0.1]"},
		"no-slash-here 1.0": {"", ""},
	}
	for line, want := range cases {
		name, _ := parseAptUpgradable(line)
		if name != want[0] {
			t.Errorf("parseAptUpgradable(%q) name = %q, want %q", line, name, want[0])
		}
	}
}

func TestAptUpdateErrorKeepsTheReasonFromTheTail(t *testing.T) {
	var b strings.Builder
	for i := range 2000 {
		fmt.Fprintf(&b, "Hit:%d http://archive.example.invalid/repo%d jammy InRelease\n", i, i)
	}
	b.WriteString("E: Could not get lock /var/lib/apt/lists/lock. It is held by process 4242 (apt-get)\n")
	f := &fakeApt{responses: map[string]fakeAptResponse{
		"update": {out: []byte(b.String()), err: errors.New("exit status 100")},
		"list":   {out: []byte("Listing... Done\n")},
	}}
	_, err := newTestApt(f, nil).Scan()
	if err == nil || !strings.Contains(err.Error(), "held by process 4242") {
		t.Fatalf("error lost the E: reason at the end of the output: %.300v", err)
	}
}

func TestAptDegradedErrorNamesTheProblemOnce(t *testing.T) {
	f := &fakeApt{responses: map[string]fakeAptResponse{"update": {err: errors.New("exit status 100")}}}
	_, err := NewPatchManager(newTestApt(f, nil)).Scan()
	if err == nil || strings.Count(err.Error(), "degraded") != 1 {
		t.Fatalf("err = %v, want exactly one 'degraded'", err)
	}
}

// apt reads a trailing "-" on an install target as "remove this package" (and
// a trailing "+" on a remove target as "install"), so a server-supplied name
// like "libc6-" must never reach apt-get.
func TestAptRejectsTrailingModifierNames(t *testing.T) {
	for _, name := range []string{"libc6-", "openssh-server-"} {
		f := &fakeApt{}
		a := newTestApt(f, nil)
		if _, err := a.Install(name); err == nil {
			t.Errorf("Install(%q) accepted", name)
		}
		if err := a.Uninstall(name); err == nil {
			t.Errorf("Uninstall(%q) accepted", name)
		}
		if len(f.calls) != 0 {
			t.Errorf("%q reached apt: %v", name, f.callKeys())
		}
	}
	// Real package names end in "+" (g++, libstdc++6 is fine either way).
	f := &fakeApt{}
	if _, err := newTestApt(f, nil).Install("g++"); err != nil {
		t.Errorf("Install(g++) rejected: %v", err)
	}
}

// A package whose candidate is in a -security pocket is a security update,
// whatever its name (#13080). Other packages keep the empty category, which the
// heartbeat maps to the provider default as before.
func TestAptScanClassifiesSecurityPocket(t *testing.T) {
	out := "Listing... Done\n" +
		"curl/jammy-security 7.81.0-1ubuntu1.20 amd64 [upgradable from: 7.81.0-1ubuntu1.19]\n" +
		"libxml2/noble-updates,noble-security 2.9.14 amd64 [upgradable from: 2.9.13]\n" +
		"vim/jammy-updates 2:8.2.3995-1ubuntu2.21 amd64 [upgradable from: 2:8.2.3995-1ubuntu2.20]\n" +
		"libssl3/jammy-updates 3.0.2-0ubuntu1.19 amd64 [upgradable from: 3.0.2-0ubuntu1.18]\n"
	f := &fakeApt{responses: map[string]fakeAptResponse{"list": {out: []byte(out)}}}
	patches, err := newTestApt(f, nil).Scan()
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	want := map[string]string{"curl": "security", "libxml2": "security", "vim": "", "libssl3": ""}
	if len(patches) != len(want) {
		t.Fatalf("got %d patches, want %d", len(patches), len(want))
	}
	for _, p := range patches {
		if p.Category != want[p.ID] {
			t.Errorf("%s category = %q, want %q", p.ID, p.Category, want[p.ID])
		}
	}
}

// The outputs below were taken from apt 1.0 (Ubuntu 14.04), 1.2 (16.04), 2.4
// (22.04), 2.6 (Debian 12), 2.8 (Ubuntu 24.04) and 3.0 (Debian 13).
const aptNothingToUpgrade = "Listing...\n"

// aptPolicyWith is the answer of apt-cache policy for a package with these indexes.
func aptPolicyWith(indexes ...string) string {
	version, own := " *** 14 500\n", ""
	for _, index := range indexes {
		own += "        " + index + "\n"
	}
	return "bash:\n  Installed: 14\n  Candidate: 14\n  Version table:\n" + version + own + "        100 /var/lib/dpkg/status\n"
}

// A machine with nothing to upgrade stays a clean scan with every kind of
// source: only then does the server clear its pending updates.
func TestAptScanNothingToUpgrade(t *testing.T) {
	const ubuntuUpdate = "Hit:1 http://archive.ubuntu.com/ubuntu noble InRelease\nHit:2 http://security.ubuntu.com/ubuntu noble-security InRelease\nReading package lists...\n"
	for _, tc := range []struct {
		name, update, policy string
	}{
		// The same with sources in sources.list and in deb822 files.
		{name: "Ubuntu", update: ubuntuUpdate, policy: aptPolicyWith("500 http://archive.ubuntu.com/ubuntu noble/main amd64 Packages")},
		{name: "Debian", update: "Hit:1 http://deb.debian.org/debian stable InRelease\nReading package lists...\n",
			policy: aptPolicyWith("500 http://deb.debian.org/debian stable/main amd64 Packages")},
		{name: "only an older version in the source", update: ubuntuUpdate,
			policy: aptPolicyWith() + "     13 500\n        500 http://archive.ubuntu.com/ubuntu noble/main amd64 Packages\n"},
		{name: "mirror in a directory", update: "Get:1 file:/repo ./ InRelease\nIgn:1 file:/repo ./ InRelease\nGet:3 file:/repo ./ Packages [156 B]\nReading package lists...\n",
			policy: aptPolicyWith("500 file:/repo ./ Packages")},
		{name: "mirror in a directory, apt 1.0", update: "Reading package lists...\n",
			policy: aptPolicyWith("500 file:/repo/ ./ Packages")},
		{name: "mirror in a directory without a component", update: "Reading package lists...\n",
			policy: aptPolicyWith("500 file:/repo  Packages")},
		{name: "copied mirror", update: "Reading package lists...\n",
			policy: aptPolicyWith("500 copy:/repo local/main arm64 Packages")},
		{name: "pinned to a negative priority", update: ubuntuUpdate,
			policy: aptPolicyWith("-1 copy:/repo local/main arm64 Packages")},
		// apt tries every compression of an index in a directory, gives an error
		// for each it does not find, and then reads the one that is there.
		{name: "mirror in a directory with one Packages.gz, apt 3.0",
			update: "Ign:1 file:/repo ./ InRelease\nIgn:2 file:/repo ./ Release\nGet:3 file:/repo ./ Packages\nErr:3 file:/repo ./ Packages\n  Read error - read (21: Is a directory)\nGet:3 file:/repo ./ Packages\nErr:3 file:/repo ./ Packages\n  Read error - read (21: Is a directory)\nGet:3 file:/repo ./ Packages [156 B]\nReading package lists...\nW: Symlinking file  to /var/lib/apt/lists/partial/_repo_._Packages.xz failed - pkgAcqIndex::StageDownloadDone (2: No such file or directory)\n",
			policy: aptPolicyWith("500 file:/repo ./ Packages")},
		{name: "the same with an unchanged index",
			update: "Get:3 file:/repo ./ Packages\nHit:3 file:/repo ./ Packages\nErr:3 file:/repo ./ Packages\n  Read error - read (21: Is a directory)\nGet:3 file:/repo ./ Packages [156 B]\nHit:3 file:/repo ./ Packages\nReading package lists...\n",
			policy: aptPolicyWith("500 file:/repo ./ Packages")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := &fakeApt{responses: map[string]fakeAptResponse{
				"update": {out: []byte(tc.update)}, "list": {out: []byte(aptNothingToUpgrade)}, "policy": {out: []byte(tc.policy)},
			}}
			patches, covered, err := NewPatchManager(newTestApt(f, nil)).ScanWithCoverage()
			if err != nil || len(patches) != 0 || !slices.Equal(covered, []string{"apt"}) {
				t.Fatalf("patches = %v, covered = %v, error = %v, want a covered empty list", patches, covered, err)
			}
			if got := f.callKeys(); !slices.Equal(got, []string{"update", "list", "policy"}) {
				t.Fatalf("calls = %v", got)
			}
			// Not base-files or libc6: Linux Mint and KDE neon have their own of the
			// first, Raspberry Pi of the second, in a source beside the system's.
			if policy := f.calls[2]; !slices.Equal(policy.Args, []string{"policy", "bash", "coreutils", "perl-base", "util-linux"}) {
				t.Fatalf("policy arguments = %v", policy.Args)
			}
			if policy := f.calls[2]; !envHas(policy.Env, "LC_ALL=C") || policy.Combined || policy.Timeout <= 0 {
				t.Fatalf("policy exec = %+v, want stdout only, in English, with a timeout", policy)
			}
		})
	}
}

// With no source there is nothing that could offer an update, and apt reports
// neither an error nor a warning.
func TestAptScanWithoutASourceIsNotClean(t *testing.T) {
	for _, tc := range []struct {
		name    string
		policy  fakeAptResponse
		message string
	}{
		// The same for no sources at all, every line commented out, "Enabled: no"
		// in a deb822 file, only deb-src lines, and only sources of others, such as
		// Docker's.
		{name: "no source has it", policy: fakeAptResponse{out: []byte(aptPolicyWith())}, message: "no package source carries the operating system"},
		// The version of a package can be a number too.
		{name: "older version without a source", message: "no package source carries the operating system",
			policy: fakeAptResponse{out: []byte(aptPolicyWith() + "     13 -1\n        100 /var/lib/dpkg/status\n")}},
		{name: "not installed and in no source", policy: fakeAptResponse{}, message: "no package source carries the operating system"},
		{name: "lookup failed", policy: fakeAptResponse{err: errors.New("exit status 100")}, message: "exit status 100"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := &fakeApt{responses: map[string]fakeAptResponse{
				"update": {out: []byte("Reading package lists...\n")}, "list": {out: []byte(aptNothingToUpgrade)}, "policy": tc.policy,
			}}
			patches, covered, err := NewPatchManager(newTestApt(f, nil)).ScanWithCoverage()
			if len(patches) != 0 || len(covered) != 0 {
				t.Fatalf("patches = %v, covered = %v, want neither", patches, covered)
			}
			if _, degraded := errors.AsType[*ScanDegradedError](err); !degraded {
				t.Fatalf("error = %v, want a degraded scan", err)
			}
			if !strings.Contains(err.Error(), tc.message) {
				t.Fatalf("error = %q, want it to contain %q", err, tc.message)
			}
		})
	}
}

// Docker's source can have an update when it is the only one left. A complete
// scan with this one update would clear those of the system.
func TestAptScanUpdatesOfOtherSourcesOnlyAreNotComplete(t *testing.T) {
	f := &fakeApt{responses: map[string]fakeAptResponse{
		"list":   {out: []byte("Listing...\ndocker-ce/noble 5:29.1.0 amd64 [upgradable from: 5:29.0.0]\n")},
		"policy": {out: []byte(aptPolicyWith())},
	}}
	patches, covered, err := NewPatchManager(newTestApt(f, nil)).ScanWithCoverage()
	if _, degraded := errors.AsType[*ScanDegradedError](err); !degraded || len(covered) != 0 || len(patches) != 1 {
		t.Fatalf("patches = %v, covered = %v, error = %v, want one update and a degraded scan", patches, covered, err)
	}
}

// A scan whose refresh failed is degraded already.
func TestAptScanLooksForASourceOnlyWhenNeeded(t *testing.T) {
	f := &fakeApt{responses: map[string]fakeAptResponse{
		"update": {err: errors.New("exit status 100")}, "list": {out: []byte(aptNothingToUpgrade)},
	}}
	_, _ = newTestApt(f, nil).Scan()
	if got := f.callKeys(); !slices.Equal(got, []string{"update", "list"}) {
		t.Fatalf("calls = %v, want [update list]", got)
	}
}

// An index that failed for good stays a problem: it has no later line with its
// number, or that line belongs to another index.
func TestAptUpdateProblemKeepsTheLastWordOfAnIndex(t *testing.T) {
	for name, output := range map[string]string{
		"failed after others":  "Hit:4 http://a.example noble InRelease\nGet:5 http://a.example ./ Packages [1 MB]\nErr:5 http://a.example ./ Packages\n  Hash Sum mismatch\n",
		"failed after a start": "Get:5 http://a.example ./ Packages [1 MB]\nErr:5 http://a.example ./ Packages\n  Hash Sum mismatch\n",
		"another one worked":   "Err:1 http://a.example noble InRelease\n  Could not resolve\nGet:11 http://b.example noble InRelease [1 kB]\nHit:2 http://c.example noble InRelease\n",
		"ignored afterwards":   "Err:1 http://a.example noble InRelease\nIgn:1 http://a.example noble InRelease\n",
	} {
		if aptUpdateProblem([]byte(output)) == "" {
			t.Errorf("%s: no problem found in %q", name, output)
		}
	}
}

func TestAptUpdateProblemEndsWithAnUnchangedIndex(t *testing.T) {
	if got := aptUpdateProblem([]byte("Err:3 file:/repo ./ Packages\n  File not found\nHit:3 file:/repo ./ Packages\n")); got != "" {
		t.Errorf("problem = %q, want none", got)
	}
}

func TestAptUpdateErrorHidesCredentials(t *testing.T) {
	const failed = "E: Failed to fetch http://user:secret@mirror.example/dists/x/InRelease  401  Unauthorized\n"
	for name, update := range map[string]fakeAptResponse{
		"exit 0":   {out: []byte(failed)},
		"exit 100": {out: []byte(failed), err: errors.New("exit status 100")},
		"@ in it":  {out: []byte(strings.Replace(failed, "secret", "p@secret", 1))},
	} {
		f := &fakeApt{responses: map[string]fakeAptResponse{"update": update, "list": {out: []byte(aptNothingToUpgrade)}}}
		_, err := newTestApt(f, nil).Scan()
		if err == nil || strings.Contains(err.Error(), "secret") || !strings.Contains(err.Error(), "http://mirror.example/") {
			t.Errorf("%s: error = %v, want the address without its credentials", name, err)
		}
	}
}

// The message is cut to a length, and a cut inside the credentials would leave
// the password without the address in front of it.
func TestAptUpdateErrorHidesCredentialsAtTheCut(t *testing.T) {
	const mirror = "https://user:secret@mirror.example/debian"
	for cut := range 8 {
		output := "Reading " + mirror + " " + strings.Repeat("x", patchOutputLimit-len("secret@mirror.example/debian")-cut)
		f := &fakeApt{responses: map[string]fakeAptResponse{
			"update": {out: []byte(output), err: errors.New("exit status 100")}, "list": {out: []byte(aptNothingToUpgrade)},
		}}
		if _, err := newTestApt(f, nil).Scan(); err == nil || strings.Contains(err.Error(), "cret@") {
			t.Errorf("cut %d: the message starts with %.60v", cut, err)
		}
	}
}
