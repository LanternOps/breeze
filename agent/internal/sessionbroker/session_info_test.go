package sessionbroker

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestBuildSessionInfoItems(t *testing.T) {
	detected := []DetectedSession{
		{Session: "0", Username: "", State: "connected", Type: "services"},                                                     // filtered: services
		{Session: "1", Username: "console-user", State: "active", Type: "console", IdleFor: 7 * time.Minute, IdleKnown: true},  // kept, idle 7
		{Session: "3", Username: "rdp-alice", State: "active", Type: "rdp"},                                                    // kept, idle unknown
		{Session: "4", Username: "", State: "connected", Type: "rdp"},                                                          // filtered: no user (RDP listener)
		{Session: "not-a-number", Username: "x", State: "active", Type: "rdp"},                                                 // filtered: unparseable id
		{Session: "5", Username: "rdp-bob", State: "disconnected", Type: "rdp", IdleFor: 30 * 24 * time.Hour, IdleKnown: true}, // kept, idle capped
	}
	items := BuildSessionInfoItems(detected, map[string]bool{"3": true}, "1")

	if len(items) != 3 {
		t.Fatalf("expected 3 items, got %d: %+v", len(items), items)
	}
	if items[0].SessionID != 1 || items[0].IdleMinutes == nil || *items[0].IdleMinutes != 7 || items[0].HelperConnected || items[0].SignInScreen {
		t.Errorf("item 0 wrong: %+v", items[0])
	}
	if items[1].SessionID != 3 || items[1].IdleMinutes != nil || !items[1].HelperConnected {
		t.Errorf("item 1 wrong: %+v", items[1])
	}
	if items[2].SessionID != 5 || items[2].IdleMinutes == nil || *items[2].IdleMinutes != 10080 || items[2].State != "disconnected" {
		t.Errorf("item 2 wrong: %+v", items[2])
	}
}

func TestBuildSessionInfoItemsNilHelperMap(t *testing.T) {
	items := BuildSessionInfoItems([]DetectedSession{{Session: "2", Username: "u", State: "active", Type: "rdp"}}, nil, "")
	if len(items) != 1 || items[0].HelperConnected {
		t.Fatalf("nil helper map should mean HelperConnected=false: %+v", items)
	}
}

// rdsHostAfterReboot is what the Windows detector reports on an RD Session
// Host that nobody has signed in to since a reboot: the services session, the
// console (session 1) at the sign-in screen, and pre-allocated RDP sessions
// with no user. Session 2 is typed "console": a session whose
// WTSClientProtocolType is 0 is, and disconnected RDP sessions revert to 0
// (helper_key.go retainDisconnectedSystemHelper); a pre-allocated one with no
// client attached is assumed to as well. Only the console session id tells
// the real console apart (#13072).
func rdsHostAfterReboot() []DetectedSession {
	return []DetectedSession{
		{Session: "0", Username: "", State: "disconnected", Type: "services"},
		{Session: "1", Username: "", State: "connected", Type: "console"},
		{Session: "2", Username: "", State: "connected", Type: "console"},
		{Session: "3", Username: "", State: "connected", Type: "rdp"},
	}
}

func TestBuildSessionInfoItemsSignInConsoleListedAndMarked(t *testing.T) {
	items := BuildSessionInfoItems(rdsHostAfterReboot(), nil, "1")
	if len(items) != 1 {
		t.Fatalf("nobody signed in: want exactly the console item, got %d: %+v", len(items), items)
	}
	got := items[0]
	if got.SessionID != 1 || got.Username != "" || !got.SignInScreen || got.Type != "console" || got.State != "connected" {
		t.Fatalf("console at the sign-in screen wrong: %+v", got)
	}
}

func TestBuildSessionInfoItemsSignedInConsoleNotMarked(t *testing.T) {
	detected := []DetectedSession{
		{Session: "0", Username: "", State: "disconnected", Type: "services"},
		{Session: "1", Username: "alice", State: "active", Type: "console"},
		{Session: "2", Username: "", State: "connected", Type: "console"},
	}
	items := BuildSessionInfoItems(detected, nil, "1")
	if len(items) != 1 {
		t.Fatalf("signed-in console: want one item, got %d: %+v", len(items), items)
	}
	if items[0].SessionID != 1 || items[0].Username != "alice" || items[0].SignInScreen {
		t.Fatalf("signed-in console must be listed as before, unmarked: %+v", items[0])
	}
}

func TestBuildSessionInfoItemsUnknownConsoleKeepsOldFilter(t *testing.T) {
	// "" is what callers pass when the console session id is unknown (the
	// WTS call failed, or a non-Windows host); "0" is the services session,
	// never a console. Nothing without a user is listed then, as before
	// #13072.
	for _, consoleID := range []string{"", "0"} {
		if items := BuildSessionInfoItems(rdsHostAfterReboot(), nil, consoleID); len(items) != 0 {
			t.Fatalf("consoleID %q: want no items, got %+v", consoleID, items)
		}
	}
}

func TestBuildSessionInfoItemsSignInConsoleExclusions(t *testing.T) {
	cases := []struct {
		name string
		ds   DetectedSession
	}{
		// A failed username query means "could not tell", not "nobody".
		{"username unknown", DetectedSession{Session: "1", Username: "", UsernameUnknown: true, State: "connected", Type: "console"}},
		// A disconnected console is not the sign-in screen; keep the old filter.
		{"disconnected", DetectedSession{Session: "1", Username: "", State: "disconnected", Type: "console"}},
		// The services session is never a desktop target, whatever its id.
		{"services", DetectedSession{Session: "1", Username: "", State: "connected", Type: "services"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if items := BuildSessionInfoItems([]DetectedSession{tc.ds}, nil, "1"); len(items) != 0 {
				t.Fatalf("want no items, got %+v", items)
			}
		})
	}
}

func TestSessionInfoItemSignInScreenWireShape(t *testing.T) {
	signedIn, err := json.Marshal(BuildSessionInfoItems([]DetectedSession{{Session: "1", Username: "alice", State: "active", Type: "console"}}, nil, "1"))
	if err != nil {
		t.Fatal(err)
	}
	// Older servers and web clients never see the field for a signed-in
	// session: the wire shape is unchanged there.
	if strings.Contains(string(signedIn), "signInScreen") {
		t.Fatalf("signed-in item must omit signInScreen: %s", signedIn)
	}
	atSignIn, err := json.Marshal(BuildSessionInfoItems(rdsHostAfterReboot(), nil, "1"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(atSignIn), `"signInScreen":true`) {
		t.Fatalf("sign-in console item must carry signInScreen:true: %s", atSignIn)
	}
}
