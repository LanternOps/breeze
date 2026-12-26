package sessionbroker

import "testing"

func TestConsoleLockTrackerReportsFlipAfterSeedReading(t *testing.T) {
	// The heartbeat reads "unlocked" at start; the screen locks before the
	// watcher's first tick. Seeded from that reading, the tick reports it.
	lock := consoleLockTracker(false)
	if ev, ok := lock.observe(true); !ok || ev != SessionLock {
		t.Fatalf("first tick after a lock: got (%q, %v), want (%q, true)", ev, ok, SessionLock)
	}
	if ev, ok := lock.observe(true); ok {
		t.Fatalf("unchanged lock reported %q", ev)
	}
	if ev, ok := lock.observe(false); !ok || ev != SessionUnlock {
		t.Fatalf("unlock: got (%q, %v), want (%q, true)", ev, ok, SessionUnlock)
	}
}
