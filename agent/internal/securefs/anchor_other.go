//go:build !linux && !darwin && !windows

package securefs

import (
	"errors"
	"os"
)

func anchorDir(*os.Root) (string, func(), error) {
	return "", nil, errors.New("directory anchors are unsupported on this platform")
}

func pinDir(*os.Root) (func(), error) { return func() {}, nil }
