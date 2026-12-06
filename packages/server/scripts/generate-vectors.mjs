/**
 * Regenerates the repo-root `vectors.json`.
 *
 *   pnpm --filter @waxdb/server run vectors
 *
 * The vectors pin `(private key -> owner)` and `(inputs -> message ->
 * signature)`, which is the only thing keeping a client and the server in
 * agreement about the encoding, and it has no external standard to fall back
 * on. Ed25519 signing is deterministic, so the signature itself is pinned and
 * not only its validity. A change to the encoding that does not update these in
 * the same commit surfaces only as `signature_mismatch` in production, so
 * `vectors.test.ts` fails the build instead.
 *
 * Messages come from the server's own implementation. Signatures come from
 * `@noble/curves`, are checked byte for byte against Node's OpenSSL, and are
 * then verified by the server's own `verifySignature` (WebCrypto behind the
 * `delegated-identity` pre-checks). A vector where any of the three disagree
 * cannot be generated, so the file is a cross-check and not just a snapshot.
 *
 * The refusals are signatures and owners a verifier MUST reject (SPEC.md,
 * "Digest and verification"). The three cryptographic ones are built so that
 * the verification equation `[S]B = R + [h]A` actually holds, which is checked
 * below: a verifier without the pre-checks accepts them, and that is exactly
 * why the pre-checks are normative.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ed25519} from '@noble/curves/ed25519.js';
import {
	deleteMessage,
	ed25519Owner,
	isCanonicalOwner,
	isValidSignatureFormat,
	payloadHash,
	readMessage,
	storageKey,
	storeMessage,
	toHex,
	verifySignature,
} from '../dist/esm/protocol/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.join(here, '../../../vectors.json');

const encoder = new TextEncoder();
const hexOf = (bytes) => toHex(bytes);
const unhex = (hex) =>
	Uint8Array.from(Buffer.from(hex.replace(/^0x/, ''), 'hex'));

/**
 * Fixed, so the file is reproducible. Never used for anything real.
 *
 * This is the 32-byte seed RFC 8032 calls the private key, the form every
 * library takes, and not the expanded scalar derived from it.
 */
const PRIVATE_KEY =
	'0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const seed = unhex(PRIVATE_KEY);
const publicKey = ed25519.getPublicKey(seed);
const owner = ed25519Owner(publicKey);

// --- an independent signer: Node's OpenSSL ---------------------------------

/** the PKCS #8 wrapping of a raw Ed25519 seed (RFC 8410) */
const PKCS8_ED25519_PREFIX = Buffer.from(
	'302e020100300506032b657004220420',
	'hex',
);
const opensslKey = crypto.createPrivateKey({
	key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(seed)]),
	format: 'der',
	type: 'pkcs8',
});
const opensslPublicKey = Buffer.from(
	crypto.createPublicKey(opensslKey).export({format: 'jwk'}).x,
	'base64url',
);
if (!opensslPublicKey.equals(Buffer.from(publicKey))) {
	throw new Error('noble and OpenSSL derive different public keys');
}

async function sign(message) {
	const bytes = encoder.encode(message);
	const signature = hexOf(ed25519.sign(bytes, seed));
	const again = hexOf(new Uint8Array(crypto.sign(null, bytes, opensslKey)));
	if (signature !== again) {
		throw new Error(`noble and OpenSSL sign differently:\n${message}`);
	}
	if (!(await verifySignature(message, signature, owner))) {
		throw new Error(`the server does not verify its own vector:\n${message}`);
	}
	return signature;
}

// --- the vectors ------------------------------------------------------------

/** every byte value, so no vector can hide a re-encoding bug */
const allBytes = new Uint8Array(256);
for (let i = 0; i < 256; i++) allBytes[i] = i;

