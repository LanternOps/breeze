package security

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/yarascan"
)

var log = logging.L("security")

// SecurityScanner coordinates security scans on the local system.
type SecurityScanner struct {
	QuarantineDir string
	MaxFileSize   int64
	MaxReadBytes  int64
	Config        *config.Config

	// #6263 W01 — delivered per scan in the command payload, resolved from the
	// device's effective security config policy. Zero values mean "agent
	// defaults", which is what an unmanaged device gets.
	Exclusions     []string
	Timeout        time.Duration
	AutoQuarantine bool

	// #6263 W02 — the YARA engine for this scan, built by the handler from
	// the payload's ruleSets. nil ⇒ the legacy signature table (W01).
	Matcher yarascan.Matcher
	// RuleCacheDir overrides the compiled-rules cache location (tests);
	// empty ⇒ <data dir>/yara/cache.
	RuleCacheDir string
}

// ScanResult captures the output of a security scan.
type ScanResult struct {
	Threats  []Threat       `json:"threats"`
	Status   SecurityStatus `json:"status"`
	Duration time.Duration  `json:"duration"`
}

// ScanOutcome is the richer result of ScanWithContext: everything ScanResult
// carries, plus how much of the scan actually completed.
type ScanOutcome struct {
	Threats      []Threat
	Status       SecurityStatus
	Duration     time.Duration
	FilesScanned int
	TimedOut     bool
	Partial      bool

	// #6263 W02. Engine is the matcher that actually ran ("yara" or
	// "legacy"). EngineError marks a degraded run the caller must report,
	// never as a clean YARA scan: either the YARA matcher could not start or
	// lost every worker (Engine is then "legacy" — the scan fell back to the
	// built-in signatures), or it failed on at least as many files as it
	// scanned (Engine stays "yara").
	Engine      string
	EngineError string
	// FilesFailed counts files the YARA walk could not read (locked,
	// vanished, engine timeout). Always 0 for the legacy engine, whose
	// per-file errors keep W01 semantics (they fail the scan), except a file
	// the system will not let it open (access denied, an antivirus block, a
	// sharing or lock violation), which is skipped and logged.
	FilesFailed int
}

// QuickScan performs a fast scan of common threat locations.
func (s *SecurityScanner) QuickScan() (ScanResult, error) {
	outcome, err := s.ScanWithContext(context.Background(), "quick", nil)
	return outcome.toScanResult(), err
}

// FullScan performs a comprehensive scan of system locations.
func (s *SecurityScanner) FullScan() (ScanResult, error) {
	outcome, err := s.ScanWithContext(context.Background(), "full", nil)
	return outcome.toScanResult(), err
}

// CustomScan scans the provided paths.
func (s *SecurityScanner) CustomScan(paths []string) (ScanResult, error) {
	outcome, err := s.ScanWithContext(context.Background(), "custom", paths)
	return outcome.toScanResult(), err
}

func (o ScanOutcome) toScanResult() ScanResult {
	return ScanResult{
		Threats:  o.Threats,
		Status:   o.Status,
		Duration: o.Duration,
	}
}

// CheckCustomScanRoots checks the roots of a custom scan before any work
// starts: each must be an absolute path in a form the agent accepts and must
// not be a protected location (the agent's configuration folder, the system
// credential stores, a credential file), judged at the spelling the
// filesystem stores. A root that cannot be inspected (missing, unreadable)
// is left to the scan, which skips or reports it as before.
func CheckCustomScanRoots(paths []string) error {
	scope := tools.NewScanScope()
	for _, path := range paths {
		_, err := scope.CheckRoot(path)
		var pathErr *fs.PathError
		if err != nil && !errors.As(err, &pathErr) {
			return err
		}
	}
	return nil
}

