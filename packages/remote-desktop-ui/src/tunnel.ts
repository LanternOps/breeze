import { parseClipboardPolicy } from './vncClipboard';
import type { ClipboardDirectionPolicy } from './clipboardChip';
import { formatViewerString, type ViewerStrings } from './strings/types';
import { ViewerTextError, serverTextOr, type ViewerText } from './strings/viewerText';

export interface TunnelAuth {
  apiUrl: string;
  accessToken: string;
}

export interface VncTunnelInfo {
  tunnelId: string;
  wsUrl: string;
  /**
   * The session's remote_access clipboard policy, when the API reports it with
   * the tunnel. The agent cannot filter the raw RFB stream, so the viewer
   * enforces it on VNC; absent means clipboard off (see lib/vncClipboard.ts).
   */
  clipboard?: ClipboardDirectionPolicy;
}

/** The API refused to create a tunnel or its ticket, with this HTTP status. */
export class TunnelRequestError extends ViewerTextError {
  constructor(text: string | ViewerText, readonly status: number) {
    super(text);
    this.name = 'TunnelRequestError';
  }
}

/**
 * Creates a VNC tunnel to the device and fetches a WS ticket in one call.
 * On ws-ticket failure, attempts to DELETE the dangling tunnel before throwing.
 */
export async function createVncTunnel(deviceId: string, auth: TunnelAuth): Promise<VncTunnelInfo> {
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${auth.accessToken}`,
  };

  const tunnelRes = await fetch(`${auth.apiUrl}/api/v1/tunnels`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ deviceId, type: 'vnc' }),
  });
  if (!tunnelRes.ok) {
    const err = await tunnelRes.json().catch(() => null) as { error?: string } | null;
    const { status } = tunnelRes;
    throw new TunnelRequestError(
      serverTextOr(err?.error, (s: ViewerStrings) => formatViewerString(s.tunnelCreateFailed, { status })), status,
    );
  }
  const tunnelBody = await tunnelRes.json() as { id: string };
  const tunnelId = tunnelBody.id;

  const ticketRes = await fetch(`${auth.apiUrl}/api/v1/tunnels/${tunnelId}/ws-ticket`, {
    method: 'POST',
    headers,
  });
  if (!ticketRes.ok) {
    await closeTunnel(tunnelId, auth);
    const { status } = ticketRes;
    throw new TunnelRequestError((s) => formatViewerString(s.tunnelTicketFailed, { status }), status);
  }
  const ticketBody = await ticketRes.json() as { ticket: string };
  const ticket = ticketBody.ticket;

  const wsProtocol = auth.apiUrl.startsWith('https') ? 'wss' : 'ws';
  const wsHost = auth.apiUrl.replace(/^https?:\/\//, '');
  const wsUrl = `${wsProtocol}://${wsHost}/api/v1/tunnel-ws/${tunnelId}/ws?ticket=${ticket}`;

  return { tunnelId, wsUrl, clipboard: parseClipboardPolicy(ticketBody) ?? parseClipboardPolicy(tunnelBody) };
}

/**
 * Re-establishes a VNC tunnel after a handshake the server refused (or a lost
 * connection).
 *
 * A tunnel ws-ticket is single use. Once a handshake has consumed it — even
 * one rejected before the HTTP 101 upgrade — the URL in the previous
 * `VncTunnelInfo` is dead and must never be replayed. Discarding the old
 * tunnel first and only then minting a fresh tunnel + ticket makes that
 * impossible to get wrong at the call site: the returned `wsUrl` is always
 * backed by a ticket that has never been presented.
 */
export async function retryVncTunnel(
  previousTunnelId: string | null,
  deviceId: string,
  auth: TunnelAuth,
): Promise<VncTunnelInfo> {
  if (previousTunnelId) {
    await closeTunnel(previousTunnelId, auth);
  }
  return createVncTunnel(deviceId, auth);
}

/**
 * Best-effort close. Swallows errors — callers invoke this from cleanup paths
 * where surfacing an error would just mask the real cleanup reason.
 */
export async function closeTunnel(tunnelId: string, auth: TunnelAuth): Promise<void> {
  try {
    await fetch(`${auth.apiUrl}/api/v1/tunnels/${tunnelId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${auth.accessToken}` },
    });
  } catch {
    // Intentionally swallowed
  }
}
