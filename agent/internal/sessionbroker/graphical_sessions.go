package sessionbroker

import (
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"
)

// This file holds the one rule that decides which local macOS accounts belong
// in the breeze group (which may dial the agent's IPC socket and read the
// helper token file), and the reconcile that applies it. It is untagged so its
// tests run in the required Linux job; the system queries sit behind
// GraphicalSessionSystem and are implemented for real in
// graphical_sessions_darwin.go.
//
// The rule: an account qualifies only when the operating system itself reports
// that it owns a graphical login session. Three answers are read:
//
//   - the owner of /dev/console, which loginwindow (root) hands to the user on
//     the console and back to root at the login screen;
//   - the session list in the System Configuration dynamic store key
//     State:/Users/ConsoleUser ("SessionInfo"), maintained by the window server
//     and loginwindow through configd. It lists every graphical login session,
//     including fast-user-switched ones in the background and screen-sharing
//     logins, but not SSH logins. It is printed as text, and some of its
//     values (the display name) are chosen by the account's user;
//   - whether launchd holds a graphical session domain (gui/<uid>) for a uid,
//     which it creates when the user logs in at the GUI and which a remote
//     shell login does not have. Only the exit status of `launchctl print` is
//     used, so no text a user can choose is read.
//
// The console owner and the launchd answer carry no user-chosen text, so the
// session list alone never decides anything: a listed account is added only
// when launchd also holds a graphical session domain for it, and no account
// is removed while launchd may still hold one. All three are read without cgo
// and without entitlements. The process table is not consulted.
//
// The shell copy of this rule, which the installers run before the agent
// exists, is breeze_graphical_session_uids in ensure_ipc_group.sh; the two are
// held in step by TestGraphicalSessionUIDsShellMatchesGo.
//
// The Linux rule, read from systemd-logind, is in graphical_sessions_logind.go
// and shares the reconcile below (reconcileIPCGroupMembers).

// minGraphicalSessionUID is the first UID macOS assigns to a human account.
// Root and the system and service accounts below it never run a Breeze desktop
// helper (the login-window helper runs as root and needs no membership).
const minGraphicalSessionUID = 500

// graphicalSessionUserIDKey is the session-list field naming the session owner.
const graphicalSessionUserIDKey = "kCGSSessionUserIDKey"

// GraphicalSessionSystem is the operating-system authority the rule reads.
type GraphicalSessionSystem interface {
	// ConsoleOwnerUID returns the owner of /dev/console.
	ConsoleOwnerUID() (int, error)
	// ConsoleUserState returns `scutil` output for
	// `show State:/Users/ConsoleUser`.
	ConsoleUserState() (string, error)
	// UsernameForUID resolves a UID to its account name.
	UsernameForUID(uid int) (string, error)
	// UIDForUsername resolves an account name to its UID; found is false,
	// with a nil error, when no such account exists.
	UIDForUsername(name string) (uid int, found bool, err error)
	// GUISession reports whether launchd holds a graphical session domain
	// for uid.
	GUISession(uid int) GUISessionState
}

// GUISessionState is launchd's answer on whether it holds a graphical session
// domain for a uid.
type GUISessionState int

const (
	// GUISessionUnknown: the check could not be run or did not finish.
	GUISessionUnknown GUISessionState = iota
	// GUISessionAbsent: launchd answered that it has no such domain.
	GUISessionAbsent
	// GUISessionPresent: launchd holds a graphical session domain for the uid.
	GUISessionPresent
)

// GraphicalSessionUsers is the rule's answer.
type GraphicalSessionUsers struct {
	// Usernames are the accounts with a graphical login session, sorted.
	Usernames []string
	// UIDs maps each name in Usernames to its uid.
	UIDs map[string]int
	// Complete is true only when both system answers were read, the session
	// list was present and every line of it matched the grammar scutil
	// prints, launchd confirmed every listed session owner, and every session
	// owner resolved to an account name. Only then can an account missing
	// from Usernames be taken as having no graphical session (and launchd is
	// still asked before any removal). Any other answer is used only to add.
	Complete bool
	// Unconfirmed are session-list owners launchd did not confirm; they are
	// not added.
	Unconfirmed []int
	// Refused are session owners left out because their uid could not be
	// resolved to an account name the agent accepts.
	Refused []RefusedSessionOwner
	// UnlistedServices are Linux sessions left out only because the program
	// that opened them is not a listed graphical login service.
	UnlistedServices []UnlistedLoginService
}

