//go:build !windows

package helper

import (
	"os"
	"strconv"
	"testing"
)

func TestPinProcessReportsTheOwner(t *testing.T) {
	key, release, err := pinProcess(os.Getpid())
	if err != nil {
		t.Fatal(err)
	}
	release()
	if want := strconv.Itoa(os.Geteuid()); key != want {
		t.Fatalf("session key = %q, want %q", key, want)
	}
	if key, _, err := pinProcess(1); err != nil || key == "" {
		t.Fatalf("a process of another user = %q, %v; want its owner", key, err)
	}
}
