/**
 * Every text of a remote session, in English (#12357). A host can replace any
 * of them (`RemoteDesktopHost.strings`).
 *
 * `{name}` is a placeholder that `formatViewerString` fills in. A text for one
 * and a text for many are two keys, `…One` and `…Other`.
 *
 * Not here: texts of the API and the agent, which are shown as they arrive,
 * log lines, and protocol names (WebRTC, VNC).
 */
export const en = {
  // ── Buttons and words used in several places ──
  cancel: 'Cancel',
  close: 'Close',
  dismiss: 'Dismiss',
  retry: 'Retry',
  setupGuide: 'Setup guide',
  unavailableInViewOnly: 'Unavailable in view-only mode',
  automatic: 'Automatic',
  shortcut: 'Ctrl+Alt+Shift+{key}',
  shortcutOnMac: '⌃⌥⌘{key}',

  // ── Toolbar: connection ──
  hostnamePending: 'Connecting…',
  hostnameUnknown: 'Unknown',
  switchTransport: 'Switch transport',
  webrtcUnsupportedHint: "WebRTC unavailable: this system's WebView has no WebRTC support",
  webrtcLoginWindowHint: 'WebRTC unavailable: device is at login window',
  switchToWebRTC: 'Switch to WebRTC',
  userLoggedIn: '{user} logged in — Switch to WebRTC',
  unknownUserLoggedIn: 'User logged in — Switch to WebRTC',
  fps: '{fps} FPS',
  reconnectingSeconds: 'Reconnecting… ({seconds}s)',

  // ── Toolbar: quality ──
  streamQuality: 'Stream quality',
  quality: 'Quality',
  maxBitrate: 'Max bitrate',
  maxBitrateMbps: '{value} Mbps',
  maxBitrateKbps: '{value} Kbps',
  jpegQuality: 'Quality',
  scale: 'Scale',
  fpsLimit: 'FPS limit',

  // ── Toolbar: displays and user sessions ──
  displayName: 'Display {number}',
  displayTitle: '{name} {width}x{height}',
  displayTitlePrimary: '{name} (Primary) {width}x{height}',
  session: 'Session',
  sessionName: 'Session {id}',
  sessionRdp: '{name} (RDP)',
  sessionDisconnected: '{name} - disconnected',

  // ── Toolbar: paste and keys ──
  pasteText: 'Paste Text',
  pasteTextTitle: 'Paste clipboard text as keystrokes ({shortcut})',
  pasting: 'Pasting {current}/{total}',
  cancelPaste: 'Cancel paste',
  sendKeys: 'Send Keys',
  sendKeysTitle: 'Send key combination',
  sasSent: 'Ctrl+Alt+Del sent',
  fullscreen: 'Fullscreen ({shortcut})',
  exitFullscreen: 'Exit fullscreen ({shortcut})',

  // The combinations of the "Send Keys" menu, and what each does.
  keysCtrlAltDel: 'Ctrl+Alt+Del',
  keysCtrlShiftEsc: 'Ctrl+Shift+Esc',
  keysAltTab: 'Alt+Tab',
  keysAltF4: 'Alt+F4',
  keysWinL: 'Win+L',
  keysWinR: 'Win+R',
  keysWinE: 'Win+E',
  keysWinD: 'Win+D',
  keysCmdOptEsc: 'Cmd+Opt+Esc',
  keysCmdTab: 'Cmd+Tab',
  keysCmdW: 'Cmd+W',
  keysCmdQ: 'Cmd+Q',
  keysCmdSpace: 'Cmd+Space',
  keysCmdShift3: 'Cmd+Shift+3',
  keysCtrlCmdQ: 'Ctrl+Cmd+Q',
  keysCmdOptD: 'Cmd+Opt+D',
  keysCtrlAltT: 'Ctrl+Alt+T',
  keysSuperL: 'Super+L',
  keysSuperE: 'Super+E',
  actionSecurityScreen: 'Security screen',
  actionTaskManager: 'Task Manager',
  actionSwitchWindows: 'Switch windows',
  actionCloseWindow: 'Close window',
  actionLockWorkstation: 'Lock workstation',
  actionRunDialog: 'Run dialog',
  actionFileExplorer: 'File Explorer',
  actionShowDesktop: 'Show desktop',
  actionForceQuit: 'Force Quit',
  actionSwitchApps: 'Switch apps',
  actionQuitApp: 'Quit app',
  actionSpotlight: 'Spotlight',
  actionScreenshot: 'Screenshot',
  actionLockScreen: 'Lock screen',
  actionToggleDock: 'Show/hide Dock',
  actionSystemMenu: 'System menu',
  actionTerminal: 'Terminal',
  actionFileManager: 'File manager',

  // ── Toolbar: keyboard mode ──
  keyboardMode: 'Keyboard mode',
  keyboardModeTitle: 'Keyboard mode: {mode}',
  keyboardModeText: 'Type what I see',
  keyboardModeTextDescription:
    'Types the characters your keyboard shows, whatever the remote layout. Supports IME and accents.',
  keyboardModePhysical: 'Physical keys',
  keyboardModePhysicalDescription:
    'Sends physical keys; the remote keyboard layout decides the characters. For games, VMs and raw-key apps.',
  physicalKeysNotConnected: 'Not connected',
  physicalKeysNotOnVnc: 'Keyboard mode does not apply to VNC sessions: VNC sends keys its own way.',
  physicalKeysNeedWebRTC: 'Physical keys needs a WebRTC session.',
  physicalKeysNeedNewerAgent:
    'The remote agent does not support physical key codes yet. Update the agent to use this mode.',

  // ── Toolbar: more options ──
  moreOptions: 'More options',
  sessionOptions: 'Session options',
  remoteAudio: 'Remote audio',
  remapCmdCtrl: 'Cmd↔Ctrl remap',
  releaseStuckKeys: 'Release stuck keys',
  releaseStuckKeysTitle: 'Use if a key or mouse button seems stuck down on the remote ({shortcut})',
  viewOnly: 'View only',
  viewOnlyTitle: 'Stop sending your keyboard and mouse to the remote',
  blockRemoteInput: 'Block remote input',
  blockRemoteInputPending: 'Block remote input…',
  blockRemoteInputTitle: 'Block the keyboard and mouse at the remote device while you work',
  blockRemoteInputUnsupported: 'The remote device does not support blocking local input',
  statsOverlay: 'Stats overlay',
  copyScreenshot: 'Copy screenshot',
  saveScreenshot: 'Save screenshot',
  scaling: 'Scaling',
  scalingFit: 'Fit to window',
  scalingActual: '100% (scroll)',
  remoteCursor: 'Remote cursor',
  remoteCursorNeedsWebRTC: 'Remote cursor overlay requires WebRTC',

  // ── Ending the session ──
  endSession: 'End session',
  endQuestionTitle: 'End the session now?',
  endQuestionText: 'A paste or a clipboard transfer is still running. It stops when the session ends.',
  endQuestionKeep: 'Keep the session',

  // ── Clipboard chip ──
  clipboard: 'Clipboard',
  clipboardOff: 'Clipboard off',
  clipboardCopyRemote: 'Copy remote clipboard',
  clipboardSendToRemote: 'Send clipboard to remote',
  clipboardCopyHere: 'Copy here',
  clipboardRemoteChanged: 'Remote clipboard changed',
  clipboardHeldTitle:
    'The remote clipboard changed while you were not using this session, so it was not copied to this computer. Click to copy it here.',
  clipboardHeldUnsupportedTitle:
    'The remote clipboard now holds something that cannot be copied to this computer (such as a file). Pasting on the remote pastes it; copy text or an image here to replace it.',
  clipboardRemoteToLocalOn: 'Remote → local: On',
  clipboardRemoteToLocalOff: 'Remote → local: Disabled by policy',
  clipboardLocalToRemoteOn: 'Local → remote: On',
  clipboardLocalToRemoteOff: 'Local → remote: Disabled by policy',
  clipboardCopied: 'Copied {size} from remote',
  clipboardSent: 'Sent {size} to remote',
  clipboardLastTextFromRemote: 'Last: {size} text from remote',
  clipboardLastTextToRemote: 'Last: {size} text to remote',
  clipboardLastImageFromRemote: 'Last: {size} image from remote',
  clipboardLastImageToRemote: 'Last: {size} image to remote',
  sizeBytes: '{value} B',
  sizeKilobytes: '{value} KB',
  sizeMegabytes: '{value} MB',
  clipboardVncNoPolicy: 'Clipboard off on VNC: the server did not report a clipboard policy for this session.',
  clipboardVncTextOnly: 'Text only on VNC.',
  clipboardChannelClosed: 'The clipboard channel is closed.',
  clipboardOlderAgent: 'The agent did not report clipboard status (older agent): text only, policy unknown.',
  clipboardNoChannel:
    'No clipboard channel: the clipboard is disabled by policy in both directions, or the agent does not support it.',
  clipboardNotOnWebSocket: 'The clipboard is not available over the WebSocket fallback.',

  // ── Notices: clipboard ──
  clipboardNotPasted: 'Nothing pasted — {detail}',
  clipboardNotSent: 'Clipboard not sent — {detail}',
  clipboardFailureTooLarge: 'your clipboard is larger than the remote accepts.',
  clipboardFailureSend: 'your clipboard could not be sent to the remote (the connection may have dropped).',
  clipboardFailureNotConfirmed: 'the remote did not confirm it received your clipboard.',
  clipboardFailureClosed: 'the clipboard connection closed before your clipboard arrived.',
  clipboardFailureDisabled: 'sending your clipboard to the remote is disabled by policy.',
  clipboardFailureUnreadable:
    "your clipboard is empty or holds something that can't be sent to the remote (such as a file). Copy text or an image and paste again.",
  clipboardFailureRefused:
    'the browser does not allow this page to read the clipboard. Allow it with the icon next to the address, then try again.',
  clipboardEmpty:
    "Nothing sent — your clipboard is empty or holds something that can't be sent to the remote (such as a file).",
  copyWaitsForUser: 'Nothing is copied until it is clear whose screen this is.',
  clipboardRemoteNotCopied: 'The remote clipboard could not be copied to this computer.',
  clipboardViewOnly: 'View only is on — nothing is sent to the remote.',

  // ── Notices: paste as keystrokes ──
  pasteNoInput:
    'Paste failed: the remote machine is not accepting input right now (it may be at the login window).',
  pasteIncomplete: 'Paste may be incomplete — the remote machine rejected part of the text.',
  pasteIncompleteReason: 'Paste may be incomplete — the remote machine rejected part of the text ({reason}).',
  pasteNotAccepted: 'Paste failed — the remote machine did not accept the text.',
  pasteNotSent: 'Paste failed — the text could not be sent to the remote machine.',
  pasteStopped: 'The paste stopped too early. Check the text, then paste again.',

  // ── Notices: input ──
  inputWaitsForPicture: 'Nothing is sent to the remote until the picture appears.',
  clickWaitsForPicture: 'One moment: the picture is changing. Click again.',
  inputWaitsForUser: 'Nothing is sent until it is clear whose screen this is.',
  monitorSwitchStalled: 'The picture did not change. Choose the monitor again.',
  keyHeldTooEarly: 'Not sent. Let go of all keys, then press them again.',
  textTypedTooEarly: 'Not sent. Type it again.',
  mouseButtonNotSent: 'This mouse button does not work on the remote.',
  keyNotSent: 'This key does not work on the remote.',
  inputRefused: 'Input is not arriving at the moment. Wait, then check what was typed.',
  inputLost: 'Some input did not arrive. Check what was typed.',
  sasFailed: 'Ctrl+Alt+Del did not work on the remote.',
  lockFailed: 'The remote could not be locked.',
  inputNotDelivered: 'Input not delivered — the connection to the remote is down.',
  clickTooLate: 'A click was too late and was not sent. Click again.',
  inputBackedUp: 'Input not delivered — the connection to the remote is backed up.',
  reliableInputClosed: 'Reliable input channel closed — using the standard input channel.',
  heldInputReleased: 'Held keys and mouse buttons were released on the remote.',
  typedTextNotDelivered: 'Typed text not delivered — the connection to the remote is down.',
  typedTextDropped: 'Typed text was not sent — the keyboard mode changed while you were composing.',
  keysReleased: 'Released the keys and mouse buttons this viewer was holding on the remote.',
  keysReleaseQueued: 'Releases queued: they are sent when the input channel reconnects.',
  keysReleaseRequested: 'Asked the remote to release every held key, mouse button and modifier.',
  keysReleasedLocally: 'Could not reach the remote; released the keys this viewer was holding.',
  blockInputFailed: 'The remote device could not change local input blocking.',
  blockInputNoAnswer:
    'The remote device did not respond to the block-input request; its block state is unknown. Toggle again to retry.',
  blockInputNotConnected: 'Block remote input is unavailable — the session is not connected.',
  blockInputNotSent: 'Block remote input could not be sent to the remote device.',

  // ── Warnings: each stays until it is closed ──
  warningDismiss: 'Dismiss this message',
  monitorGone: 'The screen you chose is not there any more. You see the first screen now.',
  monitorNotRestored: 'The screen you chose could not be shown again. Choose it in the bar above.',
  blockEnded:
    'The remote keyboard and mouse are not blocked any more, because this is a new connection. Block them again if you need it.',

  // ── Notices: fullscreen ──
  fullscreenExitShortcut: 'Press {shortcut} to exit fullscreen.',
  fullscreenExitButton: 'Exit fullscreen with the button in the toolbar.',

  // ── Notices: screenshot ──
  screenshotCopied: 'Screenshot copied to the clipboard.',
  screenshotSaved: 'Screenshot saved to {path}',
  screenshotNoPicture: 'Screenshot failed — there is no picture from the remote yet.',
  screenshotNotCopied: 'Screenshot could not be copied to the clipboard.',
  screenshotNotCopiedReason: 'Screenshot could not be copied to the clipboard: {reason}',
  screenshotNotSaved: 'Screenshot could not be saved.',
  screenshotNotSavedReason: 'Screenshot could not be saved: {reason}',

  // ── In the picture ──
  keyboardInputLabel: 'Keyboard input to the remote computer',
  viewOnlyIndicator: 'View only — your keyboard and mouse are not sent',
  webrtcUnsupportedNotice:
    'This system’s WebView has no WebRTC support, so the session is using a ' +
    'compatibility transport. Video quality is lower, and remote audio, ' +
    'multi-monitor switching, bitrate controls, Ctrl+Alt+Del and session ' +
    'switching are unavailable.',
  webrtcUnsupportedNoticeDismiss: 'Dismiss WebRTC compatibility notice',
  switchNoticeDismiss: 'Dismiss switch notice',
  statsTransport: 'Transport',
  statsRtt: 'RTT',
  statsRttValue: '{ms} ms',
  statsFps: 'FPS',
  statsBitrate: 'Bitrate',
  statsBitrateMbps: '{value} Mbps',
  statsBitrateKbps: '{value} kbps',
  statsLoss: 'Loss',
  statsCodec: 'Codec',

  // ── Password dialog ──
  loginTitleMac: 'macOS login required',
  loginTitleVnc: 'VNC password required',
  loginTextMac: 'Enter a macOS user account with Screen Sharing access.',
  loginTextVnc: 'Enter the VNC password configured in System Settings.',
  loginRejectedMac: 'The name or password was not accepted. Try again.',
  loginRejectedVnc: 'The password was not accepted. Try again.',
  loginUsername: 'macOS username',
  loginPasswordMac: 'macOS password',
  loginPasswordVnc: 'Password',
  loginSubmit: 'Connect',

  // ── Connecting, reconnecting, switching ──
  connecting: 'Connecting to remote desktop...',
  awaitingApproval: 'Waiting for the user on the remote device to allow the connection...',
  waitingFor: 'Waiting for {time}',
  reconnecting: 'Reconnecting...',
  reconnectingRemaining: 'Retrying connection ({seconds}s remaining)',
  reconnectingAttempt: 'Attempting to reconnect...',
  switchingSession: 'Switching to {name}...',
  switchingTransport: 'Switching to {transport}…',
  switchRefused: 'Could not switch to {transport}: {reason}',
  switchAlsoFailed: '{message} Switching to {transport} also failed: {reason}',
  switchFailed: 'Failed to switch to {name}: {reason}',
  switchRestored: 'Failed to switch to {name}. Restored previous session.',
  switchNotRestored: 'Failed to switch to {name} and could not restore previous session',
  // After a lost line the viewer asks for the same user again.
  userNotReconnected: 'Could not go back to {name}: {reason}',
  userAwayTitle: 'This may be another user',
  userMissing: 'The session of {name} is not there any more. Your keyboard and mouse are not sent.',
  userSilent: 'The remote computer does not say if this is still {name}. Your keyboard and mouse are not sent.',
  userUnknown: 'This is a new connection, and no user was chosen for it. Your keyboard and mouse are not sent.',
  userAwayChoose: 'Choose a user in the bar above, or continue with the picture you see.',
  userAwayOnly: 'Look at the picture first. Continue only if it is the right one.',
  userAwayContinue: 'Continue with this picture',

  // ── The state of the session, for a screen reader ──
  stateConnecting: 'Connecting to the remote computer.',
  stateAsking: 'The person at the remote computer is asked to allow the connection.',
  stateConnected: 'Connected to the remote computer.',
  stateReconnecting: 'The connection was lost. Trying to connect again.',
  stateSwitching: 'The connection is changing. One moment.',
  stateError: 'The connection failed. {message}',
  stateEnded: 'The session has ended. {message}',
  switchNoAnswer: 'The server did not answer in time.',
  switchNeedsDevice: 'deviceId required for VNC switch',
  switchToVncStatus: 'Downgrade to VNC failed ({status})',
  switchToWebRTCStatus: 'Upgrade to WebRTC failed ({status})',
  vncConnectFailed: 'VNC connect failed',
  webrtcConnectFailed: 'WebRTC connect failed',
  tunnelCreateFailed: 'Tunnel create failed ({status})',
  tunnelTicketFailed: 'Failed to get tunnel ws-ticket ({status})',

  // ── Cards ──
  errorTitle: 'Connection Error',
  sessionEndedTitle: 'Session ended',
  disconnectedTitle: 'Session Ended',
  disconnected: 'The remote desktop connection was closed',
  // What went wrong, and what to do now. Two keys: a text that ends without a
  // full stop gets one.
  retryOver: 'The session has ended. Start it again from the Breeze dashboard.',
  retryOverAfter: '{message} The session has ended. Start it again from the Breeze dashboard.',
  retryOverAfterUnfinished: '{message}. The session has ended. Start it again from the Breeze dashboard.',
  startAgain: 'Start the session again from the Breeze dashboard.',
  startAgainAfter: '{message} Start the session again from the Breeze dashboard.',
  startAgainAfterUnfinished: '{message}. Start the session again from the Breeze dashboard.',
  sessionEndedCard: '{reason} Relaunch it from the Breeze dashboard.',

  // ── Why the connection failed ──
  connectionFailed: 'Connection failed',
  connectCodeInvalid: 'Invalid or expired connection code',
  vncConnectCodeInvalid: 'Invalid or expired VNC connect code',
  vncStartFailed: 'Failed to start VNC session',
  reconnectFailed: 'The connection could not be restored within {seconds} seconds.',
  reconnectTimedOut:
    'The connection could not be restored within {seconds} seconds. Start the session again from the Breeze dashboard.',
  webrtcOnlyFailed: 'Could not connect to the remote device over WebRTC.',
  webrtcOnlyUnsupported: 'WebRTC is not available here, and this session cannot use another transport.',
  relayRequired: 'Remote desktop needs the TURN relay while this device is isolated',
  relayRejected:
    'Remote desktop needs the TURN relay while this device is isolated (relay configuration rejected: {reason})',
  agentStartFailed: 'Remote desktop failed to start on agent',
  consentDenied: 'The remote session was not approved on the device.',
  handshakeRejected: 'The connection was refused before it opened. Retry to reconnect.',
  webSocketAddressUnsupported: 'Unsupported API protocol for WebSocket: {protocol}',
  webSocketError: 'WebSocket connection error',
  remoteDesktopError: 'Remote desktop error',
  serviceModeNeedsWebRTC:
    'This device needs WebRTC for remote desktop (it runs as a service), and ' +
    'the WebSocket fallback is not available for it. Retry the connection.',
  serviceModeViewerUnsupported:
    'This device needs WebRTC for remote desktop (it runs as a service), but ' +
    'this viewer build does not support WebRTC. Connect from a viewer or ' +
    'browser that supports WebRTC instead.',
  vncRefused: 'The connection was refused before it opened.',
  vncLoginDropped: 'The connection closed while signing in to macOS. Check the name and password.',
  vncConnectionLost: 'Connection lost unexpectedly',
  vncAuthenticationFailed: 'Authentication failed: {reason}. Check your macOS username and password.',
  vncSecurityUnsupported: 'Security type not supported: {reason}',
  vncSecurityFailure: 'Security failure: {reason}',
  vncRefusedByRemote: 'connection refused by remote',

  // Each says what this viewer observed, then the likely cause. What the
  // device sent is not known: a trickled candidate can be lost (#9182).
  iceDeviceNetwork:
    'Remote desktop could not connect. This viewer received only local network addresses ' +
    "from the device, so this device's network is likely blocking the remote desktop " +
    'transport: the device probably could not reach the STUN server or the TURN relay. ' +
    'Check that the device can send outbound UDP, and TCP to the TURN relay, then retry.',
  iceViewerNetwork:
    'Remote desktop could not connect. This viewer received a non-local address from the ' +
    "device but gathered only local addresses itself, so this computer's network is likely " +
    'blocking the remote desktop transport: this computer probably could not reach the STUN ' +
    'server or the TURN relay. Check that this computer can send outbound UDP, and TCP to ' +
    'the TURN relay, then retry.',
  iceNoTurn:
    'Remote desktop could not connect. This viewer was given no TURN relay, and a direct ' +
    'connection between this computer and the device did not work, likely because of NAT or ' +
    'a firewall on one of the networks. Set up the TURN relay on the Breeze server ' +
    '(TURN_HOST and TURN_SECRET), then retry.',
  iceNoRelay:
    'Remote desktop could not connect. A direct connection did not work, and neither this ' +
    'computer nor the device got an address from the TURN relay. The relay is likely not ' +
    'running or not reachable: check that it is running and that TCP and UDP 3478 and its ' +
    'UDP relay port range are open to it, then retry.',
  iceNoPath:
    'Remote desktop could not connect. This viewer received non-local addresses from the ' +
    'device and gathered its own, but no connection between them worked. A firewall between ' +
    'the two networks is the likely cause. Retry, and check the firewalls on both networks ' +
    'if it fails again.',
  iceUnknown:
    'Remote desktop could not connect. No connection between this computer and the device ' +
    'worked, and this viewer could not read which network addresses were exchanged. A ' +
    'firewall is the likely cause. Check that both networks allow outbound UDP, and TCP to ' +
    'the TURN relay, then retry.',

  // ── Why the session ended ──
  sessionEnded: 'This remote session has ended.',
  endedAgentMoved: 'The connection to the device was interrupted and this session ended.',
  endedLeaseLost: 'Session ended: connection lost.',
  endedLostContact: 'The device lost contact with the Breeze server, so the session ended.',
  endedIdle: 'The session ended after a period of inactivity.',
  endedIdleMinutesOne: 'The session ended after {count} minute of inactivity.',
  endedIdleMinutesOther: 'The session ended after {count} minutes of inactivity.',
  endedMaxLength: 'The session reached its maximum length.',
  endedMaxLengthMinutesOne: 'The session reached its maximum length of {count} minute.',
  endedMaxLengthMinutesOther: 'The session reached its maximum length of {count} minutes.',
  endedMaxLengthHoursOne: 'The session reached its maximum length of {count} hour.',
  endedMaxLengthHoursOther: 'The session reached its maximum length of {count} hours.',
  endedVncClosed: 'The VNC connection closed, so the session ended.',
  endedVncLoginRejected: 'The macOS name or password was not accepted, so the session ended.',
  endedVncLoginDropped:
    'The connection closed while signing in to macOS, so the session ended. Check the name and password.',
  endedRevoked: 'Your access to this session was revoked.',
  endedFromDashboard: 'The session was ended from the Breeze dashboard.',
  endedPermissionsChanged: 'Your remote access permissions changed, so the session was ended.',
  endedMembershipRemoved: 'Your access to this organization was removed, so the session was ended.',
  endedSiteScopeLost: "You no longer have access to this device's site, so the session was ended.",
  endedUserInactive: 'Your Breeze account is no longer active, so the session was ended.',
  endedMfaRequired: 'Your account now requires multi-factor authentication, so the session was ended.',
  endedPolicyDenied: 'A remote access policy no longer allows this session, so it was ended.',
  endedOrgSuspended: 'This organization was suspended, so the session was ended.',
  endedPartnerSuspended: 'This account was suspended, so the session was ended.',
  endedReplaced: 'This session was opened in another tab.',
  endedSignedOut: 'You signed out, so the session ended.',
  endedVideoNotDecoded: "This browser isn't decoding the remote video, so the session ended.",
  endedVideoNotShown: "This browser isn't showing the remote video, so the session ended.",
  endedVideoStopped: 'The remote video stopped, so the session ended.',
} as const;
