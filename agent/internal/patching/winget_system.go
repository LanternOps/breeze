package patching

import (
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

// machinePassFailedReason is reported when the SYSTEM machine-scope pass could
// not complete: the provider is skipped wholesale, so the user-context pass is
// never attempted and per-user apps are unscanned for a different reason than a
// missing helper session.
const machinePassFailedReason = "machine-scope pass failed; user-context pass not attempted"

const (
	systemWingetScanTimeout    = 120 * time.Second
	systemWingetInstallTimeout = 600 * time.Second
)

// SystemWingetProvider implements PatchProvider by running the resolved
// winget.exe directly from the SYSTEM agent process against MACHINE scope,
// optionally followed by a best-effort user-context pass through the user
// helper for per-user installs (#2727).
//
// Both passes live behind ONE provider ID on purpose. Coverage is computed per
// source BUCKET and a bucket only counts as scanned when every provider feeding
// it succeeded (heartbeat.coveredPatchSources), so a separate `winget-user`
// provider would leave the shared third_party bucket permanently uncovered on
// any machine with nobody logged in — the API would then never sweep stale
// third-party pending rows for the whole fleet of unattended devices. Keeping
// the user pass internal makes coverage semantics byte-identical to before:
// winget is covered iff the SYSTEM machine-scope pass parsed.
type SystemWingetProvider struct {
	wingetPath string
	run        cmdRunner
	// userExec, when non-nil, runs winget inside the interactive user's
	// session. nil on non-Windows and whenever no helper transport exists.
	userExec UserExecFunc

	mu sync.RWMutex
	// userScan records the outcome of the last user-context pass so callers
	// can report that per-user apps were not scanned.
	userScan UserScanStatus
	// userScopeIDs holds the lowercased package IDs the last scan saw ONLY at
	// user scope, so Install/Uninstall can refuse them explicitly.
	userScopeIDs map[string]struct{}
	// machineScanFailure is the sanitized reason the last machine-scope scan
	// failed, "" after a successful one (#12835). See MachineScanReporter.
	machineScanFailure string

	// Verified installs (#14130). sleep spaces the after-reads and now times
	// each winget run, so tests neither wait nor depend on the wall clock.
	// snapshots keeps before-reads on disk; nil keeps nothing.
	sleep     func(time.Duration)
	now       func() time.Time
	snapshots SnapshotStore
	// inFlight holds the snapshot keys an InstallVerified or SettleSnapshot
	// of this process is working on, so verify_packages never settles or
	// discards a snapshot whose install is still running.
	inFlight map[string]struct{}
}

// NewSystemWingetProvider constructs a SystemWingetProvider that invokes the
// given winget executable via run.
func NewSystemWingetProvider(wingetPath string, run cmdRunner) *SystemWingetProvider {
	return &SystemWingetProvider{wingetPath: wingetPath, run: run, sleep: time.Sleep, now: time.Now}
}

// NewSystemWingetProviderWithUserScan constructs a SystemWingetProvider that
// also attempts a user-context scan via userExec. A nil userExec is equivalent
// to NewSystemWingetProvider.
func NewSystemWingetProviderWithUserScan(wingetPath string, run cmdRunner, userExec UserExecFunc) *SystemWingetProvider {
	p := NewSystemWingetProvider(wingetPath, run)
	p.userExec = userExec
	return p
}

var _ PatchProvider = (*SystemWingetProvider)(nil)
var _ UserScopeScanner = (*SystemWingetProvider)(nil)
var _ MachineScanReporter = (*SystemWingetProvider)(nil)

func (p *SystemWingetProvider) ID() string { return "winget" }
func (p *SystemWingetProvider) Name() string {
	return "winget (Windows Package Manager, machine scope)"
}

func systemScanArgs() []string {
	return []string{"upgrade", "--include-unknown", "--scope", "machine",
		"--source", "winget", "--accept-source-agreements", "--disable-interactivity"}
}

func systemInstallArgs(id string) []string {
	return []string{"install", "--exact", "--id", id, "--scope", "machine", "--silent",
		"--accept-package-agreements", "--accept-source-agreements", "--source", "winget", "--disable-interactivity"}
}

// systemUnscopedUpgradeArgs is the #10248 fallback for an already-installed
// package whose `install --scope machine` came back 0x8A15002B. It deliberately
// omits --scope: on an installed package winget applies the scope as a filter
// over the AVAILABLE manifest's installers, and many machine-wide manifests
// (.NET runtimes, VC++ redists, burn/MSI bundles) never declare
// `Scope: machine`, so that filter rejects every installer even when a newer
// version exists. Unscoped, winget matches the installed package's own scope.
// The agent runs as SYSTEM, so the only "user" profile winget can see here is
// SYSTEM's own (S-1-5-18), never an interactive user's. --include-unknown
// mirrors systemScanArgs so a package the scan reported (including one with an
// unknown installed version) is one the upgrade will act on.
func systemUnscopedUpgradeArgs(id string) []string {
	return []string{"upgrade", "--exact", "--id", id, "--include-unknown", "--silent",
		"--accept-package-agreements", "--accept-source-agreements", "--source", "winget", "--disable-interactivity"}
}

func systemUninstallArgs(id string) []string {
	return []string{"uninstall", "--exact", "--id", id, "--scope", "machine", "--silent", "--disable-interactivity"}
}

func systemListArgs() []string {
	return []string{"list", "--scope", "machine", "--source", "winget",
		"--accept-source-agreements", "--disable-interactivity"}
}

func systemIsInstalledArgs(id string) []string {
	return []string{"list", "--exact", "--id", id, "--scope", "machine",
		"--source", "winget", "--accept-source-agreements", "--disable-interactivity"}
}

func (p *SystemWingetProvider) Scan() ([]AvailablePatch, error) {
	stdout, stderr, code, err := p.run(p.wingetPath, systemScanArgs(), systemWingetScanTimeout)
	if err != nil {
		p.recordUserScanStatus(UserScanStatus{Reason: machinePassFailedReason})
		p.recordMachineScanFailure(machineScanStartFailure())
		return nil, fmt.Errorf("winget upgrade failed: %w", err)
	}
	if code != 0 && stdout == "" {
		p.recordUserScanStatus(UserScanStatus{Reason: machinePassFailedReason})
		p.recordMachineScanFailure(wingetExitReason(code))
		return nil, fmt.Errorf("winget upgrade failed (exit %d): %s", code, strings.TrimSpace(stderr))
	}
	patches, parseErr := parseWingetUpgradeOutput(stdout)
	if parseErr != nil {
		// winget exited without a table we could read and without saying it
		// matched nothing (localized column headers, garbled or truncated
		// console-less output, empty stdout on exit 0). We cannot claim to have
		// enumerated this device's third-party packages, so report a skip. A
		// skipped provider is excluded from scan coverage, which stops the
		// server sweeping existing third_party pending rows to "missing" on the
		// strength of a scan that never inspected them (#2726).
		//
		// Both streams are bounded and stdout is included deliberately: on the
		// most common real trigger (localized column headers) stderr is empty,
		// and the unparsable stdout head is the only clue a tech has for why
		// this device keeps reporting a skipped winget scan.
		p.recordUserScanStatus(UserScanStatus{Reason: machinePassFailedReason})
		if errors.Is(parseErr, errWingetSourceFailed) {
			p.recordMachineScanFailure(machineScanSourceFailure())
		} else {
			p.recordMachineScanFailure(machineScanUnreadable(code))
		}
		return nil, fmt.Errorf("%w: %v (exit %d, stdout: %q, stderr: %q)",
			ErrScanSkipped, parseErr, code,
			truncatePatchField(stdout), truncatePatchField(stderr))
	}
	p.recordMachineScanFailure("")
	return p.withUserScope(patches), nil
}

// withUserScope labels the machine-scope results and appends whatever the
// best-effort user-context pass found. The user pass NEVER changes the outcome
// of the machine pass: any failure (no helper configured, no session, IPC
// error, winget error, unparsable output) is recorded in the status and the
// machine results are returned unchanged, exactly as before #2727.
func (p *SystemWingetProvider) withUserScope(machine []AvailablePatch) []AvailablePatch {
	if p.userExec == nil {
		p.recordUserScanStatus(UserScanStatus{
			Reason: "no user-context executor configured",
		})
		return mergeWingetScopes(machine, nil)
	}

	userPatches, err := userWingetScan(p.userExec)
	if err != nil {
		// recordUserScanStatus, NOT recordUserScan: a failed user pass is not
		// evidence that the packages the last successful pass proved to be
		// user-scope have become machine-scope. Clearing the remembered set
		// here would silently re-open the install guard the moment the user
		// logged out.
		p.recordUserScanStatus(UserScanStatus{
			Attempted: true,
			Reason:    truncatePatchDescription(err.Error()),
		})
		return mergeWingetScopes(machine, nil)
	}

	merged := mergeWingetScopes(machine, userPatches)
	p.recordUserScan(UserScanStatus{Attempted: true, Scanned: true}, merged)
	return merged
}

func (p *SystemWingetProvider) recordUserScan(status UserScanStatus, merged []AvailablePatch) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.userScan = status
	p.userScopeIDs = userScopeIDSet(merged)
}

