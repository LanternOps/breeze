package websocket

import (
	"encoding/json"
	"math"
	"math/rand/v2"
	"sync"
	"time"
)

// Command-result resubmission (#7365).
//
// Since #3530 the server answers a command result it received but could not
// record (the per-type persistence failed, so the terminal transition was
// rolled back) with an error frame instead of an ack:
//
//	{"type":"error","code":"RESULT_PROCESSING_FAILED","messageType":"command_result","commandId":…}
//
// and parks the device_commands row as a reopenable `result_processing_failed`.
// A resubmitted result for the same command id is accepted and reprocessed; a
// resubmission after a successful record hits a 0-row CAS and is simply acked,
// so a duplicate is harmless.
//
// The agent keeps a bounded record, keyed by command id, of the results it
// sent and has no answer for. A result the heartbeat stores on disk until it
// is acknowledged (#14621) is represented by its id and attempt count only; a
// resend reads the stored entry. Any other result (rowless monitor and SNMP
// ids, an agent with no durable directory, a full disk) has no such entry, so
// the record holds a copy of it in memory, as it did before #14621.
//
// The attempt cap applies to resends the server asked for on a live
// connection. Replays after a reconnect are not counted: giving up here only
// ends the retries for now, and a stored result is sent again on the next
// connect.
//
// Old servers never send this code; for them the record is written on send and
// cleared by the `ack` they already return (or by the TTL), with no resend.
const (
	resultProcessingFailedCode = "RESULT_PROCESSING_FAILED"
	// invalidMessageCode is the server's schema rejection of a frame
	// (buildAgentMessageRejection) — definitive for those exact bytes.
	invalidMessageCode = "INVALID_MESSAGE"

	// resultResendMaxAttempts caps resends per command id. The failure is a
	// server-side persistence error; one that survives three spaced retries is
	// not transient, and the row stays parked with an operator-facing reason.
	resultResendMaxAttempts = 3
	// Backoff: 5s, 15s, 45s (capped at resultResendMaxDelay), each ±25%.
	resultResendBaseDelay     = 5 * time.Second
	resultResendBackoffFactor = 3.0
	resultResendMaxDelay      = 60 * time.Second
	resultResendJitter        = 0.25

	// Memory bounds. A record normally lives for one round-trip (the ack
	// clears it), so the caps only matter when acks stop arriving. A single
	// result frame is at most ~wire.CommandResultBudget (≈1 MB), so the byte
	// cap, not the entry cap, is the binding one for large results.
	resultResendMaxEntries = 256
	resultResendMaxBytes   = 16 << 20
	// resultResendTTL is measured from the most recent send, so a record in
	// the middle of its resend schedule (≤ ~80s) never ages out.
	resultResendTTL = 10 * time.Minute
)

// resultResendNominalDelay is the un-jittered backoff before resend #attempt
// (1-based).
func resultResendNominalDelay(attempt int) time.Duration {
	if attempt < 1 {
		attempt = 1
	}
	d := float64(resultResendBaseDelay) * math.Pow(resultResendBackoffFactor, float64(attempt-1))
	if d > float64(resultResendMaxDelay) {
		d = float64(resultResendMaxDelay)
	}
	return time.Duration(d)
}

// resultResendDelay is resultResendNominalDelay with ±resultResendJitter, so a
// server-wide persistence blip does not bring every affected agent back in
// lockstep.
func resultResendDelay(attempt int) time.Duration {
	nominal := resultResendNominalDelay(attempt)
	return time.Duration(float64(nominal) * (1 + resultResendJitter*(rand.Float64()*2-1)))
}

// sentResult is one command result the agent sent and has not yet seen
// acknowledged.
type sentResult struct {
	// result and size are zero when stored is true.
	result   CommandResult
	size     int
	stored   bool
	lastSent time.Time
	// queued and written count the frames for this id that wait in the send
	// channel, and that went out on the current connection with no answer yet.
	// An answer names only the command id. One id can have two different
	// results on the way (a backup's "started" reply and its outcome), and the
	// answer to the first must not settle the second.
	queued  int
	written int
	// resends counts resends already scheduled for this command id. Kept across
	// re-records (the resend itself, an outbox flush) so the cap holds.
	resends int
	// timer is non-nil while a resend is scheduled.
	timer *time.Timer
}

// resendFunc sends a recorded result again. For a stored one result is empty
// and the function reads it from the owner.
type resendFunc func(id string, result CommandResult, stored bool)

