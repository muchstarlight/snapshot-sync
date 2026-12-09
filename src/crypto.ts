import { deflateSync, inflateSync } from "fflate";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const magic = encoder.encode("SS1");
const plainMagic = encoder.encode("SS0");
const sentinel = "snapshot-sync-verify-v1";
const ivLength = 12;
const headerLength = magic.length + ivLength;
const tagLength = 16;
const compressedFlag = 1;
const domainSalt = "obsidian-snapshot-sync-v1";
const derivedKeys = new Map<string, Promise<CryptoKey>>();

export class CryptoKeyMismatchError extends Error {
  constructor(cause?: unknown) {
    super("加密口令与云端仓库不匹配，无法解密快照数据", { cause });
    this.name = "CryptoKeyMismatchError";
  }
}

export class EncryptionModeMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EncryptionModeMismatchError";
  }
}

export function bytesToHex(data: Uint8Array): string {
  let hex = "";
  for (const byte of data) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

export function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  if (data.buffer instanceof ArrayBuffer) {
    if (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength) return data.buffer;
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  }
  return new Uint8Array(data).buffer;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", toArrayBuffer(data))));
}

export function deriveAesKey(passphrase: string, salt = ""): Promise<CryptoKey> {
  const cacheId = JSON.stringify([passphrase, salt]);
  const cached = derivedKeys.get(cacheId);
  if (cached) return cached;

  const key = crypto.subtle.importKey("raw", encoder.encode(passphrase), "PBKDF2", false, ["deriveKey"])
    .then(material => crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt: encoder.encode(domainSalt + salt), iterations: 100_000 },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    ))
    .catch((error: unknown) => {
      derivedKeys.delete(cacheId);
      throw error;
    });
  derivedKeys.set(cacheId, key);
  return key;
}

export function bytesToBase64(data: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < data.length; offset += 8192) {
    binary += String.fromCharCode(...data.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64), char => char.charCodeAt(0));
}

export function randomHex(bytes: number): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

function matchesMagic(data: Uint8Array, expected: Uint8Array): boolean {
  return data.length >= expected.length && expected.every((byte, index) => data[index] === byte);
}

function framePayload(plain: Uint8Array): Uint8Array {
  const compressed = deflateSync(plain, { level: 6 });
  const useCompression = compressed.length < plain.length;
  const payload = useCompression ? compressed : plain;
  const framed = new Uint8Array(2 + payload.length);
  framed[0] = 1;
  framed[1] = useCompression ? compressedFlag : 0;
  framed.set(payload, 2);
  return framed;
}

function unframePayload(framed: Uint8Array): Uint8Array {
  if (framed.length < 2 || framed[0] !== 1 || (framed[1] & ~compressedFlag) !== 0) {
    throw new Error("不支持的快照数据版本或压缩标志");
  }
  const payload = framed.subarray(2);
  return framed[1] & compressedFlag ? inflateSync(payload) : payload;
}

export async function packBlob(plain: Uint8Array, key: CryptoKey | null): Promise<Uint8Array> {
  const framed = framePayload(plain);
  if (!key) {
    const packed = new Uint8Array(plainMagic.length + framed.length);
    packed.set(plainMagic);
    packed.set(framed, plainMagic.length);
    return packed;
  }

  const iv = crypto.getRandomValues(new Uint8Array(ivLength));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, toArrayBuffer(framed));
  const packed = new Uint8Array(headerLength + ciphertext.byteLength);
  packed.set(magic);
  packed.set(iv, magic.length);
  packed.set(new Uint8Array(ciphertext), headerLength);
  return packed;
}

export async function unpackBlob(packed: Uint8Array, key: CryptoKey | null): Promise<Uint8Array> {
  if (matchesMagic(packed, plainMagic)) {
    if (key) {
      throw new EncryptionModeMismatchError("云端仓库未启用加密，请关闭「启用端到端加密」或更换新的云端前缀/存储桶");
    }
    return unframePayload(packed.subarray(plainMagic.length));
  }

  if (matchesMagic(packed, magic)) {
    if (!key) {
      throw new EncryptionModeMismatchError("云端仓库已启用端到端加密，请开启「启用端到端加密」并填写正确口令");
    }
    if (packed.length < headerLength + tagLength + 2) {
      throw new Error("云端快照数据格式损坏");
    }
    const iv = toArrayBuffer(packed.subarray(magic.length, headerLength));
    let framed: Uint8Array;
    try {
      framed = new Uint8Array(await crypto.subtle.decrypt(
        { name: "AES-GCM", iv }, key, toArrayBuffer(packed.subarray(headerLength)),
      ));
    } catch (error) {
      if (error instanceof DOMException && error.name === "OperationError") {
        throw new CryptoKeyMismatchError(error);
      }
      throw error;
    }
    return unframePayload(framed);
  }

  throw new Error("无效的云端快照数据格式");
}

export async function createKeyVerifyToken(key: CryptoKey | null): Promise<string> {
  if (!key) return "";
  return bytesToBase64(await packBlob(encoder.encode(sentinel), key));
}

export async function verifyKeyToken(key: CryptoKey | null, token: string): Promise<boolean> {
  if (!key) return token === "";
  if (!token) return false;
  try {
    return decoder.decode(await unpackBlob(base64ToBytes(token), key)) === sentinel;
  } catch {
    return false;
  }
}
