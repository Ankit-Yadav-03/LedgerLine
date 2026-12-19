import { describe, expect, it } from 'vitest';
import { GENESIS_HASH, canonicalJson, sha256Hex } from '../src/util/hash.ts';

describe('sha256Hex', () => {
  it('matches the standard test vector', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
  it('genesis hash is 64 zeros', () => {
    expect(GENESIS_HASH).toBe('0'.repeat(64));
  });
});

describe('canonicalJson', () => {
  it('sorts keys at every depth, independent of insertion order', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [{ z: 1, y: 2 }] } })).toBe('{"a":{"c":[{"y":2,"z":1}],"d":2},"b":1}');
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
  });
  it('drops undefined properties and nulls undefined array items, like JSON.stringify', () => {
    expect(canonicalJson({ a: undefined, b: 1, c: [undefined, 2] })).toBe('{"b":1,"c":[null,2]}');
  });
  it('is stable across a JSON round trip', () => {
    const v = { n: -0, s: 'quote " \\ \n \u2028 é', a: [1, { k: null }], u: undefined };
    expect(canonicalJson(JSON.parse(canonicalJson(v)))).toBe(canonicalJson(v));
  });
  it('honours toJSON (Date)', () => {
    expect(canonicalJson({ t: new Date('2026-12-20T00:00:00.000Z') })).toBe('{"t":"2026-12-20T00:00:00.000Z"}');
  });
  it.each([
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['bigint', 10n],
    ['function', () => 1],
    ['symbol', Symbol('x')],
  ])('throws on %s', (_name, v) => {
    expect(() => canonicalJson({ v })).toThrow(TypeError);
  });
});
