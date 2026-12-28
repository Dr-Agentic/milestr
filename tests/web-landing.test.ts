import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const file = path.join(__dirname, '..', 'web', 'index.html');

describe('Milestr landing page', () => {
  it('ships a self-contained page describing the three ways to use Milestr', () => {
    expect(fs.existsSync(file)).toBe(true);
    const html = fs.readFileSync(file, 'utf8');
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<meta name="viewport"');
    expect(html).toContain('</html>');
    expect(html).toContain('Local CLI');
    expect(html).toContain('Hosted MCP server');
    expect(html).toContain('Milestr Cloud web app');
    expect(html).toContain('href="/auth/google"');
    expect(html).toContain('https://github.com/Dr-Agentic/milestr');
    expect(html).toContain('https://www.npmjs.com/package/milestr');
    expect(html).toContain('staging.demo.milestr.specialized.live');
    expect(html).toContain('https://demo.milestr.specialized.live');
    expect(html).not.toMatch(/cloudfront\.net/);
    expect(html).not.toMatch(/<script[^>]+src=/);
  });
});
