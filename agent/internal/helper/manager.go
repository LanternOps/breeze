package helper

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/procspawn"
	"github.com/breeze-rmm/agent/internal/secmem"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
	"github.com/breeze-rmm/agent/internal/updater"
	"go.yaml.in/yaml/v3"
)

var log = logging.L("helper")

// sweepLegacyAutoStart enables the one-time HKLM Run cleanup in Apply. The
// value only ever exists on Windows (legacy installs); other platforms use
// launchd/systemd artifacts handled by migrate/uninstall.
var sweepLegacyAutoStart = runtime.GOOS == "windows"

// Settings mirrors the API HelperSettings shape.
type Settings struct {
	Enabled            bool   `json:"enabled" yaml:"-"`
	ShowOpenPortal     bool   `json:"showOpenPortal" yaml:"show_open_portal"`
	ShowDeviceInfo     bool   `json:"showDeviceInfo" yaml:"show_device_info"`
	ShowRequestSupport bool   `json:"showRequestSupport" yaml:"show_request_support"`
	PortalUrl          string `json:"portalUrl,omitempty" yaml:"portal_url,omitempty"`
	// Branding is the heartbeat branding decision; nil = not sent, keep the
	// last-known branding (never cleared by absence).
	Branding *BrandingDecision `json:"branding,omitempty" yaml:"-"`
	// Breeze Assist fields (#13240). Absent from an older server: nil / zero,
	// and helper_config.yaml then omits them so Assist applies its defaults
	// (assistant on, Home first, no notice, no links). AssistantEnabled turns
	// off the assistant inside Assist only, never Assist itself.
	AssistantEnabled *bool        `json:"assistantEnabled,omitempty" yaml:"-"`
	FirstTab         string       `json:"firstTab,omitempty" yaml:"-"`
	FirstRunNotice   bool         `json:"firstRunNotice,omitempty" yaml:"-"`
	CustomLinks      []CustomLink `json:"customLinks,omitempty" yaml:"-"`
}

// CustomLink is one extra tray link (https only).
type CustomLink struct {
	Label string `json:"label" yaml:"label"`
	URL   string `json:"url" yaml:"url"`
}

// Limits mirror packages/shared/src/validators/helperPolicySettings.ts.
const (
	MaxCustomLinks     = 8
	maxCustomLinkLabel = 40
	maxCustomLinkURL   = 500
)

// assistFirstTabs are the tabs Assist may open on.
var assistFirstTabs = map[string]bool{"home": true, "assistant": true, "requests": true, "computer": true}

// validCustomLinks keeps at most MaxCustomLinks links whose trimmed label is
// 1-40 characters and whose URL is at most 500 characters, starts with
// https:// and parses with a host. The server and Assist apply the full rule
// (credentials, label and URL characters); Assist checks it again on the
// device before a link is shown or opened.
func validCustomLinks(in []CustomLink) []CustomLink {
	var out []CustomLink
	for _, l := range in {
		label := strings.TrimSpace(l.Label)
		if label == "" || utf8.RuneCountInString(label) > maxCustomLinkLabel {
			continue
		}
		if utf8.RuneCountInString(l.URL) > maxCustomLinkURL || !strings.HasPrefix(l.URL, "https://") {
			continue
		}
		u, err := url.Parse(l.URL)
		if err != nil || u.Host == "" {
			continue
		}
		out = append(out, CustomLink{Label: label, URL: l.URL})
		if len(out) == MaxCustomLinks {
			break
		}
	}
	return out
}

const watcherStopTimeout = 2 * time.Second

// Config is the YAML shape written to helper_config.yaml.
type Config struct {
	ShowOpenPortal     bool   `yaml:"show_open_portal"`
	ShowDeviceInfo     bool   `yaml:"show_device_info"`
	ShowRequestSupport bool   `yaml:"show_request_support"`
	PortalUrl          string `yaml:"portal_url,omitempty"`
	DeviceName         string `yaml:"device_name,omitempty"`
	DeviceStatus       string `yaml:"device_status,omitempty"`
	LastCheckin        string `yaml:"last_checkin,omitempty"`
	// Branding is the persisted runtime branding (OD3); omitted when unset so
	// an unbranded config is byte-identical to before.
	Branding *Branding `yaml:"branding,omitempty"`
	// Breeze Assist fields (#13240); each omitted when the server did not
	// send it, so a config from an older server is byte-identical to before.
	AssistantEnabled *bool        `yaml:"assistant_enabled,omitempty"`
	FirstTab         string       `yaml:"first_tab,omitempty"`
	FirstRunNotice   bool         `yaml:"first_run_notice,omitempty"`
	CustomLinks      []CustomLink `yaml:"custom_links,omitempty"`
}

// SpawnFunc launches a helper in the given session with extra CLI args.
// Returns the PID of the spawned process and any error.
type SpawnFunc func(sessionKey string, binaryPath string, args ...string) (pid int, err error)

// ErrNoActiveSession is returned (wrapped) by SpawnFunc when nobody is signed
// in to the target session, so there is no user to launch Assist as. It is the
// sessionbroker sentinel so the Windows spawn path's error matches as-is.
// Callers treat it as a wait for a signed-in user, never as a crash (#10379).
var ErrNoActiveSession = sessionbroker.ErrNoInteractiveUser

// ErrNotInstalled: Breeze Assist is enabled by policy but the helper binary is
// not on disk (never installed, or a failed in-place update removed it).
// Callers must not spawn, must not count it as a crash, and must not log it
// as an error on every heartbeat — the server's HelperUpgradeTo bootstrap
// offer is the only thing that resolves it (#6872).
var ErrNotInstalled = errors.New("breeze assist is not installed")

// errCrashLoop: the session's watcher gave up on a crash-looping Assist and
// the retry is not due yet. The give-up was logged once (ERROR) and the
// heartbeat reports crash_loop, so callers must not log it every heartbeat.
var errCrashLoop = errors.New("breeze assist keeps crashing, not respawning until the crash-loop retry or a new version")

// errNoDesktopSession: the Linux launch found no desktop session (display,
// D-Bus, runtime dir) for the session's user, so Assist could not start.
var errNoDesktopSession = errors.New("no desktop session")

// Option configures a Manager.
type Option func(*Manager)

// WithSpawnFunc sets a platform-specific function for launching the helper.
func WithSpawnFunc(fn SpawnFunc) Option {
	return func(m *Manager) { m.spawnFunc = fn }
}

// WithSessionEnumerator overrides the default active-session enumerator.
func WithSessionEnumerator(e SessionEnumerator) Option {
	return func(m *Manager) { m.sessionEnumerator = e }
}

// WithAgentVersion sets the currently-running agent version, forwarded to the
// verified helper downloader as CurrentVersion.
func WithAgentVersion(v string) Option {
	return func(m *Manager) { m.agentVersion = v }
}

// WithManifestKeys sets a PROVIDER for the deployment-pinned Ed25519
// release-manifest public keys (merged with the embedded trust root in the
// updater) so self-host deployments can verify locally-signed helper manifests.
//
// A provider, not a slice, for the same reason WithBackupServerURL takes one:
// the pinned set is replaced at RUNTIME — the manifest-trust-pin path and
// applyManifestKeyDelegations both rewrite it after a config.Reload(), and the
// main/watchdog updaters re-read it through the heartbeat's guarded accessor.
// Baking a startup snapshot into downloadFunc meant that once the delegated key
// was activated the server signed helper manifests with the new key ID while
// this Manager still verified against the frozen old set, so Breeze Assist
// install/update failed closed until the agent process restarted, with no
// server-side signal.
//
// Nil is treated as "no deployment-pinned keys" (embedded trust root only).
func WithManifestKeys(keys func() []string) Option {
	return func(m *Manager) { m.manifestKeys = keys }
}

