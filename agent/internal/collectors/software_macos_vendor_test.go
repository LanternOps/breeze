package collectors

import (
	"encoding/json"
	"testing"
)

func TestMacOSVendor(t *testing.T) {
	tests := []struct {
		name         string
		obtainedFrom string
		signedBy     string
		want         string
	}{
		{"developer id", "identified_developer", `["Developer ID Application: Discord, Inc. (53Q6R32WPB)","Developer ID Certification Authority","Apple Root CA"]`, "Discord, Inc."},
		{"name with its own parentheses", "identified_developer", `["Developer ID Application: Example (UK) Ltd (ABCDE12345)"]`, "Example (UK) Ltd"},
		{"no team id", "identified_developer", `["Developer ID Application: Jane Doe"]`, "Jane Doe"},
		{"missing signed_by", "identified_developer", ``, "Identified Developer"},
		{"no developer id certificate", "identified_developer", `["Apple Root CA"]`, "Identified Developer"},
		{"empty name", "identified_developer", `["Developer ID Application: (ABCDE12345)"]`, "Identified Developer"},
		{"unexpected shape", "identified_developer", `"Developer ID Application: Discord, Inc."`, "Identified Developer"},
		{"apple unchanged", "apple", `["Software Signing","Apple Root CA"]`, "Apple"},
		{"app store unchanged", "mac_app_store", `["Apple Mac OS Application Signing"]`, "Mac App Store"},
		{"unknown unchanged", "unknown", ``, "Unknown"},
		{"empty unchanged", "", ``, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := macOSVendor(tt.obtainedFrom, json.RawMessage(tt.signedBy)); got != tt.want {
				t.Errorf("macOSVendor() = %q, want %q", got, tt.want)
			}
		})
	}
}
