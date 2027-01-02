package userhelper

// Vertical layout of the elevation dialog. It lives outside the Windows file so
// the arithmetic is tested on every platform.

// pamRowInput describes the content. The text heights are what the wrapped
// subline and note measure, in pixels; 0 means "one line".
type pamRowInput struct {
	fields       int
	hasNote      bool
	hasCount     bool
	sublineTextH int32
	noteTextH    int32
}

type pamRows struct {
	sublineH, fieldTop, noteTop, noteH, countTop, height int32
}

// pamLayoutRows places the rows top to bottom. The subline and note come from
// the prompt copy and can need more than one line, so a taller one pushes
// everything below it down (#15608).
func pamLayoutRows(scale func(int32) int32, in pamRowInput) pamRows {
	const (
		margin      = 24
		headerH     = 56 // icon + headline + one-line subline
		sublineH    = 20
		fieldRowH   = 26
		notePad     = 10
		countBlockH = 34 // countdown text + progress bar
		buttonH     = 30
		footerGap   = 20
		sectionGap  = 14
	)
	var r pamRows
	r.sublineH = max(scale(sublineH), in.sublineTextH)
	r.fieldTop = scale(margin+headerH+sectionGap) + r.sublineH - scale(sublineH)
	fieldsH := int32(in.fields) * scale(fieldRowH)
	if in.hasNote {
		r.noteTop = r.fieldTop + fieldsH
		r.noteH = max(scale(fieldRowH), in.noteTextH+scale(notePad))
		fieldsH += r.noteH
	}
	r.countTop = r.fieldTop + fieldsH + scale(sectionGap)
	r.height = r.countTop + scale(footerGap) + scale(buttonH) + scale(margin)
	if in.hasCount {
		r.height += scale(countBlockH)
	}
	return r
}