const cases = [
	{
		name: 'store, minimal',
		intent: 'store',
		namespace: 'app',
		counter: '0',
		expected: 'any',
		payload: new Uint8Array(0),
	},
	{
		name: 'store, millisecond counter',
		intent: 'store',
		namespace: 'my.app-name_v2',
		counter: '1756290000000',
		expected: 'any',
		payload: encoder.encode('hello waxdb'),
	},
	{
		name: 'store, expected none',
		intent: 'store',
		namespace: 'app.scope-1',
		counter: '1',
		expected: 'none',
		payload: encoder.encode('{"first":"push"}'),
	},
	{
		name: 'store, expected an exact counter',
		intent: 'store',
		namespace: 'app.scope-1',
		counter: '1756290000001',
		expected: '1756290000000',
		payload: encoder.encode('conditional'),
	},
	{
		name: 'store, every byte value',
		intent: 'store',
		namespace: 'binary',
		counter: '42',
		expected: 'any',
		payload: allBytes,
	},
	{
		name: 'store, namespace using the whole charset',
		intent: 'store',
		namespace: 'abcdefghijklmnopqrstuvwxyz0123456789._-',
		counter: '7',
		expected: 'any',
		payload: encoder.encode('charset'),
	},
	{
		name: 'delete, minimal',
		intent: 'delete',
		namespace: 'app',
		counter: '1756290000002',
		expected: 'any',
	},
	{
		name: 'delete, expected an exact counter',
		intent: 'delete',
		namespace: 'app.scope-1',
		counter: '99',
		expected: '98',
	},
	{
		name: 'read token',
		intent: 'read',
		namespace: 'app',
		expires: '1756290000',
	},
	{
		name: 'read token, expires zero',
		intent: 'read',
		namespace: 'app',
		expires: '0',
	},
];

const vectors = [];

for (const testCase of cases) {
	const inputs = {
		namespace: testCase.namespace,
		owner,
	};
	let message;

	if (testCase.intent === 'store') {
		const hash = await payloadHash(testCase.payload);
		inputs.counter = testCase.counter;
		inputs.expected = testCase.expected;
		inputs.payload = hexOf(testCase.payload);
		inputs.payloadHash = hash;
		message = storeMessage({
			namespace: testCase.namespace,
			owner,
			counter: testCase.counter,
			expected: testCase.expected,
			payloadHash: hash,
		});
	} else if (testCase.intent === 'delete') {
		inputs.counter = testCase.counter;
		inputs.expected = testCase.expected;
		message = deleteMessage({
			namespace: testCase.namespace,
			owner,
			counter: testCase.counter,
			expected: testCase.expected,
		});
	} else {
		inputs.expires = testCase.expires;
		message = readMessage({
			namespace: testCase.namespace,
			owner,
			expires: testCase.expires,
		});
	}

	vectors.push({
		name: testCase.name,
		intent: testCase.intent,
		inputs,
		storageKey: storageKey(testCase.namespace, owner),
		message,
		signature: await sign(message),
	});
}

// --- the refusals -----------------------------------------------------------

const Point = ed25519.Point;
/** the group order L = 2^252 + 27742317777372353535851937790883648493 */
const L = Point.Fn.ORDER;

const littleEndian = (bytes) => {
	let n = 0n;
	for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]);
	return n;
};
const scalarBytes = (n) => {
	const out = new Uint8Array(32);
	for (let i = 0; i < 32; i++) {
		out[i] = Number(n & 0xffn);
		n >>= 8n;
	}
	if (n !== 0n) throw new Error('scalar does not fit in 32 bytes');
	return out;
};
const concat = (...parts) =>
	Uint8Array.from(Buffer.concat(parts.map((p) => Buffer.from(p))));

/** `h = SHA-512(R || A || M) mod L`, the challenge of RFC 8032 section 5.1.7 */
function challenge(R, A, message) {
	const digest = crypto
		.createHash('sha512')
		.update(R)
		.update(A)
		.update(encoder.encode(message))
		.digest();
	return littleEndian(digest) % L;
}

/**
 * Whether `[S]B = R + [h]A` holds, decoding the points the permissive way
 * (ZIP-215) and taking `S` modulo `L` as the group does.
 *
 * This is the equation with none of the pre-checks, i.e. what a verifier that
 * skipped them would compute. Each cryptographic refusal must satisfy it, or it
 * would be refused for being wrong rather than for the reason it is here.
 */
