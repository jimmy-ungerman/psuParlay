// The value for Express `trust proxy`, from the TRUST_PROXY env var. Express wants a
// number for a hop count and a boolean for true/false; an env var is always a string,
// and proxy-addr throws on "1" or "true" at import time, so convert them first.
// Anything else (a CIDR list, `loopback`, ...) is passed through as written.
const DEFAULT = 'loopback, linklocal, uniquelocal';

export function parseTrustProxy(raw = process.env.TRUST_PROXY) {
  const value = raw?.trim();
  if (!value) return DEFAULT;
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^\d+$/.test(value)) return Number(value);
  return value;
}
