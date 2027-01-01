package watchdog

import (
	"bytes"
	"errors"
	"os"
	"testing"
)

// The other tests use a file of headers and filler. This one uses what the Go
// linker writes: the running test.
func TestCheckExecutableOnARealBinary(t *testing.T) {
	data, err := os.ReadFile("/proc/self/exe")
	if err != nil {
		t.Fatal(err)
	}
	size := int64(len(data))
	machine, err := checkExecutable(bytes.NewReader(data), size)
	if err != nil || machine != nativeMachine() {
		t.Fatalf("complete binary: %v, %v", machine, err)
	}
	for _, cut := range []int64{1, 100, size / 100, size / 4, size / 2, size * 9 / 10, size - 1} {
		var damage *damagedError
		if _, err := checkExecutable(bytes.NewReader(data[:cut]), cut); !errors.As(err, &damage) {
			t.Errorf("cut to %d of %d bytes: %v, want it to be damaged", cut, size, err)
		}
	}
}
