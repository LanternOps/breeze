package patching

import (
	_ "embed"
	"errors"
	"strings"
	"testing"
	"time"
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

// winget pads its columns by display width, and a Chinese or Japanese character takes two
// cells. The second table is the one where counting characters read the version as the id.
func TestParseWingetWideCharactersNeverCutAnID(t *testing.T) {
	out := "Name       Id          Version Available\n" + strings.Repeat("-", 40) + "\n" +
		"微信       Vendor.Chat 1.0     2.0\n" +
		"7-Zip      7zip.7zip   23.01   26.06\n"
	patches, err := parseWingetUpgradeOutput(out)
	if err != nil || len(patches) != 2 ||
		patches[0].ID != "Vendor.Chat" || patches[0].Title != "微信" || patches[0].Version != "2.0" ||
		patches[1].ID != "7zip.7zip" {
		t.Errorf("patches %+v, err %v", patches, err)
	}

	name := "一二三四五六七八九十百"
	list := "Name                   Id      Version Source\n" + strings.Repeat("-", 46) + "\n" +
		name + " Git.Git 2.51.0  winget\n"
	installed, rejected := parseWingetListOutputCounted(list)
	if len(rejected) != 0 || len(installed) != 1 || installed[0].ID != "Git.Git" ||
		installed[0].Title != name || installed[0].Version != "2.51.0" {
		t.Errorf("installed %+v, rejected %v", installed, rejected)
	}
}

func TestDisplayCells(t *testing.T) {
	for _, tc := range []struct {
		text  string
		cells int
	}{
		{"Git", 3},
		{"Long na…", 8},
		{"微信", 4},
		{"カタカナ", 8},
		{"ｶﾅ", 2},       // halfwidth
		{"ＡＢ", 4},       // fullwidth
		{"한글", 4},       // Hangul
		{"e\u0301", 1},  // e and a combining accent
		{"か\u3099", 2},  // ka and a combining voiced mark
		{"👨\u200d💻", 2}, // joined emoji
		{"Привет é", 8}, // one cell each
	} {
		cells := displayCells(tc.text)
		if len(cells) != tc.cells || strings.Join(cells, "") != tc.text {
			t.Errorf("%q: %d cells %q, want %d", tc.text, len(cells), cells, tc.cells)
		}
	}
}

// The download bar can stand before the header of `winget list` too.
func TestInstalledListAfterProgressBarIsComplete(t *testing.T) {
	out := "\r   - \r\u2588\u2592  1 MB / 4 MB\r      \rName        Id        Version Source\r\n" +
		strings.Repeat("-", 36) + "\r\n7-Zip 23.01 7zip.7zip 23.01   winget\r\n"
	p := &SystemWingetProvider{run: func(string, []string, time.Duration) (string, string, int, error) { return out, "", 0, nil }}
	installed, complete, err := p.GetInstalledWithCompleteness()
	if err != nil || !complete || len(installed) != 1 {
		t.Errorf("installed %+v, complete %v, err %v", installed, complete, err)
	}
}
