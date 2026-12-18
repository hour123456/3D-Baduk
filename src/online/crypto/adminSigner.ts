// Admin-EXE & unit-test helper ONLY.
// NEVER import this module from public web/desktop runtime code.

import {
  base64ToBytes,
  bytesToBase64,
  canonicalizePayload,
  getSubtle,
  toArrayBuffer,
} from './adminVerifier';

export async function signPayloadWithPrivateJwk(
  payload: unknown,
  signPrivateJwk: JsonWebKey
): Promise<string> {
  const subtle = getSubtle();
  const key = await subtle.importKey(
    'jwk',
    signPrivateJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
  const dataBytes = new TextEncoder().encode(canonicalizePayload(payload));
  const sig = await subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    toArrayBuffer(dataBytes)
  );
  return bytesToBase64(new Uint8Array(sig));
}

export async function decryptIpWithPrivateJwk(
  encryptedB64: string,
  decryptPrivateJwk: JsonWebKey
): Promise<string> {
  const subtle = getSubtle();
  const key = await subtle.importKey(
    'jwk',
    decryptPrivateJwk,
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['decrypt']
  );
  const cipherBytes = base64ToBytes(encryptedB64);
  const plain = await subtle.decrypt(
    { name: 'RSA-OAEP' },
    key,
    toArrayBuffer(cipherBytes)
  );
  return new TextDecoder().decode(new Uint8Array(plain));
}
