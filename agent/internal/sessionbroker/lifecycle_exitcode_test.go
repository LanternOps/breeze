package sessionbroker

import (
	"testing"
	"time"
)

// A helper that crashed comes back after the normal backoff; one the broker
// permanently rejected stays down for the whole cooldown.
func TestHelperExitCodeDecidesTheRespawnDelay(t *testing.T) {
	key := HelperKey{WindowsSessionID: 7, Role: "system"}
	for _, tc := range []struct {
		name     string
		exitCode int
		wait     time.Duration
	}{
		{"panic exit", 3, 2 * time.Second},
		{"permanent rejection", 2, 10 * time.Minute},
	} {
		t.Run(tc.name, func(t *testing.T) {
			proc := newFakeHelperProcess(4100)
			spawner := &fakeHelperSpawner{processes: []helperProcess{proc}}
			m := newLifecycleHarness(t, []DetectedSession{{Session: "7", State: "disconnected", Type: "rdp"}}, spawner)
			m.reconcile()
			if got := spawner.SpawnCount(key); got != 1 {
				t.Fatalf("spawn count = %d, want 1", got)
			}
			m.registry.mu.Lock()
			entry := m.registry.current[key]
			m.registry.mu.Unlock()

			exited := time.Now()
			proc.markExited(tc.exitCode)
			if !waitDone(entry.done, 5*time.Second) {
				t.Fatal("the exit was not noticed")
			}
			m.reconcile()
			if got := spawner.SpawnCount(key); got != 1 {
				t.Fatalf("spawn count right after the exit = %d, want 1", got)
			}

			// Whole seconds of margin on both sides: the clock of the test
			// is read before the manager's.
			const margin = time.Second
			if _, ok := m.registry.reserve(key, exited.Add(tc.wait-margin)); ok {
				t.Errorf("the helper may start again earlier than %v after the exit", tc.wait)
			}
			if _, ok := m.registry.reserve(key, exited.Add(tc.wait+margin+5*time.Second)); !ok {
				t.Errorf("the helper is still held back after %v", tc.wait)
			}
		})
	}
}
