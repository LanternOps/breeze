// Package noticetext fits the one-line on-screen session notice into the space
// it is drawn in. The sentence is what matters ("... is connected and can hear
// this computer"), and every renderer cuts a long line at its end, so the name
// at its start is shortened before.
package noticetext

// MaxColumns is the longest notice, chosen to fit the narrower of the two
// renderers: the Windows pill is one line of at most 90% of the screen's width,
// Breeze Assist's has two lines in a small window. The widths of the fonts are
// estimates.
const MaxColumns = 78

// Columns estimates the width of s: a CJK character counts as two.
func Columns(s string) int {
	n := 0
	for _, r := range s {
		n += columns(r)
	}
	return n
}

func columns(r rune) int {
	if r >= 0x1100 && (r < 0x1E00 || r >= 0x2E80) { // Hangul Jamo, then CJK and up
		return 2
	}
	return 1
}

// Shorten cuts s to at most limit columns, and marks the cut with "…".
func Shorten(s string, limit int) string {
	if Columns(s) <= limit {
		return s
	}
	n := 0
	for i, r := range s {
		if n += columns(r); n > limit-1 {
			if limit < 1 {
				return ""
			}
			return s[:i] + "…"
		}
	}
	return s
}
