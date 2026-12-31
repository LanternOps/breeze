package heartbeat

import (
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/tunnel"
	"github.com/breeze-rmm/agent/internal/websocket"
)

const (
	maxTunnelRelayFrameBytes  = 1_000_000
	maxTunnelRelayBase64Bytes = ((maxTunnelRelayFrameBytes + 2) / 3) * 4
)

// Seams so tests can check that the handlers connect to the address the
// destination check returned.
var (
	resolveTunnelDestination = tunnel.ResolveDestination
	openTunnelSession        = (*tunnel.Manager).OpenTunnel
	fetchTunnelHTTP          = tunnel.Fetch
)

// tunnelLogs limits the lines that would be written for each piece of a tunnel's
// data to one per tunnel and reason every 10 seconds.
var tunnelLogs logging.RepeatLimit

// noteTunnelSend logs a piece of tunnel data that could not be sent. One that
// was not sent because its tunnel was closed meanwhile is no failure.
func noteTunnelSend(tunnelID string, err error) {
	if err == nil || errors.Is(err, websocket.ErrTunnelClosed) {
		return
	}
	if write, held := tunnelLogs.Allow("send:" + tunnelID + ":" + err.Error()); write {
		log.Warn("failed to send tunnel data", "tunnelId", tunnelID, "error", err.Error(), "moreSinceLastReport", held)
	}
}

func init() {
	handlerRegistry[tools.CmdTunnelOpen] = handleTunnelOpen
	handlerRegistry[tools.CmdTunnelData] = handleTunnelData
	handlerRegistry[tools.CmdTunnelClose] = handleTunnelClose
	handlerRegistry[tools.CmdHttpRequest] = handleHttpRequest
}

func handleTunnelOpen(h *Heartbeat, cmd Command) tools.CommandResult {
	start := time.Now()

	tunnelID, _ := cmd.Payload["tunnelId"].(string)
	targetHost, _ := cmd.Payload["targetHost"].(string)
	targetPortF, _ := cmd.Payload["targetPort"].(float64)
	tunnelType, _ := cmd.Payload["tunnelType"].(string)
	targetPort := int(targetPortF)

	if tunnelID == "" || targetHost == "" || targetPort == 0 {
		return tools.CommandResult{
			Status:     "failed",
			Error:      "missing tunnelId, targetHost, or targetPort",
			DurationMs: time.Since(start).Milliseconds(),
		}
	}

	if tunnelType == "" {
		tunnelType = "proxy"
	}

	isVNC := tunnelType == "vnc"

	// Defense-in-depth: every address the target resolves to must pass the
	// hardcoded deny list and the allowlist rules sent in the payload. The
	// only exception is the local VNC endpoint (127.0.0.1:5900); a "vnc" type
	// does not relax the checks for any other destination. Empty rules = deny.
	rules := parseTunnelAllowlistRules(cmd.Payload["allowlistRules"])
	dialHost, err := resolveTunnelDestination(targetHost, targetPort, isVNC, rules)
	if err != nil {
		return tools.CommandResult{
			Status:     "failed",
			Error:      err.Error(),
			DurationMs: time.Since(start).Milliseconds(),
		}
	}

	// For VNC on macOS, ensure Screen Sharing is running.
	// On non-darwin, IsScreenSharingRunning() returns false and
	// EnableScreenSharing() is a no-op, so skip the policy gate.
	if isVNC && targetHost == "127.0.0.1" && targetPort == 5900 && tunnel.IsScreenSharingSupported() {
		managedByPolicy := h.tunnelMgr != nil && h.tunnelMgr.IsManagedByPolicy()
		running := tunnel.IsScreenSharingRunning()

		if !running && !managedByPolicy {
			return tools.CommandResult{
				Status:     "failed",
				Error:      "Screen Sharing is disabled on this device. Enable 'VNC Relay (macOS)' in Config Policy, or enable Screen Sharing manually in System Settings > General > Sharing.",
				DurationMs: time.Since(start).Milliseconds(),
			}
		}
		if managedByPolicy && !running {
			if err := tunnel.EnableScreenSharing(); err != nil {
				return tools.CommandResult{
					Status:     "failed",
					Error:      fmt.Sprintf("failed to enable VNC screen sharing: %s", err.Error()),
					DurationMs: time.Since(start).Milliseconds(),
				}
			}
			// We flipped it on — remember so we can turn it off on tunnel close.
			if h.tunnelMgr != nil {
				h.tunnelMgr.SetScreenSharingSelfEnabled(true)
			}
		}
	}

	if h.tunnelMgr == nil {
		return tools.CommandResult{
			Status:     "failed",
			Error:      "tunnel manager not initialized",
			DurationMs: time.Since(start).Milliseconds(),
		}
	}

	// Wire onData to send binary frames back through WebSocket.
	onData := func(tid string, data []byte, closed <-chan struct{}) {
		if h.wsClient != nil {
			noteTunnelSend(tid, h.wsClient.SendTunnelData(tid, data, closed))
		}
	}

	// Wire onClose to notify the API via a command_result with tun-closed- prefix.
	onClose := func(tid string, closeErr error) {
		if h.wsClient == nil {
			return
		}
		errMsg := ""
		if closeErr != nil {
			errMsg = closeErr.Error()
		}
		if err := h.wsClient.SendResult(websocket.CommandResult{
			Type:      "command_result",
			CommandID: websocket.TunnelClosedPrefix + tid,
			Status:    "completed",
			Error:     errMsg,
		}); err != nil {
			log.Error("failed to send tunnel close notification", "tunnelId", tid, "error", err.Error())
		}
	}

	if err := openTunnelSession(h.tunnelMgr, tunnelID, dialHost, targetPort, tunnelType, onData, onClose); err != nil {
		return tools.CommandResult{
			Status:     "failed",
			Error:      err.Error(),
			DurationMs: time.Since(start).Milliseconds(),
		}
	}

	return tools.NewSuccessResult(map[string]any{
		"tunnelId": tunnelID,
		"target":   fmt.Sprintf("%s:%d", targetHost, targetPort),
		"type":     tunnelType,
	}, time.Since(start).Milliseconds())
}