// WithRequireManifestSigningKeyID mirrors the agent config field of the same
// name onto the verified helper downloader, so a helper download response that
// omits signingKeyId fails closed on exactly the agents where the agent's own
// self-update does. Without it the helper path would stay in compatibility
// mode after the fleet was switched over — a manifest could still be verified
// by a key other than the one it names.
//
// Also a provider: the control plane can push require_manifest_signing_key_id
// through configUpdate at runtime (wave-6 deviation D4), and a frozen `false`
// here would leave the helper path permanently in compatibility mode on an
// agent whose own self-update had already been switched to strict.
//
// Nil is treated as false (compatibility mode).
func WithRequireManifestSigningKeyID(require func() bool) Option {
	return func(m *Manager) { m.requireManifestSigningKeyID = require }
}

// WithMachineInstallOwner declares whether this process owns the host's
// machine-wide Breeze Assist installation (config.Config.IsInstalledAgent).
// A Manager that is not the owner never installs, updates, uninstalls,
// spawns, stops or reconfigures Assist and never touches its autostart entry
// or per-session state: those are shared with the installed agent, and a
// second agent process (foreground run, lab build, Quick Support client)
// acting on its own server's policy would otherwise tear down the installed
// agent's Assist. Omitting the option means "not the owner".
func WithMachineInstallOwner(owner bool) Option {
	return func(m *Manager) { m.managesMachineInstall = owner }
}

// WithBackupServerURL sets a provider for the configured backup control-plane
// URL, threaded into the verified downloader's netpolicy.Policy so the backup
// origin (not just serverURL's primary) is reachable for helper downloads
// after a failover. Omitting this option leaves the backup control plane
// unreachable for helper downloads even if serverURL follows the promotion —
// it does not default to serverURL's value.
func WithBackupServerURL(backupServerURL func() string) Option {
	return func(m *Manager) { m.backupServerURL = backupServerURL }
}

// WithOnInstalled sets a callback that runs after a verified install puts a
// new helper binary on disk, before any session is (re)spawned from it. It
// runs again when an update whose new build would not start is rolled back,
// before the previous build is respawned. It receives the binary's path.
//
// The agent wires it to the session broker's RefreshAllowedHashes, so the
// binary's hash is allowlisted before its first IPC connection (#7043).
// Without it, the broker's startup snapshot rejects a helper installed after
// the agent started until the agent restarts. The same applies after every
// helper update.
//
// It runs synchronously with the Manager's lock held, so it must not call
// back into the Manager. It is not called when the download, the package
// install or the post-install version check fails.
func WithOnInstalled(fn func(binaryPath string)) Option {
	return func(m *Manager) { m.onInstalled = fn }
}

// Manager handles helper binary lifecycle: install/update plus per-session runtime state.
type Manager struct {
	mu         sync.Mutex
	binaryPath string
	baseDir    string
	// serverURL resolves the control-plane base URL. It is a provider
	// (func() string) rather than a plain string so the verified downloader
	// re-resolves it at call time and follows the heartbeat's backup-server-URL
	// promotion (#2323) after a failover, instead of pinning the dead primary
	// captured at construction (#2478).
	serverURL func() string
	// backupServerURL resolves the configured backup control-plane URL, set
	// via WithBackupServerURL. Nil means no backup is configured/known to
	// this Manager — defaultHelperDownloader treats that as "no backup", not
	// an error.
	backupServerURL   func() string
	authToken         *secmem.SecureString
	agentID           string
	ctx               context.Context
	spawnFunc         SpawnFunc
	sessionEnumerator SessionEnumerator
	sessions          map[string]*sessionState
	sessionACL        sessionFolderACL // nil off Windows
	isOurProcessFunc  func(pid int, binaryPath string) bool
	// stopIfOursFunc terminates a helper by PID only after confirming, on the
	// SAME OS process handle it kills with, that the PID is a Breeze helper.
	// This is the single-handle check-and-terminate that closes the PID-reuse
	// TOCTOU (#2531) — never split the identity check and the kill back into
	// two separate isOurProcess()+stopByPID() opens.
	stopIfOursFunc func(pid int, binaryPath string) (bool, error)
	// pinProcessFunc returns the session key a process runs under and keeps its
	// PID from being reused until release. See stopStatusPIDLocked.
	pinProcessFunc func(pid int) (sessionKey string, release func(), err error)

	// keptBackup is the pre-update backup a failed rollback kept because it
	// is the only good copy of the helper (#7357); the zero value means none.
	// Mirrored on disk by keptBackupRecordPath. Guarded by mu.
	keptBackup helperBackup

	// downloadFunc fetches and INTEGRITY-VERIFIES the helper package for the
	// given version, returning the path to a verified temp file. In production
	// this is the updater-backed verified downloader (defaultHelperDownloader)
	// that enforces signed-manifest + SHA-256 verification and control-plane
	// origin. Tests inject a stub. It is NEVER the old unverified fetch.
	downloadFunc func(version string) (string, error)
	// binaryVersionFunc reads the version stamped into the installed helper
	// binary (Windows file version resource, macOS Info.plist). It is the
	// authoritative "installed version" and is independent of whether any
	// helper process is running or has written a status file (#6252). Nil, or
	// errBinaryVersionUnsupported, means the platform cannot read it.
	binaryVersionFunc func(path string) (string, error)
	// lastBinaryVersionErr dedupes the unreadable-version warning. Guarded by mu.
	lastBinaryVersionErr string
	// recordTrusted checks the install record's file before its version is
	// used for a binary without version metadata; tests replace it.
	recordTrusted func(path string) bool
	// binaryDigest keeps the hash of the installed binary while the file is
	// unchanged: the version is read on every heartbeat. Guarded by mu.
	binaryDigest cachedDigest
	agentVersion string
	// manifestKeys and requireManifestSigningKeyID are PROVIDERS, not values:
	// both underlying config fields are mutable at runtime and the verified
	// downloader must re-read them on every download. See WithManifestKeys.
	// Nil means "unset" and is handled by helperUpdaterConfig, not here.
	manifestKeys func() []string

	requireManifestSigningKeyID func() bool

	// onInstalled runs after a successful, verified install. See WithOnInstalled.
	onInstalled func(binaryPath string)

	// now is the clock for the abandon cooldown; nil means time.Now (tests inject).
	now func() time.Time

	// Install/update failure accounting, shared by the first-install branch of
	// Apply and applyPendingUpdate — see install_retry.go (#6927).
	pendingHelperVersion string
	updateFailures       int
	failuresVersion      string    // version updateFailures counts against
	abandonedVersion     string    // version we gave up installing/updating to
	abandonedAt          time.Time // when abandonedVersion was set; retried after helperAbandonRetryAfter

	legacyAutoStartCleaned bool

	// managesMachineInstall: this process owns the machine-wide Assist
	// installation. See WithMachineInstallOwner. Immutable after New.
	managesMachineInstall bool
	// nonOwnerNoticeLogged: the "not the owner, leaving Assist alone" line has
	// been logged once for this process. Guarded by mu.
	nonOwnerNoticeLogged bool

	// notInstalledWarned: the "enabled but not installed, waiting for the
	// server" warning has fired for the current not-installed episode. Reset
	// when the binary appears or the policy turns off, so the log carries one
	// line per transition instead of one per heartbeat (#6872).
	notInstalledWarned bool

	// installIssue: the machine-level install-issue code (install_retry.go)
	// the last Apply observed; "" when none. Reported in the heartbeat (#6925)
	// together with the per-session codes; see InstallIssue. Guarded by mu.
	installIssue string
	// lastApplyEnabled: the policy's deploy toggle at the last Apply. Session
	// codes (webview2_outdated, crash_loop) are reported only while it is on.
	lastApplyEnabled bool

	// readWebView2Func reads the WebView2 runtime version available to a
	// session's user (webview2.go). Tests inject a fake.
	readWebView2Func func(sessionKey string) (string, bool)

	// unmanagedNoticeLogged: the "leaving an Assist the agent did not
	// install" line fired for the current episode (ownership.go).
	unmanagedNoticeLogged bool
	// ownershipErrLogged dedupes the unreadable-ownership-record warning.
	ownershipErrLogged bool
	// ownershipMismatchLogged dedupes the version-mismatch warning:
	// "<recorded>><installed>" of the mismatch last logged.
	ownershipMismatchLogged string
	// pendingOwnershipMark is a marker whose write failed after the agent
	// installed Assist; installIsOursLocked retries it.
	pendingOwnershipMark *ownershipMarker
	// sidecarRejectLogged dedupes the "requirements sidecar ignored" warning.
	sidecarRejectLogged string
	// noSignedInUserLogged: the "no session with a signed-in user" DEBUG
	// line fired for the current episode (wait_for_user.go).
	noSignedInUserLogged bool
}