// RefusedSessionOwner is a session owner that cannot join the breeze group.
// Reason never contains the account name.
type RefusedSessionOwner struct {
	UID    int
	Reason string
}

// sessionUIDAnswer is the rule applied up to UIDs.
type sessionUIDAnswer struct {
	UIDs        []int
	Complete    bool
	Unconfirmed []int
}

// graphicalSessionAnswer applies the rule up to UIDs: the console owner, and
// every session owner in the session list for which launchd holds a graphical
// session domain, at or above minGraphicalSessionUID, sorted and unique. It
// returns an error only when neither the console owner nor the session list
// could be read.
//
// The answer is complete only when both reads succeeded, the session list was
// present and every line of it was read (parseConsoleSessionUIDs), a console
// owner at or above minGraphicalSessionUID appears in that list, and launchd
// confirmed every other listed owner at or above it. Any other answer still
// names accounts to add, but is incomplete.
func graphicalSessionAnswer(sys GraphicalSessionSystem) (sessionUIDAnswer, error) {
	owner, ownerErr := sys.ConsoleOwnerUID()
	state, stateErr := sys.ConsoleUserState()
	if ownerErr != nil && stateErr != nil {
		return sessionUIDAnswer{}, fmt.Errorf("read graphical sessions: console owner: %v; session list: %w", ownerErr, stateErr)
	}

	var ans sessionUIDAnswer
	qualify := map[int]bool{}
	if ownerErr == nil && owner >= minGraphicalSessionUID {
		// The console owner is root-maintained and carries no text; it
		// needs no second word.
		qualify[owner] = true
	}
	if stateErr == nil {
		var listed []int
		listed, ans.Complete = parseConsoleSessionUIDs(state)
		listedSet := map[int]bool{}
		for _, uid := range listed {
			listedSet[uid] = true
		}
		if ownerErr != nil || (owner >= minGraphicalSessionUID && !listedSet[owner]) {
			ans.Complete = false
		}
		checked := map[int]bool{}
		for _, uid := range listed {
			if uid < minGraphicalSessionUID || qualify[uid] || checked[uid] {
				continue
			}
			checked[uid] = true
			if sys.GUISession(uid) == GUISessionPresent {
				qualify[uid] = true
				continue
			}
			ans.Unconfirmed = append(ans.Unconfirmed, uid)
			ans.Complete = false
		}
	}
	for uid := range qualify {
		ans.UIDs = append(ans.UIDs, uid)
	}
	sort.Ints(ans.UIDs)
	sort.Ints(ans.Unconfirmed)
	return ans, nil
}

// sessionFrameRole says what a brace-delimited block of scutil output is.
type sessionFrameRole int

const (
	frameOther       sessionFrameRole = iota
	frameTop                          // the top-level dictionary
	frameSessionList                  // the top-level SessionInfo array
	frameSession                      // one dictionary inside SessionInfo
)

type sessionFrame struct {
	role sessionFrameRole
	// For an array: the index its next entry must carry.
	array bool
	next  int
	// For a session entry: how many owner lines it holds, the owner, and
	// whether any owner line was malformed.
	owners    int
	owner     int
	malformed bool
}

// scutilFields splits a line on spaces and tabs only, exactly as awk's default
// field splitting does in the shell copy of this parser.
func scutilFields(line string) []string {
	return strings.FieldsFunc(line, func(r rune) bool { return r == ' ' || r == '\t' })
}