// recordUserScanStatus updates only the reported status, leaving the remembered
// user-scope package IDs intact. Used when the machine pass failed and the
// provider is skipped entirely: the install guard should keep refusing packages
// the last successful scan proved to be user-scope rather than reverting to a
// machine-scope install just because one scan failed.
func (p *SystemWingetProvider) recordUserScanStatus(status UserScanStatus) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.userScan = status
}

// LastUserScan reports whether the most recent scan covered per-user installs.
func (p *SystemWingetProvider) LastUserScan() UserScanStatus {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.userScan
}

// errUserScopeInstallUnsupported guards the detection-only scope of #2727: a
// package the last scan saw only at user scope cannot be remediated by this
// SYSTEM process. Running the machine-scope install anyway would either fail
// with a confusing winget error or install a SECOND, machine-wide copy
// alongside the user's, so it is refused with an explicit message instead.
func (p *SystemWingetProvider) errUserScopeInstallUnsupported(action, patchID string) error {
	return fmt.Errorf("%s %q: package is installed per-user (user scope) and cannot be %sed from the SYSTEM agent context; per-user remediation is not supported yet",
		action, patchID, action)
}

// isUserScopeOnly reports whether the last scan saw patchID only at user scope.
func (p *SystemWingetProvider) isUserScopeOnly(patchID string) bool {
	p.mu.RLock()
	defer p.mu.RUnlock()
	_, ok := p.userScopeIDs[strings.ToLower(patchID)]
	return ok
}

