package sessionbroker

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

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

// OwnerKeyPattern matches the ASCII characters and length used by the
// win:<SID>, mac:<GeneratedUID>, and lin:<uid>:<epoch> account keys.
var OwnerKeyPattern = regexp.MustCompile(fmt.Sprintf(`^[0-9A-Fa-fSilmnw:-]{1,%d}$`, maxOwnerKeyLen))

// linuxAccountFacts is what the Linux owner key is derived from besides the
// kernel uid: the account's current name and its home directory's inode.
type linuxAccountFacts struct {
	Username      string
	HomeInode     uint64
	HomeBirthTime *time.Time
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
	sourcesOverride *ownerKeySources
}

// SetAssistAccountsPath sets where the Linux account epochs are kept
// (<data dir>/assist-accounts.json). Without it no Linux session gets an
// owner key.
func (b *Broker) SetAssistAccountsPath(path string) {
	b.ownerKeys.mu.Lock()
	defer b.ownerKeys.mu.Unlock()
	b.ownerKeys.accountsPath = path
}

func (b *Broker) ownerKeySources() ownerKeySources {
	b.ownerKeys.mu.Lock()
	defer b.ownerKeys.mu.Unlock()
	if b.ownerKeys.sourcesOverride != nil {
		return *b.ownerKeys.sourcesOverride
	}
	return platformOwnerKeySources()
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
var sidPattern = regexp.MustCompile(`^S-1-[0-9]+(-[0-9]+){1,15}$`)

// windowsServiceSIDs are the built-in service accounts. No person signs in
// as them, so no per-person credential is minted for them.
var windowsServiceSIDs = map[string]bool{
	"S-1-5-18": true, // LocalSystem
	"S-1-5-19": true, // LocalService
	"S-1-5-20": true, // NetworkService
}

func (b *Broker) windowsOwnerKey(s *Session) (string, string, string, bool) {
	if !s.WinSessionVerified || s.WinSessionID == "" || !b.SessionInConsoleSession(s) {
		return "", "", "", false
	}
	sid := s.IdentityKey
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
	if s.UID == 0 || s.Username == "" || !validAccountName(s.Username) || strings.ContainsAny(s.Username, `/\`) || s.Username == "root" {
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
	guid, err := parseDsclGeneratedUID(out, s.UID)
	if err != nil {
		log.Warn("unexpected GeneratedUID record; no per-person credential",
			"sessionId", s.SessionID, "error", err.Error())
		return "", "", "", false
	}
	return "mac:" + guid, OwnerKindMacOSGUID, s.Username, true
}

// Check both attributes from one directory record. Its short name may have
// been reassigned since the broker resolved the peer's username at admission.
func parseDsclGeneratedUID(out string, uid uint32) (string, error) {
	var guid, recordUID string
	for line := range strings.SplitSeq(strings.TrimSpace(out), "\n") {
		attr, value, ok := strings.Cut(line, ":")
		if !ok {
			return "", errors.New("invalid directory record")
		}
		switch attr {
		case "GeneratedUID":
			if guid != "" {
				return "", errors.New("duplicate GeneratedUID")
			}
			guid = strings.TrimSpace(value)
		case "UniqueID":
			if recordUID != "" {
				return "", errors.New("duplicate UniqueID")
			}
			recordUID = strings.TrimSpace(value)
		}
	}
	parsed, err := uuid.Parse(guid)
	if err != nil || parsed == uuid.Nil || len(guid) != 36 || recordUID != strconv.FormatUint(uint64(uid), 10) {
		return "", errors.New("directory record does not identify the peer account")
	}
	return strings.ToUpper(parsed.String()), nil
}

func (b *Broker) linuxOwnerKey(s *Session) (string, string, string, bool) {
	if s.UID == 0 || s.accountIdentity != strconv.FormatUint(uint64(s.UID), 10) {
		return "", "", "", false
	}
	lookup := b.ownerKeySources().linuxAccount
	if lookup == nil {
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
	epoch, err := b.ownerKeys.epochFor(s.UID, facts)
	if err != nil {
		log.Warn("could not keep the account epoch; no per-person credential",
			"sessionId", s.SessionID, "error", err.Error())
		return "", "", "", false
	}
	return fmt.Sprintf("lin:%d:%s", s.UID, epoch), OwnerKindLinuxUID, facts.Username, true
}

// parsePasswdHome reads the name and home directory from the first line of
// passwd output.
func parsePasswdHome(out, expectedUID string) (name, home string, err error) {
	line, _, _ := strings.Cut(out, "\n")
	fields := strings.Split(strings.TrimSpace(line), ":")
	if len(fields) < 7 || fields[0] == "" || fields[2] != expectedUID {
		return "", "", errors.New("malformed passwd entry")
	}
	home = fields[5]
	if !strings.HasPrefix(home, "/") {
		return "", "", errors.New("passwd entry has no absolute home directory")
	}
	return fields[0], home, nil
}

type linuxEpochFile struct {
	Version  int                          `json:"version"`
	Accounts map[string]linuxEpochAccount `json:"accounts"`
}

type linuxEpochAccount struct {
	Username      string     `json:"username"`
	HomeInode     uint64     `json:"homeInode"`
	HomeBirthTime *time.Time `json:"homeBirthTime,omitempty"`
	Epoch         string     `json:"epoch"`
}

// Read under the broker's lock on every lookup. A missing file starts
// every account afresh immediately, including during this agent run.
func readLinuxEpochs(path string) (linuxEpochFile, error) {
	empty := linuxEpochFile{Version: 1, Accounts: make(map[string]linuxEpochAccount)}
	fi, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return empty, nil
	}
	if err != nil {
		return empty, err
	}
	if !fi.Mode().IsRegular() || (runtime.GOOS != "windows" && fi.Mode().Perm() != 0o600) {
		return empty, nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return empty, err
	}
	var data linuxEpochFile
	if json.Unmarshal(raw, &data) != nil || data.Version != 1 || data.Accounts == nil {
		return empty, nil
	}
	return data, nil
}

func (k *ownerKeyState) epochFor(uid uint32, facts linuxAccountFacts) (string, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.accountsPath == "" {
		return "", errors.New("account epoch store is unavailable")
	}
	data, err := readLinuxEpochs(k.accountsPath)
	if err != nil {
		return "", err
	}
	id := strconv.FormatUint(uint64(uid), 10)
	acct := data.Accounts[id]
	sameBirth := acct.HomeBirthTime == nil && facts.HomeBirthTime == nil ||
		acct.HomeBirthTime != nil && facts.HomeBirthTime != nil && acct.HomeBirthTime.Equal(*facts.HomeBirthTime)
	if sameBirth && acct.Username == facts.Username && acct.HomeInode == facts.HomeInode {
		if epoch, err := uuid.Parse(acct.Epoch); err == nil && epoch.Version() == 4 && epoch.String() == acct.Epoch {
			return acct.Epoch, nil
		}
	}
	epoch, err := uuid.NewRandom()
	if err != nil {
		return "", err
	}
	next := linuxEpochAccount{Username: facts.Username, HomeInode: facts.HomeInode, HomeBirthTime: facts.HomeBirthTime, Epoch: epoch.String()}
	data.Accounts[id] = next
	if err := persistLinuxEpochs(k.accountsPath, data); err != nil {
		return "", err
	}
	return next.Epoch, nil
}

// persistLinuxEpochs writes the store atomically with mode 0600.
func persistLinuxEpochs(path string, data linuxEpochFile) error {
	raw, err := json.Marshal(data)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".assist-accounts-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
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
