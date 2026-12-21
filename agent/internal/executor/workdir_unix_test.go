//go:build !windows

package executor

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/breeze-rmm/agent/internal/config"
)

// requireUsableWorkDir fails unless the current user can enter dir and create
// a file in it: what a script started with cmd.Dir = dir needs.
func requireUsableWorkDir(t *testing.T, dir string) {
	t.Helper()
	f, err := os.CreateTemp(dir, "usable-*")
	if err != nil {
		t.Fatalf("work dir %q is not usable by uid %d: %v", dir, os.Geteuid(), err)
	}
	_ = f.Close()
	_ = os.Remove(f.Name())
}

// #14737: on Linux the root agent creates <data dir>/scripts as root:root 0700.
// The user helper then runs New, MkdirAll on the existing directory returns
// nil, the directory was chosen, and every script failed at exec time with
// chdir EACCES. The same shape is reproduced here without root: the data dir's
// scripts folder exists and belongs to the test user, but its mode keeps that
// user out.
func TestNewSkipsADataDirScriptsFolderItCannotUse(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root bypasses directory permission bits")
	}
	for _, tc := range []struct {
		name string
		mode os.FileMode
	}{
		{name: "cannot enter", mode: 0o000},
		{name: "can enter but not write", mode: 0o500},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("TMPDIR", t.TempDir())
			root := t.TempDir()
			if err := config.SecureUserWorkspace(root); err != nil {
				t.Fatalf("register workspace: %v", err)
			}
			t.Cleanup(config.ResetUserWorkspaceForTest)

			scripts := filepath.Join(config.GetDataDir(), "scripts")
			if err := os.MkdirAll(scripts, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(scripts, tc.mode); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(scripts, 0o700) })

			e := New(nil)
			if e.workDir == scripts {
				t.Fatalf("New chose %q (mode %04o), which this user cannot use as a working directory", scripts, tc.mode)
			}
			requireUsableWorkDir(t, e.workDir)
		})
	}
}

// The usable case keeps today's behaviour: the agent works in <data dir>/scripts.
func TestNewKeepsAUsableDataDirScriptsFolder(t *testing.T) {
	root := t.TempDir()
	if err := config.SecureUserWorkspace(root); err != nil {
		t.Fatalf("register workspace: %v", err)
	}
	t.Cleanup(config.ResetUserWorkspaceForTest)

	e := New(nil)
	want := filepath.Join(config.GetDataDir(), "scripts")
	if e.workDir != want {
		t.Fatalf("workDir = %q, want %q", e.workDir, want)
	}
	requireUsableWorkDir(t, e.workDir)
}

// isolateUserDirs points the user cache dir and the temp dir at fresh test
// directories and returns the cache dir os.UserCacheDir now resolves.
func isolateUserDirs(t *testing.T) (cacheBase string) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CACHE_HOME", filepath.Join(home, ".cache"))
	t.Setenv("TMPDIR", t.TempDir())
	base, err := os.UserCacheDir()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(base, 0o700); err != nil {
		t.Fatal(err)
	}
	// privateCacheWorkDir resolves links in the prefix (/var -> /private/var
	// on macOS); compare against the same resolved path.
	resolved, err := filepath.EvalSymlinks(base)
	if err != nil {
		t.Fatal(err)
	}
	return resolved
}

func requirePrivateOwnedDir(t *testing.T, dir string) {
	t.Helper()
	info, err := os.Lstat(dir)
	if err != nil {
		t.Fatal(err)
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		t.Fatalf("%q is not a real directory (mode %v)", dir, info.Mode())
	}
	if perm := info.Mode().Perm(); perm != 0o700 {
		t.Fatalf("%q has mode %04o, want 0700", dir, perm)
	}
	if st := info.Sys().(*syscall.Stat_t); int(st.Uid) != os.Geteuid() {
		t.Fatalf("%q is owned by uid %d, want %d", dir, st.Uid, os.Geteuid())
	}
}

