package collectors

import (
	"errors"
	"testing"
)

func TestMacOSBuild(t *testing.T) {
	tests := []struct {
		name   string
		output string
		err    error
		want   string
	}{
		{"release build", "23G93\n", nil, "23G93"},
		{"build with trailing letter", "  24A5264n\n", nil, "24A5264n"},
		{"command failed", "partial", errors.New("exit status 1"), ""},
		{"empty output", "\n", nil, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := macOSBuild(func() ([]byte, error) { return []byte(tt.output), tt.err })
			if got != tt.want {
				t.Errorf("macOSBuild() = %q, want %q", got, tt.want)
			}
		})
	}
}
