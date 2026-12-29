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
	// cap, not the entry cap, is the binding one for large results. It costs
	// the oldest records their copy of the result, not the record: that also
	// counts the frames an answer is still to come for, and forgetting one of
	// those would let its ack pass for that of a later frame. A record without
	// a copy is tiny, so the entry cap is out of the way of any real load.
	resultResendMaxEntries = 4096
	resultResendMaxBytes   = 16 << 20
	// resultResendTTL is measured from the most recent send, so a record in
	// the middle of its resend schedule (≤ ~80s) never ages out. A record with
	// a frame still in the send channel does not age out either.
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
	// result and size are zero when stored or copyGone is true.
	result CommandResult
	size   int
	// stored: the owner has the result on disk. copyGone: this held a copy, and
	// dropped it to stay within the byte cap or after the last attempt.
	stored   bool
	copyGone bool
	lastSent time.Time
	// queued and written count the frames for this id that wait in the send
	// channel, and that went out on the current connection with no answer yet.
	// An answer names only the command id. One id can have two different
	// results on the way (a backup's "started" reply and its outcome), and the
	// answer to the first must not settle the second.
	queued  int
	written int
	// queuedGen and writtenGen are the newest generation of the owner's stored
	// result (Client.StoredResult) that those frames carry, 0 when none does.
	// Only frames written on this connection and answered with an ack settle
	// it. mixed: the written frames do not all carry the same one, so an
	// answer other than an ack may be for any of them.
	queuedGen  uint64
	writtenGen uint64
	mixed      bool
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
// time but keeps its resend count and any scheduled resend. gen is the
// generation under which the owner has this result on disk; then no copy is
// held here, and a resend reads it from there. 0: it has not.
func (t *sentResultTracker) record(result CommandResult, size int, gen uint64) (created bool) {
	id := result.CommandID
	if t == nil || id == "" {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()

	now := t.now()
	t.pruneExpiredLocked(now)

	if gen > 0 {
		result, size = CommandResult{}, 0
	}
	e, ok := t.entries[id]
	if !ok {
		e, created = &sentResult{}, true
		t.entries[id] = e
	}
	t.totalBytes += size - e.size
	e.result, e.size, e.stored, e.copyGone = result, size, gen > 0, false
	e.lastSent = now
	e.queued++
	e.queuedGen = max(e.queuedGen, gen)

	for t.totalBytes > t.maxBytes {
		oldest := t.oldestLocked(func(k string, e *sentResult) bool { return k != id && e.size > 0 })
		if oldest == "" {
			break // the newest alone; it is kept
		}
		t.dropCopyLocked(oldest)
	}
	for len(t.entries) > max(t.maxEntries, 1) {
		oldest := t.oldestLocked(func(k string, e *sentResult) bool { return k != id && e.queued == 0 })
		if oldest == "" { // not with a cap above the send channel's capacity
			oldest = t.oldestLocked(func(k string, _ *sentResult) bool { return k != id })
		}
		t.warnResendLost(oldest)
		t.removeLocked(oldest)
	}
	return created
}

// oldestLocked returns the id of the record sent longest ago among those that
// match, or "".
func (t *sentResultTracker) oldestLocked(match func(id string, e *sentResult) bool) string {
	oldestID := ""
	var oldest *sentResult
	for id, e := range t.entries {
		if match(id, e) && (oldest == nil || e.lastSent.Before(oldest.lastSent)) {
			oldestID, oldest = id, e
		}
	}
	return oldestID
}

// dropCopyLocked gives up the resends of id's result but keeps count of its
// frames.
func (t *sentResultTracker) dropCopyLocked(id string) {
	t.warnResendLost(id)
	e := t.entries[id]
	if e.timer != nil {
		e.timer.Stop()
		e.timer = nil
	}
	t.totalBytes -= e.size
	e.result, e.size, e.copyGone = CommandResult{}, 0, true
}

func (t *sentResultTracker) warnResendLost(id string) {
	if t.entries[id].timer != nil {
		log.Warn("dropping a scheduled command result resend to stay within the resend buffer bounds",
			"commandId", id)
	}
}

// onItsWay reports whether a frame with the stored result of generation gen
// waits in the send channel, or for its answer on the current connection.
func (t *sentResultTracker) onItsWay(id string, gen uint64) bool {
	if t == nil || gen == 0 {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	e, ok := t.entries[id]
	return ok && ((e.queued > 0 && e.queuedGen == gen) || (e.written > 0 && e.writtenGen == gen))
}

// refused undoes record for a result that could not be queued. Another frame for
// the same id may have been queued since; the record then stays to count it.
func (t *sentResultTracker) refused(id string, created bool) {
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
		e.queuedGen = 0 // as in dequeued
	}
	if created && !e.onTheWay() {
		t.removeLocked(id)
	}
}

// dequeued notes that a queued frame for id, carrying the stored result of
// generation gen, left the send channel: about to be written to the current
// connection, or not.
func (t *sentResultTracker) dequeued(id string, gen uint64, written bool) {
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
	if e.queued == 0 || gen == e.queuedGen {
		// It may have been the only frame with that content; a replay may send
		// it once more.
		e.queuedGen = 0
	}
	if !written {
		return
	}
	if e.written == 0 {
		e.writtenGen, e.mixed = gen, false
	} else if gen != e.writtenGen {
		e.writtenGen, e.mixed = max(gen, e.writtenGen), true
	}
	e.written++
	e.lastSent = t.now() // it may have waited out a long outage in the channel
}

// onTheWay reports whether a frame is queued or awaits its answer. Such a record
// must not be forgotten: the answer would then pass for that of a later frame.
func (e *sentResult) onTheWay() bool { return e.queued > 0 || e.written > 0 }

// connectionReset forgets which frames await an answer: none will arrive on a
// new connection for frames written to an earlier one.
func (t *sentResultTracker) connectionReset() {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, e := range t.entries {
		e.written, e.writtenGen, e.mixed = 0, 0, false
	}
}

// ack handles an acknowledgement of one frame for id. It reports whether the id
// is settled: no other frame for it is queued or awaits an answer. A settled id
// is forgotten. gen is then the generation of the owner's stored result that
// the acknowledged frames carried, 0 when none did, or when this has no record
// of them: a result is deleted only on proof that it arrived.
func (t *sentResultTracker) ack(id string) (gen uint64, settled bool) {
	return t.finalAnswer(id, true)
}

// rejected is ack for a definitive refusal of one frame's content.
func (t *sentResultTracker) rejected(id string) (gen uint64, settled bool) {
	return t.finalAnswer(id, false)
}

func (t *sentResultTracker) finalAnswer(id string, recorded bool) (gen uint64, settled bool) {
	if t == nil {
		return 0, true
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	e, ok := t.entries[id]
	if !ok {
		return 0, true
	}
	if e.written > 0 {
		e.written--
	}
	if e.onTheWay() {
		if !recorded && e.mixed {
			e.writtenGen = 0 // it may be the stored result that was refused
		}
		return 0, false
	}
	gen = e.writtenGen
	t.removeLocked(id)
	return gen, true
}

// notRecorded notes an answer that says the server did not record one frame.
func (e *sentResult) notRecorded() {
	if e.written > 0 {
		e.written--
	}
	if e.written == 0 || e.mixed {
		e.writtenGen = 0
	}
}

// dropped notes that the server discarded one frame for id without looking at
// the result.
func (t *sentResultTracker) dropped(id string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if e, ok := t.entries[id]; ok {
		e.notRecorded()
	}
}

// forget ends the resends for id. The record stays while it counts a frame that
// is still on the way.
func (t *sentResultTracker) forget(id string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if e, ok := t.entries[id]; ok && e.onTheWay() {
		t.dropCopyLocked(id)
		return
	}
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
		if e.queued > 0 {
			e.notRecorded()
		} else {
			t.removeLocked(id)
		}
		return false
	}
	e.notRecorded()
	if e.copyGone {
		return false // nothing left to send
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
		if e.onTheWay() {
			t.dropCopyLocked(id)
		} else {
			t.removeLocked(id)
		}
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
		if e.queued == 0 && now.Sub(e.lastSent) > t.ttl {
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
	if gen, settled := c.resends.ack(frame.CommandID); settled && c.OnResultAcked != nil {
		c.OnResultAcked(frame.CommandID, gen)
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
		if gen, settled := c.resends.rejected(frame.CommandID); settled && c.OnResultRejected != nil {
			c.OnResultRejected(frame.CommandID, gen)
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
		c.preserveUnattended(result)
	}
}
