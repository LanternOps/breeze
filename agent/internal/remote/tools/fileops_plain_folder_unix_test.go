//go:build !windows

package tools

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Once the folder is open, what happens to its name changes nothing.
// Windows does not rename a folder that is held open.
func TestFolderPlainStaysInTheOpenFolder(t *testing.T) {
	dir, other := t.TempDir(), t.TempDir()
	file := filepath.Join(dir, "docs", "tool.bin")
	folder, err := OpenPlainFolder("restore", file, PlainFolderOptions{Create: true})
	if err != nil {
		t.Fatal(err)
	}
	defer folder.Close()
	docs := filepath.Join(dir, "docs")
	if err := os.Rename(docs, docs+".moved"); err != nil {
		t.Fatal(err)
	}
	symlinkOrSkip(t, docs, other)
	dst, err := folder.CreateNew(0o600)
	if err != nil {
		t.Fatal(err)
	}
	if err := dst.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(docs+".moved", "tool.bin")); err != nil {
		t.Fatal(err)
	}
	if entries, _ := os.ReadDir(other); len(entries) != 0 {
		t.Fatalf("the other folder holds %v", entries)
	}
}

// replaceWithPipe puts something in the place of path that is neither a folder
// nor an ordinary file: a named pipe.
func replaceWithPipe(t *testing.T, path string) {
	t.Helper()
	if err := os.Rename(path, path+".old"); err != nil {
		t.Error(err)
	}
	if err := syscall.Mkfifo(path, 0o666); err != nil {
		t.Error(err)
	}
}

// returnsWithPipe runs do, which comes back at once with pipe in its way.
func returnsWithPipe(t *testing.T, pipe string, do func() error) error {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- do() }()
	select {
	case err := <-done:
		return err
	case <-time.After(5 * time.Second):
		t.Error("the operation waits for a writer of the pipe")
	}
	if f, err := os.OpenFile(pipe, os.O_WRONLY|syscall.O_NONBLOCK, 0); err == nil {
		_ = f.Close()
	}
	return <-done
}

func TestFolderPlainOpensOnlyFoldersAndFilesInThePlaceOfAFolder(t *testing.T) {
	for name, c := range map[string]struct {
		at   int
		want string
	}{
		"before the folder is opened":  {1, "cannot open the folder"},
		"before the folder is checked": {2, ""},
	} {
		t.Run(name, func(t *testing.T) {
			file := plainWrite(t, filepath.Join(t.TempDir(), "docs", "tool.bin"), "mine")
			calls := 0
			testHookBeforeFolderOpen = func(path string) {
				if filepath.Base(path) == "docs" {
					if calls++; calls == c.at {
						replaceWithPipe(t, path)
					}
				}
			}
			defer func() { testHookBeforeFolderOpen = nil }()
			err := returnsWithPipe(t, filepath.Dir(file), func() error {
				folder, err := OpenPlainFolder("restore", file, PlainFolderOptions{Create: true})
				if err == nil {
					folder.Close()
				}
				return err
			})
			if (err == nil) != (c.want == "") || (err != nil && !strings.Contains(err.Error(), c.want)) {
				t.Errorf("%v, want %q", err, c.want)
			}
		})
	}
}

