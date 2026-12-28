package heartbeat

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/secmem"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// A disk that takes a write and then hangs in its flush. Nothing the websocket
// client needs to stay alive may wait for it (#14621).

// stallDisk makes the next flush of an entry hang until release is called, and
// starts one by storing the result of blockedID. stored closes when that Put
// returns.
func stallDisk(t *testing.T, o *resultOutbox, blockedID string) (release func(), stored <-chan struct{}) {
	t.Helper()
	hung, resume, done := make(chan struct{}, 64), make(chan struct{}), make(chan struct{})
	o.syncFile = func(f *os.File) error {
		hung <- struct{}{}
		<-resume
		return f.Sync()
	}
	go func() {
		defer close(done)
		if err := o.Put("run_script", testResult(blockedID)); err != nil {
			t.Errorf("Put(%s): %v", blockedID, err)
		}
	}()
	select {
	case <-hung:
	case <-time.After(time.Minute):
		t.Fatal("setup: the flush never started")
	}
	released := false
	release = func() {
		if !released {
			released = true
			close(resume)
		}
	}
	t.Cleanup(func() { release(); <-done })
	return release, done
}

// write sends frame on the newest connection.
func (f *fakeAPI) write(t *testing.T, frame map[string]any) {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	if err := f.conns[len(f.conns)-1].WriteJSON(frame); err != nil {
		t.Fatal(err)
	}
}

const probeType = "test_probe_cmd"

var probes atomic.Int32

// probeReadPump sends a command and reports whether the agent ran it in time.
// The id is not a UUID, so running it touches no disk.
func probeReadPump(t *testing.T, api *fakeAPI) bool {
	t.Helper()
	ran := make(chan struct{}, 1)
	handlerRegistry[probeType] = func(*Heartbeat, Command) tools.CommandResult {
		ran <- struct{}{}
		return completed()
	}
	api.write(t, map[string]any{"id": fmt.Sprintf("probe-%d", probes.Add(1)), "type": probeType})
	select {
	case <-ran:
		return true
	case <-time.After(30 * time.Second):
		return false
	}
}

// connectedWithOneUnanswered returns an agent that sent the stored result of
// testUUID(2) and has no answer for it.
func connectedWithOneUnanswered(t *testing.T) (*Heartbeat, *fakeAPI) {
	t.Helper()
	api := newFakeAPI(t, false, restStatus(503, `{}`))
	h := newDeliveryHeartbeat(t, api.URL, filepath.Join(t.TempDir(), "outbox"), nil)
	mustPut(t, h.resultOutbox, testResult(testUUID(2)))
	connectWS(t, h, api.URL)
	awaitCond(t, "the stored result on the wire", func() bool { return len(api.framesFor(testUUID(2))) == 1 })
	return h, api
}

func TestSlowFlushDoesNotStopTheReadPump(t *testing.T) {
	for name, answer := range map[string]map[string]any{
		"ack":       {"type": "ack", "commandId": testUUID(2)},
		"rejection": {"type": "error", "code": "INVALID_MESSAGE", "messageType": "command_result", "commandId": testUUID(2)},
	} {
		t.Run(name, func(t *testing.T) {
			h, api := connectedWithOneUnanswered(t)
			release, stored := stallDisk(t, h.resultOutbox, testUUID(1))
			api.write(t, answer)
			if !probeReadPump(t, api) {
				t.Fatal("no frame is read while the disk is slow: the answer to another result waits for the flush")
			}
			release()
			<-stored
			awaitCond(t, "the answered result to leave the disk", func() bool {
				left := jsonFilesIn(t, h.resultOutbox.dir)
				return len(left) == 1 && strings.Contains(left[0], testUUID(1))
			})
		})
	}
}

