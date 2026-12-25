package patching

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/aptenv"
	"github.com/breeze-rmm/agent/internal/procspawn"
)

const (
	// aptIndexMaxAge is how old the package index may be before a scan
	// refreshes it. Scans run on a schedule and on demand; an hour keeps
	// results current without sending every scan to the mirrors.
	//
	// Freshness is judged only by this provider's own last refresh that it
	// verified as clean. Neither apt's success stamp
	// (/var/lib/apt/periodic/update-success-stamp) nor the mtime of
	// /var/lib/apt/lists is trusted: the stamp is touched by a
	// Post-Invoke-Success hook that also fires when `apt-get update` exits 0
	// after a failed fetch, and a failed update can still rewrite some lists.
	// The cost is one refresh per agent start.
	aptIndexMaxAge = time.Hour

	// aptUpdateTimeout bounds the whole refresh, lock wait included. It is
	// shorter than patchScanTimeout so the listing that follows still runs.
	aptUpdateTimeout = 90 * time.Second

	// aptUpdateLockWaitSeconds is passed as DPkg::Lock::Timeout to
	// `apt-get update`. That key governs the dpkg frontend lock; whether a
	// given apt release also waits on the lists lock is unverified. If it does
	// not, a refresh that collides with unattended-upgrades fails at once and
	// the scan is reported degraded, never clean.
	aptUpdateLockWaitSeconds = 60

	// aptSourceLookupTimeout bounds the lookup that follows the list. It
	// reads the index that the list has just read.
	aptSourceLookupTimeout = 45 * time.Second

	// aptMutateLockWaitSeconds is the same wait for install and remove,
	// which have a far larger budget (patchMutateTimeout).
	aptMutateLockWaitSeconds = 300
)

// aptExec is one apt/dpkg invocation. It exists so tests can assert the exact
// argv and environment without running apt.
type aptExec struct {
	Timeout time.Duration
	// Env is appended to the agent's environment; nil inherits it unchanged.
	Env []string
	// Combined returns stdout and stderr together; otherwise stdout only.
	Combined bool
	Name     string
	Args     []string
}

type aptRunner func(aptExec) ([]byte, error)

// AptProvider integrates with APT on Debian/Ubuntu systems.
//
// apt.go carries no build tag: nothing in it is Linux-specific, and keeping it
// portable lets its tests run on every CI platform. Only defaults_linux.go
// registers it.
type AptProvider struct {
	run aptRunner
	now func() time.Time

	refreshMu   sync.Mutex
	lastRefresh time.Time // last successful index refresh by this provider
}

// NewAptProvider creates a new AptProvider.
func NewAptProvider() *AptProvider {
	return &AptProvider{run: runAptExec, now: time.Now}
}

// aptParseEnv pins the locale for commands whose output the provider parses:
// apt translates its messages, and the failure detection matches English.
var aptParseEnv = []string{"LC_ALL=C", "LANGUAGE=C"}

// runAptExec runs e with argv kept as a slice (never a shell string) and stdin
// left nil, which os/exec connects to the null device.
func runAptExec(e aptExec) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), e.Timeout)
	defer cancel()

	cmd := procspawn.CommandContext(ctx, e.Name, e.Args...)
	if e.Env != nil {
		cmd.Env = append(os.Environ(), e.Env...)
	}
	cmd.Stdin = nil
	// apt's fetch helpers inherit the output pipe; do not let one that
	// outlives a killed apt-get hold the call past its timeout.
	cmd.WaitDelay = 10 * time.Second
	var output []byte
	var err error
	if e.Combined {
		output, err = cmd.CombinedOutput()
	} else {
		output, err = cmd.Output()
	}
	if err != nil && ctx.Err() != nil {
		return output, fmt.Errorf("%s timed out after %s: %w", e.Name, e.Timeout, ctx.Err())
	}
	return output, err
}

// ID returns the provider identifier.
func (a *AptProvider) ID() string {
	return "apt"
}

// Name returns the human-readable provider name.
func (a *AptProvider) Name() string {
	return "APT"
}

