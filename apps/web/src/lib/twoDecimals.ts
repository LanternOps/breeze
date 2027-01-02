/** True when a number has at most two decimals, which is what an amount or a quantity on a billing document can hold. */
export function hasAtMostTwoDecimals(value: number): boolean {
  return Number(value.toFixed(2)) === value;
}
