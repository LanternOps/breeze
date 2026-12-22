package heartbeat

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/breeze-rmm/agent/internal/pamlifetime"
	"github.com/breeze-rmm/agent/internal/websocket"
	"github.com/breeze-rmm/agent/internal/wire"
)

// newTestResultOutbox returns an outbox rooted at a fresh temp dir with
// a deterministic, strictly-increasing clock so enqueue ordering (used by
// the cap-eviction "oldest first" contract) never depends on wall-clock
// resolution.
func newTestResultOutbox(t *testing.T) *resultOutbox {
	t.Helper()
	o := newResultOutbox(filepath.Join(t.TempDir(), "outbox"))

	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	tick := 0
	o.nowFn = func() time.Time {
		tick++
		return base.Add(time.Duration(tick) * time.Second)
	}
	return o
}

func testResult(commandID string) websocket.CommandResult {
	return websocket.CommandResult{
		Type:      "command_result",
		CommandID: commandID,
		Status:    "completed",
		Result:    "ok",
	}
}

func TestResultOutbox_EnqueueFlushRoundTrip_SendSucceeds(t *testing.T) {
	o := newTestResultOutbox(t)
	result := testResult("cmd-1")
	o.Enqueue(result)

	entries, err := os.ReadDir(o.dir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected 1 persisted entry after Enqueue, got %v (err=%v)", entries, err)
	}

	var delivered []websocket.CommandResult
	o.Replay(func(r websocket.CommandResult) error {
		delivered = append(delivered, r)
		return nil
	}, nil)

	if len(delivered) != 1 || delivered[0].CommandID != "cmd-1" {
		t.Fatalf("Flush delivered %v, want [cmd-1]", delivered)
	}

	settleDisk(o)
	entries, err = os.ReadDir(o.dir)
	if err != nil || len(entries) != 0 {
		t.Fatalf("expected file removed after successful send, got %v (err=%v)", entries, err)
	}
}

func TestResultOutbox_SendFails_EntryRetainedForNextFlush(t *testing.T) {
	o := newTestResultOutbox(t)
	o.Enqueue(testResult("cmd-retry"))

	var attempts int
	o.Replay(func(r websocket.CommandResult) error {
		attempts++
		return errors.New("send channel full")
	}, nil)
	if attempts != 1 {
		t.Fatalf("expected 1 send attempt, got %d", attempts)
	}

	entries, err := os.ReadDir(o.dir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected entry retained after failed send, got %v (err=%v)", entries, err)
	}

	// A later Flush (e.g. next reconnect), this time succeeding, delivers it.
	var delivered []websocket.CommandResult
	o.Replay(func(r websocket.CommandResult) error {
		delivered = append(delivered, r)
		return nil
	}, nil)
	if len(delivered) != 1 || delivered[0].CommandID != "cmd-retry" {
		t.Fatalf("retried Flush delivered %v, want [cmd-retry]", delivered)
	}

	settleDisk(o)
	entries, err = os.ReadDir(o.dir)
	if err != nil || len(entries) != 0 {
		t.Fatalf("expected entry removed after eventual success, got %v (err=%v)", entries, err)
	}
}

func TestResultOutbox_NoDurableRoot_TwentyFirstEnqueueEvictsOldest(t *testing.T) {
	o := newTestResultOutbox(t)
	o.disableDurability()

	for i := 1; i <= 20; i++ {
		o.Enqueue(testResult(fmt.Sprintf("cmd-%02d", i)))
	}
	entries, err := os.ReadDir(o.dir)
	if err != nil || len(entries) != 20 {
		t.Fatalf("expected 20 pending entries at cap, got %d (err=%v)", len(entries), err)
	}

	// 21st enqueue must evict the oldest (cmd-01), not any other entry.
	o.Enqueue(testResult("cmd-21"))

	entries, err = os.ReadDir(o.dir)
	if err != nil || len(entries) != 20 {
		t.Fatalf("expected pending count to stay capped at 20, got %d (err=%v)", len(entries), err)
	}
	if _, err := os.Stat(o.entryPath("cmd-01")); !os.IsNotExist(err) {
		t.Fatalf("expected oldest entry cmd-01 to be evicted, stat err=%v", err)
	}
	if _, err := os.Stat(o.entryPath("cmd-02")); err != nil {
		t.Fatalf("expected second-oldest entry cmd-02 to survive, stat err=%v", err)
	}
	if _, err := os.Stat(o.entryPath("cmd-21")); err != nil {
		t.Fatalf("expected newly enqueued cmd-21 to be present, stat err=%v", err)
	}
}

