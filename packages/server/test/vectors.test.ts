/**
 * The cross-implementation vectors (SPEC.md, "Cross-implementation vectors").
 *
 * The message encoding is the only thing keeping a client and the server in
 * agreement, and it has no external standard to fall back on. `vectors.json`
 * pins `(private key -> owner)` and `(inputs -> message -> signature)` and is
 * committed, so a change to the encoding that does not update it in the same
 * commit fails here rather than surfacing as `signature_mismatch` in
 * production.
 *
 * Three Ed25519 implementations meet in this file and none of them is taken on
 * trust: the server verifies with WebCrypto behind `delegated-identity`'s
 * pre-checks, the signatures are reproduced with `@noble/curves`, and Node's
 * OpenSSL (`node:crypto`) derives the key and checks every signature again.
 */
import crypto from 'node:crypto';
import {ed25519} from '@noble/curves/ed25519.js';
import {describe, expect, it} from 'vitest';
import vectorsDocument from '../../../vectors.json' with {type: 'json'};
import {
	deleteMessage,
	ed25519Owner,
	fromHex,
	isCanonicalOwner,
	isValidSignatureFormat,
	messageBytes,
	parseOwner,
	payloadHash,
	readMessage,
	storageKey,
	storeMessage,
	toHex,
	verifySignature,
} from '../src/protocol/index.js';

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
const seed = fromHex(vectorsDocument.privateKey);

/** Node's OpenSSL, as the implementation that shares nothing with the others */
const openssl = {
	/** the PKCS #8 wrapping of a raw Ed25519 seed (RFC 8410) */
	privateKey: crypto.createPrivateKey({
		key: Buffer.concat([
			Buffer.from('302e020100300506032b657004220420', 'hex'),
			Buffer.from(seed),
		]),
		format: 'der',
		type: 'pkcs8',
	}),
	publicKey(raw: Uint8Array) {
		return crypto.createPublicKey({
			key: {
				kty: 'OKP',
				crv: 'Ed25519',
				x: Buffer.from(raw).toString('base64url'),
			},
			format: 'jwk',
		});
	},
};