// sentResultTracker is the bounded record of recently sent command results.
// All methods are safe for concurrent use: record runs on SendResult's caller,
// ack/onProcessingFailed on the read pump, and fire on a timer goroutine.
type sentResultTracker struct {
	mu         sync.Mutex
	entries    map[string]*sentResult
	totalBytes int

	// Bounds and seams; defaults set by newSentResultTracker, overridden by tests.
	maxEntries int
	maxBytes   int
	ttl        time.Duration
	now        func() time.Time
	delay      func(attempt int) time.Duration
}

func newSentResultTracker() *sentResultTracker {
	return &sentResultTracker{
		entries:    make(map[string]*sentResult),
		maxEntries: resultResendMaxEntries,
		maxBytes:   resultResendMaxBytes,
		ttl:        resultResendTTL,
		now:        time.Now,
		delay:      resultResendDelay,
	}
}

// record notes that result (size bytes on the wire) is being queued for
// sending, and reports whether it created a new record (false when it
// refreshed an existing one). Re-recording an id refreshes its result and send
// time but keeps its resend count and any scheduled resend.
func (t *sentResultTracker) record(result CommandResult, size int) (created bool) {
	id := result.CommandID
	if t == nil || id == "" {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()

	now := t.now()
	t.pruneExpiredLocked(now)

	if e, ok := t.entries[id]; ok {
		t.totalBytes += size - e.size
		e.result = result
		e.size = size
		e.stored = false
		e.lastSent = now
		e.queued++
	} else {
		t.entries[id] = &sentResult{result: result, size: size, lastSent: now, queued: 1}
		t.totalBytes += size
		created = true
	}

	for len(t.entries) > 1 && (len(t.entries) > t.maxEntries || t.totalBytes > t.maxBytes) {
		oldestID := ""
		var oldest *sentResult
		for k, e := range t.entries {
			if k == id {
				continue
			}
			if oldest == nil || e.lastSent.Before(oldest.lastSent) {
				oldestID, oldest = k, e
			}
		}
		if oldest.timer != nil {
			log.Warn("dropping a scheduled command result resend to stay within the resend buffer bounds",
				"commandId", oldestID)
		}
		t.removeLocked(oldestID)
	}
	return created
}

// releaseCopy drops the in-memory copy of id's result: its owner has it on
// disk, and a resend reads it from there.
func (t *sentResultTracker) releaseCopy(id string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if e, ok := t.entries[id]; ok {
		t.totalBytes -= e.size
		e.result, e.size, e.stored = CommandResult{}, 0, true
	}
}

// refused undoes record for a result that could not be queued.
func (t *sentResultTracker) refused(id string, created bool) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if created {
		t.removeLocked(id)
	} else if e, ok := t.entries[id]; ok && e.queued > 0 {
		e.queued--
	}
}

// dequeued notes that a queued frame for id left the send channel: about to be
// written to the current connection, or not.
func (t *sentResultTracker) dequeued(id string, written bool) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	e, ok := t.entries[id]
	if !ok {
		return
	}
	if e.queued > 0 {
		e.queued--
	}
	if written {
		e.written++
	}
}

// connectionReset forgets which frames await an answer: none will arrive on a
// new connection for frames written to an earlier one.
func (t *sentResultTracker) connectionReset() {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, e := range t.entries {
		e.written = 0
	}
}

