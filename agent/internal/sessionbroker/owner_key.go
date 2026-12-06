package sessionbroker

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// Owner kinds, as the API's assist-credentials route takes them.
const (
	OwnerKindWindowsSID = "windows_sid"
	OwnerKindMacOSGUID  = "macos_guid"
	OwnerKindLinuxUID   = "linux_uid"
)

// AssistAccountsFileName is the Linux account-epoch store under the agent's
// data directory.
const AssistAccountsFileName = "assist-accounts.json"

// principalTokenProtocolCurrent is the per-person credential exchange this
// agent speaks with Assist (ipc.TypeHelperPrincipalToken).
const principalTokenProtocolCurrent = 1

// maxOwnerKeyLen matches the API's principal_key column.
const maxOwnerKeyLen = 200

// linuxAccountFacts is what the Linux owner key is derived from besides the
// kernel uid: the account's current name and its home directory's inode.
type linuxAccountFacts struct {
	Username  string
	HomeInode uint64
}

// ownerKeySources are the platform lookups behind OwnerKeyForSession. The
// build-tagged platformOwnerKeySources supplies the real ones; tests replace
// them to drive every OS's decision on any host.
type ownerKeySources struct {
	// dsclReadGeneratedUID returns the raw output of
	// `dscl . -read /Users/<name> GeneratedUID`.
	dsclReadGeneratedUID func(username string) (string, error)
	// linuxAccount resolves a uid to its passwd name and home inode.
	linuxAccount func(uid uint32) (linuxAccountFacts, error)
}

// ownerKeyState is the broker's owner-key state. The zero value is usable.
type ownerKeyState struct {
	mu              sync.Mutex
	accountsPath    string
	epochs          *linuxAccountEpochs
	sourcesOverride *ownerKeySources
}

// SetAssistAccountsPath sets where the Linux account epochs are kept
// (<data dir>/assist-accounts.json). Without it no Linux session gets an
// owner key.
func (b *Broker) SetAssistAccountsPath(path string) {
	b.ownerKeys.mu.Lock()
	defer b.ownerKeys.mu.Unlock()
	if path != b.ownerKeys.accountsPath {
		b.ownerKeys.accountsPath = path
		b.ownerKeys.epochs = nil
	}
}

func (b *Broker) ownerKeySources() ownerKeySources {
	b.ownerKeys.mu.Lock()
	defer b.ownerKeys.mu.Unlock()
	if b.ownerKeys.sourcesOverride != nil {
		return *b.ownerKeys.sourcesOverride
	}
	return platformOwnerKeySources()
}

func (b *Broker) linuxEpochStore() *linuxAccountEpochs {
	b.ownerKeys.mu.Lock()
	defer b.ownerKeys.mu.Unlock()
	if b.ownerKeys.accountsPath == "" {
		return nil
	}
	if b.ownerKeys.epochs == nil {
		b.ownerKeys.epochs = &linuxAccountEpochs{path: b.ownerKeys.accountsPath}
	}
	return b.ownerKeys.epochs
}

// OwnerKeyForSession returns the durable account key the API binds a
// per-person Assist credential to, the key's kind, and a display name. ok is
// false when the session's account cannot be attested; the caller then mints
// nothing. Every input comes from the kernel-verified peer identity or the
// agent's own lookups, never from what the helper claimed at auth.
//
//   - Windows: "win:<SID>", only for a session whose Windows session id came
//     from the kernel and that is the active console session.
//   - macOS: "mac:<GeneratedUID>" of the account the kernel uid names.
//   - Linux: "lin:<uid>:<epoch>", where the epoch is kept by the agent and
//     renewed whenever the uid's name or home directory changes.
func (b *Broker) OwnerKeyForSession(s *Session) (key string, kind string, display string, ok bool) {
	if s == nil {
		return "", "", "", false
	}
	switch b.effectiveGOOS() {
	case "windows":
		return b.windowsOwnerKey(s)
	case "darwin":
		return b.darwinOwnerKey(s)
	case "linux":
		return b.linuxOwnerKey(s)
	}
	return "", "", "", false
}