// wingetExitUpdateNotApplicable is APPINSTALLER_CLI_ERROR_UPDATE_NOT_APPLICABLE
// (0x8A15002B): winget found the package already installed and no applicable
// newer installer. From `install --scope machine` that is ambiguous — it also
// means "every newer installer was filtered out by the machine scope" (#10248)
// — so Install only trusts it after an unscoped upgrade agrees.
const wingetExitUpdateNotApplicable uint32 = 0x8A15002B

// isWingetUpdateNotApplicable reports whether a winget exit code is
// UPDATE_NOT_APPLICABLE. Compared as uint32 because the Windows exit code is a
// DWORD that surfaces as 2316632107 or, if narrowed through int32 anywhere,
// -1978335189. The exit code — not stdout text — is the contract (#6910).
func isWingetUpdateNotApplicable(code int) bool {
	return uint32(code) == wingetExitUpdateNotApplicable
}

func (p *SystemWingetProvider) Install(patchID string) (InstallResult, error) {
	if !validWingetPkgID.MatchString(patchID) {
		return InstallResult{}, fmt.Errorf("invalid winget package ID: %q", patchID)
	}
	if p.isUserScopeOnly(patchID) {
		return InstallResult{}, p.errUserScopeInstallUnsupported("install", patchID)
	}
	res, _, err := p.installSequence(patchID, "")
	return res, err
}

