package patching

import (
	"strings"
	"testing"
	"unicode/utf8"
)

// A message is cut by its length in bytes. The cut must not leave a part of a
// character, which would arrive as a replacement character.
func TestCutTextHasOnlyWholeCharacters(t *testing.T) {
	for shift := range 4 {
		text := strings.Repeat("x", shift) + strings.Repeat("ü€😀", patchOutputLimit)
		for name, got := range map[string]string{
			"output":      truncatePatchOutput([]byte(text)),
			"tail":        tailPatchText(text, patchDescriptionLimit),
			"description": truncatePatchDescription(text),
			"field":       truncatePatchField(text),
		} {
			if !utf8.ValidString(got) {
				t.Errorf("%s, shift %d: %q has a part of a character", name, shift, got)
			}
		}
	}
}
