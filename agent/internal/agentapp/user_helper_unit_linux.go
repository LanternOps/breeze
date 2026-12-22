//go:build linux

package agentapp

import (
	"bytes"
	"errors"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/breeze-rmm/agent/service"
)

// The user helper unit lives under /etc/systemd/user because /usr is
// read-only on image-based distributions such as Bazzite and Silverblue
// (#13075). Enabling it for every user is the wants symlink that
// `systemctl --global enable` would create from the unit's WantedBy.
const (
	linuxUserUnitDst       = "/etc/systemd/user/breeze-agent-user.service"
	linuxUserUnitWants     = "/etc/systemd/user/graphical-session.target.wants/breeze-agent-user.service"
	linuxLegacyUserUnitDst = "/usr/lib/systemd/user/breeze-agent-user.service"
	linuxUserXDGAutostart  = "/etc/xdg/autostart/breeze-agent-user.desktop"
)

// linuxUserUnitPaths is everything an uninstall removes for the user helper.
var linuxUserUnitPaths = []string{linuxUserUnitWants, linuxUserUnitDst, linuxLegacyUserUnitDst}

// ensureLinuxUserHelperUnit installs the shipped user helper unit under root
// ("" in production), so the helper starts with each graphical session. It
// enables the unit only when it installs it for the first time; a stale unit
// is rewritten without touching the wants symlink, so an admin's disable
// survives unit updates. A host with the installer's XDG autostart entry
// already starts the helper and is left alone, since both would start it.
// Reports whether it wrote anything.
func ensureLinuxUserHelperUnit(root string) (bool, error) {
	if _, err := os.Stat(filepath.Join(root, linuxUserXDGAutostart)); err == nil {
		return false, nil
	}
	unit := filepath.Join(root, linuxUserUnitDst)
	cur, err := os.ReadFile(unit)
	if err == nil && bytes.Equal(cur, service.LinuxUserHelperUnit) {
		return false, nil
	}
	fresh := errors.Is(err, fs.ErrNotExist)
	if err := os.MkdirAll(filepath.Dir(unit), 0o755); err != nil {
		return false, err
	}
	if err := os.WriteFile(unit, service.LinuxUserHelperUnit, 0o644); err != nil {
		return false, err
	}
	if !fresh {
		return true, nil
	}
	wants := filepath.Join(root, linuxUserUnitWants)
	if err := os.MkdirAll(filepath.Dir(wants), 0o755); err != nil {
		return false, err
	}
	if err := os.Remove(wants); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return false, err
	}
	return true, os.Symlink("../"+filepath.Base(unit), wants)
}