// wingetAttempt records the last winget invocation of an install sequence, for
// the structured fields of a verified install (#14130). Install discards it.
type wingetAttempt struct {
	ran      bool   // winget was started and returned an exit code
	code     int    // that exit code
	output   string // its combined stdout and stderr
	timedOut bool   // it ran for the whole timeout (DefaultRunner kills it then)
}

// runTimed is p.run that also reports whether the run used its whole timeout.
// DefaultRunner kills winget at the deadline and returns the killed process's
// exit code with a nil error, so elapsed time is the only signal.
func (p *SystemWingetProvider) runTimed(args []string, timeout time.Duration) (string, string, int, error, bool) {
	now := p.now
	if now == nil {
		now = time.Now
	}
	start := now()
	stdout, stderr, code, err := p.run(p.wingetPath, args, timeout)
	return stdout, stderr, code, err, now().Sub(start) >= timeout
}

// installSequence is Install's winget sequence: the machine-scope install and,
// on 0x8A15002B, the single unscoped upgrade retry (#10248). With version ""
// the arguments, results and errors are exactly Install's. A non-empty
// version is appended as `--version <v>` to both invocations, so what a
// verified install checked against the hold list is what gets installed.
func (p *SystemWingetProvider) installSequence(patchID, version string) (InstallResult, wingetAttempt, error) {
	args := pinVersion(systemInstallArgs(patchID), version)
	stdout, stderr, code, err, timedOut := p.runTimed(args, systemWingetInstallTimeout)
	if err != nil {
		return InstallResult{}, wingetAttempt{timedOut: timedOut}, fmt.Errorf("winget install failed: %w", err)
	}
	combined := strings.TrimSpace(stdout + "\n" + stderr)
	attempt := wingetAttempt{ran: true, code: code, output: combined, timedOut: timedOut}
	if isWingetUpdateNotApplicable(code) {
		// Not proof the package is current (#10248): the machine scope filter
		// may have rejected every installer in a manifest that omits
		// `Scope: machine`. Ask winget again without the scope before
		// reporting already_current.
		return p.upgradeUnscoped(patchID, version, attempt)
	}
	if code != 0 {
		return InstallResult{}, attempt, fmt.Errorf("winget install failed (exit %d): %s", code, combined)
	}
	return wingetInstalledResult(patchID, combined), attempt, nil
}

// pinVersion appends `--version <v>` when version is non-empty.
func pinVersion(args []string, version string) []string {
	if version == "" {
		return args
	}
	return append(args, "--version", version)
}

