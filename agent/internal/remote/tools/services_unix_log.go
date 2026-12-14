//go:build linux || darwin

package tools

import "github.com/breeze-rmm/agent/internal/logging"

// servicesLog is used by the systemd and launchd service listings.
var servicesLog = logging.L("services")