// New creates a new helper Manager. serverURL is a provider (func() string) so
// the verified package downloader follows backup-server-URL promotion after a
// failover (#2478) — see the serverURL field doc.
func New(ctx context.Context, serverURL func() string, authToken *secmem.SecureString, agentID string, opts ...Option) *Manager {
	m := &Manager{
		ctx:               ctx,
		binaryPath:        defaultBinaryPath(),
		baseDir:           defaultBaseDir(),
		serverURL:         serverURL,
		authToken:         authToken,
		agentID:           agentID,
		sessionEnumerator: NewPlatformEnumerator(),
		sessions:          make(map[string]*sessionState),
		sessionACL:        newSessionFolderACL(),
		isOurProcessFunc:  isOurProcess,
		stopIfOursFunc:    stopByPIDIfOurs,
		pinProcessFunc:    pinProcess,
		binaryVersionFunc: readBinaryVersion,
		recordTrusted:     trustedAssistReceipt,
		readWebView2Func:  readInstalledWebView2,
	}
	for _, opt := range opts {
		opt(m)
	}
	if m.spawnFunc == nil {
		m.spawnFunc = defaultSpawnFunc
	}
	if m.downloadFunc == nil {
		m.downloadFunc = defaultHelperDownloader(m.serverURL, m.backupServerURL, m.authToken, m.agentVersion, m.manifestKeys, m.requireManifestSigningKeyID)
	}
	return m
}

// resolveServerURL resolves the control-plane base URL from the serverURL
// provider. Nil-safe so a directly-constructed Manager (tests) without a
// provider logs "" rather than panicking.
func (m *Manager) resolveServerURL() string {
	if m.serverURL == nil {
		return ""
	}
	return m.serverURL()
}

func defaultBinaryPath() string {
	switch runtime.GOOS {
	case "darwin":
		return "/Applications/Breeze Helper.app/Contents/MacOS/breeze-helper"
	case "windows":
		pf := os.Getenv("ProgramFiles")
		if pf == "" {
			pf = `C:\Program Files`
		}
		return filepath.Join(pf, "Breeze Helper", "breeze-helper.exe")
	default:
		return "/usr/local/bin/breeze-helper"
	}
}

// ManagesMachineInstall reports whether this Manager owns the machine-wide
// Assist installation (see WithMachineInstallOwner).
func (m *Manager) ManagesMachineInstall() bool {
	return m.managesMachineInstall
}

// DefaultBinaryPath returns the platform-default Breeze Assist binary path.
func DefaultBinaryPath() string {
	return defaultBinaryPath()
}

// defaultBaseDir is where Assist's per-session state and legacy global config
// live: the agent's own config dir, resolved by the same function the agent
// uses for agent.yaml, so the two can never disagree.
func defaultBaseDir() string {
	return config.ConfigDir()
}

func defaultSpawnFunc(sessionKey, binaryPath string, args ...string) (int, error) {
	if len(args) >= 2 && args[0] == "--config" {
		return spawnWithConfig(binaryPath, sessionKey, args[1])
	}
	cmd := procspawn.Command(binaryPath, args...)
	cmd.Dir = filepath.Dir(binaryPath)
	cmd.Stdout = nil
	cmd.Stderr = nil
	if err := cmd.Start(); err != nil {
		return 0, err
	}
	pid := cmd.Process.Pid
	_ = cmd.Process.Release()
	return pid, nil
}