// parseTunnelAllowlistRules parses the destination rules sent by the API. A
// rule that does not parse permits nothing, so it is logged and skipped.
func parseTunnelAllowlistRules(raw any) []tunnel.AllowlistRule {
	rawRules, ok := raw.([]interface{})
	if !ok {
		return nil
	}
	rules := make([]tunnel.AllowlistRule, 0, len(rawRules))
	for _, r := range rawRules {
		pattern, ok := r.(string)
		if !ok {
			continue
		}
		rule, err := tunnel.ParseAllowlistRule(pattern)
		if err != nil {
			log.Warn("invalid allowlist rule from API", "pattern", pattern, "error", err.Error())
			continue
		}
		rules = append(rules, rule)
	}
	return rules
}

func handleTunnelData(h *Heartbeat, cmd Command) tools.CommandResult {
	tunnelID, _ := cmd.Payload["tunnelId"].(string)
	dataB64, _ := cmd.Payload["data"].(string)

	if tunnelID == "" || dataB64 == "" {
		return tools.CommandResult{Status: "failed", Error: "missing tunnelId or data"}
	}

	if len(dataB64) > maxTunnelRelayBase64Bytes {
		return tools.CommandResult{Status: "failed", Error: "tunnel data exceeds encoded frame limit"}
	}

	if strings.ContainsAny(dataB64, "\r\n\t ") {
		return tools.CommandResult{Status: "failed", Error: "invalid base64 data: whitespace not permitted"}
	}

	data, err := base64.StdEncoding.Strict().DecodeString(dataB64)
	if err != nil {
		return tools.CommandResult{Status: "failed", Error: "invalid base64 data: " + err.Error()}
	}

	if len(data) > maxTunnelRelayFrameBytes {
		return tools.CommandResult{Status: "failed", Error: "tunnel data exceeds decoded frame limit"}
	}

	if h.tunnelMgr == nil {
		return tools.CommandResult{Status: "failed", Error: "tunnel manager not initialized"}
	}

	if err := h.tunnelMgr.WriteTunnel(tunnelID, data); err != nil {
		return tools.CommandResult{Status: "failed", Error: err.Error()}
	}

	return tools.CommandResult{Status: "completed"}
}

func handleTunnelClose(h *Heartbeat, cmd Command) tools.CommandResult {
	start := time.Now()

	tunnelID, _ := cmd.Payload["tunnelId"].(string)
	if tunnelID == "" {
		return tools.CommandResult{
			Status:     "failed",
			Error:      "missing tunnelId",
			DurationMs: time.Since(start).Milliseconds(),
		}
	}

	if h.tunnelMgr != nil {
		wasVNC := h.tunnelMgr.GetTunnelType(tunnelID) == "vnc"
		h.tunnelMgr.CloseTunnel(tunnelID)
		if wasVNC {
			h.tunnelMgr.DisableScreenSharingIfIdle("tunnel close")
		}
	}

	return tools.NewSuccessResult(map[string]any{
		"tunnelId": tunnelID,
		"closed":   true,
	}, time.Since(start).Milliseconds())
}
