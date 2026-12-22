package tools

import (
	"encoding/binary"
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf16"
)

func utf16Bytes(text string) []byte {
	var buf []byte
	for _, unit := range utf16.Encode([]rune(text)) {
		buf = binary.LittleEndian.AppendUint16(buf, unit)
	}
	return buf
}

func TestMultiStringIsExact(t *testing.T) {
	loneSurrogate := binary.LittleEndian.AppendUint16(nil, 0xD800)
	for name, tc := range map[string]struct {
		raw  []byte
		want bool
	}{
		"plain list":                {utf16Bytes("one\x00two\x00\x00"), true},
		"one entry":                 {utf16Bytes("one\x00\x00"), true},
		"empty list":                {utf16Bytes("\x00"), true},
		"beyond the basic plane":    {utf16Bytes("smile \U0001F600\x00\x00"), true},
		"empty second of a pair":    {utf16Bytes(`\??\C:\a` + "\x00\x00" + `\??\C:\b` + "\x00\x00\x00"), false},
		"empty last entry":          {utf16Bytes("one\x00\x00\x00"), false},
		"only an empty entry":       {utf16Bytes("\x00\x00"), false},
		"white space around":        {utf16Bytes(" one\x00\x00"), false},
		"blank entry":               {utf16Bytes("one\x00  \x00\x00"), false},
		"line break in an entry":    {utf16Bytes("one\ntwo\x00\x00"), false},
		"carriage return at an end": {utf16Bytes("one\r\x00\x00"), false},
		"no end mark":               {utf16Bytes("one"), false},
		"half a character":          {append(utf16Bytes("one\x00\x00"), 0), false},
		"not UTF-16":                {append(loneSurrogate, utf16Bytes("\x00\x00")...), false},
	} {
		t.Run(name, func(t *testing.T) {
			if got := multiStringIsExact(tc.raw); got != tc.want {
				t.Errorf("exact = %v, want %v (entries %q)", got, tc.want, multiStringEntries(tc.raw))
			}
		})
	}
}

// The API offers a list for editing only when the agent says `exact: true`.
func TestRegistryValueReportsExactForListsOnly(t *testing.T) {
	encode := func(value RegistryValue) string {
		t.Helper()
		sent, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		return string(sent)
	}
	yes := true
	if got := encode(RegistryValue{Name: "L", Type: "REG_MULTI_SZ", Data: "a", Exact: &yes}); !strings.Contains(got, `"exact":true`) {
		t.Errorf("list = %s", got)
	}
	if got := encode(RegistryValue{Name: "S", Type: "REG_SZ", Data: "a"}); strings.Contains(got, "exact") {
		t.Errorf("text = %s", got)
	}
	cut, _ := sanitizeRegistryValues([]RegistryValue{{Name: "L", Type: "REG_MULTI_SZ", Data: strings.Repeat("x", maxRegistryValueStringBytes+1), Exact: &yes}})
	if got := encode(cut[0]); !strings.Contains(got, `"exact":false`) {
		t.Errorf("a list that was cut must not be called exact: %s", got[len(got)-40:])
	}
}

func TestCreatedKeyAnswer(t *testing.T) {
	for _, existed := range []bool{false, true} {
		got := createdKeyAnswer(`SOFTWARE\Breeze`, existed)
		if got["created"] != !existed || got["existed"] != existed || got["path"] != `SOFTWARE\Breeze` {
			t.Errorf("existed %v: %v", existed, got)
		}
	}
}
