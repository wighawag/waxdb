# waxdb protocol

Normative. Every rule here is checkable, and the ones that look fussy are load-bearing: the reasons live in [DECISIONS.md](DECISIONS.md).

There is one format and no version field. The reasoning is DECISIONS.md #6, and the short version is that the message text already separates this format from any other, and the namespace already partitions data, so a version number would be insurance against a change nobody can specify.

waxdb stores one record per `(namespace, owner)`. A record is an opaque **payload of bytes** plus the signature that authorises it. Writes carry an Ed25519 signature over a message that binds every field of the write, and a counter that must increase. The server verifies and stores; it never interprets what it stores.

**Reads are authenticated by default.** A record is readable only by its owner, who proves it with a short-lived token signed by the same key that writes it. This is a **deployment setting, not a per-record one**: an operator can open a deployment up with `PUBLIC_READS`, and nothing about it appears in the signed message or in the stored record.

**The device is the source of truth and the server is a cache.** Nothing here lets a record be recovered, migrated or re-signed by the server, because only the key holder can produce a signature. Every decision below assumes a client that can rebuild its state from local storage.

**The payload is bytes, not text.** It travels as the raw body of a request and the raw body of a response, never wrapped in JSON. Clients typically send compressed ciphertext, and base64-ing that into a JSON string would cost a third of every byte on the wire and in storage, for nothing.

## Terms

