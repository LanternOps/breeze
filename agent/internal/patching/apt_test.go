package patching

import (
	"errors"
	"fmt"
	"os"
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

// newTestApt builds a provider whose stamp file is absent unless stamp is set.
func newTestApt(f *fakeApt, stamp *time.Time) *AptProvider {
	return &AptProvider{
		run: f.run,
		now: func() time.Time { return aptTestNow },
		statMtime: func(string) (time.Time, error) {
			if stamp == nil {
				return time.Time{}, os.ErrNotExist
			}
			return *stamp, nil
		},
	}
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
	if !envHas(update.Env, "DEBIAN_FRONTEND=noninteractive") {
		t.Errorf("update env %v missing DEBIAN_FRONTEND", update.Env)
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
		stamp       *time.Time
		wantRefresh bool
	}{
		{"no stamp", nil, true},
		{"stamp recent", ptrTime(aptTestNow.Add(-10 * time.Minute)), false},
		{"stamp old", ptrTime(aptTestNow.Add(-aptIndexMaxAge - time.Minute)), true},
		{"stamp in the future", ptrTime(aptTestNow.Add(time.Hour)), true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := &fakeApt{responses: map[string]fakeAptResponse{"list": {out: []byte(aptUpgradableOutput)}}}
			if _, err := newTestApt(f, tc.stamp).Scan(); err != nil {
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
	for i := 0; i < 2; i++ {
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

func ptrTime(t time.Time) *time.Time { return &t }
