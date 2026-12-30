package desktop

// AudioCapturer captures system audio for streaming to the viewer.
type AudioCapturer interface {
	// Start begins capturing audio. Calls callback with μ-law encoded
	// 8kHz mono frames (160 bytes = 20ms at 8000Hz), and ended once when a
	// capture that was started ends without Stop. ended must not call Stop.
	// When it fails, everything it opened is released.
	Start(callback func([]byte), ended func()) error
	// Stop stops the audio capture and waits until its device is released.
	Stop()
}
