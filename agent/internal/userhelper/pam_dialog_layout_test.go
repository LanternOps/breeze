package userhelper

import "testing"

func TestPamLayoutRows(t *testing.T) {
	same := func(v int32) int32 { return v }
	base := pamRowInput{fields: 3, hasNote: true}

	one := pamLayoutRows(same, base)
	// One-line copy keeps the original layout.
	want := pamRows{sublineH: 20, fieldTop: 94, noteTop: 172, noteH: 26, countTop: 212, height: 286}
	if one != want {
		t.Fatalf("one line: got %+v, want %+v", one, want)
	}

	long := base
	long.sublineTextH, long.noteTextH = 34, 51 // two and three lines
	got := pamLayoutRows(same, long)
	want = pamRows{sublineH: 34, fieldTop: 108, noteTop: 186, noteH: 61, countTop: 261, height: 335}
	if got != want {
		t.Fatalf("wrapped: got %+v, want %+v", got, want)
	}
}
