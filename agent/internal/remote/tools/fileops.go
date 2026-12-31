package tools

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/wire"
)

const (
	// maxFileReadSize is the maximum file size for reading (1MB)
	maxFileReadSize = 1024 * 1024
	// MaxFileWriteSize is the maximum decoded size a file_write command may
	// carry (~5.46MB base64-encoded on the wire). Exported because the
	// websocket read limit (websocket.maxMessageSize) is derived from it —
	// bumping this constant forces reconsideration of that limit via
	// TestMaxMessageSizeCoversLargestLegitimateFrame. The API-side upload
	// schema (apps/api/src/routes/systemTools/schemas.ts fileUploadBodySchema)
	// mirrors this cap.
	MaxFileWriteSize     = 4 * 1024 * 1024
	defaultFileListLimit = 1000
	maxFileListLimit     = 5000
	maxTrashListItems    = 500
	maxTrashMetadataSize = 64 * 1024
	maxTrashPurgeErrors  = 32
)

// deniedSystemPaths are critical system paths that mutating file operations should never target directly.
var deniedSystemPaths = []string{"/", "/boot", "/proc", "/sys", "/dev", "/bin", "/sbin", "/usr"}

// getTrashDirFunc returns the trash directory path. Variable allows test injection.
var getTrashDirFunc = getTrashDir

func readTrashMetadata(metaPath string) (*TrashMetadata, error) {
	info, err := os.Stat(metaPath)
	if err != nil {
		return nil, err
	}
	if info.Size() > maxTrashMetadataSize {
		return nil, errorCodef(wire.ErrCodeTrashMetadataTooLarge, "trash metadata exceeds maximum size of %d bytes", maxTrashMetadataSize)
	}
	metaBytes, err := os.ReadFile(metaPath)
	if err != nil {
		return nil, err
	}
	var meta TrashMetadata
	if err := json.Unmarshal(metaBytes, &meta); err != nil {
		return nil, err
	}
	return &meta, nil
}

// Home/data-dir resolvers, indirected for test injection (#6413).
var (
	userHomeDirFunc   = os.UserHomeDir
	passwdHomeDirFunc = passwdHomeDir
	agentDataDirFunc  = config.GetDataDir
	// agentConfigDirFunc resolves the agent's OWN config/secrets directory
	// (holds agent.yaml and secrets.yaml — the bearer and mTLS credentials the
	// agent authenticates to the API with). Indirected like the data-dir
	// resolver above for test injection, and read live rather than hardcoded
	// so a non-default install location (an alternate ProgramData root, a
	// relocated /etc/breeze, etc.) is still covered — the static patterns
	// below only catch the well-known defaults.
	agentConfigDirFunc = config.ConfigDir
)

// passwdHomeDir resolves the current user's home directory from the system
// user database rather than the environment. os.UserHomeDir only reads $HOME
// (USERPROFILE on Windows), which is unset in non-login execution contexts
// such as a systemd unit without a User= home, cron, or a bare service
// manager — the exact condition that made every delete fail in #6413.
func passwdHomeDir() (string, error) {
	u, err := user.Current()
	if err != nil {
		return "", fmt.Errorf("user database lookup failed: %w", err)
	}
	if u.HomeDir == "" {
		return "", fmt.Errorf("user database entry for %q has no home directory", u.Username)
	}
	return u.HomeDir, nil
}

// resolveHomeDir returns the current user's home directory, preferring the
// environment and falling back to the system user database. Both attempts are
// reported on failure so an operator can tell which one is broken.
func resolveHomeDir() (string, error) {
	home, envErr := userHomeDirFunc()
	if envErr == nil && home != "" {
		return home, nil
	}
	if envErr == nil {
		envErr = errors.New("home directory is empty")
	}
	home, pwErr := passwdHomeDirFunc()
	if pwErr == nil && home != "" {
		return home, nil
	}
	if pwErr == nil {
		pwErr = errors.New("home directory is empty")
	}
	return "", fmt.Errorf("failed to get home directory (environment: %v; user database: %v)", envErr, pwErr)
}

// trashDirCandidate is one candidate location for the trash, tried in order.
type trashDirCandidate struct {
	label   string
	resolve func() (string, error)
}

// trashDirCandidates lists trash locations in preference order. The per-user
// home trash stays first so existing installs keep their trash path; the agent
// data directory is the service-context fallback, since the agent always owns
// it regardless of environment state (#6413).
func trashDirCandidates() []trashDirCandidate {
	return []trashDirCandidate{
		{
			label: "home directory from environment",
			resolve: func() (string, error) {
				home, err := userHomeDirFunc()
				if err != nil {
					return "", err
				}
				if home == "" {
					return "", errors.New("home directory is empty")
				}
				return filepath.Join(home, ".breeze-trash"), nil
			},
		},
		{
			label: "home directory from user database",
			resolve: func() (string, error) {
				home, err := passwdHomeDirFunc()
				if err != nil {
					return "", err
				}
				if home == "" {
					return "", errors.New("home directory is empty")
				}
				return filepath.Join(home, ".breeze-trash"), nil
			},
		},
		{
			label: "agent data directory",
			resolve: func() (string, error) {
				dataDir := agentDataDirFunc()
				if dataDir == "" {
					return "", errors.New("agent data directory is not configured")
				}
				return filepath.Join(dataDir, "trash"), nil
			},
		},
	}
}

// getTrashDir returns a usable trash directory, walking the candidate list
// until one can be created. Before #6413 this resolved $HOME only, so an agent
// running without $HOME failed every soft delete outright even though the
// target file was perfectly deletable.
func getTrashDir() (string, error) {
	candidates := trashDirCandidates()
	attempts := make([]string, 0, len(candidates))
	for i, candidate := range candidates {
		dir, err := candidate.resolve()
		if err != nil {
			attempts = append(attempts, fmt.Sprintf("%s: %v", candidate.label, err))
			continue
		}
		if err := os.MkdirAll(dir, 0700); err != nil {
			attempts = append(attempts, fmt.Sprintf("%s (%s): %v", candidate.label, dir, err))
			continue
		}
		// MkdirAll only applies the mode to directories it creates, so a
		// trash directory that already existed (e.g. under a 0755
		// installer-created data dir) keeps its old mode. Trashed content is
		// whatever an operator just deleted, so force owner-only access
		// regardless of how the directory came to exist.
		if err := os.Chmod(dir, 0700); err != nil {
			attempts = append(attempts, fmt.Sprintf("%s (%s): cannot restrict permissions: %v", candidate.label, dir, err))
			continue
		}
		if i > 0 {
			// A fallback relocates the trash away from the per-user home, so
			// a later restore looks in a different place. Never let that
			// happen without a trace (#6413).
			logTrashFallbackOnce(dir, candidate.label, attempts)
		}
		return dir, nil
	}
	err := fmt.Errorf(
		"no usable trash directory (tried %s) — retry with \"permanent\": true to delete without moving to trash",
		strings.Join(attempts, "; "),
	)
	fileopsLog.Error("no usable trash directory", "error", err.Error())
	return "", err
}

// trashFallbackLogged records the fallback trash directories already
// reported, so a repeated delete does not reprint the same warning.
var trashFallbackLogged sync.Map

func logTrashFallbackOnce(dir, label string, attempts []string) {
	if _, loaded := trashFallbackLogged.LoadOrStore(dir, struct{}{}); loaded {
		return
	}
	fileopsLog.Warn("using fallback trash location; trashed items will NOT appear under the per-user home trash",
		"dir", dir, "label", label, "attempts", strings.Join(attempts, "; "))
}

var fileopsLog = logging.L("fileops")

const trashMaxAgeDays = 30

// isDeniedSystemPath checks whether the given cleaned path matches a denied system path.
func isDeniedSystemPath(cleanPath string) bool {
	for _, d := range deniedSystemPaths {
		if cleanPath == d {
			return true
		}
	}
	return false
}

// sensitiveReadPatterns are lowercased, forward-slash-normalized path fragments
// for credential/secret stores that must never be exfiltrated via a file read or
// directory list. This is a defense-in-depth deny-list: the primary
// gate is the API re-tiering that forces devices.execute + Tier-3 approval, but
// the agent runs as root/LocalSystem and must not blindly trust the path it is
// handed. Matched at a path-component boundary (see matchesPathFragment) so e.g.
// ".../config/system" does not spuriously match ".../config/systemprofile".
var sensitiveReadPatterns = []string{
	// Unix / Linux credential + secret stores
	"/etc/shadow",
	"/etc/gshadow",
	"/etc/sudoers",
	"/etc/sudoers.d",
	"/etc/ssl/private",
	// macOS shadow-equivalent
	"/private/etc/master.passwd",
	"/etc/master.passwd",
	// Windows registry credential hives
	"/windows/system32/config/sam",
	"/windows/system32/config/security",
	"/windows/system32/config/system",
	"/windows/ntds/ntds.dit",
	// macOS keychain stores. Listed without a trailing separator so the
	// Keychains directory node is denied alongside its contents (#3385) — every
	// file under it is credential material, so there is nothing to allow through.
	"/library/keychains",
	// The agent's own config/secrets directory, well-known default locations
	// holds agent.yaml and secrets.yaml, which carry the
	// agent's bearer token and mTLS client certificate/key. A devices:execute
	// caller browsing the filesystem must not be able to read the agent's own
	// credentials back out through the file browser. The live-configured
	// location (which also covers a non-default install path) is checked
	// separately below via agentConfigDirFunc.
	"/programdata/breeze",                 // Windows default
	"/etc/breeze",                         // Linux default
	"/library/application support/breeze", // macOS default (also covers the data dir under it)
	// The agent's data folder on Linux, which holds keys/ (the PAM rule cache
	// key) beside its state stores. On Windows and macOS the data folder sits
	// inside the configuration folder listed above.
	"/var/lib/breeze",
}

// sensitiveReadBasenames are lowercased filenames that are credential stores
// regardless of directory (browser password databases, etc.).
var sensitiveReadBasenames = map[string]bool{
	"login data":            true, // Chrome / Edge / Brave / Chromium
	"key4.db":               true, // Firefox NSS key DB
	"logins.json":           true, // Firefox saved logins
	"signons.sqlite":        true, // legacy Firefox logins
	"cookies.sqlite":        true, // Firefox cookies (session theft)
	"cookies":               true, // Chrome / Edge / Brave / Chromium cookie DB (no extension)
	"cookies.binarycookies": true, // Safari cookie store (macOS)
	"local state":           true, // Chrome / Edge / Brave / Chromium (holds the AES master key for encrypted cookies/passwords)
	".git-credentials":      true, // git credential.helper=store plaintext token cache
	".env":                  true, // application secrets/config (API keys, DB connection strings)
}

// matchesPathFragment reports whether frag occurs in norm at a path-component
// boundary: as an exact match, a trailing component, or an interior directory.
func matchesPathFragment(norm, frag string) bool {
	return norm == frag ||
		strings.HasSuffix(norm, frag) ||
		strings.Contains(norm, frag+"/")
}

