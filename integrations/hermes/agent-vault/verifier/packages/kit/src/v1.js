// v1 transactions (SIMD-0385). The encoder and decoder are the vault client's
// (packages/vault-client/src/v1.js), so every copy of the client, the desk's
// included, builds the same bytes. This file only names them for the kit's
// other files. Nothing here needs Node: the setup page carries an exact copy
// of this file, and its client.js points at the page's own vault client.

export { MAX_V1_ADDRESSES, MAX_V1_BYTES, decodeV1Message, encodeV1Message, splitV1Wire, v1Wire } from './client.js';
