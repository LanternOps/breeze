package patching

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

// Fixtures under testdata/winget_verify/ named without a "synthetic-" prefix
// are real winget v1.29.380 output captured as SYSTEM on a Windows 11 lab VM
// (operator step O1), copied byte for byte. "synthetic-" files are written by
// hand for states the lab could not produce.

// wingetFixture loads <name>.stdout.txt and, when present, the int32 exit code
// from <name>.exit.txt (a missing exit file means exit 0, used by synthetic
// fixtures).
func wingetFixture(t *testing.T, name string) scriptedWingetCall {
	t.Helper()
	dir := filepath.Join("testdata", "winget_verify")
	stdout, err := os.ReadFile(filepath.Join(dir, name+".stdout.txt"))
	if err != nil {
		t.Fatalf("read fixture %s: %v", name, err)
	}
	call := scriptedWingetCall{stdout: string(stdout)}
	exitRaw, err := os.ReadFile(filepath.Join(dir, name+".exit.txt"))
	if errors.Is(err, os.ErrNotExist) {
		return call
	}
	if err != nil {
		t.Fatalf("read exit for %s: %v", name, err)
	}
	for line := range strings.SplitSeq(string(exitRaw), "\n") {
		if v, ok := strings.CutPrefix(strings.TrimSpace(line), "decimal_int32="); ok {
			code, convErr := strconv.Atoi(v)
			if convErr != nil {
				t.Fatalf("exit code in %s: %v", name, convErr)
			}
			call.code = code
			return call
		}
	}
	t.Fatalf("no decimal_int32 line in %s.exit.txt", name)
	return call
}

func readPackageWith(t *testing.T, id string, call scriptedWingetCall) (PackageRead, [][]string) {
	t.Helper()
	var seen [][]string
	p := NewSystemWingetProvider(`C:\winget.exe`, scriptedWingetRunner(t, []scriptedWingetCall{call}, &seen))
	return p.ReadPackage(id), seen
}

// The argument set is the one the O1 capture ran (upgrade-offered.A.argv.txt):
// no --scope, because the lab saw byte-identical output with and without
// `--scope machine` and the unscoped form also sees installs the machine
// filter misses.
func TestSystemReadPackageArgsMatchCapture(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "winget_verify", "upgrade-offered.A.argv.txt"))
	if err != nil {
		t.Fatal(err)
	}
	_, list, ok := strings.Cut(strings.ReplaceAll(string(raw), "\r\n", "\n"), "argv:\n")
	if !ok {
		t.Fatal("no argv: section")
	}
	var captured []string
	for line := range strings.SplitSeq(strings.TrimSpace(list), "\n") {
		captured = append(captured, strings.TrimSpace(line))
	}
	want := captured[1:] // drop winget.exe itself
	if got := systemReadPackageArgs("7zip.7zip"); !reflect.DeepEqual(got, want) {
		t.Fatalf("args = %q, capture ran %q", got, want)
	}
}

func TestReadPackageUpgradeOffered(t *testing.T) {
	got, seen := readPackageWith(t, "7zip.7zip", wingetFixture(t, "upgrade-offered.A"))
	want := PackageRead{State: PackagePresent, Name: "7-Zip 24.09 (x64)", InstalledVersion: "24.09",
		AvailableVersion: "26.06", WingetCode: "0x00000000"}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	if len(seen) != 1 || !reflect.DeepEqual(seen[0], systemReadPackageArgs("7zip.7zip")) {
		t.Fatalf("argv = %q", seen)
	}
}

// Same release installed by MSI: winget prints a different version string and
// Name. The reader keeps both exactly as printed; nothing normalises them.
func TestReadPackageUpgradeOfferedMSIVersionStringKept(t *testing.T) {
	got, _ := readPackageWith(t, "7zip.7zip", wingetFixture(t, "upgrade-offered-2.A"))
	if got.State != PackagePresent || got.InstalledVersion != "24.09.00.0" ||
		got.AvailableVersion != "26.06" || got.Name != "7-Zip 24.09 (x64 edition)" {
		t.Fatalf("got %+v", got)
	}
}