// parseConsoleSessionUIDs reads the session owners from scutil output for
// `show State:/Users/ConsoleUser`. It follows the output's nesting, and takes
// an owner only from a session entry (a dictionary directly inside the
// top-level SessionInfo array) that holds exactly one line of exactly
// "kCGSSessionUserIDKey : <digits>"; owner-like lines anywhere else are not
// session owners. No other value is used for anything.
//
// Every line must be one of the shapes scutil prints, split on spaces and
// tabs:
//
//	<dictionary> {                 the first line only
//	<key> : <dictionary> {         or <array> {: opens a container
//	}                              closes the innermost container
//	<key> : [<value> ...]          a value
//
// where the key of an array's entries is its index, counting from 0. A value
// containing a brace, or a field that is a lone ":", "<dictionary>" or
// "<array>", looks like structure and is refused.
//
// The answer is complete only when every line has one of those shapes, the
// output is one closed top-level dictionary with nothing after it, holding
// exactly one SessionInfo array, itself closed, every entry of which yielded
// its owner. "No such key", a missing or repeated session list, truncated
// output, an entry without an owner or with more than one, or a malformed
// line all make it incomplete. Keys the parser does not know are ignored.
//
// The display name inside a session entry is chosen by its user, and if it
// could carry a line break it could still write lines of these shapes; the
// grammar cannot rule that out. That is why the session list alone never adds
// or removes an account (graphicalSessionAnswer, ReconcileIPCGroupMembers).
func parseConsoleSessionUIDs(state string) ([]int, bool) {
	var (
		uids                              []int
		stack                             []*sessionFrame
		started, closed, bad              bool
		sawSessionList, sessionListClosed bool
	)
	for line := range strings.SplitSeq(state, "\n") {
		f := scutilFields(line)
		if len(f) == 0 {
			continue
		}
		if !started {
			if len(f) == 2 && f[0] == "<dictionary>" && f[1] == "{" {
				started = true
				stack = append(stack, &sessionFrame{role: frameTop})
				continue
			}
			// "No such key" or anything else that is not the key's value.
			return nil, false
		}
		if closed {
			bad = true
			break
		}
		top := stack[len(stack)-1]
		if len(f) == 1 && f[0] == "}" {
			switch top.role {
			case frameSession:
				if top.owners == 1 && !top.malformed {
					uids = append(uids, top.owner)
				} else {
					bad = true
				}
			case frameSessionList:
				sessionListClosed = true
			}
			stack = stack[:len(stack)-1]
			if len(stack) == 0 {
				closed = true
			}
			continue
		}
		if len(f) < 2 || f[1] != ":" {
			// Not a shape scutil prints (for example "key:value").
			bad = true
			continue
		}
		if top.array {
			if f[0] != strconv.Itoa(top.next) {
				bad = true
			}
			top.next++
		}
		if len(f) == 4 && f[3] == "{" && (f[2] == "<dictionary>" || f[2] == "<array>") {
			frame := &sessionFrame{role: frameOther, array: f[2] == "<array>"}
			switch {
			case top.role == frameTop && f[0] == "SessionInfo":
				if f[2] != "<array>" || sawSessionList {
					bad = true
				} else {
					frame.role = frameSessionList
				}
				sawSessionList = true
			case top.role == frameSessionList:
				if f[2] == "<dictionary>" && isDecimal(f[0]) {
					frame.role = frameSession
				} else {
					bad = true
				}
			}
			stack = append(stack, frame)
			continue
		}
		if valueLooksLikeStructure(f[2:]) {
			bad = true
			continue
		}
		switch {
		case top.role == frameSessionList:
			// The list holds only session dictionaries.
			bad = true
		case top.role == frameTop && f[0] == "SessionInfo":
			// The session list key with a value that is not an array.
			bad = true
			sawSessionList = true
		case top.role == frameSession && f[0] == graphicalSessionUserIDKey:
			if len(f) != 3 || !isDecimal(f[2]) {
				top.malformed = true
				continue
			}
			uid, err := strconv.Atoi(f[2])
			if err != nil {
				top.malformed = true
				continue
			}
			top.owners++
			top.owner = uid
		}
	}
	complete := started && closed && !bad && sawSessionList && sessionListClosed
	return uids, complete
}

// valueLooksLikeStructure reports whether the value fields of a line hold
// something scutil prints only as structure.
func valueLooksLikeStructure(value []string) bool {
	for _, v := range value {
		switch {
		case v == ":", v == "<dictionary>", v == "<array>":
			return true
		case strings.ContainsAny(v, "{}"):
			return true
		}
	}
	return false
}