// Scan refreshes the package index when it is older than aptIndexMaxAge and
// then lists available upgrades.
//
// A failed refresh does not abort the scan: the stale index still knows real
// pending updates, so they are listed and returned together with a
// *ScanDegradedError. PatchManager reports those patches, leaves apt out of
// scan coverage (so the server sweeps none of apt's rows on a list that may be
// missing updates), and returns the error, so the scan is never a clean "up to
// date" (#13263). A failed listing is a hard error, as before.
//
// A complete scan is the server's proof that an update it does not list is gone,
// so the sources are tested once more (sourceProblem), also when there are updates:
// Docker's source can have one.
func (a *AptProvider) Scan() ([]AvailablePatch, error) {
	refreshErr := a.refreshIndex()

	output, err := a.run(aptExec{Timeout: patchScanTimeout, Env: aptParseEnv, Name: "apt", Args: []string{"list", "--upgradable"}})
	if err != nil {
		if refreshErr != nil {
			return nil, fmt.Errorf("apt list failed: %w (index refresh also failed: %v)", err, refreshErr)
		}
		return nil, fmt.Errorf("apt list failed: %w", err)
	}

	scanner := newPatchScanner(output)
	patches := []AvailablePatch{}
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "Listing") {
			continue
		}

		name, version := parseAptUpgradable(line)
		if name == "" {
			continue
		}
		if err := validateAptPackageName(name); err != nil {
			continue
		}

		// version is the suite list ("noble-updates,noble-security"), not the
		// package version; it is reported unchanged here. A candidate from a
		// -security pocket is a security update (#13080). The rest keep an
		// empty category, which the heartbeat maps to the provider default.
		category := ""
		if aptPocketsIncludeSecurity(version) {
			category = categorySecurity
		}

		patches = append(patches, AvailablePatch{
			ID:       truncatePatchField(name),
			Title:    truncatePatchField(name),
			Version:  truncatePatchField(version),
			Category: category,
		})
		if len(patches) >= patchResultItemLimit {
			break
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("apt list parse failed: %w", err)
	}

	if refreshErr != nil {
		return patches, &ScanDegradedError{Err: refreshErr}
	}
	if problem := a.sourceProblem(); problem != "" {
		return patches, &ScanDegradedError{Err: errors.New(problem)}
	}
	return patches, nil
}

// aptSystemPackages are packages of which a source of the system has at least one:
// the main source has them all, the security sources of Debian and Ubuntu one or
// more, and a mirror that leaves some out has the others. The source that a derived
// system adds to those of Debian or Ubuntu must have none: Linux Mint and KDE neon
// have their own base-files there, Raspberry Pi OS its own libc6 and dpkg.
var aptSystemPackages = []string{"bash", "coreutils", "perl-base", "util-linux"}

// sourceProblem returns why a scan does not show that the machine is up to date,
// or "" when it does: no source carries the operating system itself.
// With no source at all, or only one like Docker's, `apt-get update` succeeds and
// nothing of the system can be upgraded. The same question as for dnf
// (YumProvider.sourceProblem); a mirror of the system answers it too.
func (a *AptProvider) sourceProblem() string {
	policy, err := a.run(aptExec{Timeout: aptSourceLookupTimeout, Env: aptParseEnv, Name: "apt-cache", Args: append([]string{"policy"}, aptSystemPackages...)})
	if err != nil {
		return fmt.Sprintf("could not tell whether a package source carries the operating system, updates may be missing: %v", err)
	}
	if !aptHasPackageIndex(policy) {
		return "no package source carries the operating system, so its updates are not known: check /etc/apt/sources.list and /etc/apt/sources.list.d"
	}
	return ""
}

// aptHasPackageIndex reports whether the output of `apt-cache policy` for some
// packages names an index of a source that has one, whatever the version. Each is a
// line with its priority and address, such as
// "500 http://archive.ubuntu.com/ubuntu noble/main amd64 Packages". The list of
// the installed packages has a path only, and a line with a version two fields.
func aptHasPackageIndex(policy []byte) bool {
	for line := range strings.Lines(string(policy)) {
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		if _, err := strconv.Atoi(fields[0]); err == nil && !strings.HasPrefix(fields[1], "/") {
			return true
		}
	}
	return false
}

// refreshIndex runs `apt-get update` unless the index was refreshed
// successfully within aptIndexMaxAge, by this provider or by anything that
// fires apt's success stamp. Concurrent scans share one refresh.
func (a *AptProvider) refreshIndex() error {
	a.refreshMu.Lock()
	defer a.refreshMu.Unlock()

	now := a.now()
	if indexFresh(a.lastRefresh, now) {
		return nil
	}

	args := append([]string{"-q"}, aptenv.LockTimeoutOption(aptUpdateLockWaitSeconds)...)
	args = append(args, "update")
	output, err := a.run(aptExec{
		Timeout:  aptUpdateTimeout,
		Env:      aptenv.NoninteractiveEnv(aptParseEnv),
		Combined: true,
		Name:     "apt-get",
		Args:     args,
	})
	problem := withoutURLCredentials(aptUpdateProblem(output))
	if err != nil {
		detail := problem
		if detail == "" {
			// The reason is at the end, after the Hit:/Get: lines.
			detail = withoutURLCredentials(string(output))
		}
		return fmt.Errorf("apt-get update failed, package index may be stale: %w: %s", err, tailPatchOutput([]byte(detail)))
	}
	if problem != "" {
		return fmt.Errorf("apt-get update could not refresh every index, package index may be stale: %s", tailPatchOutput([]byte(problem)))
	}

	a.lastRefresh = now
	return nil
}

// indexFresh reports whether a refresh at t is recent enough to skip another.
// A time in the future (the clock moved backwards) is not trusted.
func indexFresh(t, now time.Time) bool {
	if t.IsZero() || t.After(now.Add(time.Minute)) {
		return false
	}
	return now.Sub(t) < aptIndexMaxAge
}

