package helper

import "github.com/breeze-rmm/agent/internal/config"

func trustedAssistReceipt(path string) bool {
	return config.VerifyProgramDataPath(path) == nil
}
