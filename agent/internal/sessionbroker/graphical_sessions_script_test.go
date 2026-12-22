//go:build !windows

package sessionbroker

// Behavioural tests for the shell copy of the breeze-group membership rule in
// ensure_ipc_group.sh, which the macOS installers run before the agent exists.
// Every system tool it calls (scutil, stat, id, dscl, launchctl) is replaced
// by a fake, so these run in the required Linux job and never read the real
// console or edit a real group. The parity test runs the shell rule and the Go rule over the
// same inputs and requires the same accounts.

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The library calls the system tools by absolute path with an empty
// environment. The harness copies the library with those paths pointed at the
// fakes below (sessionToolPaths), which have the state directory written into
// them because the environment does not reach them. Each fake notes in
// env.leaks if it was given the caller's environment.
const fakeLeakCheck = `[ -n "${BREEZE_ENV_PROBE:-}" ] && echo "$0" >> "$FAKE_SESSION_STATE/env.leaks"
`

const fakeScutil = `#!/bin/sh
` + fakeLeakCheck + `cat > /dev/null
if [ -f "$FAKE_SESSION_STATE/scutil.hang" ]; then exec /bin/sleep 30; fi
if [ -f "$FAKE_SESSION_STATE/scutil.fail" ]; then echo "scutil: failed" >&2; exit 1; fi
cat "$FAKE_SESSION_STATE/scutil.out"
`

const fakeStat = `#!/bin/sh
` + fakeLeakCheck + `if [ "$1 $2 $3" != "-f %u /dev/console" ]; then echo "fake stat: unexpected $*" >&2; exit 2; fi
if [ -f "$FAKE_SESSION_STATE/owner.fail" ]; then echo "stat: failed" >&2; exit 1; fi
cat "$FAKE_SESSION_STATE/owner"
`

const fakeID = `#!/bin/sh
` + fakeLeakCheck + `if [ "$1" != "-un" ]; then echo "fake id: unexpected $*" >&2; exit 2; fi
f="$FAKE_SESSION_STATE/users/$2"
if [ -f "$f" ]; then cat "$f"; exit 0; fi
echo "id: $2: no such user" >&2
exit 1
`

// fakeMembershipDscl keeps GroupMembership for /Groups/breeze in a file.
const fakeMembershipDscl = `#!/bin/sh
` + fakeLeakCheck + `m="$FAKE_SESSION_STATE/members"
echo "$*" >> "$FAKE_SESSION_STATE/dscl.calls"
case "$2 $3 $4" in
"-read /Groups/breeze GroupMembership")
  # dscl.readfail: the next membership read fails (opendirectoryd not
  # answering); the file is removed so later reads succeed.
  if [ -f "$FAKE_SESSION_STATE/dscl.readfail" ]; then
    rm -f "$FAKE_SESSION_STATE/dscl.readfail"
    echo "<dscl_cmd> DS Error: -14987 (eServerNotRunning)" >&2; exit 70
  fi
  # dscl.nokey.fails: an empty group's missing key exits non-zero, as some
  # dscl versions do, instead of 0.
  if [ ! -s "$m" ] && [ -f "$FAKE_SESSION_STATE/dscl.nokey.fails" ]; then
    echo "No such key: GroupMembership" >&2; exit 181
  fi
  [ -s "$m" ] || { echo "No such key: GroupMembership"; exit 0; }
  printf 'GroupMembership:'; tr '\n' ' ' < "$m" | sed 's/^/ /;s/ $//'; echo; exit 0;;
"-append /Groups/breeze GroupMembership")
  echo "$5" >> "$m"; exit 0;;
esac
echo "fake dscl: unsupported $*" >&2
exit 2
`

// fakeLaunchctl answers `launchctl print gui/<uid>` from the state directory:
// exit 0 when gui/<uid> exists there (launchd holds a graphical session
// domain for that uid), 112 ("could not find domain") otherwise.
const fakeLaunchctl = `#!/bin/sh
` + fakeLeakCheck + `echo "$*" >> "$FAKE_SESSION_STATE/launchctl.calls"
case "$1 $2" in
"print gui/"*) ;;
*) echo "fake launchctl: unexpected $*" >&2; exit 2;;
esac
[ -f "$FAKE_SESSION_STATE/launchctl.hang" ] && exec /bin/sleep 30
[ -f "$FAKE_SESSION_STATE/$2" ] && exit 0
echo "Bad request. Could not find domain for user gui: ${2#gui/}" >&2
exit 112
`

