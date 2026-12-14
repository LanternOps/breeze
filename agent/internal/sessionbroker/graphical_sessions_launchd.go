//go:build !windows

package sessionbroker

import (
	"errors"
	"os/exec"
)

// launchctlNoSuchDomain is the exit status of `launchctl print` for a domain
// launchd does not hold ("could not find domain").
const launchctlNoSuchDomain = 112

// guiSessionStateFromRun maps the result of `launchctl print gui/<uid>` to
// launchd's answer: exit 0 means it holds the domain, and exit 112 ("could
// not find domain") means it does not. Any other exit status is a failure
// that says nothing about the domain, and a launchctl that could not be
// started, was killed or ran out of time gives no answer either.
func guiSessionStateFromRun(err error, timedOut bool) GUISessionState {
	if timedOut {
		return GUISessionUnknown
	}
	if err == nil {
		return GUISessionPresent
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && exitErr.ExitCode() == launchctlNoSuchDomain {
		return GUISessionAbsent
	}
	return GUISessionUnknown
}
