# waxdb

## 0.3.0

### Minor Changes

- 3409fb3: **Breaking: the owner is an Ed25519 public key, not an ethereum address** (DECISIONS.md #21). secp256k1, EIP-191 and keccak leave the protocol.

  - The `owner` is `ed25519-` followed by 64 lowercase hex characters, the raw 32-byte public key. It is lowercase everywhere: an uppercase owner in a URL is `invalid_owner` and is no longer lowercased. A `0x` address is `invalid_owner`.
  - A signature is pure Ed25519 (RFC 8032, no prefix, no pre-hash) over the UTF-8 bytes of the message, sent as `0x` and 128 lowercase hex characters. The messages themselves are unchanged apart from the owner they carry.
  - The server verifies with `delegated-identity/ed25519`, which refuses a signature whose `S` is not below the group order and an `A` or `R` that is non-canonical or of small order, so every verifier accepts the same signatures. Those answer `signature_mismatch`.
  - `@waxdb/server` no longer depends on `@noble/curves` or `@noble/hashes` directly (they now arrive through `delegated-identity`, which uses them for its JS fallback), and no longer exports `keccak256`, `eip191Digest`, `recoverSigner` or `normaliseOwnerFromUrl`. It exports `parseOwner`, `ed25519Owner` and `messageBytes`, and `verifySignature` is now async.
  - `@waxdb/client`: the signer is `{publicKey: Uint8Array, sign(message: Uint8Array)}`, an Ed25519 key the application supplies, in place of `signMessage(string)`. An ethers `Wallet` is no longer a signer. `client.owner()` is synchronous. `normaliseOwner` and `messageByteLength` are replaced by `isValidOwner`, `ownerFromPublicKey`, `messageBytes` and `signatureToHex`. Still no runtime dependencies.
  - `vectors.json` is regenerated with an Ed25519 key. It pins the owner and the signatures, which are deterministic, and adds the refusals a server must answer.

  Records written under the old format have `0x` owners and are unreachable rather than misread. Nothing migrates them: a client re-pushes under its new owner.

### Patch Changes

- Updated dependencies [3409fb3]
  - @waxdb/server@0.2.0

## 0.2.0

### Minor Changes

- 6112489: First working release: the waxdb protocol, implemented and verified.

  `@waxdb/server` implements SPEC.md in full and holds no platform API, so the
  same contract suite runs in-process, on real workerd, and on both Node
  backends. The write path validates, hashes, **verifies the signature, and only
  then consults storage**, because doing it in any other order lets the
  difference between `signature_mismatch` and `counter_not_increasing` tell an
  unauthenticated prober whether a record exists. Reads are authenticated by
  default, and every failure of a read token answers exactly what absence
  answers.

  `@waxdb/client` is new, and **MIT** rather than AGPL, so an application can
  embed it. It carries its own implementation of the wire format instead of
  importing the server's, which the licence requires and which correctness
  wanted anyway: two independent implementations held to `vectors.json` cannot
  drift silently.

  `waxdb` (the CLI) drops polystore for two purpose-built backends. `--db` is now
  a **directory**, not a JSON file: each record is its payload as an ordinary
  file plus a small JSON sidecar, so reads stream and a write touches one record
  rather than rewriting the store.

  Two protocol details worth knowing if you are writing a client:

  - The payload hash on the `Data:` line is **SHA-256**, not keccak. keccak stays
    for the EIP-191 message digest only. It is 35x faster in a Worker and it is
    what makes a 10 MiB write fit inside the free plan's CPU budget.
  - The `namespace` limit is **255 bytes**, not 256, because that is `NAME_MAX`
    and a namespace is one path component in a file-backed store.

### Patch Changes

- Updated dependencies [6112489]
  - @waxdb/server@0.1.0
