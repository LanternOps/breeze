package heartbeat

import (
	"encoding/json"
	"net"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/remote/desktop"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

func TestKeepWallpaperFromPayload(t *testing.T) {
	tests := []struct {
		name    string
		payload map[string]any
		want    bool
	}{
		{"absent", map[string]any{}, false},
		{"blank", map[string]any{"blankWallpaper": true}, false},
		{"keep", map[string]any{"blankWallpaper": false}, true},
		{"wrong type", map[string]any{"blankWallpaper": "false"}, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := keepWallpaperFromPayload(tt.payload); got != tt.want {
				t.Fatalf("keepWallpaperFromPayload = %v, want %v", got, tt.want)
			}
			if got := parseDesktopSessionPolicy(tt.payload).KeepWallpaper; got != tt.want {
				t.Fatalf("policy.KeepWallpaper = %v, want %v", got, tt.want)
			}
		})
	}
}

// Most sessions run in the user helper, so the choice has to survive the IPC
// request the agent builds and the helper's decode of it.
func TestKeepWallpaperReachesHelperPolicy(t *testing.T) {
	for _, keep := range []bool{true, false} {
		serverConn, clientConn := net.Pipe()
		serverIPC := ipc.NewConn(serverConn)
		clientIPC := ipc.NewConn(clientConn)
		session := sessionbroker.NewSession(serverIPC, 1000, "1000", "alice", "quartz", "helper-wallpaper", []string{"desktop"})
		go session.RecvLoop(func(*sessionbroker.Session, *ipc.Envelope) {})

		done := make(chan struct{})
		go func() {
			defer close(done)
			if err := clientIPC.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
				t.Errorf("set read deadline: %v", err)
				return
			}
			env, err := clientIPC.Recv()
			if err != nil {
				t.Errorf("recv: %v", err)
				return
			}
			var req ipc.DesktopStartRequest
			if err := json.Unmarshal(env.Payload, &req); err != nil {
				t.Errorf("decode: %v", err)
				return
			}
			if got := desktop.ResolveSessionPolicyFromIPC(req).KeepWallpaper; got != keep {
				t.Errorf("helper policy KeepWallpaper = %v, want %v", got, keep)
			}
			payload, _ := json.Marshal(ipc.DesktopStartResponse{SessionID: req.SessionID, Answer: "ok"})
			if err := clientIPC.Send(&ipc.Envelope{ID: env.ID, Type: ipc.TypeDesktopStart, Payload: payload}); err != nil {
				t.Errorf("send: %v", err)
				return
			}
			// Drain the ICE trickle notification so the pipe does not block.
			if _, err := clientIPC.Recv(); err != nil {
				t.Errorf("recv trickle notification: %v", err)
			}
		}()

		h := &Heartbeat{helperFinder: func(string) *sessionbroker.Session { return session }}
		policy := parseDesktopSessionPolicy(map[string]any{"blankWallpaper": !keep})
		result := h.startDesktopViaHelper("desktop-wallpaper", "offer", nil, 0, policy, map[string]any{})
		<-done
		_ = clientIPC.Close()
		_ = session.Close()
		if result.Status != "completed" {
			t.Fatalf("status = %s: %s", result.Status, result.Error)
		}
	}
}
