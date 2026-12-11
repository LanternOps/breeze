package sessionbroker

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// DarwinIPCGroupAddedRecordPath is the record of the accounts the agent and the
// macOS installers added to the breeze group. Only accounts named here are ever
// removed again (ReconcileIPCGroupMembers). It sits in the root-owned config
// directory, one account name per line; the installers append to it through
// add_graphical_session_users_to_breeze_group in ensure_ipc_group.sh, whose
// default path TestBreezeGroupAddedRecordPathMatchesShell pins to this value.
const DarwinIPCGroupAddedRecordPath = "/Library/Application Support/Breeze/breeze_group_added_members"

// fileAddedMemberRecord is an AddedMemberRecord kept in a root-only file.
type fileAddedMemberRecord struct {
	path string
}

// Load reads the record. A missing file is an empty record. Lines that could
// never be a valid account name are ignored, and repeats collapse, because the
// installers append without deduplicating.
func (r fileAddedMemberRecord) Load() ([]string, error) {
	if r.path == "" {
		return nil, errRecordPathEmpty
	}
	before, err := os.Lstat(r.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	if err := trustedRecordFile(before); err != nil {
		return nil, fmt.Errorf("%s: %w", r.path, err)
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
	seen := map[string]bool{}
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		name := trimASCIISpace(scanner.Text())
		if validIPCGroupMember(name) != nil || seen[name] {
			continue
		}
		seen[name] = true
	}
	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("read %s: %w", r.path, err)
	}
	return sortedKeys(seen), nil
}

// trustedRecordFile accepts only a regular file that is not group- or
// world-writable and is owned by this process's user (root in production).
// Anything else could have been written by someone other than the agent or an
// installer, so it must not decide which accounts are removed.
func trustedRecordFile(info os.FileInfo) error {
	if !info.Mode().IsRegular() {
		return fmt.Errorf("not a regular file (%s)", info.Mode().Type())
	}
	if info.Mode().Perm()&0o022 != 0 {
		return fmt.Errorf("group or world writable (%#o)", info.Mode().Perm())
	}
	if !fileOwnedByCurrentUser(info) {
		return errors.New("not owned by the agent's user, or has more than one link")
	}
	return nil
}

// Save replaces the record atomically with names, mode 0600.
func (r fileAddedMemberRecord) Save(names []string) error {
	if r.path == "" {
		return errRecordPathEmpty
	}
	sorted := append([]string(nil), names...)
	sort.Strings(sorted)
	var b strings.Builder
	for _, name := range sorted {
		if validIPCGroupMember(name) != nil {
			continue
		}
		b.WriteString(name)
		b.WriteByte('\n')
	}
	tmp, err := os.CreateTemp(filepath.Dir(r.path), "."+filepath.Base(r.path)+".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := func() { _ = os.Remove(tmpName) }
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if _, err := tmp.WriteString(b.String()); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		cleanup()
		return err
	}
	if err := os.Rename(tmpName, r.path); err != nil {
		cleanup()
		return err
	}
	return nil
}

// dsclGroupDeleteMemberArgs builds the argv that removes user from group.
func dsclGroupDeleteMemberArgs(group, username string) []string {
	return []string{".", "-delete", "/Groups/" + group, "GroupMembership", username}
}

// isGroupMemberViaDscl reports whether username is in group.
func isGroupMemberViaDscl(run dsclRunner, group, username string) (bool, error) {
	if err := validIPCGroupMember(username); err != nil {
		return false, err
	}
	out, err := run(dsclGroupMembershipReadArgs(group))
	if err != nil {
		return false, err
	}
	return userInDsclGroupMembership(out, username), nil
}

// removeGroupMemberViaDscl removes username from group. Like the append, the
// removal is verified by re-reading the membership rather than trusting dscl's
// exit status.
func removeGroupMemberViaDscl(run dsclRunner, group, username string) error {
	if err := validIPCGroupMember(username); err != nil {
		return fmt.Errorf("remove %q group member: %w", group, err)
	}
	if _, err := run(dsclGroupDeleteMemberArgs(group, username)); err != nil {
		return err
	}
	out, err := run(dsclGroupMembershipReadArgs(group))
	if err != nil {
		return fmt.Errorf("verify %q group membership for %q: %w", group, username, err)
	}
	if userInDsclGroupMembership(out, username) {
		return fmt.Errorf("dscl reported success but %q is still in group %q", username, group)
	}
	return nil
}