func TestResultOutbox_CapAndAgeNeverTouchPamReconciliationNamespace(t *testing.T) {
	root := filepath.Join(t.TempDir(), "outbox")
	pamOutbox := newPamReconciliationOutbox(root)
	pamObservation := testPamObservation(testPamObservationID)
	pamObservation.State = pamlifetime.ResultFailed
	if err := pamOutbox.Enqueue(testPamCommandID, pamObservation); err != nil {
		t.Fatal(err)
	}

	ordinary := newResultOutbox(root)
	ordinary.maxPending = 5 // reach the cap without 257 synced writes
	base := time.Date(2026, 8, 26, 12, 0, 0, 0, time.UTC)
	tick := 0
	ordinary.nowFn = func() time.Time {
		tick++
		return base.Add(time.Duration(tick) * time.Hour)
	}
	for i := 0; i <= ordinary.maxPending; i++ {
		ordinary.Enqueue(testResult(fmt.Sprintf("ordinary-%02d", i)))
	}
	ordinary.nowFn = func() time.Time { return base.Add(resultOutboxMaxAge + 100*time.Hour) }
	ordinary.Replay(func(websocket.CommandResult) error { return nil }, nil)

	snapshot, err := newPamReconciliationOutbox(root).Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Pending) != 1 || snapshot.Pending[0].Observation.ObservationID != testPamObservationID {
		t.Fatalf("ordinary eviction changed PAM namespace: %+v", snapshot)
	}
}

func TestResultOutbox_ExpiredEntriesSkippedAndRemovedOnFlush(t *testing.T) {
	// Real clock here (not the synthetic one from newTestResultOutbox):
	// the age check compares the persisted EnqueuedAt against wall-clock time,
	// so both sides of the comparison need to agree on what "now" means.
	o := newResultOutbox(filepath.Join(t.TempDir(), "outbox"))
	if err := os.MkdirAll(o.dir, 0700); err != nil {
		t.Fatal(err)
	}

	// Hand-write an entry older than the 48h cap, bypassing Enqueue (which
	// always stamps "now") so the age check is exercised directly.
	expired := resultOutboxEntry{
		EnqueuedAt: time.Now().Add(-49 * time.Hour),
		Result:     testResult("cmd-expired"),
	}
	payload, err := json.Marshal(expired)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(o.entryPath("cmd-expired"), payload, 0600); err != nil {
		t.Fatal(err)
	}

	// A fresh, non-expired entry via the normal path.
	o.Enqueue(testResult("cmd-fresh"))

	var delivered []string
	o.Replay(func(r websocket.CommandResult) error {
		delivered = append(delivered, r.CommandID)
		return nil
	}, nil)

	if len(delivered) != 1 || delivered[0] != "cmd-fresh" {
		t.Fatalf("Flush delivered %v, want only [cmd-fresh] (expired entry must be skipped, not sent)", delivered)
	}
	if _, err := os.Stat(o.entryPath("cmd-expired")); !os.IsNotExist(err) {
		t.Fatalf("expected expired entry to be removed from disk, stat err=%v", err)
	}
}

func TestResultOutbox_EnqueueRejectsEmptyCommandID(t *testing.T) {
	o := newTestResultOutbox(t)
	o.Enqueue(websocket.CommandResult{Type: "command_result", Status: "completed"})

	if _, err := os.Stat(o.dir); !os.IsNotExist(err) {
		entries, _ := os.ReadDir(o.dir)
		if len(entries) != 0 {
			t.Fatalf("expected no persisted entry for empty commandId, got %v", entries)
		}
	}
}

// TestResultOutbox_RejectsUnsafeCommandID proves the path-traversal
// hardening (FIX 8): a server-supplied CommandID that is not a single,
// non-traversing path element is refused before any file is written, so it can
// never redirect the write outside the outbox directory.
func TestResultOutbox_RejectsUnsafeCommandID(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "outbox")
	o := newResultOutbox(dir)

	unsafe := []string{"../escape", "../../etc/x", "a/b", `a\b`, "..", ".", "", "   "}
	for _, id := range unsafe {
		if safeOutboxFilenameID(id) {
			t.Fatalf("safeOutboxFilenameID(%q) = true, want false", id)
		}
		o.Enqueue(testResult(id))
	}

	// Nothing persisted inside the outbox dir.
	if entries, err := os.ReadDir(dir); err == nil && len(entries) != 0 {
		t.Fatalf("expected no persisted entries for unsafe IDs, got %v", entries)
	}
	// Nothing escaped one level up either — "../escape" would land at
	// root/escape.json if the traversal weren't rejected.
	if _, err := os.Stat(filepath.Join(root, "escape.json")); !os.IsNotExist(err) {
		t.Fatalf("path traversal wrote outside outbox dir: stat err=%v", err)
	}

	// Sanity: a safe ID still persists normally.
	o.Enqueue(testResult("cmd-ok"))
	if _, err := os.Stat(o.entryPath("cmd-ok")); err != nil {
		t.Fatalf("expected safe entry cmd-ok persisted, stat err=%v", err)
	}
}

