//go:build !windows

package helper

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

const (
	oldTempName    = "helper_config.yaml.tmp"
	configFileName = "helper_config.yaml"
	outsideContent = "outside file, unchanged\n"
	writeDeadline  = time.Second
)

// configWriter drives one write path. plant runs once the session directory
// exists and before the write, on the writer's goroutine for the migrate path,
// so it reports failures with t.Error. run returns the session directory.
type configWriter struct {
	name string
	want string
	run  func(t *testing.T, plant func(sessionDir string)) string
}

func configWriters() []configWriter {
	return []configWriter{
		{
			name: "session",
			want: helperConfigFixture,
			run: func(t *testing.T, plant func(string)) string {
				baseDir := t.TempDir()
				mgr := New(context.Background(), nil, nil, "", WithMachineInstallOwner(true))
				state := newSessionState("501", baseDir)
				dir := filepath.Dir(state.configPath)
				if err := os.MkdirAll(dir, 0o755); err != nil {
					t.Fatal(err)
				}
				plant(dir)
				runWithinDeadline(t, dir, func() {
					if err := mgr.writeSessionConfig(state, helperConfigFixtureValue(), SessionInfo{Key: "501", UID: uint32(os.Getuid())}); err != nil {
						t.Errorf("writeSessionConfig: %v", err)
					}
				})
				return dir
			},
		},
		{
			name: "migrate",
			want: legacyConfigFixture,
			run: func(t *testing.T, plant func(string)) string {
				mgr, baseDir := newMigrationManager(t)
				dir := filepath.Join(baseDir, "sessions", "501")
				stubMigrationSeams(t, []string{"501"}, func(sessionDir, _ string) error {
					plant(sessionDir)
					return nil
				})
				runWithinDeadline(t, dir, mgr.migrateToSessions)
				return dir
			},
		},
	}
}

// runWithinDeadline fails the test if fn is still running after writeDeadline.
// On a miss it opens any pipes in dir so fn can unwind before TempDir cleanup.
func runWithinDeadline(t *testing.T, dir string, fn func()) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		fn()
	}()
	select {
	case <-done:
		return
	case <-time.After(writeDeadline):
	}
	for _, name := range []string{oldTempName, configFileName} {
		if f, err := os.OpenFile(filepath.Join(dir, name), os.O_RDONLY|syscall.O_NONBLOCK, 0); err == nil {
			defer func() { _ = f.Close() }()
		}
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
	}
	t.Fatalf("write still blocked after %s", writeDeadline)
}

