/** How a question names a network asset: its name and its address, or the one it has. */
export function assetNameWithAddress({ name, ipAddress }: { name: string; ipAddress: string | null }): string {
  return ipAddress && name !== ipAddress ? `${name} (${ipAddress})` : name;
}
