package patching

import (
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Outcome vocabulary of a verified install (#14130, spec §6.1). Only
// OutcomeMissing is damage.
const (
	// OutcomeUpdated: present after, and winget no longer offers the version
	// it offered before.
	OutcomeUpdated = "updated"
	// OutcomeUnchanged: present after, same installed version, same offer.
	OutcomeUnchanged = "unchanged"
	// OutcomeMissing: present before; absent after on every read and every
	// Uninstall key recorded before is gone.
	OutcomeMissing = "missing"
	// OutcomeOther: present after, but neither updated nor unchanged.
	OutcomeOther = "other"
	// OutcomeUnverified: anything that could not be told.
	OutcomeUnverified = "unverified"
)

// After a negative after-read the package is read again at these offsets from
// that first read (+15 s, +60 s): some installers return before they finish.
var afterReadRetryOffsets = []time.Duration{15 * time.Second, 60 * time.Second}

// VerifiedInstallRequest is one package of an install_patches command sent
// with outcomeVerification >= 1.
type VerifiedInstallRequest struct {
	CommandID        string
	PackageID        string
	ExpectedVersion  string // the server's version from its last scan; echoed, never acted on
	HeldVersions     []string
	RestoreOnMissing bool
	PatchRef         map[string]string // id, source, externalId, title; kept in the snapshot
	// BeforeInstall is the restore-point hook. It is called once, and only
	// when an install is about to run (never for a held skip).
	BeforeInstall func()
}

// RestoreReport describes the one restore attempt after a missing outcome.
type RestoreReport struct {
	Attempted         bool
	Version           string
	Result            string // RestoreResultRestored | RestoreResultFailed
	WingetCode        string
	InstallerExitCode *int
}

// Restore results.
const (
	RestoreResultRestored = "restored"
	RestoreResultFailed   = "failed"
)

// VerifiedInstallResult is a verified install's result. It never collapses to
// a bare error: Err carries what Install would have returned, and the
// structured fields survive every path (spec §6.3).
type VerifiedInstallResult struct {
	InstallResult // PatchID, Provider, Skipped, SkipReason, RebootRequired, Message
	Err           error

	Outcome           string
	FromVersion       string // installed version in the before-read, "" if unread
	ExpectedVersion   string
	ActedVersion      string // the version pinned; "" when nothing was pinned or run
	ToVersion         string // installed version in the after-read
	WingetCode        string // last install invocation, "0x%08X"; "" when none returned
	InstallerExitCode *int   // only when winget printed one
	TimedOut          bool
	Restore           *RestoreReport
}

var _ VerifiedInstaller = (*SystemWingetProvider)(nil)

// classifyOutcome applies spec §6.1. Only winget's own before and after views
// are compared; no registry version is ever compared with a winget one, and no
// version string is normalised (the same release can read "24.09" from an EXE
// install and "24.09.00.0" from an MSI one).
func classifyOutcome(before, after PackageRead, registryRecorded, registryGone bool) string {
	switch {
	case before.State != PackagePresent:
		return OutcomeUnverified
	case after.State == PackageUnknown:
		return OutcomeUnverified
	case after.State == PackageAbsent && registryRecorded && registryGone:
		return OutcomeMissing
	case after.State == PackageAbsent:
		return OutcomeUnverified
	case before.AvailableVersion != "" && after.AvailableVersion != before.AvailableVersion:
		return OutcomeUpdated
	case before.InstalledVersion != "" && before.InstalledVersion == after.InstalledVersion &&
		before.AvailableVersion != "" && after.AvailableVersion == before.AvailableVersion:
		return OutcomeUnchanged
	default:
		return OutcomeOther
	}
}

// SetSnapshotStore sets where before-reads are kept. nil keeps nothing on
// disk: outcomes are still classified, but a restart mid-install loses them.
func (p *SystemWingetProvider) SetSnapshotStore(s SnapshotStore) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.snapshots = s
}

func (p *SystemWingetProvider) snapshotStore() SnapshotStore {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.snapshots
}

func (p *SystemWingetProvider) saveSnapshot(snap OutcomeSnapshot) {
	store := p.snapshotStore()
	if store == nil {
		return
	}
	if err := store.Save(snap); err != nil {
		// The install still runs: the outcome is classified in memory, and only
		// a restart before the after-read would lose it.
		log.Warn("saving patch outcome snapshot failed; continuing without it",
			"package", snap.PackageID, "phase", snap.Phase, "error", err.Error())
	}
}

func (p *SystemWingetProvider) deleteSnapshot(snap OutcomeSnapshot) {
	store := p.snapshotStore()
	if store == nil {
		return
	}
	if err := store.Delete(snap.CommandID, snap.Provider, snap.PackageID); err != nil {
		log.Warn("deleting patch outcome snapshot failed", "package", snap.PackageID, "error", err.Error())
	}
}

func (p *SystemWingetProvider) sleepFor(d time.Duration) {
	if p.sleep == nil {
		time.Sleep(d)
		return
	}
	p.sleep(d)
}

// recordRegistry returns the Uninstall keys of the app winget associates with
// the package. A read error records nothing, which can only make a later
// negative unverified, never missing.
func recordRegistry(before PackageRead) []RegistryRef {
	if before.State != PackagePresent {
		return nil
	}
	refs, err := matchUninstallEntries(before.Name)
	if err != nil {
		log.Warn("reading Uninstall keys for a verified install failed; a missing outcome cannot be corroborated",
			"error", err.Error())
		return nil
	}
	return refs
}

// heldVersion reports whether v is on held (trimmed, case-insensitive).
func heldVersion(v string, held []string) bool {
	v = strings.TrimSpace(v)
	for _, h := range held {
		if strings.EqualFold(strings.TrimSpace(h), v) {
			return true
		}
	}
	return false
}

func anyHeld(held []string) bool {
	for _, h := range held {
		if strings.TrimSpace(h) != "" {
			return true
		}
	}
	return false
}

// InstallVerified reads the package, checks the version winget offers against
// the held list, installs exactly that version, reads again on every exit path
// and classifies the result (#14130).
func (p *SystemWingetProvider) InstallVerified(req VerifiedInstallRequest) VerifiedInstallResult {
	id := req.PackageID
	res := VerifiedInstallResult{
		InstallResult:   InstallResult{PatchID: id, Provider: "winget"},
		Outcome:         OutcomeUnverified,
		ExpectedVersion: req.ExpectedVersion,
	}
	if !validWingetPkgID.MatchString(id) {
		res.Err = fmt.Errorf("invalid winget package ID: %q", id)
		return res
	}
	if p.isUserScopeOnly(id) {
		res.Err = p.errUserScopeInstallUnsupported("install", id)
		return res
	}
	key := snapshotKey(req.CommandID, "winget", id)
	if !p.beginInFlight(key) {
		res.Err = fmt.Errorf("%w: %s", ErrSnapshotInFlight, id)
		return res
	}
	defer p.endInFlight(key)

	before := p.ReadPackage(id)
	res.FromVersion = before.InstalledVersion
	snap := OutcomeSnapshot{
		CommandID:        req.CommandID,
		Provider:         "winget",
		PackageID:        id,
		PatchRef:         req.PatchRef,
		Before:           before,
		Registry:         recordRegistry(before),
		ExpectedVersion:  req.ExpectedVersion,
		RestoreOnMissing: req.RestoreOnMissing,
		Phase:            SnapshotPhaseBefore,
	}
	p.saveSnapshot(snap)

	offered := usableOfferedVersion(id, before.AvailableVersion)
	switch {
	case offered != "" && heldVersion(offered, req.HeldVersions):
		p.deleteSnapshot(snap)
		res.Skipped = true
		res.SkipReason = SkipReasonVersionHeld
		res.Message = fmt.Sprintf("version %s of %s is held; nothing was installed", offered, id)
		return res
	case offered == "" && anyHeld(req.HeldVersions):
		p.deleteSnapshot(snap)
		res.Skipped = true
		res.SkipReason = SkipReasonVersionUnreadable
		res.Message = fmt.Sprintf("versions of %s are held and the version winget offers could not be read; nothing was installed", id)
		return res
	}

	if req.BeforeInstall != nil {
		req.BeforeInstall()
	}
	snap.Phase = SnapshotPhaseInstalling
	snap.ActedVersion = offered
	snap.SavedAt = p.clock()
	p.saveSnapshot(snap)
	res.ActedVersion = offered

	installRes, attempt, err := p.installSequence(id, offered)
	if installRes.PatchID != "" {
		res.InstallResult = installRes
	}
	res.Err = err
	res.TimedOut = attempt.timedOut
	if attempt.ran {
		res.WingetCode = formatWingetCode(attempt.code)
		res.InstallerExitCode = parseInstallerExitCode(attempt.output)
	}
	return p.settle(snap, res, true)
}

// settle runs the after-reads, classifies against the snapshot's before-read
// and, unless the result must be settled again after a reboot, deletes the
// snapshot.
func (p *SystemWingetProvider) settle(snap OutcomeSnapshot, res VerifiedInstallResult, restoreAllowed bool) VerifiedInstallResult {
	after := p.readAfter(snap)
	gone := false
	if after.State == PackageAbsent && len(snap.Registry) > 0 {
		var err error
		gone, err = registryRefsGone(snap.Registry)
		if err != nil {
			log.Warn("reading Uninstall keys after a verified install failed; not treating the package as missing",
				"package", snap.PackageID, "error", err.Error())
			gone = false
		}
	}
	res.ToVersion = after.InstalledVersion
	res.Outcome = classifyOutcome(snap.Before, after, len(snap.Registry) > 0, gone)
	log.Info("verified install outcome", "package", snap.PackageID, "outcome", res.Outcome,
		"fromVersion", res.FromVersion, "actedVersion", res.ActedVersion, "toVersion", res.ToVersion,
		"wingetCode", res.WingetCode, "timedOut", res.TimedOut)
	if res.Outcome == OutcomeMissing && restoreAllowed {
		res.Restore = p.restore(snap)
	}

	// The installer may finish, or fail, only after the reboot; the server's
	// sweep sends verify_packages once it has happened and the snapshot is
	// settled then (spec §6.2).
	if res.RebootRequired && (res.Outcome == OutcomeUnverified || res.Outcome == OutcomeUnchanged) {
		return res
	}
	p.deleteSnapshot(snap)
	return res
}

// readAfter reads the package, and after a negative read reads again at
// +15 s and +60 s, stopping at the first read that is not absent. The re-reads
// run only when the outcome could be missing (present before, Uninstall keys
// recorded): otherwise no re-read can change it.
func (p *SystemWingetProvider) readAfter(snap OutcomeSnapshot) PackageRead {
	after := p.ReadPackage(snap.PackageID)
	if after.State != PackageAbsent || snap.Before.State != PackagePresent || len(snap.Registry) == 0 {
		return after
	}
	return p.rereadWhileAbsent(snap.PackageID, after)
}

// rereadWhileAbsent reads again at +15 s and +60 s after the negative read
// first, returning the first read that is not absent, or the last one.
func (p *SystemWingetProvider) rereadWhileAbsent(id string, first PackageRead) PackageRead {
	after := first
	var waited time.Duration
	for _, at := range afterReadRetryOffsets {
		p.sleepFor(at - waited)
		waited = at
		after = p.ReadPackage(id)
		if after.State != PackageAbsent {
			return after
		}
	}
	return after
}

func (p *SystemWingetProvider) clock() time.Time {
	if p.now == nil {
		return time.Now().UTC()
	}
	return p.now().UTC()
}

// usableOfferedVersion returns winget's Available cell when it is one version
// token, else "". It becomes the value of --version, so anything else (a
// value starting with "-", a "< x" placeholder) is treated as unreadable.
func usableOfferedVersion(id, available string) string {
	v := strings.TrimSpace(available)
	if v == "" || validWingetVersion.MatchString(v) {
		return v
	}
	log.Warn("ignoring a version winget offers that is not one version token", "package", id)
	return ""
}

// installerExitCodeLine matches winget's English "Installer failed with exit
// code: <n>" line. The lab saw no installer failure, so this format is not
// captured; anything it does not match leaves the code unset.
var installerExitCodeLine = regexp.MustCompile(`(?i)installer failed with exit code:?\s*(0x[0-9a-f]{1,8}|-?[0-9]{1,10})\b`)

// parseInstallerExitCode returns the installer's own exit code when winget
// printed one, else nil. A hex code is read as a signed 32-bit value, the way
// Windows reports it.
func parseInstallerExitCode(output string) *int {
	m := installerExitCodeLine.FindStringSubmatch(output)
	if m == nil {
		return nil
	}
	raw := strings.ToLower(m[1])
	var n int64
	if hex, ok := strings.CutPrefix(raw, "0x"); ok {
		u, err := strconv.ParseUint(hex, 16, 32)
		if err != nil {
			return nil
		}
		n = int64(u)
	} else {
		d, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			return nil
		}
		n = d
	}
	// Windows exit codes are DWORDs: a value above MaxInt32 (an unsigned
	// HRESULT) is reported as the signed 32-bit value Windows uses.
	if n > math.MaxInt32 && n <= math.MaxUint32 {
		n -= 1 << 32
	}
	if n < math.MinInt32 || n > math.MaxInt32 {
		return nil
	}
	v := int(n)
	return &v
}

