import type { LocalClipboardIO } from './clipboardSync';
import type { EndedReason, MediaFailure, RemoteDesktopHost } from './host';

/**
 * Whether the component must end the session itself on every way out. A host
 * that passes one of the lifecycle hooks lives in a page that outlives the
 * session, so nothing else would release input, stop the media or send End.
 * The native viewer passes none: its window close does all that (#12129).
 */
export function componentOwnsTeardown(host: RemoteDesktopHost): boolean {
  return host.lifecycle !== undefined || host.media !== undefined;
}

/**
 * The local clipboard, for as long as `isLive()`. A copy or paste still being
 * processed when the session ends neither reads nor writes it afterwards.
 */
export function clipboardWhile(isLive: () => boolean, io: LocalClipboardIO): LocalClipboardIO {
  const write = async (send: () => Promise<void>) => {
    if (!isLive()) throw new Error('the session has ended');
    await send();
  };
  return {
    readText: async () => (isLive() ? io.readText() : null),
    readImagePng: async () => (isLive() ? io.readImagePng() : null),
    writeText: (text) => write(() => io.writeText(text)),
    writeImage: (bytes, format) => write(() => io.writeImage(bytes, format)),
  };
}

/** Stops what a media element plays and detaches it. */
export function stopMedia(element: HTMLMediaElement | null | undefined): void {
  if (!element) return;
  const stream = element.srcObject as MediaStream | null | undefined;
  stream?.getTracks().forEach((track) => track.stop());
  element.srcObject = null;
}

const MEDIA_ENDED_TEXT: Record<MediaFailure, string> = {
  decode: "This browser isn't decoding the remote video, so the session ended.",
  present: "This browser isn't showing the remote video, so the session ended.",
  stall: 'The remote video stopped, so the session ended.',
};

export function endedText(reason: EndedReason): string {
  switch (reason.kind) {
    case 'replaced':
      return 'This session was opened in another tab.';
    case 'signed-out':
      return 'You signed out, so the session ended.';
    case 'media':
      return MEDIA_ENDED_TEXT[reason.detail];
  }
}
