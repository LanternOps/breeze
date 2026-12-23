package heartbeat

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	gwebsocket "github.com/gorilla/websocket"

	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/secmem"
	"github.com/breeze-rmm/agent/internal/websocket"
	"github.com/breeze-rmm/agent/internal/workerpool"
)

// fakeAPI is both result transports of the server. acks controls whether a
// WebSocket result is answered; rest writes the answer to a REST submit.
type fakeAPI struct {
	capabilities []string // of the welcome; set before the first connection
	*httptest.Server
	rest http.HandlerFunc

	mu   sync.Mutex
	acks bool
	// reject answers every WebSocket result with INVALID_MESSAGE.
	reject   bool
	wsFrames []websocket.CommandResult
	wsAt     []time.Time
	restIDs  []string
	conns    []*gwebsocket.Conn
	// send is written to every new connection after the welcome.
	send []any
	// others holds the frames that are no result, by connection.
	others map[*gwebsocket.Conn][][]byte
}

func newFakeAPI(t *testing.T, acks bool, rest http.HandlerFunc) *fakeAPI {
	t.Helper()
	f := &fakeAPI{acks: acks, rest: rest}
	upgrader := gwebsocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/result") {
			parts := strings.Split(r.URL.Path, "/")
			f.mu.Lock()
			f.restIDs = append(f.restIDs, parts[len(parts)-2])
			f.mu.Unlock()
			f.rest(w, r)
			return
		}
		if !strings.HasSuffix(r.URL.Path, "/ws") {
			http.NotFound(w, r)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		// mu also keeps the writes to a connection apart.
		f.mu.Lock()
		_ = conn.WriteJSON(map[string]any{"type": "connected", "capabilities": f.capabilities})
		for _, frame := range f.send {
			_ = conn.WriteJSON(frame)
		}
		f.conns = append(f.conns, conn)
		f.mu.Unlock()
		for {
			_, raw, err := conn.ReadMessage()
			if err != nil {
				return
			}
			var res websocket.CommandResult
			f.mu.Lock()
			if json.Unmarshal(raw, &res) != nil || res.Type != "command_result" {
				if f.others == nil {
					f.others = map[*gwebsocket.Conn][][]byte{}
				}
				f.others[conn] = append(f.others[conn], raw)
				f.mu.Unlock()
				continue
			}
			f.wsFrames = append(f.wsFrames, res)
			f.wsAt = append(f.wsAt, time.Now())
			if f.acks {
				_ = conn.WriteJSON(map[string]any{"type": "ack", "commandId": res.CommandID})
			}
			if f.reject {
				_ = conn.WriteJSON(map[string]any{"type": "error", "code": "INVALID_MESSAGE",
					"messageType": "command_result", "commandId": res.CommandID})
			}
			f.mu.Unlock()
		}
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *fakeAPI) framesFor(id string) []websocket.CommandResult {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []websocket.CommandResult
	for _, r := range f.wsFrames {
		if r.CommandID == id {
			out = append(out, r)
		}
	}
	return out
}

func (f *fakeAPI) restCount(id string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, got := range f.restIDs {
		if got == id {
			n++
		}
	}
	return n
}

// dropConnection closes the newest socket from the server's side.
func (f *fakeAPI) dropConnection() {
	f.mu.Lock()
	defer f.mu.Unlock()
	_ = f.conns[len(f.conns)-1].Close()
}

func (f *fakeAPI) connections() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.conns)
}

func restStatus(code int, body string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		_, _ = w.Write([]byte(body))
	}
}

const deliveryTestType = "test_delivery_cmd"

// newDeliveryHeartbeat returns a heartbeat over root's outbox and journal,
// pointed at url, with a handler for deliveryTestType that calls run.
func newDeliveryHeartbeat(t *testing.T, url, root string, run func() tools.CommandResult) *Heartbeat {
	t.Helper()
	if run != nil {
		handlerRegistry[deliveryTestType] = func(*Heartbeat, Command) tools.CommandResult { return run() }
		t.Cleanup(func() { delete(handlerRegistry, deliveryTestType) })
	}
	h := newResultSubmitHeartbeat(url)
	// Background REST twins of results finish before the test ends (#15187).
	t.Cleanup(h.twinSubmits.Wait)
	h.resultOutbox = newResultOutbox(root)
	settleDisk(h.resultOutbox) // load it, as openResultOutbox does
	h.commandJournal = newCommandJournal(commandJournalDir(root))
	h.seenCommands = make(map[string]time.Time)
	h.accepting.Store(true)
	return h
}

