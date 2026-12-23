package heartbeat

import (
	"bytes"
	"log/slog"
	"path/filepath"
	"testing"

	"github.com/breeze-rmm/agent/internal/websocket"
)

// #15187: the REST twin of a websocket result runs in the background. When its
// submit fails it writes to the package logger, and the next test swaps that
// logger. The twin must finish before the test that started it ends (the
// harness waits for it), or the two race (-race).
func TestTwinSubmitDoesNotOutliveItsTest(t *testing.T) {
	api := newFakeAPI(t, false, restStatus(500, `{"error":"result_processing_failed"}`))

	t.Run("command", func(t *testing.T) {
		h := newDeliveryHeartbeat(t, api.URL, filepath.Join(t.TempDir(), "outbox"), completed)
		h.HandleCommand(websocket.Command{ID: testUUID(1), Type: deliveryTestType})
	})

	t.Run("next", func(t *testing.T) {
		var logs bytes.Buffer
		prev := log
		log = slog.New(slog.NewTextHandler(&logs, nil))
		t.Cleanup(func() { log = prev })
	})
}
