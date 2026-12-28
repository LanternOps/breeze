package storagesession

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/httputil"
)

// sessionControl is the control-plane side shared by read and write
// providers: the validated descriptor, the agent credential, the lease and
// its renewal, and the "session lost" state. Safe for concurrent use.
type sessionControl struct {
	budget  seedBudget
	base    context.Context
	cancel  context.CancelFunc
	done    chan struct{}
	closeMu sync.Once

	desc     *Descriptor
	creds    Credentials
	control  *http.Client
	now      func() time.Time
	canRenew bool

	lostMu  sync.Mutex
	lostErr error

	// leaseExpiresAt, the deadline and renewNotBefore are on the control
	// plane's clock; serverNow estimates it from the device clock and the
	// skew learned from control-plane answers.
	leaseMu        sync.Mutex
	leaseExpiresAt time.Time
	leaseDuration  time.Duration
	renewNotBefore time.Time
	// leaseDurationProvisional: leaseDuration was measured on the device
	// clock before any answer showed the skew; it is measured again once
	// one has.
	leaseDurationProvisional bool

	skewMu    sync.Mutex
	skew      time.Duration // device clock minus control-plane clock
	skewKnown bool

	// Client-side pacing of control-plane calls (see pace) and the
	// wall-clock time the session has spent waiting out rate limiting since
	// the control plane last admitted one of its calls (see throttleWait):
	// the union of the waits in this throttled stretch. Every wait charged
	// so far ends no later than throttleUntil.
	headNext        time.Time
	headRate        int
	paceMu          sync.Mutex
	paceInterval    time.Duration // 0 = unpaced
	paceAllowance   time.Duration
	paceTAT         time.Time
	throttleMu      sync.Mutex
	throttleStretch time.Duration
	throttleUntil   time.Time
}

const (
	// defaultControlCallsPerMinute / controlCallBurst pace this helper's
	// control-plane calls when the session advertises no controlRate: such a
	// control plane limits every request from a device (its agent's
	// heartbeats included) per source address, so the helper keeps well
	// inside that on its own and never sends more than this, whatever the
	// backup's size.
	defaultControlCallsPerMinute = 20
	controlCallBurst             = 10
	// throttleSessionBudget bounds one unbroken throttled stretch: the time
	// a session spends waiting out rate limiting with no call admitted in
	// between. Past it the session ends instead of spinning. A call the
	// control plane admits gives the budget back, so brief throttling that
	// clears never adds up over a long session (#13541).
	throttleSessionBudget = 15 * time.Minute
	// throttleMaxBackoff caps one rate-limit backoff step.
	throttleMaxBackoff = 60 * time.Second
)

