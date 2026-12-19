// The class segment's value: 'all' or one of the row classes. Old links carry
// it as `deviceClass=`; the list reads that key (list/legacyHash.ts) and
// writes `class=` only.
export type DeviceClassFilter = 'all' | 'agent' | 'network' | 'manual';
