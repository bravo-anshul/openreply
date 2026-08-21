/**
 * Password hashing for the credentials login.
 *
 * Uses Node's built-in scrypt rather than bcrypt/argon2 so self-hosting needs no
 * native module and no extra dependency. Stored format is:
 *
 *   scrypt$<N>$<saltHex>$<hashHex>
 *
 * The cost parameter is stored alongside the hash so it can be raised later
 * without invalidating existing passwords.
 */

import {
  randomBytes,
  scrypt,
  timingSafeEqual,
  type ScryptOptions,
} from "node:crypto";
import { promisify } from "node:util";

// promisify() resolves to the overload without an options argument, so the
// signature is restated here to keep the cost parameter.
const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: ScryptOptions
) => Promise<Buffer>;

const COST = 16384; // scrypt N
const KEY_LENGTH = 64;
const SALT_BYTES = 16;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const derived = await scryptAsync(password, salt, KEY_LENGTH, { N: COST });
  return `scrypt$${COST}$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export async function verifyPassword(
  password: string,
  stored: string
): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "scrypt") return false;

  const cost = Number.parseInt(parts[1], 10);
  if (!Number.isFinite(cost) || cost <= 0) return false;

  const salt = Buffer.from(parts[2], "hex");
  const expected = Buffer.from(parts[3], "hex");
  if (salt.length === 0 || expected.length === 0) return false;

  const derived = await scryptAsync(password, salt, expected.length, {
    N: cost,
  });

  // Lengths are equal by construction above, but timingSafeEqual throws if they
  // ever differ, so guard rather than let a malformed row crash the login.
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}