// The journal does disk work of its own, and flushes a synthetic result while
// it resolves an entry (the orphan watch, at run time). The ack of another
// result asks the journal about its id.
func TestSlowFlushInTheJournalDoesNotStopTheReadPump(t *testing.T) {
	h, api := connectedWithOneUnanswered(t)
	newCommandJournal(h.commandJournal.dir).Begin(Command{ID: testUUID(3), Type: deliveryTestType}) // a previous process's
	hung, resume := make(chan struct{}, 1), make(chan struct{})
	h.resultOutbox.syncFile = func(f *os.File) error { hung <- struct{}{}; <-resume; return f.Sync() }
	reported := make(chan bool, 1)
	go func() { reported <- h.commandJournal.RecoverOne(testUUID(3), h.resultOutbox) }()
	<-hung
	api.write(t, map[string]any{"type": "ack", "commandId": testUUID(2)})
	alive := probeReadPump(t, api)
	close(resume)
	if !<-reported {
		t.Fatal("the interrupted command was not reported")
	}
	if !alive {
		t.Fatal("no frame is read while the journal waits for the disk")
	}
}

func TestSlowFlushDoesNotStopAReconnect(t *testing.T) {
	h, api := connectedWithOneUnanswered(t)
	release, stored := stallDisk(t, h.resultOutbox, testUUID(1))
	api.write(t, map[string]any{"type": "ack", "commandId": testUUID(2)})
	api.dropConnection()
	awaitCond(t, "a new connection while the disk is slow", func() bool { return api.connections() == 2 })
	if !probeReadPump(t, api) {
		t.Fatal("the new connection reads nothing")
	}
	release()
	<-stored
	awaitCond(t, "the result stored meanwhile to be replayed", func() bool { return len(api.framesFor(testUUID(1))) >= 1 })
}

// Stop hands what is still queued to the outbox. It waits for that, but not
// for ever, and what the disk takes in the end is kept.
func TestSlowFlushDoesNotHoldUpAStop(t *testing.T) {
	h := newDeliveryHeartbeat(t, "http://127.0.0.1:1", filepath.Join(t.TempDir(), "outbox"), nil)
	ws := websocket.New(&websocket.Config{ServerURL: "http://127.0.0.1:1", AgentID: "a", AuthToken: secmem.NewSecureString("t")}, h.HandleCommand)
	h.SetWebSocketClient(ws)
	release, stored := stallDisk(t, h.resultOutbox, testUUID(1))
	if err := ws.SendResult(testResult("mon-1")); err != nil {
		t.Fatal(err)
	}
	stopped := make(chan struct{})
	go func() { ws.Stop(); close(stopped) }()
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("Stop waits for the disk")
	}
	release()
	<-stored
	awaitCond(t, "the queued result to be stored", func() bool { return h.resultOutbox.has("mon-1") })
}

// awaitConnectReplay waits for the end of the replay that the connection of h
// started, so that it does not send what the test stores afterwards.
func awaitConnectReplay(t *testing.T, h *Heartbeat) {
	t.Helper()
	awaitCond(t, "the replay of the new connection to end", func() bool {
		h.replayMu.Lock()
		defer h.replayMu.Unlock()
		return h.replayCtx != nil && h.replayCtx.Err() != nil
	})
}

