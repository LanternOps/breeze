//go:build windows

package securefs

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func TestMissingRegularInRoot(t *testing.T) {
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = root.Close() }()
	check := func(err error) {
		t.Helper()
		if !errors.Is(err, fs.ErrNotExist) || !errors.Is(err, windows.STATUS_OBJECT_NAME_NOT_FOUND) {
			t.Fatalf("expected both absence and the native status, got %v", err)
		}
	}
	for _, writable := range []bool{false, true} {
		f, err := OpenRegularInRoot(root, "directories", writable)
		if f != nil {
			_ = f.Close()
		}
		check(err)
	}
	_, err = ReadRegularInRoot(root, "cursor")
	check(err)
	_, err = PrivateDirInfo(filepath.Join(dir, "missing", "state"))
	check(err)
}

func TestReportAbsenceWindows(t *testing.T) {
	if !errors.Is(reportAbsence(windows.STATUS_OBJECT_PATH_NOT_FOUND), fs.ErrNotExist) {
		t.Fatal("missing path lost its absence classification")
	}
	for _, status := range []windows.NTStatus{
		windows.STATUS_ACCESS_DENIED, windows.STATUS_REPARSE_POINT_ENCOUNTERED,
		windows.STATUS_NOT_A_DIRECTORY, windows.STATUS_SHARING_VIOLATION,
	} {
		if reportAbsence(status) != status {
			t.Fatalf("changed refusal %v", status)
		}
	}
}
