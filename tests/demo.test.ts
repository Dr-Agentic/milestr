import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';

const root = path.resolve(__dirname, '..');

describe('documentation demo', () => {
  it('matches the current dashboard and sample data', () => {
    const result = spawnSync(process.execPath, [path.join(root, 'demo', 'generate.mjs'), '--check'], {
      cwd: root,
      encoding: 'utf8'
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('is self-contained and keeps the dashboard interactions', () => {
    const html = fs.readFileSync(path.join(root, 'demo', 'index.html'), 'utf8');
    const dom = new JSDOM(html, {
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      url: 'https://example.test/demo/'
    });
    try {
      const doc = dom.window.document;
      expect(doc.title).toContain('Milestr Demo');
      expect(doc.querySelector('.milestr-demo-banner')?.textContent).toContain('Sample data');
      expect(doc.querySelectorAll('script[src], link[href]')).toHaveLength(0);
      const tabs = Array.from(doc.querySelectorAll<HTMLButtonElement>('.tab'));
      expect(tabs.map(tab => tab.textContent)).toEqual(['KPIs', 'Timeline', 'Tree', 'Kanban', 'List']);
      const ids = ['kpis', 'timeline', 'tree', 'kanban', 'list'];
      tabs.forEach((tab, index) => {
        tab.click();
        expect(doc.querySelector('.view.active')?.id).toBe(ids[index]);
      });
      doc.querySelector<HTMLElement>('#timeline [data-detail-open="I1.1"]')?.click();
      expect(doc.getElementById('detail-drawer-title')?.textContent).toBe('User Authentication');
      doc.getElementById('theme-toggle')?.click();
      expect(doc.documentElement.getAttribute('data-theme')).toBe('dark');
    } finally {
      dom.window.close();
    }
  });
});
