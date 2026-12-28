package installer

// install-darwin.sh runs under `set -euo pipefail`. Its breeze_group_has_member
// (now shared by both installers from ensure_ipc_group.sh) used to pipe the
// dscl member list into `grep -qx`: grep exits at the first match, the rest of
// a long list hits a closed pipe, and pipefail reports the SIGPIPE as "not a
// member" (the #7960 pattern). The install then appends a duplicate
// GroupMembership entry and can print a false warning. This sources the real
// library under bash with its /usr/bin/dscl pointed at a stub.

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestInstallDarwinBreezeGroupHasMemberSurvivesEarlyMatch(t *testing.T) {
	if _, err := exec.LookPath("bash"); err != nil {
		t.Skip("bash not available")
	}
	lib := readRepoFile(t, breezeGroupLib)
	if !strings.Contains(lib, "/usr/bin/dscl . -read /Groups/breeze GroupMembership") {
		t.Fatalf("%s does not read the membership with /usr/bin/dscl", breezeGroupLib)
	}

	// The stub prints `GroupMembership: early <filler...> late` on one line,
	// with far more filler than a pipe buffer holds, or fails like dscl does
	// when the group has no GroupMembership key. The library runs it with an
	// empty environment, so the failure switch is a file, not a variable.
	dir, err := os.MkdirTemp("", "breeze-dscl-stub-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	failFlag := filepath.Join(dir, "fail")
	stub := "#!/bin/sh\n" +
		"[ -f '" + failFlag + "' ] && exit 56\n" +
		"printf 'GroupMembership: early '\n" +
		"yes filler | head -n 200000 | tr '\\n' ' '\n" +
		"printf 'late\\n'\n"
	stubPath := filepath.Join(dir, "dscl")
	if err := os.WriteFile(stubPath, []byte(stub), 0o755); err != nil {
		t.Fatal(err)
	}
	libPath := filepath.Join(dir, "lib.sh")
	if err := os.WriteFile(libPath, []byte(strings.ReplaceAll(lib, "/usr/bin/dscl", stubPath)), 0o644); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		user, fail, want string
	}{
		{user: "early", want: "member"},
		{user: "late", want: "member"},
		{user: "absent", want: "not-member"},
		{user: "early", fail: "1", want: "not-member"},
	} {
		t.Run(tc.user+"/fail="+tc.fail, func(t *testing.T) {
			_ = os.Remove(failFlag)
			if tc.fail == "1" {
				if err := os.WriteFile(failFlag, nil, 0o644); err != nil {
					t.Fatal(err)
				}
			}
			script := "set -euo pipefail\n. '" + libPath + "'\n" +
				"if breeze_group_has_member \"$1\"; then echo member; else echo not-member; fi\n"
			// Several runs: the old pipe only fails when grep wins the race.
			for i := 0; i < 5; i++ {
				cmd := exec.Command("bash", "-c", script, "bash", tc.user)
				out, err := cmd.CombinedOutput()
				if err != nil {
					t.Fatalf("run %d: %v\n%s", i, err, out)
				}
				if got := strings.TrimSpace(string(out)); got != tc.want {
					t.Fatalf("run %d: breeze_group_has_member %s = %q, want %q", i, tc.user, got, tc.want)
				}
			}
		})
	}
}
