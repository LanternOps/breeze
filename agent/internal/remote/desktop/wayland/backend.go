package wayland

import "github.com/breeze-rmm/agent/internal/remote/desktop"

// New is the Wayland session backend. The Linux desktop helper registers it
// once, before it connects. The root agent never does.
func New() desktop.SessionBackend { return newBackend() }
