package workspaceindex

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"math/rand/v2"
	"net/http"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/fsnotify/fsnotify"

	"github.com/breeze-rmm/agent/internal/audit"
	"github.com/breeze-rmm/agent/internal/httputil"
	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/observability"
	"github.com/breeze-rmm/agent/internal/parked"
)

const moduleAbsentBackoff = 6 * time.Hour

// Back-off after crawl-config answers ErrUnavailable (#12713). Without it,
// every agent re-polls each minute for a feature that is off.
const (
	// Without Retry-After the wait is uniform in [min, max], so a fleet that
	// hit the same 503 does not come back in step.
	unavailableBackoffMin = 30 * time.Minute
	unavailableBackoffMax = 60 * time.Minute
	// A Retry-After is honoured within [floor, ceiling]. The floor is the
	// loop's normal one-minute tick, so a short hint never makes the agent
	// poll faster than it did before. The ceiling is moduleAbsentBackoff, so
	// a Retry-After never parks the poll longer than a 404 already does.
	unavailableRetryAfterFloor   = time.Minute
	unavailableRetryAfterCeiling = moduleAbsentBackoff

	// A run of consecutive ErrUnavailable answers stops running crawls and
	// watchers (#12727) once it is both unavailableStopAfterRefusals answers
	// long and unavailableStopGrace old (measured from its first answer). The
	// first refusal only backs off the poll, so a short proxy or deploy blip
	// does not tear indexing down.
	unavailableStopAfterRefusals = 2
	// unavailableStopGrace keeps the grace period time-based: a short
	// Retry-After (a proxy answering "60" during a deploy) brings the second
	// refusal a minute after the first, and a count alone would then stop
	// indexing within minutes. It must not exceed unavailableBackoffMin, so
	// with no Retry-After the second refusal is always old enough and stops.
	unavailableStopGrace = 30 * time.Minute
)

// indexingScopeSignature reduces the announced source set to a comparable
// string so the consent signal re-fires when the server changes WHAT is
// indexed, not only when it toggles indexing on. sources must already be
// ordered deterministically (by source ID).
//
// excludeGlobs is part of the signature: DROPPING an exclusion (e.g. removing
// `Finance/**`) widens what gets enumerated and uploaded just as surely as
// adding a source, and must re-announce. cadenceMinutes is deliberately NOT
// part of it — it changes how often the same scope is walked, not its extent.
func indexingScopeSignature(sources []SourceConfig) string {
	if len(sources) == 0 {
		return ""
	}
	parts := make([]string, 0, len(sources))
	for _, src := range sources {
		globs := slices.Clone(src.ExcludeGlobs)
		slices.Sort(globs)
		parts = append(parts, fmt.Sprintf("%s|%s|%s|%t|%s",
			src.ID, src.Kind, src.RootPath, src.Watch, strings.Join(globs, ",")))
	}
	return strings.Join(parts, ";")
}

// AuditLogger records device-audit events for privacy-significant module
// transitions. *audit.Logger satisfies it and is nil-receiver safe.
type AuditLogger interface {
	Log(eventType string, commandID string, details map[string]any)
}

// Deps contains orchestration dependencies and the timing seams used by tests.
type Deps struct {
	Client    *Client
	Log       *slog.Logger
	Enumerate func() []ProfileRoot
	DialSMB   func(context.Context, string, *Credential) (SourceFS, io.Closer, error)
	Now       func() time.Time

	// Audit, when set, receives a device-audit event each time server
	// configuration activates filesystem indexing on this device. Enablement
	// is server-driven (no local opt-in), so activation must at least leave a
	// prominent local log + tamper-evident audit trace (#2425).
	Audit AuditLogger

	// Parked is the holding-area state (#8318 D-1a): while it reads parked
	// the loop fetches nothing (the server refuses the device's workspace
	// routes). A refusal that parks the device is not counted as the server
	// being unavailable, and leaving the state clears the back-off and the
	// refusal run and fetches at once. Nil keeps the old behaviour.
	Parked *parked.State

	TickInterval  time.Duration
	WatchDebounce time.Duration
	WatchDirCap   int

	// Test seams (unexported). watchFlushC, when non-nil, replaces the wall-clock
	// debounce timer: a receive on it is the debounce firing. watchEventHandled,
	// when non-nil, is called after the watcher loop has processed each event.
	watchFlushC       <-chan time.Time
	watchEventHandled func(fsnotify.Event)
}

