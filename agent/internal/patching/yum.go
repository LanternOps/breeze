package patching

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/procspawn"
)

const (
	// yumEveryRepository makes a check fail when any enabled repository cannot
	// be read. Without it dnf and yum leave out a repository marked
	// skip_if_unavailable, exit 0, and with -q say nothing about it: a machine
	// that reached none of them looks exactly like one that is up to date.
	yumEveryRepository = "--setopt=*.skip_if_unavailable=0"

	// yumFreshIndex makes yum 3 (CentOS 7, Amazon Linux 2) ask every repository
	// for its index. Otherwise it answers from lists that can be hours old, and
	// says nothing about a repository that is away (yumOldListsProblem).
	yumFreshIndex = "--setopt=*.metadata_expire=0"

	// yumNoExpireFilter overrules metadata_expire_filter=read-only:future of a
	// repository, with which yumFreshIndex has no effect.
	yumNoExpireFilter = "--setopt=*.metadata_expire_filter=never"

	// yumNoForcedSkip stops yum 3 from setting skip_if_unavailable itself, after
	// yumEveryRepository, for a repository whose certificate file is missing.
	yumNoForcedSkip = "--setopt=*.ssl_check_cert_permissions=0"

	// dnfExcludedToo also finds a package that the configuration excludes, or that
	// the versionlock plugin holds. dnf 4 knows "all", dnf 5 "*"; each ignores the
	// other one.
	dnfExcludedToo = "--setopt=disable_excludes=all,*"

	// yumKeepMessages overrules an errorlevel of 0 in yum.conf, with which yum 3
	// does not say what it could not read.
	yumKeepMessages = "--errorlevel=2"

	// yumNoOldIndex makes yum 3 fail when no mirror of a repository gave its
	// index, where it would use the one it has. The value must be empty: yum
	// takes "0" as a text, which counts as on.
	yumNoOldIndex = "--setopt=*.timestamp_check="

	// yumSystemLookupTimeout bounds the lookup that follows the check. It reads
	// only the metadata the check has just cached (-C).
	yumSystemLookupTimeout = 45 * time.Second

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

// runYumCommand returns stderr of a success too: yum 3 exits 0 when it could
// not read a repository. The C locale keeps its messages untranslated.
func runYumCommand(timeout time.Duration, name string, args ...string) ([]byte, []byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	cmd := procspawn.CommandContext(ctx, name, args...)
	if name == "yum" {
		cmd.Env = append(os.Environ(), "LC_ALL=C", "LANGUAGE=C")
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	if ctx.Err() != nil {
		return nil, nil, fmt.Errorf("%s timed out: %w", name, ctx.Err())
	}
	return stdout.Bytes(), stderr.Bytes(), err
}

func (y *YumProvider) ID() string {
	return "yum"
}

func (y *YumProvider) Name() string {
	return "YUM/DNF"
}

// Scan lists the available updates.
//
// A complete scan is the server's proof that an update it does not list is gone.
// So the check must have read every enabled repository, and the repositories are
// tested once more (sourceProblem), also when there are updates: a third-party
// repository can have one.
// When a repository could not be read, the updates of the others are listed all
// the same and returned with a *ScanDegradedError, as apt does (#13263).
func (y *YumProvider) Scan() ([]AvailablePatch, error) {
	mgr, err := y.detect()
	if err != nil {
		return nil, err
	}

	var problem string
	check := []string{"check-update", "-q", yumEveryRepository}
	if mgr == "yum" {
		check = append(check, yumFreshIndex, yumNoExpireFilter, yumNoForcedSkip, yumKeepMessages)
		// Before the check: one after it could find an address that the check did
		// not have yet. yum keeps the mirror list that it finds here.
		problem = y.noAddressProblem()
	}
	output, stderr, runErr := y.run(patchScanTimeout, mgr, check...)
	updates, err := yumCheckResult(runErr)
	if _, exited := commandExitCode(runErr); err != nil && exited {
		problem = "a package repository could not be read, updates may be missing: " + yumRepositoryProblem(stderr, runErr)
		output, stderr, runErr = y.run(patchScanTimeout, mgr, "check-update", "-q")
		updates, err = yumCheckResult(runErr)
	}
	if err != nil {
		return nil, fmt.Errorf("%s check-update failed: %w (%s)", mgr, err, yumRepositoryProblem(stderr, err))
	}
	if problem == "" && mgr == "yum" {
		problem = yumOldListsProblem(stderr, output)
		if yumOnlyIndexesFailed(stderr, output) {
			again, stderr, runErr := y.run(patchScanTimeout, mgr, append(check, yumNoOldIndex)...)
			if found, err := yumCheckResult(runErr); err == nil {
				output, updates, problem = again, found, ""
				if !yumOnlyIndexesFailed(stderr, again) {
					problem = yumOldListsProblem(stderr, again)
				}
			}
		}
	}

	patches, err := parseYumUpdates(output)
	if err != nil {
		return nil, fmt.Errorf("%s check-update parse failed: %w", mgr, err)
	}
	if len(patches) > 0 {
		markYumSecurity(patches, y.securityPackages(mgr))
	} else if updates {
		return nil, fmt.Errorf("%s check-update reported updates, but none could be read", mgr)
	}
	if problem == "" {
		problem = y.sourceProblem(mgr, len(patches) == 0)
	}

	if problem != "" {
		return patches, &ScanDegradedError{Err: errors.New(problem)}
	}
	return patches, nil
}

// yumCheckResult reads the outcome of check-update, which exits with 100 when
// updates are available and with 0 when there are none.
func yumCheckResult(err error) (updates bool, _ error) {
	if code, ok := commandExitCode(err); ok && code == yumUpdatesAvailable {
		return true, nil
	}
	return false, err
}

// dnfSystemPackages are packages of which a repository of the system has at least
// one. The base repository of every distribution of the family has them all, and a
// mirror that leaves some out has the others. Not the release package: a mirror is
// likely to leave that one out, and extras-common of CentOS Stream has some.
var dnfSystemPackages = []string{"bash", "coreutils", "glibc"}

// sourceProblem returns why a check that read every repository does not show that
// the updates it leaves out are gone, or "" when it does:
//
//   - no enabled repository carries the operating system itself. An unregistered
//     RHEL with only EPEL enabled finds nothing for the system, and dnf 5 exits 0
//     even with no repository at all; or
//   - the list is empty and Amazon Linux 2023 is pinned to the release it was
//     installed from. Its repositories never offer anything newer, so the newest
//     release is asked.
//
// yum 3 is not tested here: it has no repoquery command, and it refuses to run
// without a repository. Whether it read them is the question of
// yumOldListsProblem and noAddressProblem.
func (y *YumProvider) sourceProblem(mgr string, empty bool) string {
	if mgr != "dnf" {
		return ""
	}
	system, stderr, err := y.run(yumSystemLookupTimeout, mgr, append([]string{"-q", "-C", dnfExcludedToo, "repoquery"}, dnfSystemPackages...)...)
	if err != nil {
		return "could not tell whether an enabled repository carries the operating system: " + yumRepositoryProblem(stderr, err)
	}
	if !dnfHasInstallable(system) {
		return "no enabled repository carries the operating system, so its updates are not known"
	}
	if !empty || !strings.Contains(string(system), ".amzn2023.") {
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

// yumOldListsProblem returns why a check of yum 3 that ended well did not read
// every repository, or "" when it did. yum 3 keeps the lists it has when a
// repository cannot be reached (also with skip_if_unavailable=0) or answers with
// something else, such as the page of a sign-in portal. It says so on stderr, one
// line for each address, and exits 0 or 100 as always.
//
// Without the metalink of a repository (EPEL has one) it does not ask any mirror
// and says only that. Amazon Linux 2 prints this message to stdout. A mirror list
// that is away is no problem while yum has an older one (noAddressProblem).
//
// It names every address that failed, also when another mirror of the same
// repository answered (yumOnlyIndexesFailed).
func yumOldListsProblem(stderr, stdout []byte) string {
	var failed []string
	metalink := false
	for line := range strings.Lines(string(stderr) + "\n" + string(stdout)) {
		reason := metalink // the line after a message about a metalink
		metalink = strings.HasPrefix(line, "Could not get metalink ") || strings.HasPrefix(line, "Could not parse metalink ")
		unread := strings.Contains(line, "://") && strings.Contains(line, ": [Errno ")
		if unread || metalink || reason || strings.HasPrefix(line, "Not using downloaded ") {
			failed = append(failed, line)
		}
	}
	if len(failed) == 0 {
		return ""
	}
	return "a package repository could not be read, updates may be missing: " +
		yumRepositoryProblem([]byte(strings.Join(failed, "")), nil)
}

// dnfHasInstallable reports whether the output of repoquery has a package to
// install. Oracle Linux keeps source packages in the same repositories, so its
// AppStream has a glibc of the architecture "src" and no other.
func dnfHasInstallable(output []byte) bool {
	for line := range strings.Lines(string(output)) {
		name := strings.TrimSpace(line)
		if name != "" && !strings.HasSuffix(name, ".src") && !strings.HasSuffix(name, ".nosrc") {
			return true
		}
	}
	return false
}

// noAddressProblem returns why yum 3 cannot ask a repository at all, or "" when it
// has an address for every one. Without one check-update uses the lists it has and
// ends well; only the plugin fastestmirror, which CentOS 7 has, makes it fail. That
// happens when the mirror list cannot be read and none is kept: yum deletes the
// one it has whenever it ends with an error, such as the check with
// yumNoOldIndex. With a sign-in page for a list it does not even print a message.
//
// repolist fails in every case. It needs the full output (-v, which also overrules
// errorlevel) to look at the addresses, and does not ask for an index that is stored.
func (y *YumProvider) noAddressProblem() string {
	stdout, stderr, err := y.run(patchScanTimeout, "yum", "repolist", "-v", yumEveryRepository, yumNoForcedSkip)
	if err == nil {
		return ""
	}
	var reason []string
	list := false
	for line := range strings.Lines(string(stdout) + "\n" + string(stderr)) {
		cause := list // the line after a message about a mirror list
		list = strings.HasPrefix(line, "Could not retrieve mirrorlist ")
		if list || cause || strings.HasPrefix(line, "Cannot find a valid baseurl ") {
			reason = append(reason, line)
		}
	}
	// Without these lines it is another failure, and all of it counts.
	if len(reason) > 0 {
		stderr = []byte(strings.Join(reason, ""))
	}
	return "a package repository could not be read, updates may be missing: " + yumRepositoryProblem(stderr, err)
}

// yumOnlyIndexesFailed reports whether all that yum 3 could not read are index
// files. Then a check with yumNoOldIndex tells a dead mirror from a repository
// that is away. It is not for the other problems: yum would replace its lists by
// the page of a sign-in portal.
func yumOnlyIndexesFailed(stderr, stdout []byte) bool {
	index := false
	for line := range strings.Lines(string(stderr) + "\n" + string(stdout)) {
		if yumOldListsProblem([]byte(line), nil) == "" {
			continue
		}
		if !strings.Contains(line, "/repodata/repomd.xml: [Errno ") && !strings.Contains(line, "/repodata/repomd.xml?") {
			return false
		}
		index = true
	}
	return index
}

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
	return truncatePatchDescription(withoutURLCredentials(strings.Join(lines, " ")))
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

		// An update is listed as name.architecture. Other lines are messages:
		// yum of Amazon Linux 2 prints some to stdout.
		pkgArch := fields[0]
		idx := strings.LastIndex(pkgArch, ".")
		if idx <= 0 || idx == len(pkgArch)-1 {
			continue
		}
		name := pkgArch[:idx]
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
