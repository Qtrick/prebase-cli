/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';

const sources = import.meta.glob('../../**/*.tsx', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

describe('product control source policy', () => {
  it('keeps native browser select popups out of product surfaces', () => {
    const violations = Object.entries(sources)
      .filter(([path]) => !path.includes('/__tests__/') && !/\.test\.tsx$/.test(path))
      .filter(([, source]) => /<select\b/.test(source))
      .map(([path]) => path);
    expect(violations).toEqual([]);
  });
});
