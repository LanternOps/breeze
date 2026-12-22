package tools

import (
	"bytes"
	"encoding/binary"
	"strings"
	"unicode/utf16"
)

func decodeUTF16LE(buf []byte) string {
	if len(buf) < 2 {
		return ""
	}

	if len(buf)%2 != 0 {
		buf = buf[:len(buf)-1]
	}

	u16 := make([]uint16, 0, len(buf)/2)
	for i := 0; i < len(buf); i += 2 {
		u16 = append(u16, binary.LittleEndian.Uint16(buf[i:i+2]))
	}

	for len(u16) > 0 && u16[len(u16)-1] == 0 {
		u16 = u16[:len(u16)-1]
	}

	return string(utf16.Decode(u16))
}

// multiStringEntries splits the raw bytes of a REG_MULTI_SZ. Empty entries are
// left out: the text form, one entry a line, has no place for them.
func multiStringEntries(buf []byte) []string {
	parts := strings.Split(decodeUTF16LE(buf), "\x00")
	entries := make([]string, 0, len(parts))
	for _, part := range parts {
		if part != "" {
			entries = append(entries, part)
		}
	}
	return entries
}

// multiStringLines is the reverse of the text form: the entries a write stores.
func multiStringLines(data string) []string {
	entries := []string{}
	for line := range strings.SplitSeq(data, "\n") {
		if trimmed := strings.TrimSpace(line); trimmed != "" {
			entries = append(entries, trimmed)
		}
	}
	return entries
}

// multiStringIsExact reports whether the text form carries the whole list, so
// that writing it back stores the same bytes. It does not when an entry is
// empty (PendingFileRenameOperations: "delete at restart"), has white space
// around it or holds a line break.
func multiStringIsExact(buf []byte) bool {
	written := multiStringLines(strings.Join(multiStringEntries(buf), "\n"))
	// The layout registry.Key.SetStringsValue stores.
	units := utf16.Encode([]rune(strings.Join(append(written, ""), "\x00") + "\x00"))
	stored := make([]byte, 0, len(units)*2)
	for _, unit := range units {
		stored = binary.LittleEndian.AppendUint16(stored, unit)
	}
	return bytes.Equal(stored, buf)
}
