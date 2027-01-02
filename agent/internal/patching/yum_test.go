package patching

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

// The outputs and exit codes below were taken from dnf 4 (Rocky 8 and 9, RHEL 9,
// Amazon Linux 2023), dnf 5 (Fedora) and yum 3 (CentOS 7).

// fakeYumExit is a command that ran and exited with a code, like *exec.ExitError.
type fakeYumExit int

func (e fakeYumExit) Error() string { return fmt.Sprintf("exit status %d", int(e)) }
func (e fakeYumExit) ExitCode() int { return int(e) }

type fakeYumResponse struct {
	out    string
	stderr string
	err    error
}

// fakeYum answers by operation and records the operations in order.
type fakeYum struct {
	calls     []string
	argv      [][]string
	responses map[string]fakeYumResponse
}

func (f *fakeYum) key(args []string) string {
	switch {
	case slices.Contains(args, "updateinfo"):
		return "security"
	case slices.Contains(args, "repoquery"):
		return "system"
	case slices.Contains(args, "repolist"):
		return "addresses"
	case slices.Contains(args, "--releasever=latest"):
		return "latest"
	case slices.Contains(args, "--setopt=*.timestamp_check="):
		return "no old index"
	case slices.Contains(args, yumEveryRepository):
		return "strict"
	}
	return "lenient"
}

func (f *fakeYum) run(_ time.Duration, name string, args ...string) ([]byte, []byte, error) {
	key := f.key(args)
	f.calls = append(f.calls, key)
	f.argv = append(f.argv, append([]string{name}, args...))
	r := f.responses[key]
	return []byte(r.out), []byte(r.stderr), r.err
}

func newTestYum(mgr string, f *fakeYum) *YumProvider {
	return &YumProvider{run: f.run, detect: func() (string, error) { return mgr, nil }}
}

const (
	yumTwoUpdates = "\nbash.aarch64    4.4.20-6.el8_10    baseos\nopenssl-libs.aarch64    1:3.0.7-27.el9    baseos\n"
	yumRepoDown   = "Error: Failed to download metadata for repo 'baseos': Cannot download repomd.xml: Cannot download repodata/repomd.xml: All mirrors were tried\n"
	yumOSPackages = "bash-0:5.1.8-9.el9.x86_64\nglibc-0:2.34-290.el9_9.2.x86_64\n"
)

func patchIDs(patches []AvailablePatch) []string {
	ids := make([]string, 0, len(patches))
	for _, p := range patches {
		ids = append(ids, p.ID)
	}
	return ids
}

func TestYumScanListsUpdatesWithOneCheck(t *testing.T) {
	f := &fakeYum{responses: map[string]fakeYumResponse{
		"strict": {out: yumTwoUpdates, err: fakeYumExit(100)},
		"system": {out: yumOSPackages},
	}}
	patches, err := newTestYum("dnf", f).Scan()
	if err != nil {
		t.Fatalf("Scan error = %v", err)
	}
	if got := patchIDs(patches); !slices.Equal(got, []string{"bash", "openssl-libs"}) {
		t.Fatalf("patches = %v", got)
	}
	if want := []string{"strict", "security", "system"}; !slices.Equal(f.calls, want) {
		t.Fatalf("commands = %v, want %v", f.calls, want)
	}
	// Not the release package: a mirror can leave it out, and extras-common of
	// CentOS Stream has some of its own.
	if want := []string{"repoquery", "bash", "coreutils", "glibc"}; !slices.Equal(f.argv[2][len(f.argv[2])-len(want):], want) {
		t.Fatalf("argv = %v, want it to end with %v", f.argv[2], want)
	}
	// dnf 4 knows "all" and dnf 5 "*". Without it a machine that excludes these
	// packages would seem to have no source for the system.
	if !slices.Contains(f.argv[2], "--setopt=disable_excludes=all,*") {
		t.Fatalf("argv = %v, want the excluded packages too", f.argv[2])
	}
	// A repository with metadata_expire=1 would be asked again, within a limit
	// that a slow one does not keep.
	if !slices.Contains(f.argv[2], "-C") {
		t.Fatalf("argv = %v, want what the check has read", f.argv[2])
	}
	if want := []string{"dnf", "check-update", "-q", "--setopt=*.skip_if_unavailable=0"}; !slices.Equal(f.argv[0], want) {
		t.Fatalf("argv = %v, want %v", f.argv[0], want)
	}
}