func outsideFile(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "outside.yaml")
	if err := os.WriteFile(path, []byte(outsideContent), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func assertRegularConfig(t *testing.T, dir, want string) {
	t.Helper()
	path := filepath.Join(dir, configFileName)
	fi, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	if !fi.Mode().IsRegular() {
		t.Fatalf("%s is %s, want a regular file", path, fi.Mode())
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("%s mode = %o, want 600", path, fi.Mode().Perm())
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		t.Fatalf("no stat data for %s", path)
	}
	if int(st.Uid) != os.Geteuid() {
		t.Fatalf("%s uid = %d, want %d", path, st.Uid, os.Geteuid())
	}
	assertFileBytes(t, path, want)
	assertNoTempLeftovers(t, dir)
}

// The write succeeds and goes to the real config; the entry at the old fixed
// temp name is ignored.
func TestConfigWriteIgnoresLinkAtOldTempName(t *testing.T) {
	for _, w := range configWriters() {
		t.Run(w.name, func(t *testing.T) {
			outside := outsideFile(t)
			dir := w.run(t, func(sessionDir string) {
				if err := os.Symlink(outside, filepath.Join(sessionDir, oldTempName)); err != nil {
					t.Error(err)
				}
			})
			assertFileBytes(t, outside, outsideContent)
			assertRegularConfig(t, dir, w.want)
		})
	}
}

func TestConfigWriteDoesNotBlockOnPipeAtOldTempName(t *testing.T) {
	for _, w := range configWriters() {
		t.Run(w.name, func(t *testing.T) {
			dir := w.run(t, func(sessionDir string) {
				if err := syscall.Mkfifo(filepath.Join(sessionDir, oldTempName), 0o666); err != nil {
					t.Error(err)
				}
			})
			assertRegularConfig(t, dir, w.want)
		})
	}
}

func TestConfigWriteReplacesLinkAtConfigPath(t *testing.T) {
	for _, w := range configWriters() {
		t.Run(w.name, func(t *testing.T) {
			outside := outsideFile(t)
			dir := w.run(t, func(sessionDir string) {
				if err := os.Symlink(outside, filepath.Join(sessionDir, configFileName)); err != nil {
					t.Error(err)
				}
			})
			assertFileBytes(t, outside, outsideContent)
			assertRegularConfig(t, dir, w.want)
		})
	}
}

func TestConfigWriteReplacesPipeAtConfigPath(t *testing.T) {
	for _, w := range configWriters() {
		t.Run(w.name, func(t *testing.T) {
			dir := w.run(t, func(sessionDir string) {
				if err := syscall.Mkfifo(filepath.Join(sessionDir, configFileName), 0o666); err != nil {
					t.Error(err)
				}
			})
			assertRegularConfig(t, dir, w.want)
		})
	}
}

func TestConfigWriteHappyPathModeAndOwner(t *testing.T) {
	for _, w := range configWriters() {
		t.Run(w.name, func(t *testing.T) {
			dir := w.run(t, func(string) {})
			assertRegularConfig(t, dir, w.want)
		})
	}
}

func TestConfigWriteModeIgnoresExistingFile(t *testing.T) {
	for _, w := range configWriters() {
		t.Run(w.name, func(t *testing.T) {
			dir := w.run(t, func(sessionDir string) {
				if err := os.WriteFile(filepath.Join(sessionDir, configFileName), []byte("stale: true\n"), 0o644); err != nil {
					t.Error(err)
				}
			})
			assertRegularConfig(t, dir, w.want)
		})
	}
}

// The mode is set on the descriptor, so it does not depend on the process
// umask. The umask is process-wide, so this test must not call t.Parallel: as a
// serial test it never overlaps the parallel ones.
func TestConfigWriteModeIgnoresUmask(t *testing.T) {
	for _, w := range configWriters() {
		t.Run(w.name, func(t *testing.T) {
			var old int
			dir := w.run(t, func(string) { old = syscall.Umask(0o277) })
			syscall.Umask(old)
			assertRegularConfig(t, dir, w.want)
		})
	}
}

// Assist runs as the session user and must be able to read its config (#13233),
// so the file goes to the owner of its session directory.
func TestConfigWriteGivesFileToSessionDirOwner(t *testing.T) {
	for _, w := range configWriters() {
		t.Run(w.name, func(t *testing.T) {
			got := -1
			orig := chownConfigFile
			chownConfigFile = func(f *os.File, uid int) error { got = uid; return orig(f, uid) }
			t.Cleanup(func() { chownConfigFile = orig })

			dir := w.run(t, func(string) {})
			fi, err := os.Stat(dir)
			if err != nil {
				t.Fatal(err)
			}
			if want := int(fi.Sys().(*syscall.Stat_t).Uid); got != want {
				t.Fatalf("config chowned to uid %d, want session dir owner %d", got, want)
			}
		})
	}
}

// As root, the file really ends up owned by the session user.
func TestConfigWriteOwnerAsRoot(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root to chown")
	}
	const sessionUID = 65534
	dir := t.TempDir()
	if err := os.Chown(dir, sessionUID, -1); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, configFileName)
	if err := writeHelperConfigFile(path, []byte(helperConfigFixture), 0o600); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	if uid := fi.Sys().(*syscall.Stat_t).Uid; uid != sessionUID || fi.Mode().Perm() != 0o600 {
		t.Fatalf("config uid=%d mode=%o, want uid=%d mode=600", uid, fi.Mode().Perm(), sessionUID)
	}
}