func TestPrivateCacheWorkDirCreatesAnOwnerOnlyDirectory(t *testing.T) {
	base := isolateUserDirs(t)
	dir, err := privateCacheWorkDir()
	if err != nil {
		t.Fatalf("privateCacheWorkDir: %v", err)
	}
	if want := filepath.Join(base, "breeze", "scripts"); dir != want {
		t.Fatalf("dir = %q, want %q", dir, want)
	}
	requirePrivateOwnedDir(t, dir)
	requireUsableWorkDir(t, dir)

	// A second start reuses it.
	again, err := privateCacheWorkDir()
	if err != nil || again != dir {
		t.Fatalf("second call = %q, %v; want %q", again, err, dir)
	}
}

func TestPrivateCacheWorkDirTightensAnOwnedReadableDirectory(t *testing.T) {
	base := isolateUserDirs(t)
	dir := filepath.Join(base, "breeze", "scripts")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	got, err := privateCacheWorkDir()
	if err != nil || got != dir {
		t.Fatalf("privateCacheWorkDir = %q, %v; want %q", got, err, dir)
	}
	requirePrivateOwnedDir(t, dir)
}

func TestPrivateCacheWorkDirRefusesUnsafeExistingDirectories(t *testing.T) {
	for _, tc := range []struct {
		name  string
		plant func(t *testing.T, breezeDir, scriptsDir string)
	}{
		{
			name: "scripts is a symlink",
			plant: func(t *testing.T, breezeDir, scriptsDir string) {
				mustMkdir(t, breezeDir, 0o700)
				if err := os.Symlink(t.TempDir(), scriptsDir); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "breeze is a symlink",
			plant: func(t *testing.T, breezeDir, scriptsDir string) {
				mustMkdir(t, filepath.Dir(breezeDir), 0o700)
				target := t.TempDir()
				mustMkdir(t, filepath.Join(target, "scripts"), 0o700)
				if err := os.Symlink(target, breezeDir); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "scripts is world writable",
			plant: func(t *testing.T, breezeDir, scriptsDir string) {
				mustMkdir(t, scriptsDir, 0o777)
			},
		},
		{
			name: "scripts is group writable",
			plant: func(t *testing.T, breezeDir, scriptsDir string) {
				mustMkdir(t, scriptsDir, 0o770)
			},
		},
		{
			name: "breeze is world writable",
			plant: func(t *testing.T, breezeDir, scriptsDir string) {
				mustMkdir(t, scriptsDir, 0o700)
				if err := os.Chmod(breezeDir, 0o777); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "scripts is a file",
			plant: func(t *testing.T, breezeDir, scriptsDir string) {
				mustMkdir(t, breezeDir, 0o700)
				if err := os.WriteFile(scriptsDir, nil, 0o600); err != nil {
					t.Fatal(err)
				}
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			base := isolateUserDirs(t)
			breezeDir := filepath.Join(base, "breeze")
			scriptsDir := filepath.Join(breezeDir, "scripts")
			tc.plant(t, breezeDir, scriptsDir)

			if dir, err := privateCacheWorkDir(); err == nil {
				t.Fatalf("privateCacheWorkDir accepted %q", dir)
			}
			// The helper then works in a fresh private temp directory, never
			// in the planted one.
			dir, err := resolveUserHelperWorkDir(privateCacheWorkDir)
			if err != nil {
				t.Fatalf("resolveUserHelperWorkDir: %v", err)
			}
			if dir == scriptsDir || filepath.Dir(dir) != filepath.Clean(os.TempDir()) {
				t.Fatalf("fallback dir = %q, want a fresh directory under %q", dir, os.TempDir())
			}
			requirePrivateOwnedDir(t, dir)
			requireUsableWorkDir(t, dir)
		})
	}
}

// A directory owned by another account is refused. "/" is owned by root, so
// this runs as any non-root user without needing a second account.
func TestRefuseUnsafeExistingDirRefusesAnotherOwner(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root owns /")
	}
	if err := refuseUnsafeExistingDir("/", nil); err == nil {
		t.Fatal("refuseUnsafeExistingDir accepted a directory owned by root")
	}
}

func TestRefuseUnsafeExistingDirRefusesASymlinkToAnOwnedDirectory(t *testing.T) {
	target := t.TempDir()
	if err := os.Chmod(target, 0o700); err != nil { // independent of the umask
		t.Fatal(err)
	}
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if err := refuseUnsafeExistingDir(target, nil); err != nil {
		t.Fatalf("refused the owned target itself: %v", err)
	}
	if err := refuseUnsafeExistingDir(link, nil); err == nil {
		t.Fatal("refuseUnsafeExistingDir accepted a symlink")
	}
}

// Under umask 002 (the default on distributions with a private group per
// user) ~/.cache is 0775. That is accepted only when its group is the user's
// private group; a world-writable cache dir is always refused.
func TestPrivateCacheWorkDirCacheDirGroupWrite(t *testing.T) {
	base := isolateUserDirs(t)
	if err := os.Chmod(base, 0o775); err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(base)
	if err != nil {
		t.Fatal(err)
	}
	privateGroup := userPrivateGroupWriteAllowed(st.Sys().(*syscall.Stat_t).Gid)
	dir, err := privateCacheWorkDir()
	if privateGroup && err != nil {
		t.Fatalf("refused a cache dir writable only by the user's private group: %v", err)
	}
	if !privateGroup && err == nil {
		t.Fatalf("accepted a cache dir writable by a shared group: %q", dir)
	}
	t.Logf("group is the user's private group: %v", privateGroup)

	if err := os.Chmod(base, 0o777); err != nil {
		t.Fatal(err)
	}
	if dir, err := privateCacheWorkDir(); err == nil {
		t.Fatalf("accepted a world-writable cache dir: %q", dir)
	}
}

func TestIsUserPrivateGroup(t *testing.T) {
	for _, tc := range []struct {
		name                string
		gid, egid           uint32
		username, userGid   string
		groupName, groupGid string
		want                bool
	}{
		{"private group", 1000, 1000, "alice", "1000", "alice", "1000", true},
		{"shared primary group", 100, 100, "alice", "100", "users", "100", false},
		{"not the process group", 1000, 1001, "alice", "1000", "alice", "1000", false},
		{"named after the user but not the primary group", 1000, 1000, "alice", "1001", "alice", "1000", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := isUserPrivateGroup(tc.gid, tc.egid, tc.username, tc.userGid, tc.groupName, tc.groupGid); got != tc.want {
				t.Fatalf("isUserPrivateGroup = %v, want %v", got, tc.want)
			}
		})
	}
}

// Image-based distributions link /home to /var/home; securefs refuses any
// link along the path on Linux, so the cache dir is resolved first.
func TestPrivateCacheWorkDirFollowsALinkedHome(t *testing.T) {
	isolateUserDirs(t)
	real := t.TempDir()
	if err := os.Chmod(real, 0o700); err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(t.TempDir(), "home")
	if err := os.Symlink(real, home); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("XDG_CACHE_HOME", filepath.Join(home, ".cache"))
	dir, err := privateCacheWorkDir()
	if err != nil {
		t.Fatalf("privateCacheWorkDir with a linked home: %v", err)
	}
	resolvedReal, err := filepath.EvalSymlinks(real)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(dir, resolvedReal+string(filepath.Separator)) {
		t.Fatalf("dir = %q, want it under the resolved home %q", dir, resolvedReal)
	}
	requirePrivateOwnedDir(t, dir)
}

// The helper is a long-lived per-session process: a working directory that is
// deleted under it (a cache cleaner, tmpfiles) is recreated before the next
// script instead of failing every script with a chdir error.
func TestUserHelperRecreatesAWorkDirDeletedAfterStart(t *testing.T) {
	base := isolateUserDirs(t)
	// The Linux resolver, driven directly so this also runs on macOS (where
	// the helper's directory is $TMPDIR itself).
	e := newUserHelperExecutor(func() (string, error) { return resolveUserHelperWorkDir(privateCacheWorkDir) })
	first := e.workDir
	if want := filepath.Join(base, "breeze", "scripts"); first != want {
		t.Fatalf("workDir = %q, want %q", first, want)
	}
	if err := os.RemoveAll(first); err != nil {
		t.Fatal(err)
	}
	result := runPwd(t, e)
	if result.ExitCode != 0 {
		t.Fatalf("exit %d, error %q", result.ExitCode, result.Error)
	}
	if e.workDir != first {
		t.Fatalf("workDir = %q after re-resolving, want the recreated %q", e.workDir, first)
	}
	requirePrivateOwnedDir(t, first)
	if got := strings.TrimSpace(result.Stdout); got != first {
		t.Fatalf("script ran in %q, want %q", got, first)
	}
}

// With no usable private directory the script is refused with the reason. It
// never starts in a shared directory such as /tmp.
func TestUserHelperRefusesScriptsWithoutAPrivateWorkDir(t *testing.T) {
	t.Setenv("TMPDIR", t.TempDir())
	e := newUserHelperExecutor(func() (string, error) { return "", errors.New("no private directory") })
	marker := filepath.Join(t.TempDir(), "ran")
	result, err := e.Execute(ScriptExecution{
		ID:         "workdir-refused",
		ScriptType: ScriptTypeBash,
		Script:     "touch " + marker,
		Timeout:    30,
	})
	if err == nil || result.ExitCode != -1 || !strings.Contains(result.Error, "no usable working directory") {
		t.Fatalf("Execute = exit %d, error %q, err %v; want a refusal", result.ExitCode, result.Error, err)
	}
	if _, statErr := os.Stat(marker); statErr == nil {
		t.Fatal("the script ran although no working directory was usable")
	}

	// Control: the same script does create the marker once a directory is
	// usable, so its absence above means the script never ran.
	good := t.TempDir()
	e.resolveWorkDir = func() (string, error) { return good, nil }
	result, err = e.Execute(ScriptExecution{
		ID:         "workdir-control",
		ScriptType: ScriptTypeBash,
		Script:     "touch " + marker,
		Timeout:    30,
	})
	if err != nil || result.ExitCode != 0 {
		t.Fatalf("control run: exit %d, error %q, err %v", result.ExitCode, result.Error, err)
	}
	if _, statErr := os.Stat(marker); statErr != nil {
		t.Fatalf("control run did not create the marker: %v", statErr)
	}
}

// A failure at helper start (for example a full disk) is not fixed for the
// life of the process: the first script resolves the directory again.
func TestUserHelperRetriesAWorkDirThatFailedAtStart(t *testing.T) {
	t.Setenv("TMPDIR", t.TempDir())
	good := t.TempDir()
	calls := 0
	e := newUserHelperExecutor(func() (string, error) {
		calls++
		if calls == 1 {
			return "", errors.New("transient")
		}
		return good, nil
	})
	if e.workDir != "" {
		t.Fatalf("workDir = %q after a failed first resolve, want empty", e.workDir)
	}
	result := runPwd(t, e)
	if result.ExitCode != 0 {
		t.Fatalf("exit %d, error %q", result.ExitCode, result.Error)
	}
	want, _ := filepath.EvalSymlinks(good)
	if got := strings.TrimSpace(result.Stdout); got != want {
		t.Fatalf("script ran in %q, want %q", got, want)
	}
}

func runPwd(t *testing.T, e *Executor) *ScriptResult {
	t.Helper()
	result, err := e.Execute(ScriptExecution{ID: "workdir-pwd", ScriptType: ScriptTypeBash, Script: "pwd -P", Timeout: 30})
	if err != nil {
		t.Fatalf("Execute: %v", err)
	}
	return result
}

func mustMkdir(t *testing.T, dir string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, mode); err != nil {
		t.Fatal(err)
	}
}

// End to end: a script run by the helper's Executor starts in the directory
// NewForUserHelper chose (on Linux <cache>/breeze/scripts, elsewhere the
// per-user temp dir). Before #14737 the Linux helper chose the root agent's
// /var/lib/breeze/scripts and the script never started.
func TestNewForUserHelperRunsScriptsInItsOwnDirectory(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("a privileged helper keeps the agent's directory")
	}
	isolateUserDirs(t)
	e := NewForUserHelper()
	requireUsableWorkDir(t, e.workDir)

	result, err := e.Execute(ScriptExecution{
		ID:         "workdir-14737",
		ScriptType: ScriptTypeBash,
		Script:     "pwd -P",
		Timeout:    30,
	})
	if err != nil {
		t.Fatalf("Execute: %v", err)
	}
	if result.ExitCode != 0 {
		t.Fatalf("exit %d, stderr %q, error %q", result.ExitCode, result.Stderr, result.Error)
	}
	want, err := filepath.EvalSymlinks(e.workDir)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(result.Stdout); got != want {
		t.Fatalf("script ran in %q, want %q", got, want)
	}
}