// Apply is called on each heartbeat with the latest helper settings.
func (m *Manager) Apply(settings *Settings) {
	if settings == nil {
		return
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	// Only the installed agent manages the machine-wide Assist install. Every
	// step below (legacy-name cleanup, per-session migration, the HKLM Run
	// sweep, install/update, spawn/stop, uninstall) acts on state shared with
	// that agent, driven by THIS process's server policy. A second agent
	// process on the same host must not act on it at all.
	if !m.managesMachineInstall {
		if !m.nonOwnerNoticeLogged {
			log.Info("leaving Breeze Assist to the installed agent: this process is not the installed agent service",
				"policyEnabled", settings.Enabled)
			m.nonOwnerNoticeLogged = true
		}
		return
	}

	// Snapshot install state BEFORE migrateFromLegacyName — on darwin/windows
	// an old-name install is deleted there (Linux has no separate old name, so
	// it is left alone; #8541), and we must still
	// finish uninstall cleanup exactly once for a legacy box upgrading with
	// Assist disabled.
	wasInstalled := m.isInstalled()
	m.lastApplyEnabled = settings.Enabled

	// #10185 (OD-8 a): with deploy off, an install the agent did not make is
	// not the agent's to migrate, stop, sweep or uninstall. Checked before any
	// of those steps: the per-session migration below alone stops every
	// running helper and rewrites autostart.
	if ours := m.installIsOursLocked(wasInstalled, settings.Enabled); wasInstalled && !settings.Enabled && !ours {
		m.leaveUnmanagedInstallLocked()
		return
	}
	m.unmanagedNoticeLogged = false

	m.migrateFromLegacyName()
	// Only run the one-time per-session migration when Assist is (or was)
	// actually present. When the policy is off and nothing is installed,
	// uninstallLocked() removes the sessions dir every tick — re-running the
	// migration here would recreate it (and pkill stray helpers / rewrite
	// autostart) in an endless migrate/uninstall thrash loop on every heartbeat.
	if m.needsSessionMigration() && (settings.Enabled || wasInstalled) {
		m.migrateToSessions()
	}

	// Nothing installs the HKLM Run "BreezeHelper" value anymore — spawning is
	// manager-driven — but hosts upgraded before the per-session migration may
	// still carry it, and Windows fires it for EVERY logon session, bypassing
	// the console-only enumerator filter on RDS hosts. The migration-time
	// removal only runs under one-time conditions, so sweep it here once per
	// agent process. Idempotent: removeAutoStart is a no-op when absent.
	if sweepLegacyAutoStart && !m.legacyAutoStartCleaned {
		if err := removeAutoStartFunc(); err != nil {
			log.Warn("failed to remove legacy HKLM Run autostart", "error", err.Error())
		} else {
			m.legacyAutoStartCleaned = true
		}
	}

	if m.sessionEnumerator == nil {
		return
	}

	if settings.Enabled && !m.isInstalled() {
		// Install only when the server has pinned a concrete (signed) helper
		// version via HelperUpgradeTo -> CheckUpdate. The heartbeat always
		// supplies one when bootstrapping a first install, and it is processed
		// before this Apply call within the same heartbeat. Without it we fail
		// closed rather than fetch unverified bytes.
		// #6927: the install shares the update path's failure budget. Once the
		// pending version has failed maxHelperInstallFailures times it is
		// abandoned (pending cleared) and we fall through to the waiting branch.
		m.abandonIfExhaustedLocked()
		if m.pendingHelperVersion == "" {
			m.installIssue = m.notInstalledIssueLocked()
			if !m.notInstalledWarned {
				log.Warn(m.notInstalledReasonLocked())
				m.notInstalledWarned = true
			}
			// #6872: nothing to configure, spawn, or watch. A watcher left over
			// from an installed state must not keep respawning a missing binary.
			for _, state := range m.sessions {
				m.stopSessionWatcher(state)
			}
			return
		}
		// An offered version is being installed: not stuck, whatever happens
		// next (a failure is retried; exhausting the budget abandons it and a
		// later tick reports install_abandoned).
		m.installIssue = ""
		if err := m.downloadAndInstall(m.pendingHelperVersion); err != nil {
			m.recordInstallFailureLocked(m.pendingHelperVersion)
			// downloadAndInstall wraps the verified downloader's error, which for
			// any transport failure is a *url.Error carrying the presigned
			// helper-asset URL. This log line ships, so it must be redacted.
			key, value := updater.SafeDownloadErrorFields(err)
			log.Error("failed to install breeze assist", key, value,
				"targetVersion", m.pendingHelperVersion, "failures", m.updateFailures)
			return
		}
		m.clearInstallFailuresLocked()
		for _, state := range m.sessions {
			state.freshCrashTracking() // new binary — give it a fresh chance (#6872)
		}
	}
	if !settings.Enabled || m.isInstalled() {
		m.notInstalledWarned = false
		m.installIssue = ""
	}

	activeSessions := m.sessionEnumerator.ActiveSessions()
	m.noteSignedInSessionsLocked(len(activeSessions), settings.Enabled)
	activeKeys := make(map[string]bool, len(activeSessions))
	baseCfg := settingsToConfig(settings)

	for _, si := range activeSessions {
		activeKeys[si.Key] = true
		state, exists := m.sessions[si.Key]
		if !exists {
			state = newSessionState(si.Key, m.baseDir)
			m.sessions[si.Key] = state
		}

		if settings.Enabled {
			// Each session keeps its own branding, read from its own file so a
			// missing decision keeps the last-known value across restarts.
			cfg := m.sessionConfig(state, baseCfg, settings.Branding)
			m.identifySessionUserLocked(state)
			// #14048: the folder also needs a write when its user has no access
			// yet, e.g. the key went to another user with the same settings.
			configChanged := !state.configUnchanged(cfg)
			if configChanged || state.grantDue() {
				if err := m.writeSessionConfig(state, cfg, si); err != nil {
					state.noteWriteFailure(err)
					continue
				}
				state.noteWriteWorked()
				if !m.helperSupportsConfigFlag() {
					// The legacy file is shared by all sessions, so it carries no branding.
					legacyCfg := *cfg
					legacyCfg.Branding = nil
					if err := m.writeLegacyConfig(&legacyCfg); err != nil {
						log.Warn("failed to write legacy helper config fallback", "error", err.Error())
					}
				}
				// The new config is on disk, but a helper that's already running
				// only read its config at spawn — flag it for a restart so the
				// updated tray settings actually take effect (#1382). A retried
				// grant that failed again changed nothing for Assist.
				if configChanged || !state.grantDue() {
					state.pendingConfigRestart = true
				}
			}

			state.refreshPID()

			// #1382: restart a running helper so it re-reads the changed config.
			// Skip while a chat is active so we don't drop the user's
			// conversation; the flag persists and the restart happens on a later
			// heartbeat once the session is idle. ensureStoppedSession is a
			// no-op when nothing is running (e.g. first spawn), so the
			// ensureRunningSession call below just spawns fresh in that case.
			// Runs after refreshPID so clearing the PID below isn't undone.
			if state.pendingConfigRestart {
				if IsIdle(state.configPath) {
					m.stopSessionWatcher(state)
					if err := m.ensureStoppedSession(state); err != nil {
						log.Warn("failed to stop breeze assist for config reload", "session", si.Key, "error", err.Error())
					} else {
						// Clear the status-file PID too so ensureRunningSession's
						// fallback checks don't treat the just-stopped helper as
						// still running and skip the respawn.
						state.pid = 0
						state.pendingConfigRestart = false
					}
				} else {
					log.Debug("deferring breeze assist config reload until idle; chat active", "session", si.Key)
				}
			}

			if err := m.ensureRunningSession(state); err != nil {
				switch {
				case errors.Is(err, ErrNotInstalled):
					log.Debug("breeze assist not installed; skipping spawn", "session", si.Key)
				case errors.Is(err, errWebView2Outdated), errors.Is(err, errCrashLoop), errors.Is(err, errNoDesktopSession):
					// Logged once when it began; reported by InstallIssue.
					log.Debug("breeze assist not started", "session", si.Key, "reason", err.Error())
				case errors.Is(err, ErrNoActiveSession):
					// #10379: no user token in a session the enumerator lists.
					// A wait, not a launch failure; the next heartbeat tries
					// again, and a wait that lasts is reported at WARN.
					m.noteNoUserTokenLocked(state, err)
				default:
					log.Error("failed to start breeze assist", "session", si.Key, "error", err.Error())
				}
			} else {
				m.reapDuplicateHelpersLocked(state)
				m.startSessionWatcher(state)
			}
			continue
		}

		state.refreshPID()
		m.stopSessionWatcher(state)
		if err := m.ensureStoppedSession(state); err != nil {
			log.Error("failed to stop breeze assist", "session", si.Key, "error", err.Error())
		}
	}

	// After an agent upgrade, m.sessions starts empty in memory. A helper
	// spawned into a non-console (e.g. RDP) session before the upgrade may
	// still be running, but the console-only enumerator never surfaces that
	// session key — so without this merge it would run unmanaged until
	// logoff and its sessions/<key> dir would linger. Fold on-disk session
	// directories into m.sessions so the stale loop below sees (and stops)
	// them via the same refreshPID/ensureStoppedSession mechanics.
	if entries, err := os.ReadDir(filepath.Join(m.baseDir, "sessions")); err == nil {
		for _, entry := range entries {
			if !entry.IsDir() {
				continue
			}
			key := entry.Name()
			if activeKeys[key] {
				continue
			}
			if _, exists := m.sessions[key]; exists {
				continue
			}
			m.sessions[key] = newSessionState(key, m.baseDir)
		}
	}

	for key, state := range m.sessions {
		if activeKeys[key] {
			continue
		}
		state.refreshPID()
		m.stopSessionWatcher(state)
		if err := m.ensureStoppedSession(state); err != nil {
			log.Warn("failed to stop stale helper session", "session", key, "error", err.Error())
		}
		delete(m.sessions, key)
	}

	if settings.Enabled {
		m.applyPendingUpdate()
	} else {
		m.uninstallLocked()
	}
}

// uninstallLocked performs full cleanup when the helper policy is disabled.
// Removes the autostart entry, the installed package, and any per-session
// config/status files. All operations are idempotent so this is safe to call
// every Apply tick while the policy is off.
//
// Must be called with m.mu held.
func (m *Manager) uninstallLocked() {
	if !m.isInstalled() && !m.hasResidualState() {
		return
	}

	if err := removeAutoStartFunc(); err != nil {
		log.Warn("uninstall: remove autostart failed", "error", err.Error())
	}

	if err := uninstallPackageFunc(); err != nil {
		log.Warn("uninstall: remove package failed", "error", err.Error())
	}

	sessionsDir := filepath.Join(m.baseDir, "sessions")
	if err := removeSessionFolders(sessionsDir); err != nil {
		log.Warn("uninstall: remove sessions dir failed", "path", sessionsDir, "error", err.Error())
	}
	// Turning Assist on again must write and grant from scratch.
	for _, state := range m.sessions {
		state.lastConfig = nil
		state.grantedSID = ""
	}

	if err := os.Remove(m.legacyConfigPath()); err != nil && !os.IsNotExist(err) {
		log.Debug("uninstall: legacy config removal", "error", err.Error())
	}

	m.pendingHelperVersion = ""
	m.abandonedVersion = ""
	m.abandonedAt = time.Time{}
	m.clearInstallFailuresLocked()

	// Once the agent's install is gone, a copy installed by other means later
	// is not the agent's (#10185); tracking stays on, so the upgrade-time rule
	// never adopts it either. While the binary is still there (the package
	// uninstall failed) the marker stays, so the next tick retries.
	if !m.isInstalled() {
		m.pendingOwnershipMark = nil
		m.resetOwnershipRecordLocked()
	}

	log.Info("breeze assist uninstalled")
}

// leaveUnmanagedInstallLocked is Apply with deploy off and an Assist the agent
// did not install (#10185): report it and stop the agent's own watchers, which
// would otherwise respawn it, but leave the install, its autostart, its
// per-session state and any running instance alone. Must be called with m.mu
// held.
func (m *Manager) leaveUnmanagedInstallLocked() {
	m.installIssue = InstallIssueUnmanagedInstall
	m.notInstalledWarned = false
	if !m.unmanagedNoticeLogged {
		log.Info("leaving a Breeze Assist the agent did not install: deploy is off for this device",
			"path", m.binaryPath)
		m.unmanagedNoticeLogged = true
	}
	for _, state := range m.sessions {
		m.stopSessionWatcher(state)
	}
}

// hasResidualState reports whether per-session helper state still exists on
// disk. Used by uninstallLocked to know when more cleanup is needed even if
// the binary is already gone.
func (m *Manager) hasResidualState() bool {
	if _, err := os.Stat(filepath.Join(m.baseDir, "sessions")); err == nil {
		return true
	}
	return false
}

func settingsToConfig(s *Settings) *Config {
	cfg := &Config{
		ShowOpenPortal:     s.ShowOpenPortal,
		ShowDeviceInfo:     s.ShowDeviceInfo,
		ShowRequestSupport: s.ShowRequestSupport,
		PortalUrl:          s.PortalUrl,
	}
	if s.AssistantEnabled != nil {
		v := *s.AssistantEnabled
		cfg.AssistantEnabled = &v
	}
	if assistFirstTabs[s.FirstTab] {
		cfg.FirstTab = s.FirstTab
	}
	cfg.FirstRunNotice = s.FirstRunNotice
	if links := validCustomLinks(s.CustomLinks); len(links) > 0 {
		cfg.CustomLinks = links
	}
	return cfg
}

// sessionConfig returns the config to write for one session: the shared
// settings plus that session's branding after applying the decision. An
// invalid decision is logged once and leaves the last valid branding. If the
// stored branding cannot be read, the last branding this Manager wrote stands
// in for it: an absent decision must never clear on a transient read failure.
//
// Known gap (follow-up): the read here and the write that follows are not
// serialized with ClearBranding, which re-enrollment runs in another process.
// A heartbeat landing in that window can rewrite the old tenant's branding;
// it is corrected by the next set/cleared decision for the new scope.
func (m *Manager) sessionConfig(state *sessionState, base *Config, d *BrandingDecision) *Config {
	cfg := *base
	// Perf note: this reads each session's helper_config.yaml on every
	// heartbeat. Cheap today (small, size-capped file); revisit at 10k agents.
	current, readErr := readBranding(state.configPath)
	if readErr != nil {
		current = nil
		if state.lastConfig != nil {
			current = state.lastConfig.Branding
		}
		if !state.brandingReadLogged {
			log.Warn("could not read stored helper branding; keeping last known", "session", state.key, "error", readErr.Error())
			state.brandingReadLogged = true
		}
	} else {
		state.brandingReadLogged = false
	}
	next, err := resolveBranding(current, d)
	if err != nil {
		if !state.brandingRejectLogged {
			log.Warn("rejected helper branding from server", "session", state.key, "error", err.Error())
			state.brandingRejectLogged = true
		}
	} else {
		state.brandingRejectLogged = false
	}
	cfg.Branding = next
	return &cfg
}

func (m *Manager) legacyConfigPath() string {
	return filepath.Join(m.baseDir, "helper_config.yaml")
}

func (m *Manager) writeLegacyConfig(cfg *Config) error {
	data, err := yaml.Marshal(cfg)
	if err != nil {
		return fmt.Errorf("marshal helper config: %w", err)
	}

	path := m.legacyConfigPath()
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return fmt.Errorf("create legacy config dir: %w", err)
	}

	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0600); err != nil {
		return fmt.Errorf("write legacy temp config: %w", err)
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("rename legacy config: %w", err)
	}
	return nil
}

