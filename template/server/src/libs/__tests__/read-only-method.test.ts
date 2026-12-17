import { describe, it, expect } from 'vitest';
import { isReadOnlyMethod } from '../read-only-method.js';

// Reads are still slowed down (429) but never earn an IP ban strike (request guard rule 2, Tornike 17 Dec 2026).
describe('isReadOnlyMethod', () => {
  it.each(['GET', 'HEAD', 'OPTIONS'])('returns true for the read-only method %s (never arms the IP auto-ban)', (method) => {
    expect(isReadOnlyMethod({ method })).toBe(true);
  });

  it.each(['POST', 'PATCH', 'PUT', 'DELETE'])('returns false for the mutating method %s (still feeds the auto-ban)', (method) => {
    expect(isReadOnlyMethod({ method })).toBe(false);
  });
});
