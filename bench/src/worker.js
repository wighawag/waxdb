/**
 * The bench worker. Runs on real workerd, not on miniflare-in-vitest.
 *
 * It exists to answer one question: what does hashing a payload cost inside a
 * Worker, for each hash the protocol could have chosen. The answer decided
 * SPEC.md's `Data:` line (DECISIONS.md #17).
 *
 * It also measures the one constant cost of a request, verifying a signature:
 * the Ed25519 verification the protocol uses (DECISIONS.md #21), exactly as the
 * server runs it, next to the secp256k1 recovery it replaced.
 *
 * Two things shape the design:
 *
 *  - Payloads are generated once per isolate and cached, so a warm request pays
 *    for hashing and nothing else. Otherwise this measures buffer allocation.
 *  - Timing happens on the *client*, not here. `Date.now()` and
 *    `performance.now()` do not advance inside a Worker during pure compute
 *    (Spectre clamping: the clock moves only on I/O), so in-isolate timing
 *    reports zero. `drive.mjs` times requests from outside and subtracts a
 *    measured `alg=none` baseline.
 */
import {keccak_256} from '@noble/hashes/sha3.js';
import {sha256 as nobleSha256} from '@noble/hashes/sha2.js';
import {secp256k1} from '@noble/curves/secp256k1';
import {ed25519} from '@noble/curves/ed25519';
// what the server imports, so `ed25519-verify` is the server's own code path
import {ed25519Verify} from 'delegated-identity/ed25519';
// Not part of the package's public surface, so reached by path. esbuild resolves
// it to the same file the import above loads, which makes this the same module
// instance: `cryptoBackend()` reports the backend `ed25519Verify` really uses.
import {
	cryptoBackend,
	passesPreChecks,
} from '../node_modules/delegated-identity/dist/esm/crypto.js';
import jsSha3 from 'js-sha3';
import keccakModule from 'keccak.wasm';

const payloads = new Map();

function payload(size) {
	let p = payloads.get(size);
	if (!p) {
		p = new Uint8Array(size);
		// non-trivial content, so nothing downstream can special-case a zero page
		for (let i = 0; i < size; i++) p[i] = (i * 2654435761) & 0xff;
		payloads.set(size, p);
	}
	return p;
}

/**
 * hash-wasm's keccak, wired by hand.
 *
 * This is here to give keccak its best possible case, and it is deliberately
 * NOT a realistic option. workerd refuses to compile WebAssembly at runtime:
 *
 *   CompileError: WebAssembly.compile(): Wasm code generation disallowed by
 *   embedder
 *
 * hash-wasm, and every other npm WASM hashing package, compiles an embedded
 * base64 blob at import time, so all of them fail outright in a Worker. The
 * only legal path is a `wasmModule` in the worker config, which means
 * extracting the raw `.wasm` (see extract-keccak-wasm.mjs) and driving its
 * private, undocumented ABI directly. That is a vendored fork, not a
 * dependency, which is the point this column is making.
 */
const MAX_HEAP = 16 * 1024;
let wasm = null;

function wasmKeccakInit() {
	if (wasm) return wasm;
	const instance = new WebAssembly.Instance(keccakModule, {});
	const offset = instance.exports.Hash_GetBuffer();
	const view = new Uint8Array(instance.exports.memory.buffer, offset, MAX_HEAP);
	wasm = {instance, view};
	return wasm;
}

function wasmKeccak256(bytes) {
	const {instance, view} = wasmKeccakInit();
	instance.exports.Hash_Init(256);
	let read = 0;
	while (read < bytes.length) {
		const chunk = bytes.subarray(read, read + MAX_HEAP);
		read += chunk.length;
		view.set(chunk);
		instance.exports.Hash_Update(chunk.length);
	}
	instance.exports.Hash_Final(0x01); // keccak padding; sha3 would be 0x06
	return view.slice(0, 32);
}

/** a realistically-sized EIP-191 preimage: the store message, ~200 bytes */
const MSG = new TextEncoder().encode(
	'\x19Ethereum Signed Message:\n176' +
		'waxdb store\n' +
		'Namespace: some.app-namespace\n' +
		'Owner: 0x1111111111111111111111111111111111111111\n' +
		'Counter: 1756290000000\n' +
		'Expected: any\n' +
		'Data: 0x' +
		'ab'.repeat(32),
);
const PRIV = new Uint8Array(32).fill(7);
let SIG = null;

/**
 * The same store message as waxdb signs it since decision 21: no prefix, no
 * pre-hash, and an owner that is the Ed25519 public key itself. About 230
 * bytes.
 */