// upgradeUnscoped runs the single #10248 retry. Only a second 0x8A15002B,
// this time with no scope filter in play, is reported as already_current
// (#6910); any other non-zero exit is a real failure carrying the exit code so
// the server raises an install-failure badge instead of leaving the row
// pending with no explanation. scopedOut is the machine-scope install's own
// output: every outcome carries it so a tech can see that a retry happened and
// what winget said the first time.
func (p *SystemWingetProvider) upgradeUnscoped(patchID, version string, scoped wingetAttempt) (InstallResult, wingetAttempt, error) {
	note := scopedAttemptNote(scoped.output)
	stdout, stderr, code, err, timedOut := p.runTimed(pinVersion(systemUnscopedUpgradeArgs(patchID), version), systemWingetInstallTimeout)
	if err != nil {
		// The retry never ran: the machine-scope install is the last
		// invocation that returned a code.
		scoped.timedOut = scoped.timedOut || timedOut
		return InstallResult{}, scoped, fmt.Errorf("winget upgrade (unscoped retry) failed: %w\n%s", err, note)
	}
	combined := strings.TrimSpace(stdout + "\n" + stderr)
	attempt := wingetAttempt{ran: true, code: code, output: combined, timedOut: timedOut}
	if isWingetUpdateNotApplicable(code) {
		return InstallResult{
			PatchID:    patchID,
			Provider:   "winget",
			Message:    combined + "\n" + note,
			Skipped:    true,
			SkipReason: SkipReasonAlreadyCurrent,
		}, attempt, nil
	}
	if code != 0 {
		return InstallResult{}, attempt, fmt.Errorf("winget upgrade (unscoped retry) failed (exit %d): %s\n%s", code, combined, note)
	}
	// Reboot detection reads only the upgrade's own output (inside
	// wingetInstalledResult), before the note is appended.
	res := wingetInstalledResult(patchID, combined)
	res.Message += "\n" + note
	return res, attempt, nil
}

// scopedAttemptNote records the machine-scope install that preceded the
// unscoped retry. It is appended after the retry's own output so the outcome
// that decided the result leads the message.
func scopedAttemptNote(scopedOut string) string {
	return "[machine-scope install exited 0x8A15002B before this unscoped upgrade: " + scopedOut + "]"
}

// wingetInstalledResult builds the result of a winget run that exited 0.
func wingetInstalledResult(patchID, combined string) InstallResult {
	res := InstallResult{PatchID: patchID, Provider: "winget", Message: combined}
	low := strings.ToLower(combined)
	if strings.Contains(low, "restart") || strings.Contains(low, "reboot") {
		res.RebootRequired = true
	}
	return res
}

func (p *SystemWingetProvider) Uninstall(patchID string) error {
	if !validWingetPkgID.MatchString(patchID) {
		return fmt.Errorf("invalid winget package ID: %q", patchID)
	}
	if p.isUserScopeOnly(patchID) {
		return p.errUserScopeInstallUnsupported("uninstall", patchID)
	}
	_, stderr, code, err := p.run(p.wingetPath, systemUninstallArgs(patchID), systemWingetInstallTimeout)
	if err != nil {
		return fmt.Errorf("winget uninstall failed: %w", err)
	}
	if code != 0 {
		return fmt.Errorf("winget uninstall failed (exit %d): %s", code, strings.TrimSpace(stderr))
	}
	return nil
}

// IsInstalled reports whether id is present on this machine, scoped to
// MACHINE (matching the install/uninstall scope) so it agrees with what
// Install/Uninstall actually act on. Install-only callers use this to decide
// whether to skip a redundant install, never to decide whether to upgrade.
//
// winget exits non-zero when `list --exact --id` finds no match — that is a
// normal "not installed" outcome, not a runner failure, so it is reported as
// (false, nil) rather than an error. Only a failure to invoke the process at
// all (run returning a non-nil err) is treated as an error here.
func (p *SystemWingetProvider) IsInstalled(id string) (bool, error) {
	if !validWingetPkgID.MatchString(id) {
		return false, fmt.Errorf("invalid winget package ID: %q", id)
	}
	stdout, _, code, err := p.run(p.wingetPath, systemIsInstalledArgs(id), systemWingetScanTimeout)
	if err != nil {
		return false, fmt.Errorf("winget list failed: %w", err)
	}
	if code != 0 {
		return false, nil
	}
	return strings.Contains(stdout, id), nil
}

