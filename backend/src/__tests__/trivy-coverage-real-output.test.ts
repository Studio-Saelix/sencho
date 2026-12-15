/**
 * Real Trivy output (trimmed) for two images built `FROM scratch` with one copied
 * binary each. The static C binary yields no result and no `Metadata.OS`; the Go
 * binary yields no `Metadata.OS` either, but a language-package result read from
 * its build info. An OS name alone therefore cannot say whether packages were read.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseTrivyOutput } from '../services/TrivyService';

const load = (name: string) => readFileSync(path.join(__dirname, 'fixtures', 'trivy', name), 'utf8');

describe('package coverage from real Trivy output', () => {
  it('reads no packages from a static binary on an empty base', () => {
    const parsed = parseTrivyOutput(load('scratch-static-binary.json'));
    expect(parsed.os).toBeNull();
    expect(parsed.vulnerabilities).toHaveLength(0);
    expect(parsed.packagesRead).toBe(false);
  });

  it('reads language packages from a Go binary even though no OS is recognised', () => {
    const parsed = parseTrivyOutput(load('scratch-go-binary.json'));
    expect(parsed.os).toBeNull();
    expect(parsed.packagesRead).toBe(true);
    expect(parsed.vulnerabilities.length).toBeGreaterThan(0);
  });

  it('treats a recognised operating system as packages read', () => {
    const raw = JSON.stringify({ Metadata: { OS: { Family: 'alpine', Name: '3.20.3' } } });
    expect(parseTrivyOutput(raw).packagesRead).toBe(true);
  });
});
