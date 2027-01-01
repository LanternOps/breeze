package sessionbroker

import (
	"errors"
	"fmt"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// This file holds the Linux rule that decides which local accounts belong in
// the breeze group (which may reach the agent's IPC socket and read the
// helper token file), and the reconcile that applies it. Untagged so its tests
// run on every runner; the system queries sit behind LogindSessionSystem and
// are implemented for real in graphical_sessions_linux.go.
//
// The rule: an account qualifies only while systemd-logind reports that it
// owns a graphical user session opened by a display manager or a
// remote-desktop session service. For every session logind lists, the agent
// asks for these properties and nothing else:
//
//	Id       logind's session id
//	User     the owner's uid
//	Type     x11, wayland or mir for a graphical session; tty for a text
//	         console or SSH login, whether or not it forwards a display
//	Class    user for a signed-in user's session; greeter, lock-screen,
//	         background and the others are not
//	Remote   yes or no
//	State    opening, online or active; closing for a session that has ended
//	         but still has processes
//	Service  the PAM service name of the program that opened the session
//
// A session qualifies when its Service is one of the graphical login services
// (DefaultGraphicalLoginServices, plus any root lists in
// LinuxGraphicalLoginServicesPath), its Type is graphical, its Class is user,
// its State is not closing, and its owner's uid is at least
// minLinuxSessionUID. A remote graphical login (an RDP server's session, for
// example) qualifies, as a screen-sharing login does on macOS: it is a
// graphical login of that user, and the user's desktop helper runs in it.
//
// Service is the condition the rest rests on. Type and Class are not enough
// on their own: pam_systemd takes them from the PAM environment of the
// program that opens the session, which can come from the caller's own
// environment (su, for example), and on current systemd releases the owner of
// a session can take control of it and change its Type. So a text-console
// login, an SSH login or a login through su can report a graphical Type. The
// PAM service name is different: the root program that opens the session
// chooses it when it starts PAM, and logind has no call that changes it
// afterwards. A session whose Service is not listed never qualifies, whatever
// its Type; one refused for that reason alone is reported (UnlistedServices),
// so an administrator can see why and list a display manager the default
// list does not know.
//
// None of the values read is free text: the account name and every free-text
// property are deliberately not read (the name is looked up from the uid in
// the account database). Each answer is parsed strictly, and an answer with
// any line the agent did not ask for, a repeated property or a value outside
// the expected characters is malformed. A malformed answer adds nobody and is
// never complete, because text inside it may have shaped it.
//
// The installer adds nobody: on Linux the agent alone applies this rule.

// minLinuxSessionUID is the first uid Linux distributions assign to a human
// account (UID_MIN in login.defs). Root, system accounts and display-manager
// accounts sit below it.
const minLinuxSessionUID = 1000

// maxLogindSessions bounds how many listed sessions one answer reads: every
// session of any ordinary host, terminal servers included. A longer list is
// read up to the bound and the answer is incomplete.
const maxLogindSessions = 1024

// logindAnswerBudget bounds the time the session queries of one answer may
// take together, so a logind that answers slowly cannot hold the reconcile
// for one query timeout per listed session. No query starts once it is spent,
// and the answer is incomplete. A variable only so tests can shorten it.
var logindAnswerBudget = 60 * time.Second

// logindQueryWorkers is how many session queries of one answer run at once:
// enough to overlap the cost of each loginctl process, few enough that a
// logind serving one request at a time does not push queued queries past
// their own timeout.
const logindQueryWorkers = 4

// logindNow is the clock logindAnswerBudget is measured on.
var logindNow = time.Now

// logindScanStart is where in the session list the next answer starts its
// queries.
var logindScanStart atomic.Uint64

// LinuxIPCGroupAddedRecordPath is the record of the accounts the agent added
// to the breeze group on Linux, in the root-owned config directory like
// DarwinIPCGroupAddedRecordPath, one "name:uid" per line (see
// fileAddedAccountRecord). Only accounts named here are ever removed again.
const LinuxIPCGroupAddedRecordPath = "/etc/breeze/breeze_group_added_members"

// DefaultGraphicalLoginServices are the PAM service names under which display
// managers and remote-desktop session services open a user's graphical
// session: GDM (password, automatic, fingerprint and smart-card logins),
// SDDM, KDE's Plasma Login Manager, LightDM, LXDM, XDM, SLiM and xrdp. Greeter
// and lock-screen sessions run under other names and have another Class.
var DefaultGraphicalLoginServices = []string{
	"gdm-password", "gdm-autologin", "gdm-fingerprint", "gdm-smartcard",
	"sddm", "sddm-autologin",
	"plasmalogin", "plasmalogin-autologin",
	"lightdm", "lightdm-autologin",
	"lxdm", "xdm", "slim",
	"xrdp-sesman",
}

// LinuxGraphicalLoginServicesPath lists further graphical login services, one
// PAM service name per line ('#' starts a comment), for display managers the
// default list does not know. It is read only when it is a regular file owned
// by root and writable by no one else, in a directory that is too (see
// loadGraphicalLoginServices). The names RefusedGraphicalLoginService refuses
// are never taken from it.
const LinuxGraphicalLoginServicesPath = "/etc/breeze/graphical_login_services"

// maxLoginServiceName bounds a listed service name.
const maxLoginServiceName = 64

// UnlistedLoginService is a session that would qualify but for its PAM
// service, which is not a listed graphical login service. Service is empty
// when logind reported none.
type UnlistedLoginService struct {
	UID     int
	Service string
}

// ErrNoLoginService means the host has no systemd-logind to ask (a container,
// or a system without systemd). Nobody is added and nobody is removed.
var ErrNoLoginService = errors.New("no systemd-logind login service on this host")

// LogindSessionProperties are the properties the agent reads for a session,
// in the order they are requested.
var LogindSessionProperties = []string{"Id", "User", "Type", "Class", "Remote", "State", "Service"}

// LogindSessionSystem is the systemd-logind authority the Linux rule reads.
type LogindSessionSystem interface {
	// ListSessions returns `loginctl list-sessions --no-legend` output. An
	// error wrapping ErrNoLoginService means there is no logind.
	ListSessions() (string, error)
	// ShowSession returns `loginctl show-session <id> --all` output for
	// LogindSessionProperties.
	ShowSession(id string) (string, error)
	// UsernameForUID resolves a uid through the account database.
	UsernameForUID(uid int) (string, error)
	// UIDForUsername resolves a name; found is false, with a nil error, when
	// the database answers that there is no such account.
	UIDForUsername(name string) (uid int, found bool, err error)
}

// logindSessionAnswer is one parsed show-session answer.
type logindSessionAnswer struct {
	uid                                int
	typ, class, remote, state, service string
}

// graphicalApartFromService reports whether the session meets every
// condition of the rule except the service.
func (s logindSessionAnswer) graphicalApartFromService() bool {
	switch s.typ {
	case "x11", "wayland", "mir":
	default:
		return false
	}
	switch s.state {
	case "opening", "online", "active":
	default:
		return false
	}
	return s.class == "user" && s.uid >= minLinuxSessionUID
}

// listedSession is one row of list-sessions: the id and the uid column.
type listedSession struct {
	id  string
	uid string
}

// parseLogindSessionList reads session ids and owner uids from
// `loginctl list-sessions --no-legend`. Only the first two columns are used;
// later columns (user name, seat, tty, state) are ignored. ok is false when
// any non-blank line is not "<id> <uid> ...", or an id repeats.
func parseLogindSessionList(out string) (sessions []listedSession, ok bool) {
	seen := map[string]bool{}
	ok = true
	for line := range strings.SplitSeq(out, "\n") {
		f := strings.Fields(line)
		if len(f) == 0 {
			continue
		}
		if len(f) < 3 || !validLogindSessionID(f[0]) || !isDecimal(f[1]) || seen[f[0]] {
			ok = false
			continue
		}
		seen[f[0]] = true
		sessions = append(sessions, listedSession{id: f[0], uid: f[1]})
	}
	return sessions, ok
}

// validLogindValue accepts the characters logind uses in the properties read:
// ASCII letters, digits, '.', '_' and '-'.
func validLogindValue(v string) bool {
	for i := 0; i < len(v); i++ {
		if !validLogindByte(v[i]) {
			return false
		}
	}
	return true
}

func validLogindByte(c byte) bool {
	switch {
	case '0' <= c && c <= '9', 'a' <= c && c <= 'z', 'A' <= c && c <= 'Z':
		return true
	case c == '.', c == '_', c == '-':
		return true
	}
	return false
}

// parseLogindSession reads one show-session answer for the session listed
// as want. It fails when a line is not KEY=VALUE, a key was not asked for or
// repeats, a required property is missing, a value holds an unexpected
// character, Id is not the session asked about, User is not a number or not
// the listed owner, or Remote is neither yes nor no. Service may be absent
// (older loginctl omits empty values).
func parseLogindSession(out string, want listedSession) (logindSessionAnswer, error) {
	wanted := map[string]bool{}
	for _, p := range LogindSessionProperties {
		wanted[p] = true
	}
	props := map[string]string{}
	for line := range strings.SplitSeq(out, "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		key, value, ok := strings.Cut(line, "=")
		switch {
		case !ok:
			return logindSessionAnswer{}, errors.New("a line is not a property")
		case !wanted[key]:
			return logindSessionAnswer{}, errors.New("a property that was not asked for")
		case hasKey(props, key):
			return logindSessionAnswer{}, fmt.Errorf("property %s repeated", key)
		case !validLogindValue(value):
			return logindSessionAnswer{}, fmt.Errorf("property %s has an unexpected character", key)
		}
		props[key] = value
	}
	for _, p := range LogindSessionProperties {
		if p != "Service" && !hasKey(props, p) {
			return logindSessionAnswer{}, fmt.Errorf("property %s missing", p)
		}
	}
	if props["Id"] != want.id {
		return logindSessionAnswer{}, errors.New("the answer is about another session")
	}
	if !isDecimal(props["User"]) || props["User"] != want.uid {
		return logindSessionAnswer{}, errors.New("the owner differs from the session list")
	}
	uid, err := strconv.Atoi(props["User"])
	if err != nil {
		return logindSessionAnswer{}, errors.New("the owner is not a uid")
	}
	if r := props["Remote"]; r != "yes" && r != "no" {
		return logindSessionAnswer{}, errors.New("the Remote property is neither yes nor no")
	}
	return logindSessionAnswer{uid: uid, typ: props["Type"], class: props["Class"], remote: props["Remote"], state: props["State"], service: props["Service"]}, nil
}

func hasKey(m map[string]string, k string) bool {
	_, ok := m[k]
	return ok
}

// linuxAccountNameProblem is accountNameProblem plus ',', which separates
// members in /etc/group.
func linuxAccountNameProblem(name string) string {
	if p := accountNameProblem(name); p != "" {
		return p
	}
	if strings.Contains(name, ",") {
		return "contains ','"
	}
	return ""
}

// ResolveLogindSessionUsers returns the accounts that own a graphical user
// session according to systemd-logind (see the rule above), with services the
// graphical login services. A name in services that
// RefusedGraphicalLoginService refuses is ignored.
//
// It returns an error, and changes nothing, when the session list cannot be
// read; an error wrapping ErrNoLoginService means there is no logind. The
// answer is complete only when every line of the list was read, the list was
// within maxLogindSessions, every listed session was answered and parsed
// within logindAnswerBudget, and
// every qualifying owner resolved to an accepted account name whose reverse
// lookup answered (an owner whose name answers with another uid is refused
// but leaves the answer complete). A malformed
// list or session answer makes the whole answer add nobody. A session whose
// query failed (it may have ended between the two calls) only makes the
// answer incomplete; the others are still used to add. A session refused only
// for its service is reported in UnlistedServices and leaves the answer
// complete: logind answered, and the session does not qualify.
func ResolveLogindSessionUsers(sys LogindSessionSystem, services []string) (GraphicalSessionUsers, error) {
	out, err := sys.ListSessions()
	if err != nil {
		return GraphicalSessionUsers{}, fmt.Errorf("read logind sessions: %w", err)
	}
	res := GraphicalSessionUsers{UIDs: map[string]int{}, Complete: true}
	listed, ok := parseLogindSessionList(out)
	if !ok {
		return GraphicalSessionUsers{UIDs: map[string]int{}}, nil
	}
	if len(listed) > maxLogindSessions {
		listed = listed[:maxLogindSessions]
		res.Complete = false
	}
	listedService := map[string]bool{}
	for _, svc := range services {
		if _, refused := RefusedGraphicalLoginService(svc); !refused {
			listedService[svc] = true
		}
	}
	unlisted := map[UnlistedLoginService]bool{}
	qualify := map[int]bool{}
	answers := queryLogindSessions(sys, listed)
	for i, l := range listed {
		a := answers[i]
		if !a.queried || a.err != nil {
			res.Complete = false
			continue
		}
		s, err := parseLogindSession(a.props, l)
		if err != nil {
			return GraphicalSessionUsers{UIDs: map[string]int{}}, nil
		}
		if !s.graphicalApartFromService() {
			continue
		}
		if !listedService[s.service] {
			u := UnlistedLoginService{UID: s.uid, Service: s.service}
			if !unlisted[u] {
				unlisted[u] = true
				res.UnlistedServices = append(res.UnlistedServices, u)
			}
			continue
		}
		qualify[s.uid] = true
	}
	uids := make([]int, 0, len(qualify))
	for uid := range qualify {
		uids = append(uids, uid)
	}
	sort.Ints(uids)
	for _, uid := range uids {
		name, err := sys.UsernameForUID(uid)
		if err != nil {
			res.Complete = false
			res.Refused = append(res.Refused, RefusedSessionOwner{UID: uid, Reason: "the account name could not be looked up"})
			continue
		}
		if problem := linuxAccountNameProblem(name); problem != "" {
			res.Complete = false
			res.Refused = append(res.Refused, RefusedSessionOwner{UID: uid, Reason: "the account name " + problem})
			continue
		}
		// The group is edited by name: the name must resolve back to this
		// uid, or it would put another account in the group (two account
		// sources answering for the same name). A lookup that fails or finds
		// nothing makes the answer incomplete. One that answers with another
		// uid is a confirmed answer and leaves it complete, so a recorded
		// grant under that name (which the other account would now hold) can
		// still be revoked (keepRecorded sees the other uid).
		back, found, err := sys.UIDForUsername(name)
		if err != nil || !found {
			res.Complete = false
			res.Refused = append(res.Refused, RefusedSessionOwner{UID: uid, Reason: "the account name could not be resolved back to a uid"})
			continue
		}
		if back != uid {
			res.Refused = append(res.Refused, RefusedSessionOwner{UID: uid, Reason: "the account name resolves to another uid"})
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

// logindQueryAnswer is one session query of queryLogindSessions.
type logindQueryAnswer struct {
	// queried is false when the query never started: the answer's time
	// budget was spent first.
	queried bool
	props   string
	err     error
}

// queryLogindSessions queries every listed session, logindQueryWorkers at a
// time, and returns the answers in list order. No query starts once
// logindAnswerBudget has passed since the first; those sessions come back
// not queried. A query already running is bounded by its own timeout. The
// queries start at logindScanStart and wrap around, and the next answer
// starts after the last session this one queried, so when the budget runs
// out before the list does, later passes reach the sessions listed last.
func queryLogindSessions(sys LogindSessionSystem, listed []listedSession) []logindQueryAnswer {
	answers := make([]logindQueryAnswer, len(listed))
	if len(listed) == 0 {
		return answers
	}
	n := len(listed)
	start := int(logindScanStart.Load() % uint64(n))
	started := logindNow()
	jobs := make(chan int)
	var wg sync.WaitGroup
	for range min(logindQueryWorkers, len(listed)) {
		wg.Go(func() {
			for i := range jobs {
				props, err := sys.ShowSession(listed[i].id)
				answers[i] = logindQueryAnswer{queried: true, props: props, err: err}
			}
		})
	}
	dispatched := 0
dispatch:
	for ; dispatched < n; dispatched++ {
		left := logindAnswerBudget - logindNow().Sub(started)
		if left <= 0 {
			break
		}
		budget := time.NewTimer(left)
		select {
		case jobs <- (start + dispatched) % n:
			budget.Stop()
		case <-budget.C:
			break dispatch
		}
	}
	close(jobs)
	wg.Wait()
	logindScanStart.Store(uint64((start + dispatched) % n))
	return answers
}

// logindAuthority is the sessionAuthority for Linux.
//
// A recorded account stays in the group after its graphical sessions end, for
// as long as the account exists. A Linux login's groups are fixed when the
// login starts, before the agent can see it, so an account the agent removed
// at logout would be missing from the group at the start of every later
// login, and its desktop helper would never reach the agent. Keeping it costs
// nothing the rule is there to prevent: only an account that once had a
// graphical login session is ever recorded, so a login that is not one (SSH,
// a text console, a scheduled job) still never brings an account into the
// group.
type logindAuthority struct {
	sys      LogindSessionSystem
	services []string
}

func (a logindAuthority) graphicalSessionUsers() (GraphicalSessionUsers, error) {
	return ResolveLogindSessionUsers(a.sys, a.services)
}

// IPCGroupAccountGoneConfirmInterval is the least time between the first and
// the confirming "no such account" answer before a recorded Linux account is
// removed. getent answers "not found" both when an account was deleted and
// when a directory source (sssd, LDAP, winbind) is unreachable and has no
// cached entry, so the two cannot be told apart; a directory outage shorter
// than this, with any answer in between that finds the account, removes no
// one.
const IPCGroupAccountGoneConfirmInterval = 24 * time.Hour

// keepRecorded keeps every account that still exists under the uid the record
// keeps for it (or under any uid, when the record keeps none):
//
//   - a lookup that fails, times out or answers for another name keeps it;
//   - the account database's answer that there is no such account lets a
//     removal go ahead once a second such answer, at least
//     IPCGroupAccountGoneConfirmInterval later, agrees with no answer in
//     between that found it;
//   - an account found under another uid than the recorded one is a
//     different account that took the name: it is not kept on the strength
//     of the record, and is removed once a second answer at least
//     confirm.MinInterval later agrees. It is added again only if it has a
//     graphical session itself.
func (a logindAuthority) keepRecorded(name string, recordedUID int) (bool, time.Duration) {
	uid, found, err := a.sys.UIDForUsername(name)
	switch {
	case err != nil:
		return true, 0
	case !found:
		return false, IPCGroupAccountGoneConfirmInterval
	case recordedUID != uidUnknown && uid != recordedUID:
		return false, 0
	}
	return true, 0
}

// ReconcileLinuxIPCGroupMembers brings the breeze group in line with the Linux
// rule (with services the graphical login services) through the reconcile
// ReconcileIPCGroupMembers uses on macOS: owners of
// a graphical user session are added at once and recorded (with their uid
// when record is an accountUIDRecord), and an account the record does not
// name is never removed. Unlike macOS, a recorded account is not removed when
// its graphical sessions end: it is removed only when the account no longer
// exists, or its name now belongs to another uid (see
// logindAuthority.keepRecorded), confirmed by two complete answers.
//
// On Linux a process's groups are fixed when its login starts, so an addition
// takes effect at the account's next login; processes already running keep
// the groups they started with.
func ReconcileLinuxIPCGroupMembers(sys LogindSessionSystem, services []string, group IPCGroupMembers, record AddedMemberRecord, confirm *RemovalConfirmation) (IPCGroupReconcileResult, error) {
	return reconcileIPCGroupMembers(logindAuthority{sys: sys, services: services}, group, record, confirm)
}

// etcGroupMembers reads breeze group membership from /etc/group and edits it
// with gpasswd. Every edit is verified by reading the group file again.
type etcGroupMembers struct {
	group         string
	readGroupFile func() (string, error)
	// gpasswd runs gpasswd with args, each passed as one argument.
	gpasswd func(args []string) (string, error)
}

func (g etcGroupMembers) members() ([]string, error) {
	content, err := g.readGroupFile()
	if err != nil {
		return nil, err
	}
	return parseEtcGroupMembers(content, g.group)
}

func (g etcGroupMembers) IsMember(username string) (bool, error) {
	if p := linuxAccountNameProblem(username); p != "" {
		return false, fmt.Errorf("username %q %s", username, p)
	}
	m, err := g.members()
	if err != nil {
		return false, err
	}
	return slices.Contains(m, username), nil
}

func (g etcGroupMembers) Add(username string) (IPCGroupAddResult, error) {
	if p := linuxAccountNameProblem(username); p != "" {
		return IPCGroupAddResult{}, fmt.Errorf("add %q group member: username %q %s", g.group, username, p)
	}
	m, err := g.members()
	if err != nil {
		return IPCGroupAddResult{}, err
	}
	if slices.Contains(m, username) {
		return IPCGroupAddResult{}, nil
	}
	if out, err := g.gpasswd([]string{"-a", username, g.group}); err != nil {
		return IPCGroupAddResult{}, fmt.Errorf("gpasswd -a: %w: %s", err, strings.TrimSpace(out))
	}
	m, err = g.members()
	if err != nil {
		return IPCGroupAddResult{}, fmt.Errorf("verify %q group membership for %q: %w", g.group, username, err)
	}
	if !slices.Contains(m, username) {
		return IPCGroupAddResult{}, fmt.Errorf("gpasswd reported success but %q is not in group %q", username, g.group)
	}
	return IPCGroupAddResult{Added: true}, nil
}

func (g etcGroupMembers) Remove(username string) error {
	if p := linuxAccountNameProblem(username); p != "" {
		return fmt.Errorf("remove %q group member: username %q %s", g.group, username, p)
	}
	if out, err := g.gpasswd([]string{"-d", username, g.group}); err != nil {
		return fmt.Errorf("gpasswd -d: %w: %s", err, strings.TrimSpace(out))
	}
	m, err := g.members()
	if err != nil {
		return fmt.Errorf("verify %q group membership for %q: %w", g.group, username, err)
	}
	if slices.Contains(m, username) {
		return fmt.Errorf("gpasswd reported success but %q is still in group %q", username, g.group)
	}
	return nil
}

// parseEtcGroupMembers returns the member list of group in /etc/group
// content. A group that is missing or listed more than once is an error.
func parseEtcGroupMembers(content, group string) ([]string, error) {
	var found []string
	count := 0
	for line := range strings.SplitSeq(content, "\n") {
		f := strings.Split(line, ":")
		if len(f) < 4 || f[0] != group {
			continue
		}
		count++
		found = nil
		for m := range strings.SplitSeq(f[3], ",") {
			if m = trimASCIISpace(m); m != "" {
				found = append(found, m)
			}
		}
	}
	switch count {
	case 0:
		return nil, fmt.Errorf("group %q not found in the group file", group)
	case 1:
		return found, nil
	default:
		return nil, fmt.Errorf("group %q is listed %d times in the group file", group, count)
	}
}