describe('vectors.json', () => {
	describe('private key -> owner', () => {
		it('derives the pinned public key and owner', () => {
			const publicKey = ed25519.getPublicKey(seed);
			expect(toHex(publicKey)).toBe(vectorsDocument.publicKey);
			expect(ed25519Owner(publicKey)).toBe(vectorsDocument.owner);
		});

		it('agrees with an independent derivation', () => {
			const jwk = crypto
				.createPublicKey(openssl.privateKey)
				.export({format: 'jwk'});
			expect(toHex(Buffer.from(jwk.x!, 'base64url'))).toBe(
				vectorsDocument.publicKey,
			);
		});

		it('parses the owner back into the pinned key', () => {
			expect(parseOwner(vectorsDocument.owner)).toEqual({
				algorithm: 'ed25519',
				publicKey: fromHex(vectorsDocument.publicKey),
			});
		});
	});

	it('has vectors for all three intents', () => {
		const intents = new Set(vectors.map((v) => v.intent));
		expect(intents).toEqual(new Set(['store', 'delete', 'read']));
	});

	for (const vector of vectors) {
		describe(vector.name, () => {
			it('is signed by the pinned owner', () => {
				expect(vector.inputs.owner).toBe(vectorsDocument.owner);
			});

			it('builds the pinned message', async () => {
				expect(await buildMessage(vector)).toBe(vector.message);
			});

			/**
			 * The signature covers the UTF-8 bytes of the message. Every charset
			 * is ASCII, so that is one byte per character and the same bytes in
			 * any encoding. Pinning it is what catches the day that stops being
			 * true.
			 */
			it('signs one byte per character', () => {
				expect(messageBytes(vector.message).length).toBe(vector.message.length);
			});

			it('verifies the pinned signature', async () => {
				expect(
					await verifySignature(
						vector.message,
						vector.signature,
						vector.inputs.owner,
					),
				).toBe(true);
			});

			/**
			 * Ed25519 is deterministic, so the signature is pinned and not just
			 * its validity: a signer that produces anything else is wrong.
			 */
			it('is the only signature a conforming signer produces', () => {
				const bytes = messageBytes(vector.message);
				expect(toHex(ed25519.sign(bytes, seed))).toBe(vector.signature);
				expect(
					toHex(new Uint8Array(crypto.sign(null, bytes, openssl.privateKey))),
				).toBe(vector.signature);
			});

			it('agrees with an independent verifier', () => {
				expect(
					crypto.verify(
						null,
						messageBytes(vector.message),
						openssl.publicKey(fromHex(vectorsDocument.publicKey)),
						fromHex(vector.signature),
					),
				).toBe(true);
			});

			it('builds the pinned storage key', () => {
				expect(storageKey(vector.inputs.namespace, vector.inputs.owner)).toBe(
					vector.storageKey,
				);
			});

			if (vector.intent === 'store') {
				it('hashes the payload to the pinned hash', async () => {
					const payload = fromHex(vector.inputs.payload!);
					expect(await payloadHash(payload)).toBe(vector.inputs.payloadHash);
				});
			}

			it('is not verifiable under a different message', async () => {
				const tampered = vector.message.replace(
					/Namespace: .*/,
					'Namespace: tampered',
				);
				expect(
					await verifySignature(
						tampered,
						vector.signature,
						vector.inputs.owner,
					),
				).toBe(false);
			});

			it('is not verifiable under a different owner', async () => {
				const stranger = ed25519Owner(
					ed25519.getPublicKey(new Uint8Array(32).fill(7)),
				);
				expect(
					await verifySignature(vector.message, vector.signature, stranger),
				).toBe(false);
			});
		});
	}

	/**
	 * The `waxdb store` / `waxdb delete` / `waxdb read` header lines are what
	 * give the three intents different bytes, so a signature for one can never
	 * authorise another. This is the job a version field would otherwise do
	 * (DECISIONS.md #6).
	 */
	it('gives the three intents different bytes for the same fields', async () => {
		const common = {namespace: 'app', owner: vectorsDocument.owner};
		const store = storeMessage({
			...common,
			counter: '1',
			expected: 'any',
			payloadHash: `0x${'cd'.repeat(32)}`,
		});
		const remove = deleteMessage({...common, counter: '1', expected: 'any'});
		const read = readMessage({...common, expires: '1'});

		const messages = [store, remove, read];
		expect(new Set(messages).size).toBe(3);

		// and a signature for one verifies for that one alone
		for (const signed of messages) {
			const signature = toHex(ed25519.sign(messageBytes(signed), seed));
			for (const candidate of messages) {
				expect(await verifySignature(candidate, signature, common.owner)).toBe(
					candidate === signed,
				);
			}
		}
	});

	it('has the line counts SPEC.md fixes', () => {
		for (const vector of vectors) {
			const expectedLines =
				vector.intent === 'store' ? 6 : vector.intent === 'delete' ? 5 : 4;
			expect(vector.message.split('\n')).toHaveLength(expectedLines);
			expect(vector.message.endsWith('\n')).toBe(false);
		}
	});
});

// ---------------------------------------------------------------------------
// The refusals (SPEC.md, "Digest and verification")
// ---------------------------------------------------------------------------

const Point = ed25519.Point;
/** the group order L = 2^252 + 27742317777372353535851937790883648493 */
const L = 2n ** 252n + 27742317777372353535851937790883648493n;

function littleEndian(bytes: Uint8Array): bigint {
	let n = 0n;
	for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]!);
	return n;
}

/**
 * Whether `[S]B = R + [h]A` holds, with the points decoded the permissive way
 * and `S` taken modulo `L`: the verification equation and none of the
 * pre-checks, i.e. what a verifier that skipped them would compute.
 */
function equationHolds(
	owner: string,
	message: string,
	signature: string,
): boolean {
	const A = fromHex(owner.slice('ed25519-'.length));
	const raw = fromHex(signature);
	const R = raw.subarray(0, 32);
	const S = littleEndian(raw.subarray(32)) % L;
	const h =
		littleEndian(
			crypto
				.createHash('sha512')
				.update(R)
				.update(A)
				.update(messageBytes(message))
				.digest(),
		) % L;
	const left = S === 0n ? Point.ZERO : Point.BASE.multiply(S);
	const hA = h === 0n ? Point.ZERO : Point.fromBytes(A, true).multiplyUnsafe(h);
	return left.equals(Point.fromBytes(R, true).add(hA));
}

