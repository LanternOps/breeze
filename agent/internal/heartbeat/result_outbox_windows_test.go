//go:build windows

package heartbeat

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"

	"github.com/breeze-rmm/agent/internal/securefs"
)

func outboxDirSDDL(t *testing.T, dir string) string {
	t.Helper()
	sd, err := windows.GetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	return sd.String()
}

// assertPrivateDACL allows full control for SYSTEM, Administrators and the
// account this process runs as (the agent's own when it is neither), and
// nobody else.
func assertPrivateDACL(t *testing.T, dir string) {
	t.Helper()
	if err := securefs.VerifyPrivateDir(dir); err != nil {
		t.Fatalf("VerifyPrivateDir: %v", err)
	}
	sa, err := securefs.PrivateDirSecurityAttributes()
	if err != nil {
		t.Fatal(err)
	}
	aces := func(sddl string) map[string]bool {
		out := map[string]bool{}
		for _, part := range strings.Split(sddl, "(")[1:] {
			out[strings.SplitN(part, ")", 2)[0]] = true
		}
		return out
	}
	allowed, got := aces(sa.SecurityDescriptor.String()), aces(outboxDirSDDL(t, dir))
	for ace := range got {
		if !allowed[ace] {
			t.Errorf("unexpected access entry %q", ace)
		}
	}
	for _, who := range []string{"SY", "BA"} {
		if !got["A;OICI;FA;;;"+who] {
			t.Errorf("no full-control entry for %s in %v", who, got)
		}
	}
}

func TestOutboxDirAclSystemAndAdministratorsOnly(t *testing.T) {
	o := newResultOutbox(filepath.Join(t.TempDir(), "outbox"))
	mustPut(t, o, testResult(testUUID(1)))
	assertPrivateDACL(t, o.dir)
}

func TestExistingOutboxDirPermissionsTightenedOnStart(t *testing.T) {
	t.Setenv("USERPROFILE", t.TempDir())
	dir, durable := resultOutboxDir()
	if !durable {
		t.Fatalf("%q is not durable although USERPROFILE is set", dir)
	}
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatal(err)
	}
	everyone, err := windows.SecurityDescriptorFromString("D:(A;OICI;FA;;;WD)")
	if err != nil {
		t.Fatal(err)
	}
	dacl, _, err := everyone.DACL()
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION, nil, nil, dacl, nil); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(outboxDirSDDL(t, dir), ";;;WD)") {
		t.Fatal("setup: Everyone has no access entry to remove")
	}
	if o := openResultOutbox("agent-1"); !o.durable {
		t.Fatal("a directory that could be made private is not used as durable")
	}
	assertPrivateDACL(t, dir)
}