// newDeliveryClient returns a real websocket client for h that dials url without
// delay once started.
func newDeliveryClient(h *Heartbeat, url string) *websocket.Client {
	return newDeliveryClientFor(h, url, h.HandleCommand)
}

func newDeliveryClientFor(h *Heartbeat, url string, handle websocket.CommandHandler) *websocket.Client {
	window := time.Duration(0)
	ws := websocket.New(&websocket.Config{ServerURL: url, AgentID: "a", AuthToken: secmem.NewSecureString("t"),
		StartDialWindow: noStartDialJitter(), FirstReconnectWindow: &window}, handle)
	h.SetWebSocketClient(ws)
	return ws
}

// connectTracked is connectWS for a client of its own handler, whose commands it
// follows to their end: the client is through with one when it has handed its
// result off, which comes after any write to the outbox. When the test ends, it
// stops the client and waits for all of that, so that nothing is written to the
// test's directory while it is removed.
func connectTracked(t *testing.T, h *Heartbeat, url string) *websocket.Client {
	t.Helper()
	var mu sync.Mutex
	open := 0
	add := func(n int) { mu.Lock(); defer mu.Unlock(); open += n }
	ws := newDeliveryClientFor(h, url, func(cmd websocket.Command) websocket.CommandResult {
		add(1)
		res := h.HandleCommand(cmd)
		if res.Status == "duplicate" || res.Status == tools.StatusResultHandedOff {
			add(-1) // the client drops these
		}
		return res
	})
	handedOff := ws.OnResultHandedOff
	ws.OnResultHandedOff = func(res websocket.CommandResult) {
		defer add(-1)
		handedOff(res)
	}
	ended := make(chan struct{})
	go func() { defer close(ended); ws.Start() }()
	t.Cleanup(func() {
		ws.Stop()
		<-ended
		awaitCond(t, "the client to be through with its commands", func() bool { mu.Lock(); defer mu.Unlock(); return open == 0 })
		<-ws.UndeliveredStored()
	})
	return ws
}

// connectWS starts a real websocket client for h and waits for the socket.
func connectWS(t *testing.T, h *Heartbeat, url string) *websocket.Client {
	t.Helper()
	ws := connectTracked(t, h, url)
	awaitCond(t, "the websocket to connect", ws.IsConnected)
	return ws
}

