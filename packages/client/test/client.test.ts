/**
 * The client against a real server.
 *
 * `@waxdb/server` is a devDependency here, used only to stand a server up in
 * this process. Nothing in the published package imports it, so the MIT
 * distribution contains no AGPL code: testing against software is not
 * deriving from it.
 *
 * That arrangement is exactly what makes these tests worth having. The client
 * builds every message from its own implementation, and the server verifies
 * with its own. A round trip passing here means two independent codebases
 * agree, which is the only kind of agreement worth asserting.
 */
import {ed25519} from '@noble/curves/ed25519.js';
import {beforeEach, describe, expect, it} from 'vitest';
import {createServer, type Env, type Meta, type Storage} from '@waxdb/server';
import {WaxdbClient} from '../src/client.js';
import {WaxdbError} from '../src/errors.js';
import type {Signer} from '../src/types.js';

/**
 * What an application supplies: a public key and a way to sign bytes.
 *
 * `@noble/curves` here, and the server verifies with WebCrypto, so a round trip
 * also crosses two Ed25519 implementations.
 */
function randomSigner(): Signer {
	const seed = ed25519.utils.randomSecretKey();
	return {
		publicKey: ed25519.getPublicKey(seed),
		sign: (message) => ed25519.sign(message, seed),
	};
}

function ownerOf(signer: Signer): string {
	return `ed25519-${Buffer.from(signer.publicKey).toString('hex')}`;
}

class MemoryStorage implements Storage {
	readonly records = new Map<string, {payload: Uint8Array; meta: Meta}>();

	async head(key: string) {
		return this.records.get(key)?.meta ?? null;
	}
	async get(key: string) {
		const found = this.records.get(key);
		if (!found) return null;
		const payload = found.payload;
		return {
			...found.meta,
			payload: new ReadableStream({
				start(c) {
					c.enqueue(payload);
					c.close();
				},
			}),
		};
	}
	async put(key: string, payload: Uint8Array, meta: Meta) {
		this.records.set(key, {payload: payload.slice(), meta: {...meta}});
	}
	async delete(key: string) {
		this.records.delete(key);
	}
}

function stand(options: {publicReads?: boolean} = {}) {
	const storage = new MemoryStorage();
	const env: Env = options.publicReads ? {PUBLIC_READS: 'true'} : {};
	const app = createServer<Env>({getStorage: () => storage, getEnv: () => env});
	const fetchImpl: typeof globalThis.fetch = async (input, init) =>
		app.fetch(new Request(input as never, init as never));
	return {storage, fetchImpl};
}

const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);

let signer: Signer;
let namespace: string;
let counter = 0;
const next = () => String(++counter + 1_000_000);

beforeEach(() => {
	signer = randomSigner();
	namespace = 'client.test';
});

function client(
	options: {publicReads?: boolean; authenticatedReads?: boolean} = {},
) {
	const {fetchImpl} = stand({publicReads: options.publicReads});
	return new WaxdbClient({
		endpoint: 'http://localhost',
		namespace,
		signer,
		authenticatedReads: options.authenticatedReads,
		fetch: fetchImpl,
	});
}

describe('round trip', () => {
	it('writes and reads a payload byte for byte', async () => {
		const c = client();
		const payload = new Uint8Array(256);
		for (let i = 0; i < 256; i++) payload[i] = i;

		const written = await c.put(payload, {counter: next()});
		expect(written.ok).toBe(true);

		const read = await c.get();
		expect(read.found).toBe(true);
		if (!read.found || read.notModified) throw new Error('expected a record');
		expect([...read.payload]).toEqual([...payload]);
		expect(read.deleted).toBe(false);
	});

	it('reports absence as found: false, not as an error', async () => {
		expect(await client().get()).toEqual({found: false});
	});

	it('stores an empty payload as a record rather than a tombstone', async () => {
		const c = client();
		await c.put(new Uint8Array(0), {counter: next()});
		const read = await c.get();
		if (!read.found || read.notModified) throw new Error('expected a record');
		expect(read.deleted).toBe(false);
		expect(read.payload.byteLength).toBe(0);
	});

	it("derives the owner from the signer's public key", () => {
		const owner = client().owner();
		expect(owner).toBe(ownerOf(signer));
		expect(owner).toMatch(/^ed25519-[0-9a-f]{64}$/);
	});

	it('stores the signature as 64 bytes of lowercase hex', async () => {
		const c = client();
		await c.put(bytes('signed'), {counter: next()});
		const meta = await c.head();
		if (!meta.found) throw new Error('expected metadata');
		expect(meta.signature).toMatch(/^0x[0-9a-f]{128}$/);
	});

	/** a signer is free to be asynchronous, as WebCrypto is */
	it('accepts a signer that signs asynchronously', async () => {
		const {fetchImpl} = stand();
		const c = new WaxdbClient({
			endpoint: 'http://localhost',
			namespace,
			signer: {
				publicKey: signer.publicKey,
				sign: async (message) => signer.sign(message),
			},
			fetch: fetchImpl,
		});
		expect((await c.put(bytes('async'), {counter: next()})).ok).toBe(true);
		expect((await c.get()).found).toBe(true);
	});
});