function equationHolds(A, message, signature) {
	const R = signature.subarray(0, 32);
	const S = littleEndian(signature.subarray(32)) % L;
	const h = challenge(R, A, message);
	const left = S === 0n ? Point.ZERO : Point.BASE.multiply(S);
	const hA = h === 0n ? Point.ZERO : Point.fromBytes(A, true).multiplyUnsafe(h);
	return left.equals(Point.fromBytes(R, true).add(hA));
}

/** the identity, the point of order 1: y = 1, x = 0 */
const IDENTITY = Point.ZERO.toBytes();
if (hexOf(IDENTITY) !== `0x01${'00'.repeat(31)}`) {
	throw new Error('unexpected encoding of the identity');
}

/**
 * Every refusal is a delete, so it can be sent to a server as it stands: no
 * body, three headers. None of them can ever be stored.
 */
const refusalInputs = {
	namespace: 'app',
	counter: '1756290000003',
	expected: 'any',
};

const refusals = [];

async function refuse({name, reason, refusedOwner, signature, check, expect}) {
	const inputs = {...refusalInputs, owner: refusedOwner};
	const message = deleteMessage(inputs);
	const built = signature(message);
	const signatureHex = typeof built === 'string' ? built : hexOf(built);

	check?.(message, built);

	// and the server must agree with what this file claims
	if (expect.code === 'invalid_owner') {
		if (isCanonicalOwner(refusedOwner))
			throw new Error(`${name}: owner accepted`);
	} else if (expect.code === 'invalid_signature_format') {
		if (isValidSignatureFormat(signatureHex))
			throw new Error(`${name}: format accepted`);
	} else {
		if (
			!isCanonicalOwner(refusedOwner) ||
			!isValidSignatureFormat(signatureHex)
		) {
			throw new Error(`${name}: refused on syntax, not by the pre-checks`);
		}
		if (await verifySignature(message, signatureHex, refusedOwner)) {
			throw new Error(`${name}: the server verified it`);
		}
	}

	refusals.push({
		name,
		reason,
		inputs,
		message,
		signature: signatureHex,
		expect,
	});
}

const MISMATCH = {status: 401, code: 'signature_mismatch'};

// 1. S >= L. The honest signature with L added to S: [S + L]B = [S]B, so the
//    equation still holds and one message has two signatures.
await refuse({
	name: 'S is not below the group order',
	reason:
		'The valid signature of this message with L added to S. [S + L]B = [S]B, ' +
		'so the verification equation still holds and a verifier that does not ' +
		'check S < L accepts a second signature for the same message.',
	refusedOwner: owner,
	signature: (message) => {
		const honest = ed25519.sign(encoder.encode(message), seed);
		const S = littleEndian(honest.subarray(32)) + L;
		return concat(honest.subarray(0, 32), scalarBytes(S));
	},
	check: (message, signature) => {
		if (littleEndian(signature.subarray(32)) < L)
			throw new Error('S is canonical');
		if (!equationHolds(publicKey, message, signature)) {
			throw new Error('S >= L: the equation does not hold');
		}
	},
	expect: MISMATCH,
});

// 2. A of small order. With A the identity, [h]A vanishes whatever the message,
//    so (R = [s]B, S = s) satisfies the equation for EVERY message: a universal
//    forgery, with no private key involved.
await refuse({
	name: 'the owner key A is a point of small order',
	reason:
		'The owner is the identity, the point of order 1. [h]A is then the ' +
		'identity whatever the message, so R = [s]B with S = s satisfies the ' +
		'verification equation for every message and no private key exists or is ' +
		'needed. Here s = 1, so R is the base point.',
	refusedOwner: ed25519Owner(IDENTITY),
	signature: () => concat(Point.BASE.toBytes(), scalarBytes(1n)),
	check: (message, signature) => {
		if (!Point.fromBytes(IDENTITY, true).isSmallOrder())
			throw new Error('A is not small order');
		if (!equationHolds(IDENTITY, message, signature)) {
			throw new Error('small-order A: the equation does not hold');
		}
		// and it holds for a message nobody chose, which is the whole problem
		if (!equationHolds(IDENTITY, 'anything at all', signature)) {
			throw new Error('small-order A: not a universal forgery');
		}
	},
	expect: MISMATCH,
});

