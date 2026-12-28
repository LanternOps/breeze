package installer

// Wiring test for breeze-group membership on Linux. The installer creates the
// group but adds no account to it: which accounts belong is decided only by
// the agent (sessionbroker.ReconcileLinuxIPCGroupMembers), from the graphical
// user sessions systemd-logind reports, and is behaviour-tested there against
// fake session lists.

import (
	"os/exec"
	"regexp"
	"testing"
)

var (
	// Any command that writes group membership.
	linuxMembershipWrite = regexp.MustCompile(`(?m)^[^#\n]*\b(usermod\s+[^\n]*-[a-zA-Z]*G|gpasswd\s+(-a|--add|-M|--members)|adduser\s+\S+\s+breeze|addgroup\s+\S+\s+breeze)`)
	// Picking accounts from the login records, which list SSH and text-console
	// logins as well.
	linuxLoginRecordPick = regexp.MustCompile(`(?m)^[^#\n]*\$\(\s*(who|users|w)\b`)
)

func TestLinuxInstallerAddsNoGroupMembers(t *testing.T) {
	const path = "../scripts/install/install-linux.sh"
	s := readRepoFile(t, path)
	if m := linuxMembershipWrite.FindString(s); m != "" {
		t.Fatalf("%s writes group membership itself (%q); the agent decides who joins the breeze group", path, m)
	}
	if m := linuxLoginRecordPick.FindString(s); m != "" {
		t.Fatalf("%s picks accounts from the login records (%q)", path, m)
	}
	if !regexp.MustCompile(`(?m)^\s*groupadd --system breeze`).MatchString(s) {
		t.Fatalf("%s no longer creates the breeze group", path)
	}
	if out, err := exec.Command("bash", "-n", path).CombinedOutput(); err != nil {
		t.Fatalf("bash -n %s: %v\n%s", path, err, out)
	}
}
