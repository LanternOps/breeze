package patching

import "testing"

// #9386: an update whose license terms nobody accepted used to be reported as
// "unknown HRESULT".
func TestFormatHResult(t *testing.T) {
	tests := []struct {
		name string
		hr   int
		want string
	}{
		{"declined license terms", 0x80240023, "0x80240023: WU_E_EULAS_DECLINED: the license terms for all updates were declined"},
		{"unknown code", 0x8024FFFF, "0x8024FFFF: unknown HRESULT"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := FormatHResult(tt.hr); got != tt.want {
				t.Errorf("FormatHResult(0x%X) = %q, want %q", tt.hr, got, tt.want)
			}
		})
	}
}
