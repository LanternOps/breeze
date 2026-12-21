//go:build !cmdstore_faults

package cmdstore

// fault does nothing in a normal build; see fault.go.
func fault(point, path string) error { return nil }
