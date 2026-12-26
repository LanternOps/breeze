package userhelper

import "github.com/breeze-rmm/agent/internal/ipc"

// wireDesktopAudioReports tells the service each time the sound of a desktop
// session goes on or off. The service draws the on-screen notice and keeps the
// audit trail from it.
func (c *Client) wireDesktopAudioReports(send func(id, msgType string, payload any) error) {
	c.desktopMgr.mgr.OnSessionAudio = func(sessionID string, audio ipc.SessionAudio) {
		notice := ipc.DesktopSessionAudioNotice{SessionID: sessionID, Audio: audio}
		if err := send("desk-audio-"+sessionID, ipc.TypeDesktopSessionAudio, notice); err != nil {
			log.Warn("failed to send the desktop sound state via IPC", "session", sessionID, "error", err)
		}
	}
}