func TestYumScanNothingToUpdate(t *testing.T) {
	for _, tc := range []struct {
		name      string
		mgr       string
		responses map[string]fakeYumResponse
		calls     []string
	}{
		{name: "dnf", mgr: "dnf", calls: []string{"strict", "system"},
			responses: map[string]fakeYumResponse{"system": {out: yumOSPackages}}},
		{name: "yum 3 has no repoquery", mgr: "yum", calls: []string{"addresses", "strict"}},
		{name: "Amazon Linux 2023 on its newest release", mgr: "dnf", calls: []string{"strict", "system", "latest"},
			responses: map[string]fakeYumResponse{"system": {out: "bash-0:5.2.15-1.amzn2023.0.2.x86_64\n"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := &fakeYum{responses: tc.responses}
			patches, err := newTestYum(tc.mgr, f).Scan()
			if err != nil || len(patches) != 0 {
				t.Fatalf("Scan = %v, %v, want a clean empty list", patches, err)
			}
			if !slices.Equal(f.calls, tc.calls) {
				t.Fatalf("commands = %v, want %v", f.calls, tc.calls)
			}
		})
	}
}

// An empty list that does not show that the machine is up to date must never
// come back as a clean scan: the server would mark every pending update as gone
// and show the machine as fully patched.
func TestYumScanUnprovenEmptyListIsNotClean(t *testing.T) {
	for _, tc := range []struct {
		name      string
		responses map[string]fakeYumResponse
		reason    string
	}{
		{name: "every repository unreachable, all marked as optional", reason: "baseos",
			responses: map[string]fakeYumResponse{
				"strict": {stderr: yumRepoDown, err: fakeYumExit(1)},
				"system": {out: yumOSPackages},
			}},
		{name: "only third-party repositories enabled", reason: "operating system",
			responses: map[string]fakeYumResponse{}},
		{name: "the lookup of the system failed", reason: "exit status 1",
			responses: map[string]fakeYumResponse{"system": {err: fakeYumExit(1)}}},
		{name: "Amazon Linux 2023 pinned to an older release", reason: "newer Amazon Linux release",
			responses: map[string]fakeYumResponse{
				"system": {out: "bash-0:5.2.15-1.amzn2023.0.2.x86_64\n"},
				"latest": {out: yumTwoUpdates, err: fakeYumExit(100)},
			}},
		{name: "Amazon Linux 2023, newest release not readable", reason: "exit status 1",
			responses: map[string]fakeYumResponse{
				"system": {out: "bash-0:5.2.15-1.amzn2023.0.2.x86_64\n"},
				"latest": {err: fakeYumExit(1)},
			}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			provider := newTestYum("dnf", &fakeYum{responses: tc.responses})
			patches, covered, err := NewPatchManager(provider).ScanWithCoverage()
			if len(patches) != 0 || len(covered) != 0 {
				t.Fatalf("patches = %v, covered = %v, want neither", patches, covered)
			}
			if _, degraded := errors.AsType[*ScanDegradedError](err); !degraded {
				t.Fatalf("error = %v, want a degraded scan", err)
			}
			if !strings.Contains(err.Error(), tc.reason) {
				t.Fatalf("error = %q, want it to name %q", err, tc.reason)
			}
		})
	}
}

// A third-party repository can have an update when it is the only one left. A
// complete scan with this one update would clear those of the system.
func TestYumScanUpdatesOfOtherRepositoriesOnlyAreNotComplete(t *testing.T) {
	for reason, system := range map[string]fakeYumResponse{
		"operating system, so": {},
		// AppStream of Oracle Linux without BaseOS: source packages only.
		"carries the operating system, so": {out: "bash-0:5.1.8-9.el9.src\nglibc-0:2.34-290.0.1.el9_9.src\nglibc-0:2.34-290.0.1.el9_9.nosrc\n"},
		"no cache for":                     {stderr: "Error: Cache-only enabled but no cache for 'baseos'\n", err: fakeYumExit(1)},
	} {
		f := &fakeYum{responses: map[string]fakeYumResponse{"strict": {out: yumTwoUpdates, err: fakeYumExit(100)}, "system": system}}
		patches, covered, err := NewPatchManager(newTestYum("dnf", f)).ScanWithCoverage()
		if _, degraded := errors.AsType[*ScanDegradedError](err); !degraded || len(covered) != 0 || len(patches) != 2 {
			t.Fatalf("patches = %v, covered = %v, error = %v, want both updates and a degraded scan", patches, covered, err)
		}
		if !strings.Contains(err.Error(), reason) {
			t.Fatalf("error = %q, want it to name %q", err, reason)
		}
	}
}

