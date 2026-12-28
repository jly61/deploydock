import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Algorithm, hash, verify } from '@node-rs/argon2';

export const passwordOptions = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
};
export const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');
export const randomToken = () => randomBytes(32).toString('base64url');
export async function passwordHash(password: string) {
  if (password.length < 16 || Buffer.byteLength(password) > 1024)
    throw new Error('PASSWORD_POLICY');
  return hash(password, passwordOptions);
}
export const passwordMatches = (encoded: string, password: string) =>
  verify(encoded, password);
export function sameSecret(expectedHash: string, value: string) {
  const left = Buffer.from(expectedHash, 'hex');
  const right = Buffer.from(digest(value), 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}
export function cookie(value: string, production: boolean, expired = false) {
  return `dd_session=${value}; Path=/; HttpOnly; SameSite=Strict${production ? '; Secure' : ''}${expired ? '; Max-Age=0' : ''}`;
}
export function sessionCookie(header: string | undefined) {
  const values = (header ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith('dd_session='));
  return values.length === 1 ? (values[0]?.slice(11) ?? '') : '';
}
export function writeAllowed(
  origin: string | undefined,
  trusted: string,
  csrf: string | undefined,
  csrfHash: string,
) {
  return (
    origin === trusted && typeof csrf === 'string' && sameSecret(csrfHash, csrf)
  );
}