func (d Deps) withDefaults() Deps {
	if d.Log == nil {
		d.Log = logging.L("workspaceindex")
	}
	if d.DialSMB == nil {
		d.DialSMB = DialSMB
	}
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.TickInterval <= 0 {
		d.TickInterval = time.Minute
	}
	if d.WatchDebounce <= 0 {
		d.WatchDebounce = 5 * time.Second
	}
	if d.WatchDirCap <= 0 {
		d.WatchDirCap = 4096
	}
	return d
}

type crawlRequest struct {
	src    SourceConfig
	limits ConfigLimits
}

type crawlResult struct {
	sourceID string
	err      error
}

type activeCrawl struct {
	sourceID string
	cancel   context.CancelFunc
	// cancelled is set once the loop has cancelled this crawl. It still
	// occupies the single crawl slot until its result arrives, but it will
	// not finish its source, so a poll in the meantime must queue that
	// source again instead of treating it as already being crawled.
	cancelled bool
}

type watchRegistration struct {
	src  SourceConfig
	stop func()
}

// StartLoop starts the workspace-index scheduler and returns a channel closed
// after all crawls and watchers have torn down.
func StartLoop(ctx context.Context, deps Deps) <-chan struct{} {
	done := make(chan struct{})
	deps = deps.withDefaults()

	go func() {
		defer close(done)
		defer observability.Recoverer("workspaceindex.loop")

		ticker := time.NewTicker(deps.TickInterval)
		defer ticker.Stop()

		resultCh := make(chan crawlResult, 1)
		queue := make([]crawlRequest, 0)
		queued := make(map[string]bool)
		activeSources := make(map[string]SourceConfig)
		watchers := make(map[string]watchRegistration)
		var running *activeCrawl
		var nextFetch time.Time
		// lastUnavailableStatus is the status of the previous fetch when it
		// was ErrUnavailable, else 0; it keeps repeat back-off logs quiet.
		lastUnavailableStatus := 0
		// unavailableRefusals counts consecutive ErrUnavailable fetches and
		// unavailableSince is when the first of them came; any other outcome
		// resets both.
		unavailableRefusals := 0
		var unavailableSince time.Time
		resetUnavailable := func() {
			lastUnavailableStatus = 0
			unavailableRefusals = 0
			unavailableSince = time.Time{}
		}
		// wasParked: the last fetch attempt found the device parked (#8318
		// D-1a). The first attempt after it is not parked starts clean.
		wasParked := false
		// auditedScope is the signature of the source set last announced by the
		// consent signal (prominent log + device-audit event, #2425). Tracking
		// the SCOPE rather than a mere on/off bool means a server that widens
		// indexing while it is already active — adding an SMB share, repointing
		// a rootPath — re-announces instead of riding the first activation's
		// trace silently. Empty means indexing is not active.
		auditedScope := ""

		markIndexingInactive := func(reason string) {
			if auditedScope == "" {
				return
			}
			auditedScope = ""
			// Deactivation is half of the "when was this device indexed?"
			// question, so it ships (Warn: the log shipper's MinLevel) and
			// leaves its own audit entry — an activation trace with no
			// closing bracket cannot bound the indexing window (#2425).
			deps.Log.Warn("workspace indexing DEACTIVATED", "reason", reason)
			if deps.Audit != nil {
				deps.Audit.Log(audit.EventWorkspaceIndexDeactivated, "", map[string]any{
					"reason": reason,
				})
			}
		}
		markIndexingActive := func(sources map[string]SourceConfig) {
			ordered := make([]SourceConfig, 0, len(sources))
			for _, id := range slices.Sorted(maps.Keys(sources)) {
				ordered = append(ordered, sources[id])
			}
			scope := indexingScopeSignature(ordered)
			if scope == auditedScope {
				return
			}
			summaries := make([]map[string]any, 0, len(ordered))
			ids := make([]string, 0, len(ordered))
			for _, src := range ordered {
				summaries = append(summaries, map[string]any{
					"id":             src.ID,
					"kind":           src.Kind,
					"rootPath":       src.RootPath,
					"cadenceMinutes": src.CadenceMinutes,
					"watch":          src.Watch,
					"excludeGlobs":   src.ExcludeGlobs,
				})
				ids = append(ids, src.ID)
			}
			widened := auditedScope != ""
			auditedScope = scope

			// Enablement is a pure server-side flip with no local opt-in, so
			// activation must be loud: Warn reaches the shipped agent logs and
			// the audit entry leaves a local tamper-evident trace (#2425).
			message := "workspace indexing ACTIVATED by server configuration — filesystem metadata will be enumerated and uploaded"
			if widened {
				message = "workspace indexing SCOPE CHANGED by server configuration — a different set of filesystem locations will be enumerated and uploaded"
			}
			deps.Log.Warn(message, "sourceCount", len(sources), "sourceIds", ids)
			if deps.Audit != nil {
				deps.Audit.Log(audit.EventWorkspaceIndexActivated, "", map[string]any{
					"sources":     summaries,
					"scopeChange": widened,
				})
			}
		}

		cancelRunning := func() {
			if running != nil {
				running.cancel()
				running.cancelled = true
			}
		}
		stopWatches := func() {
			for id, watcher := range watchers {
				watcher.stop()
				delete(watchers, id)
			}
		}
		cancelActivity := func() {
			cancelRunning()
			stopWatches()
			queue = queue[:0]
			clear(queued)
			clear(activeSources)
		}

		startNext := func() {
			if running != nil {
				return
			}
			for len(queue) > 0 {
				req := queue[0]
				queue = queue[1:]
				delete(queued, req.src.ID)
				if _, exists := activeSources[req.src.ID]; !exists {
					continue
				}

				crawlCtx, cancel := context.WithCancel(ctx)
				running = &activeCrawl{sourceID: req.src.ID, cancel: cancel}
				go func() {
					var crawlErr error
					defer func() { resultCh <- crawlResult{sourceID: req.src.ID, err: crawlErr} }()
					defer observability.Recoverer("workspaceindex.crawl")
					crawlErr = runCrawl(crawlCtx, deps, req.src, req.limits)
				}()
				return
			}
		}

		reconcile := func(config *CrawlConfig, now time.Time) {
			if !config.Enabled {
				markIndexingInactive("disabled by server configuration")
				cancelActivity()
				return
			}

			desired := make(map[string]SourceConfig, len(config.Sources))
			for _, src := range config.Sources {
				if src.CadenceMinutes > 0 {
					desired[src.ID] = src
				}
			}
			if len(desired) > 0 {
				markIndexingActive(desired)
			} else {
				markIndexingInactive("no active sources")
			}

			if running != nil {
				if _, exists := desired[running.sourceID]; !exists {
					cancelRunning()
				}
			}

			filtered := queue[:0]
			for _, req := range queue {
				if src, exists := desired[req.src.ID]; exists {
					req.src = src
					req.limits = config.Limits
					filtered = append(filtered, req)
				} else {
					delete(queued, req.src.ID)
				}
			}
			queue = filtered

			for id, watcher := range watchers {
				src, exists := desired[id]
				if !exists || src.Kind != "local_profile" || !src.Watch || !reflect.DeepEqual(src, watcher.src) {
					watcher.stop()
					delete(watchers, id)
				}
			}
			for id, src := range desired {
				if src.Kind == "local_profile" && src.Watch {
					if _, exists := watchers[id]; !exists {
						watchers[id] = watchRegistration{src: src, stop: startWatch(ctx, deps, src)}
					}
				}
			}

			activeSources = desired
			for _, src := range config.Sources {
				if _, active := desired[src.ID]; !active || !isSourceDue(now, src) {
					continue
				}
				if queued[src.ID] || (running != nil && running.sourceID == src.ID && !running.cancelled) {
					continue
				}
				queue = append(queue, crawlRequest{src: src, limits: config.Limits})
				queued[src.ID] = true
			}
			startNext()
		}

		fetch := func() {
			if deps.Parked.Parked() {
				wasParked = true
				return
			}
			if wasParked {
				// Assigned. Refusals and back-off left from before or
				// during the parked spell say nothing about the assigned
				// device: start clean and fetch now. Done here, once, so a
				// tick and the parked-state wake cannot both fetch.
				wasParked = false
				resetUnavailable()
				nextFetch = time.Time{}
			}
			now := deps.Now()
			if !nextFetch.IsZero() && now.Before(nextFetch) {
				return
			}
			// Taken before the request: a parked transition during it
			// closes this channel, even one that is already over by the
			// time the answer is read (parked by the refusal, then assigned).
			parkedDuringFetch := deps.Parked.Changed()
			config, err := deps.Client.FetchConfig(ctx)
			if err != nil && (deps.Parked.Parked() || isClosed(parkedDuringFetch)) {
				// #8318 D-1a: the refusal parked the device (the client's
				// transport notes it), or a beat did meanwhile. That is not
				// the server being unavailable: count nothing and set no
				// back-off. The next attempt after the device is assigned
				// starts clean and fetches at once.
				wasParked = true
				return
			}
			if !errors.Is(err, ErrUnavailable) {
				resetUnavailable()
			}
			if err != nil {
				if errors.Is(err, ErrModuleAbsent) {
					markIndexingInactive("workspace module absent on server")
					cancelActivity()
					nextFetch = now.Add(moduleAbsentBackoff)
					return
				}
				if errors.Is(err, ErrUnavailable) {
					// The first refusal only slows the config poll: a 503 may
					// be a brief proxy blip, and a crawl that gets the same
					// answer fails on its own. A run of refusals that lasts
					// unavailableStopGrace stops crawls and watchers as a 404
					// does, and a later successful fetch starts them again
					// (#12727).
					var retryAfter time.Duration
					status := 0
					if httpErr, ok := errors.AsType[*HTTPError](err); ok {
						retryAfter, status = httpErr.RetryAfter, httpErr.StatusCode
					}
					wait := unavailableBackoff(retryAfter)
					// Warn (which ships) on entering the state or a change of
					// status; repeats of the same answer stay local at Debug.
					logAt := deps.Log.Debug
					if status != lastUnavailableStatus {
						logAt = deps.Log.Warn
					}
					lastUnavailableStatus = status
					logAt("workspace index unavailable; backing off config poll",
						"status", status, "retryAfterHint", retryAfter, "retryIn", wait, "err", err)
					unavailableRefusals++
					if unavailableSince.IsZero() {
						unavailableSince = now
					}
					if unavailableRefusals >= unavailableStopAfterRefusals &&
						now.Sub(unavailableSince) >= unavailableStopGrace {
						markIndexingInactive(fmt.Sprintf("workspace index unavailable on server (HTTP %d)", status))
						cancelActivity()
					}
					nextFetch = now.Add(wait)
					return
				}
				deps.Log.Warn("fetch workspace index config", "err", err)
				nextFetch = now.Add(deps.TickInterval)
				return
			}
			reconcile(config, now)
			nextFetch = now.Add(jitterPollInterval(config.PollIntervalSeconds))
		}

		if deps.Client == nil {
			deps.Log.Error("workspace index loop requires a client")
			return
		}
		// Taken before the first Parked read, so a transition in between is
		// not missed (see parked.State.Changed). Nil (no state) never fires.
		parkedChanged := deps.Parked.Changed()
		fetch()
		for {
			select {
			case <-parkedChanged:
				parkedChanged = deps.Parked.Changed()
				// Assigned (#8318 D-1a): fetch now, not on the next tick.
				// fetch starts clean after a parked spell, and does nothing
				// if a tick already did.
				fetch()
			case <-ctx.Done():
				cancelActivity()
				if running != nil {
					<-resultCh
				}
				return
			case result := <-resultCh:
				if running != nil && running.sourceID == result.sourceID {
					running.cancel()
					running = nil
				}
				if result.err != nil && ctx.Err() == nil {
					deps.Log.Warn("workspace index crawl failed", "sourceId", result.sourceID, "err", result.err)
				}
				startNext()
			case <-ticker.C:
				fetch()
			}
		}
	}()
	return done
}

