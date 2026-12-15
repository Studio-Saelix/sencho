import type { ScanSummary, VulnerabilityScan } from '@/types/security';

/**
* A synthetic image whose only runtime software is a binary compiled in a build
 * stage and copied onto an empty base (`FROM scratch`). No package manager
 * describes it, so the SBOM below lists no component for it and the scanner has
 * nothing to match against a vulnerability database.
 */
export const SOURCE_BUILT_IMAGE_REF = 'registry.example/acme/tool:1.0';

/** SBOM-style view of that image: the layer holds a file, the inventory holds no package. */
export const SOURCE_BUILT_SBOM = {
  bomFormat: 'CycloneDX',
  specVersion: '1.5',
  metadata: { component: { type: 'container', name: SOURCE_BUILT_IMAGE_REF } },
  components: [] as Array<{ type: string; name: string; version: string }>,
  // What actually runs, and what no scanner can attribute to a package.
  undescribedRuntimeFiles: ['/usr/local/bin/tool'],
};

/** The scan record the scanner stores for it: completed, no OS recognised, zero findings. */
export const SOURCE_BUILT_SCAN: VulnerabilityScan = {
  id: 1, node_id: 1, image_ref: SOURCE_BUILT_IMAGE_REF, image_digest: null, scanned_at: 1_700_000_000_000,
  total_vulnerabilities: 0, critical_count: 0, high_count: 0, medium_count: 0, low_count: 0, unknown_count: 0,
  fixable_count: 0, secret_count: 0, misconfig_count: 0, scanners_used: 'vuln', highest_severity: null,
  os_info: null, packages_read: 0, trivy_version: '0.50.0', scan_duration_ms: 1, triggered_by: 'manual', status: 'completed',
  error: null, stack_context: null, policy_evaluation: null,
};

export const SOURCE_BUILT_SUMMARY: ScanSummary = {
  image_ref: SOURCE_BUILT_IMAGE_REF, highest_severity: null, scanned_at: 1_700_000_000_000, scan_id: 1,
  os_info: null, packages_read: false, total: 0, critical: 0, high: 0, medium: 0, low: 0, unknown: 0, fixable: 0,
  secret_count: 0, misconfig_count: 0,
};
