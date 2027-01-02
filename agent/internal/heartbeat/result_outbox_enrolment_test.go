package heartbeat

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/websocket"
)

func outboxOf(dir, agentID string) *resultOutbox {
	o := newResultOutbox(dir)
	o.agentID = agentID
	return o
}

// A device enrolled again, possibly to another server, finds the results its
// previous enrolment could not deliver. They are never sent (#14621).
func TestResultsOfAPreviousEnrolmentAreNeverSent(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "outbox")
	before := outboxOf(dir, "agent-a")
	mustPut(t, before, testResult(testUUID(1)))
	big := testResult(testUUID(2))
	big.Stdout = strings.Repeat("x", 5_000)
	mustPut(t, before, big)
	if !before.Enqueue(testResult("mon-1")) {
		t.Fatal("not stored")
	}
	// An entry written again without its output keeps its owner.
	before.lockDisk()
	before.maxBytes = 1
	for _, e := range before.oldestFirst() {
		if err := before.strip(e); err != nil {
			t.Fatal(err)
		}
	}
	before.disk.Unlock()

	if got := replayedIDs(outboxOf(dir, "agent-a")); len(got) != 3 {
		t.Fatalf("the same enrolment replays %v, want all three", got)
	}
	mustPut(t, before, testResult("mon-1-put")) // the replay above sent mon-1 and let go of it
	after := outboxOf(dir, "agent-b")
	mustPut(t, after, testResult(testUUID(3)))
	if got := replayedIDs(after); !reflect.DeepEqual(got, []string{testUUID(3)}) {
		t.Fatalf("after a new enrolment %v is sent, want only its own result", got)
	}
	if after.has(testUUID(1)) {
		t.Fatal("a result of the previous enrolment counts as stored")
	}
	if got := replayedIDs(outboxOf(dir, "agent-a")); len(got) != 0 {
		t.Fatalf("%v would still be sent", got)
	}
}

// Entries an older release left name no agent. They are sent as before, unless
// the command store says that the device was enrolled again since.
func TestResultsWithoutAnOwner(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "outbox")
	mustPut(t, newResultOutbox(dir), testResult(testUUID(1)))
	raw, err := os.ReadFile(filepath.Join(dir, testUUID(1)+".json"))
	if err != nil || strings.Contains(string(raw), "agentId") {
		t.Fatalf("setup: %s, %v", raw, err)
	}
	o := outboxOf(dir, "agent-b")
	mustPut(t, o, testResult(testUUID(2)))
	if got := replayedIDs(o); len(got) != 2 {
		t.Fatalf("sent %v, want both", got)
	}
	o.setAsideUnowned()
	if got := replayedIDs(o); !reflect.DeepEqual(got, []string{testUUID(2)}) {
		t.Fatalf("sent %v after a new enrolment, want only its own result", got)
	}
	if left := jsonFilesIn(t, dir); len(left) != 1 {
		t.Fatalf("files %v", left)
	}
	var none websocket.CommandResult
	if got, ok := o.Get(testUUID(1)); ok || !reflect.DeepEqual(got, none) {
		t.Fatalf("Get = %+v, %v", got, ok)
	}
}
