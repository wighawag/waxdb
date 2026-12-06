/**
 * Field forms and the storage key, at the unit level.
 *
 * The contract suite covers everything reachable over HTTP. This covers the
 * rules that are *not* reachable over HTTP but still load-bearing, because the
 * storage key is built from them and a file-backed backend turns that key into
 * a filesystem path.
 */
import {describe, expect, it} from 'vitest';
import {
	compareCounters,
	ed25519Owner,
	isCanonicalCounter,
	isCanonicalOwner,
	isValidDataHash,
	isValidExpected,
	isValidNamespace,
	isValidSignatureFormat,
	isValidStorageKey,
	parseOwner,
	parseStorageKey,
	storageKey,
	verifySignature,
} from '../src/protocol/index.js';

describe('namespace', () => {
	it('accepts the documented charset', () => {
		for (const value of [
			'a',
			'app',
			'my.app-name_v2',
			'abcdefghijklmnopqrstuvwxyz0123456789._-',
			'a'.repeat(255), // NAME_MAX, the longest a path component can be
		]) {
			expect(isValidNamespace(value), value).toBe(true);
		}
	});

	/**
	 * These cannot arrive over HTTP, because the URL parser collapses dot
	 * segments first. They are rejected anyway, because this is the function the
	 * directory backend's path safety rests on.
	 */
	it('rejects traversal', () => {
		for (const value of ['.', '..', '.hidden', '../etc', './x']) {
			expect(isValidNamespace(value), value).toBe(false);
		}
	});

	it('rejects everything outside the charset', () => {
		for (const value of [
			'', // empty
			'A', // uppercase, which a case-insensitive filesystem would merge
			'Conquest',
			'a/b', // would split the key into three segments
			'a\\b', // a path separator on Windows
			'a:b', // illegal in a Windows filename
			'a b',
			'a\nb', // would let a message be re-split
			'a\tb',
			'a~b',
			'a%b',
			'café',
			'日本',
			'a'.repeat(256), // one byte over NAME_MAX
		]) {
			expect(isValidNamespace(value), JSON.stringify(value)).toBe(false);
		}
	});
});

describe('owner', () => {
	const lower = `ed25519-${'ab'.repeat(32)}`;
	const upper = `ed25519-${'AB'.repeat(32)}`;

	it('is an algorithm tag and 32 bytes of lowercase hex', () => {
		expect(isCanonicalOwner(lower)).toBe(true);
		expect(lower.length).toBe(72);
	});

	/**
	 * DECISIONS.md #21. The predecessor lowercased a URL owner to accommodate
	 * checksummed ethereum addresses. A public key has no checksummed form, so
	 * there is nothing to accommodate and the general rule applies.
	 */
	it('rejects an uppercase spelling rather than lowercasing it', () => {
		expect(isCanonicalOwner(upper)).toBe(false);
		expect(parseOwner(upper)).toBeNull();
		expect(isCanonicalOwner(`ED25519-${'ab'.repeat(32)}`)).toBe(false);
		expect(isCanonicalOwner(`Ed25519-${'ab'.repeat(32)}`)).toBe(false);
	});

	it('rejects anything that is not a known tag and a 32-byte key', () => {
		for (const value of [
			'',
			'ed25519-',
			'ed25519-1234',
			'ab'.repeat(32), // no tag
			`0x${'ab'.repeat(32)}`, // the wrong tag
			`0x${'ab'.repeat(20)}`, // an ethereum address, the predecessor's owner
			`ed25519-${'ab'.repeat(31)}`,
			`ed25519-${'ab'.repeat(33)}`,
			`ed25519-${'zz'.repeat(32)}`,
			`ed25519-0x${'ab'.repeat(31)}`,
			`ed25519_${'ab'.repeat(32)}`,
			`ed25519:${'ab'.repeat(32)}`,
			`ed448-${'ab'.repeat(32)}`, // an algorithm nobody verifies
			`secp256k1-${'ab'.repeat(33)}`,
			` ${lower}`,
			`${lower}\n`,
		]) {
			expect(isCanonicalOwner(value), JSON.stringify(value)).toBe(false);
			expect(parseOwner(value), JSON.stringify(value)).toBeNull();
		}
	});

	it('parses into its algorithm and raw key, and back', () => {
		const publicKey = new Uint8Array(32);
		for (let i = 0; i < 32; i++) publicKey[i] = i * 8 + 1;

		const owner = ed25519Owner(publicKey);
		expect(isCanonicalOwner(owner)).toBe(true);
		expect(parseOwner(owner)).toEqual({algorithm: 'ed25519', publicKey});
	});

	it('will not name an owner from a key of the wrong length', () => {
		expect(() => ed25519Owner(new Uint8Array(31))).toThrow();
		expect(() => ed25519Owner(new Uint8Array(33))).toThrow();
	});

	/**
	 * The field form is syntax. A key that is well-formed hex but unusable is
	 * not `invalid_owner`: it simply never verifies anything, so nothing can be
	 * written under it. `vectors.json` pins the small-order case.
	 */
	it('accepts as syntax a key that can never verify', async () => {
		const nonCanonical = `ed25519-${'ff'.repeat(32)}`; // y above the field prime
		expect(isCanonicalOwner(nonCanonical)).toBe(true);
		expect(
			await verifySignature('anything', `0x${'00'.repeat(64)}`, nonCanonical),
		).toBe(false);
	});
});

