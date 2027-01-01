package sessionbroker

import (
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
)

// The further graphical login services root may list, and the names it can
// never list. A general login, remote-shell, user-switching, scheduled-job or
// user-manager service opens sessions for accounts that have not signed in to
// a desktop, and the session's own user (or the caller of su) can make such a
// session report a graphical type; listing one would let any account that
// uses it join the breeze group.

func writeListFile(t *testing.T, content string, mode os.FileMode) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "graphical_login_services")
	if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(p, mode); err != nil {
		t.Fatal(err)
	}
	return p
}

func skipListFileOnWindows(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the list is read on Linux only; Windows has no Unix permission bits")
	}
}

func TestGraphicalLoginServiceListRefusesGeneralServices(t *testing.T) {
	skipListFileOnWindows(t)
	refused := []string{
		"login", "remote", "other",
		"sshd",
		"su", "su-l", "sudo", "sudo-i", "runuser", "runuser-l", "doas", "systemd-run0",
		"cron", "crond", "atd",
		"systemd-user",
		"gdm-launch-environment", "lightdm-greeter", "sddm-greeter", "plasmalogin-greeter",
	}

	t.Run("each refused name is left out, reported with its line, and the rest of the file is used", func(t *testing.T) {
		content := "greetd\n" + strings.Join(refused, "\n") + "\nly\n"
		got, notices, err := loadGraphicalLoginServices(writeListFile(t, content, 0o644))
		if err != nil {
			t.Fatal(err)
		}
		if want := []string{"greetd", "ly"}; !reflect.DeepEqual(got, want) {
			t.Fatalf("services = %q, want %q", got, want)
		}
		if len(notices) != len(refused) {
			t.Fatalf("%d notices, want one per refused name (%d): %+v", len(notices), len(refused), notices)
		}
		for i, n := range notices {
			if n.Line != i+2 || n.Text != refused[i] || n.Reason == "" {
				t.Errorf("notice %d = %+v, want line %d naming %q with a reason", i, n, i+2, refused[i])
			}
		}
	})

	t.Run("a refused name is never a default", func(t *testing.T) {
		for _, name := range refused {
			if _, isRefused := RefusedGraphicalLoginService(name); !isRefused {
				t.Errorf("%q is not refused", name)
			}
			for _, d := range DefaultGraphicalLoginServices {
				if d == name {
					t.Errorf("%q is both refused and a default", name)
				}
			}
		}
		for _, d := range DefaultGraphicalLoginServices {
			if reason, isRefused := RefusedGraphicalLoginService(d); isRefused {
				t.Errorf("default %q is refused: %s", d, reason)
			}
		}
	})

	t.Run("a list naming login does not admit a text-console session whose type was changed", func(t *testing.T) {
		services, _, err := graphicalLoginServices(writeListFile(t, "login\n", 0o644))
		if err != nil {
			t.Fatal(err)
		}
		consoleAsWayland := logindSession{id: "9", uid: "1004", typ: "wayland", class: "user", remote: "no", state: "active", service: "login"}
		got, err := ResolveLogindSessionUsers(&fakeLogindSystem{sessions: []logindSession{consoleAsWayland}}, services)
		if err != nil {
			t.Fatal(err)
		}
		if len(got.Usernames) != 0 {
			t.Fatalf("users = %q, want none", got.Usernames)
		}
	})

	t.Run("refused names passed straight to the resolver are still refused", func(t *testing.T) {
		for _, svc := range []string{"login", "su", "sshd", "cron", "systemd-user"} {
			s := logindSession{id: "9", uid: "1004", typ: "x11", class: "user", remote: "no", state: "active", service: svc}
			got, err := ResolveLogindSessionUsers(&fakeLogindSystem{sessions: []logindSession{s}}, append([]string{svc}, DefaultGraphicalLoginServices...))
			if err != nil {
				t.Fatal(err)
			}
			if len(got.Usernames) != 0 {
				t.Errorf("service %q: users = %q, want none", svc, got.Usernames)
			}
			if want := []UnlistedLoginService{{UID: 1004, Service: svc}}; !reflect.DeepEqual(got.UnlistedServices, want) {
				t.Errorf("service %q: unlisted = %+v, want %+v", svc, got.UnlistedServices, want)
			}
		}
	})
}

