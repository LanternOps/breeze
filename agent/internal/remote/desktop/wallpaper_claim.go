package desktop

import "sync"

// wallpaperSuppressor is the part of WallpaperManager a session uses.
type wallpaperSuppressor interface {
	Suppress() error
	Restore() error
}

// wallpaperClaim is one session's hold on the suppressed wallpaper. Suppression
// is reference-counted across sessions, so a session may restore only what it
// suppressed: one that left the wallpaper alone (policy, or a failed suppress)
// must not release another session's hold. The zero value holds nothing.
type wallpaperClaim struct {
	mu       sync.Mutex
	held     bool
	released bool
}

// acquire suppresses the wallpaper unless keep is set or the session has
// already released its claim.
func (c *wallpaperClaim) acquire(keep bool, manager func() wallpaperSuppressor) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if keep || c.held || c.released {
		return nil
	}
	if err := manager().Suppress(); err != nil {
		return err
	}
	c.held = true
	return nil
}

// release restores the wallpaper if this claim suppressed it. Idempotent.
func (c *wallpaperClaim) release(manager func() wallpaperSuppressor) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.released = true
	if !c.held {
		return nil
	}
	c.held = false
	return manager().Restore()
}

func sessionWallpaperManager() wallpaperSuppressor { return GetWallpaperManager() }
