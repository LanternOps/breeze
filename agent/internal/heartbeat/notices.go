package heartbeat

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"strconv"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/macperm"
	"github.com/breeze-rmm/agent/internal/procspawn"
	"github.com/breeze-rmm/agent/internal/prompthost"
	"github.com/breeze-rmm/agent/internal/promptidentity"
	"github.com/breeze-rmm/agent/internal/promptkinds"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// notice.info call sites (#10190 W04, plan Task 4.1).
//
// The safe-mode reboot warning, the remote-session-ended notice and the
// macOS permission notice go through the prompt host only when all three
// switches are on for a session (compatibility order step 2): this build
// constructs notice.info (promptkinds.Register), the session's renderer
// advertised notice.info@1 at its live authentication, and the server lists
// it in promptHost.enabledKinds. When no session qualifies, the call site
// makes exactly today's call; when some do, the host draws the card there
// and sends the others today's toast, one session at a time.

// openSettingsTimeout bounds the open_settings action (it runs while the
// host serialises decisions).
const openSettingsTimeout = 15 * time.Second

// permissionNoticeResendAfter is how long an unanswered permission notice
// stays open on a renderer with no list (the native helper's dialog gives
// up after 60 s, and a decision can take it down) before the next status
// report shows it again (#12794 review). Without it the person has no Open
// Settings and cannot grant Full Disk Access; the legacy helper reminded at
// every hourly check, this is gentler.
const permissionNoticeResendAfter = 4 * time.Hour

// noticeSlots remembers one open notice per owner: the macOS permission
// notice (a change in the missing set replaces it, a grant withdraws it, an
// unanswered one comes back) and the latest remote-session ended notice.
type noticeSlots struct {
	mu  sync.Mutex
	ids map[string]noticeSlot // owner key -> the open notice
}

type noticeSlot struct {
	id      string
	shownAt time.Time
}

func (s *noticeSlots) swap(owner, id string, at time.Time) (prev string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ids == nil {
		s.ids = map[string]noticeSlot{}
	}
	prev = s.ids[owner].id
	if id == "" {
		delete(s.ids, owner)
	} else {
		s.ids[owner] = noticeSlot{id: id, shownAt: at}
	}
	return prev
}

func (s *noticeSlots) get(owner string) (noticeSlot, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.ids[owner]
	return e, ok
}

// heldByAnother reports whether an owner other than this one remembers id as
// its open notice.
func (s *noticeSlots) heldByAnother(owner, id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for key, e := range s.ids {
		if key != owner && e.id == id {
			return true
		}
	}
	return false
}

// tccNoticeResendable: the notice's placement has no list for it to come
// back from. Only Breeze Assist keeps it findable (its list, with Open
// Settings); the native helper and the legacy reminder do not.
func tccNoticeResendable(info prompthost.PlacementInfo) bool {
	return info.Path != prompthost.PathPrompt || info.Role != ipc.HelperRoleAssist
}

// tccNoticeDue reports whether the open permission notice id for s's user
// should be shown again: it has been open, unanswered, for
// permissionNoticeResendAfter on a renderer with no list. A notice this
// heartbeat did not show (the agent restarted) starts its interval now.
func (h *Heartbeat) tccNoticeDue(s *sessionbroker.Session, id string) bool {
	host := h.promptHost
	if host == nil {
		return false
	}
	owner := noticeOwner(s)
	now := host.Now()
	e, ok := h.tccNotices.get(owner.Key())
	if !ok || e.id != id {
		h.tccNotices.swap(owner.Key(), id, now)
		return false
	}
	if info, placed := host.PlacementOf(id, owner); placed && !tccNoticeResendable(info) {
		return false
	}
	return now.Sub(e.shownAt) >= permissionNoticeResendAfter
}

// notices builds notice.info prompts whose legacy calls go through this
// heartbeat's broker.
func (h *Heartbeat) notices() promptkinds.Notices {
	return promptkinds.Notices{Notify: h.notifyOwner, OpenSettings: h.openMacSettings}
}

