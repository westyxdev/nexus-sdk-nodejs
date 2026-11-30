import * as fs from 'node:fs';
import * as path from 'node:path';
import { clampTimerDelay, MAX_TIMER_DELAY_MS } from './timers.js';

describe('clampTimerDelay', () => {
  it('caps a delay at the largest value setTimeout honours', () => {
    expect(MAX_TIMER_DELAY_MS).toBe(2_147_483_647);
    expect(clampTimerDelay(2 ** 31)).toBe(2_147_483_647);
    expect(clampTimerDelay(Number.MAX_SAFE_INTEGER)).toBe(2_147_483_647);
  });

  it('turns a negative or non-finite delay into zero', () => {
    expect(clampTimerDelay(-5)).toBe(0);
    expect(clampTimerDelay(Number.NaN)).toBe(0);
    expect(clampTimerDelay(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it('rounds a fractional delay up', () => {
    expect(clampTimerDelay(1.2)).toBe(2);
  });
});

/**
 * A delay above 2^31-1 ms runs after 1 ms with a TimeoutOverflowWarning, so a
 * far-future expiry would become a request storm. Every timer goes through the
 * clamp; this walk fails the build when one does not.
 */
describe('timer delays in src', () => {
  it('route every setTimeout delay through clampTimerDelay', () => {
    const dir = path.dirname(new URL(import.meta.url).pathname);
    const offenders: string[] = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.ts') || name.endsWith('.test.ts') || name === 'test-helpers.ts') continue;
      const source = fs.readFileSync(path.join(dir, name), 'utf8');
      // Each setTimeout( ... ) call: its last argument must be a clampTimerDelay(...) call.
      // `req.setTimeout(ms, cb)` is a socket method whose delay is validated at construction.
      const parts = source.split('setTimeout(');
      const calls = parts.slice(1).filter((_rest, i) => !(parts[i] ?? '').endsWith('.'));
      calls.forEach((rest, index) => {
        const end = closingParen(rest);
        const args = rest.slice(0, end);
        const lastComma = topLevelLastComma(args);
        const delay = args.slice(lastComma + 1).trim();
        if (!delay.startsWith('clampTimerDelay(')) offenders.push(`${name}#${String(index + 1)}: ${delay}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});

function closingParen(text: string): number {
  let depth = 1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(' || text[i] === '{' || text[i] === '[') depth++;
    else if (text[i] === ')' || text[i] === '}' || text[i] === ']') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length;
}

function topLevelLastComma(text: string): number {
  let depth = 0;
  let last = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '{' || c === '[') depth++;
    else if (c === ')' || c === '}' || c === ']') depth--;
    else if (c === ',' && depth === 0) last = i;
  }
  return last;
}
