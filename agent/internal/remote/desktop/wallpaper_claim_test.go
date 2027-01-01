package desktop

import (
	"errors"
	"testing"
)

type countingSuppressor struct {
	suppressed, restored int
	suppressErr          error
}

func (s *countingSuppressor) Suppress() error {
	if s.suppressErr != nil {
		return s.suppressErr
	}
	s.suppressed++
	return nil
}

func (s *countingSuppressor) Restore() error { s.restored++; return nil }

func TestWallpaperClaim(t *testing.T) {
	tests := []struct {
		name        string
		keep        bool
		suppressErr error
		want        int // suppress and restore calls
	}{
		{name: "suppresses and restores by default", want: 1},
		{name: "keep leaves the wallpaper untouched", keep: true},
		{name: "a failed suppress is not restored", suppressErr: errors.New("no screen")},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			stub := &countingSuppressor{suppressErr: tt.suppressErr}
			manager := func() wallpaperSuppressor { return stub }
			var claim wallpaperClaim
			if err := claim.acquire(tt.keep, manager); !errors.Is(err, tt.suppressErr) {
				t.Fatalf("acquire = %v, want %v", err, tt.suppressErr)
			}
			_ = claim.release(manager)
			_ = claim.release(manager)
			if stub.suppressed != tt.want || stub.restored != tt.want {
				t.Fatalf("suppressed=%d restored=%d, want %d each", stub.suppressed, stub.restored, tt.want)
			}
		})
	}
}

func TestWallpaperClaimAcquireAfterReleaseDoesNothing(t *testing.T) {
	stub := &countingSuppressor{}
	manager := func() wallpaperSuppressor { return stub }
	var claim wallpaperClaim
	_ = claim.release(manager)
	_ = claim.acquire(false, manager)
	if stub.suppressed != 0 || stub.restored != 0 {
		t.Fatalf("suppressed=%d restored=%d, want 0", stub.suppressed, stub.restored)
	}
}