| term | meaning |
| --- | --- |
| `owner` | the public key that authorises writes, tagged with its algorithm, and whose record this is. Not an ethereum address: see [Keys](#keys) |
| `namespace` | an opaque client-chosen partition. The server stores it and never parses it |
| `counter` | an unsigned integer that must strictly increase per record |
| `payload` | opaque bytes. May be ciphertext, compressed JSON, anything, including empty |

## Field forms

Every one of these is a rejection rule, never a normalisation rule. A value that is not already canonical is an error, so no client can sign one thing and store another.

| field | form |
| --- | --- |
| `namespace` | `[a-z0-9._-]{1,255}`, not `.` or `..`, not starting with `.` |
| `owner` | `ed25519-` followed by 64 lowercase hex characters, the raw 32-byte public key |
| `counter` | `0` or `[1-9][0-9]*`. No leading zeros, no hex, no exponent |
| `expected` | `any`, `none`, or a `counter` |
| `expires` | unix **seconds**, `0` or `[1-9][0-9]*`. No leading zeros |
| `payloadHash` | `0x` followed by 64 lowercase hex characters, `SHA-256` of the payload bytes |
| `signature` | `0x` followed by 128 lowercase hex characters, the 64-byte Ed25519 signature |

The `owner` is lowercase everywhere, in the URL as in the signed message, and an uppercase spelling is `invalid_owner` rather than being lowercased. The predecessor's rule of lowercasing the URL existed to accommodate checksummed ethereum addresses; a public key has no checksummed form, so the general rule applies: reject, never normalise.

The `signature` is lowercase too, although it is not part of the signed message and its case could not change what was signed. It is stored and handed back verbatim, and under the verification rules below a signature has exactly one encoding; a second spelling of the same bytes would undo that. An uppercase one is `invalid_signature_format`.

The algorithm tag is part of the owner, so it is part of the storage key and of the signed message. Two keys of different algorithms can never name the same record, and a signature can never be verified under an algorithm its signer did not choose. `ed25519` is the only tag today.

The `namespace` charset is deliberately narrow, and every restriction in it is paying for something:

- **ASCII**, so the signed message is the same bytes in every encoding a client might reach for, and its byte length equals its character count.
- **No `/`**, so the storage key splits into exactly two segments and decomposes uniquely.
- **URL-path-safe**, so a namespace never needs percent-encoding in a request.
- **Lowercase only.** Every segment of the key is then lowercase, since `owner` already is. Without this, a case-sensitive store and a case-insensitive filesystem would disagree about whether `Conquest` and `conquest` are one record or two, and no amount of documentation would stop a human making the same mistake.
- **No `:`**, which is illegal in filenames on Windows. It was in the predecessor's namespaces (`conquest-0xABC:0x8629…`) and nothing in waxdb depends on it. Use `.`, `-` or `_`.
- **Never `.` or `..`, and never leading `.`**, which are path traversal in any file-backed store. Cloudflare KV has the same rule for its own keys.
- **At most 255 bytes**, which is `NAME_MAX` on ext4, APFS, tmpfs and NTFS alike. A namespace is a single path component in a file-backed store, so 256 is the first length that Cloudflare accepts and a local store rejects with `ENAMETOOLONG`. That divergence is precisely what the rest of this list exists to prevent, so the limit is one byte lower than it looks like it should be.

Together these make every key a valid, unambiguous path on every filesystem as well as a valid KV key, which is what lets a local backend store a payload as an ordinary file.

## Storage

```
key      = `${namespace}/${owner}`
value    = the payload bytes, verbatim
metadata = {"counter": "…", "signature": "0x…", "deleted": false, "dataHash": "0x…"}
```

`dataHash` is the `SHA-256` from the `Data:` line. It is **stored rather than recomputed**, because both paths that need it forbid recomputing it: a read streams and is never hashed, and `head` must never touch the payload. It cannot be derived from the rest either: a signature can be checked against a hash, never turned back into one. Storing it is what makes the listing below genuinely describe a record: without it the stored signature cannot be checked without transferring the payload.

It is present exactly when `deleted` is false. A tombstone is authorised by the `waxdb delete` message, which has no `Data:` line, so it has no signed payload hash and storing one would mean inventing a hash nobody signed.

Because `/` appears in no field, the key is exactly two `/`-separated segments and decomposes uniquely. Maximum key length is 255 + 1 + 72 = 328 bytes, inside Cloudflare KV's 512-byte limit. The metadata serialises to under 300 bytes, inside KV's 1024-byte limit.

Because the owner is the public key itself, a key-and-metadata listing is enough to verify every stored signature: the message is rebuilt from the key, the counter and `dataHash`, and checked against the owner, with no payload and no other lookup. That property is why the owner is the raw key rather than a hash of it (DECISIONS.md #21).

The value is the payload and nothing else: no envelope, no encoding, no escaping. `namespace` and `owner` live in the key and `counter` and `signature` live in the metadata, so a record is fully described by a key-and-metadata listing without reading a single value.

A **tombstone** is a record with an empty value and `deleted: true`. It carries a real counter and a real signature, which is what distinguishes it from both absence and from a live record whose payload happens to be empty.

### The storage seam

The core reaches storage through one interface, and every platform supplies it. It is asymmetric because the protocol is:

```ts
type Meta = {
  counter: string;
  signature: string;
  deleted: boolean;
  /** SHA-256 of the payload. Present exactly when `deleted` is false */
  dataHash?: string;
};

interface Storage {
  head(key: string): Promise<Meta | null>;
  get(key: string): Promise<(Meta & {payload: ReadableStream}) | null>;
  put(key: string, payload: Uint8Array, meta: Meta): Promise<void>;
  delete(key: string): Promise<void>;
}
```

`delete` is never called by the protocol, since a `DELETE` request writes a tombstone through `put`. It exists for operators and platform teardown, and an adapter must still implement it correctly.

Reads hand back a stream because nothing inspects them. Writes take bytes because verification has to see every one of them before anything is stored. `ReadableStream` is a web standard available in Workers and in Node, so this does not put a platform API in the core.

**`head` is not an optimisation, it is a rule: the write path must never read the payload.** It needs the counter and the deleted flag to check monotonicity and the precondition, and fetching a multi-megabyte value to compare a number, on every single write, is the difference between a cheap check and a transfer. The `HEAD` verb uses the same call.

**Do not implement `head` with a key listing.** An earlier version of this document recommended exactly that, on Cloudflare, because a listing returns metadata without values and therefore looked free. It is not free, it is wrong: `list` is served from a different index than `get` and lags it badly. Measured against a live deployment, a freshly written record was visible to `get` after 507 ms and to `list` only after 31.5 seconds, and for that whole window the server believed the record did not exist. Since `head` is what enforces the counter rule, that is a half-minute hole in the protocol's only replay defence. Ask for the value and discard it unread instead: the payload still never enters the isolate. DECISIONS.md #19.

How each platform satisfies it:

| | Cloudflare | Node |
| --- | --- | --- |
| `head` | `getWithMetadata(key, {type: "stream"})`, stream cancelled unread | read the sidecar |
| `get` | `getWithMetadata(key, {type: "stream"})` | `createReadStream` plus the sidecar |
| `put` | `put(key, bytes, {metadata})` | write the payload file, then the sidecar |

The Node backend stores a record as two ordinary files, the payload verbatim and a small JSON sidecar, at a path that mirrors the key. The charset rules above are what make that path safe on every filesystem, and what let the payload stay raw bytes rather than base64 inside an envelope.

## The signed message

Store:

```
waxdb store
Namespace: <namespace>
Owner: <owner>
Counter: <counter>
Expected: <expected>
Data: <payloadHash>
```

Delete:

```
waxdb delete
Namespace: <namespace>
Owner: <owner>
Counter: <counter>
Expected: <expected>
```

And to read a private record:

```
waxdb read
Namespace: <namespace>
Owner: <owner>
Expires: <expires>
```

Lines are joined with `\n` and there is no trailing newline.

**Why this cannot be re-split.** The line count is fixed (six for a store, five for a delete, four for a read), the labels are fixed, and no field can contain a newline because every charset excludes one. The message therefore determines exactly one tuple, and there is no second `(namespace, counter, payload)` producing the same bytes. This is the reason waxdb exists as a separate protocol: the predecessor joined its fields with `:` and a payload containing an ISO-8601 timestamp could be re-read as a different namespace.

The two headers give the two intents different bytes, so a store signature can never be replayed as a delete. The `waxdb` header is also what separates this format from any other that might ever sign with the same key: change the format and that line and its labels change with it, so signatures cannot cross over. That is the job a version field would otherwise be doing, done by bytes that have to exist anyway.

The message binds a **hash of the payload bytes** and says nothing about how those bytes were transported. A future transport is therefore an extension, not a new signing scheme.

## Digest and verification

Pure Ed25519 (RFC 8032, not Ed25519ph, no context string) over the bytes of the message:

```
signature = Ed25519.sign(ownerPrivateKey, utf8(message))
valid     = Ed25519.verify(ownerPublicKey, utf8(message), signature)
```

There is no prefix and no pre-hash: the message is a few hundred bytes and Ed25519 hashes it internally. The public key is the hex in `owner` after `ed25519-`. Nothing is recovered from a signature, so a mismatch is a failed verification against the key the request names.

**Every verifier must accept the same set of signatures.** Ed25519 implementations disagree on edge cases (OpenSSL, BoringSSL and Safari each apply their own rule, and WebCrypto's cannot be configured), so before the cryptographic check a verifier must reject:

- a signature whose `S` is not below the group order `L` (non-canonical, and the source of malleability)
- an `A` (the owner key) or `R` (the first half of the signature) that is not a canonical encoding, or that is a point of small order

With those rejected, the remaining disagreements cannot arise, and a signature has exactly one encoding.

**A refusal by these checks is a failed verification, not a malformed field.** The field forms are syntax: an `owner` of 64 lowercase hex characters is a valid owner even when the key it spells is non-canonical or of small order, and a 64-byte `signature` is well-formed whatever its `S` and `R`. Such a request gets as far as verification and fails there, so a write answers `signature_mismatch` and a read token is simply wrong, which answers what absence answers. Nothing can ever be stored under an owner the checks refuse, so there is nothing for `invalid_owner` to protect, and keeping it syntactic means a client can validate an owner without any curve arithmetic. The server uses `delegated-identity/ed25519`, which implements exactly these checks before a WebCrypto verify (a JS fallback where WebCrypto lacks Ed25519), so waxdb accepts the same signatures as missiv and the other services on that package.

**One protocol hash.** The payload hash on the `Data:` line is `SHA-256`, the only hash in the protocol whose cost scales with anything, and native in Workers, browsers and Node. Measured in a Worker, hashing 10 MiB costs 5.1 ms with `crypto.subtle.digest("SHA-256", …)` against 179 ms with the fastest keccak an implementation can actually install (DECISIONS.md #17). The SHA-512 inside Ed25519 is part of the signature algorithm, not a protocol choice. keccak no longer appears anywhere.

## Keys

The owner key is a **local key the application holds**, never a wallet: a write happens on every debounced sync, so nobody is ever prompted. waxdb does not care how it was made. A wallet may be the root it is derived from, which is how every device of one user ends up with the same key and so the same records, but no wallet, account or chain takes part in any check.

Two rules for whoever derives it:

- **Derive it for waxdb alone**, under its own label (for example HKDF-SHA256 of the app's origin entropy with a waxdb-specific info string). Reusing a key that also signs for another service, missiv's signing key for one, would let one service's compromise or rotation reach the other and would let the two link an owner across them. The `waxdb` header already keeps the signatures from crossing over, so this is about the keys, not the messages.
- **Changing the derivation changes the owner**, and so starts from an empty record. Under decision 2 a device simply re-pushes, but a fresh device that relied on the server copy finds nothing.

**Moving to a new key is client-side, and needs nothing from the server.** A client that changes its key keeps the old derivation for a migration period. When the new owner has no record, it derives the old key, reads the old record with a read token signed by it, writes the payload under the new owner with `Expected: none`, and tombstones the old record. The same procedure moves a record to a key of a new algorithm. It needs one thing from an operator: an algorithm tag, once accepted, stays accepted until its retirement has been announced long enough for clients to move.

## Counter rules

1. If no record exists, any `counter` is acceptable, including `0`.
2. If a record exists, `counter` must be strictly greater than the stored one. A tombstone is a record, so a delete raises the bar for everything after it.
3. `counter` must not exceed the server's clock, in milliseconds, plus **T = 60000**.

**Rule 2 is only as strong as the store's consistency, and on Cloudflare KV that is not absolute.** The check is a read followed by a write with no atomicity between them, so it enforces "strictly greater than what this server could see", not "than what was last written". On an eventually consistent store a write issued from another region inside the propagation window may not be visible yet, and a lower counter can therefore land. This is the same limitation `Expected` carries and it is stated here too because the counter is the replay defence: a captured write replayed inside that window can be accepted. It is bounded, it repeats data the holder of that signature already had, and decision 2 makes the next sync correct it. Choosing a store with compare-and-swap is what would close it.

Rule 3 has two meanings and they are the same number:

- a device may be up to 60 seconds ahead of the server and still write
- a device with a fast clock can make its siblings unwritable for at most 60 seconds

The rule keeps counters comparable across devices that have never talked to each other, which is what makes "the larger counter is the later write" true for a whole-payload last-writer-wins sync, and it turns a client that writes an absurd counter into a bounded outage rather than a permanently bricked record.

The counter's *meaning* is a client convention. A millisecond timestamp and a plain `stored + 1` both satisfy these rules and interoperate.

## Reading, and the read token

When `PUBLIC_READS` is set, reads are anonymous and none of this section applies. Otherwise, which is the default, a read carries a token in two headers:

```
Waxdb-Read-Expires: <expires>
Waxdb-Read-Signature: 0x…
```

The server checks, in this order:

1. **Syntax.** A malformed expiry or signature is `400 invalid_read_token`. This is decided before any storage lookup, so it reveals nothing about the record while staying debuggable.
2. **Not expired**: `expires + T >= now`, with the same **T = 60 seconds** the write ceiling uses, so a client whose clock runs slightly behind is not locked out of its own data.
3. **Not absurdly long-lived**: `expires <= now + MAX_READ_TOKEN_SECONDS`, so no client can mint a credential that outlives its usefulness.
4. **Signed by the owner**: the signature over the `waxdb read` message verifies against `owner`.

**Every failure of 2, 3 or 4 answers `404` with `{"found": false}`, exactly as absence does**, and so does a read with no token at all. A `401` would tell an unauthenticated prober that a record exists, which is precisely the metadata the token protects. Only an authenticated reader can tell the difference between a record and nothing.

The same rules apply to `HEAD`.

### What replay costs, and why this is the plan

A write cannot be replayed: the counter must increase, so a captured write is dead as soon as it lands. **A read advances nothing, so it has no equivalent.** Any stateless credential is a bearer token until it expires, and that is a property of the problem rather than of this design.

The stateful fix, a server-issued nonce, is not available: it costs a storage write per read against a store that permits one write per second per key and takes up to a minute to propagate between regions, so a nonce minted in one location is not reliably visible at the next one.

So the window is bounded instead, and it is worth being exact about what the window buys an attacker. The payload is opaque, and in practice encrypted, so a replayed read yields ciphertext either way. **Replay repeats the leak rather than escalating it**: whoever captured the token already saw one response. The only incremental gain is watching the record change over time, and the expiry is what caps that.

Clients should therefore sign per read with a short expiry rather than hold a long-lived token. Signing with a local key is sub-millisecond, and a changing header value costs nothing, because the CORS preflight cache keys on header names rather than values.

## Preconditions

`Expected` is part of the signed message, so it cannot be stripped in transit.

| value | meaning |
| --- | --- |
| `any` | no precondition |
| `none` | the write applies only if no record exists |
| `<counter>` | the write applies only if the stored counter is exactly this |

`none` is what stops two devices' first pushes from silently clobbering each other, which is the one moment where neither has anything to merge from.

**This detects staleness, not races.** The check is a read followed by a write with no atomicity between them, so two writes inside the same window can both pass, and on a stale read the write is accepted exactly as `any` would have been. It is never worse than omitting it, and it converts the common case, a client pushing on top of a ten-minute-old pull, from a silent overwrite into a reported conflict.

## HTTP API

All requests and responses carry:

```
Access-Control-Allow-Origin: *
Access-Control-Allow-Methods: GET,HEAD,PUT,DELETE,OPTIONS
Access-Control-Allow-Headers: Content-Type,If-None-Match,Waxdb-Counter,Waxdb-Expected,Waxdb-Signature,Waxdb-Data-Hash,Waxdb-Read-Expires,Waxdb-Read-Signature
Access-Control-Expose-Headers: ETag,Waxdb-Counter,Waxdb-Signature,Waxdb-Data-Hash,Waxdb-Deleted,Waxdb-Server-Time
Access-Control-Max-Age: 86400
```

`Expose-Headers` is not optional: without it, browser JavaScript cannot read a single one of the response headers below, which is where the entire record lives.

### Read

```
GET  /records/{namespace}/{owner}
HEAD /records/{namespace}/{owner}
```

`200` with the **payload as the body**, `Content-Type: application/octet-stream`, and:

```
ETag: "<counter>"
Cache-Control: no-cache
Waxdb-Counter: <counter>
Waxdb-Signature: 0x…
Waxdb-Data-Hash: 0x…
Waxdb-Deleted: false
```

A tombstone is also `200`, with an empty body and `Waxdb-Deleted: true`. It is a record, not a failure, and a client needs its counter to write again, so it must arrive through ordinary success-path code. `410 Gone` was considered and rejected for that reason.

Absence is `404` with `Content-Type: application/json` and the body `{"found": false}`. There is no `error` field: absence is an answer, not a failure. The status code is forced by the body being the payload, which leaves nowhere else to say it.

`If-None-Match` with a matching ETag returns `304` and no body. It is the only conditional read, and it is the idiomatic one. An earlier draft carried a `?since=<counter>` query parameter beside it, on the belief that a non-safelisted request header costs a preflight on every poll; preflight results are cached per URL, so it does not, and the duplicate went with the reasoning that motivated it (DECISIONS.md #18).

`HEAD` returns the headers with no body, which is the cheap way to poll for a counter change before deciding to transfer a payload. It goes through the same `head` call as the write path, so a multi-megabyte record costs no transfer to check. Note the warning against answering it from a key listing, above.

**Reads stream.** The server pipes the stored value straight to the response and never buffers it, so read size is bounded only by the store.

### Write

```
PUT /records/{namespace}/{owner}
Content-Type: application/octet-stream
Waxdb-Counter: <counter>
Waxdb-Expected: any | none | <counter>
Waxdb-Data-Hash: 0x…
Waxdb-Signature: 0x…

<payload bytes>
```

```
DELETE /records/{namespace}/{owner}
Waxdb-Counter: <counter>
Waxdb-Expected: any | none | <counter>
Waxdb-Signature: 0x…
```

The verb is the intent, and it must match the intent in the signed message: `PUT` verifies against the `store` message, `DELETE` against the `delete` one.

`Waxdb-Data-Hash` is required on `PUT` and is not what the server hashes. The server computes the hash from the body it received and builds the signed message from *that*; the header exists so a truncated or corrupted upload is reported as `data_hash_mismatch` rather than as a misleading `signature_mismatch`.

**Writes buffer, and cannot stream.** Verification has to precede the write and the payload hash is only known once the body is consumed, so the server holds the payload once, hashes it, verifies, checks the counter and the precondition, and only then stores. This is why writes have a size cap and reads do not.

That order is also a leak defence, and it is not optional on a deployment with authenticated reads. **The signature must be verified before storage is consulted**, or the difference between `signature_mismatch` and `counter_not_increasing` tells an unauthenticated prober whether a record exists, handing back through the write path exactly what the read path refuses to say.

`200` on success and `409` on a rejected write, both with `Content-Type: application/json`:

```json
{"ok": true,  "counter": "…", "deleted": false}
```

```json
{"ok": false, "error": {"code": "counter_not_increasing", "message": "…"},
 "current": {"found": true, "counter": "…", "deleted": false}}
```

`current` describes the record that blocked the write, or `{"found": false}`, so a client can converge without a second round trip. A response never carries both a success result and an error.

## Errors

Every non-2xx response except `304` and the `404` above has `Content-Type: application/json` and the body:

```json
{"ok": false, "error": {"code": "…", "message": "…"}}
```

| status | code | |
| --- | --- | --- |
| 400 | `invalid_namespace` | charset or length |
| 400 | `invalid_owner` | not a known algorithm tag followed by 32 bytes of lowercase hex. Syntax only: a key the pre-checks refuse is `signature_mismatch` |
| 400 | `invalid_counter` | missing or not canonical decimal |
| 400 | `invalid_expected` | not `any`, `none` or canonical decimal |
| 400 | `invalid_signature_format` | missing, or not 64 bytes of lowercase hex |
| 400 | `invalid_read_token` | malformed read expiry or signature. Never returned for a token that is merely wrong or expired |
| 400 | `invalid_data_hash` | missing or malformed on a `PUT` |
| 400 | `data_hash_mismatch` | the body does not hash to `Waxdb-Data-Hash`. Usually a truncated upload |
| 400 | `counter_in_future` | above the ceiling. Carries `Waxdb-Server-Time` so a client can measure its own skew |
| 401 | `signature_mismatch` | the signature does not verify against `owner`, including one refused by the pre-checks |
| 405 | `method_not_allowed` | anything outside the verbs above |
| 409 | `counter_not_increasing` | with `current` |
| 409 | `precondition_failed` | `expected` did not match, with `current` |
| 413 | `payload_too_large` | above the deployment's cap |
| 429 | `rate_limited` | the store refused the write rate. See below |
| 500 | `storage_error` | anything else |

Messages are written for a human reading a log. No engine text, no stack traces, no parser exception reaching a client.

### `rate_limited` is a real path, not a theoretical one

Cloudflare KV allows **one write per second to the same key** on every plan, and a write inside that window throws `KV PUT failed: 429 Too Many Requests`. Every record for one `(namespace, owner)` is one key by construction, so a sync client's debounce is directly exposed to it.

The server must map that exception to `rate_limited` rather than letting it become `storage_error`. Clients must retry with exponential backoff, and should keep their debounce comfortably above one second rather than relying on the retry.

## Limits

| | |
| --- | --- |
| `namespace` | 255 bytes, which is `NAME_MAX` |
| read authentication | deployment policy, on unless `PUBLIC_READS` is set |
| read token lifetime | deployment policy, `MAX_READ_TOKEN_SECONDS`, default 3600 |
| payload on write | deployment policy, default 10 MiB. Not a protocol constant |
| payload on read | unbounded, streamed |
| stored value | 25 MiB, platform limit, applies to the payload directly |
| storage key | 512 bytes, platform limit, never reachable given the above |
| writes to one key | 1 per second, platform limit, surfaced as `rate_limited` |

The write cap is **configuration, not protocol**: a deployment reads it from the environment, and the offline CLI may differ from the public one. Raising a cap is always safe; lowering one breaks whatever client is already over it. Freezing a number into the wire format would mean the only way to raise it is a new format, and there is no version mechanism to make that cheap.

Because the payload is stored verbatim, the platform's 25 MiB value limit applies to it directly, with no JSON escaping able to inflate a compliant payload into a non-compliant record.

The default of 10 MiB is set by the Worker rather than the store. A write holds the payload once while hashing and verifying it, so memory is roughly one to two times the payload against a 128 MB isolate shared across the concurrent requests it is serving.

**CPU is what decides which plan a deployment can run on**, and it is overwhelmingly a write cost. A read is streamed and never hashed, so it is cheap at any size; verifying a read token adds one signature verification, which is constant and independent of payload size. A write must hash the whole payload before it can verify anything, so its cost is linear in it.

| | Workers Free | Workers Paid |
| --- | --- | --- |
| CPU per request | 10 ms | 30 s default |
| KV writes | 1,000/day, all keys | unlimited |
| requests | 100,000/day | unlimited |

Measured on real workerd (DECISIONS.md #17, reproducible from `bench/`), the two costs a request can incur are:

| | |
| --- | --- |
| SHA-256 of the payload | ~1960 MiB/s, so **5.1 ms at 10 MiB** |
| one Ed25519 verification, pre-checks and key import included | **about 0.04 ms** through WebCrypto, whatever the payload (DECISIONS.md #21). The secp256k1 recovery it replaced costs seven times that in the same run |

So the worst request the default cap permits, a 10 MiB write, is about 5.1 ms of CPU, and **fits inside the free plan's 10 ms budget**. The daily KV write ceiling of 1,000 is what binds a free-tier deployment, not CPU, and it binds long before anything with real users. Everything else in this specification behaves identically on both plans.

This is only true because the payload hash is SHA-256. Under keccak the same write costs 179 ms, and a free-tier cap would have had to be around 400 KB.

The two rows come from two runs of `bench/`. The verification was measured for decision 21, in a run where the native SHA-256 is faster than in decision 17's (10 MiB took 4.2 ms rather than 5.1). The slower hashing figure is the one kept, so the budget above is stated conservatively, and the verification is too small a share of it for the mix to matter.

That figure is WebCrypto's. Where a runtime has no Ed25519 in WebCrypto the verifier falls back to JavaScript, which measured 0.22 ms in a Worker. Workers, Node, Bun and current browsers all have it, so a server never takes that path in practice.

Clients should compress before encrypting, which typically shrinks account-style JSON several-fold and is the only lever that makes a whole-payload sync cheap. Compressing after encryption does nothing.

## Cross-implementation vectors

The message encoding is the only thing keeping a client and the server in agreement, and it has no external standard to fall back on. `vectors.json` pins `(private key → owner)` and `(inputs → message → signature)`. Ed25519 signing is deterministic, so the signature itself is pinned rather than only its validity. The file is exercised by the server tests and by every client implementation.

It also pins **refusals**: requests a server must reject, each with the status and code it must answer. Three are cryptographic, and each one satisfies the verification equation, so a verifier without the pre-checks accepts it: an `S` that is not below `L` (the valid signature with `L` added), a small-order `A` (the identity as owner, under which one signature fits every message), and a small-order `R` (made with the real key). Those answer `signature_mismatch`. Two are syntactic: an uppercase owner and an uppercase signature, each otherwise valid, so a server that lowercased instead of rejecting would store the write. A verifier that passes the ordinary vectors and has not been run against the refusals has shown only that it accepts what it should. A change to the encoding that does not update the vectors in the same commit will surface only as `signature_mismatch` in production.

## Deferred, by design and without a break

- **Delegated writes**, where the signer is a session key and `owner` is a longer-lived key that delegated to it. Non-breaking because `Owner` is already in the signed message: only the authorisation rule changes, and the delegation proof rides as an unsigned header.
- **Post-quantum signatures**, as a new algorithm tag. The owner form already has room for one, but not the store: an ML-DSA-44 signature is 2420 bytes and its public key 1312, against KV's 1024-byte metadata and 512-byte key, so such a tag needs the signature stored outside the metadata and an owner that is a hash of the key, carried in a header. That is a storage-seam change plus a new tag, and existing Ed25519 records are untouched. It is also the lesser half of post-quantum safety: the payload's encryption is the client's, and a key derived from an elliptic-curve root is not post-quantum whatever waxdb signs with (DECISIONS.md #21).
- **Streaming writes**, which need a content-addressed two-phase design (upload a blob under its own hash, then point a small signed record at it). That also brings deduplication and orphan collection. Additive: a new endpoint, no change to the message.
- **Sharing a private record with someone other than its owner.** That is an ACL, and it needs a way for an owner to name a reader and for that grant to be revocable, which is a feature rather than a field. The owner-only case needs none of it, and the multi-device case is already covered because devices deriving the same key share one owner.
- **Per-item records** instead of one payload, using `scope`-style namespaces such as `app.ops-<id>`. Already possible with no protocol change. It trades away the consistent snapshot and leaks item count and sizes to the server.
- **Compare-and-swap.** A `Storage` seam change rather than a wire change.
- **Rate limiting and quotas** beyond the platform's own. Platform-layer concerns, outside the core.

## Open

Nothing. The last open question, which hash covers the payload, was settled by measurement: DECISIONS.md #17.
