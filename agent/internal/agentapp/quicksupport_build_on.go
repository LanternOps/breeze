//go:build quicksupport

package agentapp

// quickSupportOnlyBuild is true in the Windows Quick Support build
// (go build -tags quicksupport, #14466). See quickSupportOnlyRefusal.
const quickSupportOnlyBuild = true
