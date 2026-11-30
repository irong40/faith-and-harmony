// Guard for Adam's 2026-11-27 ruling on the company name and report content:
// the legal name is written "Faith and Harmony LLC", never with "&"; no
// "(DBA)" or "a DBA of" on any page, email or report; no Part 107 certificate
// number on reports or letterhead; no SDVOSB badge (none is held); the report
// letterhead uses the fonts it bundles.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const EXT = /\.(ts|tsx|js|css|html|md|py)$/;

function walk(dir: string, out: string[] = []): string[] {
  if (statSync(dir).isFile()) return [dir];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (EXT.test(name) && !name.endsWith('legalName.spec.ts')) out.push(p);
  }
  return out;
}

// An entry is a folder, a single file, or [folder, file pattern] to scan only
// some of a folder's files.
type Scan = string | [string, RegExp];

function hits(dirs: Scan[], pattern: RegExp): string[] {
  const found: string[] = [];
  for (const entry of dirs) {
    const [d, only] = typeof entry === 'string' ? [entry, EXT] : entry;
    for (const file of walk(join(ROOT, d)).filter((p) => only.test(p))) {
      readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, i) => {
        if (pattern.test(line)) found.push(`${relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
      });
    }
  }
  return found;
}

// Everything that prints for a client: the app (src, index.html), edge
// functions, the report kit, the processing server's survey report PDF, and
// the trestle-tools generators (its .py files; its .md files are internal PRDs).
const SCANNED: Scan[] = [
  'src',
  'supabase/functions',
  'docs/report-templates',
  'processing-server',
  ['trestle-tools', /\.py$/],
  'index.html',
];

describe('company legal name (Adam 2026-11-27)', () => {
  it('never writes the name with an ampersand', () => {
    expect(hits(SCANNED, /Faith\s*(&|&amp;)\s*Harmony/)).toEqual([]);
  });

  it('never prints a DBA label', () => {
    expect(hits(SCANNED, /\(DBA\)|a DBA of|LLC DBA|` DBA \$\{/)).toEqual([]);
  });

  it('repo CLAUDE.md does not tell workers the ampersand is acceptable', () => {
    const text = readFileSync(join(ROOT, 'CLAUDE.md'), 'utf8');
    expect(text).not.toMatch(/Faith\s*&\s*Harmony/);
  });
});

describe('report kit content (Adam 2026-11-27)', () => {
  it('prints no Part 107 certificate number', () => {
    // _sai_constants.md is the internal constants table (it keeps the number as
    // a constant and is never printed); every other template prints.
    const printed = hits(['docs/report-templates'], /PIC_CERT_NUMBER|Cert #/).filter(
      (h) => !/_sai_constants\.md:/.test(h),
    );
    expect(printed).toEqual([]);
  });

  it('letterhead shows no SDVOSB badge', () => {
    const html = readFileSync(join(ROOT, 'docs/report-templates/letterhead.html'), 'utf8');
    expect(html).not.toMatch(/footer-badge">\s*SDVOSB/);
  });

  it('letterhead uses every font family it bundles', () => {
    const html = readFileSync(join(ROOT, 'docs/report-templates/letterhead.html'), 'utf8');
    const declared = new Set(
      [...html.matchAll(/@font-face\s*\{\s*font-family:\s*'([^']+)'/g)].map((m) => m[1]),
    );
    expect(declared.size).toBeGreaterThan(0);
    const rules = html.replace(/@font-face\s*\{[^}]*\}/g, '');
    const used = new Set(
      [...rules.matchAll(/font-family:\s*'([^']+)'/g)].map((m) => m[1]),
    );
    for (const family of declared) expect(used.has(family), family).toBe(true);
    expect(used.has('Inter')).toBe(false);
  });
});