// A current package has no Available column at all (not an empty one).
func TestReadPackageCurrent(t *testing.T) {
	got, _ := readPackageWith(t, "7zip.7zip", wingetFixture(t, "after-upgrade.A"))
	want := PackageRead{State: PackagePresent, Name: "7-Zip 26.06 (x64)", InstalledVersion: "26.06",
		AvailableVersion: "", WingetCode: "0x00000000"}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

// current.A is the capture of a current package with a longer table, for an id
// that contains "+" (accepted since #14566).
func TestParseSinglePackageRowCurrentCapture(t *testing.T) {
	call := wingetFixture(t, "current.A")
	name, installed, available, ok := parseSinglePackageRow(call.stdout, "Notepad++.Notepad++")
	if !ok || name != "Notepad++ (x64)" || installed != "8.9.9.1" || available != "" {
		t.Fatalf("got %q %q %q %v", name, installed, available, ok)
	}
}

// An id with "+" is valid for every winget method (#14566), so ReadPackage
// runs the same `list --exact --id` read with the id as one argv element and
// parses the captured table.
func TestReadPackagePlusIDIsRead(t *testing.T) {
	const id = "Notepad++.Notepad++"
	got, seen := readPackageWith(t, id, wingetFixture(t, "current.A"))
	want := PackageRead{State: PackagePresent, Name: "Notepad++ (x64)", InstalledVersion: "8.9.9.1",
		AvailableVersion: "", WingetCode: "0x00000000"}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	if len(seen) != 1 || !reflect.DeepEqual(seen[0], systemReadPackageArgs(id)) {
		t.Fatalf("winget calls = %q, want one %q", seen, systemReadPackageArgs(id))
	}
}

// ReadPackage refuses, without running winget, every id the install path
// refuses: both gate on the same validator.
func TestReadPackageRefusesIDsInstallRefuses(t *testing.T) {
	for _, id := range []string{
		"Foo;calc.exe",
		"+Leading.Plus",
		"-Leading.Dash",
		"Bad ID",
		"Bad&ID",
		"Mozilla.Firefox\n",
		"",
	} {
		var seen [][]string
		p := NewSystemWingetProvider(`C:\winget.exe`, scriptedWingetRunner(t, nil, &seen))
		if _, err := p.Install(id); err == nil {
			t.Fatalf("Install(%q) accepted an id this test expects it to refuse", id)
		}
		if got := p.ReadPackage(id); got != (PackageRead{State: PackageUnknown}) || len(seen) != 0 {
			t.Fatalf("ReadPackage(%q) = %+v after %d winget runs", id, got, len(seen))
		}
	}
}

func TestReadPackageNotInstalled(t *testing.T) {
	got, _ := readPackageWith(t, "Git.Git", wingetFixture(t, "not-installed.A"))
	if got.State != PackageAbsent || got.WingetCode != "0x8A150014" {
		t.Fatalf("got %+v", got)
	}
	if got.Name != "" || got.InstalledVersion != "" || got.AvailableVersion != "" {
		t.Fatalf("absent read carries package fields: %+v", got)
	}
}

// The exit code is a DWORD; the Windows runner can surface it unsigned.
func TestReadPackageNotInstalledUnsignedExitCode(t *testing.T) {
	call := wingetFixture(t, "not-installed.A")
	call.code = 2316632084
	got, _ := readPackageWith(t, "Git.Git", call)
	if got.State != PackageAbsent || got.WingetCode != "0x8A150014" {
		t.Fatalf("got %+v", got)
	}
}

// `list` cannot tell an id that does not exist in the source from one that is
// not installed: same exit code, same bytes. Both are absent.
func TestReadPackageUnknownIDIsAbsent(t *testing.T) {
	got, _ := readPackageWith(t, "Breeze.O1Capture.DoesNotExist", wingetFixture(t, "unknown-id.A"))
	if got.State != PackageAbsent {
		t.Fatalf("got %+v", got)
	}
}

// With the source unreachable winget answers from its cached index, sometimes
// after a warning line that precedes the table header.
func TestReadPackageLeadingWarningLineSkipped(t *testing.T) {
	got, _ := readPackageWith(t, "7zip.7zip", wingetFixture(t, "source-unreachable-no-cache.A"))
	if got.State != PackagePresent || got.InstalledVersion != "24.09.00.0" || got.AvailableVersion != "26.06" {
		t.Fatalf("got %+v", got)
	}
}

func TestReadPackageNotInstalledFromCacheIsAbsent(t *testing.T) {
	got, _ := readPackageWith(t, "Git.Git", wingetFixture(t, "source-unreachable-no-cache.not-installed.A"))
	if got.State != PackageAbsent {
		t.Fatalf("got %+v", got)
	}
}

// No cached index and no network: 0x8A15000F. Not a negative.
func TestReadPackageSourceError(t *testing.T) {
	got, _ := readPackageWith(t, "7zip.7zip", wingetFixture(t, "source-unreachable-no-index.A"))
	if got.State != PackageUnknown || got.WingetCode != "0x8A15000F" {
		t.Fatalf("got %+v", got)
	}
}

func TestReadPackageRunnerError(t *testing.T) {
	got, _ := readPackageWith(t, "7zip.7zip", scriptedWingetCall{err: errors.New("exec: file does not exist")})
	if got.State != PackageUnknown || got.WingetCode != "" {
		t.Fatalf("got %+v", got)
	}
}

// Lab finding (O1, substring.A): with only Firefox ESR installed,
// `list --exact --id Mozilla.Firefox` exits 0 with ONE row whose Id cell is
// exactly "Mozilla.Firefox" (Name "Mozilla Firefox ESR (x64 en-US)"). winget
// itself associated the installed app with the queried package; the Id cell
// cannot reveal that. The reader does not try to out-guess winget: it reports
// what winget correlates. This cannot produce a false `missing`, because the
// before-read records this Name cell, registry corroboration matches uninstall
// keys on that same Name, and `missing` still needs that key gone plus three
// negative reads.
func TestReadPackageMiscorrelatedRowIsPresent(t *testing.T) {
	got, _ := readPackageWith(t, "Mozilla.Firefox", wingetFixture(t, "substring.A"))
	want := PackageRead{State: PackagePresent, Name: "Mozilla Firefox ESR (x64 en-US)", InstalledVersion: "153.9.0",
		AvailableVersion: "162.0.1", WingetCode: "0x00000000"}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

// Synthetic: a row whose Id cell is a different package is not a match.
func TestReadPackageDifferentIDRowIsUnknown(t *testing.T) {
	if _, _, _, ok := parseSinglePackageRow(wingetFixture(t, "synthetic-different-id").stdout, "Notepad++.Notepad++"); ok {
		t.Fatal("a row for Notepad++.Portable matched Notepad++.Notepad++")
	}
	got, _ := readPackageWith(t, "Notepad.Portable", wingetFixture(t, "synthetic-different-id"))
	if got.State != PackageUnknown {
		t.Fatalf("got %+v", got)
	}
}

// Synthetic: the lab could not get localized output from winget run as
// SYSTEM, but a natively non-English image may produce it. Headers that do not
// parse are unknown, never absent.
func TestReadPackageLocalizedHeadersIsUnknown(t *testing.T) {
	got, _ := readPackageWith(t, "7zip.7zip", wingetFixture(t, "synthetic-localized-headers"))
	if got.State != PackageUnknown {
		t.Fatalf("got %+v", got)
	}
}

// Synthetic: no lab package showed an `Unknown` installed version. The row is
// present and the version is kept as winget printed it.
func TestReadPackageUnknownVersionIsPresent(t *testing.T) {
	got, _ := readPackageWith(t, "Python.Launcher", wingetFixture(t, "synthetic-unknown-version"))
	if got.State != PackagePresent || got.InstalledVersion != "Unknown" || got.AvailableVersion != "" {
		t.Fatalf("got %+v", got)
	}
}

// Synthetic: a `< x` version contains a space and must survive whole.
func TestReadPackageLessThanVersionIsPresent(t *testing.T) {
	got, _ := readPackageWith(t, "Acme.Tool", wingetFixture(t, "synthetic-less-than-version"))
	if got.State != PackagePresent || got.InstalledVersion != "< 4.2" || got.AvailableVersion != "4.3.1" {
		t.Fatalf("got %+v", got)
	}
}

func TestReadPackageCaseInsensitiveID(t *testing.T) {
	got, _ := readPackageWith(t, "7ZIP.7zip", wingetFixture(t, "upgrade-offered.A"))
	if got.State != PackagePresent {
		t.Fatalf("got %+v", got)
	}
}

func TestReadPackageUnreadableOutputs(t *testing.T) {
	const header = "Name              Id        Version Available\r\n---------------------------------------------\r\n"
	cases := map[string]scriptedWingetCall{
		"exit 0, empty stdout":   {stdout: ""},
		"exit 0, message only":   {stdout: "No installed package found matching input criteria.\r\n"},
		"exit 0, header no rows": {stdout: header},
		"two matching rows": {stdout: header +
			"7-Zip 24.09 (x64) 7zip.7zip 24.09   26.06\r\n" +
			"7-Zip 24.09 (x86) 7zip.7zip 24.09   26.06\r\n"},
		"other non-zero exit with table": {stdout: header + "7-Zip 24.09 (x64) 7zip.7zip 24.09   26.06\r\n", code: 1},
		"truncated id cell":              {stdout: header + "7-Zip 24.09 (x64) 7zip.7z… 24.09   26.06\r\n"},
	}
	for name, call := range cases {
		t.Run(name, func(t *testing.T) {
			got, _ := readPackageWith(t, "7zip.7zip", call)
			if got.State != PackageUnknown {
				t.Fatalf("got %+v", got)
			}
		})
	}
}

// A wide character in the Name cell shifts the row's byte offsets past the
// header's. The Id is still found and the versions still read.
func TestReadPackageNonASCIINameShiftsColumns(t *testing.T) {
	out := "Name              Id        Version Available\r\n" +
		"---------------------------------------------\r\n" +
		"7-Zip© 24.09     7zip.7zip 24.09   26.06\r\n"
	got, _ := readPackageWith(t, "7zip.7zip", scriptedWingetCall{stdout: out})
	if got.State != PackagePresent || got.Name != "7-Zip© 24.09" || got.InstalledVersion != "24.09" || got.AvailableVersion != "26.06" {
		t.Fatalf("got %+v", got)
	}
}

func TestReadPackageInvalidIDRunsNothing(t *testing.T) {
	var seen [][]string
	p := NewSystemWingetProvider(`C:\winget.exe`, scriptedWingetRunner(t, nil, &seen))
	if got := p.ReadPackage("bad id; rm"); got.State != PackageUnknown {
		t.Fatalf("got %+v", got)
	}
	if len(seen) != 0 {
		t.Fatalf("ran winget for an invalid id: %q", seen)
	}
}
