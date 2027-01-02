package macosrelease

import "testing"

func TestIsMajorUpgrade(t *testing.T) {
	cases := []struct {
		title, offered, installed string
		want                      bool
	}{
		{"macOS Tahoe 26.1", "26.1", "15.7.1", true},
		{"macOS Tahoe", "26.2", "15.7", true},
		{"macOS Sequoia 15.7.2", "15.7.2", "15.7.1", false},
		{"macOS Sequoia 15.8", "15.8", "15.7.1", false},
		{"macOS Tahoe 26.3 (a)", "26.3 (a)", "26.3", false},
		{"macOS Sonoma 14.8.2", "14.8.2", "15.7.1", false},
		{"macOS Big Sur", "11.7.10", "10.15.7", true},
		{"Mac OS X El Capitan", "10.11.6", "10.10.5", true},
		{"macOS Catalina Supplemental Update", "10.15.7", "10.15.6", false},
		{"macOS Tahoe 26.1", "", "15.7.1", true},
		{"macOS Tahoe", "", "15.7.1", false},
		{"macOS Tahoe 26.1", "26.1", "", false},
		{"Safari", "26.1", "15.7.1", false},
		{"Command Line Tools for Xcode 26.1", "26.1", "15.7.1", false},
		{"Security Response macOS 26", "26", "15.7", false},
		// SYSTEM_VERSION_COMPAT: sw_vers says 10.16 on macOS 11+, so the
		// installed release is unknown and nothing is marked.
		{"macOS Sequoia 15.7.2", "15.7.2", "10.16", false},
		{"macOS Tahoe 26.1", "26.1", "10.16", false},
	}
	for _, c := range cases {
		if got := IsMajorUpgrade(c.title, c.offered, c.installed); got != c.want {
			t.Errorf("IsMajorUpgrade(%q, %q, %q) = %v, want %v", c.title, c.offered, c.installed, got, c.want)
		}
	}
}
