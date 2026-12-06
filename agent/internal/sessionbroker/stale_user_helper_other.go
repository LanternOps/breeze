//go:build !linux

package sessionbroker

// StartStaleUserHelperRelaunch is Linux only (#13358): macOS and Windows
// restart their helpers through launchd and the update helper script.
func StartStaleUserHelperRelaunch(<-chan struct{}) {}