// isClosed reports whether ch is closed. A nil channel (no parked state)
// never is.
func isClosed(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

func isSourceDue(now time.Time, src SourceConfig) bool {
	if src.CadenceMinutes <= 0 {
		return false
	}
	if src.LastCompleteRunAt == nil {
		return true
	}
	return now.Sub(*src.LastCompleteRunAt) >= time.Duration(src.CadenceMinutes)*time.Minute
}

// unavailableBackoff returns how long to wait after an ErrUnavailable
// crawl-config answer. retryAfter is the server's hint (0 when absent). With a
// hint the wait is the hint clamped to [floor, ceiling] plus up to 10% jitter,
// never past the ceiling and never earlier than the server asked; without one
// it is uniform in [unavailableBackoffMin, unavailableBackoffMax].
func unavailableBackoff(retryAfter time.Duration) time.Duration {
	if retryAfter <= 0 {
		span := unavailableBackoffMax - unavailableBackoffMin
		return unavailableBackoffMin + time.Duration(rand.Int64N(int64(span)+1))
	}
	base := min(max(retryAfter, unavailableRetryAfterFloor), unavailableRetryAfterCeiling)
	jitter := time.Duration(rand.Int64N(int64(base/10) + 1))
	return min(base+jitter, unavailableRetryAfterCeiling)
}

// isUnavailableStatus reports whether a crawl-config status is an
// ErrUnavailable answer (see ErrUnavailable).
func isUnavailableStatus(status int) bool {
	return status == http.StatusServiceUnavailable || status == http.StatusForbidden
}

// ConfigPollRetryAfter reads a crawl-config answer's Retry-After the way the
// client does (see parseConfigPollRetryAfter).
func ConfigPollRetryAfter(header http.Header) time.Duration {
	return parseConfigPollRetryAfter(header, time.Now())
}

// parseConfigPollRetryAfter returns a non-2xx answer's Retry-After hint,
// capped at the back-off ceiling; 0 means no hint (absent, malformed, negative
// or a past date). "Retry-After: 0" is the shortest hint a server can send, so
// it reads as the floor (retry in a minute), the same as a one-second hint,
// and not as no hint, which would wait 30 to 60 minutes.
func parseConfigPollRetryAfter(header http.Header, now time.Time) time.Duration {
	if secs, err := strconv.Atoi(header.Get("Retry-After")); err == nil && secs == 0 {
		return unavailableRetryAfterFloor
	}
	return httputil.ParseRetryAfterCapped(header, now, unavailableRetryAfterCeiling)
}

// ConfigPollBackoff is how long the loop waits before its next crawl-config
// poll after an answer with the given status; retryAfter is the server's hint
// (0 when absent). ok is false when the status does not trigger a back-off (the
// caller keeps its normal cadence). The load simulator calls this so its
// polling cannot drift from the agent's.
func ConfigPollBackoff(status int, retryAfter time.Duration) (wait time.Duration, ok bool) {
	switch {
	case status == http.StatusNotFound:
		return moduleAbsentBackoff, true
	case isUnavailableStatus(status):
		return unavailableBackoff(retryAfter), true
	}
	return 0, false
}

func jitterPollInterval(seconds int) time.Duration {
	if seconds <= 0 {
		seconds = 60
	}
	base := time.Duration(seconds) * time.Second
	span := base / 10
	if span <= 0 {
		return base
	}
	return base - span + time.Duration(rand.Int64N(int64(2*span)+1))
}
