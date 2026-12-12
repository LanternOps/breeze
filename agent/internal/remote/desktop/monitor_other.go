//go:build !windows && !linux && !(darwin && cgo)

package desktop

// ListMonitors is a stub for platforms without display enumeration.
func ListMonitors() ([]MonitorInfo, error) {
	return append([]MonitorInfo(nil), defaultMonitors...), nil
}
