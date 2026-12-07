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
	}
	return e.Name
}

func (f *fakeApt) run(e aptExec) ([]byte, error) {
	f.calls = append(f.calls, e)
	r := f.responses[f.key(e)]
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
	if got := f.callKeys(); !slices.Equal(got, []string{"update", "list"}) {
		t.Fatalf("calls = %v, want [update list]", got)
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
	if got := f.callKeys(); !slices.Equal(got, []string{"update", "list", "list"}) {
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