func awaitCond(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(time.Minute)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func completed() tools.CommandResult {
	return tools.CommandResult{Status: "completed", Stdout: "done"}
}

// The result is on disk before either transport sees it.
func TestResultIsStoredBeforeAnyHandOff(t *testing.T) {
	root := filepath.Join(t.TempDir(), "outbox")
	stored := make(chan bool, 1)
	api := newFakeAPI(t, false, func(w http.ResponseWriter, _ *http.Request) {
		_, err := os.Stat(filepath.Join(root, testUUID(1)+".json"))
		stored <- err == nil
		w.WriteHeader(http.StatusForbidden)
	})
	h := newDeliveryHeartbeat(t, api.URL, root, completed)
	res := h.HandleCommand(websocket.Command{ID: testUUID(1), Type: deliveryTestType})
	if got, ok := h.resultOutbox.Get(testUUID(1)); !ok || got.Stdout != "done" || res.Stdout != "done" {
		t.Fatalf("when the websocket gets the result the outbox holds %+v (%v)", got, ok)
	}
	if !<-stored {
		t.Fatal("the REST submit went out before the result was stored")
	}

	// The same for a command from a heartbeat response.
	ackOnSocket(h.resultOutbox, testUUID(1))
	h.processCommand(Command{ID: testUUID(1), Type: deliveryTestType})
	if !<-stored {
		t.Fatal("a polled command's REST submit went out before the result was stored")
	}
}

// A frame lost with its connection is never answered. The answer to its replay
// must still settle the result, or it would be replayed on every reconnect.
func TestAckOfAReplaySettlesAResultLostWithItsConnection(t *testing.T) {
	root := filepath.Join(t.TempDir(), "outbox")
	mustPut(t, newResultOutbox(root), testResult(testUUID(1)))
	api := newFakeAPI(t, false, restStatus(200, `{}`))
	h := newDeliveryHeartbeat(t, api.URL, root, nil)
	connectWS(t, h, api.URL)
	awaitCond(t, "the first, unanswered frame", func() bool { return len(api.framesFor(testUUID(1))) == 1 })
	if !h.resultOutbox.has(testUUID(1)) {
		t.Fatal("deleted without an answer")
	}
	api.mu.Lock()
	api.acks = true
	api.mu.Unlock()
	api.dropConnection()
	waitForEmptyOutbox(t, h.resultOutbox)
}

func TestInvalidMessageAnswerEndsTheStoredResult(t *testing.T) {
	root := filepath.Join(t.TempDir(), "outbox")
	mustPut(t, newResultOutbox(root), testResult(testUUID(1)))
	api := newFakeAPI(t, false, restStatus(200, `{}`))
	api.reject = true
	h := newDeliveryHeartbeat(t, api.URL, root, nil)
	ws := connectWS(t, h, api.URL)
	waitForEmptyOutbox(t, h.resultOutbox)
	if _, err := os.Stat(h.resultOutbox.entryPath(testUUID(1)) + damagedEntrySuffix); err != nil {
		t.Fatalf("not kept for diagnosis: %v", err)
	}
	mustPut(t, h.resultOutbox, testResult(testUUID(2)))
	if r, ok := ws.LoadStoredResult(testUUID(2)); !ok || r.CommandID != testUUID(2) {
		t.Fatalf("a resend would not find the stored result: %+v (%v)", r, ok)
	}
}

// A new connection's replay replaces the one still running, so together they
// keep to one pace.
func TestANewReplayStopsThePreviousOne(t *testing.T) {
	root := filepath.Join(t.TempDir(), "outbox")
	o := newResultOutbox(root)
	for i := 1; i <= 5; i++ {
		mustPut(t, o, testResult(testUUID(i)))
	}
	api := newFakeAPI(t, false, restStatus(200, `{}`))
	h := newDeliveryHeartbeat(t, api.URL, root, nil)
	connectWS(t, h, api.URL)
	awaitCond(t, "the connect's replay", func() bool { return len(api.framesFor(testUUID(1))) == 1 })
	h.replayUnacknowledgedResults()
	h.replayUnacknowledgedResults()
	awaitCond(t, "the last replay", func() bool { return len(api.framesFor(testUUID(5))) >= 1 })
	time.Sleep(5 * replayInterval)
	if n := len(api.framesFor(testUUID(5))); n != 1 {
		t.Fatalf("the last result was replayed %d times, want 1", n)
	}
}

// The pool refuses the second delivery of a command that already has a result.
func TestPoolRefusalKeepsTheRealResult(t *testing.T) {
	h := newDeliveryHeartbeat(t, "http://127.0.0.1:1", filepath.Join(t.TempDir(), "outbox"), completed)
	h.pool = workerpool.New(1, 1)
	h.pool.StopAccepting()
	first := h.HandleCommand(websocket.Command{ID: testUUID(1), Type: deliveryTestType})
	if got, _ := h.resultOutbox.Get(testUUID(1)); got.Error != first.Error || got.Status != "failed" {
		t.Fatalf("stored = %+v, want the refusal of a first delivery", got)
	}
	mustPut(t, h.resultOutbox, testResult(testUUID(1)))
	if second := h.HandleCommand(websocket.Command{ID: testUUID(1), Type: deliveryTestType}); second.Status != "completed" {
		t.Fatalf("second delivery answered %+v, want the stored result", second)
	}
	if got, _ := h.resultOutbox.Get(testUUID(1)); got.Status != "completed" {
		t.Fatalf("stored = %+v; the refusal replaced the real result", got)
	}
}

// A server that never sends `ack` on the socket: the REST twin settles it.
func TestOldServerWithoutAckFrameIsAcknowledgedByRest(t *testing.T) {
	api := newFakeAPI(t, false, restStatus(200, `{"success":true}`))
	api.send = []any{map[string]any{"id": testUUID(1), "type": deliveryTestType}}
	h := newDeliveryHeartbeat(t, api.URL, filepath.Join(t.TempDir(), "outbox"), completed)
	connectWS(t, h, api.URL)
	awaitCond(t, "the result on both transports", func() bool {
		// At least one: the replay of this connect may pick the result up too.
		return len(api.framesFor(testUUID(1))) >= 1 && api.restCount(testUUID(1)) == 1
	})
	waitForEmptyOutbox(t, h.resultOutbox)
}

// A command from a heartbeat response: the API's own "Command not found" ends
// the entry and is counted.
func TestRest404DeletesAndCounts(t *testing.T) {
	api := newFakeAPI(t, false, restStatus(404, `{"error":"Command not found"}`))
	h := newDeliveryHeartbeat(t, api.URL, filepath.Join(t.TempDir(), "outbox"), completed)
	h.processCommand(Command{ID: testUUID(1), Type: deliveryTestType})
	settleDisk(h.resultOutbox)
	if left := jsonFilesIn(t, h.resultOutbox.dir); len(left) != 0 {
		t.Fatalf("outbox = %v, want the unknown command's result dropped", left)
	}
	if n := h.resultOutbox.droppedUnknown.Load(); n != 1 {
		t.Fatalf("dropped-unknown counter = %d, want 1", n)
	}
	if left := jsonFilesIn(t, commandJournalDir(h.resultOutbox.dir)); len(left) != 0 {
		t.Fatalf("journal = %v", left)
	}
}

func TestRest403And5xxKeepEntry(t *testing.T) {
	for name, rest := range map[string]http.HandlerFunc{
		"403 drain":        restStatus(403, `{"error":"drain_restricted"}`),
		"401":              restStatus(401, `{"error":"Agent context not found"}`),
		"500 not stored":   restStatus(500, `{"error":"result_processing_failed"}`),
		"404 from a proxy": restStatus(404, `404 page not found`),
	} {
		t.Run(name, func(t *testing.T) {
			api := newFakeAPI(t, false, rest)
			h := newDeliveryHeartbeat(t, api.URL, filepath.Join(t.TempDir(), "outbox"), completed)
			h.processCommand(Command{ID: testUUID(1), Type: deliveryTestType})
			if got := replayedIDs(h.resultOutbox); !reflect.DeepEqual(got, []string{testUUID(1)}) {
				t.Fatalf("stored = %v, want the result kept", got)
			}
			if left := jsonFilesIn(t, commandJournalDir(h.resultOutbox.dir)); len(left) != 0 {
				t.Fatalf("journal = %v; a stored result needs no journal entry", left)
			}
		})
	}
}

// Discovery and some backups are sent over the websocket under a UUID that has
// no command row. REST answers 404 for each; that says nothing about whether
// the websocket's copy was taken.
func TestRestTwin404KeepsEntryUntilTheWebsocketAck(t *testing.T) {
	api := newFakeAPI(t, false, restStatus(404, `{"error":"Command not found"}`))
	h := newDeliveryHeartbeat(t, api.URL, filepath.Join(t.TempDir(), "outbox"), completed)
	h.HandleCommand(websocket.Command{ID: testUUID(1), Type: deliveryTestType})
	awaitCond(t, "the REST submit", func() bool { return api.restCount(testUUID(1)) == 1 })
	time.Sleep(100 * time.Millisecond)
	if !h.resultOutbox.has(testUUID(1)) {
		t.Fatal("a REST 404 deleted a result the websocket had not acknowledged")
	}
	meta, _ := h.resultOutbox.lookup(testUUID(1))
	h.onResultAcked(testUUID(1), meta.gen)
	if h.resultOutbox.has(testUUID(1)) {
		t.Fatal("the websocket ack did not delete it")
	}
}

// A result for a row of an earlier install is answered like a recorded one, so
// a re-enrolled agent does not replay its old results forever.
func TestReenrolledAgentDropsEntriesAnsweredStale(t *testing.T) {
	root := filepath.Join(t.TempDir(), "outbox")
	previous := newResultOutbox(root)
	mustPut(t, previous, testResult(testUUID(1)))
	mustPut(t, previous, testResult(testUUID(2)))

	api := newFakeAPI(t, true, restStatus(200, `{"success":true}`))
	h := newDeliveryHeartbeat(t, api.URL, root, completed)
	connectWS(t, h, api.URL) // stale rows are acked on the socket
	waitForEmptyOutbox(t, h.resultOutbox)

	h.processCommand(Command{ID: testUUID(3), Type: deliveryTestType}) // and answered 200 over REST
	if h.resultOutbox.has(testUUID(3)) {
		t.Fatal("a REST {success:true} left the entry")
	}
}

func TestReplayAfterReconnectIsPaced(t *testing.T) {
	root := filepath.Join(t.TempDir(), "outbox")
	o := newResultOutbox(root)
	const n = 6
	for i := 1; i <= n; i++ {
		mustPut(t, o, testResult(testUUID(i)))
	}
	api := newFakeAPI(t, false, restStatus(200, `{}`)) // no ack: everything is replayed again
	h := newDeliveryHeartbeat(t, api.URL, root, nil)
	connectWS(t, h, api.URL)

	// Drop the connection before the first replay is done.
	awaitCond(t, "part of the replay", func() bool { return len(api.framesFor(testUUID(2))) == 1 })
	api.dropConnection()
	awaitCond(t, "the second connection", func() bool { return api.connections() == 2 })
	second := -1
	awaitCond(t, "a full replay on the new connection", func() bool {
		// Frames of the second connection start with the oldest entry again.
		api.mu.Lock()
		defer api.mu.Unlock()
		for i, r := range api.wsFrames {
			if r.CommandID == testUUID(1) && i > 0 {
				second = i
			}
		}
		return second > 0 && len(api.wsFrames)-second >= n
	})

	api.mu.Lock()
	defer api.mu.Unlock()
	elapsed := api.wsAt[second+n-1].Sub(api.wsAt[second])
	if minimum := (n - 1) * replayInterval * 8 / 10; elapsed < minimum {
		t.Fatalf("%d results replayed in %v, want at least about %v (10/s)", n, elapsed, (n-1)*replayInterval)
	}
}

// Disk full when the result is ready: it is still delivered directly, and the
// journal entry stays until the server has it, so a crash before that reports
// the command interrupted instead of nothing.
func TestDiskFullOnResultWrite_DeliveredDirectly_JournalKept(t *testing.T) {
	api := newFakeAPI(t, false, restStatus(503, `{}`))
	api.send = []any{map[string]any{"id": testUUID(1), "type": deliveryTestType}}
	root := filepath.Join(t.TempDir(), "outbox")
	h := newDeliveryHeartbeat(t, api.URL, root, completed)
	h.resultOutbox.faultFn = func(string) error { return errors.New("no space left on device") }
	connectWS(t, h, api.URL)
	awaitCond(t, "direct delivery", func() bool { return len(api.framesFor(testUUID(1))) == 1 })

	journal := commandJournalDir(root)
	awaitCond(t, "the hand-off", func() bool {
		h.commandJournal.mu.Lock()
		defer h.commandJournal.mu.Unlock()
		_, active := h.commandJournal.active[testUUID(1)]
		return !active
	})
	if left := jsonFilesIn(t, journal); len(left) != 1 {
		t.Fatalf("journal = %v, want the entry kept while nothing proves delivery", left)
	}
	h.onResultAcked(testUUID(1), 0)
	awaitCond(t, "the journal entry to go; else the next start reports a finished command interrupted",
		func() bool { return len(jsonFilesIn(t, journal)) == 0 })
}

// The same, with the acknowledgement overtaking the hand-off.
func TestDiskFullRestAckBeforeHandOffClearsTheJournal(t *testing.T) {
	api := newFakeAPI(t, false, restStatus(200, `{"success":true}`))
	root := filepath.Join(t.TempDir(), "outbox")
	h := newDeliveryHeartbeat(t, api.URL, root, completed)
	h.resultOutbox.faultFn = func(string) error { return errors.New("no space left on device") }
	h.processCommand(Command{ID: testUUID(1), Type: deliveryTestType})
	if left := jsonFilesIn(t, commandJournalDir(root)); len(left) != 0 {
		t.Fatalf("journal = %v after REST recorded the result", left)
	}
}

// A second delivery that never ran (pool full, shutting down) must not replace
// the result of the one that did.
func TestRefusedSecondDeliveryKeepsTheRealResult(t *testing.T) {
	api := newFakeAPI(t, false, restStatus(503, `{}`))
	h := newDeliveryHeartbeat(t, api.URL, filepath.Join(t.TempDir(), "outbox"), completed)
	h.HandleCommand(websocket.Command{ID: testUUID(1), Type: deliveryTestType})
	h.accepting.Store(false)
	refused := h.HandleCommand(websocket.Command{ID: testUUID(1), Type: deliveryTestType})
	// The server takes the first terminal result, so the refusal must not
	// overtake the real one: the second delivery is answered with that.
	if refused.Status != "completed" {
		t.Fatalf("second delivery answered %+v, want the stored result", refused)
	}
	if got, _ := h.resultOutbox.Get(testUUID(1)); got.Status != "completed" {
		t.Fatalf("stored = %+v, want the result of the delivery that ran", got)
	}
	// A first delivery refused for good is a result like any other.
	h.HandleCommand(websocket.Command{ID: testUUID(2), Type: deliveryTestType})
	if got, _ := h.resultOutbox.Get(testUUID(2)); got.Status != "failed" {
		t.Fatalf("stored = %+v, want the refusal", got)
	}
}

// Shutdown overtakes a command that is still running: its journal entry says
// more than a refusal (a vendor tool can outlive the agent), and a stored
// refusal would make the next start drop it.
func TestRefusalOfARunningCommandIsNotStored(t *testing.T) {
	h := newDeliveryHeartbeat(t, "http://127.0.0.1:1", filepath.Join(t.TempDir(), "outbox"), completed)
	h.commandJournal.Begin(Command{ID: testUUID(1), Type: deliveryTestType})
	h.accepting.Store(false)
	if got := h.HandleCommand(websocket.Command{ID: testUUID(1), Type: deliveryTestType}); got.Status != "failed" {
		t.Fatalf("answer = %+v, want the refusal", got)
	}
	if h.resultOutbox.has(testUUID(1)) {
		t.Fatal("the refusal was stored over a command that is still running")
	}
}

// Only commands the server tracks are kept.
func TestEphemeralAndRowlessResultsAreNotStored(t *testing.T) {
	h := newDeliveryHeartbeat(t, "http://127.0.0.1:1", filepath.Join(t.TempDir(), "outbox"), completed)
	h.storeResult(Command{ID: testUUID(1), Type: tools.CmdTerminalData}, testResult(testUUID(1)), true)
	h.storeResult(Command{ID: "mon-1", Type: deliveryTestType}, testResult("mon-1"), true)
	if left := jsonFilesIn(t, h.resultOutbox.dir); len(left) != 0 {
		t.Fatalf("stored %v", left)
	}
}

// A queued or started reply shares its id with the outcome that follows. It is
// not stored, and its REST answer must not settle the outcome.
func TestBackupAdmissionReplyDoesNotStandInForTheOutcome(t *testing.T) {
	for _, cmdType := range []string{tools.CmdBackupRun, tools.CmdMSSQLBackup, tools.CmdHypervBackup} {
		for _, stdout := range []string{`{"started":true}`, `{"queued":true}`} {
			t.Run(cmdType+stdout, func(t *testing.T) {
				h := newDeliveryHeartbeat(t, "http://127.0.0.1:1", filepath.Join(t.TempDir(), "outbox"), nil)
				cmd := Command{ID: testUUID(1), Type: cmdType}
				reply := wsResultOf(cmd, tools.CommandResult{Status: "completed", Stdout: stdout})
				receipt := h.storeResult(cmd, reply, true)
				if h.resultOutbox.has(cmd.ID) {
					t.Fatal("an admission reply was stored as a result")
				}
				h.preserveUndeliveredResult(reply) // its send failed
				if h.resultOutbox.has(cmd.ID) {
					t.Fatal("an unsent admission reply was stored; it would pass for the outcome")
				}

				payload, _ := json.Marshal(backupipc.BackupCommandResult{CommandID: cmd.ID, Success: true, Stdout: `{"snapshotId":"s1"}`})
				h.handleUserHelperMessage(nil, &ipc.Envelope{Type: backupipc.TypeBackupResult, Payload: payload})
				h.onResultAcceptedOverREST(cmd.ID, receipt)
				got, ok := h.resultOutbox.Get(cmd.ID)
				if !ok || !reflect.DeepEqual(got.Result, map[string]any{"snapshotId": "s1"}) {
					t.Fatalf("stored = %+v (%v), want the outcome kept", got, ok)
				}

				outcome := wsResultOf(cmd, tools.CommandResult{Status: "completed", Stdout: `{"snapshotId":"s1"}`})
				if r := h.storeResult(cmd, outcome, true); r.gen == 0 {
					t.Fatal("a synchronous outcome was not stored")
				}
			})
		}
	}
}

// A backup outcome sent on a live socket stays stored until the ack.
func TestBackupOutcomeIsKeptUntilAcknowledged(t *testing.T) {
	api := newFakeAPI(t, false, restStatus(404, `{}`))
	h := newDeliveryHeartbeat(t, api.URL, filepath.Join(t.TempDir(), "outbox"), nil)
	connectWS(t, h, api.URL)
	payload, _ := json.Marshal(backupipc.BackupCommandResult{CommandID: testUUID(1), Success: true, Stdout: `{}`})
	h.handleUserHelperMessage(nil, &ipc.Envelope{Type: backupipc.TypeBackupResult, Payload: payload})
	awaitCond(t, "the outcome on the wire", func() bool { return len(api.framesFor(testUUID(1))) >= 1 })
	if !h.resultOutbox.has(testUUID(1)) {
		t.Fatal("deleted when sent, before any answer")
	}
	api.mu.Lock()
	conn := api.conns[0]
	_ = conn.WriteJSON(map[string]any{"type": "ack", "commandId": testUUID(1)})
	api.mu.Unlock()
	waitForEmptyOutbox(t, h.resultOutbox)
}

// ---------- crash points ----------

const (
	crashScenarioEnv = "BREEZE_OUTBOX_CRASH_SCENARIO"
	crashRootEnv     = "BREEZE_OUTBOX_CRASH_ROOT"
	crashURLEnv      = "BREEZE_OUTBOX_CRASH_URL"
)

// TestOutboxCrashHelper is the process the crash tests kill. It is not a test
// of its own.
func TestOutboxCrashHelper(t *testing.T) {
	scenario := os.Getenv(crashScenarioEnv)
	if scenario == "" {
		t.Skip("helper process for the crash-point tests")
	}
	dir, url := os.Getenv(crashRootEnv), os.Getenv(crashURLEnv)
	h := newDeliveryHeartbeat(t, url, filepath.Join(dir, "outbox"), func() tools.CommandResult {
		f, err := os.OpenFile(filepath.Join(dir, "executions"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = f.WriteString("ran\n")
		_ = f.Close()
		return completed()
	})
	parkHere := func() {
		if err := os.WriteFile(filepath.Join(dir, "ready"), nil, 0600); err != nil {
			t.Fatal(err)
		}
		time.Sleep(5 * time.Minute) // killed here
		os.Exit(3)
	}
	cmd := websocket.Command{ID: testUUID(1), Type: deliveryTestType}
	switch scenario {
	case "stored-not-queued":
		h.HandleCommand(cmd) // returns with the result stored; the client would queue it next
		parkHere()
	case "executed-not-stored":
		h.resultOutbox.faultFn = func(string) error { parkHere(); return nil }
		h.HandleCommand(cmd)
	case "half-written":
		h.resultOutbox.faultFn = func(step string) error {
			if step == "fsync-file" {
				parkHere()
			}
			return nil
		}
		h.HandleCommand(cmd)
	case "sent-not-acked":
		connectWS(t, h, url) // the server delivers the command; the parent kills on receipt
		time.Sleep(5 * time.Minute)
	}
	os.Exit(3)
}

type crashSite struct {
	dir    string
	outbox *resultOutbox
}

// copyOfThisTestBinary is what the helper runs from. In a run of the whole
// package on macOS the kernel comes to refuse the original file ("Code
// Signature Invalid", although codesign accepts it) well before these tests; a
// copy is not affected.
func copyOfThisTestBinary(t *testing.T) string {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "outbox-crash-helper.exe")
	if err := os.WriteFile(path, raw, 0700); err != nil {
		t.Fatal(err)
	}
	return path
}

// crashAt runs the helper to the named point, kills it there and reopens what it
// left on disk as the next agent process does.
func crashAt(t *testing.T, scenario, url string, ready func(dir string) bool) crashSite {
	t.Helper()
	dir := killHelperAt(t, "TestOutboxCrashHelper", scenario, url, ready)
	o := newResultOutbox(filepath.Join(dir, "outbox"))
	newCommandJournal(commandJournalDir(o.dir)).Recover(o)
	return crashSite{dir: dir, outbox: o}
}

// killHelperAt runs the test named helper in a process of its own to the point
// scenario names, and kills it there without any chance to clean up. ready
// reports that the point is reached; nil waits for a file "ready". It returns the
// directory the helper worked in.
func killHelperAt(t *testing.T, helper, scenario, url string, ready func(dir string) bool) string {
	t.Helper()
	dir := t.TempDir()
	child := exec.Command(copyOfThisTestBinary(t), "-test.run=^"+helper+"$")
	child.Env = append(os.Environ(), crashScenarioEnv+"="+scenario, crashRootEnv+"="+dir, crashURLEnv+"="+url)
	var output bytes.Buffer
	child.Stdout, child.Stderr = &output, &output
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	exited := make(chan struct{})
	go func() {
		if err := child.Wait(); err != nil {
			fmt.Fprintf(&output, "\n%v", err)
		}
		close(exited)
	}()
	t.Cleanup(func() { _ = child.Process.Kill(); <-exited })
	if ready == nil {
		ready = func(dir string) bool { _, err := os.Stat(filepath.Join(dir, "ready")); return err == nil }
	}
	// A race-instrumented test binary on a loaded host is slow to start.
	for deadline := time.Now().Add(90 * time.Second); !ready(dir); time.Sleep(5 * time.Millisecond) {
		select {
		case <-exited:
			t.Fatalf("the helper exited before %s:\n%s", scenario, output.String())
		default:
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for the helper to reach %s", scenario)
		}
	}
	if err := child.Process.Kill(); err != nil { // SIGKILL; TerminateProcess on Windows
		t.Fatal(err)
	}
	<-exited
	return dir
}

func (c crashSite) executions(t *testing.T) int {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(c.dir, "executions"))
	if err != nil {
		t.Fatal(err)
	}
	return strings.Count(string(raw), "ran\n")
}

func TestKillAfterResultFsyncBeforeQueue_ResultReplayedOnce(t *testing.T) {
	dead := newFakeAPI(t, false, restStatus(403, `{}`))
	site := crashAt(t, "stored-not-queued", dead.URL, nil)

	api := newFakeAPI(t, true, restStatus(200, `{}`))
	h := newDeliveryHeartbeat(t, api.URL, site.outbox.dir, nil)
	connectWS(t, h, api.URL)
	waitForEmptyOutbox(t, h.resultOutbox)
	frames := api.framesFor(testUUID(1))
	if len(frames) != 1 || frames[0].Status != "completed" || frames[0].Stdout != "done" {
		t.Fatalf("the next process sent %+v, want the real result once", frames)
	}
	if n := site.executions(t); n != 1 {
		t.Fatalf("the command ran %d times", n)
	}
}

func TestKillBetweenExecuteAndResultWrite_JournalReportsInterrupted(t *testing.T) {
	for _, scenario := range []string{"executed-not-stored", "half-written"} {
		t.Run(scenario, func(t *testing.T) {
			dead := newFakeAPI(t, false, restStatus(403, `{}`))
			site := crashAt(t, scenario, dead.URL, nil)
			got := flushAll(t, site.outbox)
			if len(got) != 1 || got[0].Status != "failed" || got[0].Error != interruptedCommandError {
				t.Fatalf("the next process reports %+v, want one interrupted failure", got)
			}
			if tmps, _ := filepath.Glob(filepath.Join(site.outbox.dir, "*.tmp")); len(tmps) != 0 {
				t.Fatalf("leftover %v", tmps)
			}
		})
	}
}

func TestKillAfterSocketWriteBeforeAck_ReplayedAndAcked(t *testing.T) {
	silent := newFakeAPI(t, false, restStatus(403, `{}`))
	silent.send = []any{map[string]any{"id": testUUID(1), "type": deliveryTestType}}
	site := crashAt(t, "sent-not-acked", silent.URL, func(string) bool { return len(silent.framesFor(testUUID(1))) >= 1 })

	api := newFakeAPI(t, true, restStatus(200, `{}`))
	h := newDeliveryHeartbeat(t, api.URL, site.outbox.dir, nil)
	connectWS(t, h, api.URL)
	waitForEmptyOutbox(t, h.resultOutbox)
	if frames := api.framesFor(testUUID(1)); len(frames) != 1 || frames[0].Status != "completed" {
		t.Fatalf("replayed %+v, want the real result once", frames)
	}
	if n := site.executions(t); n != 1 {
		t.Fatalf("the command ran %d times, want 1: a replay is of the result only", n)
	}
}

// Two processes with copies of one disk both replay; that the server records
// one terminal row is pinned in commandResultReplay.integration.test.ts.
func TestCopiedOutboxOnTwoProcessesReplaysBoth(t *testing.T) {
	first := newResultOutbox(filepath.Join(t.TempDir(), "outbox"))
	mustPut(t, first, testResult(testUUID(1)))
	copyDir := filepath.Join(t.TempDir(), "outbox")
	if err := os.CopyFS(copyDir, os.DirFS(first.dir)); err != nil {
		t.Fatal(err)
	}
	second := newResultOutbox(copyDir)
	if a, b := replayedIDs(first), replayedIDs(second); !slices.Equal(a, b) || len(a) != 1 {
		t.Fatalf("replayed %v and %v, want the same result from both", a, b)
	}
	ackOnSocket(first, testUUID(1))
	if !second.has(testUUID(1)) {
		t.Fatal("one process's ack reached into the other's outbox")
	}
}
