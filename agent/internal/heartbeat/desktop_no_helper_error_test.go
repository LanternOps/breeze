package heartbeat

import "testing"

// #12792: the always-on start fails when no helper is connected yet, which
// right after a dropped session usually means the helper is still
// reconnecting. The technician sees this text, so it must say a retry is
// worthwhile, and keep the first helper's failure when there was one.
func TestNoHelperAfterSpawnError(t *testing.T) {
	for _, tc := range []struct {
		name      string
		lastError string
		want      string
	}{
		{
			name: "no earlier attempt",
			want: "no capable helper available after spawn attempt; the desktop helper may be reconnecting after a dropped session, retry in a few seconds",
		},
		{
			name:      "earlier attempt lost its helper",
			lastError: "session closed while waiting for response",
			want:      "no capable helper available after spawn attempt (previous attempt failed: session closed while waiting for response); the desktop helper may be reconnecting after a dropped session, retry in a few seconds",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := noHelperAfterSpawnError(tc.lastError).Error(); got != tc.want {
				t.Fatalf("got %q\nwant %q", got, tc.want)
			}
		})
	}
}