// isSensitiveReadPath reports whether reading/listing the given path would expose
// a well-known secret store. The comparison is OS-agnostic (backslashes are
// normalized to forward slashes and case is folded), so a Windows target checked
// on a Unix host still matches.
//
// Every deny-list entry is anchored at a path-component boundary, and a
// directory entry denies the directory node itself as well as everything under
// it (#3385) — matchesPathFragment covers both, so entries must NOT carry a
// trailing separator.
func isSensitiveReadPath(p string) bool {
	// Resolve against the working directory first: the deny-list entries are all
	// rooted, so a relative path ("etc/shadow") would slip past every rule while
	// still opening the sensitive target, because the OS resolves it against the
	// same CWD. Agent services routinely run with CWD "/" (Unix) or
	// C:\Windows\System32 (Windows), which puts the deny-list squarely in reach.
	// If the CWD cannot be determined, fall back to the caller's path — the
	// rooted-path rules below still apply.
	if abs, err := filepath.Abs(p); err == nil {
		p = abs
	}

	// Normalize backslashes explicitly: filepath.ToSlash is a no-op on Unix, but
	// the agent may be asked to read a Windows path (or a Windows path may reach
	// a Unix test host), so fold both separators unconditionally.
	norm := strings.ToLower(strings.ReplaceAll(p, "\\", "/"))

	forms := []string{norm}
	if runtime.GOOS == "windows" || hasDrivePrefix(norm) || strings.HasPrefix(norm, "//") {
		var settled bool
		forms, settled = windowsContainmentForms(norm)
		if !settled {
			// A spelling whose links do not settle cannot be cleared.
			return true
		}
	}

	configForms := agentConfigDirForms()
	for _, form := range forms {
		if isSensitiveNormalizedForm(form, configForms) {
			return true
		}
	}
	return false
}

// isSensitiveNormalizedForm applies the deny-list to one lowercased,
// forward-slashed spelling of a path.
func isSensitiveNormalizedForm(norm string, configForms []string) bool {
	for _, frag := range sensitiveReadPatterns {
		if matchesPathFragment(norm, frag) {
			return true
		}
	}

	if matchesSensitiveFileName(norm) {
		return true
	}

	// The agent's own config/secrets directory at its actual configured
	// location (covers a non-default install path; the well-known defaults
	// are also covered statically in sensitiveReadPatterns above so this
	// still denies even if ConfigDir() cannot be resolved for some reason).
	for _, configForm := range configForms {
		if matchesPathFragment(norm, configForm) {
			return true
		}
	}

	return false
}

// matchesSensitiveFileName applies the rules that identify a credential
// store by its own name (browser password and cookie databases, SSH private
// keys, cloud CLI credentials, keychain files) to one lowercased,
// forward-slashed spelling of a path, wherever it sits.
func matchesSensitiveFileName(norm string) bool {
	base := norm
	if i := strings.LastIndex(norm, "/"); i >= 0 {
		base = norm[i+1:]
	}
	if sensitiveReadBasenames[base] || sensitiveReadBasenames[diagStripSidecar(base)] {
		return true
	}

	// SSH private keys: any file under a .ssh directory whose name looks like a
	// private key (id_*, identity) and is not the public half (*.pub).
	if strings.Contains(norm, "/.ssh/") {
		if base == "identity" || base == "authorized_keys" {
			return true
		}
		if strings.HasPrefix(base, "id_") && !strings.HasSuffix(base, ".pub") {
			return true
		}
	}

	// AWS CLI credentials file, wherever its containing .aws directory lives
	// (normally under a home directory, but not assumed to be — the same
	// reasoning as the .ssh check above).
	if strings.Contains(norm, "/.aws/") && base == "credentials" {
		return true
	}

	// kubectl config, same reasoning as .aws/credentials above.
	if strings.Contains(norm, "/.kube/") && base == "config" {
		return true
	}

	// macOS keychain files outside the standard Keychains directory. The
	// directory itself (and everything under it) is covered by the
	// "/library/keychains" entry in sensitiveReadPatterns.
	if strings.HasSuffix(base, ".keychain") || strings.HasSuffix(base, ".keychain-db") {
		return true
	}

	return false
}

// agentConfigDirForms returns the spellings the agent's own config directory
// is compared under: as configured, and as the filesystem resolves it (so a
// target reached through a junction, a symlink or an 8.3 name is compared
// against the same canonical location).
func agentConfigDirForms() []string {
	configDir := agentConfigDirFunc()
	if configDir == "" {
		return nil
	}
	var forms []string
	add := func(p string) {
		n := strings.TrimSuffix(strings.ToLower(strings.ReplaceAll(p, "\\", "/")), "/")
		if n == "" {
			return
		}
		for _, existing := range forms {
			if existing == n {
				return
			}
		}
		forms = append(forms, n)
	}
	add(configDir)
	if runtime.GOOS == "windows" {
		if folded, settled := windowsContainmentForms(forms[0]); settled {
			add(folded[len(folded)-1])
		}
	}
	if resolved, ok := resolvedConfigDir(configDir); ok {
		add(resolved)
	}
	return forms
}

// resolvedConfigDirCache memoises the last config-directory resolution, which
// costs a filesystem round trip and is consulted once per deny-list check
// (thousands of times in a directory walk).
var resolvedConfigDirCache struct {
	sync.Mutex
	in, out string
	ok      bool
}

func resolvedConfigDir(configDir string) (string, bool) {
	resolvedConfigDirCache.Lock()
	defer resolvedConfigDirCache.Unlock()
	if resolvedConfigDirCache.in == configDir && resolvedConfigDirCache.ok {
		return resolvedConfigDirCache.out, true
	}
	out, ok := resolveForContainment(configDir)
	// A resolution through a missing directory is not cached: once the
	// directory exists the answer can change.
	if _, err := os.Stat(configDir); err == nil && ok {
		resolvedConfigDirCache.in, resolvedConfigDirCache.out, resolvedConfigDirCache.ok = configDir, out, true
	}
	return out, ok
}

// enforcePathContainment blocks an operation against an obviously-sensitive
// credential store. Links are resolved first (resolveForContainment:
// filepath.EvalSymlinks on Unix, the final path of an open handle on Windows)
// so a link whose own name is innocuous cannot be used to escape the
// deny-list; both the literal path and the resolved path are checked.
//
// This is the path-level gate that runs before anything is created. The
// operations that open their target then re-check the handle they use
// (checkOpenedForContainment, openForWriteChecked, pinEntry), which is the
// check a concurrent re-pointing of a link cannot get around.
//
// verb names the operation in the error ("read", "copy", "rename", …) so the
// denial is attributable in agent logs and command results.
//
// KNOWN LIMITATION: this is path-string matching, so a HARD link to a credential
// store under an innocuous name is invisible to it — a hard link has no
// "resolved path" for EvalSymlinks to follow, and os.Lstat reports it as an
// ordinary regular file. Closing that would mean comparing inode/device
// identity against the deny-list, which is a different mechanism. It is not
// reachable through this toolset (nothing here creates links) and requires a
// hard link already present on the target filesystem; it is called out so the
// next reader does not mistake the symlink handling for complete link coverage.
//
// The path must also be an absolute local path (localPathFormError): network
// shares, device namespaces and relative spellings are refused first, for
// every operation that comes through here.
func EnforcePathContainment(verb, cleanPath string) error {
	if err := localPathFormError(cleanPath); err != nil {
		return err
	}
	if isSensitiveReadPath(cleanPath) {
		return errorCodef(wire.ErrCodeSensitivePathDenied, "%s denied on sensitive path: %s", verb, cleanPath)
	}
	if resolved, ok := resolveForContainment(cleanPath); ok && resolved != cleanPath {
		if isSensitiveReadPath(resolved) {
			return errorCodef(wire.ErrCodeSensitivePathDenied, "%s denied on sensitive path (via symlink): %s", verb, cleanPath)
		}
	}
	return nil
}

// containmentDeniedError is a refusal by the deny-list (as opposed to an I/O
// failure), so callers can report it verbatim instead of wrapping it as
// "failed to ...".
type containmentDeniedError struct{ msg string }

func (e *containmentDeniedError) Error() string { return e.msg }

// Deliberately untagged: a containment denial is either a deny-list hit (the
// caller wraps those in withErrorCode(wire.ErrCodeSensitivePathDenied, ...)) or
// a fail-closed "cannot determine where X resolves" I/O fault, which today's
// prose classifier answers as a 500 and must keep answering as one (#4026).
func containmentDeniedf(format string, args ...any) error {
	return &containmentDeniedError{msg: fmt.Sprintf(format, args...)}
}

func isContainmentDenied(err error) bool {
	var denied *containmentDeniedError
	return errors.As(err, &denied)
}

// testHookAfterPathCheck, when set by a test, runs after an operation's
// path-level containment check and before it opens its target, which is the
// window a concurrent re-pointing of a junction or symlink would use.
var testHookAfterPathCheck func(path string)

func afterPathCheck(path string) {
	if testHookAfterPathCheck != nil {
		testHookAfterPathCheck(path)
	}
}

// testHookBeforeTrashCopy, when set by a test, runs just before the
// cross-volume move-to-trash fallback copies the source — the window a swap
// of the source path or its parent would exploit to launder a protected file
// into the trash and delete whatever took its place.
var testHookBeforeTrashCopy func(path string)

func beforeTrashCopy(path string) {
	if testHookBeforeTrashCopy != nil {
		testHookBeforeTrashCopy(path)
	}
}

// checkOpenedForContainment applies the deny-list to the object an open
// handle actually refers to. The path-level checks reason about a string; this
// one asks the kernel where the handle landed, so it sees through every
// junction, symlink, mount point, short name and alias, and it cannot be raced
// because the caller goes on to use this same handle.
func checkOpenedForContainment(verb, displayPath string, f *os.File) error {
	if err := requireDiskHandle(f); err != nil {
		return err
	}
	final, err := containmentFinalPathOfFile(f)
	if err != nil {
		if handleCheckMandatory {
			return containmentDeniedf("%s denied: cannot determine where %s resolves: %v", verb, displayPath, err)
		}
		return nil
	}
	if isSensitiveReadPath(final) {
		return withErrorCode(wire.ErrCodeSensitivePathDenied, containmentDeniedf("%s denied on sensitive path (resolved): %s", verb, displayPath))
	}
	// A hard link is another name for the same file, which no path names:
	// a file with more than one link is compared with the protected files by
	// identity.
	if isOtherNameOfProtectedFile(f, nil, protectedIdentitiesCached, func() protectedIdentitySet { return volumeIdentitiesOfHandle(f, final) }) {
		return withErrorCode(wire.ErrCodeSensitivePathDenied, containmentDeniedf("%s denied on sensitive path (another name of a protected file): %s", verb, displayPath))
	}
	return nil
}

// openForWriteChecked opens cleanPath for writing, truncated, after clearing
// the object it lands on.
//
//   - An existing file is opened WITHOUT truncation, its handle is checked,
//     and only then truncated, so a refused write leaves the content intact.
//   - A new file is created exclusively, relative to a handle on the parent
//     directory whose own final path was checked. O_EXCL also refuses a
//     dangling link at the leaf, which would otherwise create the file
//     wherever the link points.
//
// source is the open file a copy reads from, nil for any other write. When the
// path opens that same file, under whatever name, it is refused: truncating it
// would leave nothing to copy.
func openForWriteChecked(verb, cleanPath string, perm os.FileMode, source *os.File) (*os.File, error) {
	f, err := os.OpenFile(cleanPath, os.O_WRONLY, 0)
	if err == nil {
		if cerr := checkOpenedForContainment(verb, cleanPath, f); cerr != nil {
			_ = f.Close()
			return nil, cerr
		}
		if source != nil {
			if serr := refuseSameFile(source, f, cleanPath); serr != nil {
				_ = f.Close()
				return nil, serr
			}
		}
		if nerr := refuseShortName(cleanPath); nerr != nil {
			_ = f.Close()
			return nil, nerr
		}
		if terr := f.Truncate(0); terr != nil {
			_ = f.Close()
			return nil, terr
		}
		return f, nil
	}
	if !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	return createExclusiveChecked(verb, cleanPath, perm)
}