// TestResultOutbox_FlushDeliversOldestFirst proves multi-entry flush
// ordering: three enqueued entries are delivered oldest-first in a single
// Flush.
func TestResultOutbox_FlushDeliversOldestFirst(t *testing.T) {
	o := newTestResultOutbox(t) // strictly-increasing synthetic clock

	for _, id := range []string{"cmd-a", "cmd-b", "cmd-c"} {
		o.Enqueue(testResult(id))
	}

	var order []string
	o.Replay(func(r websocket.CommandResult) error {
		order = append(order, r.CommandID)
		return nil
	}, nil)

	want := []string{"cmd-a", "cmd-b", "cmd-c"}
	if !reflect.DeepEqual(order, want) {
		t.Fatalf("flush delivery order = %v, want %v", order, want)
	}
	settleDisk(o)
	if entries, err := os.ReadDir(o.dir); err != nil || len(entries) != 0 {
		t.Fatalf("expected all entries removed after successful flush, got %v (err=%v)", entries, err)
	}
}

// TestResultOutbox_FlushMixedSuccessFailSuccess proves that within one
// Flush a middle entry whose send fails is retained while the entries around it
// (which succeed) are delivered and removed — and that a later Flush picks up
// the retained one.
func TestResultOutbox_FlushMixedSuccessFailSuccess(t *testing.T) {
	o := newTestResultOutbox(t)

	for _, id := range []string{"cmd-1", "cmd-2", "cmd-3"} {
		o.Enqueue(testResult(id))
	}

	var attempted []string
	o.Replay(func(r websocket.CommandResult) error {
		attempted = append(attempted, r.CommandID)
		if r.CommandID == "cmd-2" {
			return errors.New("transient send failure")
		}
		return nil
	}, nil)

	settleDisk(o)
	if want := []string{"cmd-1", "cmd-2", "cmd-3"}; !reflect.DeepEqual(attempted, want) {
		t.Fatalf("flush attempted %v, want all three oldest-first %v", attempted, want)
	}
	if _, err := os.Stat(o.entryPath("cmd-1")); !os.IsNotExist(err) {
		t.Fatalf("cmd-1 (succeeded) should be removed, stat err=%v", err)
	}
	if _, err := os.Stat(o.entryPath("cmd-3")); !os.IsNotExist(err) {
		t.Fatalf("cmd-3 (succeeded) should be removed, stat err=%v", err)
	}
	if _, err := os.Stat(o.entryPath("cmd-2")); err != nil {
		t.Fatalf("cmd-2 (failed) should be retained for retry, stat err=%v", err)
	}

	// Next flush (e.g. next reconnect) delivers the retained cmd-2.
	var delivered []string
	o.Replay(func(r websocket.CommandResult) error {
		delivered = append(delivered, r.CommandID)
		return nil
	}, nil)
	if len(delivered) != 1 || delivered[0] != "cmd-2" {
		t.Fatalf("second flush delivered %v, want [cmd-2]", delivered)
	}
}

// ---------- kept until acknowledged (#14621) ----------

// testUUID returns a distinct UUID per n: only such ids are kept until the
// server acknowledges them.
func testUUID(n int) string { return fmt.Sprintf("00000000-0000-4000-8000-%012d", n) }

func mustPut(t *testing.T, o *resultOutbox, r websocket.CommandResult) {
	t.Helper()
	if err := o.Put("run_script", r); err != nil {
		t.Fatalf("Put(%s): %v", r.CommandID, err)
	}
}

// ackOnSocket is the server's ack for a frame that carried the stored result.
func ackOnSocket(o *resultOutbox, id string) {
	meta, _ := o.lookup(id)
	o.Ack(id, meta.gen)
	settleDisk(o)
}

// settleDisk waits until the files of answered entries are gone.
func settleDisk(o *resultOutbox) { o.lockDisk(); o.disk.Unlock() }

// storedGen is what the websocket client learns when it sends r.
func storedGen(t *testing.T, o *resultOutbox, r websocket.CommandResult) uint64 {
	t.Helper()
	r.Type = "command_result"
	_, data, err := websocket.EncodeResultForWire(r)
	if err != nil {
		t.Fatal(err)
	}
	return o.Stored(r, data)
}

func replayedIDs(o *resultOutbox) []string {
	var ids []string
	o.Replay(func(r websocket.CommandResult) error { ids = append(ids, r.CommandID); return nil }, nil)
	return ids
}

