/**
 * The address of the contract page points at its signed agreements. Their list
 * keeps its order, search and page behind the anchor (`#signed-agreements&agreements.sort=…`).
 */
export const isSignedAgreementsAnchor = (hash: string): boolean =>
  hash.replace(/^#/, '').split('&')[0] === 'signed-agreements';