// createExclusiveChecked creates cleanPath, which must not exist (not even as
// a dangling link), relative to a handle on its parent directory whose final
// path has been cleared against the deny-list.
func createExclusiveChecked(verb, cleanPath string, perm os.FileMode) (*os.File, error) {
	parent := filepath.Dir(cleanPath)
	name := filepath.Base(cleanPath)
	root, err := os.OpenRoot(parent)
	if err != nil {
		return nil, err
	}
	defer func() { _ = root.Close() }()
	dir, err := root.Open(".")
	if err != nil {
		return nil, err
	}
	final, ferr := containmentFinalPathOfFile(dir)
	_ = dir.Close()
	if ferr != nil {
		if handleCheckMandatory {
			return nil, containmentDeniedf("%s denied: cannot determine where %s resolves: %v", verb, parent, ferr)
		}
	} else if isSensitiveReadPath(filepath.Join(final, name)) {
		return nil, withErrorCode(wire.ErrCodeSensitivePathDenied, containmentDeniedf("%s denied on sensitive path (resolved): %s", verb, cleanPath))
	}
	return root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm)
}

// enforceReadContainment blocks reads/lists of obviously-sensitive credential
// stores.
func enforceReadContainment(cleanPath string) error {
	return EnforcePathContainment("read", cleanPath)
}

// maxContainmentWalkEntries bounds the pre-relocation subtree scan. Far above
// any directory an operator moves through a file browser; exceeding it fails
// CLOSED, because an unbounded tree is precisely where an unnoticed credential
// store hides.
const maxContainmentWalkEntries = 500_000

// enforceTreeContainment refuses to RELOCATE a directory whose subtree contains
// a credential store, even when the directory itself is not on the deny-list.
//
// This exists because the deny-list is a path-string match and several of its
// rules only fire on a path component BELOW the directory: "~/.ssh" does not
// match (the rule keys on "/.ssh/"), while "~/.ssh/id_rsa" does. A move carries
// the whole subtree to a new prefix in one syscall, and the relocated copy no
// longer matches anything — DeleteFile("~/.ssh") to trash left the private key
// readable at <trash>/<id>/content/id_rsa, and RenameFile("~/.ssh", "/tmp/x")
// left it at /tmp/x/id_rsa. Found by the security review of #3397.
//
// CopyFile does not need this: copyDir walks and evaluates every entry against
// its ORIGINAL path, which still carries the telltale component.
//
// Applied only to relocating operations. Permanent delete does not need it —
// destroying a directory discloses nothing, and the top-level gate still
// refuses a directory that is itself deny-listed.
func enforceTreeContainment(verb, root string) error {
	entries := 0
	var offender string
	sensitive := treeEntrySensitivity(root)
	err := filepath.Walk(root, func(path string, _ os.FileInfo, walkErr error) error {
		if walkErr != nil {
			// An unreadable subtree cannot be cleared, and a move would carry
			// it wholesale. Fail closed.
			return walkErr
		}
		entries++
		if entries > maxContainmentWalkEntries {
			return errorCodef(wire.ErrCodeDirectoryTooLarge, "directory too large to clear for %s (over %d entries)", verb, maxContainmentWalkEntries)
		}
		if sensitive(path) {
			offender = path
			return filepath.SkipAll
		}
		return nil
	})
	if err != nil {
		return errorCodef(wire.ErrCodeContentsUnverifiable, "%s denied: cannot verify directory contents: %w", verb, err)
	}
	if offender != "" {
		return errorCodef(wire.ErrCodeSensitivePathDenied, "%s denied on sensitive path: %s (inside %s)", verb, offender, root)
	}
	return nil
}

// treeEntrySensitivity returns the deny-list test for entries of a walk
// rooted at root. Each entry is checked under its walked path AND under the
// root's resolved location joined with the same relative path: when the root
// is itself reached through a junction or another alias, the walked paths
// carry the alias spelling, which the deny-list would not recognise.
func treeEntrySensitivity(root string) func(path string) bool {
	resolvedRoot, ok := resolveForContainment(root)
	return func(path string) bool {
		if isSensitiveReadPath(path) {
			return true
		}
		if !ok {
			return false
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return false
		}
		return isSensitiveReadPath(filepath.Join(resolvedRoot, rel))
	}
}

// enforceWriteContainment blocks an operation that would CREATE or OVERWRITE
// content at a sensitive path. The deny-list is shared with the read side on
// purpose: writing to /etc/shadow, /etc/sudoers.d, ~/.ssh/authorized_keys or a
// keychain is a credential-implant / privilege-escalation primitive, and the
// file browser has no legitimate reason to reach them (#3397).
//
// The destination usually does not exist yet; resolveForContainment handles
// that by resolving the nearest existing ancestor, so a symlinked parent
// directory cannot smuggle a write into a denied location.
func enforceWriteContainment(cleanPath string) error {
	return EnforcePathContainment("write", cleanPath)
}

// ListDrives enumerates available drives/mount points.
func ListDrives(_ map[string]any) CommandResult {
	return listDrivesOS(time.Now())
}

// ListFiles lists the contents of a directory
func ListFiles(payload map[string]any) CommandResult {
	start := time.Now()

	path := GetPayloadString(payload, "path", "")
	if path == "" {
		// Default to home directory
		home, err := resolveHomeDir()
		if err != nil {
			return NewErrorResult(err, time.Since(start).Milliseconds())
		}
		path = home
	}

	// Normalize path separators
	cleanPath := filepath.Clean(path)

	// Defense-in-depth: never enumerate a credential store directory.
	if err := enforceReadContainment(cleanPath); err != nil {
		return NewErrorResult(err, time.Since(start).Milliseconds())
	}

	// A macOS Finder alias to a folder is a regular file, so navigating into one
	// would otherwise fail with "not a directory". Resolve it and list the
	// target, re-running containment against the target — alias resolution
	// deliberately leaves the listed directory, so the deny-list has to be
	// applied again on the far side (issue #3344).
	if target, ok := resolveMacAliasPath(cleanPath); ok {
		if err := enforceReadContainment(target); err != nil {
			return NewErrorResult(err, time.Since(start).Milliseconds())
		}
		cleanPath = target
	}

	limit := GetPayloadInt(payload, "limit", defaultFileListLimit)
	if limit < 1 {
		limit = 1
	}
	if limit > maxFileListLimit {
		limit = maxFileListLimit
	}

	afterPathCheck(cleanPath)
	dir, err := os.Open(cleanPath)
	if err != nil {
		return NewErrorResult(fmt.Errorf("failed to open directory: %w", err), time.Since(start).Milliseconds())
	}
	defer dir.Close()
	// The listing below reads this same handle, so the directory that is
	// checked is the directory that is enumerated.
	if err := checkOpenedForContainment("read", cleanPath, dir); err != nil {
		return NewErrorResult(err, time.Since(start).Milliseconds())
	}

	entries, err := dir.ReadDir(limit + 1)
	if err != nil && err != io.EOF {
		return NewErrorResult(fmt.Errorf("failed to read directory: %w", err), time.Since(start).Milliseconds())
	}

	truncated := false
	if len(entries) > limit {
		entries = entries[:limit]
		truncated = true
	}

	fileEntries := make([]FileEntry, 0, len(entries))
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil {
			continue // Skip files we can't stat
		}

		entryType := "file"
		if entry.IsDir() {
			entryType = "directory"
		}

		entryPath := filepath.Join(cleanPath, entry.Name())

		// macOS Finder aliases are regular files holding a bookmark blob, so
		// without this they list as ordinary ~1KB files and the UI offers the
		// blob itself for download (issue #3344). Only Type is taken from the
		// target, because Type is what drives the client's navigate-vs-download
		// affordance. Path, Size, Modified and Permissions keep describing the
		// alias file itself: those are what the mutating operations act on, and
		// a delete confirmation that quoted the target's size while removing
		// only a 1KB alias would be actively misleading.
		aliasTarget := ""
		if target, targetInfo, ok := resolveMacAliasTarget(entryPath, info); ok {
			// Never surface an alias that leads into a credential store: leaving
			// it unresolved keeps both the target path and its contents hidden.
			if err := enforceReadContainment(target); err == nil {
				aliasTarget = target
				entryType = "file"
				if targetInfo.IsDir() {
					entryType = "directory"
				}
			}
		}

		fileEntries = append(fileEntries, FileEntry{
			Name:        entry.Name(),
			Path:        entryPath,
			Type:        entryType,
			Size:        info.Size(),
			Modified:    info.ModTime().Format(time.RFC3339),
			Permissions: info.Mode().String(),
			IsAlias:     aliasTarget != "",
			AliasTarget: aliasTarget,
		})
	}

	return NewSuccessResult(FileListResponse{
		Path:      cleanPath,
		Entries:   fileEntries,
		Limit:     limit,
		Truncated: truncated,
	}, time.Since(start).Milliseconds())
}

// ReadFile reads the contents of a file
func ReadFile(payload map[string]any) CommandResult {
	start := time.Now()

	path := GetPayloadString(payload, "path", "")
	if path == "" {
		return NewErrorResult(errorCodef(wire.ErrCodeInvalidArgument, "path is required"), time.Since(start).Milliseconds())
	}
	encoding := strings.ToLower(GetPayloadString(payload, "encoding", "text"))
	if encoding != "text" && encoding != "base64" {
		return NewErrorResult(errorCodef(wire.ErrCodeUnsupportedEncoding, "unsupported encoding: %s", encoding), time.Since(start).Milliseconds())
	}

	// Normalize path separators
	cleanPath := filepath.Clean(path)

	// Defense-in-depth: never read a credential store, even symlinked.
	if err := enforceReadContainment(cleanPath); err != nil {
		return NewErrorResult(err, time.Since(start).Milliseconds())
	}

	// Downloading a macOS Finder alias should deliver the file it points at, not
	// the bookmark blob (issue #3344). Containment is re-checked against the
	// target because an alias can point anywhere, including at a credential
	// store that filepath.EvalSymlinks would never have surfaced.
	if target, ok := resolveMacAliasPath(cleanPath); ok {
		if err := enforceReadContainment(target); err != nil {
			return NewErrorResult(err, time.Since(start).Milliseconds())
		}
		cleanPath = target
	}

	// Open once; the containment check, the stat and the read all use this
	// handle, so the file that is checked is the file that is read.
	afterPathCheck(cleanPath)
	f, err := os.Open(cleanPath)
	if err != nil {
		return NewErrorResult(fmt.Errorf("failed to stat file: %w", err), time.Since(start).Milliseconds())
	}
	defer func() { _ = f.Close() }()
	if err := checkOpenedForContainment("read", cleanPath, f); err != nil {
		return NewErrorResult(err, time.Since(start).Milliseconds())
	}

	info, err := f.Stat()
	if err != nil {
		return NewErrorResult(fmt.Errorf("failed to stat file: %w", err), time.Since(start).Milliseconds())
	}

	if info.IsDir() {
		return NewErrorResult(errorCodef(wire.ErrCodePathIsDirectory, "path is a directory, not a file"), time.Since(start).Milliseconds())
	}

	// Check file size
	if info.Size() > maxFileReadSize {
		return NewErrorResult(errorCodef(wire.ErrCodeFileTooLarge, "file too large: %d bytes (max %d bytes)", info.Size(), maxFileReadSize), time.Since(start).Milliseconds())
	}

	// Read file contents; the limit also catches a file that grew after the stat.
	content, err := io.ReadAll(io.LimitReader(f, maxFileReadSize+1))
	if err != nil {
		return NewErrorResult(fmt.Errorf("failed to read file: %w", err), time.Since(start).Milliseconds())
	}
	if len(content) > maxFileReadSize {
		return NewErrorResult(errorCodef(wire.ErrCodeFileTooLarge, "file too large: more than %d bytes", maxFileReadSize), time.Since(start).Milliseconds())
	}

	contentValue := string(content)
	if encoding == "base64" {
		contentValue = base64.StdEncoding.EncodeToString(content)
	}

	return NewSuccessResult(map[string]any{
		"path":     cleanPath,
		"size":     len(content),
		"encoding": encoding,
		"content":  contentValue,
		"modified": info.ModTime().Format(time.RFC3339),
	}, time.Since(start).Milliseconds())
}