func (m *Manager) writeSessionConfig(state *sessionState, cfg *Config, si SessionInfo) error {
	dir := filepath.Dir(state.configPath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return fmt.Errorf("create session dir: %w", err)
	}
	if runtime.GOOS != "windows" && si.UID > 0 && si.UID <= math.MaxInt32 {
		_ = os.Chown(dir, int(si.UID), -1)
	}
	grantee := m.prepareSessionFolder(state, dir)

	data, err := yaml.Marshal(cfg)
	if err != nil {
		return fmt.Errorf("marshal config: %w", err)
	}

	state.configStale = true // until the write is known to have worked
	if err := runInFolder(dir, func() error { return replaceHelperConfig(state.configPath, data, 0600) }); err != nil {
		return err
	}
	state.configStale = false
	m.grantSessionFolder(state, dir, grantee)

	copied := *cfg
	if cfg.Branding != nil {
		b := *cfg.Branding
		copied.Branding = &b
	}
	state.lastConfig = &copied
	state.lastApplied = time.Now()
	return nil
}

// minConfigFlagVersion is the minimum helper version that supports --config.
var minConfigFlagVersion = [3]int{0, 14, 0}

func (m *Manager) ensureRunningSession(state *sessionState) error {
	// First check: scan the process table for breeze-helper.exe in this
	// session. This is the reliable check that the old code used (by process
	// name) — immune to PID tracking failures from launches whose PID is
	// unknown (the user-helper IPC path), Tauri re-exec, or missing status
	// files.
	// A running Assist is never stopped by the checks below: they gate only a
	// new launch.
	if isHelperRunningInSession(state.key, m.binaryPath) ||
		(state.spawnedPID > 0 && m.isOurProcessFunc(state.spawnedPID, m.binaryPath)) ||
		(state.pid > 0 && state.pid != state.spawnedPID && m.isOurProcessFunc(state.pid, m.binaryPath)) {
		// Running again (relaunched by the user, or the cause was fixed):
		// whatever kept it from starting no longer applies.
		state.launchIssue = ""
		state.webview2Refusal = ""
		state.clearUserWait()
		if state.watcherGaveUp {
			log.Info("breeze assist is running again; clearing its crash-loop state", "session", state.key)
			state.watcherGaveUp = false
		}
		return nil
	}
	// #6872: nothing to spawn. Checked BEFORE watcherGaveUp so a device that
	// burned its retries against a missing binary recovers on install.
	if !m.isInstalled() {
		return ErrNotInstalled
	}
	if state.watcherGaveUp {
		reason := m.crashLoopRetryReasonLocked(state)
		if reason == "" {
			return errCrashLoop
		}
		log.Warn("retrying breeze assist after its watcher gave up", "session", state.key, "reason", reason)
		state.watcherGaveUp = false
	}
	refusedBefore := state.launchIssue == InstallIssueNoDesktopSession
	// #10183: an Assist that cannot render would crash-loop silently.
	if !m.webview2GateLocked(state) {
		return errWebView2Outdated
	}
	// Kill any lingering helper that we lost track of (e.g. status file had
	// stale PID, so we kept spawning new ones). This prevents accumulating
	// hundreds of orphaned helper processes.
	if state.spawnedPID > 0 && state.spawnedPID != state.pid {
		_, _ = m.stopIfOursFunc(state.spawnedPID, m.binaryPath)
	}
	var pid int
	var err error
	// #10755: the helper reads a launch without --config as a person opening
	// Assist and shows its window (or tells a running instance to). Every
	// agent launch must stay hidden, so --config is dropped only for a helper
	// known to predate it, never because the version could not be read.
	if m.helperKnownToPredateConfigFlag() {
		pid, err = m.spawnFunc(state.key, m.binaryPath)
	} else {
		pid, err = m.spawnFunc(state.key, m.binaryPath, "--config", state.configPath)
	}
	if errors.Is(err, errNoDesktopSession) {
		// #13216: reported as an install issue and warned once per episode,
		// so a device that stays refused does not log every heartbeat.
		if !refusedBefore {
			log.Warn("breeze assist not started: no desktop session for the user", "session", state.key, "error", err.Error())
		}
		state.launchIssue = InstallIssueNoDesktopSession
	}
	if err != nil {
		return err
	}
	m.noteUserPresentLocked(state)
	state.pid = pid
	state.spawnedPID = pid
	// #10302: the heartbeat relaunches Assist outside the watcher; stamping
	// every launch keeps that relaunch from looking like a healthy run.
	state.lastSpawnAt = m.nowTime()
	// Watch the new process for its exit code (assist_exit.go). On the
	// user-helper launch path Assist exists by the time the spawn returns.
	m.trackAssistExitsLocked(state)
	return nil
}

