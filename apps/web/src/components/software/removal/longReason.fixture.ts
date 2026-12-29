/**
 * What a real Windows agent answered for an application without a silent
 * uninstaller (#14839): two package manager attempts, then its own conclusion.
 */
const attempt = (args: string) => String.raw`C:\Program Files\WindowsApps\Microsoft.DesktopAppInstaller_1.29.380.0_x64__8wekyb3d8bbwe\winget.exe [uninstall --name Lab Stuck Tool ${args} --accept-source-agreements --disable-interactivity]: exit status 0x8a150030 (Found Lab Stuck Tool [ARP\Machine\X64\LabStuckTool]`
  + '\r\nStarting package uninstall...\r\nUninstall failed with exit code: 1)';

export const LONG_NO_SILENT_UNINSTALLER_REASON =
  `failed to uninstall "Lab Stuck Tool" after 2 attempt(s): ${attempt('--version 1.0.0 --silent')}; ${attempt('--silent')}; `
  + String.raw`registry fallback: HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\LabStuckTool is not a Windows Installer entry and declares no QuietUninstallString; refusing to guess silent switches`;
