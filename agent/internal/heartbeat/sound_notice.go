package heartbeat

import (
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/promptcatalog"
	"github.com/breeze-rmm/agent/internal/prompthost"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// The on-screen notice says when a viewer can hear this computer. It is about
// the device: while one viewer has the sound on, the notice of every session
// names it.
//
// Like the Quick Support indicator this works from the fact, not from events:
// refreshSoundNotice compares what each notice says with what is true now, so
// calls in any order end in the right text. Notices are only relabelled here,
// never shown for the first time.

// openIndicator is a session indicator shown through the prompt host.
type openIndicator struct {
	localize func(promptcatalog.Locale) (prompthost.Localized, error)
	title    string // the title as last sent (en)
}

// soundIndicators are the open indicators by prompt id.
type soundIndicators struct {
	mu   sync.Mutex
	open map[string]*openIndicator
	// retrying: a retry of a relabel that failed is running.
	retrying bool
}

func (i *soundIndicators) add(p prompthost.Prompt) {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.open == nil {
		i.open = make(map[string]*openIndicator)
	}
	i.open[p.ID] = &openIndicator{localize: p.Localize, title: p.Show.Copy.Title}
}

func (i *soundIndicators) remove(id string) {
	i.mu.Lock()
	defer i.mu.Unlock()
	delete(i.open, id)
}

// refreshSoundNotice makes every notice on the screen say what is true now. A
// notice that could not be updated is tried again on the schedule of the
// banner hides, and by the banner sweep after that.
func (h *Heartbeat) refreshSoundNotice() {
	if h.relabelNotices() {
		return
	}
	i := &h.indicators
	i.mu.Lock()
	running := i.retrying
	i.retrying = true
	i.mu.Unlock()
	if running {
		return
	}
	defer func() {
		i.mu.Lock()
		i.retrying = false
		i.mu.Unlock()
	}()
	delays := h.bannerHideRetryDelays
	if delays == nil {
		delays = defaultBannerHideRetryDelays
	}
	start := time.Now()
	for _, d := range delays {
		timer := time.NewTimer(time.Until(start.Add(d)))
		select {
		case <-timer.C:
		case <-h.stopChan:
			timer.Stop()
			return
		}
		if h.relabelNotices() {
			return
		}
	}
	log.Warn("the on-screen session notice could not be updated; the banner sweep tries again")
}

// relabelNotices reports whether every notice says what is true now.
func (h *Heartbeat) relabelNotices() bool {
	banners := h.relabelBanners()
	return h.relabelIndicators() && banners
}

// relabelBanners sends banner_show again, with the original start time, when
// what a banner says is not true any more. All of them, oldest first: Breeze
// Assist draws one window for every session, and the newest must stay in it.
func (h *Heartbeat) relabelBanners() bool {
	b := &h.banners
	b.mu.Lock()
	defer b.mu.Unlock()
	hearing := h.sound.anyOn()
	ids := make([]string, 0, len(b.shown))
	stale := false
	for id, rec := range b.shown {
		if rec.label == "" && !hearing {
			continue // its show failed; there is no text to correct
		}
		ids = append(ids, id)
		stale = stale || rec.label != bannerLabel(rec.prompt, hearing)
	}
	if !stale {
		return true
	}
	slices.SortFunc(ids, func(x, y string) int { return b.shown[x].order - b.shown[y].order })
	ok := true
	for _, id := range ids {
		rec := b.shown[id]
		// The helper that draws the pill, as long as it is there: another one
		// would draw a second pill.
		session := rec.helper
		if session == nil || session.IsClosed() {
			session = h.bannerUISession(rec.target)
		}
		ok = h.sendBannerLabelLocked(id, rec, session, hearing) && ok
	}
	return ok
}

// relabelIndicators does the same for the pills of the prompt host.
func (h *Heartbeat) relabelIndicators() bool {
	if h.promptHost == nil {
		return true
	}
	i := &h.indicators
	i.mu.Lock()
	defer i.mu.Unlock()
	ok := true
	for id, ind := range i.open {
		l, err := ind.localize(promptcatalog.LocaleEN)
		if err == nil && l.Copy.Title == ind.title {
			continue
		}
		if err == nil {
			err = h.promptHost.Update(id, prompthost.Patch{Copy: &l.Copy, Relocalize: true})
		}
		switch {
		case err == nil:
			ind.title = l.Copy.Title
		case errors.Is(err, prompthost.ErrUnknownPrompt):
			// Closed, or not taken yet by the host; showIndicator looks again
			// after its Show.
		default:
			log.Warn("session indicator not updated", "promptId", id, "error", err.Error())
			ok = false
		}
	}
	return ok
}

// sendBannerLabelLocked sends rec's banner_show to session with the text that is
// true now. Callers hold h.banners.mu.
func (h *Heartbeat) sendBannerLabelLocked(sessionID string, rec *shownBanner, session *sessionbroker.Session, hearing bool) bool {
	if session == nil {
		log.Warn("no consent-ui-capable helper for session banner", "sessionId", sessionID)
		return false
	}
	label := bannerLabel(rec.prompt, hearing)
	req := ipc.BannerShowRequest{SessionID: sessionID, Label: label, StartedAtUnixMs: rec.startedAtMs}
	if err := session.SendNotify("banner-show-"+sessionID, ipc.TypeBannerShow, req); err != nil {
		log.Warn("failed to send banner show", "sessionId", sessionID, "error", err.Error())
		return false
	}
	rec.label, rec.helper = label, session
	return true
}