// ScanWithContext runs a scan honouring the scanner's Exclusions, MaxFileSize
// and Timeout. A deadline is reported as an outcome (TimedOut/Partial with
// the threats found so far), never as an error — see DECISION 4 in the W01
// plan: a 2-hour full scan that hits its deadline has usually done useful
// work, and discarding it would make the timeout setting user-hostile.
func (s *SecurityScanner) ScanWithContext(ctx context.Context, scanType string, paths []string) (ScanOutcome, error) {
	var targets []string
	switch strings.ToLower(scanType) {
	case "quick":
		targets = defaultQuickPaths()
	case "full":
		targets = defaultFullPaths()
	case "custom":
		if len(paths) == 0 {
			return ScanOutcome{}, fmt.Errorf("custom scan requires one or more paths")
		}
		if err := CheckCustomScanRoots(paths); err != nil {
			return ScanOutcome{}, err
		}
		targets = filterExistingPaths(paths)
	default:
		return ScanOutcome{}, fmt.Errorf("unsupported scanType: %s", scanType)
	}

	options := defaultThreatScanOptions()
	if s.MaxFileSize > 0 {
		options.MaxFileSize = s.MaxFileSize
	}
	if s.MaxReadBytes > 0 {
		options.MaxReadBytes = s.MaxReadBytes
	}
	options.ExcludePaths = append(options.ExcludePaths, s.agentOwnedExcludePaths()...)
	// Caller exclusions are ADDITIVE to the agent's built-ins: a policy may
	// widen the skip set, never narrow it. The per-OS built-ins (e.g. /proc
	// and /sys on Linux, the Defender quarantine on Windows) and the agent's
	// own quarantine and rule cache stay excluded whatever the policy says.
	options.ExcludePaths = append(options.ExcludePaths, s.Exclusions...)

	scanCtx, cancel := s.scanContext(ctx)
	defer cancel()

	started := time.Now()
	engine := yarascan.EngineLegacy
	engineErr := ""
	var res walkResult
	var scanErr error
	if s.Matcher != nil {
		engine = s.Matcher.Engine()
		res, scanErr = walkAndMatch(scanCtx, targets, options, s.Matcher, yaraWalkConfig())
		switch {
		case errors.Is(scanErr, ErrNoScanWorkers):
			// Fallback = the legacy signatures, recorded as a degraded run.
			// YARA hits found before the engine was lost are kept.
			log.Warn("IOC scan engine unavailable; scanning with built-in signatures", "error", scanErr.Error())
			engine, engineErr = yarascan.EngineLegacy, scanErr.Error()
			partial := res.Threats
			var legacyThreats []Threat
			legacyThreats, res.FilesScanned, scanErr = detectThreatsCtx(scanCtx, targets, options)
			res.Threats = append(partial, legacyThreats...)
			res.FilesFailed = 0
		case scanErr == nil && res.FilesFailed > 0 && res.FilesFailed >= res.FilesScanned:
			// The engine ran but failed on at least as many files as it
			// scanned: never let that read as a clean YARA scan.
			engineErr = fmt.Sprintf("the YARA engine failed on %d of %d files", res.FilesFailed, res.FilesFailed+res.FilesScanned)
			log.Warn("IOC scan degraded", "filesFailed", res.FilesFailed, "filesScanned", res.FilesScanned)
		}
	} else {
		res.Threats, res.FilesScanned, scanErr = detectThreatsCtx(scanCtx, targets, options)
	}
	threats, filesScanned := res.Threats, res.FilesScanned
	timedOut := errors.Is(scanErr, context.DeadlineExceeded) || errors.Is(scanErr, context.Canceled)
	if timedOut {
		scanErr = nil // a deadline is an outcome, reported through TimedOut
	}

	if s.AutoQuarantine && len(threats) > 0 {
		s.autoQuarantine(threats)
	}

	status, statusErr := CollectStatus(s.Config)
	if statusErr != nil {
		// A posture probe (e.g. firewall status on a host with no known
		// firewall tool) failing to resolve is not a scan failure — the same
		// tolerance handleSecurityCollectStatus already applies. Folding it
		// into the returned error would discard real threat results the scan
		// DID find, on hosts as ordinary as a minimal Linux box or a CI
		// container with no ufw/firewalld/systemctl.
		log.Warn("scan completed but posture status collection was incomplete", "error", statusErr.Error())
	}
	status.ThreatCount = len(threats)
	status.LastScanAt = time.Now().UTC().Format(time.RFC3339)
	status.LastScanType = strings.ToLower(scanType)

	return ScanOutcome{
		Threats:      threats,
		Status:       status,
		Duration:     time.Since(started),
		FilesScanned: filesScanned,
		TimedOut:     timedOut,
		Partial:      timedOut,
		Engine:       engine,
		EngineError:  engineErr,
		FilesFailed:  res.FilesFailed,
	}, scanErr
}