// 3. R of small order. With R the identity the equation is [S]B = [h]A, which
//    the key holder solves with S = h * a. A real signature by the real key,
//    which verifiers disagree on.
await refuse({
	name: 'the signature point R is a point of small order',
	reason:
		'R is the identity, and S = h * a mod L for the real private scalar a, so ' +
		'[S]B = R + [h]A holds: the key holder made it. Implementations disagree ' +
		'on whether a small-order R is acceptable, so it is refused everywhere.',
	refusedOwner: owner,
	signature: (message) => {
		const {scalar} = ed25519.utils.getExtendedPublicKey(seed);
		const h = challenge(IDENTITY, publicKey, message);
		return concat(IDENTITY, scalarBytes((h * scalar) % L));
	},
	check: (message, signature) => {
		if (littleEndian(signature.subarray(32)) >= L)
			throw new Error('S is not canonical');
		if (!equationHolds(publicKey, message, signature)) {
			throw new Error('small-order R: the equation does not hold');
		}
	},
	expect: MISMATCH,
});

// 4. An uppercase owner. The signature is the valid one for the lowercase
//    spelling, so a server that lowercased the owner would accept this write.
const uppercaseOwner = `ed25519-${owner.slice('ed25519-'.length).toUpperCase()}`;
await refuse({
	name: 'the owner is uppercase',
	reason:
		'The same key spelled in uppercase hex, with the signature the lowercase ' +
		'spelling would need. The owner is rejected, never lowercased: a server ' +
		'that normalised it would store this.',
	refusedOwner: uppercaseOwner,
	signature: () =>
		hexOf(
			ed25519.sign(
				encoder.encode(deleteMessage({...refusalInputs, owner})),
				seed,
			),
		),
	expect: {status: 400, code: 'invalid_owner'},
});

// 5. An uppercase signature. Valid, and spelled in uppercase hex.
await refuse({
	name: 'the signature is uppercase',
	reason:
		'The valid signature of this message spelled in uppercase hex. A ' +
		'signature has one encoding, so it is rejected, never lowercased.',
	refusedOwner: owner,
	signature: (message) =>
		`0x${hexOf(ed25519.sign(encoder.encode(message), seed))
			.slice(2)
			.toUpperCase()}`,
	expect: {status: 400, code: 'invalid_signature_format'},
});

// --- the file ---------------------------------------------------------------

const document = {
	$comment:
		'Cross-implementation vectors for the waxdb signed message. See SPEC.md, ' +
		'"Cross-implementation vectors". Regenerate with `pnpm --filter ' +
		'@waxdb/server run vectors`. A change to the encoding that does not update ' +
		'this file in the same commit surfaces only as signature_mismatch in ' +
		'production.',
	algorithms: {
		payload: 'SHA-256',
		signature:
			'Ed25519 (RFC 8032, pure: not Ed25519ph, no context) over the UTF-8 ' +
			'bytes of the message. Deterministic, so every signature here is the ' +
			'only one a conforming signer can produce.',
	},
	privateKey: PRIVATE_KEY,
	$privateKey:
		'The 32-byte seed RFC 8032 calls the private key. Fixed so this file is ' +
		'reproducible, and never used for anything real.',
	publicKey: hexOf(publicKey),
	owner,
	vectors,
	$refusals:
		'Requests a server MUST refuse, each a DELETE of its inputs with ' +
		'`signature` as Waxdb-Signature, answered with `expect`. The ' +
		'signature_mismatch ones are well-formed and satisfy the Ed25519 ' +
		'verification equation: only the pre-checks of SPEC.md, "Digest and ' +
		'verification", refuse them.',
	refusals,
};

fs.writeFileSync(target, JSON.stringify(document, null, '\t') + '\n');
console.log(
	`wrote ${target} (${vectors.length} vectors, ${refusals.length} refusals)`,
);