// crashLoopRetryReasonLocked reports why a given-up session should try Assist
// again, or "" while it should stay given up: a different Assist version is
// installed (whoever installed it), or watcherGiveUpRetry has passed since the
// watcher gave up. Must be called with m.mu held.
func (m *Manager) crashLoopRetryReasonLocked(state *sessionState) string {
	if installed := m.installedVersionLocked(); installed != "" && state.gaveUpVersion != "" &&
		!helperVersionsMatch(installed, state.gaveUpVersion) {
		return "assist version changed from " + state.gaveUpVersion + " to " + installed
	}
	if m.nowTime().Sub(state.gaveUpAt) >= watcherGiveUpRetry {
		return "crash-loop retry after " + watcherGiveUpRetry.String()
	}
	return ""
}

// helperSupportsConfigFlag reports whether the installed helper is KNOWN to
// read --config. False when the version is unknown: callers use it to also
// write the shared legacy config, which is harmless for a current helper.
func (m *Manager) helperSupportsConfigFlag() bool {
	v := m.installedVersionLocked()
	if v == "" {
		return false
	}
	return semverAtLeast(v, minConfigFlagVersion)
}

// helperKnownToPredateConfigFlag reports whether the installed helper has a
// parseable version older than minConfigFlagVersion. An empty or unparseable
// version is not "old": the spawn keeps --config so Assist starts hidden
// (#10755).
func (m *Manager) helperKnownToPredateConfigFlag() bool {
	v, ok := parseSemverCore(m.installedVersionLocked())
	return ok && !semverCoreAtLeast(v, minConfigFlagVersion)
}

func semverAtLeast(version string, target [3]int) bool {
	v, ok := parseSemverCore(version)
	return ok && semverCoreAtLeast(v, target)
}

// parseSemverCore parses the major.minor.patch core of "[v]X.Y.Z[-pre]".
func parseSemverCore(version string) ([3]int, bool) {
	var core [3]int
	v := strings.TrimPrefix(strings.TrimSpace(version), "v")
	if idx := strings.IndexByte(v, '-'); idx >= 0 {
		v = v[:idx]
	}
	parts := strings.SplitN(v, ".", 3)
	if len(parts) < 3 {
		return core, false
	}
	for i := 0; i < 3; i++ {
		n, err := strconv.Atoi(parts[i])
		if err != nil {
			return core, false
		}
		core[i] = n
	}
	return core, true
}

func semverCoreAtLeast(v, target [3]int) bool {
	for i := 0; i < 3; i++ {
		if v[i] != target[i] {
			return v[i] > target[i]
		}
	}
	return true
}

func (m *Manager) ensureStoppedSession(state *sessionState) error {
	// The exits this causes are the agent's doing, not crashes.
	m.dropAssistExitProbesLocked(state)
	// Kill by spawned PID (authoritative), then by status-file PID if different,
	// which its user writes and stopStatusPIDLocked checks. stopIfOursFunc
	// verifies helper identity on the same handle it terminates with, so PID
	// reuse can't redirect the kill (#2531).
	stopped := make(map[int]bool, 2)
	if state.spawnedPID > 0 {
		if _, err := m.stopIfOursFunc(state.spawnedPID, m.binaryPath); err != nil {
			return err
		}
		stopped[state.spawnedPID] = true
	}
	if state.pid > 0 && !stopped[state.pid] {
		done, err := m.stopStatusPIDLocked(state)
		if err != nil {
			return err
		}
		stopped[state.pid] = done
	}
	// Then every helper still running in the session, whoever started it
	// (#6251). The tracked PIDs above are frequently unknown: a helper launched
	// through the user-role helper reports PID 0, a fresh agent process
	// remembers nothing it spawned before a restart, and an older helper may
	// write its status file somewhere this agent does not read. Stopping by PID
	// alone then silently stops nothing, leaving the old instance running
	// beside the one respawned next.
	for _, inst := range m.helperInstancesInSession(state.key) {
		if stopped[inst.PID] {
			continue
		}
		if _, err := m.stopIfOursFunc(inst.PID, m.binaryPath); err != nil {
			return err
		}
		stopped[inst.PID] = true
	}
	state.spawnedPID = 0
	return nil
}

func (m *Manager) allSessionsIdle() bool {
	for _, state := range m.sessions {
		status, err := ReadStatus(state.configPath)
		if err != nil {
			continue
		}
		if status.chatting() {
			return false
		}
	}
	return true
}

func (m *Manager) isInstalled() bool {
	_, err := os.Stat(m.binaryPath)
	return err == nil
}

// IsInstalled reports whether the helper binary is present on disk. Exported
// so the heartbeat downgrade guard can distinguish "not installed" from
// "installed but version unreadable" (the latter must fail closed).
func (m *Manager) IsInstalled() bool {
	return m.isInstalled()
}

// downloadAndInstall downloads, INTEGRITY-VERIFIES, and installs the
// platform-appropriate helper package for the given target version.
//
// The download goes through m.downloadFunc (the verified, updater-backed
// downloader) which enforces: Ed25519 signed-release-manifest verification, a
// SHA-256 checksum match over the downloaded bytes, download host == configured
// control-plane ServerURL, and refusal to follow off-origin redirects. Only
// AFTER those checks pass is the privileged installer (installPackageFunc:
// msiexec /i as SYSTEM, hdiutil + cp -R as root) invoked. This closes the
// HIGH-severity RCE where unsigned bytes from a GitHub-CDN redirect were
// executed with full privileges.
//
// Fails closed: with no signed target version there is no manifest entry to
// verify against, so we refuse rather than fetch unversioned/unverified bytes.
func (m *Manager) downloadAndInstall(version string) error {
	if m.authToken == nil {
		return fmt.Errorf("cannot download helper: auth token not available")
	}
	if version == "" {
		return fmt.Errorf("cannot install helper: no signed target version available (refusing to fetch unverified bytes)")
	}
	if m.downloadFunc == nil {
		return fmt.Errorf("cannot download helper: verified downloader not configured")
	}

	log.Info("downloading helper package (verified)", "version", version, "server", m.resolveServerURL())

	verifiedPath, err := m.downloadFunc(version)
	if err != nil {
		return fmt.Errorf("download helper: %w", err)
	}
	defer os.Remove(verifiedPath)

	if err := installPackageFunc(verifiedPath, m.binaryPath, version); err != nil {
		return fmt.Errorf("install helper package: %w", err)
	}

	// The package manager's exit code is not proof the binary was replaced
	// (#6252: msiexec exit 0 left breeze-helper.exe on the old version through
	// six releases). Where the on-disk version is readable, it must now be the
	// target; a mismatch is a failed install so the caller rolls back, counts
	// it toward the retry cap, and stops claiming success.
	//
	// On a platform that CAN read the version (Windows, macOS), a read failure
	// right after install is also a failure: accepting it would clear the
	// pending update with the result unproven, which is the #6252 blind spot
	// again. A transient failure (AV scanning the fresh binary) is retried by
	// applyPendingUpdate on a later heartbeat, up to the failure cap.
	onDisk, err := m.readBinaryVersion()
	switch {
	case errors.Is(err, errBinaryVersionUnsupported):
		// Linux: no version metadata; the package manager result stands.
	case err != nil:
		return fmt.Errorf("%w: on-disk version unreadable after install (target %q): %v",
			errHelperInstallNotApplied, version, err)
	case !helperVersionsMatch(onDisk, version):
		return fmt.Errorf("%w: on-disk version %q, target %q (msiexec may have skipped the upgrade or deferred file replacement until reboot)",
			errHelperInstallNotApplied, onDisk, version)
	}

	log.Info("helper installed", "path", m.binaryPath, "version", version)
	// The agent made this install, so deploy off may remove it (#10185).
	m.markInstalledLocked(version)
	// The binary at an allowlisted path just changed. Let the session broker
	// re-hash it before any session spawns the new build (#7043).
	m.notifyInstalledLocked()
	return nil
}

