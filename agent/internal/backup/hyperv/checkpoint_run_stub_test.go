//go:build !windows

package hyperv

import (
	"context"
	"errors"
	"testing"
)

func TestProbeCheckpointVM_NotSupported(t *testing.T) {
	if _, err := ProbeCheckpointVM(context.Background(), "APP01"); !errors.Is(err, ErrHyperVNotSupported) {
		t.Fatalf("ProbeCheckpointVM = %v; want ErrHyperVNotSupported", err)
	}
}
