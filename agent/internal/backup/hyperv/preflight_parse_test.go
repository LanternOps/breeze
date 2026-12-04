package hyperv

import (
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
		{name: "no disks", out: `{"vhdBytes":0,"memoryBytes":0,"state":"Off"}`, wantErr: "no virtual disk files"},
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
