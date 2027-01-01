package agentapp

import "strings"

// supportDownloadPrefix is the start of every Quick Support download name
// (breeze-support-<CODE>-<host>.exe, see supportFilenameRe). Matched without
// regard to case, like the rest of the filename.
const supportDownloadPrefix = "breeze-support"

// isSupportInvocation reports whether argv starts a Quick Support session:
// either the binary carries the download name (it was double-clicked, and Main
// dispatches it to `support` by basename), or the first argument is the
// `support` subcommand itself.
func isSupportInvocation(args []string) bool {
	if len(args) == 0 {
		return false
	}
	if strings.HasPrefix(strings.ToLower(supportBase(args[0])), supportDownloadPrefix) {
		return true
	}
	return len(args) >= 2 && args[1] == "support"
}

// quickSupportOnlyRefusal returns the message the Quick Support build prints
// before exiting when it is started any way other than a support session, or
// "" when the invocation may proceed. supportOnly is quickSupportOnlyBuild;
// a normal build never refuses.
//
// The Quick Support build leaves out network isolation and management posture
// detection (#14466), so it must not run as an installed agent, a helper or
// any other role that expects them.
func quickSupportOnlyRefusal(supportOnly bool, args []string) string {
	if !supportOnly || isSupportInvocation(args) {
		return ""
	}
	return "This is a Breeze Quick Support client. It only runs a one-time support session " +
		"and cannot be used as an installed agent.\n" +
		"Run the file your technician's link downloaded (breeze-support-<code>-<server>.exe), " +
		"or start it with: support --code <code> --server <url>"
}
