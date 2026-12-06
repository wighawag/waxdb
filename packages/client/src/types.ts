/**
 * What the protocol hands back, modelled honestly.
 *
 * The shapes here refuse to collapse distinctions the protocol makes on
 * purpose. Absence is not an error, a tombstone is not absence, and a rejected
 * write is not a failure: it is the normal outcome of two devices disagreeing,
 * and the caller needs the current record to converge.
 */

/**
 * An Ed25519 key the application holds.
 *
 * The app supplies this, and this package ships no Ed25519 of its own: that is
 * what keeps it free of runtime dependencies. Anything that can sign bytes
 * will do, WebCrypto, `@noble/curves`, `delegated-identity`, or a key that
 * never leaves a worker. It is never a wallet: a write happens on every
 * debounced sync, so nothing here may prompt (SPEC.md, "Keys").
 */
export type Signer = {
	/**
	 * The raw 32-byte Ed25519 public key. It is the owner: records are stored
	 * under `ed25519-` followed by its lowercase hex.
	 */
	readonly publicKey: Uint8Array;
	/**
	 * Signs `message` with pure Ed25519 (RFC 8032: not Ed25519ph, no context
	 * string, no prefix and no pre-hash) and returns the 64-byte signature.
	 *
	 * The bytes are the UTF-8 encoding of a waxdb message, a few hundred of
	 * them. Sign them as they are.
	 */
	sign(message: Uint8Array): Uint8Array | Promise<Uint8Array>;
};

export type Meta = {
	counter: string;
	signature: string;
	deleted: boolean;
	/** absent on a tombstone, which has no signed `Data:` line */
	dataHash?: string;
};

export type Record = Meta & {payload: Uint8Array};

/**
 * A read.
 *
 * `found: false` covers genuine absence and, on a deployment with
 * authenticated reads, a token that was wrong, expired or missing. The server
 * makes those indistinguishable on purpose: telling them apart would reveal
 * that a record exists, which is what the token protects.
 */
export type ReadResult =
	| {found: false}
	| {found: true; notModified: true; counter: string}
	| ({found: true; notModified: false} & Record);

export type HeadResult = {found: false} | ({found: true} & Meta);

export type CurrentRecord =
	{found: true; counter: string; deleted: boolean} | {found: false};

/**
 * A write.
 *
 * `ok: false` is returned rather than thrown for the two `409`s, because a
 * conflict is an expected sync outcome and `current` is what lets the caller
 * converge without another round trip. Everything else throws.
 */
export type WriteResult =
	| {ok: true; counter: string; deleted: boolean}
	| {
			ok: false;
			error: {
				code: 'counter_not_increasing' | 'precondition_failed';
				message: string;
			};
			current: CurrentRecord;
	  };

export type Expected = 'any' | 'none' | (string & {});
