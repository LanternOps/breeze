//go:build !windows && !linux && !(darwin && cgo)

package desktop

// CaptureSize is not known here: this build cannot capture.
func CaptureSize(int) (int, int, error) { return 0, 0, ErrNotSupported }

// PrimaryCaptureSize is not known here either.
func PrimaryCaptureSize() (int, int, error) { return 0, 0, ErrNotSupported }
