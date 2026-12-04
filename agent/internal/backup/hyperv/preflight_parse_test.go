package hyperv

import (
	"errors"
	"reflect"
	"strings"
	"testing"
)

func TestParseExportEstimate(t *testing.T) {
	cases := []struct {
		name    string
		out     string
		want    int64
		wantErr string
	}{
		{name: "disks plus memory", out: `{"vhdBytes":12884901888,"memoryBytes":4294967296,"state":"Running"}`, want: 12884901888 + 4294967296},
		{name: "off VM", out: "{\"vhdBytes\":1000,\"memoryBytes\":0,\"state\":\"Off\"}\r\n", want: 1000},
		{name: "warning line before JSON", out: "WARNING: something noisy\n{\"vhdBytes\":5,\"memoryBytes\":1,\"state\":\"Saved\"}", want: 6},
		{name: "no JSON", out: "Get-VHD : The term 'Get-VHD' is not recognized", wantErr: "produced no JSON"},
		{name: "no disks", out: `{"vhdBytes":0,"memoryBytes":0,"state":"Off"}`, wantErr: "no virtual hard disk"},
		{name: "negative", out: `{"vhdBytes":-1,"memoryBytes":0,"state":"Off"}`, wantErr: "negative"},
		{name: "malformed", out: `{"vhdBytes":`, wantErr: "parse export size estimate"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := parseExportEstimate(tc.out)
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("err = %v, want containing %q", err, tc.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got.Bytes != tc.want {
				t.Fatalf("got %d, want %d", got.Bytes, tc.want)
			}
		})
	}
}

func TestBuildEstimateExportScript_SelectsVMByExactName(t *testing.T) {
	s, err := buildEstimateExportScript("it's*")
	if err != nil {
		t.Fatalf("buildEstimateExportScript: %v", err)
	}
	if !strings.Contains(s, "Where-Object { $_.Name -eq $name }") {
		t.Fatalf("script does not select the VM by exact name:\n%s", s)
	}
	if selectsByNameParameter(s) {
		t.Fatalf("script selects via a wildcard-aware -Name parameter:\n%s", s)
	}
	if !strings.Contains(s, "$name = "+psQuote("it's*")) {
		t.Fatalf("script does not carry the quoted name %s:\n%s", psQuote("it's*"), s)
	}
	if _, err := buildEstimateExportScript("  "); err == nil {
		t.Fatal("empty name: want an error")
	}
}

func TestParseExportEstimate_ReturnsDiskPaths(t *testing.T) {
	got, err := parseExportEstimate(`{"vhdBytes":10,"memoryBytes":5,"vhdPaths":["D:\\a.vhdx","E:\\b.vhdx"]}`)
	if err != nil {
		t.Fatalf("array: %v", err)
	}
	if got.Bytes != 15 || !reflect.DeepEqual(got.VHDPaths, []string{`D:\a.vhdx`, `E:\b.vhdx`}) {
		t.Fatalf("array: got %+v", got)
	}
	got, err = parseExportEstimate(`{"vhdBytes":10,"memoryBytes":0,"vhdPaths":"D:\\a.vhdx"}`)
	if err != nil {
		t.Fatalf("single string: %v", err)
	}
	if !reflect.DeepEqual(got.VHDPaths, []string{`D:\a.vhdx`}) {
		t.Fatalf("single string: got %+v", got)
	}
	got, err = parseExportEstimate(`{"vhdBytes":10,"memoryBytes":0}`)
	if err != nil {
		t.Fatalf("absent: %v", err)
	}
	if got.VHDPaths != nil {
		t.Fatalf("absent: VHDPaths = %#v, want nil", got.VHDPaths)
	}
}

// #13126 finding 3: the estimate reports a VM it cannot select (missing,
// renamed, ambiguous) or one with no virtual hard disk files through a marker
// the Go side turns into a sentinel, so the caller never mistakes them for a
// failure to measure the export.
func TestParseExportEstimate_VMSelectionAndDiskSentinels(t *testing.T) {
	cases := []struct {
		name string
		out  string
		want error
		says string
	}{
		{name: "not found", out: "{\"vmSelection\":\"not_found\",\"vmCount\":0}\r\n", want: ErrVMNotFound, says: "no VM with this name"},
		{name: "ambiguous", out: `{"vmSelection":"ambiguous","vmCount":3}`, want: ErrVMAmbiguous, says: "3 VMs"},
		{name: "pass-through only", out: `{"vhdBytes":0,"memoryBytes":0,"state":"Off","passThroughDisks":2}`, want: ErrVMNoVirtualDisks, says: "2 disks are pass-through"},
		{name: "one pass-through", out: `{"vhdBytes":0,"memoryBytes":0,"state":"Off","passThroughDisks":1}`, want: ErrVMNoVirtualDisks, says: "its disk is a pass-through disk"},
		{name: "no disks at all", out: `{"vhdBytes":0,"memoryBytes":0,"state":"Off","passThroughDisks":0}`, want: ErrVMNoVirtualDisks, says: "no virtual hard disk"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := parseExportEstimate(tc.out)
			if !errors.Is(err, tc.want) {
				t.Fatalf("err = %v, want one wrapping %v", err, tc.want)
			}
			if !strings.Contains(err.Error(), tc.says) {
				t.Fatalf("err %q does not say %q", err, tc.says)
			}
		})
	}
}

func TestParseExportEstimate_CountsPassThroughDisksBesideVHDs(t *testing.T) {
	got, err := parseExportEstimate(`{"vhdBytes":10,"memoryBytes":0,"state":"Off","passThroughDisks":1}`)
	if err != nil {
		t.Fatalf("parseExportEstimate: %v", err)
	}
	if got.Bytes != 10 || got.PassThroughDisks != 1 {
		t.Fatalf("got %+v, want 10 bytes and 1 pass-through disk", got)
	}
}

func TestBuildEstimateExportScript_ReportsSelectionAndPassThrough(t *testing.T) {
	s, err := buildEstimateExportScript("web")
	if err != nil {
		t.Fatalf("buildEstimateExportScript: %v", err)
	}
	for _, want := range []string{
		"vmSelection = 'not_found'",
		"vmSelection = 'ambiguous'",
		"passThroughDisks",
		// Only virtual hard disk files go to Get-VHD; a pass-through disk's
		// Path is a description, not a file.
		`-match '\.a?vhd[xs]?$'`,
	} {
		if !strings.Contains(s, want) {
			t.Errorf("estimate script missing %q:\n%s", want, s)
		}
	}
	if strings.Contains(s, "throw (\"No VM named") {
		t.Errorf("estimate script still throws on a missing VM:\n%s", s)
	}
}