func waitForEmptyOutbox(t *testing.T, o *resultOutbox) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		left := jsonFilesIn(t, o.dir)
		if len(left) == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("outbox still holds %v", left)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestPutFsyncsFileAndDirectoryBeforeReturning(t *testing.T) {
	o := newTestResultOutbox(t)
	id := testUUID(1)
	var steps []string
	o.faultFn = func(step string) error {
		steps = append(steps, step)
		_, err := os.Stat(o.entryPath(id))
		if published := err == nil; published != (step == "fsync-dir") {
			t.Errorf("at %q the entry is visible = %v", step, published)
		}
		return nil
	}
	o.syncFile = func(f *os.File) error {
		steps = append(steps, "synced "+filepath.Base(f.Name()))
		return f.Sync()
	}
	o.syncDir = func(dir string) error {
		steps = append(steps, "synced "+filepath.Base(dir))
		return syncOutboxDir(dir)
	}
	mustPut(t, o, testResult(id))
	if want := []string{"write", "fsync-file", "synced " + id + ".json.tmp", "rename", "fsync-dir", "synced outbox"}; !reflect.DeepEqual(steps, want) {
		t.Fatalf("steps = %v, want %v", steps, want)
	}

	// A failed flush of either is a failed Put, never a silent success.
	for _, step := range []string{"write", "fsync-file", "rename", "fsync-dir"} {
		o.faultFn = func(s string) error {
			if s == step {
				return errors.New("no space left on device")
			}
			return nil
		}
		if err := o.Put("run_script", testResult(testUUID(2))); err == nil {
			t.Errorf("Put reported success although %q failed", step)
		}
		if tmps, _ := filepath.Glob(filepath.Join(o.dir, "*.tmp")); len(tmps) != 0 {
			t.Errorf("after a failed %q: leftover %v", step, tmps)
		}
	}
}

func TestFlushNoLongerDeletesOnSend(t *testing.T) {
	o := newTestResultOutbox(t)
	mustPut(t, o, testResult(testUUID(1)))
	for range 2 {
		if got := replayedIDs(o); !reflect.DeepEqual(got, []string{testUUID(1)}) {
			t.Fatalf("replay sent %v, want the unacknowledged result every time", got)
		}
	}
}

func TestAckDeletesEntry(t *testing.T) {
	o := newTestResultOutbox(t)
	mustPut(t, o, testResult(testUUID(1)))
	mustPut(t, o, testResult(testUUID(2)))
	ackOnSocket(o, testUUID(1))
	o.Ack("never-stored", 1)
	if got := replayedIDs(o); !reflect.DeepEqual(got, []string{testUUID(2)}) {
		t.Fatalf("replay sent %v, want only the unacknowledged result", got)
	}
	if o.total != o.index[testUUID(2)].size {
		t.Fatalf("total = %d after the ack, want %d", o.total, o.index[testUUID(2)].size)
	}
}

// An acknowledgement of the content stored first must not delete what
// replaced it (a REST answer for a refusal, arriving after the real result).
func TestAckGenerationLeavesANewerEntry(t *testing.T) {
	o := newTestResultOutbox(t)
	first, err := o.put("run_script", testResult(testUUID(1)), true)
	if err != nil {
		t.Fatal(err)
	}
	second, err := o.put("run_script", testResult(testUUID(1)), true)
	if err != nil {
		t.Fatal(err)
	}
	o.scan() // a replay's rescan keeps generations
	o.Ack(testUUID(1), first)
	if !o.has(testUUID(1)) {
		t.Fatal("an answer to the first content deleted the second")
	}
	o.Ack(testUUID(1), second)
	if o.has(testUUID(1)) {
		t.Fatal("the entry survived its own acknowledgement")
	}
}

// A refusal of a second delivery never replaces the stored result of the
// delivery that ran the command; the other way round it does.
func TestRefusalNeverReplacesAResult(t *testing.T) {
	o := newTestResultOutbox(t)
	refusal := websocket.CommandResult{CommandID: testUUID(1), Status: "failed", Error: "refused"}
	for _, first := range []struct {
		r    websocket.CommandResult
		real bool
	}{{refusal, false}, {testResult(testUUID(1)), true}, {refusal, false}} {
		if _, err := o.put("run_script", first.r, first.real); err != nil {
			t.Fatal(err)
		}
	}
	got, ok := o.Get(testUUID(1))
	if !ok || got.Status != "completed" {
		t.Fatalf("stored = %+v (%v), want the real result", got, ok)
	}
}

func TestBoundsStripBodiesPastTotalBytes(t *testing.T) {
	if resultOutboxMaxBytes != 64<<20 {
		t.Fatalf("size limit = %d, want 64 MiB", resultOutboxMaxBytes)
	}
	o := newTestResultOutbox(t)
	o.maxBytes = 5_000
	body := strings.Repeat("x", 2_000)
	for i := 1; i <= 3; i++ {
		r := testResult(testUUID(i))
		r.Status, r.ExitCode, r.Error = "failed", 7, "boom"
		r.Stdout, r.Stderr = body, "warn"
		mustPut(t, o, r)
	}
	if o.total > o.maxBytes {
		t.Fatalf("total = %d, over the limit of %d", o.total, o.maxBytes)
	}
	oldest, _ := o.Get(testUUID(1))
	if oldest.Stdout != "" || oldest.Stderr != "" || oldest.Result != nil {
		t.Errorf("oldest entry kept its bodies: %+v", oldest)
	}
	if oldest.Status != "failed" || oldest.ExitCode != 7 ||
		!strings.HasPrefix(oldest.Error, "boom") || !strings.Contains(oldest.Error, strippedDetailNote) {
		t.Errorf("stripped entry = %+v, want status, exit code and error kept and the drop noted", oldest)
	}
	for i := 2; i <= 3; i++ {
		if r, _ := o.Get(testUUID(i)); r.Stdout != body {
			t.Errorf("entry %d lost its output although dropping the oldest was enough", i)
		}
	}
	// Its age still counts from when it was first stored.
	if !o.index[testUUID(1)].enqueuedAt.Before(o.index[testUUID(2)].enqueuedAt) {
		t.Error("stripping renewed the entry's age")
	}
}

