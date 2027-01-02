//go:build !windows && !darwin

package collectors

// enrichOSInfo is a no-op on these platforms; gopsutil already reports a clean,
// separated OS version and build there (see normalizeOSVersionBuild).
func enrichOSInfo(info *SystemInfo) {}
