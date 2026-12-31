package heartbeat

import (
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/tunnel"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// A send that waits for room must end with its tunnel, or it waits as long as
// the server is away.
func TestASendOfAClosedTunnelDoesNotWait(t *testing.T) {
	stubCheckedDestination(t)
	var onData tunnel.DataCallback
	previous := openTunnelSession
	openTunnelSession = func(_ *tunnel.Manager, _ string, _ string, _ int, _ string, data tunnel.DataCallback, _ tunnel.CloseCallback) error {
		onData = data
		return nil
	}
	t.Cleanup(func() { openTunnelSession = previous })

	ws := websocket.New(&websocket.Config{}, nil)
	h := &Heartbeat{tunnelMgr: tunnel.NewManager(false), wsClient: ws}
	if result := handleTunnelOpen(h, tunnelOpenPayload("printer.example", 8443, "proxy", "192.0.2.0/24:8443")); result.Status != "completed" {
		t.Fatalf("result = %+v", result)
	}

	_, room := ws.BinaryFrameChanStats()
	for range room { // nothing is connected, so nothing leaves the queue
		onData("t1", []byte("x"), nil)
	}
	closed, returned := make(chan struct{}), make(chan struct{})
	go func() {
		onData("t1", []byte("x"), closed)
		close(returned)
	}()
	select {
	case <-returned:
		t.Fatal("setup: the queue has room")
	case <-time.After(20 * time.Millisecond):
	}
	close(closed)
	select {
	case <-returned:
	case <-time.After(5 * time.Second):
		t.Fatal("the send still waits after its tunnel was closed")
	}
}