// The server refuses a whole result over an error longer than 10,000
// characters, so the note must not push a long one past that.
func TestStripKeepsTheErrorWithinTheServerLimit(t *testing.T) {
	r := stripBodies(websocket.CommandResult{Status: "failed", Error: strings.Repeat("é", 5_000), Stdout: "x"})
	if n := len(r.Error); n > 10_000 {
		t.Fatalf("error is %d bytes, over the server's limit", n)
	}
	if !utf8.ValidString(r.Error) {
		t.Fatal("the cut left invalid UTF-8")
	}
}

func TestBoundsEvictNonUUIDFirstThenOldest(t *testing.T) {
	if resultOutboxMaxPending != 256 {
		t.Fatalf("count limit = %d, want 256", resultOutboxMaxPending)
	}
	o := newTestResultOutbox(t)
	o.maxPending = 3
	mustPut(t, o, testResult(testUUID(1)))
	mustPut(t, o, testResult(testUUID(2)))
	o.Enqueue(testResult("mon-1")) // newer than both, still the first to go
	mustPut(t, o, testResult(testUUID(3)))
	if o.has("mon-1") || !o.has(testUUID(1)) {
		t.Fatal("the rowless monitor result should be evicted before a tracked one")
	}
	mustPut(t, o, testResult(testUUID(4)))
	if o.has(testUUID(1)) || !o.has(testUUID(2)) || !o.has(testUUID(4)) {
		t.Fatal("then the oldest should go, and never the new one")
	}
	if n := o.evicted.Load(); n != 2 {
		t.Fatalf("evicted counter = %d, want 2", n)
	}
}

func TestEntriesOlderThanSevenDaysAreDropped(t *testing.T) {
	o := newResultOutbox(filepath.Join(t.TempDir(), "outbox"))
	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	at := func(d time.Duration) { o.nowFn = func() time.Time { return base.Add(d) } }
	at(0)
	mustPut(t, o, testResult(testUUID(1)))
	at(24 * time.Hour)
	mustPut(t, o, testResult(testUUID(2)))

	at(7 * 24 * time.Hour)
	if got := replayedIDs(o); len(got) != 2 {
		t.Fatalf("replay at seven days sent %v, want both", got)
	}
	at(7*24*time.Hour + time.Second)
	if got := replayedIDs(o); !reflect.DeepEqual(got, []string{testUUID(2)}) {
		t.Fatalf("replay past seven days sent %v, want only the younger", got)
	}
	at(8*24*time.Hour + time.Second)
	mustPut(t, o, testResult(testUUID(3)))
	if got := jsonFilesIn(t, o.dir); len(got) != 1 {
		t.Fatalf("a store left %v, want the expired entry gone too", got)
	}
}

func TestNoDurableRootKeepsTodaysBehaviour(t *testing.T) {
	o := newTestResultOutbox(t)
	o.disableDurability()
	if err := o.Put("run_script", testResult(testUUID(1))); !errors.Is(err, errOutboxNotDurable) {
		t.Fatalf("Put = %v, want errOutboxNotDurable", err)
	}
	if left := jsonFilesIn(t, o.dir); len(left) != 0 {
		t.Fatalf("Put stored %v without a durable root", left)
	}
	if o.maxPending != 20 || o.maxAge != 48*time.Hour {
		t.Fatalf("limits = %d / %v, want 20 / 48h", o.maxPending, o.maxAge)
	}
	if !o.Enqueue(testResult(testUUID(1))) || storedGen(t, o, testResult(testUUID(1))) != 0 {
		t.Fatal("a failed send must still reach the outbox, and not count as kept until acknowledged")
	}
	if got := replayedIDs(o); len(got) != 1 {
		t.Fatalf("replay sent %v", got)
	}
	settleDisk(o)
	if left := jsonFilesIn(t, o.dir); len(left) != 0 {
		t.Fatalf("%v left after a successful send", left)
	}
}