describe('vectors.json refusals', () => {
	it('covers every refusal SPEC.md names', () => {
		expect(refusals.map((r) => r.name)).toEqual([
			'S is not below the group order',
			'the owner key A is a point of small order',
			'the signature point R is a point of small order',
			'the owner is uppercase',
			'the signature is uppercase',
		]);
	});

	for (const refusal of refusals) {
		describe(refusal.name, () => {
			it('is the delete message of its inputs', () => {
				expect(deleteMessage(refusal.inputs)).toBe(refusal.message);
			});

			if (refusal.expect.code === 'invalid_owner') {
				it('is refused as an owner, before anything is verified', () => {
					expect(refusal.expect.status).toBe(400);
					expect(isCanonicalOwner(refusal.inputs.owner)).toBe(false);
					expect(parseOwner(refusal.inputs.owner)).toBeNull();
				});

				/** so a server that lowercased it would have stored the write */
				it('would verify if the owner were lowercased', async () => {
					const lowered = refusal.inputs.owner.toLowerCase();
					expect(
						await verifySignature(
							deleteMessage({...refusal.inputs, owner: lowered}),
							refusal.signature,
							lowered,
						),
					).toBe(true);
				});
			} else if (refusal.expect.code === 'invalid_signature_format') {
				it('is refused as a format, before anything is verified', () => {
					expect(refusal.expect.status).toBe(400);
					expect(isCanonicalOwner(refusal.inputs.owner)).toBe(true);
					expect(isValidSignatureFormat(refusal.signature)).toBe(false);
				});

				/** so a server that lowercased it would have stored the write */
				it('would verify if the signature were lowercased', async () => {
					expect(
						await verifySignature(
							refusal.message,
							refusal.signature.toLowerCase(),
							refusal.inputs.owner,
						),
					).toBe(true);
				});
			} else {
				it('is well-formed, so it is not refused on syntax', () => {
					expect(refusal.expect).toEqual({
						status: 401,
						code: 'signature_mismatch',
					});
					expect(isCanonicalOwner(refusal.inputs.owner)).toBe(true);
					expect(isValidSignatureFormat(refusal.signature)).toBe(true);
				});

				/**
				 * The reason the pre-checks are normative rather than advisory: the
				 * arithmetic is satisfied, so a verifier without them says yes.
				 */
				it('satisfies the verification equation', () => {
					expect(
						equationHolds(
							refusal.inputs.owner,
							refusal.message,
							refusal.signature,
						),
					).toBe(true);
				});

				it('is refused all the same', async () => {
					expect(
						await verifySignature(
							refusal.message,
							refusal.signature,
							refusal.inputs.owner,
						),
					).toBe(false);
				});
			}
		});
	}

	it('pins an S that really is at or above the group order', () => {
		const refusal = refusals.find(
			(r) => r.name === 'S is not below the group order',
		)!;
		const S = littleEndian(fromHex(refusal.signature).subarray(32));
		expect(S >= L).toBe(true);

		// subtracting L gives back the one valid signature of the message
		let canonical = S - L;
		const raw = fromHex(refusal.signature);
		for (let i = 32; i < 64; i++) {
			raw[i] = Number(canonical & 0xffn);
			canonical >>= 8n;
		}
		expect(toHex(raw)).toBe(
			toHex(ed25519.sign(messageBytes(refusal.message), seed)),
		);
	});

	it('pins small-order points for A and R', () => {
		const smallA = refusals.find(
			(r) => r.name === 'the owner key A is a point of small order',
		)!;
		const smallR = refusals.find(
			(r) => r.name === 'the signature point R is a point of small order',
		)!;
		const A = fromHex(smallA.inputs.owner.slice('ed25519-'.length));
		const R = fromHex(smallR.signature).subarray(0, 32);
		expect(Point.fromBytes(A, true).isSmallOrder()).toBe(true);
		expect(Point.fromBytes(R, true).isSmallOrder()).toBe(true);
		// the small-order R is by the real key, so only R is at fault
		expect(smallR.inputs.owner).toBe(vectorsDocument.owner);
	});

	/**
	 * With A of order 1 the equation holds whatever was signed, so the pinned
	 * signature authorises every message under that owner. Nothing else in this
	 * file is as good an argument for the check.
	 */
	it('pins a small-order A whose signature fits every message', () => {
		const refusal = refusals.find(
			(r) => r.name === 'the owner key A is a point of small order',
		)!;
		for (const message of ['', 'anything at all', refusal.message + '!']) {
			expect(
				equationHolds(refusal.inputs.owner, message, refusal.signature),
			).toBe(true);
		}
	});
});

async function buildMessage(vector: Vector): Promise<string> {
	const {namespace, owner} = vector.inputs;
	if (vector.intent === 'store') {
		return storeMessage({
			namespace,
			owner,
			counter: vector.inputs.counter!,
			expected: vector.inputs.expected!,
			payloadHash: await payloadHash(fromHex(vector.inputs.payload!)),
		});
	}
	if (vector.intent === 'delete') {
		return deleteMessage({
			namespace,
			owner,
			counter: vector.inputs.counter!,
			expected: vector.inputs.expected!,
		});
	}
	return readMessage({namespace, owner, expires: vector.inputs.expires!});
}
