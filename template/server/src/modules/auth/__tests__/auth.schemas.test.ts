import { describe, expect, it } from 'vitest';
import { loginSchema, registerSchema } from '../auth.schemas.js';

describe('account email validation', () => {
  const credentials = { password: 'FixturePassword1', firstName: 'Test', lastName: 'User' };
  const email = (lastLabelLength: number): string => `${'a'.repeat(60)}@${'b'.repeat(63)}.${'c'.repeat(lastLabelLength)}.test`;

  it.each([registerSchema, loginSchema])('enforces the database length before lookup or persistence', (schema) => {
    expect(schema.safeParse({ ...credentials, email: email(61) }).success).toBe(true);
    expect(schema.safeParse({ ...credentials, email: email(62) }).success).toBe(false);
  });
});
