package patching

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

// #14566: winget identifiers may contain "+" (Notepad++.Notepad++). The agent
// accepts exactly one character beyond letters, digits, ".", "_" and "-": "+".
// Everything that could matter to a shell, and a leading "-" that winget would
// read as a flag, stays refused.

const plusID = "Notepad++.Notepad++"

var hostileWingetIDs = []string{
	"",
	"Bad ID",
	"Bad;ID",
	"Bad&ID",
	"Bad|ID",
	`Bad"ID`,
	"Bad'ID",
	"Bad`ID",
	"Bad$ID",
	"$(calc)",
	"-Leading.Dash",
	"+Leading.Plus",
	".Leading.Dot",
	"Bad>ID",
	"Bad<ID",
	"Bad%ID",
	"Bad(ID)",
	"Bad\nID",
	"Mozilla.Firefox\n",
	"Bad\x00ID",
	"Ünicode.Id",
}

func TestIsValidWingetPackageIDAcceptsPlus(t *testing.T) {
	for _, id := range []string{plusID, "Mozilla.Firefox", "7zip.7zip", "A-b_c.1", "Vendor.App+", "a"} {
		if !IsValidWingetPackageID(id) {
			t.Errorf("IsValidWingetPackageID(%q) = false, want true", id)
		}
	}
}

func TestIsValidWingetPackageIDRejectsHostile(t *testing.T) {
	for _, id := range hostileWingetIDs {
		if IsValidWingetPackageID(id) {
			t.Errorf("IsValidWingetPackageID(%q) = true, want false", id)
		}
	}
	if IsValidWingetPackageID("a" + strings.Repeat("b", 256)) {
		t.Error("a 257-character id must be refused")
	}
	if !IsValidWingetPackageID("a" + strings.Repeat("b", 255)) {
		t.Error("a 256-character id must be accepted")
	}
}

func plusListOutput() string {
	row := func(name, id, version, source string) string {
		return fmt.Sprintf("%-12s%-22s%-10s%s", name, id, version, source)
	}
	return row("Name", "Id", "Version", "Source") + "\n" +
		strings.Repeat("-", 50) + "\n" +
		row("Notepad++", plusID, "8.6.9", "winget") + "\n" +
		row("Firefox", "Mozilla.Firefox", "128.0", "winget") + "\n"
}

func TestWingetListParsesPlusID(t *testing.T) {
	installed, rejected := parseWingetListOutputCounted(plusListOutput())
	if len(rejected) != 0 {
		t.Fatalf("rejected = %q, want none", rejected)
	}
	if len(installed) != 2 || installed[0].ID != plusID || installed[0].Version != "8.6.9" {
		t.Fatalf("installed = %+v, want %s 8.6.9 first", installed, plusID)
	}
}

func TestWingetUpgradeParsesPlusID(t *testing.T) {
	out := fmt.Sprintf("%-12s%-22s%-10s%-11s%s\n", "Name", "Id", "Version", "Available", "Source") +
		strings.Repeat("-", 60) + "\n" +
		fmt.Sprintf("%-12s%-22s%-10s%-11s%s\n", "Notepad++", plusID, "8.6.9", "8.7.1", "winget")
	patches, err := parseWingetUpgradeOutput(out)
	if err != nil {
		t.Fatal(err)
	}
	if len(patches) != 1 || patches[0].ID != plusID || patches[0].Version != "8.7.1" {
		t.Fatalf("patches = %+v, want %s 8.7.1", patches, plusID)
	}
}

// A row the parser still refuses is reported by its Id cell (or, when that
// cell is empty, the start of the row) so the incomplete listing can be
// logged with what was dropped.
func TestWingetListReturnsRejectedIDCells(t *testing.T) {
	row := func(name, id, version, source string) string {
		return fmt.Sprintf("%-12s%-22s%-10s%s", name, id, version, source)
	}
	out := row("Name", "Id", "Version", "Source") + "\n" +
		strings.Repeat("-", 50) + "\n" +
		row("Firefox", "Mozilla.Firefox", "128.0", "winget") + "\n" +
		row("Big App", "Vendor.Very.Lon…", "3.0", "winget") + "\n" +
		"Orphan name\n"
	installed, rejected := parseWingetListOutputCounted(out)
	if len(installed) != 1 {
		t.Fatalf("installed = %+v, want 1", installed)
	}
	want := []string{"Vendor.Very.Lon…", "Orphan name"}
	if strings.Join(rejected, "|") != strings.Join(want, "|") {
		t.Fatalf("rejected = %q, want %q", rejected, want)
	}
}

