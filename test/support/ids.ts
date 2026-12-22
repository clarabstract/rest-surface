// IDs in their wire form, as a token or a client carries them: a UUID's 128
// bits as 26 lowercase Crockford base32 characters.
import { randomUUID } from 'node:crypto';

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

/** The wire form of a UUID. */
export function wireIdOf(uuid: string): string {
  let n = BigInt(`0x${uuid.replaceAll('-', '')}`);
  let out = '';
  for (let i = 0; i < 26; i++) {
    out = ALPHABET[Number(n & 31n)] + out;
    n >>= 5n;
  }
  return out;
}

/** A new ID in its wire form. */
export function newWireId(): string {
  return wireIdOf(randomUUID());
}
