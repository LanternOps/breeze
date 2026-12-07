//go:build darwin

package sessionbroker

import (
	"context"
	"fmt"

	"github.com/breeze-rmm/agent/internal/procspawn"
)

// dsclPath is the system dscl(1), which reads the local directory node.
const dsclPath = "/usr/bin/dscl"

func platformOwnerKeySources() ownerKeySources {
	return ownerKeySources{dsclReadGeneratedUID: dsclReadGeneratedUID}
}

// dsclReadGeneratedUID runs `dscl . -read /Users/<name> GeneratedUID UniqueID`. The
// name was resolved by the broker from the kernel-reported uid and is checked
// before being used as a record path component, so it cannot carry a path or an option.
func dsclReadGeneratedUID(username string) (string, error) {
	if !validAccountName(username) {
		return "", fmt.Errorf("%w: invalid account name", errAccountNotFound)
	}
	ctx, cancel := context.WithTimeout(context.Background(), accountLookupTimeout)
	defer cancel()
	out, err := procspawn.CommandContext(ctx, dsclPath, ".", "-read", "/Users/"+username, "GeneratedUID", "UniqueID").Output()
	if err != nil {
		if ctx.Err() != nil {
			return "", fmt.Errorf("%w: dscl: %v", errAccountDirectoryUnavailable, err)
		}
		return "", fmt.Errorf("dscl: %w", err)
	}
	return string(out), nil
}