// autoQuarantine applies the policy's auto-quarantine to threats in place:
//   - spec D7: a YARA hit (RuleSetID set) is quarantined only when its own
//     rule set opted in as well; legacy hits follow the policy flag alone (W01);
//   - each FILE is quarantined once even when several rules matched it, and
//     every threat on that file reports the same outcome (a per-threat loop
//     would report the second threat as failed because the file is gone);
//   - the file's identity is re-verified against the scan-time sha256 first:
//     a file that changed since it was scanned is not moved.
//
// A file that could not be quarantined is still a real detection: it is
// reported with QuarantineFailed so the server can tell "quarantined", "not
// attempted" and "attempted and failed" apart.
func (s *SecurityScanner) autoQuarantine(threats []Threat) {
	dir := s.quarantineDir()
	type outcome struct{ quarantinedTo, problem string } // problem: attempted and failed
	done := map[string]outcome{}                         // by path
	for i := range threats {
		th := &threats[i]
		if th.RuleSetID != "" && !th.autoQuarantine {
			continue
		}
		if err := tools.EnforcePathContainment("quarantine", th.Path); err != nil {
			// A protected file is never moved, whatever matched it. It is
			// reported as not quarantined (not attempted), not as a failure.
			log.Warn("auto-quarantine not attempted: the file is in a protected location", "path", th.Path, "name", th.Name, "error", err.Error())
			continue
		}
		result, seen := done[th.Path]
		if !seen {
			result.quarantinedTo, result.problem = autoQuarantineFile(*th, dir)
			if result.problem != "" {
				log.Warn("auto-quarantine failed", "path", th.Path, "name", th.Name, "error", result.problem)
			}
			done[th.Path] = result
		}
		th.QuarantinedTo, th.QuarantineError = result.quarantinedTo, result.problem
		th.QuarantineFailed = result.problem != ""
	}
}

// autoQuarantineFile moves the file of one threat when it is still the file
// that was scanned. It returns the quarantined copy, or why the file stays.
func autoQuarantineFile(th Threat, dir string) (quarantinedTo, problem string) {
	if th.hashFailed {
		return "", "the file could not be hashed when it matched"
	}
	if th.SHA256 != "" {
		cur, err := fileSHA256(th.Path)
		if err != nil {
			return "", fmt.Sprintf("the file cannot be read: %v", err)
		}
		if cur != th.SHA256 {
			return "", "the file changed since it was scanned"
		}
	}
	dest, err := QuarantineThreat(th, dir)
	if err != nil {
		return "", err.Error()
	}
	return dest, ""
}

// RuleCacheDirOrDefault is where compiled YARA rules are cached.
func (s *SecurityScanner) RuleCacheDirOrDefault() string {
	if s.RuleCacheDir != "" {
		return s.RuleCacheDir
	}
	return filepath.Join(config.GetDataDir(), "yara", "cache")
}

// agentOwnedExcludePaths are directories the agent writes itself and never
// scans, whatever the policy says:
//   - the quarantine, whose .bqz payloads are known-bad files;
//   - the compiled YARA rule cache (#11728). A compiled rule file carries the
//     strings its rules look for, and the cache's single-byte XOR is no cover
//     against a rule using YARA's `xor` string modifier, so the scanner can
//     match its own rules. For the installed Windows agent the cache sits
//     under %ProgramData%, which both quick and full scans walk.
func (s *SecurityScanner) agentOwnedExcludePaths() []string {
	var dirs []string
	for _, dir := range []string{s.quarantineDir(), s.RuleCacheDirOrDefault()} {
		if dir != "" {
			dirs = append(dirs, dir)
		}
	}
	return dirs
}

