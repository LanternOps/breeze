package restartsuspend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
)

// Review fix: an outbox that cannot be read right now (an antivirus scanner
// holding the file, a size cap) must never be treated as empty: that would
// overwrite or delete events the server has not acknowledged.

var errSharingViolation = errors.New("the process cannot access the file because it is being used by another process")

func emitNotInstalled(t *testing.T, h *harness, owner string) Event {
	t.Helper()
	ticket, ev, err := h.g.BeforeRestart(context.Background(), owner, "reboot", 0)
	if err != nil {
		t.Fatalf("BeforeRestart: %v", err)
	}
	ticket.Issued()
	return ev
}

func TestAcknowledgeOnUnreadableOutboxKeepsEvents(t *testing.T) {
	h := newHarness(t, &volume{st: Status{Installed: false}})
	first := emitNotInstalled(t, h, "cmd-1")
	emitNotInstalled(t, h, "cmd-2")

	h.store.failReads(outboxFile, errSharingViolation)
	h.g.Acknowledge([]string{first.ID})
	h.store.failReads(outboxFile, nil)

	if got := h.outcomes(); len(got) != 2 {
		t.Fatalf("events after an acknowledge on an unreadable outbox = %d, want both kept", len(got))
	}
}

func TestEmitOnUnreadableOutboxDoesNotClobber(t *testing.T) {
	h := newHarness(t, &volume{st: Status{Installed: false}})
	emitNotInstalled(t, h, "cmd-1")

	h.store.failReads(outboxFile, errSharingViolation)
	emitNotInstalled(t, h, "cmd-2")
	h.store.failReads(outboxFile, nil)

	evs := h.g.PendingEvents(10)
	if len(evs) != 2 || evs[0].Owner != "cmd-1" || evs[1].Owner != "cmd-2" {
		t.Fatalf("events = %+v, want cmd-1 then cmd-2 (nothing overwritten, order kept)", evs)
	}
	// And the held event is on disk now, not only in memory.
	h.g = h.newGuard()
	if got := h.g.PendingEvents(10); len(got) != 2 {
		t.Fatalf("after a new guard: %d events, want 2 persisted", len(got))
	}
}

func TestCorruptOutboxIsMovedAside(t *testing.T) {
	h := newHarness(t, &volume{st: Status{Installed: false}})
	_ = h.store.WriteFile(outboxFile, []byte("{not json"))
	emitNotInstalled(t, h, "cmd-1")

	if got := h.g.PendingEvents(10); len(got) != 1 || got[0].Owner != "cmd-1" {
		t.Fatalf("events = %+v, want the new event", got)
	}
	h.store.mu.Lock()
	defer h.store.mu.Unlock()
	kept := false
	for name, b := range h.store.files {
		if strings.HasPrefix(name, outboxFile+".corrupt-") && string(b) == "{not json" {
			kept = true
		}
	}
	if !kept {
		t.Fatal("the corrupt outbox must be kept aside, not silently replaced")
	}
}

// #13259 review: the store will not read a file over 1 MiB, and today's
// servers never acknowledge these events. The outbox keeps the newest
// maxOutboxEvents so it always stays readable.
func TestOutboxIsCappedAndStaysReadable(t *testing.T) {
	h := newHarness(t, &volume{st: Status{Installed: false}})
	long := truncateUTF8(strings.Repeat("é", 400), maxEventError) // worst-case error text
	// Seed the file at the cap with worst-case events, then add ten more.
	seed := make([]Event, maxOutboxEvents)
	for i := range seed {
		seed[i] = Event{ID: fmt.Sprintf("seed-%04d", i), Operation: "0f6e4d2c9b1a4c3e8f7d6a5b4c3d2e1f",
			Outcome: OutcomeResumeFailed, AtUnixMs: 1796432701470, Source: "schedule_reboot",
			Owner: "0f6e4d2c-9b1a-4c3e-8f7d-6a5b4c3d2e1f", Error: long}
	}
	b, _ := json.Marshal(seed)
	_ = h.store.WriteFile(outboxFile, b)
	for range 10 {
		h.g.emit(Event{Outcome: OutcomeFailed, Error: long})
	}
	evs := h.g.PendingEvents(-1)
	if len(evs) != maxOutboxEvents {
		t.Fatalf("pending = %d, want the cap %d", len(evs), maxOutboxEvents)
	}
	if evs[0].ID != "seed-0010" || evs[len(evs)-1].ID != "id-10" {
		t.Fatalf("kept %q..%q, want the 10 oldest dropped and the newest kept", evs[0].ID, evs[len(evs)-1].ID)
	}
	b, err := h.store.ReadFile(outboxFile)
	if err != nil || len(b) >= 1<<20 {
		t.Fatalf("outbox file is %d bytes (err %v), want under the store's 1 MiB read limit", len(b), err)
	}
}
