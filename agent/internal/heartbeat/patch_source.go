package heartbeat

import (
	"github.com/breeze-rmm/agent/internal/winupdate"
)

// applyWinUpdate is the seam to the (Windows-only) enforcement. A package var so
// tests can capture the resolved enforce bool on any platform — the dispatch +
// payload-parse path is where a key-name regression would silently disable the
// whole feature, so it must be unit-tested even though the registry I/O cannot
// run on the CI agent.
var applyWinUpdate = winupdate.Apply

// applyPatchSourceConfig handles the patch_source_settings block from the
// heartbeat config update. Its two settings do not depend on each other: a
// missing or malformed one changes nothing, and does not hold back the other.
func (h *Heartbeat) applyPatchSourceConfig(raw any) {
	m, ok := raw.(map[string]any)
	if !ok {
		log.Warn("ignoring invalid patch_source_settings payload: not an object")
		return
	}

	accept, acceptPresent := patchSourceBool(m, "autoAcceptLicenseTerms", "auto_accept_license_terms")
	if accept != nil && h.patchMgr != nil {
		h.patchMgr.SetAutoAcceptLicenseTerms(*accept)
	}

	enforce, enforcePresent := patchSourceBool(m, "exclusiveWindowsUpdate", "exclusive_windows_update")
	if enforce != nil {
		applyExclusiveWindowsUpdate(*enforce)
	}

	if !acceptPresent && !enforcePresent {
		log.Warn("patch_source_settings received without a known field")
	}
}

// patchSourceBool reads one setting, which the API may send in camelCase or
// snake_case. The value is nil when the key is missing or is not a boolean.
func patchSourceBool(m map[string]any, camel, snake string) (value *bool, present bool) {
	v, present := m[camel]
	if !present {
		v, present = m[snake]
	}
	if !present {
		return nil, false
	}
	b, ok := v.(bool)
	if !ok {
		log.Warn("ignoring a patch_source_settings field that is not a boolean", "field", camel)
		return nil, true
	}
	return &b, true
}

// applyExclusiveWindowsUpdate suppresses the native Windows Update
// automatic-install channel (#1872); false reverts any enforcement Breeze
// previously applied. No-op on non-Windows.
func applyExclusiveWindowsUpdate(enforce bool) {
	res, err := applyWinUpdate(enforce)
	if err != nil {
		log.Error("failed to apply Windows Update source enforcement",
			"enforce", enforce, "error", err.Error())
		return
	}
	if !res.Supported {
		log.Debug("Windows Update source enforcement not supported on this platform",
			"enforce", enforce)
		return
	}
	log.Info("applied Windows Update source enforcement",
		"enforce", enforce,
		"managed", res.Managed,
		"enforced", res.Enforced,
		"reverted", res.Reverted,
		"reason", res.Reason)
}
