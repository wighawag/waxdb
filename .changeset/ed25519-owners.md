---
'@waxdb/server': minor
'@waxdb/client': minor
'waxdb': minor
---

**Breaking: the owner is an Ed25519 public key, not an ethereum address** (DECISIONS.md #21). secp256k1, EIP-191 and keccak leave the protocol.

- The `owner` is `ed25519-` followed by 64 lowercase hex characters, the raw 32-byte public key. It is lowercase everywhere: an uppercase owner in a URL is `invalid_owner` and is no longer lowercased. A `0x` address is `invalid_owner`.
- A signature is pure Ed25519 (RFC 8032, no prefix, no pre-hash) over the UTF-8 bytes of the message, sent as `0x` and 128 lowercase hex characters. The messages themselves are unchanged apart from the owner they carry.
- The server verifies with `delegated-identity/ed25519`, which refuses a signature whose `S` is not below the group order and an `A` or `R` that is non-canonical or of small order, so every verifier accepts the same signatures. Those answer `signature_mismatch`.
- `@waxdb/server` no longer depends on `@noble/curves` or `@noble/hashes` directly (they now arrive through `delegated-identity`, which uses them for its JS fallback), and no longer exports `keccak256`, `eip191Digest`, `recoverSigner` or `normaliseOwnerFromUrl`. It exports `parseOwner`, `ed25519Owner` and `messageBytes`, and `verifySignature` is now async.
- `@waxdb/client`: the signer is `{publicKey: Uint8Array, sign(message: Uint8Array)}`, an Ed25519 key the application supplies, in place of `signMessage(string)`. An ethers `Wallet` is no longer a signer. `client.owner()` is synchronous. `normaliseOwner` and `messageByteLength` are replaced by `isValidOwner`, `ownerFromPublicKey`, `messageBytes` and `signatureToHex`. Still no runtime dependencies.
- `vectors.json` is regenerated with an Ed25519 key. It pins the owner and the signatures, which are deterministic, and adds the refusals a server must answer.

Records written under the old format have `0x` owners and are unreachable rather than misread. Nothing migrates them: a client re-pushes under its new owner.
