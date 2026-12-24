package patching

import (
	"errors"
	"fmt"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"time"
)

const (
	// yumEveryRepository makes a check fail when any enabled repository cannot
	// be read. Without it dnf and yum leave out a repository marked
	// skip_if_unavailable, exit 0, and with -q say nothing about it: a machine
	// that reached none of them looks exactly like one that is up to date.
	yumEveryRepository = "--setopt=*.skip_if_unavailable=0"

	// yumReleaseLookupTimeout bounds the lookup that follows an empty check.
	// It reads the metadata the check has just cached.
	yumReleaseLookupTimeout = 45 * time.Second

	// yumUpdatesAvailable is the exit code of check-update when there are updates.
	yumUpdatesAvailable = 100
)

// yumRunner runs one command and returns its stdout and stderr apart: yum
// prints its mirror errors to stderr, and they must not be read as packages.
type yumRunner func(timeout time.Duration, name string, args ...string) (stdout, stderr []byte, err error)

// YumProvider integrates with dnf/yum package managers.
//
// yum.go carries no build tag, like apt.go: its tests run on every CI platform.
// Only defaults_linux.go registers it.
type YumProvider struct {
	run    yumRunner
	detect func() (string, error)
}

func NewYumProvider() *YumProvider {
	return &YumProvider{run: runYumCommand, detect: detectYumManager}
}

func runYumCommand(timeout time.Duration, name string, args ...string) ([]byte, []byte, error) {
	output, err := commandOutputWithTimeout(timeout, name, args...)
	if exitErr, ok := errors.AsType[*exec.ExitError](err); ok {
		return output, exitErr.Stderr, err
	}
	return output, nil, err
}

func (y *YumProvider) ID() string {
	return "yum"
}

func (y *YumProvider) Name() string {
	return "YUM/DNF"
}

// Scan lists the available updates.
//
// An empty list is the server's proof that the machine is up to date: it marks
// the pending updates as gone. So the check must have read every enabled
// repository, and an empty result is tested once more (emptyListProblem).
// When a repository could not be read, the updates of the others are listed all
// the same and returned with a *ScanDegradedError, as apt does (#13263).
func (y *YumProvider) Scan() ([]AvailablePatch, error) {
	mgr, err := y.detect()
	if err != nil {
		return nil, err
	}

	var problem string
	output, stderr, runErr := y.run(patchScanTimeout, mgr, "check-update", "-q", yumEveryRepository)
	updates, err := yumCheckResult(runErr)
	if _, exited := yumExitCode(runErr); err != nil && exited {
		problem = "a package repository could not be read, updates may be missing: " + yumRepositoryProblem(stderr, runErr)
		output, stderr, runErr = y.run(patchScanTimeout, mgr, "check-update", "-q")
		updates, err = yumCheckResult(runErr)
	}
	if err != nil {
		return nil, fmt.Errorf("%s check-update failed: %w (%s)", mgr, err, yumRepositoryProblem(stderr, err))
	}

	patches, err := parseYumUpdates(output)
	if err != nil {
		return nil, fmt.Errorf("%s check-update parse failed: %w", mgr, err)
	}
	if len(patches) > 0 {
		markYumSecurity(patches, y.securityPackages(mgr))
	} else if updates {
		return nil, fmt.Errorf("%s check-update reported updates, but none could be read", mgr)
	} else if problem == "" {
		problem = y.emptyListProblem(mgr)
	}

	if problem != "" {
		return patches, &ScanDegradedError{Err: errors.New(problem)}
	}
	return patches, nil
}

// yumExitCode is the exit code of a command that ran to its end; ok is false
// when it did not start, or was stopped by the timeout or a signal.
func yumExitCode(err error) (code int, ok bool) {
	var exit interface {
		error
		ExitCode() int
	}
	// commandOutputWithTimeout returns a timeout without the exit of the process it stopped.
	if !errors.As(err, &exit) || exit.ExitCode() < 0 {
		return 0, false
	}
	return exit.ExitCode(), true
}

// yumCheckResult reads the outcome of check-update, which exits with 100 when
// updates are available and with 0 when there are none.
func yumCheckResult(err error) (updates bool, _ error) {
	if code, ok := yumExitCode(err); ok && code == yumUpdatesAvailable {
		return true, nil
	}
	return false, err
}

// emptyListProblem returns why an empty check does not show that the machine is
// up to date, or "" when it does:
//
//   - no enabled repository carries the operating system itself. An unregistered
//     RHEL with only EPEL enabled finds nothing for the system, and dnf 5 exits 0
//     even with no repository at all. Every distribution of the family has the
//     package that provides "system-release" in its base repository; or
//   - Amazon Linux 2023 is pinned to the release it was installed from. Its
//     repositories never offer anything newer, so the newest release is asked.
//
// yum 3 is not tested: it has no repoquery command, and it refuses to run
// without a repository.
func (y *YumProvider) emptyListProblem(mgr string) string {
	if mgr != "dnf" {
		return ""
	}
	release, stderr, err := y.run(yumReleaseLookupTimeout, mgr, "-q", "repoquery", "--whatprovides", "system-release")
	if err != nil {
		return "could not tell whether an enabled repository carries the operating system: " + yumRepositoryProblem(stderr, err)
	}
	if strings.TrimSpace(string(release)) == "" {
		return "no enabled repository carries the operating system, so its updates are not known"
	}
	if !strings.Contains(string(release), ".amzn2023.") {
		return ""
	}
	_, stderr, err = y.run(patchScanTimeout, mgr, "check-update", "-q", "--releasever=latest")
	if updates, checkErr := yumCheckResult(err); checkErr != nil {
		return "could not read the newest Amazon Linux release: " + yumRepositoryProblem(stderr, err)
	} else if updates {
		return "a newer Amazon Linux release has updates that the release this machine is pinned to does not offer"
	}
	return ""
}

