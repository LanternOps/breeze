// Package aptenv holds the environment and options every agent code path that
// mutates packages through apt-get or dpkg must use so the command can never
// stop at a prompt (#13263).
//
// The agent runs package operations as root with no terminal. A debconf
// question, a changed conffile, a needrestart dialog or an apt-listchanges
// pager would otherwise wait for input until the caller's timeout kills it,
// often leaving dpkg half-configured.
package aptenv

import "strconv"

// noninteractiveVars are appended to the inherited environment.
//
//   - DEBIAN_FRONTEND=noninteractive: debconf answers every question with its
//     default instead of opening a dialog.
//   - UCF_FORCE_CONFFOLD=1: ucf-managed config files (which ignore dpkg's
//     --force-conf* options) keep the admin's version.
//   - NEEDRESTART_MODE=l: needrestart (Ubuntu 22.04+) only lists services that
//     use stale libraries. It never prompts, and it never restarts services
//     itself: mode "a" could restart the agent's own unit in the middle of the
//     patch job, and an unannounced service restart is not what a patch job
//     promises. Restart and reboot decisions stay with the reboot flow.
//   - APT_LISTCHANGES_FRONTEND / APT_LISTBUGS_FRONTEND=none: neither tool may
//     page a changelog or ask whether to continue.
var noninteractiveVars = []string{
	"DEBIAN_FRONTEND=noninteractive",
	"UCF_FORCE_CONFFOLD=1",
	"NEEDRESTART_MODE=l",
	"APT_LISTCHANGES_FRONTEND=none",
	"APT_LISTBUGS_FRONTEND=none",
}

// NoninteractiveEnv returns a new slice: base followed by the variables that
// stop apt, dpkg and their hooks from prompting. base is not modified. A
// variable already in base (for example DEBIAN_FRONTEND=dialog) is overridden
// because os/exec keeps the last value of a duplicated key.
func NoninteractiveEnv(base []string) []string {
	env := make([]string, 0, len(base)+len(noninteractiveVars))
	env = append(env, base...)
	return append(env, noninteractiveVars...)
}

// ConffileOptions returns the apt-get options that make dpkg resolve a changed
// conffile without asking: take the package default when the admin never
// edited the file, otherwise keep the admin's version (the new one is written
// beside it as .dpkg-dist).
func ConffileOptions() []string {
	return []string{"-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold"}
}

// DpkgConffileFlags returns the same conffile policy as ConffileOptions, in
// the form dpkg itself takes on its command line.
func DpkgConffileFlags() []string {
	return []string{"--force-confdef", "--force-confold"}
}

// LockTimeoutOption returns the apt-get option that waits up to seconds for
// the dpkg frontend lock (held by unattended-upgrades or another apt run)
// instead of failing at once. apt releases before 1.9.11 ignore the key.
func LockTimeoutOption(seconds int) []string {
	return []string{"-o", "DPkg::Lock::Timeout=" + strconv.Itoa(seconds)}
}