func TestStatusOnlyAtRestTypeKeepsStatusExitCodeAndErrorOnly(t *testing.T) {
	o := newTestResultOutbox(t)
	o.statusOnlyAtRest = map[string]bool{"secret_type": true}
	r := websocket.CommandResult{CommandID: testUUID(1), Status: "failed", ExitCode: 3, Error: "boom",
		Stdout: "hunter2", Stderr: "hunter2", Result: map[string]any{"password": "hunter2"}}
	want := websocket.CommandResult{Type: "command_result", CommandID: testUUID(1), Status: "failed", ExitCode: 3, Error: "boom"}
	if err := o.Put("secret_type", r); err != nil {
		t.Fatal(err)
	}
	if got, _ := o.Get(testUUID(1)); !reflect.DeepEqual(got, want) {
		t.Fatalf("stored %+v, want %+v", got, want)
	}

	// The fallback after a failed Put is not told the type.
	r.CommandID = testUUID(2)
	o.faultFn = func(string) error { return errors.New("disk full") }
	if err := o.Put("secret_type", r); err == nil {
		t.Fatal("Put succeeded on a full disk")
	}
	o.faultFn = nil
	o.Enqueue(r)
	raw, err := os.ReadFile(o.entryPath(testUUID(2)))
	if err != nil || strings.Contains(string(raw), "hunter2") {
		t.Fatalf("the fallback wrote the body to disk (%v): %s", err, raw)
	}
}

func TestStatusOnlyAtRestListShipsEmpty(t *testing.T) {
	if len(statusOnlyAtRestTypes) != 0 {
		t.Fatalf("statusOnlyAtRestTypes = %v; adding a type is a reviewed decision (#14621, decision 6)", statusOnlyAtRestTypes)
	}
}

// The server bounds the structured body per result; what is stored is what
// would be sent.
func TestPutBoundsAnOversizeOrUnencodableBody(t *testing.T) {
	o := newTestResultOutbox(t)
	for i, body := range []any{strings.Repeat("x", wire.CommandResultBudget+1), map[string]any{"nan": math.NaN()}} {
		r := testResult(testUUID(i + 1))
		r.Result = body
		mustPut(t, o, r)
		got, ok := o.Get(r.CommandID)
		if !ok || got.Status != "completed" || o.index[r.CommandID].size > 4096 {
			t.Errorf("body %d: found %v, status %q, %d bytes stored", i, ok, got.Status, o.index[r.CommandID].size)
		}
	}
}

// A stored body goes back to the server with its numbers as they were.
func TestStoredResultKeepsLargeIntegers(t *testing.T) {
	o := newTestResultOutbox(t)
	r := testResult(testUUID(1))
	r.Result = map[string]any{"bytes": uint64(18446744073709551615)}
	mustPut(t, o, r)
	got, _ := o.Get(testUUID(1))
	encoded, _ := json.Marshal(got.Result)
	if string(encoded) != `{"bytes":18446744073709551615}` {
		t.Fatalf("body after a round trip = %s", encoded)
	}
}