func TestGraphicalLoginServiceListReportsBadLines(t *testing.T) {
	skipListFileOnWindows(t)

	t.Run("each bad line is reported once with its number and a bounded, cleaned piece", func(t *testing.T) {
		long := strings.Repeat("x", 200)
		content := "# comment\n\ngreetd\ngdm password\n\x1b[31mred\x07\n" + long + "\nnämlich\ngreetd\n"
		got, notices, err := loadGraphicalLoginServices(writeListFile(t, content, 0o644))
		if err != nil {
			t.Fatal(err)
		}
		if want := []string{"greetd"}; !reflect.DeepEqual(got, want) {
			t.Fatalf("services = %q, want %q", got, want)
		}
		wantLines := []int{4, 5, 6, 7}
		if len(notices) != len(wantLines) {
			t.Fatalf("notices = %+v, want lines %v", notices, wantLines)
		}
		for i, n := range notices {
			if n.Line != wantLines[i] || n.Reason == "" {
				t.Errorf("notice %d = %+v, want line %d with a reason", i, n, wantLines[i])
			}
			if len(n.Text) > maxListNoticeText+len("...") {
				t.Errorf("line %d: text is %d bytes, want at most %d", n.Line, len(n.Text), maxListNoticeText+3)
			}
			for j := 0; j < len(n.Text); j++ {
				if c := n.Text[j]; c < 0x20 || c > 0x7e {
					t.Errorf("line %d: text holds byte %#x", n.Line, c)
				}
			}
		}
		if notices[0].Text != "gdm password" {
			t.Errorf("line 4 text = %q", notices[0].Text)
		}
		if strings.Contains(notices[1].Text, "\x1b") || !strings.Contains(notices[1].Text, "red") {
			t.Errorf("line 5 text = %q", notices[1].Text)
		}
	})

	t.Run("a file that holds only good lines reports nothing", func(t *testing.T) {
		_, notices, err := loadGraphicalLoginServices(writeListFile(t, "greetd\r\n# x\n", 0o644))
		if err != nil || len(notices) != 0 {
			t.Fatalf("notices = %+v, err = %v", notices, err)
		}
	})
}

func TestGraphicalLoginServiceListTrust(t *testing.T) {
	skipListFileOnWindows(t)

	t.Run("a directory others can write is not trusted", func(t *testing.T) {
		dir := t.TempDir()
		p := filepath.Join(dir, "graphical_login_services")
		if err := os.WriteFile(p, []byte("greetd\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		for _, mode := range []os.FileMode{0o775, 0o757, 0o777} {
			if err := os.Chmod(dir, mode); err != nil {
				t.Fatal(err)
			}
			if got, _, err := loadGraphicalLoginServices(p); err == nil || len(got) != 0 {
				t.Errorf("directory mode %#o: got %q, %v; want an error and nothing", mode, got, err)
			}
		}
		if err := os.Chmod(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if got, _, err := loadGraphicalLoginServices(p); err != nil || !reflect.DeepEqual(got, []string{"greetd"}) {
			t.Fatalf("directory mode 0755: got %q, %v", got, err)
		}
	})

	t.Run("a directory reached through a link is not trusted", func(t *testing.T) {
		real := t.TempDir()
		if err := os.WriteFile(filepath.Join(real, "graphical_login_services"), []byte("greetd\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		link := filepath.Join(t.TempDir(), "breeze")
		if err := os.Symlink(real, link); err != nil {
			t.Fatal(err)
		}
		if got, _, err := loadGraphicalLoginServices(filepath.Join(link, "graphical_login_services")); err == nil || len(got) != 0 {
			t.Fatalf("got %q, %v; want an error and nothing", got, err)
		}
	})

	t.Run("a file swapped between the check and the open is not read", func(t *testing.T) {
		dir := t.TempDir()
		p := filepath.Join(dir, "graphical_login_services")
		if err := os.WriteFile(p, []byte("greetd\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		// The replacement is one the check would refuse: anyone can write it.
		swap := filepath.Join(dir, "swap")
		if err := os.WriteFile(swap, []byte("cosmic-greeter-session\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(swap, 0o666); err != nil {
			t.Fatal(err)
		}
		prev := beforeOpenGraphicalLoginServices
		t.Cleanup(func() { beforeOpenGraphicalLoginServices = prev })
		beforeOpenGraphicalLoginServices = func() {
			if err := os.Rename(swap, p); err != nil {
				t.Error(err)
			}
		}
		got, _, err := loadGraphicalLoginServices(p)
		if err == nil || len(got) != 0 {
			t.Fatalf("got %q, %v; want an error and nothing", got, err)
		}
	})
}