// With updates listed, the newest Amazon Linux release is not asked.
func TestYumScanAmazonLinux2023WithUpdates(t *testing.T) {
	f := &fakeYum{responses: map[string]fakeYumResponse{
		"strict": {out: yumTwoUpdates, err: fakeYumExit(100)},
		"system": {out: "bash-0:5.2.15-1.amzn2023.0.2.x86_64\n"},
	}}
	patches, err := newTestYum("dnf", f).Scan()
	if want := []string{"strict", "security", "system"}; err != nil || len(patches) != 2 || !slices.Equal(f.calls, want) {
		t.Fatalf("patches = %v, error = %v, commands = %v, want %v", patches, err, f.calls, want)
	}
}

// A repository that may be missing does not hide the updates of the others.
func TestYumScanReportsUpdatesBesideAnUnreachableRepository(t *testing.T) {
	f := &fakeYum{responses: map[string]fakeYumResponse{
		"strict":  {stderr: strings.ReplaceAll(yumRepoDown, "baseos", "optional"), err: fakeYumExit(1)},
		"lenient": {out: yumTwoUpdates, stderr: "Trying other mirror.\n", err: fakeYumExit(100)},
	}}
	patches, covered, err := NewPatchManager(newTestYum("dnf", f)).ScanWithCoverage()
	// yum 3 prints "Trying other mirror." to stderr; it is not a package.
	if got := patchIDs(patches); !slices.Equal(got, []string{"yum:bash", "yum:openssl-libs"}) {
		t.Fatalf("patches = %v", got)
	}
	if len(covered) != 0 {
		t.Fatalf("covered = %v, want none: updates of the unreachable repository may be missing", covered)
	}
	if err == nil || !strings.Contains(err.Error(), "optional") {
		t.Fatalf("error = %v, want it to name the repository", err)
	}
	if want := []string{"strict", "lenient", "security"}; !slices.Equal(f.calls, want) {
		t.Fatalf("commands = %v, want %v", f.calls, want)
	}
}

func TestYumScanFailures(t *testing.T) {
	timedOut := fmt.Errorf("dnf timed out: %w", context.DeadlineExceeded)
	for _, tc := range []struct {
		name      string
		responses map[string]fakeYumResponse
		calls     []string
	}{
		{name: "both checks fail", calls: []string{"strict", "lenient"},
			responses: map[string]fakeYumResponse{"strict": {err: fakeYumExit(1)}, "lenient": {err: fakeYumExit(1)}}},
		// The second check would wait for the same server or lock again.
		{name: "timeout", calls: []string{"strict"}, responses: map[string]fakeYumResponse{"strict": {err: timedOut}}},
		{name: "stopped by a signal", calls: []string{"strict"}, responses: map[string]fakeYumResponse{"strict": {err: fakeYumExit(-1)}}},
		{name: "not started", calls: []string{"strict"}, responses: map[string]fakeYumResponse{"strict": {err: errors.New("fork failed")}}},
		{name: "exit 100 with a list we cannot read", calls: []string{"strict"},
			responses: map[string]fakeYumResponse{"strict": {out: "Upgrades\n", err: fakeYumExit(100)}, "system": {out: yumOSPackages}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := &fakeYum{responses: tc.responses}
			patches, err := newTestYum("dnf", f).Scan()
			if err == nil || len(patches) != 0 {
				t.Fatalf("Scan = %v, %v, want an error", patches, err)
			}
			if !slices.Equal(f.calls, tc.calls) {
				t.Fatalf("commands = %v, want %v", f.calls, tc.calls)
			}
		})
	}
}

