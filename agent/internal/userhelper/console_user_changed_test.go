package userhelper

import (
	"encoding/json"
	"testing"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// The desktop sessions of a Mac live in the helper, so only the helper can tell
// their viewers that the console changed (#15058). The state must be broadcast
// by the time dispatch returns: a logout and a login right after it must not
// change places.
func TestConsoleUserChangedTellsTheViewersInOrder(t *testing.T) {
	c := &Client{desktopMgr: newHelperDesktopManager(ipc.HelperRoleSystem, "")}
	defer c.desktopMgr.stopAll()

	for _, tc := range []struct{ username, state, viewerName string }{
		{"loginwindow", "loginwindow", ""},
		{"alice", "user_session", "alice"},
		{"loginwindow", "loginwindow", ""},
	} {
		payload, err := json.Marshal(ipc.ConsoleUserChangedPayload{Username: tc.username})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := c.dispatch(&ipc.Envelope{Type: ipc.TypeConsoleUserChanged, Payload: payload}); err != nil {
			t.Fatal(err)
		}
		state, name := c.desktopMgr.mgr.DesktopState()
		if state != tc.state || name != tc.viewerName {
			t.Fatalf("after %q: state = %q, name = %q; want %q, %q", tc.username, state, name, tc.state, tc.viewerName)
		}
	}
}