// The "started" reply of a backup and its outcome share an id. The ack of the
// reply says nothing about the outcome, even when that was stored first.
func TestAckOfAnAdmissionReplyKeepsTheStoredOutcome(t *testing.T) {
	api := newFakeAPI(t, false, restStatus(404, `{}`))
	h := newDeliveryHeartbeat(t, api.URL, filepath.Join(t.TempDir(), "outbox"), nil)
	ws := connectWS(t, h, api.URL)
	awaitConnectReplay(t, h) // else it may send the outcome too, before the reply
	outcome := testResult(testUUID(1))
	mustPut(t, h.resultOutbox, outcome)

	reply := websocket.CommandResult{Type: "command_result", CommandID: testUUID(1), Status: "completed", Result: map[string]any{"started": true}}
	if err := ws.SendResult(reply); err != nil {
		t.Fatal(err)
	}
	awaitCond(t, "the reply on the wire", func() bool { return len(api.framesFor(testUUID(1))) == 1 })
	api.write(t, map[string]any{"type": "ack", "commandId": testUUID(1)})
	if !probeReadPump(t, api) { // the ack is behind us
		t.Fatal("the read pump stopped")
	}
	if got, ok := h.resultOutbox.Get(testUUID(1)); !ok || got.Result != "ok" {
		t.Fatalf("stored = %+v (%v); the ack of the admission reply deleted the outcome", got, ok)
	}

	if err := ws.SendResult(outcome); err != nil {
		t.Fatal(err)
	}
	awaitCond(t, "the outcome on the wire", func() bool { return len(api.framesFor(testUUID(1))) == 2 })
	api.write(t, map[string]any{"type": "ack", "commandId": testUUID(1)})
	waitForEmptyOutbox(t, h.resultOutbox)
}

// desktop_stream_stop runs again under the same id after it failed, and its
// results are only stored when their send failed. The later one counts.
func TestASecondUnsentResultReplacesTheFirst(t *testing.T) {
	o := newTestResultOutbox(t)
	failed := websocket.CommandResult{Type: "command_result", CommandID: testUUID(1), Status: "failed", Error: "stop failed"}
	if !o.Enqueue(failed) || !o.Enqueue(testResult(testUUID(1))) {
		t.Fatal("not stored")
	}
	if got, _ := o.Get(testUUID(1)); got.Status != "completed" {
		t.Fatalf("stored = %+v, want the second result", got)
	}

	// A result stored before its hand-off stays: what fails to send later is
	// the same result, or a refusal that must not hide it.
	mustPut(t, o, testResult(testUUID(2)))
	failed.CommandID = testUUID(2)
	if !o.Enqueue(failed) {
		t.Fatal("not reported as stored")
	}
	if got, _ := o.Get(testUUID(2)); got.Status != "completed" {
		t.Fatalf("stored = %+v, want what Put stored", got)
	}
}

// Only a backup command is answered with an admission reply. Any script may
// print the same JSON, and without a durable directory the retry buffer is the
// only place its unsent result can go.
func TestAScriptPrintingAnAdmissionReplyKeepsItsResult(t *testing.T) {
	for _, body := range []string{`{"started":true}`, `{"queued":true}`} {
		t.Run(body, func(t *testing.T) {
			run := func(cmdType string) *Heartbeat {
				prev, had := handlerRegistry[cmdType]
				handlerRegistry[cmdType] = func(*Heartbeat, Command) tools.CommandResult {
					return tools.CommandResult{Status: "completed", Stdout: body}
				}
				defer func() {
					delete(handlerRegistry, cmdType)
					if had {
						handlerRegistry[cmdType] = prev
					}
				}()
				h := newDeliveryHeartbeat(t, "http://127.0.0.1:1", filepath.Join(t.TempDir(), "outbox"), nil)
				h.resultOutbox.disableDurability()
				h.preserveUndeliveredResult(h.HandleCommand(websocket.Command{ID: testUUID(1), Type: cmdType}))
				h.processCommand(Command{ID: testUUID(2), Type: cmdType}) // REST fails, no websocket
				return h
			}
			h := run(deliveryTestType)
			if !h.resultOutbox.has(testUUID(1)) || !h.resultOutbox.has(testUUID(2)) {
				t.Fatalf("stored = %v; the script's result is lost", jsonFilesIn(t, h.resultOutbox.dir))
			}
			h = run(backupipc.CommandMSSQLBackup)
			if left := jsonFilesIn(t, h.resultOutbox.dir); len(left) != 0 {
				t.Fatalf("stored = %v; an admission reply would pass for the outcome", left)
			}
		})
	}
}