// yum 3 keeps its old lists when a repository cannot be read, exits as if
// nothing had happened, and says so on stderr only.
func TestYum3ScanFromOldListsIsNotClean(t *testing.T) {
	const (
		refused = "http://repo.example/os/repodata/repomd.xml: [Errno 14] curl#7 - \"Failed connect to repo.example:80; Connection refused\"\nTrying other mirror.\n"
		page    = "Not using downloaded base/repomd.xml because it is older than what we have:\n  Current   : Thu Dec 24 10:00:00 2026\n  Downloaded: Thu Jan  1 00:00:00 1970\n"
		noise   = "https://wiki.centos.org/yum-errors\nCould not retrieve mirrorlist http://mirrorlist.example/ error was\n14: curl#6 - \"Could not resolve host\"\n"
		// Without the metalink yum does not ask any mirror.
		metalink = "Could not get metalink https://mirrors.example/metalink?repo=epel-7 error was\n14: curl#7 - \"Connection refused\"\n"
	)
	for _, tc := range []struct {
		name   string
		stderr string
		out    string
		want   []string
		reason string // empty: a complete scan
	}{
		{name: "nothing found, repository refused", stderr: refused, reason: "Failed connect to repo.example"},
		{name: "nothing found, a file of the index is missing", reason: "404",
			stderr: "https://repo.example/repodata/primary.sqlite.bz2: [Errno 14] HTTPS Error 404 - Not Found\n"},
		{name: "nothing found, a file of the index is damaged", reason: "checksum",
			stderr: "https://repo.example/repodata/primary.sqlite.bz2: [Errno -1] Metadata file does not match checksum\n"},
		{name: "nothing found, a sign-in page came back", stderr: page, reason: "older than what we have"},
		{name: "nothing found, metalink refused", stderr: metalink, reason: "curl#7"},
		{name: "nothing found, a sign-in page came back as metalink", reason: "No repomd file",
			stderr: "Could not parse metalink https://mirrors.example/metalink error was \nNo repomd file\n"},
		// yum of Amazon Linux 2 prints what it says about these lists to stdout.
		{name: "Amazon Linux 2, metalink refused", out: metalink, reason: "curl#7"},
		{name: "Amazon Linux 2, updates found, mirror list refused", out: noise + yumTwoUpdates,
			want: []string{"yum:bash", "yum:openssl-libs"}},
		{name: "updates found, repository refused", stderr: noise + refused, out: yumTwoUpdates,
			want: []string{"yum:bash", "yum:openssl-libs"}, reason: "Failed connect to repo.example"},
		{name: "nothing found, every index read", stderr: noise},
	} {
		t.Run(tc.name, func(t *testing.T) {
			answer := fakeYumResponse{out: tc.out, stderr: tc.stderr}
			if len(tc.want) > 0 {
				answer.err = fakeYumExit(100)
			}
			f := &fakeYum{responses: map[string]fakeYumResponse{"strict": answer, "no old index": {stderr: tc.stderr, err: fakeYumExit(1)}}}
			patches, covered, err := NewPatchManager(newTestYum("yum", f)).ScanWithCoverage()
			if got := patchIDs(patches); !slices.Equal(got, tc.want) && len(got)+len(tc.want) > 0 {
				t.Fatalf("patches = %v, want %v", got, tc.want)
			}
			// Without this yum reads its lists of the last hours and says nothing.
			// With metadata_expire_filter=read-only:future in its configuration it
			// does so all the same.
			check := f.argv[1]
			if !slices.Contains(check, "--setopt=*.metadata_expire=0") || !slices.Contains(check, "--setopt=*.metadata_expire_filter=never") {
				t.Fatalf("argv = %v, want every index to be read again", check)
			}
			// Without this yum leaves out a repository whose certificate file is
			// missing, whatever skip_if_unavailable says.
			if !slices.Contains(check, "--setopt=*.ssl_check_cert_permissions=0") {
				t.Fatalf("argv = %v, want no repository to be left out", check)
			}
			// errorlevel=0 in yum.conf would hide the messages.
			if !slices.Contains(check, "--errorlevel=2") {
				t.Fatalf("argv = %v, want the messages of yum", check)
			}
			if tc.reason == "" {
				if err != nil || len(covered) != 1 {
					t.Fatalf("covered = %v, error = %v, want a complete scan", covered, err)
				}
				return
			}
			if _, degraded := errors.AsType[*ScanDegradedError](err); !degraded || len(covered) != 0 {
				t.Fatalf("covered = %v, error = %v, want a degraded scan", covered, err)
			}
			if !strings.Contains(err.Error(), tc.reason) || strings.Contains(err.Error(), "wiki.centos.org") {
				t.Fatalf("error = %q, want only the reason %q", err, tc.reason)
			}
		})
	}
}