// noticeOwner is the prompt-host owner a helper session draws for.
func noticeOwner(s *sessionbroker.Session) prompthost.Owner {
	return prompthost.RendererFromSession(s, messageOwnerGOOS).Owner
}

// noticeOwnersOf returns one owner per session (deduplicated by owner key).
func noticeOwnersOf(sessions []*sessionbroker.Session) []prompthost.Owner {
	seen := map[string]bool{}
	var out []prompthost.Owner
	for _, s := range sessions {
		o := noticeOwner(s)
		if seen[o.Key()] {
			continue
		}
		seen[o.Key()] = true
		out = append(out, o)
	}
	return out
}

// notifyOwner sends a legacy notify toast to the notify target serving o
// (the per-session half of a notice whose other sessions took the card).
func (h *Heartbeat) notifyOwner(o prompthost.Owner, req ipc.NotifyRequest) error {
	if h.sessionBroker == nil {
		return errors.New("no session broker")
	}
	for _, s := range h.sessionBroker.NotifyTargetsExcept("") {
		if noticeOwner(s).Key() == o.Key() {
			return s.SendNotification("notice-legacy-"+randomNotifyID(), req)
		}
	}
	return fmt.Errorf("no notify-capable helper for %s", o.Key())
}

// openMacSettingsCmd opens a System Settings URL in a macOS user's GUI
// session from the root agent: launchctl asuser joins the user's bootstrap
// namespace and sudo -u runs open as that user, so LaunchServices opens the
// pane on their desktop. A var so tests never run it.
var openMacSettingsCmd = func(ctx context.Context, uid int, url string) error {
	if runtime.GOOS != "darwin" {
		return errors.New("opening System Settings is supported only on macOS")
	}
	u := strconv.Itoa(uid)
	out, err := procspawn.CommandContext(ctx, "/bin/launchctl", "asuser", u, "/usr/bin/sudo", "-u", "#"+u, "/usr/bin/open", url).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%w: %s", err, truncateForLog(string(out), 200))
	}
	return nil
}

// openMacSettings is the permission notice's open_settings action. The pane
// comes from a fixed allowlist (promptkinds.SettingsURL), never from a
// renderer.
func (h *Heartbeat) openMacSettings(o prompthost.Owner, permission string) error {
	if o.UID <= 0 {
		return errors.New("the notice has no macOS user to open System Settings for")
	}
	url, err := promptkinds.SettingsURL(permission)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), openSettingsTimeout)
	defer cancel()
	return openMacSettingsCmd(ctx, o.UID, url)
}

func truncateForLog(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}

// stampIdentity pins the MSP identity in force on a prompt (identityRef):
// its list entries carry the scope, and a later scope change closes it.
func stampIdentity(p *prompthost.Prompt, id promptidentity.Identity, ok bool) {
	if !ok || id.ScopeID == "" {
		return
	}
	ref := &ipc.PromptIdentityRef{ScopeID: id.ScopeID}
	if id.Logo != nil {
		ref.LogoSha256 = id.Logo.Sha256
	}
	p.Show.IdentityRef = ref
}

// showNotice routes a notice: when no owner can take the prompt path it
// makes exactly today's call (legacyAll); otherwise the host shows it, and
// the host's per-owner Legacy covers the owners that cannot.
func (h *Heartbeat) showNotice(p prompthost.Prompt, owners []prompthost.Owner, legacyAll func()) {
	host := h.promptHost
	if host == nil || len(owners) == 0 {
		legacyAll()
		return
	}
	any := false
	for _, o := range owners {
		if host.PromptPathAvailable(p.Kind.Name, p.Kind.Version, o) {
			any = true
			break
		}
	}
	if !any {
		legacyAll()
		return
	}
	p.Owners = owners
	// Stamp and show with no scope change in progress: a notice shown while
	// a change is taking down the old scope's prompts would otherwise be
	// created under that scope after its purge.
	if err := h.showStamped(&p); err != nil {
		if errors.Is(err, prompthost.ErrTombstoned) {
			// Acknowledged (or, for a one-off notice, closed) within the
			// last 24 h: the person has seen it, and it stays in the list.
			log.Info("notice not shown again: it was acknowledged or closed within the last 24 hours", "promptId", p.ID)
			return
		}
		log.Warn("notice not shown through the prompt host; sending today's notice", "promptId", p.ID, "error", err.Error())
		legacyAll()
	}
}

