//go:build (!windows && !linux && !darwin) || (windows && quicksupport)

package isolation

// NewPlatformIsolator returns this platform's isolator. No isolator exists
// for this OS, or this is the Windows Quick Support build, which leaves the
// Windows Filtering Platform backend out (#14466): capability 0, and every
// apply or release fails with ErrUnsupported.
func NewPlatformIsolator() Isolator { return unsupportedIsolator{} }

// NewPlatformScheduler returns this platform's recovery scheduler.
func NewPlatformScheduler(dataDir string) RecoveryScheduler {
	_ = dataDir
	return unsupportedScheduler{}
}
