import { bech32 } from "bech32";

export const NOT_CONFIGURED = "The vault is not configured. Set SATSBRIDGE_URL and recreate the mcp service.";
export class VaultError extends Error {}

const LOGIN_EXTRAS = new Map([["_ext_sb_prepare", "no"], ["_ext_sb_type", "userOp"]]);

export function serviceUrl(raw: string): URL {
  const url = new URL(raw);
  const local = url.hostname === "[::1]" || /^127\./.test(url.hostname)
    || /^[a-z][a-z0-9-]*$/i.test(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && local))
    || url.username || url.password || url.hash) throw new VaultError("Unsafe service URL.");
  return url;
}

export function ownUrl(raw: string, base: string): URL {
  const url = serviceUrl(raw);
  if (url.origin !== new URL(base).origin) throw new VaultError("Callback origin mismatch.");
  return url;
}

export function authUrl(lnurl: string, expected?: { base: string; k1: string; action: string }): URL {
  try {
    // Preserve case for the checksum decoder: mixed-case Bech32 is invalid.
    const decoded = bech32.decode(lnurl.replace(/^lightning:/i, ""), 4096);
    if (decoded.prefix !== "lnurl") throw new Error();
    const bytes = Uint8Array.from(bech32.fromWords(decoded.words));
    // The signer parses the original string: refuse bytes that URL parsers read differently.
    if (bytes.some(byte => byte < 0x21 || byte > 0x7e || byte === 0x5c)) throw new Error();
    const url = serviceUrl(new TextDecoder().decode(bytes));
    for (const name of ["tag", "k1", "action", "sig", "key"]) {
      if (url.searchParams.getAll(name).length > 1) throw new Error();
    }
    const k1 = url.searchParams.get("k1");
    const action = url.searchParams.get("action");
    if (url.searchParams.get("tag") !== "login" || !k1 || !/^[0-9a-f]{64}$/i.test(k1)
      || (action !== null && !["register", "login", "link", "auth"].includes(action))
      || url.searchParams.has("key") || url.searchParams.has("sig")) throw new Error();
    if (expected) {
      ownUrl(url.href, expected.base);
      if (k1.toLowerCase() !== expected.k1.replace(/^0x/i, "").toLowerCase()
        || action !== expected.action
        || [...url.searchParams].some(([key, value]) => key.startsWith("_ext_")
          && (action !== "register" || LOGIN_EXTRAS.get(key) !== value || url.searchParams.getAll(key).length > 1))) throw new Error();
    }
    return url;
  } catch {
    throw new VaultError("LNURL-auth rejected: invalid encoding, challenge, action or callback origin.");
  }
}
