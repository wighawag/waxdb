# Which hash covers the payload, and what a signature costs

This measured the one protocol decision that was left open in SPEC.md, and the answer is written up as [DECISIONS.md #17](../DECISIONS.md). It is kept because the decision was made on numbers, and a number nobody can reproduce is an opinion.

It also measures the one constant cost of a request, verifying a signature, which is where [DECISIONS.md #21](../DECISIONS.md) gets its figure for Ed25519 against the secp256k1 recovery it replaced.

```bash
cd bench && npm install && ./run.sh
```

It is deliberately outside the pnpm workspace: nothing in the service depends on it, and `pnpm install` at the root should not pull an esbuild and a workerd for it.

## What it measures, and why it is shaped this way

Three things make a naive benchmark wrong inside a Worker, and each one is a design constraint here.

**A Worker's clock does not advance during compute.** `Date.now()` and `performance.now()` move only on I/O, which is a Spectre mitigation. Timing inside the isolate reports zero. So `drive.mjs` times whole HTTP requests from outside, and subtracts a separately measured `alg=none` request at the same size and iteration count to remove the fixed overhead.

**Allocation would dominate.** A 10 MiB `Uint8Array` costs real time to fill, so payloads are generated once per isolate and cached. A warm request pays for hashing and nothing else.

**workerd is not miniflare-in-vitest.** This runs the actual `workerd` binary with a hand-written `workerd.capnp`, so nothing in the test pool is between the measurement and the runtime.

`min` is the headline rather than the median, because the work is CPU-bound and the fastest sample is the one least polluted by the scheduler. The median is printed next to it, so a noisy run is obvious instead of quietly wrong. Every keccak implementation is checked against the others before any timing runs; if they disagree the run aborts.

## The WASM column is not an option, and that is the finding

workerd refuses to compile WebAssembly at runtime:

```
CompileError: WebAssembly.compile(): Wasm code generation disallowed by embedder
```

`hash-wasm`, and every other npm WASM hashing package, compiles an embedded base64 blob when it loads. All of them fail outright in a Worker. The only legal path is a `.wasm` declared as a module in the worker config, so `extract-keccak-wasm.mjs` intercepts `WebAssembly.compile` under Node to capture hash-wasm's blob, and `src/worker.js` drives its private ABI (`Hash_Init` / `Hash_Update` / `Hash_Final` over a 16 KB heap window, with a magic `0x01` padding byte) by hand.

That column therefore measures a vendored fork against an undocumented interface, not something anyone would take a dependency on. It is included so keccak is judged at its best case rather than its convenient one, and it still loses.

The extracted `keccak.wasm` is not committed: it is a build artifact of an MIT-licensed dependency and `run.sh` regenerates it.

## Reading the output

`ms / hash` is the number that matters, since a write hashes the whole payload before it can verify anything.

The four lines under the table are the constant costs, in microseconds per operation, whatever the payload:

- `ed25519-verify` is what the protocol does. It calls `ed25519Verify` from `delegated-identity/ed25519`, the function the server calls, so it includes the JS pre-checks, the raw-key import and the WebCrypto verify. The run prints which backend that function chose inside this workerd. It must say `webcrypto`: anything else means the number is the fallback's.
- `ed25519-verify-noble` is that fallback, the same pre-checks followed by `@noble/curves`. A Worker never takes it. It is here to show that the gain over secp256k1 comes from WebCrypto and not from the curve.
- `keccak-message` and `recover` are what decision 21 removed: the EIP-191 digest of the message, and a whole secp256k1 verification (that digest, one public-key recovery, one more keccak for the address). They stay in the bench, and nowhere else, so the comparison can be re-run.

Every verification returns 1 only when the signature verified and the driver checks the sum, so a run that was timing failures cannot report a number.

## Which run the documents quote

`results.json` is whatever the last run wrote, so it is one consistent run and nothing else. It currently holds the run of 2026-12-06 that added the Ed25519 lines.

The figures in DECISIONS.md #17, and the SHA-256 figure in SPEC.md's Limits, are from the run of 2026-08-27 (`git show 56bb590:bench/results.json`). The later run is faster on most lines: SHA-256 of 10 MiB in 4.2 ms rather than 5.1, every keccak, the recovery in 0.26 ms rather than 0.66. The pure-JS SHA-256 went the other way, 100 ms for 10 MiB rather than 61, which leaves it level with the fastest JS keccak (100 MiB/s against 92) where #17 has it three times faster. It ran a newer workerd, and the hardware of the first run was not recorded, so the cause is not known. The ratio that decided #17 moved less than the absolute numbers and still decides it the same way (SHA-256 is 26x the fastest installable keccak here, 35x there). So compare within a run, never across two, which is why DECISIONS.md #21 quotes the recovery from its own run rather than from #17.

One caveat worth keeping in mind when re-running on other hardware: `crypto.subtle`'s SHA-256 uses the CPU's SHA extensions where they exist. Both the machine these numbers came from and Cloudflare's fleet have them, so the ratio holds, but a machine without `sha_ni` will show a much smaller gap.