// A failed chown leaves the file as before #13233 (the Agent's, mode 0600) and
// still writes it, for both writers: it must not stop the config write, which
// would also stop Assist from starting in that session.
func TestConfigWriteChownFailureStillWrites(t *testing.T) {
	for _, w := range configWriters() {
		t.Run(w.name, func(t *testing.T) {
			buf := captureLogs(t)
			orig := chownConfigFile
			chownConfigFile = func(*os.File, int) error { return syscall.EPERM }
			t.Cleanup(func() { chownConfigFile = orig })

			dir := w.run(t, func(string) {})
			assertRegularConfig(t, dir, w.want)
			if !strings.Contains(buf.String(), "could not give the Assist config to its session user") {
				t.Fatalf("no warning logged for the failed chown; logs:\n%s", buf.String())
			}
		})
	}
}

// Re-enrollment's branding clear rewrites each session config. It goes
// through the same writer, so the file stays with the session user.
func TestClearBrandingGivesFileToSessionDirOwner(t *testing.T) {
	dir := t.TempDir()
	p := sessionPath(dir, "1")
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("show_open_portal: true\nbranding:\n  scope_id: s\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	got := -1
	orig := chownConfigFile
	chownConfigFile = func(f *os.File, uid int) error { got = uid; return orig(f, uid) }
	t.Cleanup(func() { chownConfigFile = orig })

	if err := ClearBranding(dir); err != nil {
		t.Fatal(err)
	}
	if want := dirOwnerUID(filepath.Dir(p)); got != want {
		t.Fatalf("cleared config chowned to uid %d, want session dir owner %d", got, want)
	}
	fi, err := os.Lstat(p)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("cleared config mode = %o, want 600", fi.Mode().Perm())
	}
}

// The owner comes from the directory, not from the process doing the write:
// "/" belongs to root even when the tests run as another user. As root this
// cannot tell the two apart; TestConfigWriteOwnerAsRoot covers that case.
func TestDirOwnerUIDReadsTheDirectoryOwner(t *testing.T) {
	if got := dirOwnerUID("/"); got != 0 {
		t.Fatalf("dirOwnerUID(/) = %d, want 0", got)
	}
	dir := t.TempDir()
	if got := dirOwnerUID(dir); got != os.Geteuid() {
		t.Fatalf("dirOwnerUID(%s) = %d, want %d", dir, got, os.Geteuid())
	}
	if got := dirOwnerUID(filepath.Join(dir, "missing")); got != -1 {
		t.Fatalf("dirOwnerUID(missing) = %d, want -1", got)
	}
}

// As root, an entry the session user plants at the config path is replaced,
// and the file it points to keeps its owner and content: only the new file,
// through its own descriptor, goes to the session user.
func TestConfigWriteOwnerAsRootLeavesPlantedTargetAlone(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root to chown")
	}
	const sessionUID = 65534
	plants := map[string]func(target, at string) error{
		"symlink":  os.Symlink,
		"hardlink": os.Link,
	}
	for name, plant := range plants {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.Chown(dir, sessionUID, -1); err != nil {
				t.Fatal(err)
			}
			// Same filesystem as dir, so a hard link is possible.
			outside := filepath.Join(filepath.Dir(dir), name+"-outside.yaml")
			if err := os.WriteFile(outside, []byte(outsideContent), 0o644); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Remove(outside) })
			path := filepath.Join(dir, configFileName)
			if err := plant(outside, path); err != nil {
				t.Fatal(err)
			}
			if err := writeHelperConfigFile(path, []byte(helperConfigFixture), 0o600); err != nil {
				t.Fatal(err)
			}
			ofi, err := os.Lstat(outside)
			if err != nil {
				t.Fatal(err)
			}
			if uid := ofi.Sys().(*syscall.Stat_t).Uid; uid != 0 || ofi.Mode().Perm() != 0o644 {
				t.Fatalf("planted target uid=%d mode=%o, want uid=0 mode=644", uid, ofi.Mode().Perm())
			}
			assertFileBytes(t, outside, outsideContent)
			fi, err := os.Lstat(path)
			if err != nil {
				t.Fatal(err)
			}
			if !fi.Mode().IsRegular() || fi.Sys().(*syscall.Stat_t).Uid != sessionUID || fi.Mode().Perm() != 0o600 {
				t.Fatalf("config mode=%s uid=%d, want a regular file, uid=%d, mode 600", fi.Mode(), fi.Sys().(*syscall.Stat_t).Uid, sessionUID)
			}
			assertFileBytes(t, path, helperConfigFixture)
		})
	}
}