// sidPattern is a textual SID: S-1-<authority>-<sub>...
var sidPattern = regexp.MustCompile(`^S-1-[0-9]+(-[0-9]+)+$`)

// windowsServiceSIDs are the built-in service accounts. No person signs in
// as them, so no per-person credential is minted for them.
var windowsServiceSIDs = map[string]bool{
	"S-1-5-18": true, // LocalSystem
	"S-1-5-19": true, // LocalService
	"S-1-5-20": true, // NetworkService
}

func (b *Broker) windowsOwnerKey(s *Session) (string, string, string, bool) {
	if !s.WinSessionVerified || !b.SessionInConsoleSession(s) {
		return "", "", "", false
	}
	sid := s.accountIdentity
	if !sidPattern.MatchString(sid) || windowsServiceSIDs[sid] {
		return "", "", "", false
	}
	key := "win:" + sid
	if len(key) > maxOwnerKeyLen {
		return "", "", "", false
	}
	return key, OwnerKindWindowsSID, s.Username, true
}

func (b *Broker) darwinOwnerKey(s *Session) (string, string, string, bool) {
	// s.Username was resolved by the broker from the kernel-reported uid.
	if s.UID == 0 || s.Username == "" || !validAccountName(s.Username) || s.Username == "root" {
		return "", "", "", false
	}
	read := b.ownerKeySources().dsclReadGeneratedUID
	if read == nil {
		return "", "", "", false
	}
	out, err := read(s.Username)
	if err != nil {
		log.Warn("could not read the account's GeneratedUID; no per-person credential",
			"sessionId", s.SessionID, "error", err.Error())
		return "", "", "", false
	}
	guid, err := parseDsclGeneratedUID(out)
	if err != nil {
		log.Warn("unexpected GeneratedUID record; no per-person credential",
			"sessionId", s.SessionID, "error", err.Error())
		return "", "", "", false
	}
	return "mac:" + guid, OwnerKindMacOSGUID, s.Username, true
}

// parseDsclGeneratedUID reads the single GeneratedUID value from dscl's
// "GeneratedUID: <uuid>" output and returns it upper-case.
func parseDsclGeneratedUID(out string) (string, error) {
	value, found := strings.CutPrefix(strings.TrimSpace(out), "GeneratedUID:")
	if !found {
		return "", errors.New("no GeneratedUID attribute")
	}
	value = strings.TrimSpace(value)
	parsed, err := uuid.Parse(value)
	if err != nil || len(value) != 36 {
		return "", errors.New("GeneratedUID is not a single UUID")
	}
	return strings.ToUpper(parsed.String()), nil
}

func (b *Broker) linuxOwnerKey(s *Session) (string, string, string, bool) {
	if s.UID == 0 || s.accountIdentity != strconv.FormatUint(uint64(s.UID), 10) {
		return "", "", "", false
	}
	lookup := b.ownerKeySources().linuxAccount
	store := b.linuxEpochStore()
	if lookup == nil || store == nil {
		return "", "", "", false
	}
	facts, err := lookup(s.UID)
	if err != nil {
		log.Warn("could not resolve the account; no per-person credential",
			"sessionId", s.SessionID, "error", err.Error())
		return "", "", "", false
	}
	if facts.Username == "" || facts.Username == "root" || !validAccountName(facts.Username) {
		return "", "", "", false
	}
	epoch, err := store.epochFor(s.UID, facts)
	if err != nil {
		log.Warn("could not keep the account epoch; no per-person credential",
			"sessionId", s.SessionID, "error", err.Error())
		return "", "", "", false
	}
	return fmt.Sprintf("lin:%d:%s", s.UID, epoch), OwnerKindLinuxUID, facts.Username, true
}