// WriteFile writes content to a file
func WriteFile(payload map[string]any) CommandResult {
	start := time.Now()

	path := GetPayloadString(payload, "path", "")
	if path == "" {
		return NewErrorResult(errorCodef(wire.ErrCodeInvalidArgument, "path is required"), time.Since(start).Milliseconds())
	}

	content := GetPayloadString(payload, "content", "")
	encoding := GetPayloadString(payload, "encoding", "text")

	// Normalize path separators
	cleanPath := filepath.Clean(path)

	// Check against denied system paths
	if isDeniedSystemPath(cleanPath) {
		return NewErrorResult(errorCodef(wire.ErrCodeSystemPathDenied, "operation denied on system path: %s", cleanPath), time.Since(start).Milliseconds())
	}

	// Containment (#3397): the direct write primitive. Gating CopyFile's and
	// RenameFile's destinations while leaving this one open would be no gate at
	// all — WriteFile is the shortest path to implanting an SSH authorized_keys
	// entry or a /etc/sudoers.d drop-in.
	if err := enforceWriteContainment(cleanPath); err != nil {
		return NewErrorResult(err, time.Since(start).Milliseconds())
	}

	// Ensure parent directory exists
	parentDir := filepath.Dir(cleanPath)
	if err := os.MkdirAll(parentDir, 0755); err != nil {
		return NewErrorResult(fmt.Errorf("failed to create parent directory: %w", err), time.Since(start).Milliseconds())
	}

	// Decode content based on encoding
	var data []byte
	if encoding == "base64" {
		if len(content) > base64.StdEncoding.EncodedLen(MaxFileWriteSize) {
			return NewErrorResult(errorCodef(wire.ErrCodePayloadTooLarge, "file write payload too large (max %d bytes decoded)", MaxFileWriteSize), time.Since(start).Milliseconds())
		}
		var err error
		data, err = base64.StdEncoding.DecodeString(content)
		if err != nil {
			return NewErrorResult(fmt.Errorf("failed to decode base64 content: %w", err), time.Since(start).Milliseconds())
		}
	} else {
		data = []byte(content)
	}
	if len(data) > MaxFileWriteSize {
		return NewErrorResult(errorCodef(wire.ErrCodePayloadTooLarge, "file write payload too large: %d bytes (max %d bytes)", len(data), MaxFileWriteSize), time.Since(start).Milliseconds())
	}

	// Write file through a handle whose final location has been cleared.
	afterPathCheck(cleanPath)
	f, err := openForWriteChecked("write", cleanPath, 0644, nil)
	if err != nil {
		if isContainmentDenied(err) {
			return NewErrorResult(err, time.Since(start).Milliseconds())
		}
		return NewErrorResult(fmt.Errorf("failed to write file: %w", err), time.Since(start).Milliseconds())
	}
	_, werr := f.Write(data)
	if cerr := f.Close(); werr == nil {
		werr = cerr
	}
	if werr != nil {
		return NewErrorResult(fmt.Errorf("failed to write file: %w", werr), time.Since(start).Milliseconds())
	}

	return NewSuccessResult(map[string]any{
		"path":    cleanPath,
		"size":    len(data),
		"written": true,
	}, time.Since(start).Milliseconds())
}

// sumTreeSizeAt totals the regular-file bytes under `rel`, through the confined
// root handle. These are LOGICAL bytes (the sum of Lstat sizes): sparse files,
// compression, dedup and cluster slack all make the real free-space delta
// differ. The measured figure arrives with the native cleaners in W04.
//
// fs.WalkDir over root.FS() uses ReadDir entries, so it never follows a link,
// and the Root confines every lookup to the anchor.
func sumTreeSizeAt(root *os.Root, rel string) int64 {
	var total int64
	_ = fs.WalkDir(root.FS(), filepath.ToSlash(rel), func(_ string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil || d == nil || d.IsDir() {
			return nil
		}
		info, err := d.Info()
		if err != nil || !info.Mode().IsRegular() || isReparsePoint(info) {
			return nil
		}
		total += info.Size()
		return nil
	})
	return total
}

// cleanupTarget is a cleanup victim addressed by a DIRECTORY HANDLE plus a
// relative name, never by a pathname (spec §13 row 1).
type cleanupTarget struct {
	root  *os.Root
	rel   string
	match *cleanupRuleMatch
}

func (t *cleanupTarget) close() {
	if t != nil && t.root != nil {
		_ = t.root.Close()
	}
}

// openCleanupTarget resolves cleanPath into a confined handle.
//
// Lstat-then-Remove on a literal path confines nothing: preview
// `~/.cache/sub/x`, swap `sub` for a symlink to /etc before execute, and the
// leaf Lstat sees an ordinary file at /etc/x. So the agent opens the matched
// rule's ANCHOR — the wildcard-free literal prefix of the pattern, which the
// rule author fixed and no attacker can choose — and every later operation goes
// through that *os.Root. The runtime then refuses an absolute symlink, and any
// relative symlink or reparse point that escapes the anchor, at EVERY component
// of the traversal.
//
// The anchor's own real path must also sit on the dispatched volumeRoot, so a
// junction at the anchor itself cannot relocate the whole operation.
func openCleanupTarget(goos, cleanPath, volumeRoot string) (*cleanupTarget, error) {
	if isCleanupDeniedRootFor(goos, cleanPath) {
		return nil, fmt.Errorf("%s %s is under a cleanup-denied root", CleanupGuardRejectedPrefix, cleanPath)
	}
	match := matchCleanupRuleFor(goos, cleanPath)
	if match == nil {
		return nil, fmt.Errorf("%s %s matches no cleanup rule", CleanupGuardRejectedPrefix, cleanPath)
	}
	anchor, ok := cleanupRuleAnchorFor(goos, cleanPath)
	if !ok {
		return nil, fmt.Errorf("%s %s has no confinement anchor", CleanupGuardRejectedPrefix, cleanPath)
	}
	if volumeRoot == "" {
		// Keep the field additive for callers that omit volumeRoot; derive
		// the filesystem root rather than skipping the check.
		if goos == "windows" {
			volumeRoot = filepath.VolumeName(filepath.Clean(cleanPath)) + string(filepath.Separator)
		} else {
			volumeRoot = string(filepath.Separator)
		}
	}
	// Unlike the scanner's isRealPathUnderRoot, execution must preserve missing
	// paths as I/O errors rather than classifying them as off-volume decisions.
	realVolume, err := filepath.EvalSymlinks(volumeRoot)
	if err != nil {
		return nil, fmt.Errorf("cleanup: cannot resolve volume %s: %w", volumeRoot, err)
	}
	realAnchor, err := filepath.EvalSymlinks(anchor)
	if err != nil {
		return nil, fmt.Errorf("cleanup: cannot resolve anchor %s: %w", anchor, err)
	}
	volumePrefix := strings.TrimSuffix(realVolume, string(filepath.Separator)) + string(filepath.Separator)
	underRoot := realAnchor == realVolume || strings.HasPrefix(realAnchor, volumePrefix)
	if !underRoot {
		return nil, fmt.Errorf("%s anchor %s is not on volume %s", CleanupGuardRejectedPrefix, anchor, volumeRoot)
	}

	rel, err := filepath.Rel(anchor, filepath.Clean(cleanPath))
	if err != nil {
		return nil, fmt.Errorf("cleanup: cannot resolve %s relative to anchor %s: %w", cleanPath, anchor, err)
	}
	if rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return nil, fmt.Errorf("%s %s is not inside its anchor %s", CleanupGuardRejectedPrefix, cleanPath, anchor)
	}

	root, err := os.OpenRoot(anchor)
	if err != nil {
		return nil, fmt.Errorf("cleanup: cannot open anchor %s: %w", anchor, err)
	}
	if err := refuseLinkedAncestors(root, rel); err != nil {
		_ = root.Close()
		return nil, err
	}
	if _, err := root.Lstat(rel); err != nil {
		_ = root.Close()
		if os.IsNotExist(err) {
			return nil, fmt.Errorf("cleanup: path does not exist: %s: %w", cleanPath, err)
		}
		return nil, fmt.Errorf("cleanup: failed to stat %s inside its anchor: %w", cleanPath, err)
	}
	return &cleanupTarget{root: root, rel: rel, match: match}, nil
}

// refuseLinkedAncestors Lstats EVERY intermediate component of rel through the
// Root and refuses a symlink or reparse point at any of them.
//
// The Root confines a traversal to the anchor, and the anchor is the rule's
// wildcard-free literal prefix — `/tmp`, `/home`, `C:\Users`. A symlink whose
// target also lives under that anchor therefore does not escape the Root and is
// followed: `ln -s /home/bob/Documents /home/alice/.cache/x` deletes bob's
// files from inside alice's own rule match. Confinement to the anchor is not
// confinement to the previewed path, so identity is checked per component.
//
// The leaf is left to cleanupGuardRejection, which refuses a symlink there with
// a reason naming the kind rather than the traversal.
//
// A component that cannot be inspected is an I/O failure, not a guard decision,
// so it carries no CleanupGuardRejectedPrefix (the API maps that prefix onto
// `rejected`, which would mislabel a permissions problem as a policy refusal).
func refuseLinkedAncestors(root *os.Root, rel string) error {
	components := strings.Split(rel, string(filepath.Separator))
	if len(components) < 2 {
		return nil
	}
	prefix := ""
	for _, component := range components[:len(components)-1] {
		if component == "" {
			continue
		}
		prefix = filepath.Join(prefix, component)
		info, err := root.Lstat(prefix)
		if err != nil {
			if os.IsNotExist(err) {
				return fmt.Errorf("cleanup: path does not exist: %s: %w", prefix, err)
			}
			return fmt.Errorf("cleanup: failed to stat %s inside its anchor: %w", prefix, err)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%s %s traverses a symlink at %s", CleanupGuardRejectedPrefix, rel, prefix)
		}
		if isReparsePoint(info) {
			return fmt.Errorf("%s %s traverses a reparse point at %s", CleanupGuardRejectedPrefix, rel, prefix)
		}
	}
	return nil
}

// cleanupGuardRejection is the live re-check (spec §13 row 2). Pinning a path
// pins a STRING; between preview and execute the thing at that path can change
// type, age or contents.
//
// Order matters: link checks come first, so a symlink is refused by identity
// even when its path would otherwise match a rule.
func cleanupGuardRejection(
	info os.FileInfo,
	match *cleanupRuleMatch,
	recursive bool,
	contentsOnly bool,
	previewedAt time.Time,
	now time.Time,
) error {
	if info == nil || match == nil {
		return fmt.Errorf("%s target could not be inspected", CleanupGuardRejectedPrefix)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%s %s is a symlink", CleanupGuardRejectedPrefix, info.Name())
	}
	if isReparsePoint(info) {
		return fmt.Errorf("%s %s is a reparse point", CleanupGuardRejectedPrefix, info.Name())
	}
	// File-granularity rules dispatch recursive:false. A target that has become
	// a directory since the preview is refused rather than deleted as a subtree.
	if !recursive && !info.Mode().IsRegular() {
		return fmt.Errorf("%s %s is not a regular file", CleanupGuardRejectedPrefix, info.Name())
	}
	if recursive && !info.IsDir() && !info.Mode().IsRegular() {
		return fmt.Errorf("%s %s is not a regular file or directory", CleanupGuardRejectedPrefix, info.Name())
	}
	if match.MinAge > 0 && now.Sub(info.ModTime()) < match.MinAge {
		return fmt.Errorf("%s %s is newer than the rule's minimum age", CleanupGuardRejectedPrefix, info.Name())
	}
	// A contentsOnly CONTAINER is exempt: a bin/trash directory's mtime bumps on
	// every add, so any trash activity since the scan would reject the whole
	// cleanup. deleteDirectoryContents applies the check per CHILD instead.
	if !contentsOnly && !previewedAt.IsZero() && info.ModTime().After(previewedAt) {
		return fmt.Errorf("%s %s was modified after the preview", CleanupGuardRejectedPrefix, info.Name())
	}
	return nil
}