describe('counter', () => {
	it('accepts canonical decimals', () => {
		for (const value of ['0', '1', '42', '1756290000000', '9'.repeat(40)]) {
			expect(isCanonicalCounter(value), value).toBe(true);
		}
	});

	/** DECISIONS.md #10: rejected, never normalised */
	it('rejects everything non-canonical', () => {
		for (const value of [
			'',
			'0123',
			'00',
			'-1',
			'+5',
			'1.0',
			'1e3',
			'0x10',
			' 5',
			'5 ',
			'5\n',
			'abc',
			'NaN',
			'Infinity',
		]) {
			expect(isCanonicalCounter(value), JSON.stringify(value)).toBe(false);
		}
	});

	it('compares beyond the safe integer range', () => {
		const big = '9007199254740993'; // 2^53 + 1, which Number cannot represent
		expect(compareCounters(big, '9007199254740992')).toBe(1);
		expect(compareCounters('9007199254740992', big)).toBe(-1);
		expect(compareCounters(big, big)).toBe(0);
	});
});

describe('expected', () => {
	it('accepts any, none, and a canonical counter', () => {
		expect(isValidExpected('any')).toBe(true);
		expect(isValidExpected('none')).toBe(true);
		expect(isValidExpected('0')).toBe(true);
		expect(isValidExpected('1756290000000')).toBe(true);
	});

	it('rejects near misses', () => {
		for (const value of [
			'',
			'ANY',
			'None',
			'null',
			'undefined',
			'0123',
			'-1',
		]) {
			expect(isValidExpected(value), JSON.stringify(value)).toBe(false);
		}
	});
});

describe('hashes and signatures', () => {
	it('requires a lowercase data hash', () => {
		const hash = `0x${'ab'.repeat(32)}`;
		expect(isValidDataHash(hash)).toBe(true);
		expect(isValidDataHash(hash.toUpperCase().replace('0X', '0x'))).toBe(false);
		expect(isValidDataHash(`0x${'ab'.repeat(31)}`)).toBe(false);
		expect(isValidDataHash('')).toBe(false);
	});

	/**
	 * 64 bytes, lowercase. The signature is stored and handed back verbatim, and
	 * with the `S < L` rule it has exactly one encoding; a second spelling of
	 * the same bytes would undo that.
	 */
	it('requires a 64-byte lowercase signature', () => {
		expect(isValidSignatureFormat(`0x${'ab'.repeat(64)}`)).toBe(true);
		expect(isValidSignatureFormat(`0x${'AB'.repeat(64)}`)).toBe(false);
		expect(isValidSignatureFormat(`0x${'ab'.repeat(63)}`)).toBe(false);
		// the predecessor's 65-byte secp256k1 signature
		expect(isValidSignatureFormat(`0x${'ab'.repeat(65)}`)).toBe(false);
		expect(isValidSignatureFormat('ab'.repeat(64))).toBe(false);
		expect(isValidSignatureFormat('')).toBe(false);
	});
});

describe('verification never throws', () => {
	const owner = `ed25519-${'ab'.repeat(32)}`;

	/**
	 * Anything past the field forms is a mismatch, never an exception: an
	 * exception would become a 500 and tell a prober something a 401 does not.
	 */
	it('answers false for input it cannot use', async () => {
		for (const [signature, key] of [
			[`0x${'00'.repeat(64)}`, owner],
			[`0x${'ff'.repeat(64)}`, owner],
			[`0x${'11'.repeat(64)}`, owner],
			['0xdeadbeef', owner], // not a signature at all
			[`0x${'AB'.repeat(64)}`, owner], // uppercase
			[`0x${'11'.repeat(64)}`, 'not-an-owner'],
			[`0x${'11'.repeat(64)}`, `0x${'ab'.repeat(20)}`],
		] as [string, string][]) {
			expect(
				await verifySignature('waxdb store', signature, key),
				JSON.stringify([signature, key]),
			).toBe(false);
		}
	});
});

describe('storage key', () => {
	const owner = `ed25519-${'ab'.repeat(32)}`;

	it('is exactly two segments and round trips', () => {
		const key = storageKey('my.app-name_v2', owner);
		expect(key).toBe(`my.app-name_v2/${owner}`);
		expect(parseStorageKey(key)).toEqual({
			namespace: 'my.app-name_v2',
			owner,
		});
	});

	it('stays inside the platform key limit at its longest', () => {
		const key = storageKey('a'.repeat(255), owner);
		expect(key.length).toBe(255 + 1 + 72);
		expect(key.length).toBeLessThanOrEqual(512);
	});

	it('rejects a key it could not have produced', () => {
		for (const key of [
			'',
			'no-separator',
			`/${owner}`, // empty namespace
			`app/${owner}/extra`,
			`app/ed25519-nothex${'0'.repeat(58)}`,
			`app/0x${'ab'.repeat(20)}`, // the predecessor's owner
			`../${owner}`,
			`./${owner}`,
			`.hidden/${owner}`,
			`App/${owner}`,
			`app/ed25519-${'AB'.repeat(32)}`,
		]) {
			expect(isValidStorageKey(key), JSON.stringify(key)).toBe(false);
		}
	});

	/**
	 * Parsing right to left is what stops an extra separator being read as a
	 * valid namespace plus a mangled owner: the owner is whatever follows the
	 * last separator, and the namespace is then validated as a whole.
	 */
	it('parses right to left', () => {
		expect(parseStorageKey(`a/b/${owner}`)).toBeNull();
	});
});
