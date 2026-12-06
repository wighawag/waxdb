/**
 * A minimal waxdb client, for the contract suite.
 *
 * **It re-implements the signed message rather than importing it**, exactly as
 * the predecessor's suite re-implemented the storage key. If the tests built
 * their messages with `src/protocol/message.ts`, an error in that file would
 * cancel out on both sides and the suite would pass while every real client
 * failed. Signing goes through `@noble/curves` for the same reason: the server
 * verifies with WebCrypto behind `delegated-identity`'s pre-checks, so the two
 * sides of every assertion share no code.
 */
import {ed25519} from '@noble/curves/ed25519.js';

const encoder = new TextEncoder();

let namespaceCounter = 0;

/**
 * A namespace no other test has used.
 *
 * The workerd harness runs against one shared KV namespace, so tests that
 * assume a fresh record need one of these rather than a fixed string.
 */
export function uniqueNamespace(prefix = 'test'): string {
	namespaceCounter += 1;
	return `${prefix}.${Date.now().toString(36)}-${namespaceCounter}`;
}

export function recordPath(namespace: string, owner: string): string {
	return `/records/${namespace}/${owner}`;
}

// --- the key ----------------------------------------------------------------

function hex(value: Uint8Array): string {
	let out = '';
	for (const b of value) out += b.toString(16).padStart(2, '0');
	return out;
}

export function unhex(value: string): Uint8Array {
	const body = value.startsWith('0x') ? value.slice(2) : value;
	const out = new Uint8Array(body.length / 2);
	for (let i = 0; i < out.length; i++) {
		out[i] = parseInt(body.substring(i * 2, i * 2 + 2), 16);
	}
	return out;
}

/**
 * An Ed25519 key, and the owner it names.
 *
 * The owner is spelled out here (`ed25519-` plus the lowercase hex of the raw
 * public key) rather than built with the server's `ed25519Owner`, for the
 * reason at the top of this file.
 */
export class Key {
	readonly publicKey: Uint8Array;
	readonly owner: string;

	private constructor(readonly seed: Uint8Array) {
		this.publicKey = ed25519.getPublicKey(seed);
		this.owner = `ed25519-${hex(this.publicKey)}`;
	}

	static createRandom(): Key {
		return new Key(ed25519.utils.randomSecretKey());
	}

	static fromSeed(seed: Uint8Array): Key {
		return new Key(seed);
	}

	/** pure Ed25519 over the UTF-8 bytes of `message`, as `0x` + lowercase hex */
	sign(message: string): string {
		return `0x${hex(ed25519.sign(encoder.encode(message), this.seed))}`;
	}
}

/** an independent check of a signature the server handed back */
export function verifies(
	message: string,
	signature: string,
	owner: string,
): boolean {
	return ed25519.verify(
		unhex(signature),
		encoder.encode(message),
		unhex(owner.slice('ed25519-'.length)),
		{zip215: false},
	);
}

/** the group order L = 2^252 + 27742317777372353535851937790883648493 */
const L = 2n ** 252n + 27742317777372353535851937790883648493n;

/**
 * The same signature with `S` replaced by `S + L`.
 *
 * `[S + L]B = [S]B`, so the verification equation holds for both and a
 * verifier that does not check `S < L` accepts either: one message, two
 * signatures. SPEC.md requires this one to be refused.
 */
export function withNonCanonicalS(signature: string): string {
	const raw = unhex(signature);
	let s = 0n;
	for (let i = 63; i >= 32; i--) s = (s << 8n) | BigInt(raw[i]!);
	s += L;
	for (let i = 32; i < 64; i++) {
		raw[i] = Number(s & 0xffn);
		s >>= 8n;
	}
	if (s !== 0n) throw new Error('S + L does not fit in 32 bytes');
	return `0x${hex(raw)}`;
}

/**
 * A signature that is 64 bytes of lowercase hex and nothing more.
 *
 * Its `S` is far above the group order, so it is refused before any curve
 * arithmetic. For the tests that need a request to get as far as verification
 * and fail there.
 */
