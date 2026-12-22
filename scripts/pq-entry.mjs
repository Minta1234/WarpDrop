import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { gcm } from '@noble/ciphers/aes.js';

const encoder = new TextEncoder();

const KEM_PK_LEN = ml_kem768.lengths.publicKey; // 1184 bytes (FIPS 203 ML-KEM-768)
const KEM_CT_LEN = ml_kem768.lengths.cipherText; // 1088 bytes
const X25519_LEN = 32;
const IV_LEN = 12;

function zeroize(buf) {
  if (buf && typeof buf.fill === 'function') {
    buf.fill(0);
  }
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function getSubtle() {
  const c = globalThis.crypto;
  return c && c.subtle ? c.subtle : null;
}

function randomBytes(len) {
  const out = new Uint8Array(len);
  globalThis.crypto.getRandomValues(out);
  return out;
}

function bytesToHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    s += bytes[i].toString(16).padStart(2, '0');
  }
  return s;
}

export function bytesToB64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function b64ToBytes(b64) {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function deriveHybridKey(kemSecret, xSecret, room, responderId, initiatorId) {
  const ikm = concatBytes(kemSecret, xSecret);
  const salt = encoder.encode(`WarpDrop-PQ-Salt-v1:${room || ''}`);
  const info = encoder.encode(`ML-KEM-768+X25519+AES-256-GCM:${responderId || ''}:${initiatorId || ''}`);
  try {
    const rawKey = hkdf(sha256, ikm, salt, info, 32);
    const fpHash = sha256(concatBytes(rawKey, encoder.encode(':fp')));
    const fingerprint = bytesToHex(fpHash.subarray(0, 3)).toUpperCase();
    zeroize(fpHash);
    return { rawKey, fingerprint };
  } finally {
    zeroize(ikm);
  }
}

/**
 * Generates an ephemeral Post-Quantum hybrid keypair:
 * - NIST FIPS 203 ML-KEM-768 (1184 B pubkey)
 * - RFC 7748 X25519 (32 B pubkey)
 */
export function pqGenerateKeyPair() {
  const kem = ml_kem768.keygen();
  const x = x25519.keygen();
  return {
    publicKey: concatBytes(kem.publicKey, x.publicKey),
    secretKey: {
      kemSk: kem.secretKey,
      xSk: x.secretKey
    }
  };
}

/**
 * Initiator encapsulates a shared hybrid secret to the responder's public key.
 */
export function pqEncapsulate(peerPublicKey, room, responderId, initiatorId) {
  if (!(peerPublicKey instanceof Uint8Array) || peerPublicKey.length !== KEM_PK_LEN + X25519_LEN) {
    throw new Error('Invalid hybrid public key length');
  }
  const peerKemPk = peerPublicKey.subarray(0, KEM_PK_LEN);
  const peerXPk = peerPublicKey.subarray(KEM_PK_LEN);

  const { cipherText: kemCt, sharedSecret: kemSs } = ml_kem768.encapsulate(peerKemPk);
  const ephX = x25519.keygen();
  const xSs = x25519.getSharedSecret(ephX.secretKey, peerXPk);

  try {
    const { rawKey, fingerprint } = deriveHybridKey(kemSs, xSs, room, responderId, initiatorId);
    const cipherText = concatBytes(kemCt, ephX.publicKey);
    return { cipherText, rawKey, fingerprint };
  } finally {
    zeroize(kemSs);
    zeroize(xSs);
    zeroize(ephX.secretKey);
  }
}

/**
 * Responder decapsulates the initiator's hybrid ciphertext using its ephemeral secret key.
 */
export function pqDecapsulate(cipherText, secretKey, room, responderId, initiatorId) {
  if (!(cipherText instanceof Uint8Array) || cipherText.length !== KEM_CT_LEN + X25519_LEN) {
    throw new Error('Invalid hybrid ciphertext length');
  }
  const kemCt = cipherText.subarray(0, KEM_CT_LEN);
  const ephXPk = cipherText.subarray(KEM_CT_LEN);

  const kemSs = ml_kem768.decapsulate(kemCt, secretKey.kemSk);
  const xSs = x25519.getSharedSecret(secretKey.xSk, ephXPk);

  try {
    return deriveHybridKey(kemSs, xSs, room, responderId, initiatorId);
  } finally {
    zeroize(kemSs);
    zeroize(xSs);
    zeroize(secretKey.kemSk);
    zeroize(secretKey.xSk);
  }
}

/**
 * Creates an AES-256-GCM session with unique sequence-counter IVs:
 *   IV = [4-byte random prefix][8-byte big-endian counter]
 * Uses hardware-accelerated WebCrypto when available, falling back seamlessly
 * to wire-identical @noble/ciphers AES-256-GCM on plain HTTP LAN origins.
 */
export function createPqSession(rawKey, fingerprint) {
  let keyCopy = new Uint8Array(rawKey);
  zeroize(rawKey);

  const ivPrefix = randomBytes(4);
  let counter = 0n;
  let destroyed = false;
  let cryptoKeyPromise = null;

  const ensureWebCryptoKey = () => {
    const subtle = getSubtle();
    if (!subtle) return null;
    if (!cryptoKeyPromise) {
      cryptoKeyPromise = subtle
        .importKey('raw', keyCopy, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
        .then((ck) => {
          // Once imported into non-extractable WebCrypto handle, scrub raw key bytes from JS heap
          zeroize(keyCopy);
          return ck;
        })
        .catch(() => null);
    }
    return cryptoKeyPromise;
  };

  const nextIv = () => {
    const iv = new Uint8Array(IV_LEN);
    iv.set(ivPrefix, 0);
    const dv = new DataView(iv.buffer);
    dv.setBigUint64(4, counter++, false);
    return iv;
  };

  return {
    algorithm: 'ML-KEM-768+X25519+AES-256-GCM',
    fingerprint: fingerprint || '',
    async encryptBytes(plaintext, aad) {
      if (destroyed) throw new Error('PQ session destroyed');
      const pt = plaintext instanceof Uint8Array ? plaintext : new Uint8Array(plaintext);
      const aadBytes = aad ? (aad instanceof Uint8Array ? aad : encoder.encode(String(aad))) : new Uint8Array(0);
      const iv = nextIv();

      const ckPromise = ensureWebCryptoKey();
      const ck = ckPromise ? await ckPromise : null;
      if (ck) {
        const ct = new Uint8Array(
          await getSubtle().encrypt({ name: 'AES-GCM', iv, additionalData: aadBytes }, ck, pt)
        );
        return concatBytes(iv, ct);
      }

      if (destroyed) throw new Error('PQ session destroyed');
      const ct = gcm(keyCopy, iv, aadBytes).encrypt(pt);
      return concatBytes(iv, ct);
    },
    async decryptBytes(ivAndCt, aad) {
      if (destroyed) throw new Error('PQ session destroyed');
      const buf = ivAndCt instanceof Uint8Array ? ivAndCt : new Uint8Array(ivAndCt);
      if (buf.length < IV_LEN + 16) {
        throw new Error('Encrypted payload truncated');
      }
      const iv = buf.subarray(0, IV_LEN);
      const ct = buf.subarray(IV_LEN);
      const aadBytes = aad ? (aad instanceof Uint8Array ? aad : encoder.encode(String(aad))) : new Uint8Array(0);

      const ckPromise = ensureWebCryptoKey();
      const ck = ckPromise ? await ckPromise : null;
      if (ck) {
        return new Uint8Array(
          await getSubtle().decrypt({ name: 'AES-GCM', iv, additionalData: aadBytes }, ck, ct)
        );
      }

      if (destroyed) throw new Error('PQ session destroyed');
      return gcm(keyCopy, iv, aadBytes).decrypt(ct);
    },
    destroy() {
      destroyed = true;
      zeroize(keyCopy);
      zeroize(ivPrefix);
      cryptoKeyPromise = null;
    }
  };
}