func TestDamagedEntryMovedAsideOthersReplayed(t *testing.T) {
	o := newTestResultOutbox(t)
	mustPut(t, o, testResult(testUUID(1)))
	mustPut(t, o, testResult(testUUID(2)))
	mustPut(t, o, testResult(testUUID(3)))
	raw, err := os.ReadFile(o.entryPath(testUUID(1)))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(o.entryPath(testUUID(1)), raw[:len(raw)/2], 0600); err != nil { // truncated
		t.Fatal(err)
	}
	wrong := strings.Replace(string(raw), testUUID(1), testUUID(9), 1)
	if err := os.WriteFile(o.entryPath(testUUID(2)), []byte(wrong), 0600); err != nil { // another command's
		t.Fatal(err)
	}

	reopened := newResultOutbox(o.dir)
	reopened.nowFn = o.nowFn
	if got := replayedIDs(reopened); !reflect.DeepEqual(got, []string{testUUID(3)}) {
		t.Fatalf("replay sent %v, want only the intact entry", got)
	}
	for _, id := range []string{testUUID(1), testUUID(2)} {
		if _, err := os.Stat(reopened.entryPath(id) + damagedEntrySuffix); err != nil {
			t.Errorf("damaged entry %s not moved aside: %v", id, err)
		}
	}

	// Moved-aside entries are bounded in number and age.
	for i := 10; i < 10+2*damagedEntryMax; i++ {
		if err := os.WriteFile(reopened.entryPath(testUUID(i))+damagedEntrySuffix, []byte("x"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	count := func() int {
		m, _ := filepath.Glob(filepath.Join(reopened.dir, "*"+damagedEntrySuffix))
		return len(m)
	}
	reopened.nowFn = time.Now
	reopened.scan()
	if n := count(); n != damagedEntryMax {
		t.Fatalf("%d damaged entries kept, want %d", n, damagedEntryMax)
	}
	reopened.nowFn = func() time.Time { return time.Now().Add(resultOutboxMaxAge + time.Hour) }
	reopened.scan()
	if n := count(); n != 0 {
		t.Fatalf("%d damaged entries kept past the age limit", n)
	}
}

// previousReleaseOutboxEntry is a frozen copy of the envelope the release
// before #14621 decodes. Never change it with the code: it is what proves an
// agent downgraded with results on disk can still deliver them.
type previousReleaseOutboxEntry struct {
	EnqueuedAt time.Time `json:"enqueuedAt"`
	Result     struct {
		Type      string `json:"type"`
		CommandID string `json:"commandId"`
		Status    string `json:"status"`
		ExitCode  int    `json:"exitCode"`
		Stdout    string `json:"stdout,omitempty"`
		Stderr    string `json:"stderr,omitempty"`
		Result    any    `json:"result,omitempty"`
		Error     string `json:"error,omitempty"`
	} `json:"result"`
}

func TestEnvelopeReadableByPreviousReleaseDecoder(t *testing.T) {
	root := filepath.Join(t.TempDir(), "outbox")
	o := outboxOf(root, "agent-1")
	r := websocket.CommandResult{CommandID: testUUID(1), Status: "failed", ExitCode: 4, Stdout: "out", Stderr: "err",
		Error: "boom", Result: map[string]any{"a": "b"}}
	mustPut(t, o, r)

	// Where and how the previous release looks: "*.json" directly under
	// <root>/outbox, named by command id.
	matches, err := filepath.Glob(filepath.Join(root, "*.json"))
	if err != nil || len(matches) != 1 || filepath.Base(matches[0]) != testUUID(1)+".json" {
		t.Fatalf("glob = %v (%v)", matches, err)
	}
	raw, err := os.ReadFile(matches[0])
	if err != nil {
		t.Fatal(err)
	}
	var old previousReleaseOutboxEntry
	if err := json.Unmarshal(raw, &old); err != nil {
		t.Fatal(err)
	}
	if time.Since(old.EnqueuedAt) > time.Minute || old.EnqueuedAt.IsZero() {
		t.Errorf("enqueuedAt = %v; the previous release would expire the entry", old.EnqueuedAt)
	}
	got := old.Result
	if got.Type != "command_result" || got.CommandID != testUUID(1) || got.Status != "failed" || got.ExitCode != 4 ||
		got.Stdout != "out" || got.Stderr != "err" || got.Error != "boom" || !reflect.DeepEqual(got.Result, map[string]any{"a": "b"}) {
		t.Errorf("previous release decodes %+v", got)
	}

	// And the other way: what the previous release left is delivered.
	old.Result.CommandID = testUUID(2)
	raw, _ = json.Marshal(old)
	if err := os.WriteFile(filepath.Join(root, testUUID(2)+".json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	if got := replayedIDs(newResultOutbox(root)); len(got) != 2 {
		t.Fatalf("replay after an upgrade sent %v, want both", got)
	}
}

func TestReplayPacer(t *testing.T) {
	now := time.Unix(1_000, 0)
	var slept []time.Duration
	p := newReplayPacer(nil, nil)
	p.nowFn = func() time.Time { return now }
	p.sleep = func(d time.Duration) bool {
		d = max(d, 0)
		slept = append(slept, d)
		now = now.Add(d)
		return true
	}
	for _, size := range []int64{100, 512 << 10, 100, 100} {
		p.wait(size)
	}
	// 10 results/s, and 512 KiB takes half a second at 1 MiB/s.
	want := []time.Duration{0, 100 * time.Millisecond, 500 * time.Millisecond, 100 * time.Millisecond}
	if !reflect.DeepEqual(slept, want) {
		t.Fatalf("waits = %v, want %v", slept, want)
	}

	done := make(chan struct{})
	stopped := newReplayPacer(done, nil)
	stopped.next = time.Now().Add(time.Hour)
	time.AfterFunc(10*time.Millisecond, func() { close(done) })
	if stopped.wait(1) {
		t.Fatal("a stopped pacer allowed a send")
	}
}

// New results are stored and acknowledged while a replay waits.
func TestReplayDoesNotHoldTheLock(t *testing.T) {
	o := newTestResultOutbox(t)
	for i := 1; i <= 3; i++ {
		mustPut(t, o, testResult(testUUID(i)))
	}
	var sent []string
	o.Replay(func(r websocket.CommandResult) error {
		sent = append(sent, r.CommandID)
		if r.CommandID == testUUID(1) {
			ackOnSocket(o, testUUID(1))
			ackOnSocket(o, testUUID(2)) // answered over REST meanwhile
			mustPut(t, o, testResult(testUUID(4)))
		}
		return nil
	}, nil)
	if want := []string{testUUID(1), testUUID(3)}; !reflect.DeepEqual(sent, want) {
		t.Fatalf("replay sent %v, want %v", sent, want)
	}
	o.Replay(func(websocket.CommandResult) error { sent = append(sent, "x"); return errReplayStopped }, nil)
	if len(sent) != 3 {
		t.Fatalf("a stopped replay kept sending: %v", sent)
	}
}

// An ack names only the command id. The websocket client settles an entry only
// with the generation its answered frames carried, which it gets here by
// content: other content under the same id carries none.
func TestStoredKnowsAnEntryByItsContent(t *testing.T) {
	o := newTestResultOutbox(t)
	id := testUUID(1)
	// A struct encodes in field order, and decoded from disk in key order.
	body := struct{ B, A int }{1, 2}
	first := testResult(id)
	first.Result = body
	if n := storedGen(t, o, first); n != 0 {
		t.Fatalf("generation %d for a result that is not stored", n)
	}
	mustPut(t, o, first)
	gen := storedGen(t, o, first)
	if gen == 0 {
		t.Fatal("the stored result is not known by its content")
	}
	fromDisk, ok := o.Get(id)
	if !ok || storedGen(t, o, fromDisk) != gen {
		t.Fatal("the result as a replay sends it is not known as the stored one")
	}
	if storedGen(t, o, first) != gen {
		t.Fatal("reading the entry made the original unknown")
	}

	started := testResult(id)
	started.Result = map[string]any{"started": true}
	interim := first
	interim.Interim = true
	if storedGen(t, o, started) != 0 || storedGen(t, o, interim) != 0 {
		t.Fatal("other content, or an interim reply, passes for the stored result")
	}

	// New content: the answer to the previous one is not its answer.
	mustPut(t, o, testResult(id))
	if storedGen(t, o, first) != 0 {
		t.Fatal("the replaced content still counts as stored")
	}
	o.Ack(id, gen)
	o.Reject(id, gen)
	o.Ack(id, 0)
	if !o.has(id) {
		t.Fatal("the answer to the previous content deleted the new one")
	}

	// Without its output it is still the same result, sent either way.
	gen = storedGen(t, o, testResult(id))
	o.maxBytes = 1
	o.lockDisk()
	o.enforceBounds(id)
	o.disk.Unlock()
	stripped, ok := o.Get(id)
	if !ok || stripped.Result != nil || storedGen(t, o, stripped) != gen || storedGen(t, o, testResult(id)) != gen {
		t.Fatalf("stripped entry = %+v (%v), no longer known", stripped, ok)
	}
	o.Ack(id, gen)
	if o.has(id) {
		t.Fatal("its own ack left it")
	}
}

func TestRejectedResultIsMovedAside(t *testing.T) {
	o := newTestResultOutbox(t)
	mustPut(t, o, testResult(testUUID(1)))
	settleDisk(o)
	o.nowFn = time.Now
	o.Reject(testUUID(1), storedGen(t, o, testResult(testUUID(1))))
	if o.has(testUUID(1)) || o.total != 0 {
		t.Fatal("a result the server cannot parse would be replayed on every connect")
	}
	if _, err := os.Stat(o.entryPath(testUUID(1)) + damagedEntrySuffix); err != nil {
		t.Fatalf("not kept for diagnosis: %v", err)
	}
}

// After a failed Put, an older entry for the id must not pass for the new
// result: Enqueue would report it safe and a replay would send the old one.
func TestFailedPutDoesNotLeaveAnOlderEntryInItsPlace(t *testing.T) {
	o := newTestResultOutbox(t)
	if _, err := o.put("run_script", websocket.CommandResult{CommandID: testUUID(1), Status: "failed", Error: "refused"}, false); err != nil {
		t.Fatal(err)
	}
	o.faultFn = func(string) error { return errors.New("disk full") }
	if err := o.Put("run_script", testResult(testUUID(1))); err == nil {
		t.Fatal("Put succeeded on a full disk")
	}
	o.faultFn = nil
	if !o.Enqueue(testResult(testUUID(1))) {
		t.Fatal("Enqueue failed")
	}
	if got, _ := o.Get(testUUID(1)); got.Status != "completed" {
		t.Fatalf("stored = %+v, want the real result", got)
	}
}

// An entry that cannot be read right now (a lock, a permission problem) is
// still a stored result: nothing may be written over it, and the next replay
// tries it again.
func TestUnreadableEntryIsNotOverwritten(t *testing.T) {
	o := newTestResultOutbox(t)
	mustPut(t, o, testResult(testUUID(1)))
	path := o.entryPath(testUUID(1))
	saved := path + ".saved"
	if err := os.Rename(path, saved); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0700); err != nil { // reads fail on every platform
		t.Fatal(err)
	}
	reopened := newResultOutbox(o.dir)
	reopened.nowFn = o.nowFn
	if !reopened.has(testUUID(1)) || !reopened.enqueue("run_script", websocket.CommandResult{CommandID: testUUID(1), Status: "failed"}) {
		t.Fatal("an unreadable entry does not count as stored")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(saved, path); err != nil {
		t.Fatal(err)
	}
	if got := replayedIDs(reopened); !reflect.DeepEqual(got, []string{testUUID(1)}) {
		t.Fatalf("replay once readable sent %v", got)
	}
}