var yumURLCredentials = regexp.MustCompile(`://[^/@\s]+@`)

// yumRepositoryProblem is what the command said about its failure, or else err,
// without the credentials a repository address can carry.
// yum 3 repeats its lines for every attempt, so each is kept once.
func yumRepositoryProblem(stderr []byte, err error) string {
	var lines []string
	for line := range strings.Lines(string(stderr)) {
		if line = strings.TrimSpace(line); line != "" && !slices.Contains(lines, line) {
			lines = append(lines, line)
		}
	}
	if len(lines) == 0 {
		lines = append(lines, err.Error())
	}
	return truncatePatchDescription(yumURLCredentials.ReplaceAllString(strings.Join(lines, " "), "://"))
}

func parseYumUpdates(output []byte) ([]AvailablePatch, error) {
	scanner := newPatchScanner(output)
	patches := []AvailablePatch{}
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "Last metadata") || strings.HasPrefix(line, "Obsoleting") {
			continue
		}

		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}

		pkgArch := fields[0]
		name := pkgArch
		if idx := strings.LastIndex(pkgArch, "."); idx > 0 {
			name = pkgArch[:idx]
		}
		if err := validateYumPackageName(name); err != nil {
			continue
		}

		patches = append(patches, AvailablePatch{
			ID:      truncatePatchField(name),
			Title:   truncatePatchField(name),
			Version: truncatePatchField(fields[1]),
		})
		if len(patches) >= patchResultItemLimit {
			break
		}
	}
	return patches, scanner.Err()
}

// securityPackages lists the packages a pending security advisory updates
// (#13080). check-update does not say which updates are security fixes. The
// lookup is best effort: on any failure (no updateinfo in the repos, an old
// yum without the subcommand) it returns nothing and the scan reports the
// packages as before.
//
// It runs right after check-update, so the repo metadata is already cached
// and the lookup has a shorter timeout than the scan itself: a stuck lookup
// costs the scan at most yumSecurityLookupTimeout, not a second scan timeout.
func (y *YumProvider) securityPackages(mgr string) map[string]bool {
	output, _, err := y.run(yumSecurityLookupTimeout, mgr, "-q", "updateinfo", "list", "--security")
	if err != nil {
		return nil
	}
	return parseYumSecurityPackages(output)
}

func (y *YumProvider) Install(patchID string) (InstallResult, error) {
	mgr, err := detectYumManager()
	if err != nil {
		return InstallResult{}, err
	}
	if err := validateYumPackageName(patchID); err != nil {
		return InstallResult{}, err
	}

	output, runErr := commandCombinedOutputWithTimeout(patchMutateTimeout, mgr, "-y", "update", patchID)
	if runErr != nil {
		return InstallResult{}, fmt.Errorf("%s update failed: %w: %s", mgr, runErr, truncatePatchOutput(output))
	}

	message := truncatePatchOutput(output)
	lower := strings.ToLower(message)
	rebootRequired := strings.Contains(lower, "reboot") || strings.Contains(lower, "restart")

	return InstallResult{
		PatchID:        patchID,
		RebootRequired: rebootRequired,
		Message:        message,
	}, nil
}

func (y *YumProvider) Uninstall(patchID string) error {
	mgr, err := detectYumManager()
	if err != nil {
		return err
	}
	if err := validateYumPackageName(patchID); err != nil {
		return err
	}

	output, runErr := commandCombinedOutputWithTimeout(patchMutateTimeout, mgr, "-y", "remove", patchID)
	if runErr != nil {
		return fmt.Errorf("%s remove failed: %w: %s", mgr, runErr, truncatePatchOutput(output))
	}

	return nil
}

func (y *YumProvider) GetInstalled() ([]InstalledPatch, error) {
	output, err := commandOutputWithTimeout(patchListTimeout, "rpm", "-qa", "--queryformat", "%{NAME}\t%{VERSION}-%{RELEASE}\n")
	if err != nil {
		return nil, fmt.Errorf("rpm query failed: %w", err)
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
		if err := validateYumPackageName(parts[0]); err != nil {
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
		return nil, fmt.Errorf("rpm query parse failed: %w", err)
	}

	return installed, nil
}

func detectYumManager() (string, error) {
	if _, err := exec.LookPath("dnf"); err == nil {
		return "dnf", nil
	}
	if _, err := exec.LookPath("yum"); err == nil {
		return "yum", nil
	}
	return "", fmt.Errorf("neither dnf nor yum found")
}