// InstallExact installs (never upgrades) id at MACHINE scope. When version is
// non-empty, --version <v> is appended so winget installs exactly that
// build; an exact-version miss (winget reports "No package found matching
// input criteria" or exits non-zero) is a failure, never a silent fallback to
// latest.
func (p *SystemWingetProvider) InstallExact(id, version string) (InstallResult, error) {
	if !validWingetPkgID.MatchString(id) {
		return InstallResult{}, fmt.Errorf("invalid winget package ID: %q", id)
	}
	res, _, err := p.installExactAttempt(id, version)
	return res, err
}

// installExactAttempt is InstallExact's single winget run, also returning the
// attempt for a verified restore or repair (#14130). id must be valid.
func (p *SystemWingetProvider) installExactAttempt(id, version string) (InstallResult, wingetAttempt, error) {
	args := pinVersion(systemInstallArgs(id), version)
	stdout, stderr, code, err, timedOut := p.runTimed(args, systemWingetInstallTimeout)
	if err != nil {
		return InstallResult{}, wingetAttempt{timedOut: timedOut}, fmt.Errorf("winget install failed: %w", err)
	}
	combined := strings.TrimSpace(stdout + "\n" + stderr)
	attempt := wingetAttempt{ran: true, code: code, output: combined, timedOut: timedOut}
	if code != 0 || strings.Contains(combined, "No package found matching input criteria") {
		return InstallResult{}, attempt, fmt.Errorf("winget install failed (exit %d): %s", code, combined)
	}
	res := InstallResult{PatchID: id, Provider: "winget", Message: combined}
	low := strings.ToLower(combined)
	if strings.Contains(low, "restart") || strings.Contains(low, "reboot") {
		res.RebootRequired = true
	}
	return res, attempt, nil
}

func (p *SystemWingetProvider) GetInstalled() ([]InstalledPatch, error) {
	installed, _, err := p.GetInstalledWithCompleteness()
	return installed, err
}

// GetInstalledWithCompleteness: `winget list --scope machine --source winget`
// lists every machine-scope package winget correlates with its source, so a
// clean run is complete (#14480). A non-zero exit may have cut the listing
// short; output without the English table header (another display language,
// or a message such as "No installed package found" instead of a table)
// parses as nothing; a row whose Id could not be read is dropped. None of
// these is complete, and none is an error.
func (p *SystemWingetProvider) GetInstalledWithCompleteness() ([]InstalledPatch, bool, error) {
	stdout, stderr, code, err := p.run(p.wingetPath, systemListArgs(), systemWingetScanTimeout)
	if err != nil {
		return nil, false, fmt.Errorf("winget list failed: %w", err)
	}
	if code != 0 && stdout == "" {
		return nil, false, fmt.Errorf("winget list failed (exit %d): %s", code, strings.TrimSpace(stderr))
	}
	installed, rejected := parseWingetListOutputCounted(stdout)
	// winget list has no date column; the package's Uninstall key may (#9723).
	withUninstallInstallDates(installed, p.ID())
	var incomplete string
	switch {
	case code != 0:
		incomplete = fmt.Sprintf("winget list exited %d", code)
	case findColumnBoundaries(visibleWingetLines(stdout), []string{"Name", "Id", "Version"}) == nil:
		incomplete = "winget list output has no readable table"
	case len(rejected) > 0:
		incomplete = fmt.Sprintf("winget list had %d unreadable row(s)", len(rejected))
	}
	if incomplete != "" {
		if len(rejected) > 0 {
			// A rejected row is a package that is installed but missing from
			// the report, so the listing stays incomplete (sweeping on it would
			// mark that package removed). Name the rows so an id the parser
			// should accept can be found from the log (#14566).
			log.Warn("winget installed list not complete; installed third-party rows will not be swept this scan",
				"reason", incomplete,
				"rejectedCount", len(rejected),
				"rejectedIds", rejectedWingetIDsForLog(rejected))
		} else {
			log.Info("winget installed list not complete; installed third-party rows will not be swept this scan",
				"reason", incomplete)
		}
		return installed, false, nil
	}
	return installed, true, nil
}
