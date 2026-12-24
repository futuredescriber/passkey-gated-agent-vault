// The network endpoint the owner chose in place of the release's (`PAGE_RPC`),
// kept at this page address and used by both pages. Only the owner sets it
// (under Details, or on the start screen); nothing in a link can. `storage`
// returns the page's storage, which a browser may refuse.

import { checkRpc } from './text.js';

const OWN_RPC = 'agent-vault:rpc';

export function ownRpc(storage) {
  try {
    const url = storage().getItem(OWN_RPC);
    return url === null ? null : checkRpc(url);
  } catch {
    return null;
  }
}

/** Keeps `url`, or with null goes back to the release's endpoint. */
export function setOwnRpc(storage, url) {
  try {
    if (url) storage().setItem(OWN_RPC, url);
    else storage().removeItem(OWN_RPC);
  } catch {
    // Storage refused: the release's endpoint stays in use.
  }
}