// aptUpdateProblem returns the lines of `apt-get update` output that mean the
// index was not fully refreshed. apt exits 0 and only warns ("W: Failed to
// fetch ...", "W: Some index files failed to download", "W: GPG error ...")
// when a mirror is unreachable or a signature does not verify, and keeps the
// old lists. apt <= 1.4 prints "Err http://..." with no colon. Other warnings,
// such as a source configured twice, do not affect freshness and are ignored.
// The command runs with LC_ALL=C so these strings are not translated.
//
// An "Err:3" that is followed by a "Get:3" or "Hit:3" is not a problem: for a
// mirror in a directory apt tries one compression of the index after the other,
// and gives an error for each that is not there.
func aptUpdateProblem(output []byte) string {
	var lines []string
	fetched := map[string]int{} // number of an index: the last line that fetched it
	scanner := newPatchScanner(output)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if word, number := aptIndexLine(line); word == "Get" || word == "Hit" {
			fetched[number] = len(lines)
		}
		lines = append(lines, line)
	}

	var problems []string
	for i, line := range lines {
		if word, number := aptIndexLine(line); word == "Err" && fetched[number] > i {
			continue
		}
		switch {
		case strings.HasPrefix(line, "E:"),
			strings.HasPrefix(line, "Err:"),
			strings.HasPrefix(line, "Err "),
			strings.Contains(line, "Failed to fetch"),
			strings.Contains(line, "GPG error"),
			strings.Contains(line, "signature verification"),
			strings.Contains(line, "Some index files failed to download"):
			problems = append(problems, line)
		}
	}
	return strings.Join(problems, "\n")
}

// aptIndexLine splits the start of a line such as "Get:3 http://..." of
// `apt-get update` into the word and the number of the index.
func aptIndexLine(line string) (word, number string) {
	word, rest, _ := strings.Cut(line, ":")
	number, _, _ = strings.Cut(rest, " ")
	return word, number
}

// aptMutationArgs builds the apt-get argv for a package install or removal that
// can never stop at a prompt: assume yes, wait a bounded time for the dpkg
// lock, and keep the admin's version of any changed conffile. The package is
// always the last argument and has passed validateAptPackageName, so it
// cannot be read as an option.
func aptMutationArgs(verb []string, pkg string) []string {
	args := []string{"-y"}
	args = append(args, aptenv.LockTimeoutOption(aptMutateLockWaitSeconds)...)
	args = append(args, aptenv.ConffileOptions()...)
	args = append(args, verb...)
	return append(args, pkg)
}

// Install upgrades a package using apt-get.
func (a *AptProvider) Install(patchID string) (InstallResult, error) {
	if err := validateAptPackageName(patchID); err != nil {
		return InstallResult{}, err
	}
	output, err := a.run(aptExec{
		Timeout:  patchMutateTimeout,
		Env:      aptenv.NoninteractiveEnv(nil),
		Combined: true,
		Name:     "apt-get",
		Args:     aptMutationArgs([]string{"install", "--only-upgrade"}, patchID),
	})
	if err != nil {
		return InstallResult{}, fmt.Errorf("apt-get install failed: %w: %s", err, truncatePatchOutput(output))
	}

	return InstallResult{
		PatchID: patchID,
		Message: truncatePatchOutput(output),
	}, nil
}

// Uninstall removes a package using apt-get.
func (a *AptProvider) Uninstall(patchID string) error {
	if err := validateAptPackageName(patchID); err != nil {
		return err
	}
	output, err := a.run(aptExec{
		Timeout:  patchMutateTimeout,
		Env:      aptenv.NoninteractiveEnv(nil),
		Combined: true,
		Name:     "apt-get",
		Args:     aptMutationArgs([]string{"remove"}, patchID),
	})
	if err != nil {
		return fmt.Errorf("apt-get remove failed: %w: %s", err, truncatePatchOutput(output))
	}

	return nil
}

// GetInstalled returns installed packages using dpkg-query.
func (a *AptProvider) GetInstalled() ([]InstalledPatch, error) {
	output, err := a.run(aptExec{Timeout: patchListTimeout, Name: "dpkg-query", Args: []string{"-W", "-f=${Package}\t${Version}\n"}})
	if err != nil {
		return nil, fmt.Errorf("dpkg-query failed: %w", err)
	}

	scanner := newPatchScanner(output)
	installed := []InstalledPatch{}
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "\t", 2)
		if len(parts) != 2 {
			continue
		}
		if err := validateAptPackageName(parts[0]); err != nil {
			continue
		}
		installed = append(installed, InstalledPatch{
			ID:      truncatePatchField(parts[0]),
			Title:   truncatePatchField(parts[0]),
			Version: truncatePatchField(parts[1]),
		})
		if len(installed) >= patchResultItemLimit {
			break
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("dpkg-query parse failed: %w", err)
	}

	return installed, nil
}

func parseAptUpgradable(line string) (string, string) {
	parts := strings.SplitN(line, " ", 2)
	if len(parts) == 0 {
		return "", ""
	}

	nameVersion := strings.SplitN(parts[0], "/", 2)
	if len(nameVersion) != 2 {
		return "", ""
	}

	return nameVersion[0], nameVersion[1]
}