// ack handles a final answer to one frame for id (an acknowledgement, or a
// definitive rejection). It reports whether the id is settled: no other frame
// for it is queued or awaits an answer. A settled id is forgotten.
func (t *sentResultTracker) ack(id string) (settled bool) {
	if t == nil {
		return true
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	e, ok := t.entries[id]
	if !ok {
		return true
	}
	if e.written > 0 {
		e.written--
	}
	if e.queued > 0 || e.written > 0 {
		return false
	}
	t.removeLocked(id)
	return true
}

// dropped notes that the server discarded one frame for id without looking at
// the result.
func (t *sentResultTracker) dropped(id string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if e, ok := t.entries[id]; ok && e.written > 0 {
		e.written--
	}
}

// forget drops the record of id, whatever is still on the way.
func (t *sentResultTracker) forget(id string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.removeLocked(id)
}

// tracked reports whether id is currently recorded (tests and diagnostics).
func (t *sentResultTracker) tracked(id string) bool {
	if t == nil {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	_, ok := t.entries[id]
	return ok
}

// onProcessingFailed handles a RESULT_PROCESSING_FAILED frame for id. It
// returns false when id is not a result this agent has on record (never sent,
// already acked, evicted or expired) — those are never resent. Otherwise it
// either schedules resend(id, result, stored) after a jittered backoff or, once
// resultResendMaxAttempts is spent, gives up and forgets the record.
func (t *sentResultTracker) onProcessingFailed(id string, resend resendFunc) bool {
	if t == nil {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()

	e, ok := t.entries[id]
	if !ok {
		return false
	}
	if t.now().Sub(e.lastSent) > t.ttl {
		t.removeLocked(id)
		return false
	}
	if e.written > 0 {
		e.written-- // this answers one of them
	}
	if e.timer != nil {
		// A resend is already scheduled (e.g. the same result also went out via
		// an outbox flush and drew its own error frame); it covers this one.
		return true
	}
	if e.resends >= resultResendMaxAttempts {
		log.Warn("giving up resubmitting a command result the server could not record, for this connection",
			"commandId", id,
			"resends", e.resends,
			"keptForNextConnect", e.stored,
		)
		t.removeLocked(id)
		return true
	}

	e.resends++
	attempt := e.resends
	d := t.delay(attempt)
	log.Warn("server could not record a command result; resubmitting after backoff",
		"commandId", id,
		"attempt", attempt,
		"maxAttempts", resultResendMaxAttempts,
		"delay", d.String(),
	)
	e.timer = time.AfterFunc(d, func() { t.fire(id, e, resend) })
	return true
}

// fire runs a scheduled resend, unless the record was acked, evicted or
// replaced by a fresh one in the meantime.
func (t *sentResultTracker) fire(id string, scheduled *sentResult, resend resendFunc) {
	t.mu.Lock()
	e, ok := t.entries[id]
	if !ok || e != scheduled || e.timer == nil {
		t.mu.Unlock()
		return
	}
	e.timer = nil
	result, stored := e.result, e.stored
	t.mu.Unlock()

	resend(id, result, stored)
}

func (t *sentResultTracker) pruneExpiredLocked(now time.Time) {
	for id, e := range t.entries {
		if now.Sub(e.lastSent) > t.ttl {
			t.removeLocked(id)
		}
	}
}

func (t *sentResultTracker) removeLocked(id string) {
	e, ok := t.entries[id]
	if !ok {
		return
	}
	if e.timer != nil {
		e.timer.Stop()
	}
	t.totalBytes -= e.size
	delete(t.entries, id)
}

// handleAckFrame clears the resend record for an acknowledged command result
// and tells the owner of the stored copy.
func (c *Client) handleAckFrame(raw []byte) {
	var frame struct {
		CommandID string `json:"commandId"`
	}
	if err := json.Unmarshal(raw, &frame); err != nil || frame.CommandID == "" {
		return
	}
	if c.resends.ack(frame.CommandID) && c.OnResultAcked != nil {
		c.OnResultAcked(frame.CommandID)
	}
}

// handleServerErrorFrame logs a server rejection and, for a command result,
// acts on it: RESULT_PROCESSING_FAILED schedules a bounded resend of a result
// this agent sent; INVALID_MESSAGE is a definitive rejection of the frame's
// content (resending the same bytes would be rejected again), so the record is
// dropped, and the stored copy with it. Any other code (e.g. a transient
// MESSAGE_RATE_BUDGET_EXCEEDED drop) leaves the record — and any resend already
// scheduled — alone; it ages out by TTL if nothing else touches it, and a
// stored result is sent again on the next connect.
func (c *Client) handleServerErrorFrame(raw []byte) {
	frame, ok := logServerErrorFrame(raw)
	if !ok || frame.MessageType != "command_result" || frame.CommandID == "" {
		return
	}
	switch frame.Code {
	case resultProcessingFailedCode:
		if !c.resends.onProcessingFailed(frame.CommandID, c.resendResult) {
			log.Warn("server could not record a command result this agent holds no live record of "+
				"(never sent, already acked, evicted, or older than the resend TTL); not resending",
				"commandId", frame.CommandID)
		}
	case invalidMessageCode:
		if c.resends.ack(frame.CommandID) && c.OnResultRejected != nil {
			c.OnResultRejected(frame.CommandID)
		}
	default:
		c.resends.dropped(frame.CommandID)
	}
}

// resendResult re-queues a result the server asked for again. If it cannot
// even be queued (client stopped, send channel full) it goes to the on-disk
// outbox via OnResultWriteFailed, which the next (re)connect flushes.
func (c *Client) resendResult(id string, result CommandResult, stored bool) {
	if stored {
		var ok bool
		if c.LoadStoredResult != nil {
			result, ok = c.LoadStoredResult(id)
		}
		if !ok {
			// Acknowledged over REST in the meantime, or evicted.
			log.Info("the result to resubmit is no longer stored; not resending", "commandId", id)
			c.resends.forget(id)
			return
		}
	}
	if err := c.SendResult(result); err != nil {
		log.Warn("could not queue a command result resubmission; handing it to the outbox",
			"commandId", result.CommandID, "error", err.Error())
		c.handleResultWriteFailure(result)
	}
}
