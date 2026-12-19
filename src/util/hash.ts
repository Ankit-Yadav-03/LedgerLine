import { createHash } from 'node:crypto';

export const GENESIS_HASH = '0'.repeat(64);

export function sha1Hex(input: string): string {
  return createHash('sha1').update(input, 'utf8').digest('hex');
}

/** Work item id: sha1(repo + file + testName | issueKey). NUL-joined so adjacent parts cannot collide. */
export function workItemId(repo: string, file: string, key: string): string {
  return sha1Hex([repo, file, key].join('\0'));
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * Deterministic JSON: object keys sorted, no whitespace, undefined properties dropped
 * (undefined array items become null), exactly like JSON.stringify does. This guarantees
 * canonicalJson(x) === canonicalJson(JSON.parse(canonicalJson(x))), which the hash chain relies on.
 * Throws on values JSON cannot round-trip (NaN, Infinity, bigint, function, symbol).
 */
export function canonicalJson(value: unknown): string {
  return serialize(value, '$');
}

function serialize(input: unknown, path: string): string {
  let value = input;
  if (value !== null && typeof value === 'object' && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    value = (value as { toJSON: () => unknown }).toJSON();
  }
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError(`canonicalJson: non-finite number at ${path}`);
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value.map((v, i) => (v === undefined ? 'null' : serialize(v, `${path}[${i}]`))).join(',')}]`;
      }
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${serialize(obj[k], `${path}.${k}`)}`).join(',')}}`;
    }
    default:
      throw new TypeError(`canonicalJson: unsupported ${typeof value} at ${path}`);
  }
}