export const BAD_SIGNATURE = `0x${'11'.repeat(64)}`;

// --- the signed messages, spelled out literally ----------------------------

export function storeMessage(inputs: {
	namespace: string;
	owner: string;
	counter: string;
	expected: string;
	dataHash: string;
}): string {
	return (
		`waxdb store\n` +
		`Namespace: ${inputs.namespace}\n` +
		`Owner: ${inputs.owner}\n` +
		`Counter: ${inputs.counter}\n` +
		`Expected: ${inputs.expected}\n` +
		`Data: ${inputs.dataHash}`
	);
}

export function deleteMessage(inputs: {
	namespace: string;
	owner: string;
	counter: string;
	expected: string;
}): string {
	return (
		`waxdb delete\n` +
		`Namespace: ${inputs.namespace}\n` +
		`Owner: ${inputs.owner}\n` +
		`Counter: ${inputs.counter}\n` +
		`Expected: ${inputs.expected}`
	);
}

export function readMessage(inputs: {
	namespace: string;
	owner: string;
	expires: string;
}): string {
	return (
		`waxdb read\n` +
		`Namespace: ${inputs.namespace}\n` +
		`Owner: ${inputs.owner}\n` +
		`Expires: ${inputs.expires}`
	);
}

// --- helpers ---------------------------------------------------------------

export function bytes(value: string): Uint8Array {
	return encoder.encode(value);
}

export async function sha256Hex(payload: Uint8Array): Promise<string> {
	const copy = new Uint8Array(payload.byteLength);
	copy.set(payload);
	const digest = await crypto.subtle.digest('SHA-256', copy);
	let out = '0x';
	for (const b of new Uint8Array(digest))
		out += b.toString(16).padStart(2, '0');
	return out;
}

export type SignedWrite = {
	headers: Record<string, string>;
	body: Uint8Array;
};

export async function signStore(
	key: Key,
	inputs: {
		namespace: string;
		counter: string;
		expected?: string;
		payload: Uint8Array;
		/** override what goes in the header, to test data_hash_mismatch */
		declaredHash?: string;
	},
): Promise<SignedWrite> {
	const owner = key.owner;
	const expected = inputs.expected ?? 'any';
	const dataHash = await sha256Hex(inputs.payload);
	const signature = key.sign(
		storeMessage({
			namespace: inputs.namespace,
			owner,
			counter: inputs.counter,
			expected,
			dataHash,
		}),
	);
	return {
		headers: {
			'Content-Type': 'application/octet-stream',
			'Waxdb-Counter': inputs.counter,
			'Waxdb-Expected': expected,
			'Waxdb-Data-Hash': inputs.declaredHash ?? dataHash,
			'Waxdb-Signature': signature,
		},
		body: inputs.payload,
	};
}

export async function signDelete(
	key: Key,
	inputs: {namespace: string; counter: string; expected?: string},
): Promise<Record<string, string>> {
	const owner = key.owner;
	const expected = inputs.expected ?? 'any';
	const signature = key.sign(
		deleteMessage({
			namespace: inputs.namespace,
			owner,
			counter: inputs.counter,
			expected,
		}),
	);
	return {
		'Waxdb-Counter': inputs.counter,
		'Waxdb-Expected': expected,
		'Waxdb-Signature': signature,
	};
}

export async function signReadToken(
	key: Key,
	inputs: {namespace: string; expiresInSeconds?: number; expires?: string},
): Promise<Record<string, string>> {
	const owner = key.owner;
	const expires =
		inputs.expires ??
		String(Math.floor(Date.now() / 1000) + (inputs.expiresInSeconds ?? 300));
	const signature = key.sign(
		readMessage({namespace: inputs.namespace, owner, expires}),
	);
	return {
		'Waxdb-Read-Expires': expires,
		'Waxdb-Read-Signature': signature,
	};
}
