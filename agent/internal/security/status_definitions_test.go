package security

import "testing"

// Regression for #13992: when Microsoft Defender is the provider, the stored
// definitions date must be Defender's AntivirusSignatureLastUpdated, not the
// Windows Security Center product timestamp that was set first.
func TestApplyDefenderDefinitionsPrefersDefenderSignatureDate(t *testing.T) {
	status := SecurityStatus{
		Provider:             "windows_defender",
		DefinitionsUpdatedAt: "2026-12-11T01:48:25Z", // WSC product timestamp
	}
	defender := DefenderStatus{
		DefinitionsVersion:   "1.465.81.0",
		DefinitionsUpdatedAt: "2026-12-14T00:09:35Z", // AntivirusSignatureLastUpdated
	}

	applyDefenderDefinitions(&status, defender)

	if status.DefinitionsUpdatedAt != defender.DefinitionsUpdatedAt {
		t.Errorf("DefinitionsUpdatedAt = %q, want Defender signature date %q", status.DefinitionsUpdatedAt, defender.DefinitionsUpdatedAt)
	}
	if status.DefinitionsVersion != "1.465.81.0" {
		t.Errorf("DefinitionsVersion = %q, want %q", status.DefinitionsVersion, "1.465.81.0")
	}
}

// Non-Defender providers keep the fill-if-empty behaviour: an existing value
// set by the provider's own source is not overwritten, and empty fields are
// filled from the Defender fallback.
func TestApplyDefenderDefinitionsFillsOnlyEmptyForOtherProviders(t *testing.T) {
	defender := DefenderStatus{
		DefinitionsVersion:   "1.465.81.0",
		DefinitionsUpdatedAt: "2026-12-14T00:09:35Z",
	}

	cases := []struct {
		name        string
		status      SecurityStatus
		wantVersion string
		wantUpdated string
	}{
		{
			name:        "existing date and version are kept",
			status:      SecurityStatus{Provider: "sophos", DefinitionsVersion: "5.0", DefinitionsUpdatedAt: "2026-12-01T00:00:00Z"},
			wantVersion: "5.0",
			wantUpdated: "2026-12-01T00:00:00Z",
		},
		{
			name:        "empty date and version are filled from Defender",
			status:      SecurityStatus{Provider: "sophos"},
			wantVersion: "1.465.81.0",
			wantUpdated: "2026-12-14T00:09:35Z",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status := tc.status
			applyDefenderDefinitions(&status, defender)
			if status.DefinitionsVersion != tc.wantVersion {
				t.Errorf("DefinitionsVersion = %q, want %q", status.DefinitionsVersion, tc.wantVersion)
			}
			if status.DefinitionsUpdatedAt != tc.wantUpdated {
				t.Errorf("DefinitionsUpdatedAt = %q, want %q", status.DefinitionsUpdatedAt, tc.wantUpdated)
			}
		})
	}
}

// An unparseable Defender signature date must not replace a valid Security
// Center date on a Defender provider.
func TestApplyDefenderDefinitionsKeepsDateWhenDefenderDateUnparseable(t *testing.T) {
	status := SecurityStatus{
		Provider:             "windows_defender",
		DefinitionsUpdatedAt: "2026-12-11T01:48:25Z",
	}
	defender := DefenderStatus{
		DefinitionsVersion:   "1.465.81.0",
		DefinitionsUpdatedAt: `\/Date(bogus)\/`,
	}

	applyDefenderDefinitions(&status, defender)

	if status.DefinitionsUpdatedAt != "2026-12-11T01:48:25Z" {
		t.Errorf("DefinitionsUpdatedAt = %q, want Security Center date kept", status.DefinitionsUpdatedAt)
	}
}
