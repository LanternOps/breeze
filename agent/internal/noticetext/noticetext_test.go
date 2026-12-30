package noticetext

import "testing"

func TestShorten(t *testing.T) {
	for _, tc := range []struct {
		in    string
		limit int
		want  string
	}{
		{"Billy", 5, "Billy"},
		{"Billy", 4, "Bil…"},
		{"ÄÖÜß", 3, "ÄÖ…"},
		{"田中太郎", 8, "田中太郎"},
		{"田中太郎", 7, "田中太…"},
		{"田中太郎", 6, "田中…"},
		{"Billy", 1, "…"},
		{"Billy", 0, ""},
	} {
		got := Shorten(tc.in, tc.limit)
		if got != tc.want {
			t.Errorf("Shorten(%q, %d) = %q, want %q", tc.in, tc.limit, got, tc.want)
		}
		if Columns(got) > tc.limit {
			t.Errorf("Shorten(%q, %d) is %d columns wide", tc.in, tc.limit, Columns(got))
		}
	}
}