// paceSleep waits d or until ctx is done. A seam for tests.
var paceSleep = func(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// pace delays a control-plane call so this session sends at most
// defaultControlCallsPerMinute (after a burst of controlCallBurst).
func (c *sessionControl) pace(ctx context.Context) error {
	c.paceMu.Lock()
	if c.paceInterval <= 0 {
		c.paceMu.Unlock()
		return nil
	}
	now := time.Now()
	if c.paceTAT.Before(now) {
		c.paceTAT = now
	}
	wait := c.paceTAT.Sub(now) - c.paceAllowance
	c.paceTAT = c.paceTAT.Add(c.paceInterval)
	c.paceMu.Unlock()
	if wait <= 0 {
		return nil
	}
	if err := paceSleep(ctx, wait); err != nil {
		return fmt.Errorf("storage session: cancelled while pacing control-plane calls: %w", err)
	}
	return nil
}

// throttleWait is how long to wait after the attempt-th consecutive rate
// limit answer: the stated Retry-After, but never less than an exponential
// backoff with jitter (a control plane that keeps answering "retry in one
// second" is not retried every second). The wall-clock time of one throttled
// stretch (since the last admitted call, see controlCallAdmitted) is bounded
// by throttleSessionBudget; past it the session ends. Concurrent calls
// waiting out the same throttle are charged once.
func (c *sessionControl) throttleWait(retryAfter time.Duration, attempt int) (time.Duration, error) {
	backoff := retryInitialDelay << min(attempt, 6)
	backoff += time.Duration(rand.Int64N(int64(backoff)/2 + 1))
	backoff = min(backoff, throttleMaxBackoff)
	return c.chargeThrottle(max(retryAfter, backoff))
}

func (c *sessionControl) chargeThrottle(wait time.Duration) (time.Duration, error) {
	c.throttleMu.Lock()
	defer c.throttleMu.Unlock()
	until := c.now().Add(wait)
	if charge := min(wait, until.Sub(c.throttleUntil)); charge > 0 {
		if c.throttleStretch+charge > throttleSessionBudget {
			return 0, c.markLost(fmt.Errorf("the control plane kept rate limiting this session: %s spent waiting with no call admitted (limit %s)",
				c.throttleStretch.Round(time.Second), throttleSessionBudget))
		}
		c.throttleStretch += charge
		c.throttleUntil = until
	}
	return wait, nil
}

// renewOp is the lease renewal call. It never ends a throttled stretch (see
// admittedStatus).
const renewOp = "renew"

// admittedStatus reports whether the control plane's answer to a work call
// (any call but renewOp) shows the call was admitted, ending a throttled
// stretch: any answer but 429 and 5xx. The control plane refuses for rate
// only with 429: at its request gate (also when the gate's store is
// unavailable: it fails closed) and from the session's call and object
// buckets. Any other answer from the API got past the gate and was not
// refused for rate, even a 4xx that fails the call.
//
// Not admitted: a 5xx (it may come from a proxy in front of the API that the
// call never got past, it is not progress, and a control plane alternating
// 429 and 503 must still end the session after the budget); a transport
// error (no answer at all); and a renew, which asks for no objects, so it
// can be admitted while every work call is still refused.
func admittedStatus(status int) bool {
	return status != http.StatusTooManyRequests && status < http.StatusInternalServerError
}

// controlCallAdmitted ends the current throttled stretch: the control plane
// admitted a call, so the budget is given back in full. Waits already
// charged keep throttleUntil, so a wait still running from before the
// admission is not charged again to the next stretch. A session that has
// already ended stays ended.
func (c *sessionControl) controlCallAdmitted() {
	c.throttleMu.Lock()
	c.throttleStretch = 0
	c.throttleMu.Unlock()
}

// clockSkewTolerance: a device clock within this of the control plane's
// (the Date header has one-second resolution) is treated as in step.
const clockSkewTolerance = 2 * time.Second

// observeServerDate learns the clock skew from a control-plane answer's Date
// header, received at the device time received.
func (c *sessionControl) observeServerDate(dateHeader string, received time.Time) {
	serverNow, err := http.ParseTime(dateHeader)
	if err != nil {
		return
	}
	skew := received.Sub(serverNow)
	if skew < clockSkewTolerance && skew > -clockSkewTolerance {
		skew = 0
	}
	c.skewMu.Lock()
	c.skew, c.skewKnown = skew, true
	c.skewMu.Unlock()
}

// serverNow is the control plane's current time as far as the device can
// tell: its own clock corrected by the last learned skew.
func (c *sessionControl) serverNow() time.Time {
	c.skewMu.Lock()
	defer c.skewMu.Unlock()
	return c.now().Add(-c.skew)
}

func (c *sessionControl) clockKnown() bool {
	c.skewMu.Lock()
	defer c.skewMu.Unlock()
	return c.skewKnown
}

// newSessionControl validates a private copy of d for commandClass and the
// agent credential, and starts the background renewer when the session
// offers renewal. ctx bounds every operation; close releases the renewer.
func newSessionControl(ctx context.Context, d *Descriptor, commandClass string, creds Credentials, opts Options) (*sessionControl, error) {
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	if d == nil {
		return nil, sessionErr("descriptor is missing")
	}
	// Validate a private copy: a provider never trusts a caller-built
	// descriptor.
	validated := *d
	if err := validated.validate(now()); err != nil {
		return nil, err
	}
	if err := validated.ValidateFor(commandClass); err != nil {
		return nil, err
	}
	d = &validated
	if !agentIDPattern.MatchString(creds.AgentID) {
		return nil, sessionErr("agent identity is unavailable")
	}
	if strings.TrimSpace(creds.AgentToken) == "" {
		return nil, sessionErr("agent credential is unavailable")
	}
	baseOrigin := canonicalOrigin(d.baseURL)
	matched := false
	for _, o := range creds.ControlPlaneOrigins {
		if origin, ok := originOf(o); ok && origin == baseOrigin {
			matched = true
			break
		}
	}
	if !matched {
		return nil, sessionErr("baseUrl %s is not a configured control-plane origin", baseOrigin)
	}
	if ctx == nil {
		ctx = context.Background()
	}

	base, cancel := context.WithCancel(ctx)
	c := &sessionControl{
		base:     base,
		cancel:   cancel,
		done:     make(chan struct{}),
		desc:     d,
		creds:    creds,
		control:  controlClient(opts.ControlClient, creds.ClientTLS),
		now:      now,
		canRenew: hasCapability(d.Capabilities, CapabilityRenew),
	}
	if rate := opts.ControlCallsPerMinute; rate >= 0 {
		burst := controlCallBurst
		switch {
		case rate > 0:
		case d.ControlRate != nil:
			// The control plane limits session calls on their own and says
			// how fast: pace to exactly that.
			rate, burst = d.ControlRate.PerMinute, d.ControlRate.Burst
		default:
			// An older control plane counts session calls with the
			// agent's own traffic: stay conservative.
			rate = defaultControlCallsPerMinute
		}
		c.paceInterval = time.Minute / time.Duration(rate)
		c.paceAllowance = time.Duration(burst-1) * c.paceInterval
	}
	c.leaseExpiresAt = d.expiresAt
	c.leaseDuration = leaseDurationFrom(d.expiresAt, now())
	c.leaseDurationProvisional = true
	if c.canRenew {
		interval := opts.RenewCheckInterval
		if interval <= 0 {
			interval = defaultRenewCheckInterval
		}
		go c.renewLoop(interval)
	}
	return c, nil
}

// close stops the background renewer and cancels in-flight operations; every
// later operation fails.
func (c *sessionControl) close() {
	c.closeMu.Do(func() {
		close(c.done)
		c.cancel()
		c.lostMu.Lock()
		if c.lostErr == nil {
			c.lostErr = fmt.Errorf("%w: closed", ErrSessionUnavailable)
		}
		c.lostMu.Unlock()
	})
}

// markLost ends the session; every later operation fails with err.
func (c *sessionControl) markLost(err error) error {
	c.lostMu.Lock()
	defer c.lostMu.Unlock()
	if c.lostErr == nil {
		c.lostErr = fmt.Errorf("%w: %v", ErrSessionUnavailable, err)
	}
	return c.lostErr
}

func (c *sessionControl) sessionLost() error {
	c.lostMu.Lock()
	defer c.lostMu.Unlock()
	return c.lostErr
}

// merge returns a context done when either ctx or the session is done.
func (c *sessionControl) merge(ctx context.Context) (context.Context, func()) {
	if ctx == nil {
		ctx = context.Background()
	}
	merged, cancel := context.WithCancel(ctx)
	stopAfter := context.AfterFunc(c.base, cancel)
	return merged, func() {
		stopAfter()
		cancel()
	}
}

func (c *sessionControl) endpoint(op string) string {
	u := *c.desc.baseURL
	u.Path = "/api/v1/agents/" + c.creds.AgentID + "/storage-sessions/" + c.desc.SessionID + "/" + op
	return u.String()
}

// Reserve a send time across all concurrent batches, including retries.
// Older brokers share the URL bucket. Slow down after their first 429.
func (c *sessionControl) paceHead(ctx context.Context, n int) error {
	c.paceMu.Lock()
	if c.headRate == 0 {
		c.paceMu.Unlock()
		return nil
	}
	now := time.Now()
	wait := c.headNext.Sub(now)
	if wait < 0 {
		c.headNext = now
	}
	c.headNext = c.headNext.Add(time.Second * time.Duration(n) / time.Duration(c.headRate))
	c.paceMu.Unlock()

	if wait > 0 {
		return paceSleep(ctx, wait)
	}
	return nil
}

func (c *sessionControl) observeHead(resp *http.Response, n int) {
	rate, err := strconv.Atoi(resp.Header.Get("X-Breeze-Head-Objects-Per-Second"))
	separate := err == nil && rate > 0
	rate = min(rate, 1000)
	c.paceMu.Lock()
	defer c.paceMu.Unlock()
	if !separate {
		if resp.StatusCode != http.StatusTooManyRequests || c.headRate != 0 {
			return
		}
		rate = 100
	}
	if c.headRate != rate {
		c.headRate = rate
		c.headNext = time.Now().Add(time.Second * time.Duration(n) / time.Duration(rate))
	}
	if separate {
		c.budget.mu.Lock()
		c.budget.separateHeads = true
		c.budget.mu.Unlock()
	}
}

// Only the HEAD bucket reports a precise delay and guarantees that the
// request spent no call. Older brokers can charge even a refused request.
func headRetryAfter(h http.Header) time.Duration {
	ms, err := strconv.ParseInt(h.Get("X-Retry-After-Ms"), 10, 32)
	rate, _ := strconv.Atoi(h.Get("X-Breeze-Head-Objects-Per-Second"))
	if err != nil || ms <= 0 || rate <= 0 {
		return 0
	}
	return time.Duration(ms) * time.Millisecond
}

// controlRequest performs one authenticated control-plane POST.
func (c *sessionControl) controlRequest(ctx context.Context, op string, body any) (*http.Response, error) {
	head, isHead := body.(headBody)
	if isHead {
		if err := c.paceHead(ctx, len(head.Keys)); err != nil {
			return nil, err
		}
	}
	if err := c.pace(ctx); err != nil {
		return nil, err
	}
	if err := c.sessionLost(); err != nil {
		return nil, err
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, fmt.Errorf("storage session: encode %s request: %w", op, err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint(op), bytes.NewReader(raw))
	if err != nil {
		return nil, fmt.Errorf("storage session: build %s request: %w", op, err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.creds.AgentToken)
	req.Header.Set(SessionHeader, c.desc.Token)
	var charge seedCharge
	if c.desc.Scope == ScopeSnapshotWrite {
		if err := c.reserveSeedRequest(op, body, &charge); err != nil {
			return nil, err
		}
	}
	resp, err := c.control.Do(req)
	if err == nil {
		if isHead {
			c.observeHead(resp, len(head.Keys))
			if resp.StatusCode == http.StatusTooManyRequests && headRetryAfter(resp.Header) > 0 {
				c.budget.refundHead(charge)
			}
		}
		c.observeServerDate(resp.Header.Get("Date"), c.now())
		if op != renewOp && admittedStatus(resp.StatusCode) {
			c.controlCallAdmitted()
		}
	}
	return resp, err
}

// TimeUntilDeadline implements providers.SessionWindow: the time left before
// the session's deadline, on the control plane's clock (see serverNow).
func (c *sessionControl) TimeUntilDeadline() time.Duration {
	deadline := c.desc.deadline
	if c.rollingRead() {
		// Only a successful renewal from the control plane extends a read.
		c.leaseMu.Lock()
		if c.leaseExpiresAt.After(deadline) {
			deadline = c.leaseExpiresAt
		}
		c.leaseMu.Unlock()
	}
	return deadline.Sub(c.serverNow())
}

func (c *sessionControl) rollingRead() bool {
	return c.desc.Scope == "" && c.desc.RollingDeadline && c.canRenew
}

func (c *sessionControl) checkDeadline() error {
	if c.TimeUntilDeadline() <= 0 {
		return c.markLost(errors.New("session deadline has passed"))
	}
	return nil
}

// A concurrent renewal may have succeeded during the last attempt.
func (c *sessionControl) lostIfExpired(err error) error {
	c.leaseMu.Lock()
	defer c.leaseMu.Unlock()
	if !c.leaseExpiresAt.IsZero() && !c.serverNow().Before(c.leaseExpiresAt) {
		return c.markLost(err)
	}
	return err
}

// ensureLease renews the lease once less than a third of it remains, judged
// on the control plane's clock (see serverNow), so a device clock that is
// off neither lets the lease lapse nor renews on every call. Until some
// answer has shown the control plane's clock it renews regardless: a device
// clock behind the control plane's would otherwise hide a lapsed lease.
// Renewal is single-flight. A rejected renew (the session was revoked or
// ended) ends the session.
//
// A renew that fails (transport error, 429, 5xx, an unusable answer) is not
// fatal while the lease still holds: the call goes ahead on what is left. Once
// the lease has lapsed (on the control plane's clock as best known) it is
// retried after the backoff the failure set, within ctx and up to
// transientMaxAttempts, and never falls through: the control plane refuses
// any other call on a lapsed lease with 410, which ends the session. A lapsed
// lease is normal for a session that waited before its first use (#11813, and
// a write session queued behind another backup, #11012); its first renew
// re-arms it.
func (c *sessionControl) ensureLease(ctx context.Context) error {
	return c.ensureLeaseAt(ctx, false)
}

// ensureLeaseAt is ensureLease; force renews whatever remains (the renewer
// uses it once, to learn the clock skew before any other call has).
func (c *sessionControl) ensureLeaseAt(ctx context.Context, force bool) error {
	afterBackoff := false
	for attempt := 1; ; attempt++ {
		if err := c.sessionLost(); err != nil {
			return err
		}
		if err := c.checkDeadline(); err != nil {
			return err
		}
		if !c.canRenew {
			return nil
		}
		wait, err := c.renewIfDue(ctx, force, afterBackoff)
		if err != nil || wait <= 0 {
			return err
		}
		if attempt >= transientMaxAttempts {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return c.lostIfExpired(sessionErr("Breeze could not renew the expired backup session after %d attempts. The backup will stop.", attempt))
		}
		slog.Warn("storage session: lease has lapsed and its renew failed; retrying before any other call",
			"sessionId", c.desc.SessionID, "attempt", attempt, "wait", wait.String())
		if err := retrySleep(ctx, wait); err != nil {
			return fmt.Errorf("storage session: renew cancelled: %w", err)
		}
		afterBackoff = true
	}
}

// renewIfDue renews the lease when it is due (see ensureLease). It returns a
// positive wait only when the lease has lapsed and is still not renewed: how
// long to back off before trying again. afterBackoff renews even inside the
// backoff a previous failure set (the caller has just waited it out).
func (c *sessionControl) renewIfDue(ctx context.Context, force, afterBackoff bool) (time.Duration, error) {
	c.leaseMu.Lock()
	defer c.leaseMu.Unlock()
	now := c.serverNow()
	if c.leaseDurationProvisional && c.clockKnown() {
		// Measured as expiresAt minus the device clock at delivery; on the
		// control plane's clock the lease is longer by exactly the skew.
		c.skewMu.Lock()
		skew := c.skew
		c.skewMu.Unlock()
		c.leaseDuration = max(c.leaseDuration+skew, minLeaseDuration)
		c.leaseDurationProvisional = false
	}
	if !force && c.clockKnown() && c.leaseExpiresAt.Sub(now) > c.leaseDuration/3 {
		return 0, nil
	}
	// backoff records a failed renew. The lease is judged on the control
	// plane's clock after the answer, which may have taught the skew.
	backoff := func(wait time.Duration) time.Duration {
		c.renewNotBefore = now.Add(wait)
		if c.serverNow().Before(c.leaseExpiresAt) {
			return 0
		}
		return wait
	}
	if now.Before(c.renewNotBefore) && !afterBackoff {
		if now.Before(c.leaseExpiresAt) {
			return 0, nil
		}
		return c.renewNotBefore.Sub(now), nil
	}
	resp, err := c.controlRequest(ctx, renewOp, map[string]any{})
	if seedLimit(err) {
		return 0, err
	}
	if err != nil {
		if ctx.Err() != nil {
			return 0, fmt.Errorf("storage session: renew cancelled: %w", ctx.Err())
		}
		slog.Warn("storage session: lease renew failed; will retry", "sessionId", c.desc.SessionID, "error", err.Error())
		return backoff(renewFailureBackoff), nil
	}
	defer drain(resp)
	switch status := resp.StatusCode; {
	case status == http.StatusOK:
		var wire struct {
			ExpiresAt string          `json:"expiresAt"`
			Usage     json.RawMessage `json:"usage"`
			// ExpiresIn, when present, is the lease's remaining lifetime in
			// whole seconds; it needs no clock agreement at all.
			ExpiresIn *int64 `json:"expiresIn"`
		}
		if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&wire); err != nil {
			return backoff(renewFailureBackoff), nil
		}
		if wire.Usage != nil && c.desc.Scope == ScopeSnapshotWrite {
			c.budget.observeUsage(wire.Usage)
		}
		now = c.serverNow() // the answer may have taught the skew
		expiresAt, err := time.Parse(time.RFC3339, wire.ExpiresAt)
		if wire.ExpiresIn != nil && *wire.ExpiresIn >= 0 {
			expiresAt, err = now.Add(time.Duration(*wire.ExpiresIn)*time.Second), nil
		}
		if err != nil || !expiresAt.After(now) {
			return backoff(renewFailureBackoff), nil
		}
		if !c.rollingRead() && expiresAt.After(c.desc.deadline) {
			expiresAt = c.desc.deadline
		}
		c.leaseExpiresAt = expiresAt
		c.leaseDuration = leaseDurationFrom(expiresAt, now)
		c.leaseDurationProvisional = false
		c.renewNotBefore = time.Time{}
		return 0, nil
	case status == http.StatusUnauthorized, status == http.StatusForbidden,
		status == http.StatusNotFound, status == http.StatusGone:
		return 0, c.markLost(fmt.Errorf("renew rejected with status %d", status))
	case status >= 300 && status < 400:
		return 0, c.markLost(fmt.Errorf("control plane answered renew with a redirect (status %d); redirects are not followed", status))
	default:
		wait := httputil.ParseRetryAfter(resp.Header, time.Now())
		if wait <= 0 {
			wait = renewFailureBackoff
		}
		return backoff(wait), nil
	}
}

func (c *sessionControl) renewLoop(interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-c.done:
			return
		case <-c.base.Done():
			return
		case <-ticker.C:
			// Until some answer has shown the control plane's clock, the
			// lease cannot be judged: renew once to learn it.
			if err := c.ensureLeaseAt(c.base, !c.clockKnown()); err != nil && errors.Is(err, ErrSessionUnavailable) {
				return
			}
		}
	}
}