// sharingViolationCheck is the seam over isSharingViolation, which is
// build-tagged and always false on POSIX. Tests override it to reach both
// branches of the lock handling from any host.
var sharingViolationCheck = isSharingViolation

// newLockedDeleteResult reports a Windows file lock as a SUCCESS carrying
// `deleted: false` rather than as a failure, because skippedLocked only exists
// on the success envelope (NewErrorResult carries no body). The API maps
// bytesFreed == 0 with a non-empty skippedLocked onto `skipped_locked`, which
// is a different operator action from "it failed" — close the app and re-run.
func newLockedDeleteResult(cleanPath string, start time.Time) CommandResult {
	return NewSuccessResult(map[string]any{
		"path":          cleanPath,
		"deleted":       false,
		"permanent":     true,
		"bytesFreed":    int64(0),
		"skippedLocked": []string{cleanPath},
	}, time.Since(start).Milliseconds())
}

// deleteDirectoryContents empties the target directory without removing it,
// entirely through the confined root handle (spec §13 row 1).
//
// This exists because the only reachable Windows recycle bin is one level below
// the volume root (C:\$Recycle.Bin is depth 1 and isRecursiveDeleteBoundary
// refuses it), and because deleting a .Trash / Trash directory outright is the
// wrong operation even where it is allowed: the OS owns those directory nodes.
//
// Link handling:
//   - The directory is re-opened as its OWN Root, so every child lookup is
//     confined to it and an ancestor swapped mid-operation cannot be traversed.
//   - Immediate children are Lstat'ed through that Root. A symlink or
//     reparse-point child is SKIPPED and reported; never removed, never
//     traversed.
//   - Everything else goes through Root.RemoveAll, which unlinks rather than
//     follows at any depth AND stays inside the root.
//   - desktop.ini is preserved: Explorer needs it to render the bin.
//
// A locked child is reported in skippedLocked, never forced. Any child that
// fails for another reason lands in failedChildren, which makes the action
// `partial` on the API side — never `completed` with positive bytes
// (spec §13 row 13).
func deleteDirectoryContents(target *cleanupTarget, cleanPath string, info os.FileInfo, previewedAt time.Time, start time.Time) CommandResult {
	if !info.IsDir() {
		return NewErrorResult(
			fmt.Errorf("%s contentsOnly target is not a directory: %s", CleanupGuardRejectedPrefix, cleanPath),
			time.Since(start).Milliseconds(),
		)
	}

	dirRoot, err := target.root.OpenRoot(target.rel)
	if err != nil {
		return NewErrorResult(
			// An OpenRoot failure here is I/O (EACCES, EBUSY, ENOTDIR), not a
			// guard decision, so it must not carry the prefix the API maps
			// onto `rejected`.
			fmt.Errorf("failed to open %s inside its anchor: %w", cleanPath, err),
			time.Since(start).Milliseconds(),
		)
	}
	defer func() { _ = dirRoot.Close() }()

	dirFile, err := dirRoot.Open(".")
	if err != nil {
		return NewErrorResult(fmt.Errorf("failed to open directory: %w", err), time.Since(start).Milliseconds())
	}
	entries, readErr := dirFile.ReadDir(-1)
	_ = dirFile.Close()
	if readErr != nil {
		return NewErrorResult(fmt.Errorf("failed to read directory: %w", readErr), time.Since(start).Milliseconds())
	}

	var bytesFreed int64
	skippedLocked := make([]string, 0)
	skippedLinks := make([]string, 0)
	skippedRecent := make([]string, 0)
	failedChildren := make([]string, 0)

	for _, entry := range entries {
		name := entry.Name()
		if strings.EqualFold(name, "desktop.ini") {
			continue
		}
		childPath := filepath.Join(cleanPath, name)
		childInfo, lstatErr := dirRoot.Lstat(name)
		if lstatErr != nil {
			if os.IsNotExist(lstatErr) {
				continue
			}
			failedChildren = append(failedChildren, childPath)
			continue
		}
		if childInfo.Mode()&os.ModeSymlink != 0 || isReparsePoint(childInfo) {
			skippedLinks = append(skippedLinks, childPath)
			continue
		}
		// The container's own mtime is not a usable freshness signal (it bumps
		// on every add), so the since-preview check lands here: a child that
		// arrived or changed after the operator looked is not what they
		// approved, and is reported rather than deleted.
		if !previewedAt.IsZero() && childInfo.ModTime().After(previewedAt) {
			skippedRecent = append(skippedRecent, childPath)
			continue
		}

		size := childInfo.Size()
		if childInfo.IsDir() {
			size = sumTreeSizeAt(dirRoot, name)
		}
		if rmErr := dirRoot.RemoveAll(name); rmErr != nil {
			if sharingViolationCheck(rmErr) {
				skippedLocked = append(skippedLocked, childPath)
			} else {
				failedChildren = append(failedChildren, childPath)
			}
			continue
		}
		bytesFreed += size
	}

	return NewSuccessResult(map[string]any{
		"path": cleanPath,
		// A link or a changed-since-preview child left behind means the
		// directory is NOT emptied. Reporting deleted:true with an empty
		// failedChildren made the API call the action `completed`.
		"deleted": len(failedChildren) == 0 && len(skippedLocked) == 0 &&
			len(skippedLinks) == 0 && len(skippedRecent) == 0,
		"permanent":      true,
		"contentsOnly":   true,
		"bytesFreed":     bytesFreed,
		"skippedLocked":  skippedLocked,
		"skippedLinks":   skippedLinks,
		"skippedRecent":  skippedRecent,
		"failedChildren": failedChildren,
	}, time.Since(start).Milliseconds())
}

