//go:build windows

package hwhealth

import (
	"context"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/hosttool"
)

// systemPowerShell is part of Windows and is started by its full path, so
// PATH has no say in it and it needs no holdTool check.
var systemPowerShell = hosttool.SystemTool(`WindowsPowerShell\v1.0\powershell.exe`)

// runPowerShell runs a static script through the bounded runner with UTF-8
// output. Only Windows sources call it.
func runPowerShell(ctx context.Context, timeout time.Duration, script string) (execResult, error) {
	return runProgram(ctx, timeout, heldProgram{path: systemPowerShell}, "-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;"+script)
}
