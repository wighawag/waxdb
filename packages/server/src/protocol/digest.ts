/**
 * The payload hash, and the hex the wire uses (SPEC.md, "Digest and
 * verification"; DECISIONS.md #17 and #21).
 *
 * `SHA-256` covers the payload, which is the only thing in the protocol whose
 * cost scales. It is native in Workers, browsers and Node: 10 MiB costs 5.1 ms
 * in a Worker, which is what lets a 10 MiB write fit inside the free plan's
 * 10 ms CPU budget.
 *
 * It is the only protocol hash. The signed message is not pre-hashed: Ed25519
 * signs its bytes directly and hashes them internally (see `verify.ts`). The
 * keccak that EIP-191 once forced on the message left with secp256k1.
 */

const encoder = new TextEncoder();

/** `0x` followed by lowercase hex */
export function toHex(bytes: Uint8Array): string {
	let out = '0x';
	for (const b of bytes) out += b.toString(16).padStart(2, '0');
	return out;
}

/**
 * Decodes hex, with or without a leading `0x`.
 *
 * Validates nothing: every caller has already matched the string against its
 * field form, which is where a malformed value becomes an error.
 */
export function fromHex(hex: string): Uint8Array {
	const body = hex.startsWith('0x') ? hex.slice(2) : hex;
	const out = new Uint8Array(body.length / 2);
	for (let i = 0; i < out.length; i++) {
		out[i] = parseInt(body.substring(i * 2, i * 2 + 2), 16);
	}
	return out;
}

/**
 * The bytes a signature covers: the UTF-8 encoding of the message.
 *
 * Every field's charset is ASCII, so this is one byte per character and the
 * same bytes in any encoding a client might reach for.
 */
export function messageBytes(message: string): Uint8Array {
	return encoder.encode(message);
}

/**
 * SHA-256 of the payload, as it appears on the `Data:` line.
 *
 * Async because `crypto.subtle.digest` is, which is the one ergonomic cost of
 * decision 17. `crypto.subtle` is a global in workerd, in Node 18+ and in any
 * browser secure context.
 */
export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
	// `bytes.buffer` may be a larger pooled buffer, so copy this view's own
	// window rather than hashing whatever else happens to share it
	const view = new Uint8Array(bytes.byteLength);
	view.set(bytes);
	return new Uint8Array(await crypto.subtle.digest('SHA-256', view));
}

export async function payloadHash(bytes: Uint8Array): Promise<string> {
	return toHex(await sha256(bytes));
}
