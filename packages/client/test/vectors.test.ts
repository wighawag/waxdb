/**
 * The client, held to `vectors.json`.
 *
 * This is the file that makes the MIT/AGPL split safe. The client cannot
 * import the server's implementation of the wire format, so the two are
 * genuinely separate codebases that must nevertheless agree byte for byte. The
 * vectors are the contract between them, and a change to the encoding on
 * either side that does not update this file surfaces here rather than as
 * `signature_mismatch` in somebody's production.
 *
 * Ed25519 is deterministic, so the vectors pin the signature itself, and the
 * second half of this file holds the whole client to it: the pinned key goes in
 * as a signer, and what `WaxdbClient` puts on the wire has to be the pinned
 * signature, byte for byte.
 *
 * Note what is *not* imported below: anything from `@waxdb/server`.
 */
import {ed25519} from '@noble/curves/ed25519.js';
import {afterEach, describe, expect, it, vi} from 'vitest';
import vectorsDocument from '../../../vectors.json' with {type: 'json'};
import {WaxdbClient} from '../src/client.js';
import {
	deleteMessage,
	isCanonicalCounter,
	isValidExpected,
	isValidNamespace,
	isValidOwner,
	messageBytes,
	ownerFromPublicKey,
	payloadHash,
	readMessage,
	signatureToHex,
	storeMessage,
} from '../src/protocol.js';
import type {Signer} from '../src/types.js';

type Vector = (typeof vectorsDocument.vectors)[number] & {
	inputs: {
		namespace: string;
		owner: string;
		counter?: string;
		expected?: string;
		expires?: string;
		payload?: string;
		payloadHash?: string;
	};
};

const vectors = vectorsDocument.vectors as Vector[];
const refusals = vectorsDocument.refusals;

function fromHex(hex: string): Uint8Array {
	const body = hex.startsWith('0x') ? hex.slice(2) : hex;
	const out = new Uint8Array(body.length / 2);
	for (let i = 0; i < out.length; i++) {
		out[i] = parseInt(body.substring(i * 2, i * 2 + 2), 16);
	}
	return out;
}

/** the pinned key, as the signer an application would supply */
const seed = fromHex(vectorsDocument.privateKey);
const signer: Signer = {
	publicKey: ed25519.getPublicKey(seed),
	sign: (message) => ed25519.sign(message, seed),
};

describe('client agrees with vectors.json', () => {
	it('names the pinned owner from the pinned key', () => {
		expect(ownerFromPublicKey(signer.publicKey)).toBe(vectorsDocument.owner);
		expect(ownerFromPublicKey(fromHex(vectorsDocument.publicKey))).toBe(
			vectorsDocument.owner,
		);
	});

	it('covers all three intents', () => {
		expect(new Set(vectors.map((v) => v.intent))).toEqual(
			new Set(['store', 'delete', 'read']),
		);
	});

	for (const vector of vectors) {
		describe(vector.name, () => {
			it('builds the pinned message', async () => {
				const {namespace, owner} = vector.inputs;
				let message: string;
				if (vector.intent === 'store') {
					message = storeMessage({
						namespace,
						owner,
						counter: vector.inputs.counter!,
						expected: vector.inputs.expected!,
						payloadHash: await payloadHash(fromHex(vector.inputs.payload!)),
					});
				} else if (vector.intent === 'delete') {
					message = deleteMessage({
						namespace,
						owner,
						counter: vector.inputs.counter!,
						expected: vector.inputs.expected!,
					});
				} else {
					message = readMessage({
						namespace,
						owner,
						expires: vector.inputs.expires!,
					});
				}
				expect(message).toBe(vector.message);
			});

			/**
			 * What gets signed is the UTF-8 bytes of the message, with no prefix
			 * and no pre-hash, and signing them gives the pinned signature.
			 */
			it('signs the message bytes to the pinned signature', async () => {
				const bytes = messageBytes(vector.message);
				expect(bytes.length).toBe(vector.message.length);
				expect(signatureToHex(await signer.sign(bytes))).toBe(vector.signature);
			});

			if (vector.intent === 'store') {
				it('hashes the payload with SHA-256 to the pinned hash', async () => {
					expect(await payloadHash(fromHex(vector.inputs.payload!))).toBe(
						vector.inputs.payloadHash,
					);
				});
			}

			it('accepts the vector fields as canonical', () => {
				expect(isValidNamespace(vector.inputs.namespace)).toBe(true);
				expect(isValidOwner(vector.inputs.owner)).toBe(true);
				if (vector.inputs.counter !== undefined) {
					expect(isCanonicalCounter(vector.inputs.counter)).toBe(true);
				}
				if (vector.inputs.expected !== undefined) {
					expect(isValidExpected(vector.inputs.expected)).toBe(true);
				}
			});
		});
	}
});

/**
 * The same vectors, through the whole client.
 *
 * Building the right message is not enough if the client then signs something
 * else, hex-encodes it differently, or sends it under another header. So each
 * vector is replayed as the call an application would make, and the request
 * that reaches `fetch` is held to the pinned signature.
 */
