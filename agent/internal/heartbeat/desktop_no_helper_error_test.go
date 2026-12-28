package heartbeat

import "testing"

// #12792: the always-on start fails when no capable helper is connected. One
// cause is a retry that lands while the previous session's helper is still
// reconnecting. The technician sees this text, so it says when a retry is
// worthwhile, and keeps the first helper's failure when there was one.
func TestNoHelperAfterSpawnError(t *testing.T) {
	for _, tc := range []struct {
		name      string
		lastError string
		want      string
	}{
		{
			name: "no earlier attempt",
			want: "no capable helper available after spawn attempt; if a desktop session on this device just ended, its helper may still be reconnecting: retry in a few seconds, and wait a minute if it fails again",
		},
		{
			name:      "earlier attempt lost its helper",
			lastError: "session closed while waiting for response",
			want:      "no capable helper available after spawn attempt (previous attempt failed: session closed while waiting for response); if a desktop session on this device just ended, its helper may still be reconnecting: retry in a few seconds, and wait a minute if it fails again",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := noHelperAfterSpawnError(tc.lastError).Error(); got != tc.want {
				t.Fatalf("got %q\nwant %q", got, tc.want)
			}
		})
	}
}
