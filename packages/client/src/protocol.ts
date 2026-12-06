/**
 * The wire format, implemented independently of the server.
 *
 * **This duplicates `@waxdb/server` on purpose, and the duplication is
 * load-bearing twice over.**
 *
 * Licensing: this package is MIT and the server is AGPL-3.0-only, so importing
 * the server's implementation would make every consumer of this client subject
 * to the AGPL. A client library that cannot be embedded freely is not much of a
 * client library.
 *
 * Correctness: an independent implementation is the only kind that can catch an
 * encoding bug. If both sides built the message with the same function, an
 * error in it would cancel out and every test would pass while nothing
 * interoperated. `vectors.json` is what holds the two implementations to the
 * same answer, and `test/vectors.test.ts` is where that is checked.
 *
 * The rules here are normative in SPEC.md. Do not "improve" them: every one is
 * a rejection rule rather than a normalisation rule, because any gap between
 * what a client signs and what a server verifies is a bug generator.
 */

const encoder = new TextEncoder();

// --- field forms ----------------------------------------------------------

/** `[a-z0-9._-]{1,255}`, never `.` or `..`, never leading `.` */
export function isValidNamespace(value: string): boolean {
	if (!/^[a-z0-9._-]{1,255}$/.test(value)) return false;
	if (value === '.' || value === '..') return false;
	if (value.startsWith('.')) return false;
	return true;
}

/**
 * `ed25519-` + 64 lowercase hex: the algorithm tag, then the raw public key.
 *
 * Lowercase only. The server rejects an uppercase spelling rather than
 * lowercasing it, so this does too: a public key has no checksummed form to
 * accommodate.
 */
export function isValidOwner(value: string): boolean {
	return /^ed25519-[0-9a-f]{64}$/.test(value);
}

/** The owner a raw 32-byte Ed25519 public key names */
export function ownerFromPublicKey(publicKey: Uint8Array): string {
	if (publicKey.length !== 32) {
		throw new Error(
			`an Ed25519 public key is 32 bytes, this one is ${publicKey.length}`,
		);
	}
	return `ed25519-${toHex(publicKey).slice(2)}`;
}

/** `0` or `[1-9][0-9]*`. No leading zeros, no hex, no exponent, no sign */
export function isCanonicalCounter(value: string): boolean {
	return /^(0|[1-9][0-9]*)$/.test(value);
}

/** `any`, `none`, or a canonical counter */
export function isValidExpected(value: string): boolean {
	return value === 'any' || value === 'none' || isCanonicalCounter(value);
}

// --- the signed messages --------------------------------------------------

export type StoreInputs = {
	namespace: string;
	/** lowercase */
	owner: string;
	counter: string;
	expected: string;
	/** `0x` + 64 lowercase hex, SHA-256 of the payload */
	payloadHash: string;
};

/** six lines, joined with `\n`, no trailing newline */
export function storeMessage(inputs: StoreInputs): string {
	return [
		'waxdb store',
		`Namespace: ${inputs.namespace}`,
		`Owner: ${inputs.owner}`,
		`Counter: ${inputs.counter}`,
		`Expected: ${inputs.expected}`,
		`Data: ${inputs.payloadHash}`,
	].join('\n');
}

/** five lines */
export function deleteMessage(
	inputs: Omit<StoreInputs, 'payloadHash'>,
): string {
	return [
		'waxdb delete',
		`Namespace: ${inputs.namespace}`,
		`Owner: ${inputs.owner}`,
		`Counter: ${inputs.counter}`,
		`Expected: ${inputs.expected}`,
	].join('\n');
}

/** four lines */
export function readMessage(inputs: {
	namespace: string;
	owner: string;
	/** unix seconds */
	expires: string;
}): string {
	return [
		'waxdb read',
		`Namespace: ${inputs.namespace}`,
		`Owner: ${inputs.owner}`,
		`Expires: ${inputs.expires}`,
	].join('\n');
}

/**
 * The bytes a signer signs: the UTF-8 encoding of the message, as it is.
 *
 * No prefix and no pre-hash. Ed25519 hashes its input itself, and every field
 * is ASCII, so this is one byte per character.
 */
export function messageBytes(message: string): Uint8Array {
	return encoder.encode(message);
}

/**
 * A 64-byte Ed25519 signature as the wire carries it: `0x` + 128 lowercase
 * hex. Throws on any other length, because a signer that returns something
 * else is not doing Ed25519 and the server could only answer
 * `invalid_signature_format`.
 */
export function signatureToHex(signature: Uint8Array): string {
	if (signature.length !== 64) {
		throw new Error(
			`an Ed25519 signature is 64 bytes, the signer returned ${signature.length}`,
		);
	}
	return toHex(signature);
}

// --- the payload hash -----------------------------------------------------

/**
 * SHA-256 of the payload, as `0x` + 64 lowercase hex.
 *
 * It is the only hash in the protocol, and it is native everywhere, which is
 * what keeps a multi-megabyte write cheap (DECISIONS.md #17).
 *
 * `crypto.subtle` is **undefined in a browser outside a secure context**, so a
 * page served over plain `http://` on anything but localhost has to supply
 * `sha256` itself. The error below says so rather than failing as `undefined is
 * not an object`.
 */
export async function payloadHash(payload: Uint8Array): Promise<string> {
	if (typeof crypto === 'undefined' || crypto.subtle === undefined) {
		throw new Error(
			'crypto.subtle is unavailable, which usually means a browser outside a ' +
				'secure context (plain http:// on a host other than localhost). Serve ' +
				'over https, or pass a `sha256` implementation in the client options.',
		);
	}
	// copy into an exactly-sized buffer: `payload.buffer` may be a larger pool
	const view = new Uint8Array(payload.byteLength);
	view.set(payload);
	const digest = await crypto.subtle.digest('SHA-256', view);
	return toHex(new Uint8Array(digest));
}

export function toHex(bytes: Uint8Array): string {
	let out = '0x';
	for (const b of bytes) out += b.toString(16).padStart(2, '0');
	return out;
}