// DeleteFile deletes a file or directory. By default it moves the item to the
// .breeze-trash directory for later restore. Pass "permanent": true to bypass
// the trash and delete immediately.
func DeleteFile(payload map[string]any) CommandResult {
	start := time.Now()

	path := GetPayloadString(payload, "path", "")
	if path == "" {
		return NewErrorResult(errorCodef(wire.ErrCodeInvalidArgument, "path is required"), time.Since(start).Milliseconds())
	}

	recursive := GetPayloadBool(payload, "recursive", false)
	permanent := GetPayloadBool(payload, "permanent", false)
	// Cleanup-only flags. Absent on every non-cleanup caller, and no OLD agent
	// ever receives them: cleanup-execute refuses any agent below
	// MIN_AGENT_VERSION_CLEANUP_GUARD with 409 agent_update_required, because
	// an agent that ignores `cleanupGuard` while honouring `permanent` would
	// perform an UNGUARDED permanent delete (spec §13 row 3).
	cleanupGuard := GetPayloadBool(payload, "cleanupGuard", false)
	if cleanupGuard && !permanent {
		return NewErrorResult(fmt.Errorf("%s cleanupGuard requires permanent", CleanupGuardRejectedPrefix), time.Since(start).Milliseconds())
	}
	contentsOnly := GetPayloadBool(payload, "contentsOnly", false)
	volumeRoot := GetPayloadString(payload, "volumeRoot", "")
	previewedAtRaw := GetPayloadString(payload, "previewedAt", "")
	if contentsOnly && !permanent {
		return NewErrorResult(fmt.Errorf("contentsOnly requires permanent"), time.Since(start).Milliseconds())
	}
	var previewedAt time.Time
	if previewedAtRaw != "" {
		parsed, parseErr := time.Parse(time.RFC3339, previewedAtRaw)
		if parseErr != nil {
			// Present-but-garbage is a dispatcher bug, not an absent field.
			return NewErrorResult(
				fmt.Errorf("%s previewedAt is not RFC3339: %q", CleanupGuardRejectedPrefix, previewedAtRaw),
				time.Since(start).Milliseconds(),
			)
		}
		previewedAt = parsed
	}

	// Normalize path separators
	cleanPath := filepath.Clean(path)

	// Check against denied system paths
	if isDeniedSystemPath(cleanPath) {
		return NewErrorResult(errorCodef(wire.ErrCodeSystemPathDenied, "operation denied on system path: %s", cleanPath), time.Since(start).Milliseconds())
	}

	// Containment (#3397). Applied to BOTH the trash and permanent branches:
	//   - trash is disclosing: it relocates the content to
	//     ~/.breeze-trash/<id>/content, a path the deny-list does not recognise
	//     and that TrashList happily enumerates, so delete-then-read is a
	//     complete bypass;
	//   - permanent delete is destructive-but-not-disclosing, and is gated on
	//     purpose anyway: irrecoverably destroying a credential store (bricking
	//     sshd via /etc/shadow, wiping a keychain) is not something the file
	//     browser has any legitimate reason to do, and leaving the MORE
	//     destructive branch open while blocking the recoverable one would be
	//     an incoherent policy.
	if err := EnforcePathContainment("delete", cleanPath); err != nil {
		return NewErrorResult(err, time.Since(start).Milliseconds())
	}

	// Block recursive deletes on any filesystem root or top-level directory
	// (e.g. /, /home, /var, C:\, C:\Windows, \\server\share). See
	// isRecursiveDeleteBoundary (fileops_delete_boundary.go) for the boundary
	// semantics and why a plain slash-separated component count was wrong on
	// Windows (#3932).
	if recursive && isRecursiveDeleteBoundary(cleanPath) {
		return NewErrorResult(errorCodef(wire.ErrCodeTopLevelDeleteDenied, "recursive delete denied on top-level path: %s", cleanPath), time.Since(start).Milliseconds())
	}

	// The cleanup path never addresses a file by pathname. Every other caller
	// keeps os.Stat, which is what the file browser has always used.
	var info os.FileInfo
	var err error
	var target *cleanupTarget
	if cleanupGuard {
		target, err = openCleanupTarget(runtime.GOOS, cleanPath, volumeRoot)
		if err != nil {
			return NewErrorResult(err, time.Since(start).Milliseconds())
		}
		defer target.close()
		info, err = target.root.Lstat(target.rel)
		if err != nil {
			if os.IsNotExist(err) {
				return NewErrorResult(errorCodef(wire.ErrCodePathNotFound, "path does not exist: %s", cleanPath), time.Since(start).Milliseconds())
			}
			// openCleanupTarget already refused a symlink or reparse point at
			// every component, so anything left here is I/O (EACCES, EIO) and
			// must stay `failed` rather than being mislabelled `rejected`.
			return NewErrorResult(
				fmt.Errorf("failed to stat %s inside its anchor: %w", cleanPath, err),
				time.Since(start).Milliseconds(),
			)
		}
		if guardErr := cleanupGuardRejection(info, target.match, recursive, contentsOnly, previewedAt, time.Now()); guardErr != nil {
			return NewErrorResult(guardErr, time.Since(start).Milliseconds())
		}
	} else {
		info, err = os.Stat(cleanPath)
		if err != nil {
			if os.IsNotExist(err) {
				return NewErrorResult(errorCodef(wire.ErrCodePathNotFound, "path does not exist: %s", cleanPath), time.Since(start).Milliseconds())
			}
			return NewErrorResult(fmt.Errorf("failed to stat path: %w", err), time.Since(start).Milliseconds())
		}
	}

	// pin opens the entry the File Manager lane's delete will act on: on
	// Windows the removal or the move to trash goes through this handle,
	// whose final path is cleared. It is taken after any directory walk,
	// because the handle holds delete access and would block the walk's own
	// opens.
	var entry *pinnedEntry
	pin := func() *CommandResult {
		afterPathCheck(cleanPath)
		var pinErr error
		entry, pinErr = pinEntry("delete", cleanPath, true)
		if pinErr == nil {
			return nil
		}
		res := NewErrorResult(fmt.Errorf("failed to open path: %w", pinErr), time.Since(start).Milliseconds())
		if isContainmentDenied(pinErr) {
			res = NewErrorResult(pinErr, time.Since(start).Milliseconds())
		}
		return &res
	}
	defer func() { entry.close() }()

	// Permanent delete — bypass trash
	if permanent {
		if contentsOnly {
			if target == nil {
				return NewErrorResult(fmt.Errorf("contentsOnly requires cleanupGuard"), time.Since(start).Milliseconds())
			}
			return deleteDirectoryContents(target, cleanPath, info, previewedAt, start)
		}

		var bytesFreed int64
		if target != nil {
			if info.IsDir() && recursive {
				bytesFreed = sumTreeSizeAt(target.root, target.rel)
				err = target.root.RemoveAll(target.rel)
			} else {
				bytesFreed = info.Size()
				err = target.root.Remove(target.rel)
			}
		} else {
			if res := pin(); res != nil {
				return *res
			}
			if info.IsDir() && recursive {
				// No pre-walk on the un-guarded File Manager lane: bytesFreed is
				// a CLEANUP affordance, and an OpenRoot failure here would fail
				// a delete that RemoveAll alone would have completed.
				err = entry.removeAll()
			} else {
				bytesFreed = info.Size()
				err = entry.remove()
			}
		}
		if err != nil {
			// `skippedLocked` is a CLEANUP affordance ("close the app and
			// re-run"). The ordinary File Browser delete checks only
			// isCommandFailure, so reporting a lock as a success there would
			// tell the user the file is gone while it is still on disk.
			if target != nil && sharingViolationCheck(err) {
				return newLockedDeleteResult(cleanPath, start)
			}
			return NewErrorResult(fmt.Errorf("failed to remove path: %w", err), time.Since(start).Milliseconds())
		}
		return NewSuccessResult(map[string]any{
			"path":          cleanPath,
			"deleted":       true,
			"permanent":     true,
			"bytesFreed":    bytesFreed,
			"skippedLocked": []string{},
		}, time.Since(start).Milliseconds())
	}

	// Moving to trash relocates the whole subtree under a prefix the deny-list
	// no longer recognises, so a directory must be cleared entry-by-entry — the
	// top-level gate above misses "~/.ssh" and friends. Not needed on the
	// permanent branch above, which discloses nothing.
	if info.IsDir() {
		if err := enforceTreeContainment("delete", cleanPath); err != nil {
			return NewErrorResult(err, time.Since(start).Milliseconds())
		}
	}
	if res := pin(); res != nil {
		return *res
	}

	// Move to trash
	trashDir, err := getTrashDirFunc()
	if err != nil {
		return NewErrorResult(fmt.Errorf("failed to get trash directory: %w", err), time.Since(start).Milliseconds())
	}
	if err := os.MkdirAll(trashDir, 0700); err != nil {
		return NewErrorResult(fmt.Errorf("failed to create trash directory: %w", err), time.Since(start).Milliseconds())
	}

	// Create trash item directory: <trashDir>/<unixMillis>-<basename>/
	now := time.Now()
	trashID := fmt.Sprintf("%d-%s", now.UnixMilli(), filepath.Base(cleanPath))
	trashItemDir := filepath.Join(trashDir, trashID)
	if err := os.MkdirAll(trashItemDir, 0700); err != nil {
		return NewErrorResult(fmt.Errorf("failed to create trash item directory: %w", err), time.Since(start).Milliseconds())
	}

	// Calculate size (walk directory for recursive total)
	var sizeBytes int64
	if info.IsDir() {
		filepath.Walk(cleanPath, func(_ string, fi os.FileInfo, walkErr error) error {
			if walkErr != nil {
				return nil // skip inaccessible entries
			}
			if !fi.IsDir() {
				sizeBytes += fi.Size()
			}
			return nil
		})
	} else {
		sizeBytes = info.Size()
	}

	// Write metadata.json
	meta := TrashMetadata{
		OriginalPath: cleanPath,
		TrashID:      trashID,
		DeletedAt:    now.Format(time.RFC3339),
		DeletedBy:    GetPayloadString(payload, "deletedBy", ""),
		IsDirectory:  info.IsDir(),
		SizeBytes:    sizeBytes,
	}
	metaBytes, err := json.Marshal(meta)
	if err != nil {
		return NewErrorResult(fmt.Errorf("failed to marshal trash metadata: %w", err), time.Since(start).Milliseconds())
	}
	metaPath := filepath.Join(trashItemDir, "metadata.json")
	if err := os.WriteFile(metaPath, metaBytes, 0600); err != nil {
		return NewErrorResult(fmt.Errorf("failed to write trash metadata: %w", err), time.Since(start).Milliseconds())
	}

	// Move content into trash item dir
	contentPath := filepath.Join(trashItemDir, "content")
	if err := entry.renameTo(contentPath, false, false); err != nil {
		// Only a move across volumes falls back to copy + remove. Any other
		// failure (a lock, a permission problem, a name collision) is
		// reported: retrying it as a by-path copy would act on whatever the
		// path names by then rather than on the entry that was cleared.
		if !isCrossDeviceError(err) {
			_ = os.RemoveAll(trashItemDir)
			return NewErrorResult(fmt.Errorf("failed to move to trash: %w", err), time.Since(start).Milliseconds())
		}
		// The pinned handle stays open through the fallback: the copy's
		// source is re-checked on the handle it is opened from (copyIntoTrash
		// applies the same opened-handle deny-list check as an operator copy),
		// and the original is removed through the pinned handle (identity-
		// checked), never by a path that could have been swapped since the
		// deny-list check at the top of DeleteFile.
		beforeTrashCopy(cleanPath)
		if info.IsDir() {
			// copyIntoTrash: this is the fallback half of a MOVE — the
			// source is removed below, so an omitted entry would be destroyed.
			if _, cpErr := copyDir(cleanPath, contentPath, copyIntoTrash); cpErr != nil {
				// Clean up the trash item dir on failure
				_ = os.RemoveAll(trashItemDir)
				if isContainmentDenied(cpErr) {
					return NewErrorResult(cpErr, time.Since(start).Milliseconds())
				}
				return NewErrorResult(fmt.Errorf("failed to move directory to trash: %w", cpErr), time.Since(start).Milliseconds())
			}
			if err := entry.removeAll(); err != nil {
				return NewErrorResult(fmt.Errorf("copied to trash but failed to remove original: %w", err), time.Since(start).Milliseconds())
			}
		} else {
			if cpErr := copyFile(cleanPath, contentPath, info.Mode(), copyIntoTrash); cpErr != nil {
				_ = os.RemoveAll(trashItemDir)
				if isContainmentDenied(cpErr) {
					return NewErrorResult(cpErr, time.Since(start).Milliseconds())
				}
				return NewErrorResult(fmt.Errorf("failed to move file to trash: %w", cpErr), time.Since(start).Milliseconds())
			}
			if err := entry.remove(); err != nil {
				return NewErrorResult(fmt.Errorf("copied to trash but failed to remove original: %w", err), time.Since(start).Milliseconds())
			}
		}
	}

	// Lazily purge items older than trashMaxAgeDays (pass trashDir to avoid
	// racing with test code that swaps getTrashDirFunc).
	go lazyPurgeOldTrash(trashDir)

	return NewSuccessResult(map[string]any{
		"path":    cleanPath,
		"deleted": true,
		"trashId": trashID,
	}, time.Since(start).Milliseconds())
}

// TrashList lists all items currently in the trash directory.
func TrashList(payload map[string]any) CommandResult {
	start := time.Now()

	trashDir, err := getTrashDirFunc()
	if err != nil {
		return NewErrorResult(fmt.Errorf("failed to get trash directory: %w", err), time.Since(start).Milliseconds())
	}

	// Ensure trash dir exists (may not yet)
	if err := os.MkdirAll(trashDir, 0700); err != nil {
		return NewErrorResult(fmt.Errorf("failed to create trash directory: %w", err), time.Since(start).Milliseconds())
	}

	entries, err := os.ReadDir(trashDir)
	if err != nil {
		return NewErrorResult(fmt.Errorf("failed to read trash directory: %w", err), time.Since(start).Milliseconds())
	}
	truncated := false
	if len(entries) > maxTrashListItems {
		entries = entries[:maxTrashListItems]
		truncated = true
	}

	items := make([]TrashMetadata, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		metaPath := filepath.Join(trashDir, entry.Name(), "metadata.json")
		meta, err := readTrashMetadata(metaPath)
		if err != nil {
			continue // skip entries without valid metadata
		}
		items = append(items, *meta)
	}

	return NewSuccessResult(TrashListResponse{
		Items:     items,
		Path:      trashDir,
		Truncated: truncated,
	}, time.Since(start).Milliseconds())
}

