/**
 * Signature verification (SPEC.md, "Digest and verification").
 *
 * Pure Ed25519 (RFC 8032, not Ed25519ph, no context string) over the UTF-8
 * bytes of the message. No prefix and no pre-hash. Nothing is recovered from a
 * signature: it is checked against the key the request names, which is the
 * owner itself (DECISIONS.md #21).
 */
import {ed25519Verify} from 'delegated-identity/ed25519';
import {fromHex, messageBytes} from './digest.js';
import {isValidSignatureFormat, parseOwner} from './fields.js';

/**
 * True when `signature` is `owner`'s Ed25519 signature of `message`.
 *
 * **Every verifier must accept the same set of signatures**, and Ed25519
 * implementations do not: OpenSSL, BoringSSL and Safari each apply their own
 * rule to the edge cases, and WebCrypto's cannot be configured. So before the
 * cryptographic check `ed25519Verify` refuses a signature whose `S` is not
 * below the group order (non-canonical, and the source of malleability), and an
 * `A` (the owner key) or `R` that is not a canonical encoding or is a point of
 * small order. Those checks live in `delegated-identity`, so waxdb accepts
 * exactly the signatures missiv and the other services on that package accept.
 * With them a signature has one encoding, and the record keeps that one.
 *
 * Returns false rather than throwing for anything that does not verify. A
 * syntactically valid 64-byte signature that fails a pre-check, or whose `R`
 * does not decode to a point, is not a *format* error:
 * `invalid_signature_format` means "not 64 bytes of lowercase hex" and nothing
 * more. Everything past that is a mismatch, so the caller answers
 * `signature_mismatch` and an attacker learns nothing from the difference.
 *
 * Async because WebCrypto is. Both callers were already async.
 */
export async function verifySignature(
	message: string,
	signature: string,
	owner: string,
): Promise<boolean> {
	const key = parseOwner(owner);
	if (key === null) return false;
	if (!isValidSignatureFormat(signature)) return false;

	try {
		// `ed25519` is the only tag `parseOwner` knows, so there is nothing to
		// dispatch on yet. A second tag gets a second branch here, and a
		// signature is then never checked under an algorithm its signer did
		// not pick, because the tag comes from the owner in the signed message.
		return await ed25519Verify(
			fromHex(signature),
			messageBytes(message),
			key.publicKey,
		);
	} catch {
		return false;
	}
}
