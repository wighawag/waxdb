/**
 * Field forms (SPEC.md, "Field forms").
 *
 * **Every function here is a rejection rule, never a normalisation rule.** A
 * value that is not already canonical is an error. This is DECISIONS.md #10 and
 * it is not stylistic: the predecessor pushed counters through `BigInt`, so a
 * client that signed `0123` had `123` verified and stored, and got back an
 * unexplained `invalid signature`. Any gap between what a client signed and
 * what the server verified is a bug generator, so there is no gap.
 *
 * There is no exception. The predecessor lowercased the owner it found in a
 * URL, to accommodate checksummed ethereum addresses; a public key has no
 * checksummed form, so an uppercase owner is `invalid_owner` like any other
 * non-canonical value (DECISIONS.md #21).
 */

/**
 * `[a-z0-9._-]{1,255}`, never `.` or `..`, never leading `.`.
 *
 * Narrow on purpose, and every restriction pays for something (SPEC.md):
 * ASCII so the signed message is the same bytes in every encoding, no `/` so
 * the storage key
 * splits into exactly two segments, lowercase so a case-insensitive filesystem
 * cannot merge two records the server thinks are distinct, no `:` because that
 * is illegal in Windows filenames, and never `.`/`..`/leading `.` because those
 * are path traversal in any file-backed store.
 *
 * **255, not 256.** A namespace is one path component in the directory backend
 * (DECISIONS.md #14), and `NAME_MAX` is 255 bytes on ext4, APFS, tmpfs and NTFS
 * alike. At 256 the local store fails with `ENAMETOOLONG` while Cloudflare
 * accepts the write, which is exactly the divergence the charset rules exist to
 * prevent. The namespace is ASCII, so bytes and characters coincide.
 */
const NAMESPACE = /^[a-z0-9._-]{1,255}$/;

export function isValidNamespace(value: string): boolean {
	if (!NAMESPACE.test(value)) return false;
	// `.` and `..` pass the charset and are traversal on a file-backed store;
	// Cloudflare KV forbids them as keys for its own reasons
	if (value === '.' || value === '..') return false;
	if (value.startsWith('.')) return false;
	return true;
}

/**
 * `ed25519-` + 64 lowercase hex: the algorithm tag, then the raw 32-byte public
 * key. The one form, in the URL, in the signed message and in the storage key.
 *
 * The tag is part of the owner, so two keys of different algorithms can never
 * name the same record and a signature is never verified under an algorithm
 * its signer did not choose. `ed25519` is the only tag today, and a new one is
 * a new alternative here plus a branch in `verify.ts`.
 *
 * This is syntax only. A key that is well-formed hex but is not a usable
 * Ed25519 key (a non-canonical encoding, a small-order point) passes here and
 * fails verification, so it answers `signature_mismatch`, never
 * `invalid_owner`: nothing can ever be written under it.
 */
const OWNER = /^ed25519-[0-9a-f]{64}$/;

export function isCanonicalOwner(value: string): boolean {
	return OWNER.test(value);
}

export type OwnerKey = {
	/** the algorithm tag, the part of the owner before the first `-` */
	algorithm: 'ed25519';
	/** the raw public key the tag is followed by. 32 bytes for `ed25519` */
	publicKey: Uint8Array;
};

/**
 * Splits a canonical owner into its algorithm and key, or null.
 *
 * Rejects, never normalises: an uppercase spelling, an unknown tag and a key of
 * the wrong length are all null, and the caller answers `invalid_owner`.
 */
export function parseOwner(value: string): OwnerKey | null {
	if (!OWNER.test(value)) return null;
	const hex = value.slice('ed25519-'.length);
	const publicKey = new Uint8Array(32);
	for (let i = 0; i < 32; i++) {
		publicKey[i] = parseInt(hex.substring(i * 2, i * 2 + 2), 16);
	}
	return {algorithm: 'ed25519', publicKey};
}

/** The owner a raw 32-byte Ed25519 public key names */
export function ed25519Owner(publicKey: Uint8Array): string {
	if (publicKey.length !== 32) {
		throw new Error('an Ed25519 public key is 32 bytes');
	}
	let out = 'ed25519-';
	for (const b of publicKey) out += b.toString(16).padStart(2, '0');
	return out;
}

/** `0` or `[1-9][0-9]*`. No leading zeros, no hex, no exponent, no sign */
const COUNTER = /^(0|[1-9][0-9]*)$/;

export function isCanonicalCounter(value: string): boolean {
	return COUNTER.test(value);
}

/** `any`, `none`, or a canonical counter */
export function isValidExpected(value: string): boolean {
	return value === 'any' || value === 'none' || isCanonicalCounter(value);
}

/** unix seconds, same canonical decimal form as a counter */
export function isCanonicalExpires(value: string): boolean {
	return COUNTER.test(value);
}

/** `0x` + 64 **lowercase** hex. SPEC.md spells the case out for this one */
const DATA_HASH = /^0x[0-9a-f]{64}$/;

export function isValidDataHash(value: string): boolean {
	return DATA_HASH.test(value);
}

/**
 * `0x` + 128 **lowercase** hex, the 64-byte Ed25519 signature.
 *
 * Lowercase only, like every other field. The signature is not part of the
 * signed message, so its case could not change what was signed, but it is
 * stored and handed back verbatim, and with the `S < L` rule a signature has
 * exactly one encoding. Accepting two spellings of it would undo that.
 */
const SIGNATURE = /^0x[0-9a-f]{128}$/;

export function isValidSignatureFormat(value: string): boolean {
	return SIGNATURE.test(value);
}

/**
 * Compares two canonical counters.
 *
 * `BigInt` is safe here and is *only* used to compare. It is never used to
 * re-serialise a counter, which is precisely the predecessor's bug: the string
 * that goes into the message and into storage is always the one the client
 * sent, byte for byte.
 */
export function compareCounters(a: string, b: string): -1 | 0 | 1 {
	const left = BigInt(a);
	const right = BigInt(b);
	return left < right ? -1 : left > right ? 1 : 0;
}