// TrashRestore restores a trashed item back to its original location.
func TrashRestore(payload map[string]any) CommandResult {
	start := time.Now()

	trashID := GetPayloadString(payload, "trashId", "")
	if trashID == "" {
		return NewErrorResult(errorCodef(wire.ErrCodeInvalidArgument, "trashId is required"), time.Since(start).Milliseconds())
	}

	trashDir, err := getTrashDirFunc()
	if err != nil {
		return NewErrorResult(fmt.Errorf("failed to get trash directory: %w", err), time.Since(start).Milliseconds())
	}

	trashItemDir, err := trashItemPath(trashDir, trashID)
	if err != nil {
		return NewErrorResult(err, time.Since(start).Milliseconds())
	}
	safeTrashID := filepath.Base(trashItemDir)
	metaPath := filepath.Join(trashItemDir, "metadata.json")

	meta, err := readTrashMetadata(metaPath)
	if err != nil {
		return NewErrorResult(errorCodef(wire.ErrCodePathNotFound, "trash item not found: %s", safeTrashID), time.Since(start).Milliseconds())
	}

	contentPath := filepath.Join(trashItemDir, "content")

	// Containment (#3397): restore is an arbitrary-destination WRITE, and the
	// destination comes from metadata.json — a file on disk that a preceding
	// WriteFile could have forged. Without this gate, restore is a
	// credential-implant primitive (drop attacker content at
	// ~/.ssh/authorized_keys or /etc/sudoers.d/x). DeleteFile now refuses to
	// trash a sensitive path in the first place, so no honestly-created trash
	// item can trip this.
	cleanOriginal := filepath.Clean(meta.OriginalPath)
	if err := enforceWriteContainment(cleanOriginal); err != nil {
		return NewErrorResult(err, time.Since(start).Milliseconds())
	}

	// Check if something already exists at the original path to prevent
	// silent overwrite. Lstat, so a dangling link there counts as occupied
	// rather than as a place to write through.
	if _, existErr := os.Lstat(cleanOriginal); existErr == nil {
		return NewErrorResult(errorCodef(wire.ErrCodePathExists, "cannot restore: path already exists: %s", cleanOriginal), time.Since(start).Milliseconds())
	}

	// Ensure the parent directory of the original path exists
	parentDir := filepath.Dir(cleanOriginal)
	if err := os.MkdirAll(parentDir, 0755); err != nil {
		return NewErrorResult(fmt.Errorf("failed to create parent directory: %w", err), time.Since(start).Milliseconds())
	}

	// Move content back to original location. The destination directory is
	// cleared on the handle the rename is issued against (Windows).
	afterPathCheck(cleanOriginal)
	renameErr := errors.New("trash content could not be opened")
	if entry, pinErr := pinEntry("restore", contentPath, false); pinErr == nil {
		renameErr = entry.renameTo(cleanOriginal, false, true)
		entry.close()
	}
	if isContainmentDenied(renameErr) {
		return NewErrorResult(renameErr, time.Since(start).Milliseconds())
	}
	if renameErr != nil && !isCrossDeviceError(renameErr) {
		// Not a cross-volume move (e.g. the destination appeared since the
		// check above): report it. A by-path copy here would write through
		// whatever now occupies the destination.
		return NewErrorResult(fmt.Errorf("failed to restore: %w", renameErr), time.Since(start).Milliseconds())
	}
	if renameErr != nil {
		// Cross-volume: fall back to copy + remove. Every file is created
		// exclusively and cleared against the deny-list (copyRestore).
		info, statErr := os.Stat(contentPath)
		if statErr != nil {
			return NewErrorResult(fmt.Errorf("failed to stat trash content: %w", statErr), time.Since(start).Milliseconds())
		}
		if info.IsDir() {
			// MOVE semantics (nothing omitted), see DeleteFile above.
			if _, cpErr := copyDir(contentPath, cleanOriginal, copyRestore); cpErr != nil {
				return NewErrorResult(fmt.Errorf("failed to restore directory: %w", cpErr), time.Since(start).Milliseconds())
			}
		} else {
			if cpErr := copyFile(contentPath, cleanOriginal, info.Mode(), copyRestore); cpErr != nil {
				return NewErrorResult(fmt.Errorf("failed to restore file: %w", cpErr), time.Since(start).Milliseconds())
			}
		}
		// Remove the trash item after successful copy
		os.RemoveAll(trashItemDir)
	} else {
		// Rename succeeded; remove the metadata and trash item directory
		os.RemoveAll(trashItemDir)
	}

	return NewSuccessResult(map[string]any{
		"trashId":      trashID,
		"restoredPath": cleanOriginal,
		"restored":     true,
	}, time.Since(start).Milliseconds())
}

// trashItemPath returns the folder of one trash item. Only the last part of the
// id counts, so that it cannot lead out of the trash. An id that names the trash
// folder itself, or the folder around it, is refused: "." and "..", and also any
// other row of dots and spaces, which Windows leaves out at the end of a path.
func trashItemPath(trashDir, id string) (string, error) {
	name := filepath.Base(id)
	itemDir := filepath.Join(trashDir, name)
	notAnItem := strings.Trim(name, ". ") == "" || filepath.Dir(itemDir) != filepath.Clean(trashDir)
	if !notAnItem {
		trash, terr := os.Lstat(trashDir)
		item, ierr := os.Lstat(itemDir)
		notAnItem = terr == nil && ierr == nil && os.SameFile(trash, item)
	}
	if notAnItem {
		return "", errorCodef(wire.ErrCodeInvalidArgument, "%q is not a trash item", id)
	}
	return itemDir, nil
}

// TrashPurge permanently deletes items from the trash. If trashIds are
// provided, only those items are purged. Otherwise everything is purged.
func TrashPurge(payload map[string]any) CommandResult {
	start := time.Now()

	trashDir, err := getTrashDirFunc()
	if err != nil {
		return NewErrorResult(fmt.Errorf("failed to get trash directory: %w", err), time.Since(start).Milliseconds())
	}

	if err := os.MkdirAll(trashDir, 0700); err != nil {
		return NewErrorResult(fmt.Errorf("failed to create trash directory: %w", err), time.Since(start).Milliseconds())
	}

	trashIds := GetPayloadStringSlice(payload, "trashIds")

	if len(trashIds) > 0 {
		// Purge specific items
		purged := 0
		var errors []string
		for _, id := range trashIds {
			itemDir, err := trashItemPath(trashDir, id)
			if err == nil {
				err = os.RemoveAll(itemDir)
			}
			if err != nil {
				if len(errors) < maxTrashPurgeErrors {
					errors = append(errors, fmt.Sprintf("%s: %v", id, err))
				}
			} else {
				purged++
			}
		}
		result := map[string]any{"purged": purged}
		if len(errors) > 0 {
			result["errors"] = errors
		}
		return NewSuccessResult(result, time.Since(start).Milliseconds())
	}

	// Purge everything
	entries, err := os.ReadDir(trashDir)
	if err != nil {
		return NewErrorResult(fmt.Errorf("failed to read trash directory: %w", err), time.Since(start).Milliseconds())
	}

	purged := 0
	var errors []string
	for _, entry := range entries {
		itemDir := filepath.Join(trashDir, entry.Name())
		if err := os.RemoveAll(itemDir); err != nil {
			if len(errors) < maxTrashPurgeErrors {
				errors = append(errors, fmt.Sprintf("%s: %v", entry.Name(), err))
			}
		} else {
			purged++
		}
	}

	result := map[string]any{"purged": purged}
	if len(errors) > 0 {
		result["errors"] = errors
	}
	return NewSuccessResult(result, time.Since(start).Milliseconds())
}

// lazyPurgeOldTrash removes trash items older than trashMaxAgeDays.
// trashDir is passed in so the goroutine doesn't read the package-level
// getTrashDirFunc (which tests swap out).
func lazyPurgeOldTrash(trashDir string) {
	entries, err := os.ReadDir(trashDir)
	if err != nil {
		fileopsLog.Warn("trash purge: failed to read trash dir", "dir", trashDir, "error", err.Error())
		return
	}

	cutoff := time.Now().AddDate(0, 0, -trashMaxAgeDays)

	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		metaPath := filepath.Join(trashDir, entry.Name(), "metadata.json")
		meta, err := readTrashMetadata(metaPath)
		if err != nil {
			fileopsLog.Warn("trash purge: skipping item, cannot read metadata", "item", entry.Name(), "error", err.Error())
			continue
		}
		deletedAt, err := time.Parse(time.RFC3339, meta.DeletedAt)
		if err != nil {
			continue
		}
		if deletedAt.Before(cutoff) {
			if rmErr := os.RemoveAll(filepath.Join(trashDir, entry.Name())); rmErr != nil {
				fileopsLog.Warn("trash purge: failed to remove expired item", "item", entry.Name(), "error", rmErr.Error())
			}
		}
	}
}

// MakeDirectory creates a directory
func MakeDirectory(payload map[string]any) CommandResult {
	start := time.Now()

	path := GetPayloadString(payload, "path", "")
	if path == "" {
		return NewErrorResult(errorCodef(wire.ErrCodeInvalidArgument, "path is required"), time.Since(start).Milliseconds())
	}

	// Normalize path separators
	cleanPath := filepath.Clean(path)

	// Check against denied system paths
	if isDeniedSystemPath(cleanPath) {
		return NewErrorResult(errorCodef(wire.ErrCodeSystemPathDenied, "operation denied on system path: %s", cleanPath), time.Since(start).Milliseconds())
	}

	// Same rules as every other write: an absolute local path outside the
	// protected locations (agent configuration, credential stores).
	if err := enforceWriteContainment(cleanPath); err != nil {
		return NewErrorResult(err, time.Since(start).Milliseconds())
	}

	// Create directory and any necessary parents
	if err := os.MkdirAll(cleanPath, 0755); err != nil {
		return NewErrorResult(fmt.Errorf("failed to create directory: %w", err), time.Since(start).Milliseconds())
	}

	return NewSuccessResult(map[string]any{
		"path":    cleanPath,
		"created": true,
	}, time.Since(start).Milliseconds())
}

// RenameFile renames or moves a file
func RenameFile(payload map[string]any) CommandResult {
	start := time.Now()

	oldPath := GetPayloadString(payload, "oldPath", "")
	if oldPath == "" {
		return NewErrorResult(errorCodef(wire.ErrCodeInvalidArgument, "oldPath is required"), time.Since(start).Milliseconds())
	}

	newPath := GetPayloadString(payload, "newPath", "")
	if newPath == "" {
		return NewErrorResult(errorCodef(wire.ErrCodeInvalidArgument, "newPath is required"), time.Since(start).Milliseconds())
	}

	// Normalize path separators
	cleanOldPath := filepath.Clean(oldPath)
	cleanNewPath := filepath.Clean(newPath)

	// Check against denied system paths
	if isDeniedSystemPath(cleanOldPath) {
		return NewErrorResult(errorCodef(wire.ErrCodeSystemPathDenied, "operation denied on system path: %s", cleanOldPath), time.Since(start).Milliseconds())
	}
	if isDeniedSystemPath(cleanNewPath) {
		return NewErrorResult(errorCodef(wire.ErrCodeSystemPathDenied, "operation denied on system path: %s", cleanNewPath), time.Since(start).Milliseconds())
	}

	// Containment (#3397): rename is the cheapest laundering primitive there is
	// — `mv /etc/shadow /tmp/x` followed by ReadFile(/tmp/x) defeats the
	// deny-list without ever "reading" anything. Relocating content out from
	// under the deny-list is therefore treated as disclosure, not as a merely
	// destructive op. The destination is gated for the same implant reason as
	// CopyFile's.
	if err := EnforcePathContainment("rename", cleanOldPath); err != nil {
		return NewErrorResult(err, time.Since(start).Milliseconds())
	}
	if err := enforceWriteContainment(cleanNewPath); err != nil {
		return NewErrorResult(err, time.Since(start).Milliseconds())
	}

	// Check if source exists
	oldInfo, err := os.Stat(cleanOldPath)
	if err != nil {
		if os.IsNotExist(err) {
			return NewErrorResult(errorCodef(wire.ErrCodePathNotFound, "source path does not exist: %s", cleanOldPath), time.Since(start).Milliseconds())
		}
		return NewErrorResult(fmt.Errorf("failed to stat source: %w", err), time.Since(start).Milliseconds())
	}

	// Asked before the destination's parents are created. The entry itself, not
	// what it points to: a link can move into the folder it leads to. The new
	// path itself is left to movesOntoItself, which lets a change of case pass.
	if entryInfo, lerr := os.Lstat(cleanOldPath); lerr == nil && entryInfo.IsDir() && isInFolder(entryInfo, filepath.Dir(cleanNewPath)) {
		return NewErrorResult(errorCodef(wire.ErrCodeCopyIntoSelf, "cannot move directory into itself: %s -> %s", cleanOldPath, cleanNewPath), time.Since(start).Milliseconds())
	}
	// Lstat: a move to the name of a link replaces the link, not the folder it leads to.
	if dstInfo, derr := os.Lstat(cleanNewPath); derr == nil && dstInfo.IsDir() {
		if err := refuseReplacingParent(cleanOldPath, cleanNewPath); err != nil {
			return NewErrorResult(err, time.Since(start).Milliseconds())
		}
	}

	// A directory rename relocates the entire subtree in one syscall, so clear
	// it entry-by-entry — the top-level gate misses directories that are not
	// themselves deny-listed but hold credential stores (e.g. "~/.ssh").
	if oldInfo.IsDir() {
		if err := enforceTreeContainment("rename", cleanOldPath); err != nil {
			return NewErrorResult(err, time.Since(start).Milliseconds())
		}
	}

	// Ensure destination parent directory exists
	parentDir := filepath.Dir(cleanNewPath)
	if err := os.MkdirAll(parentDir, 0755); err != nil {
		return NewErrorResult(fmt.Errorf("failed to create destination directory: %w", err), time.Since(start).Milliseconds())
	}

	// Rename/move file. On Windows the source is pinned by a handle whose
	// final path is cleared, and the rename is issued on that handle relative
	// to a cleared handle on the destination directory.
	afterPathCheck(cleanOldPath)
	entry, err := pinEntry("rename", cleanOldPath, true)
	if err != nil {
		if isContainmentDenied(err) {
			return NewErrorResult(err, time.Since(start).Milliseconds())
		}
		return NewErrorResult(fmt.Errorf("failed to rename file: %w", err), time.Since(start).Milliseconds())
	}
	defer entry.close()
	if movesOntoItself(cleanOldPath, cleanNewPath) {
		return NewErrorResult(errorCodef(wire.ErrCodeCopyIntoSelf, "source and destination are the same file, nothing was moved: %s -> %s", cleanOldPath, cleanNewPath), time.Since(start).Milliseconds())
	}
	// Giving a file its own short name as its name is a rename like any other.
	if src, serr := os.Lstat(cleanOldPath); serr == nil {
		if dst, derr := os.Lstat(cleanNewPath); derr == nil && !os.SameFile(src, dst) {
			if err := refuseShortName(cleanNewPath); err != nil {
				return NewErrorResult(err, time.Since(start).Milliseconds())
			}
		}
	}
	if err := entry.renameTo(cleanNewPath, true, true); err != nil {
		if isContainmentDenied(err) {
			return NewErrorResult(err, time.Since(start).Milliseconds())
		}
		return NewErrorResult(fmt.Errorf("failed to rename file: %w", err), time.Since(start).Milliseconds())
	}

	return NewSuccessResult(map[string]any{
		"oldPath": cleanOldPath,
		"newPath": cleanNewPath,
		"renamed": true,
	}, time.Since(start).Milliseconds())
}

