package patching

import (
	_ "embed"
	"errors"
	"strings"
	"testing"
)

// Real output of `winget upgrade` on Windows 11 (winget 1.21.10120): the download
// bar and the table header are one line, separated by carriage returns only.
//
//go:embed testdata/winget_upgrade_progress_bar.txt
var wingetUpgradeWithProgressBar string

func TestParseWingetOutputAfterProgressBar(t *testing.T) {
	patches, err := parseWingetUpgradeOutput(wingetUpgradeWithProgressBar)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, p := range patches {
		got = append(got, p.ID+" "+p.Version)
	}
	want := "7zip.7zip 26.06,Microsoft.VCRedist.2015+.x86 14.52.37029.0,Microsoft.VCRedist.2015+.x64 14.52.37029.0"
	if strings.Join(got, ",") != want {
		t.Errorf("got %v, want %s", got, want)
	}

	bar := "\r   - \r      \r\u2588\u2588\u2592  1024 KB / 48.9 MB\r      \r"
	list := bar + "Name       Id        Version Source\r\n" + strings.Repeat("-", 36) + "\r\n7-Zip 23.01 7zip.7zip 23.01   winget\r\n"
	list = strings.Replace(list, "Name       ", "Name        ", 1)
	installed, rejected := parseWingetListOutputCounted(list)
	if len(installed) != 1 || installed[0].ID != "7zip.7zip" || installed[0].Version != "23.01" || len(rejected) != 0 {
		t.Errorf("list: installed %+v, rejected %v", installed, rejected)
	}

	single := bar + "Name        Id         Version\r\n" + strings.Repeat("-", 30) + "\r\n7-Zip 23.01 7zip.7zip  23.01\r\n"
	if name, version, _, ok := parseSinglePackageRow(single, "7zip.7zip"); !ok || name != "7-Zip 23.01" || version != "23.01" {
		t.Errorf("single: %q %q %v", name, version, ok)
	}
}

// A table whose rows cannot be read is no "nothing to update": that would clear
// the pending updates of the device.
func TestParseWingetUpgradeUnreadableRows(t *testing.T) {
	table := "Name     Id                Version   Available\n" + strings.Repeat("-", 50) + "\n"
	patches, err := parseWingetUpgradeOutput(table + "Firefox  Mozilla Firefox   128.0     129.0\nshort\n2 upgrades available.\n")
	if !errors.Is(err, errWingetNoReadableRow) || patches != nil {
		t.Errorf("patches %v, err %v", patches, err)
	}
	patches, err = parseWingetUpgradeOutput(table + "Firefox  Mozilla.Firefox   128.0     129.0\nshort\n")
	if err != nil || len(patches) != 1 {
		t.Errorf("one readable row: patches %v, err %v", patches, err)
	}
}

// A name in characters that take two cells each shifts its row to the left. Such a row
// is dropped, not read with a cut id.
func TestParseWingetWideCharactersNeverCutAnID(t *testing.T) {
	out := "Name       Id          Version Available\n" + strings.Repeat("-", 40) + "\n" +
		"微信       Vendor.Chat 1.0     2.0\n" +
		"7-Zip      7zip.7zip   23.01   26.06\n"
	patches, err := parseWingetUpgradeOutput(out)
	if err != nil || len(patches) != 1 || patches[0].ID != "7zip.7zip" {
		t.Errorf("patches %+v, err %v", patches, err)
	}
}
