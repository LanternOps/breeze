package literalpath

import (
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestForm(t *testing.T) {
	for path, want := range map[string]string{
		// Windows changes one of the names.
		`C:\d\nul`:                       `\\?\C:\d\nul`,
		`c:\NUL`:                         `\\?\c:\NUL`,
		`C:\d\aux.txt`:                   `\\?\C:\d\aux.txt`,
		`C:\d\con .tar.gz`:               `\\?\C:\d\con .tar.gz`,
		`C:\com1\file`:                   `\\?\C:\com1\file`,
		`C:\d\LPT²`:                      `\\?\C:\d\LPT²`,
		`C:\d\conin$`:                    `\\?\C:\d\conin$`,
		`C:\d\x.`:                        `\\?\C:\d\x.`,
		`C:\d\x `:                        `\\?\C:\d\x `,
		`C:\d.\x`:                        `\\?\C:\d.\x`,
		`C:\d\...`:                       `\\?\C:\d\...`,
		`C:/d/./e/../nul`:                `\\?\C:\d\nul`,
		`C:\..\nul\`:                     `\\?\C:\nul`,
		`\\server\share\d\nul`:           `\\?\UNC\server\share\d\nul`,
		`//server/share/x.`:              `\\?\UNC\server\share\x.`,
		`\\server\share\..\..\..\prn\.\`: `\\?\UNC\server\share\prn`,
		// Everything else stays as it is.
		``:                                ``,
		`C:\`:                             `C:\`,
		`C:\d\file.txt`:                   `C:\d\file.txt`,
		`C:/d/../file`:                    `C:/d/../file`,
		`C:\d\.\nullable\com10\auxiliary`: `C:\d\.\nullable\com10\auxiliary`,
		`C:\d\nul\..\file`:                `C:\d\nul\..\file`,
		`C:nul`:                           `C:nul`,
		`d\nul`:                           `d\nul`,
		`nul`:                             `nul`,
		`\d\nul`:                          `\d\nul`,
		`\\server\share`:                  `\\server\share`,
		`\\server.\aux\file`:              `\\server.\aux\file`,
		`\\?\C:\d\nul`:                    `\\?\C:\d\nul`,
		`\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy7\d\x.`: `\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy7\d\x.`,
		`\\.\C:\nul`: `\\.\C:\nul`,
	} {
		if got := form(path, true); got != want {
			t.Errorf("Windows: %q is %q, want %q", path, got, want)
		}
		if got := form(path, false); got != path {
			t.Errorf("elsewhere: %q is %q", path, got)
		}
		if got := form(want, true); got != want {
			t.Errorf("twice: %q is %q", want, got)
		}
	}
}

func TestRead(t *testing.T) {
	root := t.TempDir()
	literal := root
	if runtime.GOOS == "windows" {
		literal = `\\?\` + root
		t.Cleanup(func() { // before the cleanup of the test folder
			if err := os.RemoveAll(literal); err != nil {
				t.Error(err)
			}
		})
	}
	for _, name := range []string{"nul", "aux.txt", "x", "x.", "x ", "d./f", "d/f"} {
		p := filepath.Join(literal, filepath.FromSlash(name))
		if err := errors.Join(os.MkdirAll(filepath.Dir(p), 0700), os.WriteFile(p, []byte("content of "+name), 0600)); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"nul", "aux.txt", "x", "x.", "x ", "d./f", "d/f"} {
		p := filepath.Join(root, filepath.FromSlash(name))
		f, err := Open(p)
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(f)
		if err != nil || string(data) != "content of "+name || f.Name() != p {
			t.Errorf("%q: %q %v, name %q", p, data, err, f.Name())
		}
		opened, err := f.Stat()
		if err != nil {
			t.Fatal(err)
		}
		_ = f.Close()
		for _, stat := range []func(string) (fs.FileInfo, error){Stat, Lstat} {
			info, err := stat(p)
			if err != nil || info.Name() != filepath.Base(p) || info.Size() != int64(len(data)) || !os.SameFile(info, opened) {
				t.Errorf("%q: %+v %v", p, info, err)
			}
		}
	}
	folder, err := Open(filepath.Join(root, "d."))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = folder.Close() }()
	if entries, err := folder.ReadDir(-1); err != nil || len(entries) != 1 || entries[0].Name() != "f" {
		t.Errorf("listed %v %v", entries, err)
	}
	// An error names the file as everybody else does.
	missing := filepath.Join(root, "d.", "prn")
	_, open := Open(missing)
	_, stat := Stat(missing)
	_, lstat := Lstat(missing)
	_, link := Readlink(missing)
	for _, err := range []error{open, stat, lstat, link} {
		if e, ok := errors.AsType[*fs.PathError](err); !ok || e.Path != missing || !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("%v", err)
		}
	}
}

func TestReadLink(t *testing.T) {
	name := filepath.Join(t.TempDir(), "con")
	if err := os.Symlink("target", For(name)); err != nil {
		t.Skipf("cannot create link: %v", err)
	}
	t.Cleanup(func() { _ = os.Remove(For(name)) })
	if target, err := Readlink(name); err != nil || target != "target" {
		t.Fatal(target, err)
	}
}
