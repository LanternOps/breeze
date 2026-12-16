package desktop

import "testing"

// #13043: who owns a Windows record, and so who may recover it.
func TestWallpaperOwnerFor(t *testing.T) {
	const user = "S-1-5-21-1-2-3-1001"
	const system = "S-1-5-18"
	tests := []struct {
		name      string
		facts     windowsSessionFacts
		wantOwner string
		wantOK    bool
	}{
		{name: "service in session 0", facts: windowsSessionFacts{sessionKnown: true, session: 0, processSID: system, processIsSystem: true}},
		{name: "session 0 even with a user token", facts: windowsSessionFacts{sessionKnown: true, session: 0, sessionUserSID: user}},
		{name: "session unreadable", facts: windowsSessionFacts{sessionKnown: false, sessionUserSID: user, processSID: user}},
		{name: "SYSTEM helper in a signed-in session", facts: windowsSessionFacts{sessionKnown: true, session: 2, sessionUserSID: user, processSID: system, processIsSystem: true}, wantOwner: user, wantOK: true},
		{name: "SYSTEM helper at the logon screen", facts: windowsSessionFacts{sessionKnown: true, session: 1, processSID: system, processIsSystem: true}},
		{name: "agent run by the user (no session token)", facts: windowsSessionFacts{sessionKnown: true, session: 1, processSID: user}, wantOwner: user, wantOK: true},
		{name: "no identity at all", facts: windowsSessionFacts{sessionKnown: true, session: 1}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			owner, ok := wallpaperOwnerFor(tt.facts)
			if owner != tt.wantOwner || ok != tt.wantOK {
				t.Fatalf("wallpaperOwnerFor(%+v) = %q, %v, want %q, %v", tt.facts, owner, ok, tt.wantOwner, tt.wantOK)
			}
		})
	}
}
