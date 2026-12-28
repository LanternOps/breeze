package sessionbroker

import (
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"testing"
)

// The Linux record of added breeze group members keeps each account's uid
// beside its name ("name:uid"), so an account re-created under a recorded
// name is not taken for the one the agent added. A line with a name alone is
// the format the macOS record and earlier Linux records use; it is still read,
// with the uid unknown.

func skipAccountRecordOnWindows(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the record is kept on Linux only; Windows has no Unix permission bits")
	}
}

func writeAccountRecord(t *testing.T, content string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "breeze_group_added_members")
	if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestFileAddedAccountRecord(t *testing.T) {
	skipAccountRecordOnWindows(t)

	t.Run("accounts are saved with their uid and read back", func(t *testing.T) {
		p := filepath.Join(t.TempDir(), "breeze_group_added_members")
		r := fileAddedAccountRecord{path: p}
		if err := r.SaveAccounts(map[string]int{"bob": uidUnknown, "alice": 1000}); err != nil {
			t.Fatal(err)
		}
		b, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		if got, want := string(b), "alice:1000\nbob\n"; got != want {
			t.Fatalf("file = %q, want %q", got, want)
		}
		info, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("mode = %#o, want 0600", info.Mode().Perm())
		}
		got, err := r.LoadAccounts()
		if err != nil {
			t.Fatal(err)
		}
		if want := map[string]int{"alice": 1000, "bob": uidUnknown}; !reflect.DeepEqual(got, want) {
			t.Fatalf("accounts = %v, want %v", got, want)
		}
	})

	t.Run("a record of names alone, as earlier records were written, is read with the uid unknown", func(t *testing.T) {
		r := fileAddedAccountRecord{path: writeAccountRecord(t, "alice\nbob\nalice\n")}
		got, err := r.LoadAccounts()
		if err != nil {
			t.Fatal(err)
		}
		if want := map[string]int{"alice": uidUnknown, "bob": uidUnknown}; !reflect.DeepEqual(got, want) {
			t.Fatalf("accounts = %v, want %v", got, want)
		}
		names, err := r.Load()
		if err != nil || !reflect.DeepEqual(names, []string{"alice", "bob"}) {
			t.Fatalf("names = %q, %v", names, err)
		}
	})

	t.Run("the names-only reader skips uid lines, so an older agent never removes those accounts", func(t *testing.T) {
		p := writeAccountRecord(t, "alice:1000\nbob\n")
		names, err := fileAddedMemberRecord{path: p}.Load()
		if err != nil {
			t.Fatal(err)
		}
		if want := []string{"bob"}; !reflect.DeepEqual(names, want) {
			t.Fatalf("names = %q, want %q", names, want)
		}
	})

	t.Run("malformed lines are skipped; a conflicting uid leaves it unknown", func(t *testing.T) {
		content := "alice:abc\nbob:-5\n:1000\ncarol:1002:x\ndave:99999999999\n" +
			"erin:1004\nerin\n" + // a uid line is newer than a names-only line
			"frank:1005\nfrank:1006\n" + // two uids: which account is meant is unknown
			"gina:1007\ngina:1007\n" +
			"bad name:1008\n"
		got, err := fileAddedAccountRecord{path: writeAccountRecord(t, content)}.LoadAccounts()
		if err != nil {
			t.Fatal(err)
		}
		want := map[string]int{"erin": 1004, "frank": uidUnknown, "gina": 1007}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("accounts = %v, want %v", got, want)
		}
	})

	t.Run("a record others can write, or in a directory others can write, is not read", func(t *testing.T) {
		p := writeAccountRecord(t, "alice:1000\n")
		if err := os.Chmod(p, 0o620); err != nil {
			t.Fatal(err)
		}
		if got, err := (fileAddedAccountRecord{path: p}).LoadAccounts(); err == nil || len(got) != 0 {
			t.Errorf("group-writable file: got %v, %v", got, err)
		}
		p = writeAccountRecord(t, "alice:1000\n")
		if err := os.Chmod(filepath.Dir(p), 0o777); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(filepath.Dir(p), 0o700) })
		if got, err := (fileAddedAccountRecord{path: p}).LoadAccounts(); err == nil || len(got) != 0 {
			t.Errorf("world-writable directory: got %v, %v", got, err)
		}
	})

	// Linux uids run to 2^32-2. An account above 2^31-1 is recorded with its
	// uid like any other, so a different account that later takes its name is
	// not taken for it.
	t.Run("a uid above 2^31-1 is recorded and read back", func(t *testing.T) {
		if strconv.IntSize < 64 {
			t.Skip("such a uid does not fit an int here, and its session is never read as a uid")
		}
		// Variables, not constants, so the file still compiles where an int is
		// 32 bits (the test is skipped there).
		var bigUID, topUID int64 = 3000000000, 4294967294
		big, top := int(bigUID), int(topUID)
		p := filepath.Join(t.TempDir(), "breeze_group_added_members")
		r := fileAddedAccountRecord{path: p}
		if err := r.SaveAccounts(map[string]int{"big": big, "top": top}); err != nil {
			t.Fatal(err)
		}
		b, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		if got, want := string(b), "big:3000000000\ntop:4294967294\n"; got != want {
			t.Fatalf("file = %q, want %q", got, want)
		}
		got, err := r.LoadAccounts()
		if err != nil {
			t.Fatal(err)
		}
		if want := map[string]int{"big": big, "top": top}; !reflect.DeepEqual(got, want) {
			t.Fatalf("accounts = %v, want %v", got, want)
		}
		got, err = fileAddedAccountRecord{path: writeAccountRecord(t, "over:4294967296\n")}.LoadAccounts()
		if err != nil || len(got) != 0 {
			t.Fatalf("a uid past 2^32-1: got %v, %v; want the line skipped", got, err)
		}
	})

	t.Run("a missing record is empty", func(t *testing.T) {
		got, err := fileAddedAccountRecord{path: filepath.Join(t.TempDir(), "absent")}.LoadAccounts()
		if err != nil || len(got) != 0 {
			t.Fatalf("got %v, %v", got, err)
		}
	})
}