func (s *SecurityScanner) quarantineDir() string {
	if s.QuarantineDir != "" {
		return s.QuarantineDir
	}

	return DefaultQuarantineDir()
}

// DefaultQuarantineDir returns the default quarantine path for this host.
func DefaultQuarantineDir() string {
	base := defaultDataDir()
	if base != "" {
		return filepath.Join(base, "quarantine")
	}

	return filepath.Join(os.TempDir(), "breeze-quarantine")
}

func defaultQuickPaths() []string {
	paths := []string{os.TempDir()}
	home, _ := os.UserHomeDir()

	switch runtime.GOOS {
	case "windows":
		systemDrive := os.Getenv("SystemDrive")
		if systemDrive != "" {
			paths = append(paths, filepath.Join(systemDrive, "Windows", "Temp"))
		}
		if home != "" {
			paths = append(paths,
				filepath.Join(home, "Downloads"),
				filepath.Join(home, "AppData", "Local", "Temp"),
				filepath.Join(home, "AppData", "Roaming"),
			)
		}
		if programData := os.Getenv("ProgramData"); programData != "" {
			paths = append(paths, programData)
		}
	case "darwin":
		if home != "" {
			paths = append(paths,
				filepath.Join(home, "Downloads"),
				filepath.Join(home, "Library", "LaunchAgents"),
				filepath.Join(home, "Library", "Application Support"),
			)
		}
		paths = append(paths, "/Library/LaunchDaemons", "/Library/LaunchAgents")
	default:
		if home != "" {
			paths = append(paths,
				filepath.Join(home, "Downloads"),
				filepath.Join(home, ".config", "autostart"),
			)
		}
		paths = append(paths,
			"/tmp",
			"/var/tmp",
			"/etc/cron.d",
			"/etc/cron.daily",
			"/etc/cron.hourly",
			"/etc/cron.weekly",
			"/etc/cron.monthly",
		)
	}

	return filterExistingPaths(paths)
}

func defaultFullPaths() []string {
	paths := []string{}
	home, _ := os.UserHomeDir()

	switch runtime.GOOS {
	case "windows":
		systemDrive := os.Getenv("SystemDrive")
		if systemDrive != "" {
			root := systemDrive
			if !strings.HasSuffix(root, string(os.PathSeparator)) {
				root += string(os.PathSeparator)
			}
			paths = append(paths, root)
		}
		if home != "" {
			paths = append(paths, home)
		}
		if programData := os.Getenv("ProgramData"); programData != "" {
			paths = append(paths, programData)
		}
	case "darwin":
		paths = append(paths, "/Applications", "/Library", "/Users")
	default:
		paths = append(paths, "/", "/home", "/opt", "/usr", "/var", "/etc")
	}

	return filterExistingPaths(paths)
}

func filterExistingPaths(paths []string) []string {
	seen := make(map[string]struct{}, len(paths))
	var filtered []string
	for _, path := range paths {
		path = filepath.Clean(path)
		if path == "." || path == "" {
			continue
		}
		key := strings.ToLower(path)
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		if _, err := os.Stat(path); err == nil {
			filtered = append(filtered, path)
		}
	}
	return filtered
}

// MaxScanTimeout is the longest a scan may run: the policy ceiling
// (SECURITY_SCAN_TIMEOUT_MINUTES_RANGE in packages/shared). #10057 — the server
// releases a device's scan slot once a delivered scan has been silent past this
// ceiling, so a scan with no deadline could overlap the next one.
const MaxScanTimeout = 720 * time.Minute

// effectiveTimeout is the scan's deadline: the delivered budget, or
// MaxScanTimeout when there is none (zero or negative) or it exceeds the
// ceiling. A scan is never unbounded.
// scanContext is the context the scan walks under: ctx bounded by
// effectiveTimeout. Split out so a test can assert the deadline exists.
func (s *SecurityScanner) scanContext(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, s.effectiveTimeout())
}

func (s *SecurityScanner) effectiveTimeout() time.Duration {
	if s.Timeout <= 0 || s.Timeout > MaxScanTimeout {
		return MaxScanTimeout
	}
	return s.Timeout
}
