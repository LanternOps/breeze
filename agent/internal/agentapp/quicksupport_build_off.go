//go:build !quicksupport

package agentapp

// quickSupportOnlyBuild is false in every normal build. See
// quicksupport_build_on.go and quickSupportOnlyRefusal.
const quickSupportOnlyBuild = false
