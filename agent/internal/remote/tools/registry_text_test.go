package tools

import (
	"encoding/binary"
	"encoding/json"
	"strings"
	"testing"
	"time"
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

// The API offers a list for editing only when the agent says `exact: true`, and
// text and numbers unless it says `exact: false`.
func TestRegistryValueSendsItsExactReport(t *testing.T) {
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
	if got := encode(RegistryValue{Name: "B", Type: "REG_BINARY", Data: "0A"}); strings.Contains(got, "exact") {
		t.Errorf("bytes = %s", got)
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

func TestRegistryValueIsExact(t *testing.T) {
	loneSurrogate := binary.LittleEndian.AppendUint16(nil, 0xD800)
	for name, tc := range map[string]struct {
		valueType string
		raw       []byte
		want      any
	}{
		"text":                        {"REG_SZ", utf16Bytes("one\x00"), true},
		"empty text":                  {"REG_SZ", utf16Bytes("\x00"), true},
		"text with spaces and lines":  {"REG_SZ", utf16Bytes(" one\r\ntwo \x00"), true},
		"text beyond the basic plane": {"REG_EXPAND_SZ", utf16Bytes("%TEMP%\\\U0001F600\x00"), true},
		"text without a terminator":   {"REG_SZ", utf16Bytes("one"), false},
		"text of no bytes":            {"REG_SZ", nil, false},
		"text of an odd length":       {"REG_EXPAND_SZ", append(utf16Bytes("one\x00"), 0), false},
		"text with a NUL in it":       {"REG_SZ", utf16Bytes("one\x00two\x00"), false},
		"text with bytes after it":    {"REG_SZ", utf16Bytes("one\x00\x00"), false},
		"text that is not UTF-16":     {"REG_SZ", append(loneSurrogate, 0, 0), false},
		"32-bit number":               {"REG_DWORD", make([]byte, 4), true},
		"32-bit number, too short":    {"REG_DWORD", make([]byte, 3), false},
		"32-bit number, too long":     {"REG_DWORD", make([]byte, 8), false},
		"64-bit number":               {"REG_QWORD", make([]byte, 8), true},
		"64-bit number, too short":    {"REG_QWORD", make([]byte, 4), false},
		"64-bit number, too long":     {"REG_QWORD", make([]byte, 9), false},
		"list":                        {"REG_MULTI_SZ", utf16Bytes("one\x00\x00"), true},
		"list with an empty entry":    {"REG_MULTI_SZ", utf16Bytes("one\x00\x00\x00"), false},
		"bytes: every one is sent":    {"REG_BINARY", []byte{1}, nil},
		"a type that is not edited":   {"REG_TYPE_0", []byte{1}, nil},
	} {
		t.Run(name, func(t *testing.T) {
			var got any
			if exact := registryValueIsExact(tc.raw, tc.valueType); exact != nil {
				got = *exact
			}
			if got != tc.want {
				t.Errorf("exact = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestRegistryTimeText(t *testing.T) {
	at := time.Date(2026, 11, 16, 14, 3, 9, 500, time.FixedZone("", 3*3600))
	if got := registryTimeText(at); got != "2026-11-16T11:03:09Z" {
		t.Errorf("time = %q", got)
	}
	if got := registryTimeText(time.Unix(filetimeZero, 0)); got != "" {
		t.Errorf("a key without a time = %q, want none", got)
	}
}
