package privilege

import "github.com/breeze-rmm/agent/internal/remote/tools"

// elevatedCommandTypes maps command types that require elevated (root/admin)
// privileges. Uses constants from tools package to prevent silent mismatch.
var elevatedCommandTypes = map[string]bool{
	tools.CmdExecuteContainment:       true,
	tools.CmdReleaseContainment:       true,
	tools.CmdTimeResync:               true,
	tools.CmdTimeSetTimezone:          true,
	tools.CmdTimeApplyPolicy:          true,
	tools.CmdSystemCleanupRun:         true,
	tools.CmdReboot:                   true,
	tools.CmdForceReboot:              true,
	tools.CmdOemUpdateRun:             true,
	tools.CmdOemUpdateRelease:         true,
	tools.CmdOemObserve:               true,
	tools.CmdShutdown:                 true,
	tools.CmdLock:                     true,
	tools.CmdStartService:             true,
	tools.CmdStopService:              true,
	tools.CmdRestartService:           true,
	tools.CmdInstallPatches:           true,
	tools.CmdVerifyPackages:           true,
	tools.CmdRepairPackage:            true,
	tools.CmdRollbackPatches:          true,
	tools.CmdRegistrySet:              true,
	tools.CmdRegistryDelete:           true,
	tools.CmdRegistryKeyCreate:        true,
	tools.CmdRegistryKeyDelete:        true,
	tools.CmdTaskEnable:               true,
	tools.CmdTaskDisable:              true,
	tools.CmdDownloadPatches:          true,
	tools.CmdScheduleReboot:           true,
	tools.CmdCancelReboot:             true,
	tools.CmdApplyAuditPolicyBaseline: true,
	tools.CmdEncryptFile:              true,
	tools.CmdSecureDeleteFile:         true,
	tools.CmdQuarantineFile:           true,
	tools.CmdEncryptionCollectKeys:    true,
	tools.CmdEncryptionRotateKey:      true,
	tools.CmdSelfUninstall:            true,
}

// RequiresElevation returns true if the command type needs root/admin privileges.
func RequiresElevation(cmdType string) bool {
	return elevatedCommandTypes[cmdType]
}
