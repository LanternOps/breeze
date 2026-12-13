package bitlockerwmi

import (
	"errors"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/restartsuspend"
)

func TestClassify(t *testing.T) {
	cases := []struct {
		name  string
		codes []uint32
		text  string
		want  errorClass
	}{
		{"invalid namespace as HRESULT", []uint32{0x8004100E}, "", classNotInstalled},
		{"invalid class as scode", []uint32{0x80020009, 0x80041010}, "", classNotInstalled},
		// #13259 review: WBEM_E_NOT_FOUND can come from a damaged repository on a
		// PIN machine; missing namespace and class have their own codes.
		{"not found is a failed read", []uint32{0x80041002}, "", classReadFailed},
		{"not found as scode is a failed read", []uint32{0x80020009, 0x80041002}, "Not found", classReadFailed},
		{"invalid namespace by text only", nil, "Exception occurred. (Invalid namespace )", classNotInstalled},
		{"invalid class by text only", nil, "Invalid class", classNotInstalled},
		{"WMI access denied", []uint32{0x80041003}, "", classReadFailed},
		{"Win32 access denied", []uint32{0x80070005}, "", classReadFailed},
		{"generic failure", []uint32{0x80004005}, "Unspecified error", classReadFailed},
		{"no codes, other text", nil, "RPC server is unavailable", classReadFailed},
	}
	for _, c := range cases {
		if got := classify(c.codes, c.text); got != c.want {
			t.Errorf("%s: classify(%#x, %q) = %v, want %v", c.name, c.codes, c.text, got, c.want)
		}
	}
}

func TestProtectorNeedsPIN(t *testing.T) {
	cases := []struct {
		types []uint32
		want  bool
	}{
		{nil, false},
		{[]uint32{1}, false},    // TPM only
		{[]uint32{1, 3}, false}, // TPM + recovery password
		{[]uint32{2}, false},    // external key without TPM is not in scope
		{[]uint32{4}, true},     // TPM + PIN
		{[]uint32{3, 5}, true},  // TPM + startup key
		{[]uint32{6}, true},     // TPM + PIN + startup key
	}
	for _, c := range cases {
		if got := protectorNeedsPIN(c.types); got != c.want {
			t.Errorf("protectorNeedsPIN(%v) = %v, want %v", c.types, got, c.want)
		}
	}
}

func TestCheckReturn(t *testing.T) {
	if err := checkReturn("EnableKeyProtectors", 0); err != nil {
		t.Fatalf("ReturnValue 0 must be success, got %v", err)
	}
	err := checkReturn("DisableKeyProtectors", 0x80310000)
	var me *methodError
	if !errors.As(err, &me) || me.Code != 0x80310000 || !strings.Contains(err.Error(), "DisableKeyProtectors") {
		t.Fatalf("got %v, want a methodError naming the method and code", err)
	}
}

func TestStatusFrom(t *testing.T) {
	cases := []struct {
		name                   string
		conversion, protection uint32
		remaining              uint32
		needsPIN               bool
		want                   restartsuspend.Status
		wantErr                bool
	}{
		{"fully decrypted", 0, 0, 0, false, restartsuspend.Status{Installed: true}, false},
		{"protected with PIN", 1, 1, 0, true, restartsuspend.Status{Installed: true, Protected: true, NeedsPIN: true}, false},
		{"protected TPM only", 1, 1, 0, false, restartsuspend.Status{Installed: true, Protected: true}, false},
		{"encryption in progress, protected", 2, 1, 0, true, restartsuspend.Status{Installed: true, Protected: true, NeedsPIN: true}, false},
		{"suspended with 2 left", 1, 0, 2, true, restartsuspend.Status{Installed: true, Suspended: true, Remaining: 2, NeedsPIN: true}, false},
		{"suspended indefinitely", 1, 0, 0, true, restartsuspend.Status{Installed: true, Suspended: true, Remaining: 0, NeedsPIN: true}, false},
		{"protection unknown (locked)", 1, 2, 0, true, restartsuspend.Status{}, true},
	}
	for _, c := range cases {
		got, err := statusFrom(c.conversion, c.protection, c.remaining, c.needsPIN)
		if (err != nil) != c.wantErr || got != c.want {
			t.Errorf("%s: statusFrom = (%+v, %v), want (%+v, err=%v)", c.name, got, err, c.want, c.wantErr)
		}
	}
}

func TestSystemDrive(t *testing.T) {
	cases := map[string]string{"": "C:", "C:": "C:", "d:": "D:", `C:\`: "", "1:": "", "C: ": "", "CC:": ""}
	for in, want := range cases {
		got, err := systemDrive(in)
		if want == "" {
			if err == nil {
				t.Errorf("systemDrive(%q) = %q, want an error", in, got)
			}
			continue
		}
		if err != nil || got != want {
			t.Errorf("systemDrive(%q) = (%q, %v), want %q", in, got, err, want)
		}
	}
}
