//go:build !windows && !darwin && !linux

package sessionbroker

// platformOwnerKeySources: no owner key on other platforms.
func platformOwnerKeySources() ownerKeySources { return ownerKeySources{} }