// The new entry is on disk once it is renamed into place, whatever the flush of
// the directory says, so the limits hold then too.
func TestBoundsHoldWhenTheDirectoryFlushFails(t *testing.T) {
	o := newTestResultOutbox(t)
	o.maxPending = 3
	o.syncDir = func(string) error { return errors.New("input/output error") }
	for i := 1; i <= 6; i++ {
		if err := o.Put("run_script", testResult(testUUID(i))); err == nil {
			t.Fatal("Put reported a result safe that was not flushed")
		}
	}
	if n := len(jsonFilesIn(t, o.dir)); n != 3 {
		t.Errorf("%d files, want the limit of 3", n)
	}

	o = newTestResultOutbox(t)
	o.maxBytes = 5_000
	o.syncDir = func(string) error { return errors.New("input/output error") }
	var want []string
	for i := 1; i <= 6; i++ {
		r := testResult(testUUID(i))
		r.Stdout = strings.Repeat("x", 2_000)
		_ = o.Put("run_script", r)
		want = append(want, r.CommandID)
	}
	if o.total > o.maxBytes {
		t.Errorf("total = %d, over the limit of %d", o.total, o.maxBytes)
	}
	if got := replayedIDs(o); !reflect.DeepEqual(got, want) {
		t.Errorf("kept %v, want every status", got)
	}
}

// An answer that arrives while the disk is busy with the same id: the file that
// is left is that of the result nobody answered for.
func TestAckDuringAWriteOfTheSameID(t *testing.T) {
	id := testUUID(1)
	first, second := testResult(id), testResult(id)
	first.Stdout, second.Stdout = strings.Repeat("first ", 500), "second"
	// storedDuring stores first, starts write, and acknowledges first while
	// write hangs in its flush, which then ends with flushErr.
	storedDuring := func(t *testing.T, write func(o *resultOutbox), flushErr error) *resultOutbox {
		t.Helper()
		o := newTestResultOutbox(t)
		mustPut(t, o, first)
		gen := storedGen(t, o, first)
		hung, resume, done := make(chan struct{}, 8), make(chan struct{}), make(chan struct{})
		o.syncFile = func(*os.File) error { hung <- struct{}{}; <-resume; return flushErr }
		go func() { defer close(done); write(o) }()
		<-hung
		o.Ack(id, gen)
		if storedGen(t, o, first) != 0 {
			t.Fatal("still counts as stored after its ack")
		}
		close(resume)
		<-done
		<-o.cleaner.Flushed()
		return o
	}

	t.Run("a new result", func(t *testing.T) {
		o := storedDuring(t, func(o *resultOutbox) { mustPut(t, o, second) }, nil)
		if got, ok := newResultOutbox(o.dir).Get(id); !ok || got.Stdout != "second" {
			t.Fatalf("on disk: %+v (%v), want the result that was not acknowledged", got, ok)
		}
		if storedGen(t, o, second) == 0 {
			t.Fatal("the new result is not known as stored")
		}
	})
	t.Run("a new result that cannot be written", func(t *testing.T) {
		o := storedDuring(t, func(o *resultOutbox) {
			if o.Put("run_script", second) == nil {
				t.Error("Put succeeded")
			}
		}, errors.New("no space left on device"))
		if left := jsonFilesIn(t, o.dir); len(left) != 0 || o.total != 0 {
			t.Fatalf("left %v, total %d; the acknowledged result would be sent again", left, o.total)
		}
	})
	t.Run("the same result without its output", func(t *testing.T) {
		o := storedDuring(t, func(o *resultOutbox) {
			o.maxBytes = 1_000 // enough for the result without its output
			o.lockDisk()
			defer o.disk.Unlock()
			o.enforceBounds("")
		}, nil)
		if left := jsonFilesIn(t, o.dir); len(left) != 0 || o.total != 0 || len(o.index) != 0 {
			t.Fatalf("left %v, index %v, total %d", left, o.index, o.total)
		}
	})
	t.Run("an undelivered result", func(t *testing.T) {
		o := newTestResultOutbox(t)
		o.Enqueue(first)
		o.lockDisk()
		o.Ack(id, storedGen(t, o, first)) // its file is still there
		if o.exists(id) {
			t.Fatal("an answered entry passes for one that cannot be read; the next result would not be stored")
		}
		o.disk.Unlock()
		if !o.Enqueue(second) {
			t.Fatal("not stored")
		}
		if got, ok := o.Get(id); !ok || got.Stdout != "second" {
			t.Fatalf("stored = %+v (%v)", got, ok)
		}
	})
}

