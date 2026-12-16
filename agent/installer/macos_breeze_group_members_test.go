package installer

// Wiring tests for breeze-group membership at install time. The rule (which
// accounts own a graphical login session) lives once in
// internal/sessionbroker/ensure_ipc_group.sh, is behaviour-tested there
// against fake system tools, and is checked against the agent's Go copy of the
// same rule (TestGraphicalSessionUIDsShellMatchesGo). These pin that both
// macOS installers call that shared function and carry no membership rule of
// their own.

import (
	"regexp"
	"testing"
)

var (
	definesOwnMembershipLoop = regexp.MustCompile(`(?m)^\s*(function\s+)?(add_console_users_to_breeze_group|add_graphical_session_users_to_breeze_group|breeze_group_has_member)\s*\(\)`)
	// Membership is written only by the shared function, so the installers
	// cannot pick members by a rule of their own.
	directMembershipWrite = regexp.MustCompile(`dscl\s+\.\s+-append\s+/Groups/breeze\s+GroupMembership`)
)

func TestMacInstallersUseSharedGroupMembershipRule(t *testing.T) {
	cases := []struct {
		path string
		call string
	}{
		{"macos/postinstall", `(?m)^add_graphical_session_users_to_breeze_group\s*$`},
		{"../scripts/install/install-darwin.sh", `(?m)^add_graphical_session_users_to_breeze_group\s*$`},
	}
	for _, tc := range cases {
		t.Run(tc.path, func(t *testing.T) {
			s := readRepoFile(t, tc.path)
			if m := definesOwnMembershipLoop.FindString(s); m != "" {
				t.Fatalf("%s defines its own membership function (%q); call the one in %s", tc.path, m, breezeGroupLib)
			}
			if m := directMembershipWrite.FindString(s); m != "" {
				t.Fatalf("%s writes breeze-group membership itself (%q); call the shared function", tc.path, m)
			}
			call := regexp.MustCompile(tc.call).FindStringIndex(s)
			if call == nil {
				t.Fatalf("%s never calls add_graphical_session_users_to_breeze_group", tc.path)
			}
			src := regexp.MustCompile(`(?m)^\. "\$\(dirname "\$0"\)/[^"]*ensure_ipc_group\.sh"`).FindStringIndex(s)
			if src == nil || src[0] > call[0] {
				t.Fatalf("%s calls add_graphical_session_users_to_breeze_group before sourcing the shared library", tc.path)
			}
		})
	}
}
