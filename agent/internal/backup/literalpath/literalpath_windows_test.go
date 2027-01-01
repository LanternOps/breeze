package literalpath

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

// A file that cannot be opened is an error with its name, never the device.
func TestReadHeldFile(t *testing.T) {
	name := filepath.Join(t.TempDir(), "nul")
	if err := os.WriteFile(For(name), []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(For(name)) })
	p, err := windows.UTF16PtrFromString(For(name))
	if err != nil {
		t.Fatal(err)
	}
	h, err := windows.CreateFile(p, windows.GENERIC_READ, 0, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = windows.CloseHandle(h) }()
	_, err = Open(name)
	if e, ok := errors.AsType[*fs.PathError](err); !ok || e.Path != name || !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
		t.Fatal(err)
	}
}