describe('conditional reads', () => {
	it('reports notModified for an unchanged record', async () => {
		const c = client();
		const written = await c.put(bytes('cached'), {counter: next()});
		if (!written.ok) throw new Error('write failed');

		const read = await c.get({ifNoneMatch: written.counter});
		expect(read).toEqual({
			found: true,
			notModified: true,
			counter: written.counter,
		});
	});

	it('returns the body when the counter moved on', async () => {
		const c = client();
		const first = await c.put(bytes('old'), {counter: next()});
		if (!first.ok) throw new Error('write failed');
		await c.put(bytes('new'), {counter: next()});

		const read = await c.get({ifNoneMatch: first.counter});
		if (!read.found || read.notModified) throw new Error('expected a body');
		expect(text(read.payload)).toBe('new');
	});

	it('head returns metadata without a payload', async () => {
		const c = client();
		const written = await c.put(bytes('head me'), {counter: next()});
		if (!written.ok) throw new Error('write failed');

		const meta = await c.head();
		expect(meta.found).toBe(true);
		if (!meta.found) throw new Error('expected metadata');
		expect(meta.counter).toBe(written.counter);
		expect(meta.deleted).toBe(false);
		expect(meta.dataHash).toMatch(/^0x[0-9a-f]{64}$/);
	});
});

describe('conflicts are results, not exceptions', () => {
	it('returns counter_not_increasing with the current record', async () => {
		const c = client();
		await c.put(bytes('first'), {counter: '5000'});

		const stale = await c.put(bytes('stale'), {counter: '4000'});
		expect(stale.ok).toBe(false);
		if (stale.ok) throw new Error('expected a conflict');
		expect(stale.error.code).toBe('counter_not_increasing');
		expect(stale.current).toEqual({
			found: true,
			counter: '5000',
			deleted: false,
		});
	});

	it('returns precondition_failed for a stale expected', async () => {
		const c = client();
		await c.put(bytes('first'), {counter: '5000'});

		const conflicted = await c.put(bytes('second'), {
			counter: '6000',
			expected: 'none',
		});
		if (conflicted.ok) throw new Error('expected a conflict');
		expect(conflicted.error.code).toBe('precondition_failed');
	});

	it('applies an exact-counter precondition', async () => {
		const c = client();
		await c.put(bytes('first'), {counter: '5000'});
		const ok = await c.put(bytes('second'), {
			counter: '6000',
			expected: '5000',
		});
		expect(ok.ok).toBe(true);
	});
});

describe('delete', () => {
	it('writes a tombstone that reads back as a record', async () => {
		const c = client();
		await c.put(bytes('doomed'), {counter: '5000'});
		const removed = await c.delete({counter: '6000'});
		expect(removed).toEqual({ok: true, counter: '6000', deleted: true});

		const read = await c.get();
		if (!read.found || read.notModified)
			throw new Error('expected a tombstone');
		expect(read.deleted).toBe(true);
		expect(read.payload.byteLength).toBe(0);
		// a tombstone has no signed Data: line, so no hash is reported
		expect(read.dataHash).toBeUndefined();
	});

	it('keeps the high-water mark, so an old write cannot be replayed', async () => {
		const c = client();
		await c.put(bytes('a'), {counter: '5000'});
		await c.delete({counter: '6000'});

		const replay = await c.put(bytes('replayed'), {counter: '5500'});
		if (replay.ok) throw new Error('replay should have been rejected');
		expect(replay.error.code).toBe('counter_not_increasing');
	});
});

