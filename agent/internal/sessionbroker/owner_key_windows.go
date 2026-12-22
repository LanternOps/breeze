//go:build windows

package sessionbroker

// platformOwnerKeySources: the Windows owner key needs no lookup beyond the
// session's kernel-verified SID and the broker's own account-name resolution.
func platformOwnerKeySources() ownerKeySources { return ownerKeySources{} }