func isDecimal(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// ResolveGraphicalSessionUsers returns the accounts that qualify for the
// breeze group. A UID that cannot be resolved to an account name the agent
// accepts is skipped, reported in Refused, and makes the answer incomplete:
// the failure says nothing about who owns that session, which may be a
// recorded account that is signed in.
func ResolveGraphicalSessionUsers(sys GraphicalSessionSystem) (GraphicalSessionUsers, error) {
	ans, err := graphicalSessionAnswer(sys)
	if err != nil {
		return GraphicalSessionUsers{}, err
	}
	res := GraphicalSessionUsers{Complete: ans.Complete, Unconfirmed: ans.Unconfirmed, UIDs: map[string]int{}}
	for _, uid := range ans.UIDs {
		name, err := sys.UsernameForUID(uid)
		if err != nil {
			res.Complete = false
			res.Refused = append(res.Refused, RefusedSessionOwner{UID: uid, Reason: "the account name could not be looked up"})
			continue
		}
		if problem := accountNameProblem(name); problem != "" {
			res.Complete = false
			res.Refused = append(res.Refused, RefusedSessionOwner{UID: uid, Reason: "the account name " + problem})
			continue
		}
		if _, seen := res.UIDs[name]; seen {
			continue
		}
		res.UIDs[name] = uid
		res.Usernames = append(res.Usernames, name)
	}
	sort.Strings(res.Usernames)
	return res, nil
}

// IPCGroupMembers reads and edits the breeze group's membership.
type IPCGroupMembers interface {
	IsMember(username string) (bool, error)
	// Add adds username if absent and reports whether it was added.
	Add(username string) (IPCGroupAddResult, error)
	Remove(username string) error
}

// IPCGroupAddResult is what IPCGroupMembers.Add did.
type IPCGroupAddResult struct {
	// Added is true when the call appended the membership.
	Added bool
	// PriorUnknown is true when the membership could not be read before the
	// append, so the account may already have been a member (one an
	// administrator added). The addition is then not recorded, and so never
	// removed on the record's account.
	PriorUnknown bool
}

// AddedMemberRecord stores the accounts the agent (or an installer) added to
// the breeze group, so only those are ever removed again. A missing record
// loads as empty.
type AddedMemberRecord interface {
	Load() ([]string, error)
	Save(names []string) error
}

// IPCGroupReconcileResult reports what ReconcileIPCGroupMembers did.
type IPCGroupReconcileResult struct {
	Added   []string
	Removed []string
	// Warnings are per-account or record failures that did not stop the rest.
	Warnings []error
	// AddedUIDs are the uids of Added, in the same order.
	AddedUIDs []int
	// AwaitingRemoval are recorded accounts a complete answer showed without
	// a graphical session, kept until a later answer confirms it.
	AwaitingRemoval []string
	// RemovalVetoed are recorded accounts a complete answer left out but that
	// must stay: on macOS while launchd holds (or may hold) a graphical
	// session for the account; on Linux every account that still exists, or
	// whose lookup failed. They are kept, and their wait starts again.
	RemovalVetoed []string
	// Unconfirmed, Refused and UnlistedServices are copied from the session
	// answer.
	Unconfirmed      []int
	Refused          []RefusedSessionOwner
	UnlistedServices []UnlistedLoginService
	// ServiceListNotices are the lines of the Linux graphical login service
	// list that were not used (see loadGraphicalLoginServices).
	ServiceListNotices []LoginServiceListNotice
	// Incomplete is true when the session answer was not complete (see
	// GraphicalSessionUsers.Complete): a session or owner may have been
	// missed, so the caller asks again soon.
	Incomplete bool
}

// IPCGroupRemovalConfirmInterval is the least time between the two complete
// answers that must both leave an account out before it is removed.
const IPCGroupRemovalConfirmInterval = 2 * time.Minute

// RemovalConfirmation remembers, between reconciles in one agent process,
// when a complete answer first left each recorded account out.
type RemovalConfirmation struct {
	MinInterval time.Duration
	// Now returns the current time; time.Now when nil.
	Now         func() time.Time
	firstAbsent map[string]time.Time
}

// ReconcileIPCGroupMembers brings the breeze group in line with the rule:
//
//   - every account with a graphical login session is added at once, and an
//     addition is recorded;
//   - a recorded account is removed, and dropped from the record, only when
//     two complete answers (see GraphicalSessionUsers.Complete) at least
//     confirm.MinInterval apart both leave it out, launchd answered at each
//     of them that it holds no graphical session domain for the account, and
//     no reconcile in between failed, was incomplete, could not read the
//     record or showed the account signed in. Until then it is reported in
//     AwaitingRemoval (or RemovalVetoed, while launchd may still hold a
//     graphical session for it). With a nil confirm nothing is removed;
//   - an account the record does not name (added by an administrator, or by
//     an agent version that kept no record) is never removed.
//
// A removed account is added again the next time a reconcile sees it with a
// graphical session; the daemon reconciles on session changes and before it
// starts a desktop helper. Whether a process the account already has running
// keeps the group after a removal is not established: treat a removal as
// possibly taking effect for running processes too.
//
// A failure to read the system's session answers changes nothing and is
// returned as the error.
func ReconcileIPCGroupMembers(sys GraphicalSessionSystem, group IPCGroupMembers, record AddedMemberRecord, confirm *RemovalConfirmation) (IPCGroupReconcileResult, error) {
	return reconcileIPCGroupMembers(macSessionAuthority{sys}, group, record, confirm)
}

// sessionAuthority is the operating system's answer a reconcile rests on: who
// has a graphical login session now, and whether a recorded account that a
// complete answer left out must stay in the group. recordedUID is the uid the
// record keeps for the account, uidUnknown when it keeps none (always on
// macOS). When the account need not stay, wait is the least time between the
// first and the confirming answer before it is removed; 0 means the
// RemovalConfirmation's MinInterval.
type sessionAuthority interface {
	graphicalSessionUsers() (GraphicalSessionUsers, error)
	keepRecorded(name string, recordedUID int) (keep bool, wait time.Duration)
}

// macSessionAuthority reads macOS: the console owner, the session list and
// launchd.
type macSessionAuthority struct{ sys GraphicalSessionSystem }

func (a macSessionAuthority) graphicalSessionUsers() (GraphicalSessionUsers, error) {
	return ResolveGraphicalSessionUsers(a.sys)
}

// keepRecorded keeps an account while launchd may still hold a graphical
// session for it. The macOS record keeps no uids.
func (a macSessionAuthority) keepRecorded(name string, _ int) (bool, time.Duration) {
	return guiSessionMayExist(a.sys, name), 0
}

// reconcileIPCGroupMembers is ReconcileIPCGroupMembers for any session
// authority; ReconcileLinuxIPCGroupMembers uses it with systemd-logind.
func reconcileIPCGroupMembers(auth sessionAuthority, group IPCGroupMembers, record AddedMemberRecord, confirm *RemovalConfirmation) (IPCGroupReconcileResult, error) {
	var res IPCGroupReconcileResult
	users, err := auth.graphicalSessionUsers()
	if err != nil {
		confirm.reset()
		return res, err
	}
	res.Unconfirmed = users.Unconfirmed
	res.Refused = users.Refused
	res.UnlistedServices = users.UnlistedServices
	res.Incomplete = !users.Complete

	recordOK := true
	uidRecord, keepsUIDs := record.(accountUIDRecord)
	var recorded []string
	recordedUID := map[string]int{}
	if keepsUIDs {
		var accounts map[string]int
		accounts, err = uidRecord.LoadAccounts()
		for name, uid := range accounts {
			recorded = append(recorded, name)
			recordedUID[name] = uid
		}
	} else {
		recorded, err = record.Load()
	}
	if err != nil {
		recordOK = false
		res.Warnings = append(res.Warnings, fmt.Errorf("read the record of added breeze group members; adding only: %w", err))
	}
	if !recordOK || !users.Complete {
		// Not an answer a removal may rest on: any wait already running
		// starts again from the next complete answer.
		confirm.reset()
	}
	inRecord := map[string]bool{}
	for _, name := range recorded {
		inRecord[name] = true
	}
	changed := false

	eligible := map[string]bool{}
	for _, name := range users.Usernames {
		eligible[name] = true
		addition, err := group.Add(name)
		if err != nil {
			res.Warnings = append(res.Warnings, fmt.Errorf("add %q to the %s group: %w", name, IPCGroupName, err))
			continue
		}
		if addition.Added {
			res.Added = append(res.Added, name)
			res.AddedUIDs = append(res.AddedUIDs, users.UIDs[name])
			if !inRecord[name] && !addition.PriorUnknown {
				inRecord[name] = true
				recordedUID[name] = users.UIDs[name]
				changed = true
			}
		}
		if keepsUIDs && inRecord[name] && recordedUID[name] != users.UIDs[name] {
			// The account qualifies itself: record it with the uid it has
			// now (an account re-created under a recorded name, or a line
			// that carried no uid).
			recordedUID[name] = users.UIDs[name]
			changed = true
		}
	}

	if recordOK && users.Complete && confirm != nil {
		confirm.keepOnly(inRecord, eligible)
		for _, name := range sortedKeys(inRecord) {
			if eligible[name] {
				continue
			}
			uid, ok := recordedUID[name]
			if !ok {
				uid = uidUnknown
			}
			keep, wait := auth.keepRecorded(name, uid)
			if keep {
				// The session list left the account out, but the system says
				// it must stay (see sessionAuthority): not an absence.
				confirm.forget(name)
				res.RemovalVetoed = append(res.RemovalVetoed, name)
				continue
			}
			if !confirm.confirmed(name, wait) {
				res.AwaitingRemoval = append(res.AwaitingRemoval, name)
				continue
			}
			member, err := group.IsMember(name)
			if err != nil {
				res.Warnings = append(res.Warnings, fmt.Errorf("read %s group membership for %q: %w", IPCGroupName, name, err))
				continue
			}
			if member {
				if err := group.Remove(name); err != nil {
					res.Warnings = append(res.Warnings, fmt.Errorf("remove %q from the %s group: %w", name, IPCGroupName, err))
					continue
				}
				res.Removed = append(res.Removed, name)
			}
			confirm.forget(name)
			delete(inRecord, name)
			changed = true
		}
	}

	if recordOK && changed {
		var err error
		if keepsUIDs {
			accounts := make(map[string]int, len(inRecord))
			for name := range inRecord {
				uid, ok := recordedUID[name]
				if !ok {
					uid = uidUnknown
				}
				accounts[name] = uid
			}
			err = uidRecord.SaveAccounts(accounts)
		} else {
			err = record.Save(sortedKeys(inRecord))
		}
		if err != nil {
			res.Warnings = append(res.Warnings, fmt.Errorf("save the record of added breeze group members: %w", err))
		}
	}
	return res, nil
}

// guiSessionMayExist reports whether launchd may still hold a graphical
// session domain for the account name. Only launchd's clear answer that it
// has none, or the account no longer existing, allows a removal; a failed
// lookup or a check that gives no answer vetoes it.
func guiSessionMayExist(sys GraphicalSessionSystem, name string) bool {
	uid, found, err := sys.UIDForUsername(name)
	if err != nil {
		return true
	}
	if !found {
		return false
	}
	return sys.GUISession(uid) != GUISessionAbsent
}

func (c *RemovalConfirmation) now() time.Time {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now()
}

// reset forgets every account awaiting removal. Safe on a nil receiver.
func (c *RemovalConfirmation) reset() {
	if c != nil {
		c.firstAbsent = nil
	}
}

func (c *RemovalConfirmation) forget(name string) {
	if c != nil {
		delete(c.firstAbsent, name)
	}
}

// keepOnly drops accounts that are no longer recorded or that this answer
// shows with a graphical session: their wait is over.
func (c *RemovalConfirmation) keepOnly(recorded, signedIn map[string]bool) {
	for name := range c.firstAbsent {
		if !recorded[name] || signedIn[name] {
			delete(c.firstAbsent, name)
		}
	}
}

// confirmed notes that a complete answer left name out, and reports whether
// an earlier complete answer, at least wait ago (MinInterval when wait is
// shorter) and with only complete answers that also left it out in between,
// did so too.
func (c *RemovalConfirmation) confirmed(name string, wait time.Duration) bool {
	now := c.now()
	first, ok := c.firstAbsent[name]
	if !ok {
		if c.firstAbsent == nil {
			c.firstAbsent = map[string]time.Time{}
		}
		c.firstAbsent[name] = now
		return false
	}
	return now.Sub(first) >= max(wait, c.MinInterval)
}

func sortedKeys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// errRecordPathEmpty guards fileAddedMemberRecord against a zero value.
var errRecordPathEmpty = errors.New("record path is empty")
