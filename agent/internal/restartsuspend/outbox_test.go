package restartsuspend

import (
	"context"
	"errors"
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
