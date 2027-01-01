package sessionbroker

import (
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"
)

// A session's Type and Class can come from the environment of the program
// that opens it, and on current systemd the session's owner can change its
// Type. The PAM service name cannot be chosen by the user: the root program
// that opens the session picks it, and logind offers no way to change it. So
// a session qualifies only when it was opened by a display manager or a
// remote-desktop session service named in the allowlist.

func TestLogindSessionMustComeFromAListedLoginService(t *testing.T) {
	cases := []struct {
		name         string
		session      logindSession
		extra        []string
		wantUsers    []string
		wantUnlisted []UnlistedLoginService
	}{
		{name: "a text-console login whose type was changed to wayland is not added",
			session:      logindSession{id: "9", uid: "1004", typ: "wayland", class: "user", remote: "no", state: "active", service: "login"},
			wantUnlisted: []UnlistedLoginService{{UID: 1004, Service: "login"}}},
		{name: "a login opened by su with an x11 type is not added",
			session:      logindSession{id: "14", uid: "1004", typ: "x11", class: "user", remote: "no", state: "active", service: "su"},
			wantUnlisted: []UnlistedLoginService{{UID: 1004, Service: "su"}}},
		{name: "an SSH login that claims a graphical type is reported with its service",
			session:      logindSession{id: "12", uid: "1003", typ: "x11", class: "user", remote: "yes", state: "active", service: "sshd"},
			wantUnlisted: []UnlistedLoginService{{UID: 1003, Service: "sshd"}}},
		{name: "a session with no service is not added",
			session:      logindSession{id: "2", uid: "1000", raw: "Id=2\nUser=1000\nType=x11\nClass=user\nRemote=no\nState=active\n"},
			wantUnlisted: []UnlistedLoginService{{UID: 1000, Service: ""}}},
		{name: "a display manager that is not listed is not added",
			session:      logindSession{id: "15", uid: "1001", typ: "wayland", class: "user", remote: "no", state: "active", service: "greetd"},
			wantUnlisted: []UnlistedLoginService{{UID: 1001, Service: "greetd"}}},
		{name: "a display manager root added to the list is added",
			session:   logindSession{id: "15", uid: "1001", typ: "wayland", class: "user", remote: "no", state: "active", service: "greetd"},
			extra:     []string{"greetd"},
			wantUsers: []string{"bob"}},
		{name: "a text console stays out even when its service is listed",
			session: logindSession{id: "9", uid: "1004", typ: "tty", class: "user", remote: "no", state: "active", service: "login"},
			extra:   []string{"login"}},
		{name: "a greeter opened under a listed service is not added",
			session: logindSession{id: "c4", uid: "1010", typ: "x11", class: "greeter", remote: "no", state: "online", service: "lightdm"}},
		{name: "a GDM password login is added",
			session: gnomeWayland, wantUsers: []string{"alice"}},
		{name: "an RDP server's session is added",
			session: xrdpSession, wantUsers: []string{"carol"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			services := append(append([]string(nil), DefaultGraphicalLoginServices...), tc.extra...)
			got, err := ResolveLogindSessionUsers(&fakeLogindSystem{sessions: []logindSession{tc.session}}, services)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got.Usernames, tc.wantUsers) {
				t.Errorf("users = %q, want %q", got.Usernames, tc.wantUsers)
			}
			if !reflect.DeepEqual(got.UnlistedServices, tc.wantUnlisted) {
				t.Errorf("unlisted = %+v, want %+v", got.UnlistedServices, tc.wantUnlisted)
			}
			if !got.Complete {
				t.Error("a session refused for its service must not make the answer incomplete")
			}
		})
	}
}

func TestDefaultGraphicalLoginServicesAreAdmitted(t *testing.T) {
	for _, svc := range DefaultGraphicalLoginServices {
		sys := &fakeLogindSystem{sessions: []logindSession{{id: "2", uid: "1000", typ: "x11", class: "user", remote: "no", state: "active", service: svc}}}
		got, err := ResolveLogindSessionUsers(sys, DefaultGraphicalLoginServices)
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got.Usernames, []string{"alice"}) {
			t.Errorf("service %q: users = %q", svc, got.Usernames)
		}
	}
	for _, svc := range []string{"login", "su", "su-l", "sudo", "sshd", "systemd-user", "cron", "runuser", "runuser-l", "remote", "gdm-launch-environment"} {
		for _, listed := range DefaultGraphicalLoginServices {
			if svc == listed {
				t.Errorf("%q must not be a default graphical login service", svc)
			}
		}
	}
}