// validWingetVersion bounds a version string that is passed to winget as the
// value of --version: one token of version characters. It rejects winget's
// "Unknown"-style placeholders only by the explicit check in restorableVersion.
var validWingetVersion = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+\-]{0,127}$`)

// restorableVersion reports whether the before-read's version can be
// reinstalled: a concrete version string ("Unknown" and "< x" are what winget
// prints when it cannot tell) that is not the version that just failed.
func restorableVersion(version, acted string) bool {
	return validWingetVersion.MatchString(version) &&
		!strings.EqualFold(version, "unknown") &&
		!strings.EqualFold(version, acted)
}

// restore reinstalls the version the machine ran before, once, after a
// missing outcome (spec §6.5). It runs only when the payload asked for it, an
// install actually ran (phase installing), and the before version is
// restorable. The version that just failed is never retried. Result is
// restored only when a read afterwards finds the package present. nil means
// no restore was attempted.
func (p *SystemWingetProvider) restore(snap OutcomeSnapshot) *RestoreReport {
	version := strings.TrimSpace(snap.Before.InstalledVersion)
	if !snap.RestoreOnMissing || snap.Phase != SnapshotPhaseInstalling || !restorableVersion(version, snap.ActedVersion) {
		return nil
	}
	report := &RestoreReport{Attempted: true, Version: version, Result: RestoreResultFailed}
	// Saved before the install runs, so a restart mid-restore can never lead
	// to a second restore when the snapshot is settled again.
	snap.Phase = SnapshotPhaseRestoring
	snap.SavedAt = p.clock()
	p.saveSnapshot(snap)
	_, attempt, err := p.installExactAttempt(snap.PackageID, version)
	if attempt.ran {
		report.WingetCode = formatWingetCode(attempt.code)
		report.InstallerExitCode = parseInstallerExitCode(attempt.output)
	}
	after := p.ReadPackage(snap.PackageID)
	if after.State == PackagePresent {
		report.Result = RestoreResultRestored
	}
	errText := ""
	if err != nil {
		errText = err.Error()
	}
	log.Warn("ran the one restore install after a missing outcome", "package", snap.PackageID,
		"version", version, "result", report.Result, "wingetCode", report.WingetCode, "error", errText)
	return report
}

// SettleSnapshot classifies a snapshot saved by an earlier process, after a
// restart (plan P5): the saved before-read and Uninstall keys stand in for the
// before-read, then the after-reads, classification, restore and snapshot
// deletion run as they do at the end of InstallVerified.
func (p *SystemWingetProvider) SettleSnapshot(snap OutcomeSnapshot) VerifiedInstallResult {
	res := VerifiedInstallResult{
		InstallResult:   InstallResult{PatchID: snap.PackageID, Provider: "winget"},
		Outcome:         OutcomeUnverified,
		FromVersion:     snap.Before.InstalledVersion,
		ExpectedVersion: snap.ExpectedVersion,
		ActedVersion:    snap.ActedVersion,
	}
	if !validWingetPkgID.MatchString(snap.PackageID) {
		res.Err = fmt.Errorf("invalid winget package ID: %q", snap.PackageID)
		p.deleteSnapshot(snap)
		return res
	}
	now := p.clock()
	age := now.Sub(snap.SavedAt)
	if snap.SavedAt.After(now) || age > SnapshotMaxAge {
		// The agent never writes a snapshot dated ahead of its clock, and one
		// older than the store keeps cannot describe the machine now.
		log.Warn("discarding a patch outcome snapshot whose saved time is out of range", "package", snap.PackageID,
			"savedAt", snap.SavedAt.Format(time.RFC3339))
		p.deleteSnapshot(snap)
		res.Err = fmt.Errorf("%w: %s", ErrSnapshotDiscarded, snap.PackageID)
		return res
	}
	if age < snapshotSettleMinAge {
		// After a restart the original installer can still be running; an
		// after-read now could catch its uninstall step. A later verify
		// settles it.
		res.Err = fmt.Errorf("%w: %s", ErrSnapshotTooYoung, snap.PackageID)
		return res
	}
	key := snapshotKey(snap.CommandID, snap.Provider, snap.PackageID)
	if !p.beginInFlight(key) {
		res.Err = fmt.Errorf("%w: %s", ErrSnapshotInFlight, snap.PackageID)
		return res
	}
	defer p.endInFlight(key)
	// A snapshot older than a day may predate a deliberate uninstall by a
	// tech or the user; it is classified but nothing is reinstalled.
	return p.settle(snap, res, age <= snapshotRestoreMaxAge)
}

// Settling a saved snapshot: not before the install it belongs to must have
// ended (two winget installs plus margin), and restore only within a day.
const (
	snapshotSettleMinAge  = 2*systemWingetInstallTimeout + 5*time.Minute
	snapshotRestoreMaxAge = 24 * time.Hour
)

// ErrSnapshotDiscarded: the snapshot was out of range and has been deleted
// without being settled.
var ErrSnapshotDiscarded = errors.New("the patch outcome snapshot was discarded")

// ErrSnapshotTooYoung: the install the snapshot belongs to may still be
// running; the snapshot is left for a later verify.
var ErrSnapshotTooYoung = errors.New("the install this snapshot belongs to may still be running")

// ErrSnapshotInFlight: an install or settle of this process is still working
// on the snapshot, so it is neither settled nor discarded now.
var ErrSnapshotInFlight = errors.New("the install this snapshot belongs to is still running")

func snapshotKey(commandID, provider, packageID string) string {
	return commandID + "\x00" + strings.ToLower(provider) + "\x00" + strings.ToLower(packageID)
}

func (p *SystemWingetProvider) beginInFlight(key string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, busy := p.inFlight[key]; busy {
		return false
	}
	if p.inFlight == nil {
		p.inFlight = map[string]struct{}{}
	}
	p.inFlight[key] = struct{}{}
	return true
}

func (p *SystemWingetProvider) endInFlight(key string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.inFlight, key)
}

func (p *SystemWingetProvider) inFlightCount() int {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return len(p.inFlight)
}

// DiscardSnapshot deletes a snapshot that will not be settled (an older one
// for a package whose newest snapshot was settled). It refuses one whose
// install or settle is still running.
func (p *SystemWingetProvider) DiscardSnapshot(snap OutcomeSnapshot) error {
	store := p.snapshotStore()
	if store == nil {
		return nil
	}
	key := snapshotKey(snap.CommandID, snap.Provider, snap.PackageID)
	if !p.beginInFlight(key) {
		return fmt.Errorf("%w: %s", ErrSnapshotInFlight, snap.PackageID)
	}
	defer p.endInFlight(key)
	return store.Delete(snap.CommandID, snap.Provider, snap.PackageID)
}

// Snapshots returns the snapshot store, or nil.
func (p *SystemWingetProvider) Snapshots() SnapshotStore { return p.snapshotStore() }

// RepairPackage installs a named version, or the latest, then reads the
// package once (spec §6.6). The hold check is Task 4's: a named held version,
// or a held offered version when asked for "latest", skips; so does "latest"
// with versions held and no readable offer. Outcome (C3, kind repair):
// updated when present afterwards, missing when absent, else unverified.
func (p *SystemWingetProvider) RepairPackage(id, version string, held []string) VerifiedInstallResult {
	version = strings.TrimSpace(version)
	res := VerifiedInstallResult{InstallResult: InstallResult{PatchID: id, Provider: "winget"}, Outcome: OutcomeUnverified}
	if !validWingetPkgID.MatchString(id) {
		res.Err = fmt.Errorf("invalid winget package ID: %q", id)
		return res
	}
	if version != "" && !validWingetVersion.MatchString(version) {
		res.Err = fmt.Errorf("invalid version: %q", version)
		return res
	}
	if p.isUserScopeOnly(id) {
		res.Err = p.errUserScopeInstallUnsupported("install", id)
		return res
	}

	var (
		installRes InstallResult
		attempt    wingetAttempt
		err        error
	)
	if version != "" {
		if heldVersion(version, held) {
			res.Skipped, res.SkipReason = true, SkipReasonVersionHeld
			res.Message = fmt.Sprintf("version %s of %s is held; nothing was installed", version, id)
			return res
		}
		res.ActedVersion = version
		installRes, attempt, err = p.installExactAttempt(id, version)
	} else {
		current := p.ReadPackage(id)
		res.FromVersion = current.InstalledVersion
		offered := usableOfferedVersion(id, current.AvailableVersion)
		switch {
		case offered != "" && heldVersion(offered, held):
			res.Skipped, res.SkipReason = true, SkipReasonVersionHeld
			res.Message = fmt.Sprintf("version %s of %s is held; nothing was installed", offered, id)
			return res
		case offered == "" && anyHeld(held):
			res.Skipped, res.SkipReason = true, SkipReasonVersionUnreadable
			res.Message = fmt.Sprintf("versions of %s are held and the version winget offers could not be read; nothing was installed", id)
			return res
		case offered != "":
			res.ActedVersion = offered
			installRes, attempt, err = p.installSequence(id, offered)
		default:
			installRes, attempt, err = p.installExactAttempt(id, "")
		}
	}
	if installRes.PatchID != "" {
		res.InstallResult = installRes
	}
	res.Err = err
	res.TimedOut = attempt.timedOut
	if attempt.ran {
		res.WingetCode = formatWingetCode(attempt.code)
		res.InstallerExitCode = parseInstallerExitCode(attempt.output)
	}
	after := p.ReadPackage(id)
	if after.State == PackageAbsent {
		// "Still absent" needs the same three reads as a missing install.
		after = p.rereadWhileAbsent(id, after)
	}
	res.ToVersion = after.InstalledVersion
	switch after.State {
	case PackagePresent:
		res.Outcome = OutcomeUpdated
	case PackageAbsent:
		res.Outcome = OutcomeMissing
	default:
		res.Outcome = OutcomeUnverified
	}
	return res
}
