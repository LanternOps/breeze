package desktop

import (
	"slices"
	"strings"
	"testing"
	"unicode/utf16"
	"unicode/utf8"
)

// pasteRecorder records what a paste injects. It stops inside the first piece
// until resume is closed, so that a test can end the session meanwhile.
type pasteRecorder struct {
	workerRecorder
	typing, resume chan struct{}
}

func newPasteRecorder() *pasteRecorder {
	return &pasteRecorder{typing: make(chan struct{}, 4096), resume: make(chan struct{})}
}

func (h *pasteRecorder) TypeText(text string) error {
	h.typing <- struct{}{}
	<-h.resume
	return h.workerRecorder.TypeText(text)
}

func (h *pasteRecorder) SendKeyPress(key string, _ []string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.calls = append(h.calls, "press:"+key)
	return nil
}

func (h *pasteRecorder) typed() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.texts)
}

// keyPasteRecorder has no Unicode primitive, like the Linux handler: a paste
// is one key press per character.
type keyPasteRecorder struct {
	stubInputHandler
	inner *pasteRecorder
}

func (h *keyPasteRecorder) HandleEvent(ev InputEvent) error { return h.inner.HandleEvent(ev) }
func (h *keyPasteRecorder) SendKeyPress(key string, _ []string) error {
	return h.inner.TypeText(key)
}

// endDuringPaste holds Shift, starts a paste, ends the session while the first
// piece is being typed, and returns once everything has settled.
func endDuringPaste(t *testing.T, handler InputHandler, rec *pasteRecorder, text string) {
	t.Helper()
	si := NewSafeInput(handler, "paste-end")
	s := &Session{
		id:           "paste-end",
		done:         make(chan struct{}),
		isActive:     true,
		metrics:      newStreamMetrics(),
		inputHandler: si,
		capturer:     &fakeBackendCapturer{},
	}
	t.Cleanup(s.Stop)
	if err := si.HandleEvent(InputEvent{Type: "key_down", Key: "shift"}); err != nil {
		t.Fatal(err)
	}

	handled, stopped := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(handled)
		s.handleControlMessage([]byte(`{"type":"type_text","text":"` + text + `"}`))
	}()
	waitClosed(t, "the paste to start", rec.typing)
	go func() { defer close(stopped); s.Stop() }()
	waitClosed(t, "the session to be marked ended", s.done)
	close(rec.resume)
	waitClosed(t, "the paste to return", handled)
	waitClosed(t, "the session to end", stopped)
}

func wantReleased(t *testing.T, rec *pasteRecorder) {
	t.Helper()
	if calls := rec.snapshot(); !slices.Equal(calls, []string{"key_down:shift", "key_up:shift"}) {
		t.Errorf("events besides the text = %q, want the held key pressed and released and nothing else", calls)
	}
}

func TestSessionEndStopsAPasteBetweenLines(t *testing.T) {
	rec := newPasteRecorder()
	endDuringPaste(t, rec, rec, `one\ntwo\nthree`)
	if got := rec.typed(); !slices.Equal(got, []string{"one"}) {
		t.Errorf("typed %q, want only the piece that was under way", got)
	}
	wantReleased(t, rec)
}

// A long line is one call to the platform without a newline to stop at.
func TestSessionEndStopsAPasteInsideALongLine(t *testing.T) {
	rec := newPasteRecorder()
	text := strings.Repeat("x", 10*pastePieceUnits)
	endDuringPaste(t, rec, rec, text)
	if got := strings.Join(rec.typed(), ""); len(got) != pastePieceUnits {
		t.Errorf("typed %d characters after the end, want the %d under way", len(got), pastePieceUnits)
	}
	wantReleased(t, rec)
}

func TestSessionEndStopsAPasteTypedAsKeys(t *testing.T) {
	rec := newPasteRecorder()
	endDuringPaste(t, &keyPasteRecorder{inner: rec}, rec, "abcdef")
	if got := rec.typed(); !slices.Equal(got, []string{"a"}) {
		t.Errorf("pressed %q, want only the key that was under way", got)
	}
	wantReleased(t, rec)
}

// The pieces of a long line put together are the line, and no character is cut
// in two.
func TestLongPasteInALiveSessionIsComplete(t *testing.T) {
	rec := newPasteRecorder()
	close(rec.resume)
	line := strings.Repeat("x", pastePieceUnits-1) + "😀" + strings.Repeat("é😀z", 5*pastePieceUnits)
	done := make(chan struct{})
	if err := injectTextUntil(rec, line+"\n"+line, done); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(rec.typed(), ""); got != line+line {
		t.Errorf("typed %d bytes that differ from the %d pasted", len(got), 2*len(line))
	}
	for i, piece := range rec.typed() {
		if n := len(utf16.Encode([]rune(piece))); !utf8.ValidString(piece) || n > pastePieceUnits {
			t.Errorf("piece %d has %d units and valid UTF-8 = %v, want at most %d and true", i, n, utf8.ValidString(piece), pastePieceUnits)
		}
	}
	if calls := rec.snapshot(); !slices.Equal(calls, []string{"press:return"}) {
		t.Errorf("keys = %q, want one return", calls)
	}
}