describe('read authentication', () => {
	it('reads its own record with a minted token', async () => {
		const c = client();
		await c.put(bytes('private'), {counter: next()});
		const read = await c.get();
		expect(read.found).toBe(true);
	});

	it('cannot read another owner, which is indistinguishable from absence', async () => {
		const {fetchImpl} = stand();
		const owner = randomSigner();
		const writer = new WaxdbClient({
			endpoint: 'http://localhost',
			namespace,
			signer: owner,
			fetch: fetchImpl,
		});
		await writer.put(bytes('secret'), {counter: next()});

		const stranger = new WaxdbClient({
			endpoint: 'http://localhost',
			namespace,
			signer: randomSigner(),
			owner: ownerOf(owner),
			fetch: fetchImpl,
		});
		// a token signed by the wrong key answers exactly what absence answers
		expect(await stranger.get()).toEqual({found: false});
	});

	it('skips tokens against a public deployment', async () => {
		const {fetchImpl} = stand({publicReads: true});
		const c = new WaxdbClient({
			endpoint: 'http://localhost',
			namespace,
			signer,
			authenticatedReads: false,
			fetch: fetchImpl,
		});
		await c.put(bytes('open'), {counter: next()});
		const read = await c.get();
		if (!read.found || read.notModified) throw new Error('expected a record');
		expect(text(read.payload)).toBe('open');
	});
});

describe('client-side validation', () => {
	it('rejects a bad namespace at construction', () => {
		expect(
			() =>
				new WaxdbClient({
					endpoint: 'http://localhost',
					namespace: '..',
					signer,
				}),
		).toThrow(WaxdbError);
	});

	/**
	 * The server rejects an uppercase owner rather than lowercasing it, so the
	 * client must not lowercase it either: it would then sign for an owner the
	 * caller did not name.
	 */
	it('rejects an owner that is not canonical, at construction', () => {
		for (const owner of [
			ownerOf(signer).toUpperCase(),
			`ed25519-${ownerOf(signer).slice(8).toUpperCase()}`,
			ownerOf(signer).slice(8), // no algorithm tag
			`0x${'ab'.repeat(20)}`, // an ethereum address
		]) {
			expect(
				() =>
					new WaxdbClient({
						endpoint: 'http://localhost',
						namespace,
						signer,
						owner,
					}),
				owner,
			).toThrow(/not a valid owner/);
		}
	});

	it('rejects a signer whose public key is not 32 bytes', () => {
		expect(
			() =>
				new WaxdbClient({
					endpoint: 'http://localhost',
					namespace,
					signer: {publicKey: new Uint8Array(33), sign: signer.sign},
				}),
		).toThrow(/32-byte Ed25519 public key/);
	});

	/**
	 * Caught locally: the server could only answer invalid_signature_format,
	 * which would not say that the signer is what is wrong.
	 */
	it('rejects a signature that is not 64 bytes before sending it', async () => {
		let requests = 0;
		const c = new WaxdbClient({
			endpoint: 'http://localhost',
			namespace,
			// a secp256k1-shaped signature, from a signer of the wrong kind
			signer: {publicKey: signer.publicKey, sign: () => new Uint8Array(65)},
			fetch: async () => {
				requests++;
				return new Response(null, {status: 500});
			},
		});
		await expect(c.put(bytes('x'), {counter: '10'})).rejects.toMatchObject({
			code: 'invalid_signature_format',
		});
		expect(requests).toBe(0);
	});

	/**
	 * Caught locally on purpose: a non-canonical counter would be signed into
	 * the message and come back as signature_mismatch, which tells the caller
	 * nothing about what they actually did wrong.
	 */
	it('rejects a non-canonical counter before signing', async () => {
		const c = client();
		await expect(c.put(bytes('x'), {counter: '0123'})).rejects.toThrow(
			/canonical counter/,
		);
	});

	it('rejects an invalid precondition before signing', async () => {
		const c = client();
		await expect(
			c.put(bytes('x'), {counter: '10', expected: 'maybe'}),
		).rejects.toThrow(/precondition/);
	});
});

describe('errors that cannot be converged from are thrown', () => {
	it('throws on a signature the server rejects', async () => {
		const {fetchImpl} = stand();
		const c = new WaxdbClient({
			endpoint: 'http://localhost',
			namespace,
			// signs with one key while claiming another owner
			signer: randomSigner(),
			owner: ownerOf(randomSigner()),
			fetch: fetchImpl,
		});
		await expect(c.put(bytes('x'), {counter: '10'})).rejects.toMatchObject({
			code: 'signature_mismatch',
			status: 401,
		});
	});
});