// A result whose write to the socket failed is stored off the pumps. If the
// disk is slow, the next connection is up first; its replay waits for it.
func TestAReplayWaitsForResultsStillOnTheirWayToTheDisk(t *testing.T) {
	api := newFakeAPI(t, false, restStatus(503, `{}`))
	h := newDeliveryHeartbeat(t, api.URL, filepath.Join(t.TempDir(), "outbox"), nil)
	ws := newDeliveryClient(h, api.URL)
	store := ws.OnResultWriteFailed
	handed, hold := make(chan string, 1024), make(chan struct{})
	ws.OnResultWriteFailed = func(r websocket.CommandResult) {
		handed <- r.CommandID
		<-hold
		store(r)
	}
	go ws.Start()
	t.Cleanup(ws.Stop)
	awaitCond(t, "the first connection", func() bool { return api.connections() == 1 && ws.IsConnected() })

	// The socket goes while the write pump is busy with a row of results. One
	// of them fails, unless the pump was done or had not begun.
	var lost string
	for try := 0; lost == "" && try < 50; try++ {
		n := api.connections()
		for i := range 100 {
			r := testResult(fmt.Sprintf("mon-%d-%d", try, i))
			r.Stdout = strings.Repeat("x", 50_000)
			_ = ws.SendResult(r)
		}
		ws.ForceReconnect()
		awaitCond(t, "the next connection", func() bool { return api.connections() > n && ws.IsConnected() })
		select {
		case lost = <-handed:
		case <-time.After(20 * time.Millisecond):
		}
	}
	if lost == "" {
		t.Fatal("setup: the write pump never lost a result")
	}
	time.Sleep(100 * time.Millisecond) // the replay of this connection has begun
	n := api.connections()
	if len(api.framesFor(lost)) != 0 {
		t.Fatal("setup: the result was not lost")
	}
	close(hold)
	awaitCond(t, "the result on the connection that was up before it was stored", func() bool { return len(api.framesFor(lost)) == 1 })
	if api.connections() != n {
		t.Fatal("setup: there was another reconnect")
	}
}

// The hand-off of every terminal frame asks the journal about its id.
func TestSlowDiskInTheJournalHoldsUpNoHandOff(t *testing.T) {
	h := newDeliveryHeartbeat(t, "http://127.0.0.1:1", filepath.Join(t.TempDir(), "outbox"), nil)
	h.commandJournal.disk.Lock() // somebody waits for the disk
	defer h.commandJournal.disk.Unlock()
	done := make(chan struct{})
	go func() {
		defer close(done)
		h.onWSResultHandedOff(testResult("term-1"))
		h.onWSResultHandedOff(testResult(testUUID(1)))
		h.commandJournal.Acked(testUUID(1))
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the journal's disk holds up results it knows nothing of")
	}
}

