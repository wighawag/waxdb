# TODO

Ordered. [SPEC.md](SPEC.md) is the target, [DECISIONS.md](DECISIONS.md) is why.

## Next

- [ ] **Deploy decision 21.** The code on `main` does Ed25519 owners, and the packages are published from it through the normal changesets flow ([PUBLISHING.md](PUBLISHING.md)), but `waxdb.rim.workers.dev` still runs the secp256k1 build, so the live service and this repository disagree until this is done. By hand, in this order:
  - clear the `waxdb` KV namespace, or start a fresh one. Its records are conformance leftovers with `0x` owners, which are now `invalid_owner`: unreachable rather than misread, so this is tidiness and not a safety step
  - `wrangler versions upload`, point `LIVE_URL` at the preview URL and run `pnpm test:live` before taking traffic (see the item on the live suite below). The suite now also replays the refusals in `vectors.json` against real KV
  - `pnpm run deploy`
  - do not touch `secp256k1-kv-db`. It is a separate worker with its own namespace and it is not affected

- [ ] **Move the consumers over.** `synqable`'s adapter (`sync/adapters/secp256k1-db`) speaks the old JSON-RPC protocol and needs a waxdb sibling. `@waxdb/client` is the replacement. Since decision 21 its signer is an Ed25519 key, so the consumer derives one for waxdb alone (SPEC.md, Keys) instead of handing over its `Secp256k1Signer`.

- [ ] **Compression in the consumer.** `jolly-roger`'s serializer is plain `JSON.stringify`; `stratagems` compresses before encrypting. The new consumer should do the same, and it matters more than any server-side limit (DECISIONS.md #13).

- [ ] **Run the live conformance suite before each deploy**, not only after. `wrangler versions upload` gives a preview URL to point `LIVE_URL` at without taking traffic. This is the only harness that runs against real KV, and it is what caught DECISIONS.md #19 after 163 local worker assertions passed against a simulator. It writes, and it spends a few hundred KV writes, so not against a free-tier deployment that matters.

## Open questions, not yet worth acting on

- **Should miniflare's KV be made to lie less?** Its local KV is immediately consistent where the real one is not, which is what let the `list`/`get` divergence through a fully green local suite. An adapter-level test that injects propagation delay would catch that class locally, at the cost of a fake whose fidelity is itself unverifiable. The live suite catches it for real, so this is a question of how early rather than whether.

- **`Expected` is best-effort and always will be on KV.** Real compare-and-swap means leaving Cloudflare KV, which was chosen for its price (DECISIONS.md #8). Revisit only if silent clobbering shows up in practice rather than in theory.

## Known gaps, deliberate

- **The counter rule is only as strong as the store's consistency.** The check is a read then a write with no atomicity between them, so it enforces "greater than what this server could see". Bounded, and decision 2 makes the next sync correct it (SPEC.md, Counter rules).
- **No rate limiting or quotas** beyond the platform's own. `rate_limited` surfaces KV's one-write-per-second-per-key, nothing more.
- **`Storage.delete` is never called by the protocol.** A `DELETE` writes a tombstone. The method exists for operators and platform teardown.
- **A deployment is all-authenticated or all-open.** Mixing would need the choice inside the signed message, and there is no cheap way to add a line later (DECISIONS.md #6, #16).

## Done

- [x] **Settle the payload hash.** Measured on real workerd (`bench/`): SHA-256 is 35x faster than the fastest installable keccak, and it is what makes a 10 MiB write fit inside the free plan's 10 ms budget. DECISIONS.md #17.
- [x] **Implement the protocol.** Storage seam, both adapters, handler. Signature verified before storage is consulted; read failures indistinguishable from absence.
- [x] **Replace polystore** with a `Map` backend and a directory backend (DECISIONS.md #14). `--db` is a directory now.
- [x] **The contract suite**, one `runContractTests(harness)` across the in-process server, real workerd, both Node backends and a live deployment, each in both read modes, plus `vectors.json` and a CLI restart smoke test.
- [x] **Drop `?since`** and the retracted claim that justified it (DECISIONS.md #18).
- [x] **Create the KV namespaces** and deploy. Live at `waxdb.rim.workers.dev`.
- [x] **Fix `head` on Cloudflare.** It was answered from `kv.list`, which lags `kv.get` by ~30 s on real KV, leaving the counter rule unenforced for that window. Verified fixed in production (DECISIONS.md #19).
- [x] **Bump the worker test toolchain.** `@cloudflare/vitest-pool-workers` 0.22 and vitest 4, so the local worker tests run a workerd that supports the deployed compatibility date instead of silently falling back.
- [x] **The client**, MIT, with no runtime dependencies and its own implementation of the wire format, held to `vectors.json` (DECISIONS.md #20).
- [x] **Fix the licence contradiction.** The root `LICENSE` was still the predecessor's MIT text while every `package.json` said `AGPL-3.0-only`.
- [x] **Bootstrap the npm names.** `@waxdb/server`, `@waxdb/client` and `waxdb` all exist on npm with their trusted publisher registered, and releases go through changesets and npm Trusted Publishing (OIDC, no token) via `.github/workflows/release.yml`. First released that way as `@waxdb/server` 0.1.0, `@waxdb/client` 0.1.0 and `waxdb` 0.2.0, each with provenance. [PUBLISHING.md](PUBLISHING.md) keeps the steps for a fourth package.
- [x] **Implement decision 21: Ed25519 owners.** The owner is `ed25519-<key>`, lowercase only, and signatures are pure Ed25519 over the message bytes, verified with `delegated-identity/ed25519` and its pre-checks. secp256k1, EIP-191 and keccak are gone from the server's code and its direct dependencies. The client's signer is `{publicKey, sign(bytes)}`, still with no runtime dependencies. `vectors.json` pins the key, the deterministic signatures and five refusals, and the contract suite replays the refusals on every platform. One Ed25519 verification measured 34.5 µs on workerd (`bench/`). Not yet deployed: see Next.