// notifyInstalledLocked runs the WithOnInstalled callback, if any. Must be
// called with m.mu held.
func (m *Manager) notifyInstalledLocked() {
	if m.onInstalled != nil {
		m.onInstalled(m.binaryPath)
	}
}

// readBinaryVersion reads the installed helper binary's stamped version.
func (m *Manager) readBinaryVersion() (string, error) {
	if m.binaryVersionFunc == nil {
		return "", errBinaryVersionUnsupported
	}
	return m.binaryVersionFunc(m.binaryPath)
}

// CheckUpdate stores a pending Helper version upgrade.
func (m *Manager) CheckUpdate(targetVersion string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.isAbandonedLocked(targetVersion) {
		return // already failed for this version; retried after the cooldown
	}
	if m.pendingHelperVersion != targetVersion {
		log.Info("helper update pending", "targetVersion", targetVersion)
		m.pendingHelperVersion = targetVersion
		// The failure count follows its version (see recordInstallFailureLocked):
		// a different version starts fresh, but the same version re-offered
		// after a withdrawal keeps its count so a flapping offer cannot
		// defeat the cap.
		if m.failuresVersion != targetVersion {
			m.clearInstallFailuresLocked()
		}
		// Only clear abandonedVersion when a genuinely different version is
		// requested. This prevents re-triggering a failed update.
		if m.abandonedVersion != "" && targetVersion != m.abandonedVersion {
			m.abandonedVersion = ""
			m.abandonedAt = time.Time{}
		}
	}
}

// InstalledVersion returns the installed helper version: the version stamped
// into the on-disk binary where the platform can read it, otherwise the first
// readable per-session helper status version. It is "" when the helper binary
// is not on disk, which is what the heartbeat reports as "not installed".
func (m *Manager) InstalledVersion() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.installedVersionLocked()
}

// DowngradeFloorVersion returns the version the heartbeat's helper downgrade
// guard compares a server offer against. While the binary is on disk it is
// InstalledVersion. When the binary is gone it is still the last version the
// helper's status files name, so deleting the install does not turn an older
// signed release into an acceptable "fresh install" (see helperUpgradeAllowed).
// A reinstall of that version or a newer one is still allowed.
func (m *Manager) DowngradeFloorVersion() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.lastKnownVersionLocked()
}

// installedVersionLocked is the helper version actually installed, or "" when
// the binary is not on disk (#13141). The status files lastKnownVersionLocked
// falls back to are written by a running helper and outlive it: after an admin
// deleted the install folder, they kept the heartbeat reporting the old
// version, so the server never took its bootstrap-install path ("no helper
// version reported") and the device waited for an offer that never came.
//
// No race with an install: every install path (downloadAndInstall, rollback)
// runs with m.mu held, and so does this read, so a binary being rewritten in
// place is never observed mid-write.
//
// Must be called with m.mu held.
func (m *Manager) installedVersionLocked() string {
	if !m.isInstalled() {
		// Reset the unreadable-version dedupe as lastKnownVersionLocked would,
		// so a reinstall that hits the same read error still warns.
		m.lastBinaryVersionErr = ""
		return ""
	}
	return m.lastKnownVersionLocked()
}

// lastKnownVersionLocked reads the binary's stamped version, falling back to
// the helper status files. It does not check that the binary exists: use
// installedVersionLocked for what is installed. Must be called with m.mu held.
func (m *Manager) lastKnownVersionLocked() string {
	// The on-disk binary is authoritative (#6252). The status files below are
	// written by a RUNNING helper, so they are empty whenever no helper has run
	// in a tracked session yet — a new Windows session id after logoff/logon,
	// a WTS blip that dropped the session, a crash-looping helper — and they
	// lag the binary after an install until the old process restarts. An
	// empty version made the heartbeat downgrade guard refuse every update as
	// invalid_current, and made helperSupportsConfigFlag spawn the helper
	// without --config, so it wrote its status to the legacy root file this
	// function ignores once sessions/ exists: the version could never recover.
	// (Since #10755 an unknown version no longer drops --config from the spawn.)
	if v, err := m.readBinaryVersion(); err == nil && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	} else if err != nil && !errors.Is(err, errBinaryVersionUnsupported) && m.isInstalled() {
		// Warn (shipped) but only when the error changes: this runs every
		// heartbeat and per session, and a persistently unreadable version
		// must be visible server-side without flooding the log.
		if msg := err.Error(); msg != m.lastBinaryVersionErr {
			m.lastBinaryVersionErr = msg
			log.Warn("helper binary version unreadable, falling back to session status", "path", m.binaryPath, "error", msg)
		}
	} else {
		m.lastBinaryVersionErr = ""
		// Linux: the AppImage names no version, and the status files below are
		// empty until a helper has run in a tracked session. The record of the
		// agent's own install names it, for exactly that file (#14383).
		if errors.Is(err, errBinaryVersionUnsupported) {
			if v := m.recordedVersionLocked(); v != "" {
				return v
			}
		}
	}
	for _, state := range m.sessions {
		status, err := ReadStatus(state.configPath)
		if err != nil {
			continue
		}
		if status.Version != "" {
			return status.Version
		}
	}
	// Fallback to legacy root helper_status.yaml in baseDir only if no per-session
	// state exists on disk. Once the sessions/ directory exists, per-session status
	// is authoritative and the legacy root file must not be read (otherwise a stale
	// root status from an older helper could re-drive updates repeatedly).
	// We pass helper_config.yaml because ReadStatus derives helper_status.yaml from it.
	if m.baseDir != "" && !m.hasResidualState() {
		legacyConfig := m.legacyConfigPath()
		if status, err := ReadStatus(legacyConfig); err == nil && status.Version != "" {
			return status.Version
		}
	}
	return ""
}

