//go:build windows && quicksupport

package isolation

import (
	"context"
	"errors"
	"testing"
)

// The Windows Quick Support build has no isolation backend (#14466). Its
// isolator must report capability 0 and refuse every operation that would
// claim a state, so the server never offers isolation to it and nothing ever
// reports an isolation as applied or released.
func TestQuickSupportBuildIsolatorFailsClosed(t *testing.T) {
	iso := NewPlatformIsolator()
	ctx := context.Background()

	if c := iso.Capability(); c.Version != 0 || c.UnsupportedReason == "" {
		t.Fatalf("Capability() = %+v, want version 0 with a reason", c)
	}
	if _, err := iso.Apply(ctx, ResolvedSpec{}); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("Apply error = %v, want ErrUnsupported", err)
	}
	if _, err := iso.Verify(ctx, ResolvedSpec{}); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("Verify error = %v, want ErrUnsupported", err)
	}
	if err := iso.Release(ctx); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("Release error = %v, want ErrUnsupported", err)
	}
	if _, err := iso.Owned(ctx); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("Owned error = %v, want ErrUnsupported", err)
	}
	if ready, _ := NewPlatformScheduler(t.TempDir()).Ready(); ready {
		t.Fatal("scheduler reports ready in the Quick Support build")
	}
}
