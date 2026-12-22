package sessionbroker

// The table of system answers the breeze-group rule is checked against, in Go
// (TestSessionAnswerFixtures) and in the installers' shell copy
// (TestGraphicalSessionUIDsShellMatchesGo). Each entry is a console owner and
// the `scutil` output for `show State:/Users/ConsoleUser`, shaped like what
// macOS prints, and states who qualifies and whether the answer is complete.
//
// Complete means the session list was present and every entry in it was read:
// only then can an account missing from the answer be taken as signed out.
// Accounts that qualify are added whether or not the answer is complete; no
// account is removed on an incomplete answer.

import (
	"errors"
	"reflect"
	"strings"
	"testing"
)

var errFakeQuery = errors.New("fake query failed")

const (
	// The session list key is absent: the console owner is the only answer.
	scutilNoSessionList = `<dictionary> {
  GID : 20
  Name : alice
  UID : 501
}
`
	// The same at the login screen: nobody is on the console, and the list
	// that would name background sessions is missing.
	scutilNoSessionListLoginScreen = `<dictionary> {
  GID : 0
  Name : loginwindow
  UID : 0
}
`
	// Output cut off inside the second session entry.
	scutilTruncated = `<dictionary> {
  GID : 20
  Name : alice
  SessionInfo : <array> {
    0 : <dictionary> {
      kCGSSessionIDKey : 257
      kCGSSessionUserIDKey : 501
      kCGSSessionUserNameKey : alice
    }
    1 : <dictionary> {
      kCGSSessionIDKey : 258
      kCGSSessionUserIDKey : 502
`
	// Keys the rule does not know about, a nested dictionary inside a session
	// entry (whose owner-like line is not the entry's owner) and binary data.
	scutilExtraKeys = `<dictionary> {
  GID : 20
  Name : alice
  NewTopLevelKey : 1
  SessionInfo : <array> {
    0 : <dictionary> {
      CGSSessionUniqueSessionUUID : 00000000-0000-0000-0000-000000000001
      kCGSSessionAuditIDKey : 100021
      kCGSSessionNewKey : <data> 0x0102
      kCGSSessionNested : <dictionary> {
        kCGSSessionUserIDKey : 777
      }
      kCGSSessionUserIDKey : 501
      kCGSSessionUserNameKey : alice
    }
  }
  OtherList : <array> {
    0 : <dictionary> {
      kCGSSessionUserIDKey : 778
    }
  }
  UID : 501
}
`
	scutilEmptySessionList = `<dictionary> {
  GID : 0
  Name : loginwindow
  SessionInfo : <array> {
  }
  UID : 0
}
`
	// A session entry that names no owner cannot be attributed to anyone.
	scutilEntryWithoutOwner = `<dictionary> {
  SessionInfo : <array> {
    0 : <dictionary> {
      kCGSSessionIDKey : 257
      kCGSSessionUserIDKey : 501
    }
    1 : <dictionary> {
      kCGSSessionIDKey : 258
    }
  }
}
`
	// One entry with two owner lines is not trusted for either.
	scutilEntryWithTwoOwners = `<dictionary> {
  SessionInfo : <array> {
    0 : <dictionary> {
      kCGSSessionUserIDKey : 501
      kCGSSessionUserIDKey : 502
    }
  }
}
`
	scutilMalformedOwnerValue = `<dictionary> {
  SessionInfo : <array> {
    0 : <dictionary> {
      kCGSSessionUserIDKey : 501
    }
    1 : <dictionary> {
      kCGSSessionUserIDKey : 502 extra
    }
    2 : <dictionary> {
      kCGSSessionUserIDKey : -503
    }
    3 : <dictionary> {
      kCGSSessionUserIDKey : 5x04
    }
  }
}
`
	scutilSessionListNotArray = `<dictionary> {
  SessionInfo : <dictionary> {
    kCGSSessionUserIDKey : 501
  }
}
`
	scutilTrailingContent = scutilOneSession + `  kCGSSessionUserIDKey : 502
`
	// An owner line written without spaces around the colon is not in the
	// grammar scutil prints, so it is not read as anything.
	scutilOwnerWithoutSpaces = `<dictionary> {
  SessionInfo : <array> {
    0 : <dictionary> {
      kCGSSessionUserIDKey : 501
      kCGSSessionUserIDKey:502
    }
  }
  UID : 501
}
`

	// The next four are what the session list would look like if a display
	// name (kCGSessionLongUserNameKey, which scutil prints after the owner
	// line) could carry line breaks. Each line of the display name below "x"
	// was written by alice, not by scutil.
	//
	// Hide: alice's display name closes her own entry and the list, then
	// opens an array and a dictionary that the real closing lines of her
	// entry and of the list balance. bob's real entry, still signed in, then
	// sits outside the session list.
	scutilDisplayNameHidesUser = `<dictionary> {
  GID : 20
  Name : alice
  SessionInfo : <array> {
    0 : <dictionary> {
      kCGSSessionUserIDKey : 501
      kCGSSessionUserNameKey : alice
      kCGSessionLongUserNameKey : x
    }
  }
  X : <array> {
    Y : <dictionary> {
      kSCSecuritySessionID : 100021
    }
    1 : <dictionary> {
      kCGSSessionUserIDKey : 502
      kCGSSessionUserNameKey : bob
    }
  }
  UID : 501
}
`
	// The same with dictionaries only, which needs no array index and so
	// passes every grammar check: only launchd's answer keeps bob.
	scutilDisplayNameHidesUserInDictionary = `<dictionary> {
  GID : 20
  Name : alice
  SessionInfo : <array> {
    0 : <dictionary> {
      kCGSSessionUserIDKey : 501
      kCGSSessionUserNameKey : alice
      kCGSessionLongUserNameKey : x
    }
  }
  X : <dictionary> {
    Y : <dictionary> {
      kSCSecuritySessionID : 100021
    }
    1 : <dictionary> {
      kCGSSessionUserIDKey : 502
      kCGSSessionUserNameKey : bob
    }
  }
  UID : 501
}
`
	// Add: alice's display name closes her entry and opens one for sshuser
	// (777), who has only a remote shell login; the real closing line of her
	// entry closes it.
	scutilDisplayNameAddsUser = `<dictionary> {
  GID : 20
  Name : alice
  SessionInfo : <array> {
    0 : <dictionary> {
      kCGSSessionUserIDKey : 501
      kCGSessionLongUserNameKey : x
    }
    9 : <dictionary> {
      kCGSSessionUserIDKey : 777
      kSCSecuritySessionID : 100021
    }
  }
  UID : 501
}
`
)

