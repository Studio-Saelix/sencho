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

/** Trimmed output of the managed default release for an Alpine image with Python and two fake credentials. */
describe('real Trivy 0.77.0 output', () => {
  it('reads packages, vulnerabilities, secrets and the platform of an image scan', () => {
    const parsed = parseTrivyOutput(load('image-0.77.0.json'));

    expect(parsed).toMatchObject({ os: 'alpine 3.17.3', imagePlatform: 'linux/amd64', packagesRead: true });
    expect(parsed.vulnerabilities).toHaveLength(4);
    expect(parsed.vulnerabilities[0]).toMatchObject({
      vulnerabilityId: 'CVE-2023-42363',
      pkgName: 'busybox',
      installedVersion: '1.35.0-r29',
      fixedVersion: '1.35.0-r31',
      severity: 'MEDIUM',
      status: 'fixed',
      cvssScore: 5.5,
      cvssSource: 'nvd',
      vendorSeverity: 'MEDIUM',
      purl: 'pkg:apk/alpine/busybox@1.35.0-r29?arch=x86_64&distro=3.17.3',
    });
    expect(parsed.vulnerabilities[2]).toMatchObject({
      pkgName: 'pip',
      pkgPath: 'usr/local/lib/python3.9/site-packages/pip-22.0.4.dist-info/METADATA',
    });
    expect(parsed.secrets.map((s) => [s.ruleId, s.severity, s.target, s.startLine])).toEqual([
      ['aws-access-key-id', 'CRITICAL', '/srv/creds.env', 1],
      ['github-pat', 'CRITICAL', '/srv/creds.env', 2],
    ]);
  });

  it('keeps the rule IDs that misconfiguration acknowledgements match on', () => {
    const parsed = parseTrivyOutput(load('config-0.77.0.json'));

    expect(parsed.misconfigs.map((m) => [m.ruleId, m.severity, m.target])).toEqual([
      ['DS-0001', 'MEDIUM', 'Dockerfile'],
      ['DS-0002', 'HIGH', 'Dockerfile'],
      ['KSV-0001', 'MEDIUM', 'k8s/pod.yaml'],
      ['KSV-0001', 'MEDIUM', 'k8s/pod.yaml'],
    ]);
  });
});
