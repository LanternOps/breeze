package heartbeat

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	gwebsocket "github.com/gorilla/websocket"

	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/secmem"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// TestHandleBackupResult_NoWSClient_PersistsToOutbox proves FIX 2: a terminal
// backup result that arrives while there is no live WS client (agent startup or
// a WS teardown gap) is persisted to the outbox instead of being dropped, so
// the next reconnect flushes it. Before the fix, the handler early-returned
// when wsClient == nil, orphaning the server-side job as "running" forever.
func TestHandleBackupResult_NoWSClient_PersistsToOutbox(t *testing.T) {
	outbox := newResultOutbox(filepath.Join(t.TempDir(), "outbox"))
	h := &Heartbeat{resultOutbox: outbox} // wsClient intentionally nil

	res := backupipc.BackupCommandResult{
		CommandID: "cmd-nows",
		Success:   true,
		Stdout:    `{"snapshotId":"abc"}`,
	}
	payload, err := json.Marshal(res)
	if err != nil {
		t.Fatal(err)
	}
	env := &ipc.Envelope{ID: "e1", Type: backupipc.TypeBackupResult, Payload: payload}

	// Passing a nil session is safe: the backup-result branch does not touch it.
	h.handleUserHelperMessage(nil, env)

	entries, err := os.ReadDir(outbox.dir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected 1 persisted outbox entry with nil wsClient, got %v (err=%v)", entries, err)
	}

	var delivered []websocket.CommandResult
	outbox.Replay(func(r websocket.CommandResult) error {
		delivered = append(delivered, r)
		return nil
	}, nil)
	if len(delivered) != 1 || delivered[0].CommandID != "cmd-nows" || delivered[0].Status != "completed" {
		t.Fatalf("outbox flushed %+v, want one completed cmd-nows", delivered)
	}
}

// #3027: on the async path — the one every modern backup_run takes — a FAILED
// terminal result used to deliver stderr and nothing else, because error and
// body were an either/or. That discarded the job body the helper populates
// precisely so a failed run keeps its VSS diagnostics, warning text and partial
// counters. Both must ride together, and the run must still be `failed`.
func TestHandleBackupResult_FailedRunKeepsItsBody(t *testing.T) {
	outbox := newResultOutbox(filepath.Join(t.TempDir(), "outbox"))
	h := &Heartbeat{resultOutbox: outbox} // wsClient intentionally nil

	res := backupipc.BackupCommandResult{
		CommandID: "cmd-failed",
		Success:   false,
		Stderr:    "upload destination unreachable",
		Stdout:    `{"status":"failed","errorCount":3,"warning":"VSS shadow copy could not be created","vssMetadata":{"shadowCopyId":"set-1","unprotectedVolumes":["D:\\"]}}`,
	}
	payload, err := json.Marshal(res)
	if err != nil {
		t.Fatal(err)
	}
	env := &ipc.Envelope{ID: "e-failed", Type: backupipc.TypeBackupResult, Payload: payload}

	h.handleUserHelperMessage(nil, env)

	var delivered []websocket.CommandResult
	outbox.Replay(func(r websocket.CommandResult) error {
		delivered = append(delivered, r)
		return nil
	}, nil)
	if len(delivered) != 1 {
		t.Fatalf("expected exactly one delivered result, got %+v", delivered)
	}
	got := delivered[0]

	// A body must never green a failed run — the server reads the job's
	// terminal status from this field alone.
	if got.Status != "failed" {
		t.Fatalf("failed run must stay failed, got %q", got.Status)
	}
	if got.Error != "upload destination unreachable" {
		t.Errorf("failure reason lost: %q", got.Error)
	}

	body, isObject := got.Result.(map[string]any)
	if !isObject {
		t.Fatalf("failed run must carry its job body as a structured result, got %#v", got.Result)
	}
	if body["vssMetadata"] == nil {
		t.Errorf("VSS diagnostics dropped from the failed run: %#v", body)
	}
	if body["warning"] != "VSS shadow copy could not be created" {
		t.Errorf("warning dropped from the failed run: %#v", body)
	}
	if fmt.Sprint(body["errorCount"]) != "3" {
		t.Errorf("partial counters dropped from the failed run: %#v", body)
	}
}

// TestSetWebSocketClient_ReconnectReplaysTheOutbox proves the flush-on-
// reconnect wiring end-to-end: SetWebSocketClient points ws.OnConnected at
// replayUnacknowledgedResults, so when the read pump parses the server's
// "connected" welcome frame on (re)connect, the pending outbox entry is
// redelivered over the fresh connection, and goes once the server acks it.
func TestSetWebSocketClient_ReconnectReplaysTheOutbox(t *testing.T) {
	got := make(chan websocket.CommandResult, 1)
	upgrader := gwebsocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		// Welcome frame — this is what fires OnConnected on the client read pump.
		_ = conn.WriteJSON(map[string]any{"type": "connected"})
		for {
			_, msg, err := conn.ReadMessage()
			if err != nil {
				return
			}
			var res websocket.CommandResult
			if json.Unmarshal(msg, &res) == nil && res.Type == "command_result" {
				select {
				case got <- res:
				default:
				}
				_ = conn.WriteJSON(map[string]any{"type": "ack", "commandId": res.CommandID})
			}
		}
	}))
	defer srv.Close()

	outbox := newResultOutbox(filepath.Join(t.TempDir(), "outbox"))
	outbox.Enqueue(testResult(journalTestCmdID))

	h := &Heartbeat{resultOutbox: outbox}
	cfg := &websocket.Config{
		ServerURL:       srv.URL,
		AgentID:         "a",
		AuthToken:       secmem.NewSecureString("tok"),
		StartDialWindow: noStartDialJitter(),
	}
	ws := websocket.New(cfg, func(websocket.Command) websocket.CommandResult {
		return websocket.CommandResult{}
	})
	h.SetWebSocketClient(ws)
	if ws.OnConnected == nil {
		t.Fatal("SetWebSocketClient did not wire OnConnected")
	}

	go ws.Start()
	defer ws.Stop()

	select {
	case res := <-got:
		if res.CommandID != journalTestCmdID {
			t.Fatalf("server received flushed result %q, want %q", res.CommandID, journalTestCmdID)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for the stored result to be replayed on reconnect")
	}
	waitForEmptyOutbox(t, outbox)
}
