package heartbeat

import "github.com/breeze-rmm/agent/internal/config"

// userHelperBrokerReason reports why this agent hosts the user-helper IPC
// broker, or "" when it does not. A Linux daemon running as root always hosts
// it: systemd never marks it a service and a desktop host is not headless, so
// without this a Linux desktop had no socket for a user helper and every
// runAs=user script failed (#13075).
func userHelperBrokerReason(goos string, cfg *config.Config, euid int) string {
	switch {
	case cfg.IsService:
		return "system-service"
	case cfg.IsHeadless:
		return "headless-daemon"
	case cfg.UserHelperEnabled:
		return "config"
	case goos == "linux" && euid == 0 && !cfg.SupportMode:
		return "linux-root-daemon"
	}
	return ""
}