// CopyFile copies a file or directory recursively
func CopyFile(payload map[string]any) CommandResult {
	start := time.Now()

	sourcePath := GetPayloadString(payload, "sourcePath", "")
	if sourcePath == "" {
		return NewErrorResult(errorCodef(wire.ErrCodeInvalidArgument, "sourcePath is required"), time.Since(start).Milliseconds())
	}

	destPath := GetPayloadString(payload, "destPath", "")
	if destPath == "" {
		return NewErrorResult(errorCodef(wire.ErrCodeInvalidArgument, "destPath is required"), time.Since(start).Milliseconds())
	}

	// Normalize path separators
	cleanSrc := filepath.Clean(sourcePath)
	cleanDst := filepath.Clean(destPath)

	// Check against denied system paths
	if isDeniedSystemPath(cleanSrc) {
		return NewErrorResult(errorCodef(wire.ErrCodeSystemPathDenied, "operation denied on system path: %s", cleanSrc), time.Since(start).Milliseconds())
	}
	if isDeniedSystemPath(cleanDst) {
		return NewErrorResult(errorCodef(wire.ErrCodeSystemPathDenied, "operation denied on system path: %s", cleanDst), time.Since(start).Milliseconds())
	}

	// Containment (#3397): a copy is a content-disclosing read — copy-then-read
	// would otherwise defeat the deny-list outright. The destination is gated
	// too, so a copy cannot implant credential material over a secret store.
	if err := EnforcePathContainment("copy", cleanSrc); err != nil {
		return NewErrorResult(err, time.Since(start).Milliseconds())
	}
	if err := enforceWriteContainment(cleanDst); err != nil {
		return NewErrorResult(err, time.Since(start).Milliseconds())
	}

	// Check if source exists
	info, err := os.Stat(cleanSrc)
	if err != nil {
		if os.IsNotExist(err) {
			return NewErrorResult(errorCodef(wire.ErrCodePathNotFound, "source path does not exist: %s", cleanSrc), time.Since(start).Milliseconds())
		}
		return NewErrorResult(fmt.Errorf("failed to stat source: %w", err), time.Since(start).Milliseconds())
	}

	// copyDir does not follow links, so nothing would be copied.
	if entryInfo, lerr := os.Lstat(cleanSrc); lerr == nil && info.IsDir() && !entryInfo.IsDir() {
		return NewErrorResult(errorCodef(wire.ErrCodePathIsDirectory, "a link to a folder is not copied: %s", cleanSrc), time.Since(start).Milliseconds())
	}

	skippedLinks := 0
	if info.IsDir() {
		// Prevent copying a directory into itself (infinite recursion via filepath.Walk)
		if strings.HasPrefix(cleanDst, cleanSrc+string(filepath.Separator)) || cleanDst == cleanSrc || isInFolder(info, cleanDst) {
			return NewErrorResult(errorCodef(wire.ErrCodeCopyIntoSelf, "cannot copy directory into itself: %s -> %s", cleanSrc, cleanDst), time.Since(start).Milliseconds())
		}
		if err := checkCopyTarget(cleanSrc, info, cleanDst); err != nil {
			return NewErrorResult(err, time.Since(start).Milliseconds())
		}
		if skippedLinks, err = copyDir(cleanSrc, cleanDst, copyOperator); err != nil {
			return NewErrorResult(fmt.Errorf("failed to copy directory: %w", err), time.Since(start).Milliseconds())
		}
	} else {
		if err := refuseReplacingParent(cleanSrc, cleanDst); err != nil {
			return NewErrorResult(err, time.Since(start).Milliseconds())
		}
		// Ensure destination parent directory exists
		parentDir := filepath.Dir(cleanDst)
		if err := os.MkdirAll(parentDir, 0755); err != nil {
			return NewErrorResult(fmt.Errorf("failed to create destination directory: %w", err), time.Since(start).Milliseconds())
		}
		afterPathCheck(cleanSrc)
		if err := copyFile(cleanSrc, cleanDst, info.Mode(), copyOperator); err != nil {
			if isContainmentDenied(err) {
				return NewErrorResult(err, time.Since(start).Milliseconds())
			}
			return NewErrorResult(fmt.Errorf("failed to copy file: %w", err), time.Since(start).Milliseconds())
		}
	}

	result := map[string]any{
		"sourcePath": cleanSrc,
		"destPath":   cleanDst,
		"copied":     true,
	}
	if skippedLinks > 0 {
		result["skippedLinks"] = skippedLinks
	}
	return NewSuccessResult(result, time.Since(start).Milliseconds())
}

// copyMode says which kind of copy copyFile/copyDir perform.
type copyMode int

const (
	// copyOperator is an operator-requested copy: deny-listed entries are
	// omitted, the source is cleared on the handle it is read from, and the
	// destination is opened through openForWriteChecked (an existing file
	// is overwritten, as before).
	copyOperator copyMode = iota
	// copyIntoTrash is the cross-volume fallback of a move into the agent's
	// own trash. Nothing is omitted (the source is removed afterwards) and
	// every destination file is created exclusively, so nothing already at
	// the destination — including a dangling link — is written through.
	copyIntoTrash
	// copyRestore is the cross-volume fallback of a restore. Like
	// copyIntoTrash, plus each destination is cleared against the deny-list
	// on the handle of its parent directory.
	copyRestore
)

// copyFile copies a single file from src to dst, preserving the given file mode.
func copyFile(src, dst string, mode os.FileMode, how copyMode) error {
	// openForReadShared opens with FILE_SHARE_DELETE on Windows, so reading
	// the source coexists with the pinned delete handle the move-to-trash
	// fallback holds open; on Unix it is a plain open.
	srcFile, err := openForReadShared(src)
	if err != nil {
		return fmt.Errorf("open source: %w", err)
	}
	defer func() { _ = srcFile.Close() }()

	// An operator copy and a move-into-trash both re-check the object the
	// source handle actually opened, so a file swapped in after the path-level
	// deny-list check (e.g. a credential store relinked under an innocuous
	// name) is caught on the handle the copy reads from, not on its name.
	if how == copyOperator || how == copyIntoTrash {
		if err := checkOpenedForContainment("copy", src, srcFile); err != nil {
			return err
		}
	}

	var dstFile *os.File
	switch how {
	case copyOperator:
		dstFile, err = openForWriteChecked("write", dst, mode, srcFile)
	case copyRestore:
		dstFile, err = createExclusiveChecked("write", dst, mode)
	default:
		dstFile, err = os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	}
	if err != nil {
		if isContainmentDenied(err) || errorCodeOf(err) == wire.ErrCodeCopyIntoSelf {
			return err
		}
		return fmt.Errorf("create destination: %w", err)
	}

	if _, err := io.Copy(dstFile, srcFile); err != nil {
		dstFile.Close()
		return fmt.Errorf("copy data: %w", err)
	}

	if err := dstFile.Sync(); err != nil {
		dstFile.Close()
		return fmt.Errorf("sync destination: %w", err)
	}

	if err := dstFile.Close(); err != nil {
		return fmt.Errorf("close destination: %w", err)
	}

	return nil
}

// copyDir recursively copies a directory tree from src to dst.
// Symlinks are skipped to prevent security boundary escapes; it returns how many.
//
// how is a copyMode. copyOperator omits entries matching the read-containment
// deny-list: gating only the copy ROOT is not enough, because copying a parent
// directory (`/Users/alice` → `/tmp/x`) would relocate every credential store
// beneath it to a path the deny-list no longer recognises, and a plain ReadFile
// of the copy would then hand it over (#3397).
//
// copyIntoTrash and copyRestore are the fallback half of a MOVE (DeleteFile →
// trash, TrashRestore): those call sites delete the source afterwards, so
// silently omitting an entry would destroy it. Those operations gate their own
// source path up front instead, which is the containment check that applies to
// a move.
func copyDir(src, dst string, how copyMode) (skippedLinks int, err error) {
	skipSensitive := how == copyOperator
	var sensitive func(string) bool
	if skipSensitive {
		sensitive = treeEntrySensitivity(src)
	}
	err = filepath.Walk(src, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}

		// Skip symlinks to prevent escaping the source tree. A junction is left
		// out of an operator's copy too: opened as the file Go takes it for, it
		// fails the whole copy halfway. A move that falls back to a copy still
		// fails on one, because its source is removed afterwards.
		realInfo, lstatErr := os.Lstat(path)
		if lstatErr != nil {
			return fmt.Errorf("lstat %s: %w", path, lstatErr)
		}
		if realInfo.Mode()&os.ModeSymlink != 0 || (how == copyOperator && isFolderLinkEntry(realInfo)) {
			skippedLinks++
			return nil
		}

		if skipSensitive && sensitive(path) {
			if info.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}

		// Compute the relative path from the source root
		relPath, err := filepath.Rel(src, path)
		if err != nil {
			return fmt.Errorf("compute relative path: %w", err)
		}

		targetPath := filepath.Join(dst, relPath)

		if info.IsDir() {
			return os.MkdirAll(targetPath, info.Mode())
		}

		// Ensure the parent directory exists
		if err := os.MkdirAll(filepath.Dir(targetPath), 0755); err != nil {
			return fmt.Errorf("create parent dir: %w", err)
		}

		if skipSensitive {
			err := copyFile(path, targetPath, info.Mode(), copyOperator)
			if isContainmentDenied(err) {
				// Same treatment as a deny-listed path above: omitted.
				return nil
			}
			return err
		}
		return copyFile(path, targetPath, info.Mode(), how)
	})
	return skippedLinks, err
}
