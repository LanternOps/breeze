/** Orders two reported software versions for the software policies, token by token. Imports nothing. */
function compareVersionTokens(left: string, right: string): number {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);

  if (leftNumeric && rightNumeric) {
    const leftNum = Number.parseInt(left, 10);
    const rightNum = Number.parseInt(right, 10);
    if (leftNum > rightNum) return 1;
    if (leftNum < rightNum) return -1;
    return 0;
  }

  return left.localeCompare(right, undefined, {
    numeric: true,
    sensitivity: 'base',
  });
}

export function compareSoftwareVersions(leftVersion: string, rightVersion: string): number {
  const leftTokens = leftVersion.split(/[^0-9a-zA-Z]+/).filter((token) => token.length > 0);
  const rightTokens = rightVersion.split(/[^0-9a-zA-Z]+/).filter((token) => token.length > 0);
  const maxLength = Math.max(leftTokens.length, rightTokens.length);

  for (let index = 0; index < maxLength; index += 1) {
    const left = leftTokens[index] ?? '0';
    const right = rightTokens[index] ?? '0';
    const comparison = compareVersionTokens(left, right);
    if (comparison !== 0) return comparison;
  }

  return 0;
}