func TestSystemGetInstalledCompleteWithPlusID(t *testing.T) {
	p := NewSystemWingetProvider(`C:\wg\winget.exe`, func(string, []string, time.Duration) (string, string, int, error) {
		return plusListOutput(), "", 0, nil
	})
	installed, complete, err := p.GetInstalledWithCompleteness()
	if err != nil {
		t.Fatal(err)
	}
	if !complete {
		t.Fatal("a listing whose only unusual row is a \"+\" id must be complete")
	}
	if len(installed) != 2 || installed[0].ID != plusID {
		t.Fatalf("installed = %+v", installed)
	}
}

func TestRejectedWingetIDsForLogIsCapped(t *testing.T) {
	var many []string
	for i := range maxLoggedRejectedWingetIDs + 5 {
		many = append(many, fmt.Sprintf("Row%d", i))
	}
	many[0] = strings.Repeat("x", maxLoggedRejectedWingetIDLen+40)
	got := rejectedWingetIDsForLog(many)
	if len(got) != maxLoggedRejectedWingetIDs {
		t.Fatalf("len = %d, want %d", len(got), maxLoggedRejectedWingetIDs)
	}
	if len(got[0]) > maxLoggedRejectedWingetIDLen+len("…") {
		t.Fatalf("first entry not truncated: %d bytes", len(got[0]))
	}
	if got[1] != "Row1" {
		t.Fatalf("got[1] = %q, want Row1", got[1])
	}
}

// Install, uninstall, presence check and exact install all accept a "+" id and
// pass it to winget as one argv element; hostile ids never reach the runner.
func TestSystemProviderAcceptsPlusID(t *testing.T) {
	var seen [][]string
	p := NewSystemWingetProvider(`C:\wg\winget.exe`, func(_ string, args []string, _ time.Duration) (string, string, int, error) {
		seen = append(seen, append([]string(nil), args...))
		return "Name    Id                    Version\n" + "Notepad++ " + plusID + " 8.6.9\n", "", 0, nil
	})
	if _, err := p.Install(plusID); err != nil {
		t.Fatalf("Install: %v", err)
	}
	if err := p.Uninstall(plusID); err != nil {
		t.Fatalf("Uninstall: %v", err)
	}
	if _, err := p.IsInstalled(plusID); err != nil {
		t.Fatalf("IsInstalled: %v", err)
	}
	if _, err := p.InstallExact(plusID, "8.7.1"); err != nil {
		t.Fatalf("InstallExact: %v", err)
	}
	if len(seen) == 0 {
		t.Fatal("winget was never run")
	}
	for _, args := range seen {
		if !argsContain(args, plusID) {
			t.Fatalf("args %q do not carry %q as one element", args, plusID)
		}
	}
}

func TestSystemProviderRejectsHostileIDs(t *testing.T) {
	p := NewSystemWingetProvider(`C:\wg\winget.exe`, func(_ string, args []string, _ time.Duration) (string, string, int, error) {
		t.Fatalf("winget run with hostile id: %q", args)
		return "", "", 0, nil
	})
	for _, id := range hostileWingetIDs {
		if _, err := p.Install(id); err == nil {
			t.Errorf("Install(%q) accepted", id)
		}
		if err := p.Uninstall(id); err == nil {
			t.Errorf("Uninstall(%q) accepted", id)
		}
		if _, err := p.IsInstalled(id); err == nil {
			t.Errorf("IsInstalled(%q) accepted", id)
		}
		if _, err := p.InstallExact(id, "1.0"); err == nil {
			t.Errorf("InstallExact(%q) accepted", id)
		}
	}
}
