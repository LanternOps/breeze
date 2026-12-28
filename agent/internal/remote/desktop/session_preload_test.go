package desktop

import "testing"

// countOpenH264Preloads replaces the preload with a counter, so the choice is
// visible without loading the library.
func countOpenH264Preloads(t *testing.T) *int {
	t.Helper()
	n := 0
	orig := startOpenH264Preload
	startOpenH264Preload = func() { n++ }
	t.Cleanup(func() { startOpenH264Preload = orig })
	return &n
}

func TestNewSessionManagerPreloadsOpenH264(t *testing.T) {
	n := countOpenH264Preloads(t)
	if m := NewSessionManager(); m == nil || m.sessions == nil {
		t.Fatal("NewSessionManager returned an unusable manager")
	}
	if *n != 1 {
		t.Fatalf("preload started %d times, want 1", *n)
	}
}

func TestNewSessionManagerWithoutPreloadSkipsOnlyThePreload(t *testing.T) {
	n := countOpenH264Preloads(t)
	m := NewSessionManagerWithoutPreload()
	if *n != 0 {
		t.Fatalf("preload started %d times, want 0", *n)
	}
	if m == nil || m.sessions == nil {
		t.Fatal("NewSessionManagerWithoutPreload returned an unusable manager")
	}
	if got, want := m.CaptureConfig(), NewSessionManager().CaptureConfig(); got != want {
		t.Fatalf("capture config = %+v, want the same as NewSessionManager: %+v", got, want)
	}
}
