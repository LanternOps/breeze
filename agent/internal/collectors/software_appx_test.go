package collectors

import (
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestParseAppxFullName(t *testing.T) {
	for _, tc := range []struct {
		fullName, name, version string
	}{
		{"Microsoft.WindowsNotepad_11.2609.11.0_x64__8wekyb3d8bbwe", "Microsoft.WindowsNotepad", "11.2609.11.0"},
		{"MSTeams_26334.1708.5530.6563_x64__8wekyb3d8bbwe", "MSTeams", "26334.1708.5530.6563"},
		{"Microsoft.XboxGameCallableUI_1000.25128.1000.0_neutral_neutral_cw5n1h2txyewy", "Microsoft.XboxGameCallableUI", "1000.25128.1000.0"},
		// Resource packages, a bundle and text that is no package name.
		{"Microsoft.WindowsNotepad_11.2609.11.0_neutral_split.language-de_8wekyb3d8bbwe", "", ""},
		{"Microsoft.WindowsNotepad_11.2609.11.0_neutral_split.scale-150_8wekyb3d8bbwe", "", ""},
		{"Microsoft.LanguageApp_1.0.0.0_neutral_language-tr_8wekyb3d8bbwe", "", ""},
		{"Microsoft.WindowsNotepad_11.2609.11.0_neutral_~_8wekyb3d8bbwe", "", ""},
		{"Microsoft.Winget.Source_2026.1228.1424.29_neutral__8wekyb3d8bbwe", "", ""},
		{`..\..\Software_1.0.0.0_x64__8wekyb3d8bbwe`, "", ""},
		{"Notepad", "", ""},
	} {
		name, version, ok := parseAppxFullName(tc.fullName)
		if name != tc.name || version != tc.version || ok != (tc.name != "") {
			t.Errorf("%s: got %q %q %v", tc.fullName, name, version, ok)
		}
	}
}

func TestAppxPublisher(t *testing.T) {
	manifest := func(publisher string) string {
		return `<?xml version="1.0" encoding="utf-8"?><Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"><Identity Name="A" Publisher="CN=X"/><Properties><DisplayName>A</DisplayName><PublisherDisplayName>` + publisher + `</PublisherDisplayName></Properties></Package>`
	}
	for in, want := range map[string]string{
		manifest("Microsoft Corporation"):     "Microsoft Corporation",
		manifest("ms-resource:PublisherName"): "",
		"not xml":                             "",
	} {
		if got := appxPublisher(strings.NewReader(in)); got != want {
			t.Errorf("got %q, want %q", got, want)
		}
	}
}

func TestLowestAppVersionsComparesNumbers(t *testing.T) {
	got := lowestAppVersions([]SoftwareItem{
		{Name: "Microsoft.Paint", Version: "11.2609.441.0"},
		{Name: "Microsoft.WindowsNotepad", Version: "11.10.0.0"},
		{Name: "microsoft.windowsnotepad", Version: "11.9.0.0"},
	})
	want := []SoftwareItem{
		{Name: "Microsoft.Paint", Version: "11.2609.441.0"},
		{Name: "microsoft.windowsnotepad", Version: "11.9.0.0"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v", got)
	}
}

func TestStoreAppsOfASignedOutUserKeepTheirScope(t *testing.T) {
	const sid = "S-1-5-21-1-2-3-1001"
	hives := []string{sid, sid + "_Classes", "S-1-5-18"}
	source := userSoftwareSource{
		scope:       SoftwareScopeStore,
		loadedHives: func() ([]string, error) { return hives, nil },
		readHive: func(string) ([]SoftwareItem, error) {
			return []SoftwareItem{{Name: "Microsoft.Paint", Version: "11.0.0.0"}}, nil
		},
		profileExists: func(string) (bool, error) { return true, nil },
		cachePath:     filepath.Join(t.TempDir(), "user_store_apps.json"),
	}
	want := []SoftwareItem{{Name: "Microsoft.Paint", Version: "11.0.0.0", Scope: SoftwareScopeStore}}
	for _, state := range []string{"signed in", "signed out"} {
		got, err := source.collect()
		if err != nil || !reflect.DeepEqual(got, want) {
			t.Fatalf("%s: got %+v, %v", state, got, err)
		}
		hives = nil
	}
}