func TestFolderPlainOpensOnlyFoldersAndFilesInThePlaceOfTheFile(t *testing.T) {
	file := plainWrite(t, filepath.Join(t.TempDir(), "docs", "tool.bin"), "mine")
	folder, err := OpenPlainFolder("quarantine", file, PlainFolderOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer folder.Close()
	testHookBeforeFileOpen = func(path string) { replaceWithPipe(t, path) }
	defer func() { testHookBeforeFileOpen = nil }()
	err = returnsWithPipe(t, file, func() error {
		f, _, err := folder.OpenFile()
		if err == nil {
			_ = f.Close()
		}
		return err
	})
	if err == nil || !strings.Contains(err.Error(), "was replaced during the operation") {
		t.Errorf("%v", err)
	}
}

// The folder is held open, so it can be moved while it is used. The file is
// judged by the place it is in when it is opened.
func TestFolderPlainRefusesAFileThatIsNowInAProtectedFolder(t *testing.T) {
	previous := agentConfigDirFunc
	dir := t.TempDir()
	agentConfigDirFunc = func() string { return filepath.Join(dir, "agent") }
	defer func() { agentConfigDirFunc = previous }()
	file := plainWrite(t, filepath.Join(dir, "docs", "tool.bin"), "mine")
	folder, err := OpenPlainFolder("quarantine", file, PlainFolderOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer folder.Close()
	if err := os.Mkdir(filepath.Join(dir, "agent"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(dir, "docs"), filepath.Join(dir, "agent", "docs")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := folder.OpenFile(); err == nil || !strings.Contains(err.Error(), "sensitive path") {
		t.Fatalf("%v", err)
	}
}

// asSystem makes top the top folder of a system that uid owns.
func asSystem(t *testing.T, top string, uid int) {
	t.Helper()
	resolved, err := filepath.EvalSymlinks(top)
	if err != nil {
		t.Fatal(err)
	}
	previousTop, previousUID := systemTop, administratorUID
	systemTop, administratorUID = resolved, uint32(uid)
	t.Cleanup(func() { systemTop, administratorUID = previousTop, previousUID })
}

func TestFolderPlainFollowsALinkOfTheSystem(t *testing.T) {
	for name, c := range map[string]struct {
		links map[string]string // name below the top folder: target
		file  string
		top   os.FileMode
		want  string
	}{
		"by a relative target":        {map[string]string{"home": "var/home"}, "home/ann/bad.bin", 0o755, ""},
		"by an absolute target":       {map[string]string{"home": "/var/home"}, "home/ann/bad.bin", 0o755, ""},
		"one after the other":         {map[string]string{"home": "people", "people": "var/home"}, "home/ann/bad.bin", 0o755, ""},
		"below the top folder":        {map[string]string{"var/people": "home"}, "var/people/ann/bad.bin", 0o755, "is a link to another place"},
		"to a link below the top":     {map[string]string{"home": "var/people", "var/people": "/var/home"}, "home/ann/bad.bin", 0o755, "is a link to another place"},
		"others may write to the top": {map[string]string{"home": "var/home"}, "home/ann/bad.bin", 0o757, "is a link to another place"},
		"the group may write to it":   {map[string]string{"home": "var/home"}, "home/ann/bad.bin", 0o775, "is a link to another place"},
		"it is a sticky folder":       {map[string]string{"home": "var/home"}, "home/ann/bad.bin", 0o777 | os.ModeSticky, "is a link to another place"},
		"by a target that goes up":    {map[string]string{"home": "var/lib/../home"}, "home/ann/bad.bin", 0o755, "is a link to another place"},
		"in a circle":                 {map[string]string{"home": "people", "people": "home"}, "home/ann/bad.bin", 0o755, "leads through too many links"},
		"the file itself":             {map[string]string{"bad.bin": "var/home/ann/bad.bin"}, "bad.bin", 0o755, "is not a file"},
	} {
		t.Run(name, func(t *testing.T) {
			top := t.TempDir()
			real := plainWrite(t, filepath.Join(top, "var", "home", "ann", "bad.bin"), "found")
			if err := os.Mkdir(filepath.Join(top, "var", "lib"), 0o755); err != nil {
				t.Fatal(err)
			}
			for at, target := range c.links {
				if filepath.IsAbs(target) {
					target = filepath.Join(top, target)
				}
				symlinkOrSkip(t, filepath.Join(top, at), target)
			}
			if err := os.Chmod(top, c.top); err != nil {
				t.Fatal(err)
			}
			asSystem(t, top, os.Getuid())
			folder, err := OpenPlainFolder("quarantine", filepath.Join(top, c.file), PlainFolderOptions{})
			if err == nil {
				defer folder.Close()
				var info os.FileInfo
				var f *os.File
				if f, info, err = folder.OpenFile(); err == nil {
					_ = f.Close()
					if err = folder.Remove(info); err == nil {
						if _, statErr := os.Lstat(real); !os.IsNotExist(statErr) {
							t.Errorf("the file is still there: %v", statErr)
						}
					}
				}
			}
			if (err == nil) != (c.want == "") || (err != nil && !strings.Contains(err.Error(), c.want)) {
				t.Errorf("%v, want %q", err, c.want)
			}
			if c.want != "" {
				plainContent(t, real, "found")
			}
		})
	}
}

// The link and the top folder both belong to the system.
func TestFolderPlainFollowsOnlyTheSystemsOwnLink(t *testing.T) {
	top := t.TempDir()
	plainWrite(t, filepath.Join(top, "var", "home", "bad.bin"), "found")
	link := filepath.Join(top, "home")
	symlinkOrSkip(t, link, "var/home")
	open := func() error {
		folder, err := OpenPlainFolder("quarantine", filepath.Join(link, "bad.bin"), PlainFolderOptions{})
		if err == nil {
			folder.Close()
		}
		return err
	}
	asSystem(t, top, os.Getuid()+1)
	if err := open(); err == nil || !strings.Contains(err.Error(), "is a link to another place") {
		t.Errorf("the link and its folder belong to somebody else: %v", err)
	}
	if os.Geteuid() != 0 {
		return // Only root can give one of the two to somebody else.
	}
	administratorUID = 0
	if err := open(); err != nil {
		t.Error(err)
	}
	for _, path := range []string{link, top} {
		if err := os.Lchown(path, 1000, 1000); err != nil {
			t.Fatal(err)
		}
		if err := open(); err == nil || !strings.Contains(err.Error(), "is a link to another place") {
			t.Errorf("%s belongs to somebody else: %v", path, err)
		}
		if err := os.Lchown(path, 0, 0); err != nil {
			t.Fatal(err)
		}
	}
}

// Without /proc, Linux does not say where an open folder is.
func TestFolderPlainRefusesAProtectedFolderWhoseRealPathIsNotKnown(t *testing.T) {
	previousDir, previousPath := agentConfigDirFunc, folderRealPath
	top := t.TempDir()
	agentConfigDirFunc = func() string { return filepath.Join(top, "agent") }
	folderRealPath = func(*os.File) (string, error) { return "", os.ErrNotExist }
	defer func() { agentConfigDirFunc, folderRealPath = previousDir, previousPath }()
	_, err := OpenPlainFolder("restore", plainWrite(t, filepath.Join(top, "agent", "tool.bin"), "x"), PlainFolderOptions{})
	if err == nil || !strings.Contains(err.Error(), "sensitive path") {
		t.Errorf("%v", err)
	}
	folder, err := OpenPlainFolder("restore", plainWrite(t, filepath.Join(top, "docs", "tool.bin"), "x"), PlainFolderOptions{})
	if err != nil {
		t.Fatal(err)
	}
	folder.Close()
}

// The protected places are protected behind such a link as well.
func TestFolderPlainRefusesAProtectedFolderBehindALinkOfTheSystem(t *testing.T) {
	previous := agentConfigDirFunc
	top := t.TempDir()
	asSystem(t, top, os.Getuid())
	agentConfigDirFunc = func() string { return filepath.Join(top, "agent") }
	defer func() { agentConfigDirFunc = previous }()
	plainWrite(t, filepath.Join(top, "agent", "tool.bin"), "x")
	symlinkOrSkip(t, filepath.Join(top, "other"), "agent")
	_, err := OpenPlainFolder("quarantine", filepath.Join(top, "other", "tool.bin"), PlainFolderOptions{})
	if err == nil || !strings.Contains(err.Error(), "sensitive path") {
		t.Fatalf("%v", err)
	}
}