// notifySafeModeReboot warns every signed-in session of a safe-mode reboot
// delayMinutes from now (already parsed and clamped by
// tools.ShutdownDelayMinutes). Legacy: today's broadcast.
func (h *Heartbeat) notifySafeModeReboot(delayMinutes int) {
	if h.sessionBroker == nil {
		return
	}
	legacy := func() {
		h.sessionBroker.BroadcastNotification("Safe Mode Reboot", safeModeRebootNotice(delayMinutes), "critical")
	}
	delay := time.Duration(delayMinutes) * time.Minute
	p := h.notices().SafeModeRebootNotice(delay, time.Now().Add(delay))
	h.showNotice(p, noticeOwnersOf(h.sessionBroker.NotifyTargetsExcept("")), legacy)
}

// notifySessionEnded tells the person in targetWinSession that a remote
// session ended. Legacy: today's "Remote session ended" notice.
func (h *Heartbeat) notifySessionEnded(sessionID string, prompt *ipc.DesktopPrompt, startedAt time.Time, targetWinSession string) {
	legacy := func() { h.sendSessionNotify("Remote session ended", targetWinSession) }
	if h.sessionBroker == nil {
		return
	}
	target := h.sessionNoticeTarget(targetWinSession)
	if target == nil {
		legacy() // logs that no helper can show it, as today
		return
	}
	var d time.Duration
	if !startedAt.IsZero() {
		d = time.Since(startedAt)
	}
	p := h.notices().RemoteSessionEndedNotice(sessionID, d, derefString(prompt.TechnicianName))
	owner := noticeOwner(target)
	// Back-to-back sessions must not stack their ended cards (#12829).
	if prev := h.endedNotices.swap(owner.Key(), p.ID, time.Time{}); prev != "" && prev != p.ID && h.promptHost != nil {
		if err := h.promptHost.Close(prev, ipc.PromptCloseSuperseded); err != nil && !errors.Is(err, prompthost.ErrUnknownPrompt) {
			log.Warn("superseded session-ended notice not closed", "promptId", prev, "error", err.Error())
		}
	}
	h.showNotice(p, []prompthost.Owner{owner}, legacy)
}

// tccNoticeLive is the TCC skew rule's gate: this build speaks
// notice.info@1 and the server enables it.
func (h *Heartbeat) tccNoticeLive() bool {
	host := h.promptHost
	return host != nil && host.KindLive(promptkinds.NoticeInfo.Name, promptkinds.NoticeInfo.Version)
}