// A mirror that is away is named too when another one of the same repository
// answered. A second check, which cannot use old lists, tells the two apart.
func TestYum3DeadMirrorIsNotAnUnreadRepository(t *testing.T) {
	const (
		index   = "http://dead.example/os/repodata/repomd.xml: [Errno 14] HTTP Error 404 - Not Found\nTrying other mirror.\n"
		primary = "http://dead.example/os/repodata/primary.xml: [Errno 14] HTTP Error 404 - Not Found\n"
		page    = "Not using downloaded base/repomd.xml because it is older than what we have:\n"
	)
	updates := fakeYumResponse{out: yumTwoUpdates, stderr: index, err: fakeYumExit(100)}
	for _, tc := range []struct {
		name          string
		first, second fakeYumResponse
		complete      bool
		patches       int
		calls         []string
	}{
		{name: "another mirror answered", first: fakeYumResponse{stderr: index}, second: fakeYumResponse{stderr: index},
			complete: true, calls: []string{"addresses", "strict", "no old index"}},
		// The list that counts is the one that was read for certain.
		{name: "the repository came back", first: fakeYumResponse{stderr: index}, second: updates,
			complete: true, patches: 2, calls: []string{"addresses", "strict", "no old index", "security"}},
		{name: "the repository is away", first: updates, second: fakeYumResponse{stderr: index, err: fakeYumExit(1)},
			patches: 2, calls: []string{"addresses", "strict", "no old index", "security"}},
		{name: "a sign-in page the second time", first: fakeYumResponse{stderr: index}, second: fakeYumResponse{stderr: index + page},
			calls: []string{"addresses", "strict", "no old index"}},
		// Here yum would throw its lists away.
		{name: "a sign-in page", first: fakeYumResponse{stderr: index + page}, calls: []string{"addresses", "strict"}},
		{name: "a missing list", first: fakeYumResponse{stderr: index + primary}, calls: []string{"addresses", "strict"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := &fakeYum{responses: map[string]fakeYumResponse{"strict": tc.first, "no old index": tc.second}}
			patches, covered, err := NewPatchManager(newTestYum("yum", f)).ScanWithCoverage()
			if (err == nil) != tc.complete || (len(covered) == 1) != tc.complete || len(patches) != tc.patches {
				t.Fatalf("patches = %v, covered = %v, error = %v", patches, covered, err)
			}
			if !slices.Equal(f.calls, tc.calls) {
				t.Fatalf("commands = %v, want %v", f.calls, tc.calls)
			}
		})
	}
}

// yum of Amazon Linux 2 ends well when a repository has no address at all: its
// mirror list could not be read and no older one is kept. Only repolist fails.
func TestYum3RepositoryWithoutAnAddressIsNotClean(t *testing.T) {
	const (
		lost = "Could not retrieve mirrorlist http://user:secret@repo.example/mirror.list error was\n14: curl#6 - \"Could not resolve host\"\n"
		help = "\n\n One of the configured repositories failed (Unknown),\n and yum doesn't have enough cached data to continue.\n\n"
		none = "Cannot find a valid baseurl for repo: amzn2-core/2/x86_64\n"
	)
	for _, tc := range []struct {
		name      string
		check     fakeYumResponse
		addresses fakeYumResponse
		patches   int
		want      string // empty: a complete scan
	}{
		{name: "every repository has one", addresses: fakeYumResponse{out: "Repo-id      : amzn2-core/2/x86_64\n"}},
		// The mirrors of the list that is kept answered.
		{name: "the mirror list is away, an older one is kept", check: fakeYumResponse{out: lost}, addresses: fakeYumResponse{out: lost}},
		{name: "the mirror list is away", check: fakeYumResponse{out: lost},
			addresses: fakeYumResponse{out: "Loaded plugins: priorities\n" + lost, stderr: help + none, err: fakeYumExit(1)},
			want:      `Could not retrieve mirrorlist http://repo.example/mirror.list error was 14: curl#6 - "Could not resolve host" Cannot find a valid baseurl for repo: amzn2-core/2/x86_64`},
		{name: "a sign-in page came back", addresses: fakeYumResponse{stderr: help + none, err: fakeYumExit(1)},
			want: "Cannot find a valid baseurl for repo: amzn2-core/2/x86_64"},
		{name: "another repository has updates", check: fakeYumResponse{out: lost + yumTwoUpdates, err: fakeYumExit(100)},
			addresses: fakeYumResponse{stderr: none, err: fakeYumExit(1)}, patches: 2,
			want: "Cannot find a valid baseurl for repo: amzn2-core/2/x86_64"},
		{name: "repolist fails with something else", addresses: fakeYumResponse{stderr: "No space left on device\n", err: fakeYumExit(1)},
			want: "No space left on device"},
		{name: "repolist does not end", addresses: fakeYumResponse{err: errors.New("yum timed out")}, want: "yum timed out"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := &fakeYum{responses: map[string]fakeYumResponse{"strict": tc.check, "addresses": tc.addresses}}
			patches, covered, err := NewPatchManager(newTestYum("yum", f)).ScanWithCoverage()
			if len(patches) != tc.patches {
				t.Fatalf("patches = %v, want %d", patches, tc.patches)
			}
			// A repository with skip_if_unavailable would be left out in silence.
			if argv := f.argv[0]; !slices.Contains(argv, yumEveryRepository) || !slices.Contains(argv, yumNoForcedSkip) || !slices.Contains(argv, "-v") {
				t.Fatalf("argv = %v, want every repository in full", argv)
			}
			// After the check it would find the address that came back in between,
			// and the check without one would count.
			if !slices.Equal(f.calls[:2], []string{"addresses", "strict"}) {
				t.Fatalf("commands = %v, want the addresses before the check", f.calls)
			}
			if tc.want == "" {
				if err != nil || len(covered) != 1 {
					t.Fatalf("covered = %v, error = %v, want a complete scan", covered, err)
				}
				return
			}
			if _, degraded := errors.AsType[*ScanDegradedError](err); !degraded || len(covered) != 0 {
				t.Fatalf("covered = %v, error = %v, want a degraded scan", covered, err)
			}
			if !strings.HasSuffix(err.Error(), "updates may be missing: "+tc.want) {
				t.Fatalf("error = %q, want it to end with %q", err, tc.want)
			}
		})
	}
}

