//go:build !windows

package desktop

// NewAudioCapturer returns nil on non-Windows platforms (audio capture not supported).
func NewAudioCapturer() AudioCapturer {
	return nil
}

// audioCaptureSupported reports whether NewAudioCapturer can capture here.
func audioCaptureSupported() bool { return false }