// parsePasswdHome reads the name and home directory from the first line of
// passwd output.
func parsePasswdHome(out string) (name, home string, err error) {
	line, _, _ := strings.Cut(out, "\n")
	fields := strings.Split(strings.TrimSpace(line), ":")
	if len(fields) < 7 || fields[0] == "" {
		return "", "", errors.New("malformed passwd entry")
	}
	home = fields[5]
	if !filepath.IsAbs(home) {
		return "", "", errors.New("passwd entry has no absolute home directory")
	}
	return fields[0], home, nil
}

// linuxAccountEpochs is the agent-kept Linux account epoch store. A uid keeps
// its epoch while its name and home inode stay the same; any change, or a
// lost or unreadable file, gives a new random epoch. A new epoch only ever
// hides earlier history from the account; it never exposes another's.
type linuxAccountEpochs struct {
	mu     sync.Mutex
	path   string
	loaded bool
	data   linuxEpochFile
}

type linuxEpochFile struct {
	Version  int                          `json:"version"`
	Accounts map[string]linuxEpochAccount `json:"accounts"`
}

type linuxEpochAccount struct {
	Username  string `json:"username"`
	HomeInode uint64 `json:"homeInode"`
	Epoch     string `json:"epoch"`
}

func (e *linuxAccountEpochs) load() {
	if e.loaded {
		return
	}
	e.loaded = true
	e.data = linuxEpochFile{Version: 1, Accounts: map[string]linuxEpochAccount{}}
	raw, err := os.ReadFile(e.path)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			log.Warn("assist account epochs unreadable; every account starts a new epoch", "error", err.Error())
		}
		return
	}
	var parsed linuxEpochFile
	if err := json.Unmarshal(raw, &parsed); err != nil || parsed.Version != 1 || parsed.Accounts == nil {
		log.Warn("assist account epochs malformed; every account starts a new epoch")
		return
	}
	for uid, acct := range parsed.Accounts {
		if _, err := uuid.Parse(acct.Epoch); err != nil {
			continue
		}
		e.data.Accounts[uid] = acct
	}
}

func (e *linuxAccountEpochs) epochFor(uid uint32, facts linuxAccountFacts) (string, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.load()
	id := strconv.FormatUint(uint64(uid), 10)
	if acct, ok := e.data.Accounts[id]; ok && acct.Username == facts.Username && acct.HomeInode == facts.HomeInode {
		return acct.Epoch, nil
	}
	next := linuxEpochAccount{Username: facts.Username, HomeInode: facts.HomeInode, Epoch: uuid.NewString()}
	prev, had := e.data.Accounts[id]
	e.data.Accounts[id] = next
	if err := e.persist(); err != nil {
		if had {
			e.data.Accounts[id] = prev
		} else {
			delete(e.data.Accounts, id)
		}
		return "", err
	}
	return next.Epoch, nil
}

// persist writes the store atomically with mode 0600.
func (e *linuxAccountEpochs) persist() error {
	raw, err := json.Marshal(e.data)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(e.path), ".assist-accounts-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(raw); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, e.path)
}

// principalTokenProtocolFromAuth is the per-person credential protocol an
// Assist helper advertised, clamped to what this agent speaks. Only the
// Assist role can claim it.
func principalTokenProtocolFromAuth(role ipc.HelperRole, authReq ipc.AuthRequest) int {
	if role != ipc.HelperRoleAssist || authReq.PrincipalTokenProtocolVersion < 1 {
		return 0
	}
	return principalTokenProtocolCurrent
}

// PrincipalTokenProtocolVersion is the per-person credential protocol this
// session advertised at auth (0 = none). Set once at auth.
func (s *Session) PrincipalTokenProtocolVersion() int { return s.principalTokenProtocol }

// ApplyPrincipalTokenAuthForTest records a principal-token advertisement on a
// session built outside the auth path, exactly as the auth path would (tests
// in other packages).
func (s *Session) ApplyPrincipalTokenAuthForTest(role ipc.HelperRole, authReq ipc.AuthRequest) {
	s.principalTokenProtocol = principalTokenProtocolFromAuth(role, authReq)
}
