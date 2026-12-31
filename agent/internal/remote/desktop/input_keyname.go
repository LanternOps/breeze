package desktop

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

// TrimKeyName removes the blanks around a key name (" enter " is Enter), but
// keeps a key of exactly one character as it is: " " is the space bar, and what
// Paste Text sends for a space. An empty result means that key names no key.
//
// A control character other than tab is no key. The ones that count as blanks
// (line feed, carriage return and so on) are trimmed away; the others stay and
// are unknown to every platform handler.
func TrimKeyName(key string) string {
	r, size := utf8.DecodeRuneInString(key)
	if size == len(key) && (r == '\t' || !unicode.IsControl(r)) {
		return key
	}
	return strings.TrimSpace(key)
}
