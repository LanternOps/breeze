package heartbeat

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/websocket"
)

func countLines(log, message, with string) int {
	n := 0
	for _, line := range strings.Split(log, "\n") {
		if strings.Contains(line, message) && strings.Contains(line, with) {
			n++
		}
	}
	return n
}

func freshTunnelLogs(t *testing.T) *syncBuffer {
	t.Helper()
	tunnelLogs = logging.RepeatLimit{}
	t.Cleanup(func() { tunnelLogs = logging.RepeatLimit{} })
	return captureLog(t, "debug")
}

func TestFailedTunnelSendsAreLoggedOncePerTunnelAndReason(t *testing.T) {
	buf := freshTunnelLogs(t)
	for i := 0; i < 1000; i++ {
		noteTunnelSend("t1", errors.New("client is stopped"))
		noteTunnelSend("t2", errors.New("client is stopped"))
		noteTunnelSend("t2", errors.New("another reason"))
		noteTunnelSend("t3", websocket.ErrTunnelClosed)
		noteTunnelSend("t4", nil)
	}
	for tunnel, want := range map[string]int{"t1": 1, "t2": 2, "t3": 0, "t4": 0} {
		if n := countLines(buf.String(), "failed to send tunnel data", "tunnelId="+tunnel); n != want {
			t.Errorf("%d lines for %s, want %d", n, tunnel, want)
		}
	}
}

func TestTunnelDataCommandsAreLoggedOncePerTunnel(t *testing.T) {
	buf := freshTunnelLogs(t)
	const n = 200
	for _, cmdType := range []string{tools.CmdTunnelData, tools.CmdDesktopInput} {
		original := handlerRegistry[cmdType]
		t.Cleanup(func() { handlerRegistry[cmdType] = original })
		handlerRegistry[cmdType] = func(*Heartbeat, Command) tools.CommandResult {
			return tools.CommandResult{Status: "completed"}
		}
	}
	h := &Heartbeat{}
	for i := 0; i < n; i++ {
		h.executeCommand(Command{ID: fmt.Sprintf("data-%d", i), Type: tools.CmdTunnelData, Payload: map[string]any{"tunnelId": "t1"}})
		h.executeCommand(Command{ID: "data-0", Type: tools.CmdTunnelData, Payload: map[string]any{"tunnelId": "t1"}})
		h.executeCommand(Command{ID: fmt.Sprintf("input-%d", i), Type: tools.CmdDesktopInput})
	}
	if got := countLines(buf.String(), "processing command", tools.CmdTunnelData); got != 1 {
		t.Errorf("%d lines for %d pieces, want 1", got, n)
	}
	if got := countLines(buf.String(), "skipping duplicate command", tools.CmdTunnelData); got != 1 {
		t.Errorf("%d lines for %d duplicates, want 1", got, n)
	}
	if got := countLines(buf.String(), "processing command", tools.CmdDesktopInput); got != n {
		t.Errorf("%d lines for %d other commands, want one each", got, n)
	}
}
