package sessionbroker

import (
	"bufio"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// The Linux record of the accounts the agent added to the breeze group. Each
// line is "name:uid", so an account later re-created under a recorded name
// with another uid is not taken for the one the agent added. A line with a
// name alone, the format the macOS record (fileAddedMemberRecord) keeps and
// earlier Linux records used, is read with the uid unknown; such an account
// is treated as before (kept while the name exists) until it next qualifies
// and is recorded with its uid. A reader of the names-only format skips
// "name:uid" lines, because ':' cannot appear in an account name, so an older
// agent treats those accounts as not recorded and never removes them.

// uidUnknown is the uid of a recorded account whose line carried none.
const uidUnknown = -1

// maxRecordedUID is the largest uid a record line carries: the whole 32-bit
// uid range where an int holds it. Where an int is 32 bits it stops at the
// largest int; a session owner above that is never read as a uid
// (parseLogindSession), so it never joins and is never recorded.
const maxRecordedUID = min(1<<32-1, math.MaxInt)

// accountUIDRecord is an AddedMemberRecord that also keeps each account's
// uid. The reconcile uses it when the record offers it.
type accountUIDRecord interface {
	AddedMemberRecord
	// LoadAccounts returns every recorded name with its uid, uidUnknown
	// when the line carried none.
	LoadAccounts() (map[string]int, error)
	// SaveAccounts replaces the record with accounts.
	SaveAccounts(accounts map[string]int) error
}

// fileAddedAccountRecord is an accountUIDRecord kept in a root-only file in
// a root-only directory.
type fileAddedAccountRecord struct {
	path string
}

// LoadAccounts reads the record. A missing file is an empty record. Lines
// that are not "name" or "name:uid" with an accepted name and a uid in range
// are skipped. A repeated name keeps one entry: a uid line wins over a
// names-only line (which is older), and two lines with different uids leave
// the uid unknown.
func (r fileAddedAccountRecord) LoadAccounts() (map[string]int, error) {
	if r.path == "" {
		return nil, errRecordPathEmpty
	}
	before, err := os.Lstat(r.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return map[string]int{}, nil
		}
		return nil, err
	}
	if err := trustedRecordFile(before); err != nil {
		return nil, fmt.Errorf("%s: %w", r.path, err)
	}
	if err := trustedConfigDir(filepath.Dir(r.path)); err != nil {
		return nil, err
	}
	f, err := os.Open(r.path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	after, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !os.SameFile(before, after) {
		return nil, fmt.Errorf("%s changed while it was opened", r.path)
	}
	accounts := map[string]int{}
	withUID := map[string]bool{}
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		name, uid, ok := parseAccountRecordLine(trimASCIISpace(scanner.Text()))
		if !ok {
			continue
		}
		prev, seen := accounts[name]
		switch {
		case !seen:
			accounts[name] = uid
			withUID[name] = uid != uidUnknown
		case uid == uidUnknown:
			// a names-only line adds nothing to what is known
		case !withUID[name]:
			accounts[name] = uid
			withUID[name] = true
		case prev != uid:
			accounts[name] = uidUnknown
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("read %s: %w", r.path, err)
	}
	return accounts, nil
}

// parseAccountRecordLine reads "name" or "name:uid".
func parseAccountRecordLine(line string) (name string, uid int, ok bool) {
	name, uidText, hasUID := strings.Cut(line, ":")
	if validIPCGroupMember(name) != nil || linuxAccountNameProblem(name) != "" {
		return "", 0, false
	}
	if !hasUID {
		return name, uidUnknown, true
	}
	if !isDecimal(uidText) || len(uidText) > 10 {
		return "", 0, false
	}
	n, err := strconv.ParseUint(uidText, 10, 64)
	if err != nil || n > maxRecordedUID {
		return "", 0, false
	}
	return name, int(n), true
}

// Load returns the recorded names.
func (r fileAddedAccountRecord) Load() ([]string, error) {
	accounts, err := r.LoadAccounts()
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(accounts))
	for name := range accounts {
		names = append(names, name)
	}
	sort.Strings(names)
	return names, nil
}

// Save records names with their uids unknown.
func (r fileAddedAccountRecord) Save(names []string) error {
	accounts := make(map[string]int, len(names))
	for _, name := range names {
		accounts[name] = uidUnknown
	}
	return r.SaveAccounts(accounts)
}

// SaveAccounts replaces the record atomically, mode 0600, one account per
// line in name order: "name:uid", or "name" when the uid is unknown.
func (r fileAddedAccountRecord) SaveAccounts(accounts map[string]int) error {
	if r.path == "" {
		return errRecordPathEmpty
	}
	names := make([]string, 0, len(accounts))
	for name := range accounts {
		if validIPCGroupMember(name) == nil && linuxAccountNameProblem(name) == "" {
			names = append(names, name)
		}
	}
	sort.Strings(names)
	var b strings.Builder
	for _, name := range names {
		b.WriteString(name)
		if uid := accounts[name]; uid >= 0 && uid <= maxRecordedUID {
			b.WriteByte(':')
			b.WriteString(strconv.Itoa(uid))
		}
		b.WriteByte('\n')
	}
	return replaceRecordFile(r.path, b.String())
}

// replaceRecordFile writes content to a new 0600 file beside path and renames
// it over path.
func replaceRecordFile(path, content string) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	fail := func(err error) error {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		return fail(err)
	}
	if _, err := tmp.WriteString(content); err != nil {
		return fail(err)
	}
	if err := tmp.Sync(); err != nil {
		return fail(err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}
