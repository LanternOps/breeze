//go:build !windows

package literalpath

import "os"

// Never reached: only Windows has a literal form.
func openLiteral(name, _ string) (*os.File, error) { return os.Open(name) }