const ED_PUB = ed25519.getPublicKey(PRIV);
const ED_MSG = new TextEncoder().encode(
	'waxdb store\n' +
		'Namespace: some.app-namespace\n' +
		`Owner: ed25519-${[...ED_PUB].map((b) => b.toString(16).padStart(2, '0')).join('')}\n` +
		'Counter: 1756290000000\n' +
		'Expected: any\n' +
		'Data: 0x' +
		'ab'.repeat(32),
);
/** signed once, so the loops below measure verification only */
const ED_SIG = ed25519.sign(ED_MSG, PRIV);

async function hashOnce(alg, bytes) {
	switch (alg) {
		case 'none':
			return bytes.byteLength & 0xff;
		case 'sha256-subtle': {
			const d = await crypto.subtle.digest('SHA-256', bytes);
			return new Uint8Array(d)[0];
		}
		case 'sha256-noble':
			// the fallback a browser needs outside a secure context, where
			// crypto.subtle is undefined
			return nobleSha256(bytes)[0];
		case 'keccak-noble':
			return keccak_256(bytes)[0];
		case 'keccak-jssha3':
			// what @ethersproject/keccak256 uses, so the default for most clients
			return new Uint8Array(jsSha3.keccak256.arrayBuffer(bytes))[0];
		case 'keccak-wasm':
			return wasmKeccak256(bytes)[0];
		case 'keccak-message':
			// the EIP-191 digest input: a few hundred bytes whatever the payload,
			// which is why it cost the protocol nothing while EIP-191 was in it
			return keccak_256(MSG)[0];
		case 'recover': {
			// one whole verification: keccak of the message, one secp256k1 public
			// key recovery, one keccak to derive the address. Constant cost,
			// independent of payload size. Signing is done once and cached, so this
			// measures recovery only.
			const digest = keccak_256(MSG);
			SIG ??= secp256k1.sign(digest, PRIV, {prehash: false});
			const pub = SIG.recoverPublicKey(digest).toRawBytes(false);
			return keccak_256(pub.subarray(1))[31];
		}
		case 'ed25519-verify':
			// One whole verification as the server runs it: the JS pre-checks
			// (S < L, A and R canonical and not of small order), a raw-key import,
			// and the WebCrypto verify, which hashes the message itself. Returns 1
			// only for a signature that verified, and drive.mjs checks the sum, so
			// a run that measured failures cannot report a number.
			return (await ed25519Verify(ED_SIG, ED_MSG, ED_PUB)) ? 1 : 0;
		case 'ed25519-verify-noble':
			// the fallback `delegated-identity` takes where WebCrypto has no
			// Ed25519: the same pre-checks, then @noble/curves under RFC 8032's
			// strict decoding. Not what a Worker runs, here for the comparison.
			return passesPreChecks(ED_SIG, ED_PUB) &&
				ed25519.verify(ED_SIG, ED_MSG, ED_PUB, {zip215: false})
				? 1
				: 0;
		default:
			throw new Error(`unknown alg ${alg}`);
	}
}

const hex = (u) => [...u].map((b) => b.toString(16).padStart(2, '0')).join('');

export default {
	async fetch(request) {
		const url = new URL(request.url);
		const alg = url.searchParams.get('alg') ?? 'none';

		// every keccak here must agree, or the comparison is meaningless
		if (alg === 'selftest') {
			const v = new TextEncoder().encode('waxdb');
			return Response.json({
				'keccak-noble': hex(keccak_256(v)),
				'keccak-jssha3': jsSha3.keccak256(v),
				'keccak-wasm': hex(wasmKeccak256(v)),
				'sha256-subtle': hex(
					new Uint8Array(await crypto.subtle.digest('SHA-256', v)),
				),
				'sha256-noble': hex(nobleSha256(v)),
				// which backend `ed25519-verify` is about to measure, and proof
				// that it tells a good signature from a bad one
				'ed25519-backend': await cryptoBackend(),
				'ed25519-accepts': await ed25519Verify(ED_SIG, ED_MSG, ED_PUB),
				'ed25519-rejects': !(await ed25519Verify(
					ED_SIG,
					ED_MSG.subarray(1),
					ED_PUB,
				)),
			});
		}

		const size = Number(url.searchParams.get('size') ?? 1024);
		const iters = Number(url.searchParams.get('iters') ?? 1);
		const bytes = payload(size);

		let acc = 0;
		for (let i = 0; i < iters; i++) acc += await hashOnce(alg, bytes);

		return Response.json({alg, size, iters, acc});
	},
};