// The same with the next array index, which passes every grammar check:
// only launchd's answer keeps sshuser out.
var scutilDisplayNameAddsUserNextIndex = strings.Replace(scutilDisplayNameAddsUser, "    9 : <dictionary> {", "    1 : <dictionary> {", 1)

// guiAliceBob is a host where alice and bob are signed in graphically and
// nobody else is, whatever the session list says.
var guiAliceBob = map[int]GUISessionState{501: GUISessionPresent, 502: GUISessionPresent}

type sessionAnswerFixture struct {
	name         string
	owner        string // console owner uid; "" = that read fails
	state        string // scutil output; "" = scutil fails or times out
	wantUsers    []string
	wantComplete bool
	// gui is launchd's answer per uid; nil is an honest host (see
	// fakeSessionSystem.gui).
	gui map[int]GUISessionState
}

var sessionAnswerFixtures = []sessionAnswerFixture{
	{"login screen", "0", scutilLoginScreen, nil, true, nil},
	{"one user", "501", scutilOneSession, []string{"alice"}, true, nil},
	{"two users (fast user switching)", "501", scutilTwoSessions, []string{"alice", "bob"}, true, nil},
	{"root and system accounts", "88", scutilSystemAccounts, []string{"alice"}, true, nil},
	{"a value containing the key text", "0", scutilLookalikeLines, []string{"alice"}, false, nil},
	{"unexpected extra keys", "501", scutilExtraKeys, []string{"alice"}, true, nil},
	{"empty session list at the login screen", "0", scutilEmptySessionList, nil, true, nil},
	{"no session list", "501", scutilNoSessionList, []string{"alice"}, false, nil},
	{"no session list at the login screen", "0", scutilNoSessionListLoginScreen, nil, false, nil},
	{"truncated output", "501", scutilTruncated, []string{"alice"}, false, nil},
	{"no such key", "501", scutilNoKey, []string{"alice"}, false, nil},
	{"session list fails", "501", "", []string{"alice"}, false, nil},
	{"console owner fails", "", scutilTwoSessions, []string{"alice", "bob"}, false, nil},
	{"both fail", "", "", nil, false, nil},
	{"console owner missing from the session list", "502", scutilOneSession, []string{"alice", "bob"}, false, nil},
	{"an entry without an owner", "0", scutilEntryWithoutOwner, []string{"alice"}, false, nil},
	{"an entry with two owners", "0", scutilEntryWithTwoOwners, nil, false, nil},
	{"malformed owner values", "0", scutilMalformedOwnerValue, []string{"alice"}, false, nil},
	{"session list that is not an array", "501", scutilSessionListNotArray, []string{"alice"}, false, nil},
	{"content after the closing brace", "501", scutilTrailingContent, []string{"alice"}, false, nil},
	{"an owner line without spaces around the colon", "501", scutilOwnerWithoutSpaces, []string{"alice"}, false, nil},
	{"a display name that hides a signed-in user", "501", scutilDisplayNameHidesUser, []string{"alice"}, false, guiAliceBob},
	{"a display name that hides a signed-in user, dictionaries only", "501", scutilDisplayNameHidesUserInDictionary, []string{"alice"}, true, guiAliceBob},
	{"a display name that adds a remote-shell user", "501", scutilDisplayNameAddsUser, []string{"alice"}, false, guiAliceBob},
	{"a display name that adds a remote-shell user, next index", "501", scutilDisplayNameAddsUserNextIndex, []string{"alice"}, false, guiAliceBob},
}