// applyPendingUpdate checks if a Helper update is pending and all sessions are idle.
// Must be called with m.mu held.
func (m *Manager) applyPendingUpdate() {
	if m.pendingHelperVersion == "" {
		return
	}

	// A kept backup (#7357) is deliberately not released here: a build that
	// installed but would not start, with a rollback that could not replace
	// it, is at the target version too. Releasing would expose the only good
	// copy to the next update's backup.
	if installed := m.installedVersionLocked(); installed == m.pendingHelperVersion || helperVersionsMatch(installed, m.pendingHelperVersion) {
		log.Info("helper already at target version, clearing pending update", "version", installed)
		m.pendingHelperVersion = ""
		m.clearInstallFailuresLocked()
		// The target build reached the disk without this install path
		// recording it (msiexec deferred the replacement to a reboot, #6252):
		// keep the agent's marker on the version now installed (#10185).
		m.remarkInstalledLocked()
		return
	}

	if m.abandonIfExhaustedLocked() {
		return
	}

	if !m.allSessionsIdle() {
		log.Debug("helper update deferred, chat active", "targetVersion", m.pendingHelperVersion)
		return
	}
	// The install stops every helper, including ones in sessions the
	// console-only enumerator does not track (RDP), so the chat gate has to
	// cover them too (#7113).
	if m.untrackedChatActiveLocked() {
		return
	}
	lease, acquired := updater.TryBeginProcessMutation("helper-update")
	if !acquired {
		log.Debug("helper update deferred, another component mutation is active", "targetVersion", m.pendingHelperVersion)
		return
	}
	defer lease.Release()

	log.Info("helper is idle, applying update", "targetVersion", m.pendingHelperVersion)

	var stopped []*sessionState
	tracked := make(map[string]bool, len(m.sessions))
	for _, state := range m.sessions {
		state.refreshPID()
		m.stopSessionWatcher(state)
		// Listed before the stop so a session whose stop fails gets its
		// watcher back below.
		stopped = append(stopped, state)
		tracked[state.key] = true
		if err := m.ensureStoppedSession(state); err != nil {
			m.abortUpdateBeforeInstallLocked(stopped, fmt.Errorf("stop helper in session %s: %w", state.key, err))
			return
		}
	}
	// A helper in a session the enumerator does not track (RDP, or one started
	// outside the agent) still maps breeze-helper.exe. Left running, msiexec
	// meets a file in use: it fails (1603) or defers the replacement to a
	// reboot (#7113).
	if _, busy, err := m.stopHelperInstancesLocked(tracked); err != nil {
		m.abortUpdateBeforeInstallLocked(stopped, fmt.Errorf("stop helper in untracked session: %w", err))
		return
	} else if len(busy) > 0 {
		// A chat started after the gate above. Not a failed attempt: retry on
		// a later heartbeat, as the gate would have.
		log.Info("helper update deferred, chat started in an untracked session", "pids", busy,
			"targetVersion", m.pendingHelperVersion)
		m.restartSessionsLocked(stopped)
		return
	}

	// The rollback below restores only the file. On Windows, an msiexec that
	// succeeded has already registered the product at the target, so a
	// restored exe sits under a newer registration. That is deliberate (a
	// working old helper beats a new one that will not start), and the next
	// retry recovers from it: installMSI forces a file reinstall when the
	// product is registered at the target (#6868).
	//
	// After a rollback that kept the backup, the backup is the only good copy
	// and this attempt restores it on failure instead of backing up the
	// current (broken) binary (#7357).
	backup := m.backupForUpdateLocked()

	if err := m.downloadAndInstall(m.pendingHelperVersion); err != nil {
		m.recordInstallFailureLocked(m.pendingHelperVersion)
		// Same presigned-URL hazard as the install path above.
		key, value := updater.SafeDownloadErrorFields(err)
		log.Error("failed to install helper update", key, value,
			"targetVersion", m.pendingHelperVersion, "failures", m.updateFailures)
		m.rollbackBinaryLocked(backup)
		m.restartSessionsLocked(stopped)
		return
	}

	for i, state := range stopped {
		state.pid = 0
		state.freshCrashTracking() // new binary — give it a fresh chance
		if err := m.ensureRunningSession(state); errors.Is(err, errWebView2Outdated) {
			// The new build installed; this device's WebView2 runtime is what
			// keeps it from starting, and rolling back cannot fix that. Keep
			// it: the gate logged the refusal, the heartbeat reports
			// webview2_outdated, and it launches once the runtime is updated.
			// Counting it as a failed update would reinstall and roll back
			// every heartbeat until the version is abandoned.
			continue
		} else if err != nil {
			// A new build that will not start is a failed attempt, the same as
			// a failed msiexec, so it counts toward the retry cap (#7049).
			m.recordInstallFailureLocked(m.pendingHelperVersion)
			log.Error("failed to start updated helper", "session", state.key, "error", err.Error(),
				"targetVersion", m.pendingHelperVersion, "failures", m.updateFailures)
			// The sessions started before this one run the new exe, and Windows
			// refuses to replace a mapped image ("Access is denied"). Stop them,
			// and this one in case its spawn half-succeeded, before restoring
			// (#6869).
			for _, started := range stopped[:i+1] {
				m.stopSessionWatcher(started)
				if err := m.ensureStoppedSession(started); err != nil {
					log.Warn("failed to stop updated helper before rollback", "session", started.key, "error", err.Error())
				}
				started.pid = 0
			}
			m.rollbackBinaryLocked(backup)
			// The marker names the build just rolled back (#10185).
			m.remarkInstalledLocked()
			// The install already told the broker about the new build, and
			// the rollback just put the previous one back. Refresh again
			// before respawning it, or the broker rejects it (#7043).
			m.notifyInstalledLocked()
			m.restartSessionsLocked(stopped)
			return
		}
		m.startSessionWatcher(state)
	}

	log.Info("helper updated successfully", "requestedVersion", m.pendingHelperVersion)
	m.pendingHelperVersion = ""
	m.clearInstallFailuresLocked()
	// The new build installed and started: it supersedes any kept copy.
	_ = os.Remove(m.backupPath())
	m.releaseKeptBackupLocked()
}

// abortUpdateBeforeInstallLocked gives up on this update attempt before the
// installer ran, because a helper holding the binary could not be stopped. It
// is a failed attempt and counts toward the retry cap (#7113): uncounted, a
// stop that keeps failing is retried on every heartbeat for good. The sessions
// already stopped get their helper and watcher back. Must be called with m.mu
// held.
func (m *Manager) abortUpdateBeforeInstallLocked(stopped []*sessionState, err error) {
	m.recordInstallFailureLocked(m.pendingHelperVersion)
	log.Error("failed to stop breeze assist for update", "error", err.Error(),
		"targetVersion", m.pendingHelperVersion, "failures", m.updateFailures)
	m.restartSessionsLocked(stopped)
}

// Shutdown stops all session watchers gracefully. Unlike the Apply/update
// paths (which call stopSessionWatcher and immediately restart a new
// watcher), Shutdown must not hang — systemd caps total stop time and a
// watcher stuck in process spawn would prevent the agent from exiting.
// Uses the bounded variant which abandons stuck watchers after a short wait.
func (m *Manager) Shutdown() {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, state := range m.sessions {
		m.stopSessionWatcherBounded(state, watcherStopTimeout)
	}
}

func (m *Manager) startSessionWatcher(state *sessionState) {
	if state.watcher != nil {
		select {
		case <-state.watcher.done:
			// Exited on its own — ErrNotInstalled (#6872) or gave up — so a
			// fresh one can take over.
			state.watcher = nil
		default:
			return
		}
	}
	w := newSessionWatcher(m.ctx, m, state)
	state.watcher = w
	go w.run()
}

// stopSessionWatcher cancels the watcher and waits unbounded for it to
// return. Used on hot paths (Apply, applyPendingUpdate) that immediately
// start a new watcher for the same session — abandoning the old goroutine
// there would let two watchers race on the same sessionState (and a
// mid-spawn watcher could TOCTOU the helper binary during an update).
// For the process-exit path, Shutdown calls stopSessionWatcherBounded.
func (m *Manager) stopSessionWatcher(state *sessionState) {
	if state == nil || state.watcher == nil {
		return
	}
	w := state.watcher
	state.watcher = nil
	w.cancel()
	m.mu.Unlock()
	<-w.done
	m.mu.Lock()
}

// stopSessionWatcherBounded is the shutdown-only variant that abandons a
// stuck watcher after d. The leaked goroutine is harmless at shutdown
// because the process is about to exit.
func (m *Manager) stopSessionWatcherBounded(state *sessionState, d time.Duration) {
	if state == nil || state.watcher == nil {
		return
	}
	w := state.watcher
	state.watcher = nil
	w.cancel()
	m.mu.Unlock()
	select {
	case <-w.done:
	case <-time.After(d):
		log.Warn("session watcher shutdown timed out, abandoning", "session", state.key)
	}
	m.mu.Lock()
}
