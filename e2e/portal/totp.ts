/** The six-digit code an authenticator app shows (RFC 6238, SHA-1, 30 seconds). */
import { createHmac } from "node:crypto";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function totp(secret: string, at = Date.now()): string {
  // Errors must not repeat the secret.
  if (!/^[A-Z2-7]+$/.test(secret)) throw new Error("The authenticator secret is not base32");
  const bits = [...secret].map((char) => BASE32.indexOf(char).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const hash = createHmac("sha1", key).update(counter).digest();
  const code = hash.readUInt32BE(hash[19] & 0xf) & 0x7fffffff;
  return String(code % 1_000_000).padStart(6, "0");
}

/** A code the server must refuse: real, but from an hour ago. */
export const staleTotp = (secret: string) => totp(secret, Date.now() - 60 * 60_000);