// handleTCCNotice builds the macOS permission notice from a helper's
// tcc_status — only for a session the agent told, at its authentication,
// that it shows the notice (sessionbroker.AgentHandlesTCCNotice); every
// other helper reminds by itself. Like the helper's own message it names
// everything missing (#15070), once macOS's own dialogs have had their time
// (tccPermissionsToName); Full Disk Access counts as missing when either
// program lacks it (reportedTCCStatus).
// An open notice is not re-sent at every report, except one left unanswered
// for permissionNoticeResendAfter where it has no list to come back from;
// a new missing set replaces it; it is withdrawn when nothing is missing,
// here or by the next heartbeat (withdrawTCCNotice).
func (h *Heartbeat) handleTCCNotice(s *sessionbroker.Session, st ipc.TCCStatus) {
	if s == nil || !s.AgentHandlesTCCNotice() {
		return
	}
	h.tccNoticeMu.Lock()
	defer h.tccNoticeMu.Unlock()
	owner := noticeOwner(s)
	host := h.promptHost
	missing := macperm.Missing(*reportedTCCStatus(&st))
	if len(missing) == 0 {
		h.closeSettledTCCNotice(owner)
		return
	}
	now := time.Now()
	answered := false
	if host != nil {
		now = host.Now()
		answered = host.Decided(h.notices().MacPermissionNotice(missing).ID)
	}
	missing = h.tccPermissionsToName(owner.Key(), missing, now, answered)
	if len(missing) == 0 {
		return // only macOS's own dialogs, and they are still new
	}
	p := h.notices().MacPermissionNotice(missing)
	if host != nil {
		if host.IsOpen(p.ID) {
			if !h.tccNoticeDue(s, p.ID) {
				return // on screen, in Assist's list, or recently shown: not re-sent every report
			}
			// Open but long unanswered with no list to come back from: show
			// it again. Closed undecided it is not tombstoned (Reshowable),
			// so the same id is shown at once with a fresh present budget.
			log.Info("permission notice unanswered; showing it again", "promptId", p.ID, "owner", owner.Key())
			if err := host.Close(p.ID, ipc.PromptCloseSuperseded); err != nil && !errors.Is(err, prompthost.ErrUnknownPrompt) {
				log.Warn("permission notice not re-sent: closing the old copy failed", "promptId", p.ID, "error", err.Error())
				return
			}
		}
	}
	if prev := h.tccNotices.swap(owner.Key(), p.ID, now); prev != "" && prev != p.ID && host != nil {
		if err := host.Close(prev, ipc.PromptCloseSuperseded); err != nil && !errors.Is(err, prompthost.ErrUnknownPrompt) {
			log.Warn("superseded permission notice not closed", "promptId", prev, "error", err.Error())
		}
	}
	reminder := promptkinds.LegacyMacPermissionReminder(missing)
	legacy := func() {
		if err := s.SendNotification("tcc-reminder-"+randomNotifyID(), reminder); err != nil {
			log.Warn("permission reminder not sent", "sessionId", s.SessionID, "error", err.Error())
		}
	}
	h.showNotice(p, []prompthost.Owner{owner}, legacy)
}

// closeSettledTCCNotice withdraws owner's open permission notice, if any:
// nothing is missing any more. The caller holds tccNoticeMu.
func (h *Heartbeat) closeSettledTCCNotice(owner prompthost.Owner) {
	h.tccDialogsSince.clear(owner.Key())
	prev := h.tccNotices.swap(owner.Key(), "", time.Time{})
	if prev == "" || h.promptHost == nil {
		return
	}
	// The id is the missing set, so two people who miss the same permissions
	// share it, and it is on the screen of the first. Leave that one alone.
	if _, placed := h.promptHost.PlacementOf(prev, owner); !placed && h.tccNotices.heldByAnother(owner.Key(), prev) {
		return
	}
	if err := h.promptHost.Close(prev, ipc.PromptCloseWithdrawn); err != nil && !errors.Is(err, prompthost.ErrUnknownPrompt) {
		log.Warn("permission notice not withdrawn", "promptId", prev, "error", err.Error())
	}
}

// withdrawTCCNotice is the heartbeat's half: a helper that has everything
// reports hourly, so when the last grant is the agent's own Full Disk Access
// the heartbeat is the first to see that nothing is missing. It only ever
// withdraws, and only the notice of the person whose helper s is.
//
// A report being handled right now decides by itself, and the next heartbeat
// looks again. The status is read once more under the lock: a report may have
// arrived since the heartbeat read it.
func (h *Heartbeat) withdrawTCCNotice(s *sessionbroker.Session) {
	if !h.tccNoticeMu.TryLock() {
		return
	}
	defer h.tccNoticeMu.Unlock()
	st := reportedTCCStatus(s.GetTCCStatus())
	if st == nil || len(macperm.Missing(*st)) > 0 {
		return
	}
	h.closeSettledTCCNotice(noticeOwner(s))
}