// sessionToolPaths are the absolute paths the library calls, with the fake
// that stands in for each.
var sessionToolPaths = map[string]string{
	"/usr/sbin/scutil": "scutil",
	"/usr/bin/stat":    "stat",
	"/usr/bin/id":      "id",
	"/usr/bin/dscl":    "dscl",
	"/bin/launchctl":   "launchctl",
}

const libQueryTimeoutLine = "_BREEZE_QUERY_TIMEOUT=5\n"

type fakeSessionHost struct {
	t     *testing.T
	state string
	bin   string
	// timeout replaces the library's query timeout, in seconds.
	timeout string
}

// graphicalSessionUIDs is graphicalSessionAnswer without the unconfirmed
// owners; the parity test compares it with the shell copy.
func graphicalSessionUIDs(sys GraphicalSessionSystem) ([]int, bool, error) {
	ans, err := graphicalSessionAnswer(sys)
	return ans.UIDs, ans.Complete, err
}

func newFakeSessionHost(t *testing.T) *fakeSessionHost {
	t.Helper()
	// Not t.TempDir: its name carries the test name, whose characters (such
	// as parentheses) would be spliced unquoted into the library copy.
	root, err := os.MkdirTemp("", "breeze-session-fakes-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	h := &fakeSessionHost{t: t, state: filepath.Join(root, "state"), bin: filepath.Join(root, "bin"), timeout: "5"}
	for _, d := range []string{filepath.Join(h.state, "users"), filepath.Join(h.state, "gui"), h.bin} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for name, body := range map[string]string{"scutil": fakeScutil, "stat": fakeStat, "id": fakeID, "dscl": fakeMembershipDscl, "launchctl": fakeLaunchctl} {
		body = strings.ReplaceAll(body, "$FAKE_SESSION_STATE", h.state)
		if err := os.WriteFile(filepath.Join(h.bin, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for uid, name := range testUsernames {
		h.write(filepath.Join("users", strconv.Itoa(uid)), name+"\n")
	}
	// alice and bob are signed in graphically unless a test says otherwise.
	h.setGUI([]int{501, 502})
	return h
}

// setGUI makes launchd hold a graphical session domain for exactly uids.
func (h *fakeSessionHost) setGUI(uids []int) {
	h.t.Helper()
	dir := filepath.Join(h.state, "gui")
	if err := os.RemoveAll(dir); err != nil {
		h.t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		h.t.Fatal(err)
	}
	for _, uid := range uids {
		h.write(filepath.Join("gui", strconv.Itoa(uid)), "")
	}
}

func (h *fakeSessionHost) write(rel, content string) {
	h.t.Helper()
	if err := os.WriteFile(filepath.Join(h.state, rel), []byte(content), 0o644); err != nil {
		h.t.Fatal(err)
	}
}

func (h *fakeSessionHost) read(rel string) string {
	b, err := os.ReadFile(filepath.Join(h.state, rel))
	if os.IsNotExist(err) {
		return ""
	}
	if err != nil {
		h.t.Fatal(err)
	}
	return string(b)
}

// scenario seeds the console owner and the session list; an empty owner or
// state means that query fails.
func (h *fakeSessionHost) scenario(owner, state string) {
	if owner == "" {
		h.write("owner.fail", "")
	} else {
		h.write("owner", owner+"\n")
	}
	if state == "" {
		h.write("scutil.fail", "")
	} else {
		h.write("scutil.out", state)
	}
}

// lib writes the copy of the library the shell sources: every system tool
// path pointed at its fake, and the query timeout set to h.timeout.
func (h *fakeSessionHost) lib() string {
	h.t.Helper()
	s := ensureIPCGroupLib
	for path, fake := range sessionToolPaths {
		s = strings.ReplaceAll(s, path, filepath.Join(h.bin, fake))
	}
	s = strings.Replace(s, libQueryTimeoutLine, "_BREEZE_QUERY_TIMEOUT="+h.timeout+"\n", 1)
	p := filepath.Join(h.state, "lib.sh")
	if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
		h.t.Fatal(err)
	}
	return p
}

// libShells runs body after sourcing the shared library: under plain sh, under
// dash (the /bin/sh of the Linux CI job, skipped where absent), and under bash
// `set -euo pipefail` as install-darwin.sh does.
var libShells = []struct {
	name   string
	prefix string
	shell  string
}{
	{"sh", "set -e", "/bin/sh"},
	{"dash", "set -e", "/bin/dash"},
	{"bash pipefail", "set -euo pipefail", "bash"},
}

// run sources the library copy under shell and runs body, with args as $1...
// The fakes also stay first on PATH, so even a call the library makes by bare
// name reaches a fake and never the real tool. BREEZE_ENV_PROBE is set so the
// fakes can tell whether they got the caller's environment.
func (h *fakeSessionHost) run(t *testing.T, shell, prefix, body string, args ...string) (string, int) {
	t.Helper()
	if _, err := exec.LookPath(shell); err != nil {
		t.Skipf("%s not available", shell)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, shell, append([]string{"-c", prefix + "\n. '" + h.lib() + "'\n" + body + "\n", "sh"}, args...)...)
	cmd.Env = append(os.Environ(),
		"PATH="+h.bin+string(os.PathListSeparator)+os.Getenv("PATH"),
		"BREEZE_ENV_PROBE=leaked",
		"BREEZE_GROUP_ADDED_RECORD="+filepath.Join(h.state, "added"))
	cmd.WaitDelay = time.Second
	out, err := cmd.CombinedOutput()
	code := 0
	if ee, ok := err.(*exec.ExitError); ok {
		code = ee.ExitCode()
	} else if err != nil {
		t.Fatalf("run shell: %v", err)
	}
	return string(out), code
}

// The installers and the agent must read the same system answers the same
// way: the same accounts, and the same verdict on whether the answer is
// complete. The shell prints that verdict on its first line.
func TestGraphicalSessionUIDsShellMatchesGo(t *testing.T) {
	for _, sh := range libShells {
		for _, f := range sessionAnswerFixtures {
			t.Run(sh.name+"/"+f.name, func(t *testing.T) {
				h := newFakeSessionHost(t)
				h.scenario(f.owner, f.state)
				h.setGUI(f.system().presentGUISessions())
				out, code := h.run(t, sh.shell, sh.prefix, "breeze_graphical_session_answer")
				if code != 0 {
					t.Fatalf("exit %d: %s", code, out)
				}
				lines := strings.Fields(out)
				if len(lines) == 0 {
					t.Fatalf("no verdict line in %q", out)
				}
				var shellComplete bool
				switch lines[0] {
				case "complete":
					shellComplete = true
				case "incomplete":
				default:
					t.Fatalf("first line %q is not a verdict in %q", lines[0], out)
				}
				var shellUIDs []int
				for _, l := range lines[1:] {
					n, err := strconv.Atoi(l)
					if err != nil {
						t.Fatalf("non-numeric line %q in %q", l, out)
					}
					shellUIDs = append(shellUIDs, n)
				}

				goUIDs, goComplete, _ := graphicalSessionUIDs(f.system())
				if !reflect.DeepEqual(shellUIDs, goUIDs) {
					t.Fatalf("shell uids %v, Go uids %v", shellUIDs, goUIDs)
				}
				if shellComplete != goComplete {
					t.Fatalf("shell complete = %v, Go complete = %v", shellComplete, goComplete)
				}
			})
		}
	}
}

func TestAddGraphicalSessionUsersToBreezeGroupScript(t *testing.T) {
	for _, sh := range libShells {
		t.Run(sh.name, func(t *testing.T) {
			t.Run("adds and records only session owners", func(t *testing.T) {
				h := newFakeSessionHost(t)
				h.scenario("501", scutilTwoSessions)
				out, code := h.run(t, sh.shell, sh.prefix, "add_graphical_session_users_to_breeze_group")
				if code != 0 {
					t.Fatalf("exit %d: %s", code, out)
				}
				if got := strings.Fields(h.read("members")); !reflect.DeepEqual(got, []string{"alice", "bob"}) {
					t.Fatalf("members = %q, want [alice bob]", got)
				}
				if got := strings.Fields(h.read("added")); !reflect.DeepEqual(got, []string{"alice", "bob"}) {
					t.Fatalf("record = %q, want [alice bob]", got)
				}
			})

			t.Run("an existing member is neither re-added nor recorded", func(t *testing.T) {
				h := newFakeSessionHost(t)
				h.scenario("501", scutilOneSession)
				h.write("members", "alice\n")
				out, code := h.run(t, sh.shell, sh.prefix, "add_graphical_session_users_to_breeze_group")
				if code != 0 {
					t.Fatalf("exit %d: %s", code, out)
				}
				if strings.Contains(h.read("dscl.calls"), "-append") {
					t.Fatalf("dscl -append called for an existing member: %s", h.read("dscl.calls"))
				}
				if h.read("added") != "" {
					t.Fatalf("record = %q, want empty", h.read("added"))
				}
			})

			// A failed membership read says nothing about whether an
			// administrator already added the account. An append then could
			// be neither recorded as the agent's addition nor ever removed, so
			// the account is left for the agent, which adds it on a pass whose
			// read succeeds.
			t.Run("a membership read that fails neither adds nor records the account", func(t *testing.T) {
				h := newFakeSessionHost(t)
				h.scenario("501", scutilOneSession)
				h.write("dscl.readfail", "")
				out, code := h.run(t, sh.shell, sh.prefix, "add_graphical_session_users_to_breeze_group")
				if code != 0 {
					t.Fatalf("exit %d: %s", code, out)
				}
				if strings.Contains(h.read("dscl.calls"), "-append") {
					t.Fatalf("dscl -append called although the prior membership was unread: %s", h.read("dscl.calls"))
				}
				if got := strings.Fields(h.read("members")); len(got) != 0 {
					t.Fatalf("members = %q, want none", got)
				}
				if got := h.read("added"); got != "" {
					t.Fatalf("record = %q, want empty: the prior membership was never read", got)
				}
			})

			t.Run("an empty group whose missing key exits non-zero still records the addition", func(t *testing.T) {
				h := newFakeSessionHost(t)
				h.scenario("501", scutilOneSession)
				h.write("dscl.nokey.fails", "")
				out, code := h.run(t, sh.shell, sh.prefix, "add_graphical_session_users_to_breeze_group")
				if code != 0 {
					t.Fatalf("exit %d: %s", code, out)
				}
				if got := strings.Fields(h.read("added")); !reflect.DeepEqual(got, []string{"alice"}) {
					t.Fatalf("record = %q, want [alice]", got)
				}
			})

			t.Run("nobody signed in adds nobody", func(t *testing.T) {
				h := newFakeSessionHost(t)
				h.scenario("0", scutilLoginScreen)
				out, code := h.run(t, sh.shell, sh.prefix, "add_graphical_session_users_to_breeze_group")
				if code != 0 {
					t.Fatalf("exit %d: %s", code, out)
				}
				if strings.Contains(h.read("dscl.calls"), "-append") {
					t.Fatalf("dscl -append called with nobody signed in: %s", h.read("dscl.calls"))
				}
			})

			t.Run("both session queries failing adds nobody and does not abort", func(t *testing.T) {
				h := newFakeSessionHost(t)
				h.scenario("", "")
				out, code := h.run(t, sh.shell, sh.prefix, "add_graphical_session_users_to_breeze_group\necho reached-end")
				if code != 0 || !strings.Contains(out, "reached-end") {
					t.Fatalf("exit %d: %s", code, out)
				}
				if strings.Contains(h.read("dscl.calls"), "-append") {
					t.Fatalf("dscl -append called: %s", h.read("dscl.calls"))
				}
			})

			// The installer writes the record as root. Whatever already sits at
			// the record path, it must never write through it into another file.
			t.Run("a symlink at the record path is not written through", func(t *testing.T) {
				h := newFakeSessionHost(t)
				h.scenario("501", scutilOneSession)
				target := filepath.Join(h.state, "elsewhere")
				h.write("elsewhere", "original\n")
				if err := os.Symlink(target, filepath.Join(h.state, "added")); err != nil {
					t.Skipf("symlink: %v", err)
				}
				if out, code := h.run(t, sh.shell, sh.prefix, "add_graphical_session_users_to_breeze_group"); code != 0 {
					t.Fatalf("exit %d: %s", code, out)
				}
				if got := h.read("elsewhere"); got != "original\n" {
					t.Fatalf("symlink target was written: %q", got)
				}
			})

			t.Run("a hard link at the record path is not written through", func(t *testing.T) {
				h := newFakeSessionHost(t)
				h.scenario("501", scutilOneSession)
				h.write("elsewhere", "original\n")
				if err := os.Link(filepath.Join(h.state, "elsewhere"), filepath.Join(h.state, "added")); err != nil {
					t.Skipf("link: %v", err)
				}
				if out, code := h.run(t, sh.shell, sh.prefix, "add_graphical_session_users_to_breeze_group"); code != 0 {
					t.Fatalf("exit %d: %s", code, out)
				}
				if got := h.read("elsewhere"); got != "original\n" {
					t.Fatalf("hard-linked file was written: %q", got)
				}
			})

			t.Run("prior entries are kept and the record stays owner-only", func(t *testing.T) {
				h := newFakeSessionHost(t)
				h.scenario("501", scutilTwoSessions)
				if err := os.WriteFile(filepath.Join(h.state, "added"), []byte("carol\n"), 0o600); err != nil {
					t.Fatal(err)
				}
				if out, code := h.run(t, sh.shell, sh.prefix, "add_graphical_session_users_to_breeze_group"); code != 0 {
					t.Fatalf("exit %d: %s", code, out)
				}
				if got := strings.Fields(h.read("added")); !reflect.DeepEqual(got, []string{"carol", "alice", "bob"}) {
					t.Fatalf("record = %q, want [carol alice bob]", got)
				}
				info, err := os.Lstat(filepath.Join(h.state, "added"))
				if err != nil {
					t.Fatal(err)
				}
				if !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 {
					t.Fatalf("record mode = %v, want a regular 0600 file", info.Mode())
				}
			})
		})
	}
}

// The installers add a session-list owner only when launchd also holds a
// graphical session domain for it; the console owner needs no such check.
func TestAddGraphicalSessionUsersNeedsLaunchd(t *testing.T) {
	for _, sh := range libShells {
		t.Run(sh.name, func(t *testing.T) {
			h := newFakeSessionHost(t)
			h.scenario("501", scutilDisplayNameAddsUserNextIndex)
			h.setGUI(nil)
			if out, code := h.run(t, sh.shell, sh.prefix, "add_graphical_session_users_to_breeze_group"); code != 0 {
				t.Fatalf("exit %d: %s", code, out)
			}
			if got := strings.Fields(h.read("members")); !reflect.DeepEqual(got, []string{"alice"}) {
				t.Fatalf("members = %q, want [alice]", got)
			}
			if calls := h.read("launchctl.calls"); calls != "print gui/777\n" {
				t.Fatalf("launchctl calls = %q, want one check of gui/777", calls)
			}
		})
	}
}

// The shell default for the record path must be the file the agent reads.
func TestBreezeGroupAddedRecordPathMatchesShell(t *testing.T) {
	want := `BREEZE_GROUP_ADDED_RECORD="${BREEZE_GROUP_ADDED_RECORD:-` + DarwinIPCGroupAddedRecordPath + `}"`
	if !strings.Contains(ensureIPCGroupLib, want) {
		t.Fatalf("%s does not default the record path to %q", ensureIPCGroupLibFile, DarwinIPCGroupAddedRecordPath)
	}
}

// The membership half of the library reaches the system tools only by
// absolute path and through _breeze_bounded (empty environment, time limit).
func TestBreezeGroupMembershipCallsSystemToolsByAbsolutePath(t *testing.T) {
	marker := "# breeze group membership"
	i := strings.Index(ensureIPCGroupLib, marker)
	if i < 0 {
		t.Fatalf("%s has no %q section", ensureIPCGroupLibFile, marker)
	}
	var code strings.Builder
	for line := range strings.SplitSeq(ensureIPCGroupLib[i:], "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "#") {
			continue
		}
		code.WriteString(line + "\n")
	}
	body := code.String()
	for path, tool := range sessionToolPaths {
		bare := regexp.MustCompile(`(^|[\s|;&(` + "`" + `])` + tool + `\s`)
		if m := bare.FindString(strings.ReplaceAll(body, path, "")); m != "" {
			t.Errorf("membership code calls %s by bare name (%q); use %s", tool, strings.TrimSpace(m), path)
		}
		if !regexp.MustCompile(`_breeze_bounded '[^']*'\s+`+regexp.QuoteMeta(path)+`\s`).MatchString(body) &&
			!regexp.MustCompile(`_breeze_bounded "\$_gs_query"\s+`+regexp.QuoteMeta(path)).MatchString(body) {
			t.Errorf("membership code never calls %s through _breeze_bounded", path)
		}
	}
	if !strings.Contains(body, "/usr/bin/env -i ") {
		t.Error("_breeze_bounded does not clear the environment with /usr/bin/env -i")
	}
	if !strings.Contains(ensureIPCGroupLib, libQueryTimeoutLine) {
		t.Errorf("%s does not set %q", ensureIPCGroupLibFile, strings.TrimSpace(libQueryTimeoutLine))
	}
}

func TestBreezeGroupSystemToolsGetACleanEnvironment(t *testing.T) {
	for _, sh := range libShells {
		t.Run(sh.name, func(t *testing.T) {
			h := newFakeSessionHost(t)
			h.scenario("501", scutilTwoSessions)
			if out, code := h.run(t, sh.shell, sh.prefix, "add_graphical_session_users_to_breeze_group"); code != 0 {
				t.Fatalf("exit %d: %s", code, out)
			}
			if got := strings.Fields(h.read("members")); !reflect.DeepEqual(got, []string{"alice", "bob"}) {
				t.Fatalf("members = %q, want [alice bob]", got)
			}
			if leaks := h.read("env.leaks"); leaks != "" {
				t.Fatalf("system tools were given the caller's environment: %s", leaks)
			}
		})
	}
}

// A session-list read that does not finish is killed and treated as
// incomplete: the console owner is still added, and the install goes on.
func TestBreezeGraphicalSessionAnswerTimesOut(t *testing.T) {
	for _, sh := range libShells {
		t.Run(sh.name, func(t *testing.T) {
			h := newFakeSessionHost(t)
			h.timeout = "1"
			h.scenario("501", scutilOneSession)
			h.write("scutil.hang", "")
			start := time.Now()
			out, code := h.run(t, sh.shell, sh.prefix, "breeze_graphical_session_answer")
			if elapsed := time.Since(start); elapsed > 15*time.Second {
				t.Fatalf("took %v; the session-list read was not bounded", elapsed)
			}
			if code != 0 {
				t.Fatalf("exit %d: %s", code, out)
			}
			if got := strings.Fields(out); !reflect.DeepEqual(got, []string{"incomplete", "501"}) {
				t.Fatalf("answer = %q, want [incomplete 501]", got)
			}
		})
	}
}

// A query that finishes leaves no timer process behind, and the shell
// reports no killed job.
func TestBreezeBoundedLeavesNoTimerBehind(t *testing.T) {
	for i, sh := range libShells {
		t.Run(sh.name, func(t *testing.T) {
			h := newFakeSessionHost(t)
			// A timeout no other test uses, so its timer is recognisable.
			h.timeout = strconv.Itoa(71 + i)
			timer := "/bin/sleep " + h.timeout
			out, code := h.run(t, sh.shell, sh.prefix, "_breeze_bounded '' /bin/echo done\n_breeze_bounded '' /bin/echo again")
			if code != 0 || out != "done\nagain\n" {
				t.Fatalf("exit %d, output %q; want the two lines only", code, out)
			}
			deadline := time.Now().Add(3 * time.Second)
			for {
				ps, err := exec.Command("ps", "-axo", "args=").Output()
				if err != nil {
					t.Fatalf("ps: %v", err)
				}
				left := false
				for line := range strings.SplitSeq(string(ps), "\n") {
					if strings.TrimSpace(line) == timer {
						left = true
					}
				}
				if !left {
					return
				}
				if time.Now().After(deadline) {
					t.Fatalf("%q is still running after the query returned", timer)
				}
				time.Sleep(100 * time.Millisecond)
			}
		})
	}
}

// A launchd check that does not finish is killed: the listed owner is not
// added, the answer is incomplete, and nothing else is printed.
func TestBreezeGraphicalSessionAnswerLaunchdTimesOut(t *testing.T) {
	for _, sh := range libShells {
		t.Run(sh.name, func(t *testing.T) {
			h := newFakeSessionHost(t)
			h.timeout = "1"
			h.scenario("501", scutilTwoSessions)
			h.write("launchctl.hang", "")
			out, code := h.run(t, sh.shell, sh.prefix, "breeze_graphical_session_answer")
			if code != 0 || out != "incomplete\n501\n" {
				t.Fatalf("exit %d, output %q; want \"incomplete\\n501\\n\"", code, out)
			}
		})
	}
}

// The installers validate an account name exactly as the agent does before
// writing it to the group or the record.
func TestBreezeValidAccountNameShellMatchesGo(t *testing.T) {
	for _, sh := range libShells {
		t.Run(sh.name, func(t *testing.T) {
			h := newFakeSessionHost(t)
			for _, tc := range accountNameCases {
				if strings.ContainsRune(tc.user, 0) {
					continue // cannot be passed as an argument at all
				}
				out, code := h.run(t, sh.shell, sh.prefix, `if breeze_valid_account_name "$1"; then echo valid; else echo invalid; fi`, tc.user)
				if code != 0 {
					t.Fatalf("%s: exit %d: %s", tc.name, code, out)
				}
				want := "valid"
				if tc.wantErr {
					want = "invalid"
				}
				if got := strings.TrimSpace(out); got != want {
					t.Errorf("%s: shell says %s, Go wantErr = %v", tc.name, got, tc.wantErr)
				}
			}
		})
	}
}

// Directory-shaped account names are added and recorded like any other.
func TestAddGraphicalSessionUsersAcceptsDirectoryNames(t *testing.T) {
	for _, sh := range libShells {
		t.Run(sh.name, func(t *testing.T) {
			for _, name := range []string{"o'brien", "jos\u00e9", "r&d$#1", "\u7530\u4e2d"} {
				h := newFakeSessionHost(t)
				h.scenario("501", scutilTwoSessions)
				h.write(filepath.Join("users", "502"), name+"\n")
				if out, code := h.run(t, sh.shell, sh.prefix, "add_graphical_session_users_to_breeze_group"); code != 0 {
					t.Fatalf("exit %d: %s", code, out)
				}
				if got := strings.Fields(h.read("members")); !reflect.DeepEqual(got, []string{"alice", name}) {
					t.Fatalf("name %q: members = %q, want [alice %s]", name, got, name)
				}
				if got := strings.Split(strings.TrimSuffix(h.read("added"), "\n"), "\n"); !reflect.DeepEqual(got, []string{"alice", name}) {
					t.Fatalf("name %q: record = %q, want [alice %s]", name, got, name)
				}
			}
		})
	}
}

// An account whose name the agent would refuse is neither added nor recorded.
func TestAddGraphicalSessionUsersSkipsInvalidNames(t *testing.T) {
	for _, sh := range libShells {
		t.Run(sh.name, func(t *testing.T) {
			for _, bad := range []string{"bad:name", strings.Repeat("a", 256), "two\nlines", "-flag", "with space", "tab\tname", "a/b", "esc\x1b"} {
				h := newFakeSessionHost(t)
				h.scenario("501", scutilTwoSessions)
				h.write(filepath.Join("users", "502"), bad+"\n")
				if out, code := h.run(t, sh.shell, sh.prefix, "add_graphical_session_users_to_breeze_group"); code != 0 {
					t.Fatalf("exit %d: %s", code, out)
				}
				if got := strings.Fields(h.read("members")); !reflect.DeepEqual(got, []string{"alice"}) {
					t.Fatalf("name %q: members = %q, want [alice]", bad, got)
				}
				if got := strings.Fields(h.read("added")); !reflect.DeepEqual(got, []string{"alice"}) {
					t.Fatalf("name %q: record = %q, want [alice]", bad, got)
				}
			}
		})
	}
}
