package patching

import "testing"

func TestAptPocketsIncludeSecurity(t *testing.T) {
	cases := map[string]bool{
		"jammy-security":                    true,
		"noble-updates,noble-security":      true,
		"noble-security,noble-updates":      true,
		"bookworm-security":                 true,
		"stable-security":                   true,
		"noble-infra-security":              true,
		"jammy-apps-security,jammy-updates": true,
		"Noble-Security":                    true,
		"jammy-updates":                     false,
		"stable":                            false,
		"now":                               false,
		"":                                  false,
		"security-tools":                    false,
	}
	for pockets, want := range cases {
		if got := aptPocketsIncludeSecurity(pockets); got != want {
			t.Errorf("aptPocketsIncludeSecurity(%q) = %v, want %v", pockets, got, want)
		}
	}
}

func TestParseYumSecurityPackages(t *testing.T) {
	cases := map[string]struct {
		output string
		want   []string
	}{
		"dnf4": {
			output: "Last metadata expiration check: 0:10:00 ago.\n" +
				"RHSA-2024:1234 Important/Sec. openssl-libs-1:3.0.7-27.el9.x86_64\n" +
				"RHSA-2024:1234 Important/Sec. openssl-1:3.0.7-27.el9.x86_64\n" +
				"RHSA-2024:2000 Moderate/Sec.  python3-urllib3-1.26.5-5.el9.noarch\n" +
				"ALSA-2024:3000 Critical/Sec.  kernel-5.14.0-427.13.1.el9_4.x86_64\n",
			want: []string{"openssl-libs", "openssl", "python3-urllib3", "kernel"},
		},
		"yum el7": {
			output: "Loaded plugins: fastestmirror\n" +
				"RHSA-2023:0001 Important/Sec. nss-3.79.0-5.el7_9.i686\n" +
				"updateinfo list done\n",
			want: []string{"nss"},
		},
		"dnf5": {
			output: "Name           Type     Severity  Package                                Issued\n" +
				"FEDORA-2024-1 security Important glibc-2.39-17.fc40.aarch64          2024-07-01 00:00:00\n",
			want: []string{"glibc"},
		},
		"empty": {output: "", want: nil},
	}
	for name, tc := range cases {
		got := parseYumSecurityPackages([]byte(tc.output))
		if len(got) != len(tc.want) {
			t.Errorf("%s: got %v, want %v", name, got, tc.want)
			continue
		}
		for _, w := range tc.want {
			if !got[w] {
				t.Errorf("%s: %q missing from %v", name, w, got)
			}
		}
	}
}

func TestYumNameFromNEVRARejectsNonPackages(t *testing.T) {
	for _, field := range []string{"Important/Sec.", "RHSA-2024:1234", "x86_64", "foo.x86_64", "foo-1.x86_64", "-1-2.x86_64", "2024-07-01"} {
		if got := yumNameFromNEVRA(field); got != "" {
			t.Errorf("yumNameFromNEVRA(%q) = %q, want empty", field, got)
		}
	}
}

func TestMarkYumSecurity(t *testing.T) {
	patches := []AvailablePatch{{ID: "openssl"}, {ID: "vim-enhanced"}}
	markYumSecurity(patches, map[string]bool{"openssl": true})
	if patches[0].Category != "security" || patches[1].Category != "" {
		t.Fatalf("categories = %q, %q; want security, empty", patches[0].Category, patches[1].Category)
	}
}
