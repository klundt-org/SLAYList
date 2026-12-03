// Copyright (c) 2026 Ray Klundt
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Sprint 8.3: the app stays installable to the home screen. Guards the manifest, its icons, the
 * index.html links, and that SWA serves the static files instead of rewriting them to index.html.
 */

/// <reference types="node" />
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
const pub = (name: string) => here(`../public/${name}`);

describe('PWA install basics (Sprint 8.3)', () => {
  const manifest = JSON.parse(readFileSync(pub('manifest.webmanifest'), 'utf8')) as {
    name: string;
    start_url: string;
    display: string;
    icons: Array<{ src: string; sizes: string; purpose: string }>;
  };

  it('manifest has what browsers need to offer "Add to Home Screen"', () => {
    expect(manifest.name).toBe('SLAYList');
    expect(manifest.start_url).toBe('/');
    expect(manifest.display).toBe('standalone');
    const sizes = manifest.icons.map((i) => `${i.sizes}/${i.purpose}`);
    expect(sizes).toEqual(expect.arrayContaining(['192x192/any', '512x512/any', '512x512/maskable']));
  });

  it('every icon the manifest and index.html name exists', () => {
    for (const icon of manifest.icons) expect(existsSync(pub(icon.src.slice(1))), icon.src).toBe(true);
    const html = readFileSync(here('../index.html'), 'utf8');
    for (const href of ['/manifest.webmanifest', '/apple-touch-icon.png', '/favicon-32.png']) {
      expect(html).toContain(`href="${href}"`);
      expect(existsSync(pub(href.slice(1))), href).toBe(true);
    }
    expect(html).toContain('viewport-fit=cover');
  });

  it('SWA serves the manifest and icons as files, not the index.html fallback', () => {
    const cfg = JSON.parse(readFileSync(pub('staticwebapp.config.json'), 'utf8')) as {
      navigationFallback: { exclude: string[] };
      mimeTypes: Record<string, string>;
    };
    const excluded = cfg.navigationFallback.exclude.join(' ');
    expect(excluded).toMatch(/png/);
    expect(excluded).toMatch(/webmanifest/);
    expect(cfg.mimeTypes['.webmanifest']).toBe('application/manifest+json');
  });
});