func (f sessionAnswerFixture) system() fakeSessionSystem {
	sys := fakeSessionSystem{usernames: testUsernames, gui: f.gui}
	if f.owner == "" {
		sys.ownerErr = errFakeQuery
	} else {
		n := 0
		for _, r := range f.owner {
			n = n*10 + int(r-'0')
		}
		sys.ownerUID = n
	}
	if f.state == "" {
		sys.stateErr = errFakeQuery
	} else {
		sys.state = f.state
	}
	return sys
}

func TestSessionAnswerFixtures(t *testing.T) {
	for _, f := range sessionAnswerFixtures {
		t.Run(f.name, func(t *testing.T) {
			got, err := ResolveGraphicalSessionUsers(f.system())
			if f.owner == "" && f.state == "" {
				if err == nil {
					t.Fatalf("want an error when both reads fail, got %+v", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if !reflect.DeepEqual(got.Usernames, f.wantUsers) {
				t.Errorf("Usernames = %q, want %q", got.Usernames, f.wantUsers)
			}
			if got.Complete != f.wantComplete {
				t.Errorf("Complete = %v, want %v", got.Complete, f.wantComplete)
			}
		})
	}
}

// Who is removed for each fixture: with alice, bob and carol all recorded
// members, two confirming reconciles remove exactly the recorded accounts the
// answer leaves out when it is complete and launchd shows without a graphical
// session, and nobody when the answer is not complete.
func TestSessionAnswerFixturesRemovals(t *testing.T) {
	for _, f := range sessionAnswerFixtures {
		t.Run(f.name, func(t *testing.T) {
			recorded := []string{"alice", "bob", "carol"}
			g, r := newFakeGroup(recorded...), &fakeRecord{names: recorded}
			clock := newFakeClock()
			confirm := newTestConfirmation(clock)
			var removed []string
			for range 2 {
				res, _ := ReconcileIPCGroupMembers(f.system(), g, r, confirm)
				removed = append(removed, res.Removed...)
				clock.advance(IPCGroupRemovalConfirmInterval)
			}
			var want []string
			if f.wantComplete {
				signedIn := map[string]bool{}
				for _, u := range f.wantUsers {
					signedIn[u] = true
				}
				// launchd's answer vetoes the removal of anyone it may
				// still hold a graphical session for.
				sys := f.system()
				for uid, name := range testUsernames {
					if sys.GUISession(uid) != GUISessionAbsent {
						signedIn[name] = true
					}
				}
				for _, u := range recorded {
					if !signedIn[u] {
						want = append(want, u)
					}
				}
			}
			if !reflect.DeepEqual(removed, want) {
				t.Fatalf("removed %q, want %q", removed, want)
			}
		})
	}
}

// The fixtures must stay shaped like scutil output: every one that is not an
// error opens with the top-level dictionary or says the key is missing.
func TestSessionAnswerFixturesAreScutilShaped(t *testing.T) {
	for _, f := range sessionAnswerFixtures {
		if f.state == "" || f.state == scutilNoKey {
			continue
		}
		if !strings.HasPrefix(f.state, "<dictionary> {\n") {
			t.Errorf("%s: fixture does not start like scutil output", f.name)
		}
	}
}

// The display-name shapes must neither add the remote-shell account nor
// remove the signed-in one, whichever check catches them.
func TestDisplayNameShapesNeitherAddNorRemove(t *testing.T) {
	shapes := map[string]string{
		"hide":                    scutilDisplayNameHidesUser,
		"hide, dictionaries only": scutilDisplayNameHidesUserInDictionary,
		"add":                     scutilDisplayNameAddsUser,
		"add, next index":         scutilDisplayNameAddsUserNextIndex,
	}
	for name, state := range shapes {
		t.Run(name, func(t *testing.T) {
			sys := fakeSessionSystem{ownerUID: 501, state: state, usernames: testUsernames, gui: guiAliceBob}
			recorded := []string{"alice", "bob"}
			g, r := newFakeGroup(recorded...), &fakeRecord{names: recorded}
			clock := newFakeClock()
			confirm := newTestConfirmation(clock)
			for i := range 3 {
				res, err := ReconcileIPCGroupMembers(sys, g, r, confirm)
				if err != nil {
					t.Fatal(err)
				}
				if len(res.Removed) != 0 {
					t.Fatalf("reconcile %d removed %q", i, res.Removed)
				}
				clock.advance(IPCGroupRemovalConfirmInterval)
			}
			if g.members["sshuser"] {
				t.Fatal("sshuser, who has no graphical session, was added")
			}
			if !g.members["bob"] {
				t.Fatal("bob, who is signed in, was removed")
			}
		})
	}
}