// The Plasma Login Manager opens a user's session as plasmalogin, or as
// plasmalogin-autologin for an automatic login. Its login screen runs under
// another name, which stays out whatever Class the session reports and even
// when that name is listed.
func TestPlasmaLoginManagerSessions(t *testing.T) {
	resolve := func(t *testing.T, class, service string, services []string) GraphicalSessionUsers {
		t.Helper()
		s := logindSession{id: "3", uid: "1000", typ: "wayland", class: class, remote: "no", state: "active", service: service}
		got, err := ResolveLogindSessionUsers(&fakeLogindSystem{sessions: []logindSession{s}}, services)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	for _, svc := range []string{"plasmalogin", "plasmalogin-autologin"} {
		t.Run(svc+" is added", func(t *testing.T) {
			got := resolve(t, "user", svc, DefaultGraphicalLoginServices)
			if !reflect.DeepEqual(got.Usernames, []string{"alice"}) {
				t.Errorf("users = %q, want alice", got.Usernames)
			}
			if len(got.UnlistedServices) != 0 {
				t.Errorf("unlisted = %+v, want none", got.UnlistedServices)
			}
		})
		t.Run(svc+" with the greeter class is not added", func(t *testing.T) {
			if got := resolve(t, "greeter", svc, DefaultGraphicalLoginServices); len(got.Usernames) != 0 {
				t.Errorf("users = %q, want none", got.Usernames)
			}
		})
	}
	const greeter = "plasmalogin-greeter"
	for name, services := range map[string][]string{
		"the greeter is not added by default":  DefaultGraphicalLoginServices,
		"the greeter is not added when listed": append([]string{greeter}, DefaultGraphicalLoginServices...),
	} {
		t.Run(name, func(t *testing.T) {
			got := resolve(t, "user", greeter, services)
			if len(got.Usernames) != 0 {
				t.Errorf("users = %q, want none", got.Usernames)
			}
			if want := []UnlistedLoginService{{UID: 1000, Service: greeter}}; !reflect.DeepEqual(got.UnlistedServices, want) {
				t.Errorf("unlisted = %+v, want %+v", got.UnlistedServices, want)
			}
		})
	}
}

func TestReconcileLinuxReportsUnlistedServices(t *testing.T) {
	sys := &fakeLogindSystem{sessions: []logindSession{
		gnomeWayland,
		{id: "9", uid: "1004", typ: "wayland", class: "user", remote: "no", state: "active", service: "login"},
	}}
	res, err := ReconcileLinuxIPCGroupMembers(sys, DefaultGraphicalLoginServices, newFakeGroup(), &fakeRecord{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(res.Added, []string{"alice"}) {
		t.Fatalf("added = %q", res.Added)
	}
	if want := []UnlistedLoginService{{UID: 1004, Service: "login"}}; !reflect.DeepEqual(res.UnlistedServices, want) {
		t.Fatalf("unlisted = %+v, want %+v", res.UnlistedServices, want)
	}
}

func TestLoadGraphicalLoginServices(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the list is read on Linux only; Windows has no Unix permission bits")
	}
	write := func(t *testing.T, content string, mode os.FileMode) string {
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

	t.Run("a missing file adds nothing", func(t *testing.T) {
		got, _, err := loadGraphicalLoginServices(filepath.Join(t.TempDir(), "absent"))
		if err != nil || len(got) != 0 {
			t.Fatalf("got %q, %v", got, err)
		}
	})

	t.Run("one service per line; comments, blanks and impossible names are skipped", func(t *testing.T) {
		p := write(t, "# extra display managers\ngreetd\n\n  ly  \nbad name\nx=y\ngreetd\n", 0o644)
		got, _, err := loadGraphicalLoginServices(p)
		if err != nil {
			t.Fatal(err)
		}
		if want := []string{"greetd", "ly"}; !reflect.DeepEqual(got, want) {
			t.Fatalf("got %q, want %q", got, want)
		}
	})

	t.Run("a file others can write is not read", func(t *testing.T) {
		for _, mode := range []os.FileMode{0o664, 0o646} {
			p := write(t, "greetd\n", mode)
			if got, _, err := loadGraphicalLoginServices(p); err == nil || len(got) != 0 {
				t.Errorf("mode %#o: got %q, %v; want an error and nothing", mode, got, err)
			}
		}
	})

	t.Run("a link is not followed", func(t *testing.T) {
		target := write(t, "greetd\n", 0o644)
		link := filepath.Join(t.TempDir(), "graphical_login_services")
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
		if got, _, err := loadGraphicalLoginServices(link); err == nil || len(got) != 0 {
			t.Fatalf("got %q, %v; want an error and nothing", got, err)
		}
	})
}

func TestLinuxGraphicalLoginServicesPath(t *testing.T) {
	if LinuxGraphicalLoginServicesPath != "/etc/breeze/graphical_login_services" {
		t.Fatalf("path = %q", LinuxGraphicalLoginServicesPath)
	}
}
