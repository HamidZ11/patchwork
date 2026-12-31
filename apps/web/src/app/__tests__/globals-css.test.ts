// @vitest-environment node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(fileURLToPath(new URL('../globals.css', import.meta.url)), 'utf-8');

describe('globals.css', () => {
  // The create-next-app default (`Arial, Helvetica, sans-serif` on `body`)
  // silently replaced Geist everywhere until ea5eda4.
  it('starts every font-family with a Geist font', () => {
    const families = [...css.matchAll(/font-family:\s*([^;]+);/g)].map((match) => match[1]);

    expect(families.length).toBeGreaterThan(0);
    expect(families.filter((family) => !family.startsWith('var(--font-geist-'))).toEqual([]);
  });
});