// dnf fails by itself in this case.
func TestDnfScanDoesNotAskForAddresses(t *testing.T) {
	f := &fakeYum{responses: map[string]fakeYumResponse{"system": {out: yumOSPackages}}}
	if _, err := newTestYum("dnf", f).Scan(); err != nil || slices.Contains(f.calls, "addresses") {
		t.Fatalf("commands = %v, error = %v", f.calls, err)
	}
}

// A check that failed stays incomplete when the second one, from the lists that
// were kept, says nothing.
func TestYum3ScanFailedCheckIsNotClean(t *testing.T) {
	f := &fakeYum{responses: map[string]fakeYumResponse{
		"strict":  {stderr: "Cannot find a valid baseurl for repo: optional\n", err: fakeYumExit(1)},
		"lenient": {out: yumTwoUpdates, err: fakeYumExit(100)},
	}}
	patches, covered, err := NewPatchManager(newTestYum("yum", f)).ScanWithCoverage()
	if len(patches) != 2 || len(covered) != 0 || err == nil || !strings.Contains(err.Error(), "optional") {
		t.Fatalf("patches = %v, covered = %v, error = %v, want a degraded scan with two updates", patches, covered, err)
	}
}

// Only yum gets the C locale, and it keeps the environment of the agent, which
// can hold a proxy.
func TestRunYumCommandEnvironment(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs sh")
	}
	dir := t.TempDir()
	for _, name := range []string{"yum", "dnf"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\necho $LC_ALL $https_proxy\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", dir)
	t.Setenv("LC_ALL", "de_DE.UTF-8")
	t.Setenv("https_proxy", "proxy.example")
	for name, want := range map[string]string{"yum": "C proxy.example\n", "dnf": "de_DE.UTF-8 proxy.example\n"} {
		if out, _, err := runYumCommand(time.Minute, name); err != nil || string(out) != want {
			t.Fatalf("%s: environment = %q, error = %v, want %q", name, out, err, want)
		}
	}
}

// The messages above come with exit code 0.
func TestRunYumCommandKeepsTheMessagesOfASuccess(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs sh")
	}
	for _, exit := range []string{"0", "100"} {
		out, stderr, err := runYumCommand(time.Minute, "sh", "-c", "echo list; echo message >&2; exit "+exit)
		if string(out) != "list\n" || string(stderr) != "message\n" {
			t.Fatalf("exit %s: stdout = %q, stderr = %q", exit, out, stderr)
		}
		if code, _ := commandExitCode(err); (exit == "100") != (code == 100) {
			t.Fatalf("exit %s: error = %v", exit, err)
		}
	}
	if _, _, err := runYumCommand(50*time.Millisecond, "sh", "-c", "sleep 5"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("error = %v, want a timeout", err)
	}
}

func TestYumRepositoryProblem(t *testing.T) {
	line := "http://user:secret@repo.example/x: refused\nTrying other mirror.\n"
	got := yumRepositoryProblem([]byte(line+line), fakeYumExit(1))
	if want := "http://repo.example/x: refused Trying other mirror."; got != want {
		t.Fatalf("problem = %q, want %q", got, want)
	}
	if got := yumRepositoryProblem(nil, fakeYumExit(1)); got != "exit status 1" {
		t.Fatalf("problem without output = %q", got)
	}
}