// The ack of a result that was not stored removes the journal entry of its
// execution, and never that of a later one of the same command.
func TestAckLeavesTheJournalEntryOfALaterExecution(t *testing.T) {
	cmd := Command{ID: testUUID(1), Type: deliveryTestType}
	endedPinned := func(t *testing.T) *commandJournal {
		j := newCommandJournal(filepath.Join(t.TempDir(), "journal"))
		j.Begin(cmd)
		j.Pin(cmd.ID)
		j.End(cmd.ID)
		if len(jsonFilesIn(t, j.dir)) != 1 {
			t.Fatal("setup: the pin did not keep the entry")
		}
		return j
	}
	mustKeep := func(t *testing.T, j *commandJournal) {
		t.Helper()
		<-j.cleaner.Flushed()
		if len(jsonFilesIn(t, j.dir)) != 1 {
			t.Fatal("the running execution has no journal entry; a crash would leave no trace of it")
		}
		j.End(cmd.ID)
		if left := jsonFilesIn(t, j.dir); len(left) != 0 {
			t.Fatalf("left %v after its own end", left)
		}
	}
	t.Run("started before the ack", func(t *testing.T) {
		j := endedPinned(t)
		j.Begin(cmd)
		j.Acked(cmd.ID)
		mustKeep(t, j)
	})
	t.Run("never acknowledged", func(t *testing.T) {
		j := endedPinned(t)
		j.Begin(cmd)
		mustKeep(t, j) // and the later execution's own end removes it
	})
	t.Run("started before the removal", func(t *testing.T) {
		for range 20 {
			j := endedPinned(t)
			j.disk.Lock()
			begun := make(chan struct{})
			go func() { j.Begin(cmd); close(begun) }()
			time.Sleep(time.Millisecond)
			j.Acked(cmd.ID)
			j.disk.Unlock()
			<-begun
			mustKeep(t, j)
		}
	})
}

// The socket can come back many times while a disk hangs.
func TestReconnectsDuringASlowFlushQueueOneReplay(t *testing.T) {
	api := newFakeAPI(t, false, restStatus(503, `{}`))
	h := newDeliveryHeartbeat(t, api.URL, filepath.Join(t.TempDir(), "outbox"), nil)
	ws := newDeliveryClient(h, api.URL)
	release, stored := stallDisk(t, h.resultOutbox, testUUID(1))
	h.replayUnacknowledgedResults()
	time.Sleep(100 * time.Millisecond) // it waits for the disk now
	for range 500 {
		h.replayUnacknowledgedResults()
	}
	if n := h.replays.Len(); n > 2 {
		t.Fatalf("%d replays wait for the disk", n)
	}
	// The one that is left belongs to the newest connection.
	go ws.Start()
	t.Cleanup(ws.Stop)
	awaitCond(t, "the connection", func() bool { return api.connections() == 1 && ws.IsConnected() })
	release()
	<-stored
	awaitCond(t, "the stored result", func() bool { return len(api.framesFor(testUUID(1))) == 1 })
}

// An answered file that cannot be deleted (a scanner holds it open) is not an
// entry any more: a later result for the id is stored, and the deletion is
// tried again.
func TestAnsweredFileThatCannotBeDeletedYet(t *testing.T) {
	o := newTestResultOutbox(t)
	first := testResult(testUUID(1))
	first.Status = "failed"
	o.Enqueue(first)
	path := o.entryPath(first.CommandID)
	saved := path + ".saved"
	if err := os.Rename(path, saved); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(path, "held"), 0700); err != nil { // cannot be deleted on any platform
		t.Fatal(err)
	}
	o.Ack(first.CommandID, storedGen(t, o, first))
	<-o.cleaner.Flushed()
	if o.has(first.CommandID) {
		t.Fatal("the answered result still counts as stored")
	}
	if err := os.RemoveAll(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(saved, path); err != nil {
		t.Fatal(err)
	}
	settleDisk(o)
	if left := jsonFilesIn(t, o.dir); len(left) != 0 {
		t.Fatalf("%v left once it can be deleted", left)
	}
	if !o.Enqueue(testResult(first.CommandID)) {
		t.Fatal("not stored")
	}
	if got, ok := newResultOutbox(o.dir).Get(first.CommandID); !ok || got.Status != "completed" {
		t.Fatalf("on disk: %+v (%v), want the second result", got, ok)
	}
}
