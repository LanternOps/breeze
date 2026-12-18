package linuxsession

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

func TestParseSessionIDsReportsTruncation(t *testing.T) {
	ids, truncated := parseSessionIDs("  2 1000 alice seat0 tty2\n 3 1001 bob\n\n")
	if strings.Join(ids, ",") != "2,3" || truncated {
		t.Fatalf("ids=%v truncated=%v, want [2 3] false", ids, truncated)
	}

	var b strings.Builder
	for i := 1; i <= maxEnumeratedSessions; i++ {
		fmt.Fprintf(&b, "%d 1000 user\n", i)
	}
	ids, truncated = parseSessionIDs(b.String())
	if len(ids) != maxEnumeratedSessions || truncated {
		t.Fatalf("exactly the cap: len=%d truncated=%v, want %d false", len(ids), truncated, maxEnumeratedSessions)
	}
	fmt.Fprintf(&b, "%d 1000 user\n", maxEnumeratedSessions+1)
	ids, truncated = parseSessionIDs(b.String())
	if len(ids) != maxEnumeratedSessions || !truncated {
		t.Fatalf("one past the cap: len=%d truncated=%v, want %d true", len(ids), truncated, maxEnumeratedSessions)
	}
}

// A lock must reach every graphical session, not only the first eight a
// dialog would be shown in.
func TestLockableSessionsHasNoDialogCap(t *testing.T) {
	ids := make([]string, 0, maxSessions+4)
	for i := range maxSessions + 4 {
		ids = append(ids, fmt.Sprintf("%d", 100+i))
	}
	got := LockableSessions(ids, func(id string) (string, error) {
		return strings.Replace(x11Session, "Id=2", "Id="+id, 1), nil
	})
	if len(got.Sessions) != len(ids) || len(got.Unreadable) != 0 {
		t.Fatalf("got %+v; want %d sessions", got, len(ids))
	}
}

func TestLockableSessionsKeepsOnlyLocalGraphicalUserSessions(t *testing.T) {
	blocks := map[string]string{"3": waylandSession, "2": x11Session, "4": ttySession, "5": closingSession, "6": remoteSession}
	got := LockableSessions([]string{"2", "3", "4", "5", "6"}, func(id string) (string, error) {
		return blocks[id], nil
	})
	if len(got.Unreadable) != 0 {
		t.Fatalf("unreadable = %v", got.Unreadable)
	}
	var names []string
	for _, s := range got.Sessions {
		names = append(names, s.ID+"="+s.Username)
	}
	if strings.Join(names, ",") != "2=bob,3=alice" {
		t.Fatalf("got %v, want [2=bob 3=alice]", names)
	}
}

// A session whose show-session fails or runs out of time may be graphical:
// it is listed as unreadable, never dropped.
func TestLockableSessionsListsUnreadableSessions(t *testing.T) {
	got := LockableSessions([]string{"2", "7", "8"}, func(id string) (string, error) {
		switch id {
		case "2":
			return x11Session, nil
		case "7":
			return "", errors.New("signal: killed") // ran out of time
		default:
			return "", errors.New("no such session")
		}
	})
	if len(got.Sessions) != 1 || got.Sessions[0].ID != "2" || strings.Join(got.Unreadable, ",") != "7,8" {
		t.Fatalf("got %+v, want session 2 and unreadable [7 8]", got)
	}
	if empty := LockableSessions(nil, nil); len(empty.Sessions) != 0 || len(empty.Unreadable) != 0 {
		t.Fatalf("nobody signed in: got %+v", empty)
	}
}