describe('WaxdbClient puts the pinned signature on the wire', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	function capture(response: () => Response) {
		const requests: {url: string; method: string; headers: Headers}[] = [];
		const fetchImpl: typeof globalThis.fetch = async (input, init) => {
			requests.push({
				url: String(input),
				method: init?.method ?? 'GET',
				headers: new Headers(init?.headers),
			});
			return response();
		};
		return {requests, fetchImpl};
	}

	const written = () =>
		new Response(JSON.stringify({ok: true, counter: '0', deleted: false}), {
			status: 200,
			headers: {'Content-Type': 'application/json'},
		});
	const absent = () =>
		new Response(JSON.stringify({found: false}), {
			status: 404,
			headers: {'Content-Type': 'application/json'},
		});

	for (const vector of vectors) {
		it(vector.name, async () => {
			const {namespace} = vector.inputs;
			const {requests, fetchImpl} = capture(
				vector.intent === 'read' ? absent : written,
			);
			const options = {
				endpoint: 'https://waxdb.test',
				namespace,
				signer,
				fetch: fetchImpl,
			};

			if (vector.intent === 'store') {
				await new WaxdbClient(options).put(fromHex(vector.inputs.payload!), {
					counter: vector.inputs.counter!,
					expected: vector.inputs.expected!,
				});
			} else if (vector.intent === 'delete') {
				await new WaxdbClient(options).delete({
					counter: vector.inputs.counter!,
					expected: vector.inputs.expected!,
				});
			} else {
				// a read token's expiry is the clock plus a lifetime, so pin both
				vi.useFakeTimers({now: Number(vector.inputs.expires!) * 1000});
				await new WaxdbClient({
					...options,
					readTokenLifetimeSeconds: 0,
				}).get();
			}

			expect(requests).toHaveLength(1);
			const request = requests[0]!;
			// the storage key is `${namespace}/${owner}`, and so is the path
			expect(request.url).toBe(
				`https://waxdb.test/records/${vector.storageKey}`,
			);

			if (vector.intent === 'read') {
				expect(request.method).toBe('GET');
				expect(request.headers.get('waxdb-read-expires')).toBe(
					vector.inputs.expires,
				);
				expect(request.headers.get('waxdb-read-signature')).toBe(
					vector.signature,
				);
				return;
			}

			expect(request.method).toBe(vector.intent === 'store' ? 'PUT' : 'DELETE');
			expect(request.headers.get('waxdb-counter')).toBe(vector.inputs.counter);
			expect(request.headers.get('waxdb-expected')).toBe(
				vector.inputs.expected,
			);
			expect(request.headers.get('waxdb-signature')).toBe(vector.signature);
			expect(request.headers.get('waxdb-data-hash')).toBe(
				vector.intent === 'store' ? vector.inputs.payloadHash! : null,
			);
		});
	}
});

describe('client agrees with the refusals in vectors.json', () => {
	/**
	 * The client has no verifier, so the cryptographic refusals are the
	 * server's to enforce. The two syntactic ones are the client's too: it must
	 * not build a request the server is bound to reject.
	 */
	it('will not address an owner the server refuses as invalid_owner', () => {
		const invalid = refusals.filter((r) => r.expect.code === 'invalid_owner');
		expect(invalid.length).toBeGreaterThan(0);
		for (const refusal of invalid) {
			expect(isValidOwner(refusal.inputs.owner), refusal.name).toBe(false);
			expect(
				() =>
					new WaxdbClient({
						endpoint: 'https://waxdb.test',
						namespace: refusal.inputs.namespace,
						signer,
						owner: refusal.inputs.owner,
					}),
				refusal.name,
			).toThrow(/not a valid owner/);
		}
	});

	it('never spells a signature the way the server refuses', () => {
		const invalid = refusals.filter(
			(r) => r.expect.code === 'invalid_signature_format',
		);
		expect(invalid.length).toBeGreaterThan(0);
		for (const refusal of invalid) {
			const signature = signatureToHex(fromHex(refusal.signature));
			expect(signature).not.toBe(refusal.signature);
			expect(signature).toMatch(/^0x[0-9a-f]{128}$/);
		}
	});

	it('treats the cryptographic refusals as well-formed', () => {
		for (const refusal of refusals) {
			if (refusal.expect.code !== 'signature_mismatch') continue;
			expect(isValidOwner(refusal.inputs.owner), refusal.name).toBe(true);
		}
	});
});

describe('field forms are rejection rules', () => {
	it('rejects a non-canonical counter rather than normalising it', () => {
		for (const bad of ['0123', '', '+5', '1e3', '0x10', '1.0', ' 5', '-1']) {
			expect(isCanonicalCounter(bad), JSON.stringify(bad)).toBe(false);
		}
		expect(isCanonicalCounter('0')).toBe(true);
	});

	it('rejects namespaces the storage key could not survive', () => {
		for (const bad of [
			'',
			'.',
			'..',
			'.hidden',
			'A',
			'a/b',
			'a:b',
			'a b',
			'a'.repeat(256), // one byte over NAME_MAX
		]) {
			expect(isValidNamespace(bad), JSON.stringify(bad)).toBe(false);
		}
		expect(isValidNamespace('a'.repeat(255))).toBe(true);
	});

	it('rejects an owner that is not canonical rather than lowercasing it', () => {
		const owner = `ed25519-${'ab'.repeat(32)}`;
		expect(isValidOwner(owner)).toBe(true);
		for (const bad of [
			`ed25519-${'AB'.repeat(32)}`,
			`ED25519-${'ab'.repeat(32)}`,
			'ab'.repeat(32),
			`0x${'ab'.repeat(32)}`,
			`0x${'ab'.repeat(20)}`, // an ethereum address
			`ed25519-${'ab'.repeat(31)}`,
			`ed448-${'ab'.repeat(32)}`,
			'',
		]) {
			expect(isValidOwner(bad), JSON.stringify(bad)).toBe(false);
		}
	});

	it('names an owner only from a 32-byte key', () => {
		expect(() => ownerFromPublicKey(new Uint8Array(31))).toThrow(/32 bytes/);
		expect(() => signatureToHex(new Uint8Array(65))).toThrow(/64 bytes/);
	});
});
