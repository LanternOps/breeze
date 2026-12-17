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
	got, err := LockableSessions(ids, func(id string) (string, error) {
		return strings.Replace(x11Session, "Id=2", "Id="+id, 1), nil
	})
	if err != nil || len(got) != len(ids) {
		t.Fatalf("got %d sessions, err %v; want %d", len(got), err, len(ids))
	}
}

func TestLockableSessionsKeepsOnlyLocalGraphicalUserSessions(t *testing.T) {
	blocks := map[string]string{"3": waylandSession, "2": x11Session, "4": ttySession, "5": closingSession, "6": remoteSession}
	got, err := LockableSessions([]string{"2", "3", "4", "5", "6", "7"}, func(id string) (string, error) {
		if b, ok := blocks[id]; ok {
			return b, nil
		}
		return "", errors.New("no such session") // went away: skipped
	})
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, s := range got {
		names = append(names, s.ID+"="+s.Username)
	}
	if strings.Join(names, ",") != "2=bob,3=alice" {
		t.Fatalf("got %v, want [2=bob 3=alice]", names)
	}
}

func TestLockableSessionsErrorsOnlyWhenEveryQueryFailed(t *testing.T) {
	fail := func(string) (string, error) { return "", errors.New("logind down") }
	if _, err := LockableSessions([]string{"1", "2"}, fail); err == nil {
		t.Fatal("every query failed: want an error")
	}
	if got, err := LockableSessions(nil, fail); err != nil || len(got) != 0 {
		t.Fatalf("nobody signed in: got %v, %v; want none, nil", got, err)
	}
}
