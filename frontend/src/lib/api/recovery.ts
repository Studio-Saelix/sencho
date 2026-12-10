import { apiFetch } from '@/lib/api';
import type { ApiFetchOptions } from '@/lib/api';

/**
 * Typed client for the node-local recovery API.
 *
 * The shapes here mirror the `Recovery` schemas in `docs/openapi.yaml`. Every
 * function resolves to a result instead of rejecting, so a surface can tell an
 * unsupported node apart from a failed request without a try/catch around each
 * call.
 */

export const RECOVERY_OPERATION_ID_HEADER = 'x-sencho-recovery-operation-id';

const RECOVERY_ERROR_CLASSES = [
  'invalid_request',
  'permission_denied',
  'capability_unavailable',
  'update_required',
  'schema_unsupported',
  'identity_unknown',
  'lock_held',
  'lock_stale',
  'repository_unavailable',
  'repository_key_unavailable',
  'source_unreadable',
  'integrity_mismatch',
  'attributes_not_restored',
  'interrupted',
  'transport_unreachable',
  'node_refused',
  'node_error',
  'internal',
  'precondition_failed',
  'dependents_changed',
  'fence_unavailable',
  'pre_restore_failed',
  'insufficient_space',
  'cleanup_failed',
  'not_cancellable',
] as const;

export type RecoveryErrorClass = (typeof RECOVERY_ERROR_CLASSES)[number];

const RECOVERY_OPERATION_KINDS = [
  'create_point',
  'verify_point',
  'restore',
  'repository_init',
  'retention_prune',
  'repository_check',
] as const;

export type RecoveryOperationKind = (typeof RECOVERY_OPERATION_KINDS)[number];

const RECOVERY_OPERATION_STATES = [
  'queued',
  'running',
  'succeeded',
  'partial',
  'failed',
  'cancelled',
  'completion_unknown',
] as const;

export type RecoveryOperationState = (typeof RECOVERY_OPERATION_STATES)[number];

export type RecoveryVolumeProtectionState = 'available' | 'unavailable' | 'update_required' | 'unknown';

export interface RecoveryVolumeProtection {
  capability: string;
  version: number;
  state: RecoveryVolumeProtectionState;
  reason: string;
}

export interface RecoveryNodeDescriptor {
  contractVersion: number;
  volumeProtection: RecoveryVolumeProtection;
  pointReads?: Array<'list' | 'download'>;
  storageKinds?: Array<'named_volume' | 'bind_root'>;
  retentionExecute?: boolean;
  repositoryCheck?: boolean;
  maintenanceApi?: boolean;
  restoreScopes?: Array<'root' | 'path'>;
  operationId: string | null;
}

export type RecoveryCoverageReason =
  | 'covered'
  | 'no_point'
  | 'in_progress'
  | 'completion_unknown'
  | 'stale'
  | 'partial_point'
  | 'failed_only'
  | 'unverified'
  | 'integrity_mismatch'
  | 'older_generation'
  | 'unsupported'
  | 'inaccessible'
  | 'identity_unknown'
  | 'evidence_inconsistent';

export interface RecoveryRootCoverage {
  storageKey: string | null;
  reason: RecoveryCoverageReason;
  coveringPointId: string | null;
}

export interface RecoveryCoverageVerdict {
  state: 'protected' | 'partially_protected' | 'unprotected' | 'unknown';
  reason:
    | 'all_roots_covered'
    | 'some_roots_covered'
    | 'no_root_covered'
    | 'capability_unavailable'
    | 'capability_update_required'
    | 'capability_unknown'
    | 'no_qualifying_storage'
    | 'root_evidence_unknown';
  roots: RecoveryRootCoverage[];
}

export type RecoveryIneligibleReason =
  | 'volume_missing'
  | 'reserved_name'
  | 'repository_volume'
  | 'sencho_volume'
  | 'anonymous_volume'
  | 'non_local_driver'
  | 'driver_options'
  | 'host_path_unreachable'
  | 'protected_host_path'
  | 'sencho_managed_path'
  | 'not_a_directory'
  | 'path_mapping_unknown'
  | 'docker_data_path'
  | 'docker_root_unknown'
  | 'outside_compose_base';

export interface RecoveryStorageRoot {
  kind?: 'named_volume' | 'bind_root';
  volumeName?: string;
  rootId?: string | null;
  role?: 'stack_source' | 'bind' | null;
  stackName?: string | null;
  label?: string | null;
  hostPath?: string | null;
  aliases?: string[];
  storageId?: string | null;
  eligible?: boolean;
  ineligibleReason?: RecoveryIneligibleReason | null;
  reason?: string | null;
  coverage?: RecoveryCoverageReason;
  coveringPointId?: string | null;
  access?: 'inaccessible';
}

export interface RecoveryStorageListing {
  roots: RecoveryStorageRoot[];
  fsRootsScope?: 'recorded_only';
  verdict: RecoveryCoverageVerdict;
  capability: RecoveryVolumeProtection;
}

export interface RecoveryStorageIdentity {
  id: string;
  locator: string;
  generation: number;
  state: 'current' | 'superseded';
  kind?: 'named_volume' | 'bind_root';
}

export interface RecoveryPointCapture {
  fileCount: number;
  byteCount: number;
  skippedCount: number;
}

export interface RecoveryPointExclusion {
  path: string;
  reason:
    | 'policy_excluded'
    | 'permission_denied'
    | 'unreadable'
    | 'vanished'
    | 'unsupported_type'
    | 'nested_mount';
}

export interface RecoveryPoint {
  id: string;
  schemaVersion: number;
  storageId: string;
  storageGeneration: number;
  repositoryId: string;
  trigger: 'manual' | 'policy' | 'pre_change' | 'pre_restore';
  actor: string;
  sourceOperationId: string;
  sourceNodeKey: string;
  engineId: string;
  capabilityVersion: number;
  startedAt: number;
  kind: 'root' | 'path';
  pathScope: string | null;
  status: 'pending' | 'succeeded' | 'partial' | 'failed' | 'completion_unknown';
  snapshotId: string | null;
  consistency: 'crash_consistent_live' | 'crash_consistent_stopped' | 'unknown';
  capture: RecoveryPointCapture | null;
  exclusions: RecoveryPointExclusion[];
  completedAt: number | null;
  failureClass: string | null;
}

export interface RecoveryVerification {
  id: string;
  pointId: string;
  method: 'engine_check_metadata' | 'engine_check_read_data';
  result: 'verified' | 'mismatch' | 'error';
  verifiedAt: number;
  operationId: string | null;
}

export interface RecoveryRepositoryCheckSummary {
  method: 'engine_check_metadata' | 'engine_check_read_data';
  result: 'verified' | 'mismatch' | 'error';
  checkedAt: number;
}

export interface RecoveryPointEntry {
  point: RecoveryPoint;
  latestVerification: RecoveryVerification | null;
}

export interface RecoveryPointsListing {
  storage: RecoveryStorageIdentity;
  points: RecoveryPointEntry[];
}

export interface RecoveryOperation {
  id: string;
  idempotencyKey: string;
  kind: RecoveryOperationKind;
  storageId: string | null;
  pointId: string | null;
  actor: string;
  transport: 'local' | 'node_proxy' | 'pilot_tunnel';
  state: RecoveryOperationState;
  errorClass: RecoveryErrorClass | null;
  errorDetail: string | null;
  processEpoch: string;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface RecoveryProgress {
  operationId: string;
  phase: 'preparing' | 'scanning' | 'transferring' | 'verifying' | 'finalizing';
  filesDone: number;
  bytesDone: number;
  bytesTotal: number | null;
}

export interface RecoveryRestoreTarget {
  kind: 'bind_root' | 'named_volume';
  hostPath?: string | null;
  volumeName?: string;
}

export interface RecoveryRestoreIntentView {
  phase: string;
  targetVolume: string | null;
  target: RecoveryRestoreTarget | null;
  pathScope: string | null;
  filesRestored: number;
  bytesRestored: number;
  verified: boolean;
  xattrWarnings: number;
}

export interface RecoveryRestoreView {
  intentId: string;
  mode: 'staged_overwrite';
  phase: string;
  fenceState: string;
  preRestorePointId: string | null;
  stagedVerified: boolean;
  filesRestored: number;
  bytesRestored: number;
  outcomeClass: string | null;
}

export interface RecoveryRepositorySummary {
  id?: string;
  locator: string;
  fingerprint: string | null;
  lastCheck: RecoveryRepositoryCheckSummary | null;
}

/** The evidence a settled operation carries. Which fields appear depends on its kind. */
export interface RecoveryOperationResult {
  point?: RecoveryPoint | null;
  verifications?: RecoveryVerification[];
  intent?: RecoveryRestoreIntentView | null;
  restore?: RecoveryRestoreView | null;
  repository?: RecoveryRepositorySummary | null;
  maintenance?: unknown;
}

export interface RecoveryOperationDetail {
  operation: RecoveryOperation;
  progress: RecoveryProgress | null;
  result: RecoveryOperationResult | null;
}

export interface RecoveryPointCreated {
  operation: RecoveryOperation;
  operationId: string;
  failureDomain: 'same_failure_domain';
  warning: string;
}

export interface RecoveryOperationAccepted {
  operation: RecoveryOperation;
  operationId: string;
}

export interface CreateRecoveryPointRequest {
  volumeName: string;
  idempotencyKey: string;
}

export interface VerifyRecoveryPointRequest {
  idempotencyKey: string;
  method?: 'engine_check_metadata' | 'engine_check_read_data';
}

export interface RestoreRecoveryPointRequest {
  targetVolumeName: string;
  idempotencyKey: string;
  targetMode?: 'new_volume';
}

export interface RecoveryRequestOptions {
  signal?: AbortSignal;
  /** Target a specific node, or null for the local node, so an operation stays where it started. */
  nodeId?: number | null;
}

export type RecoveryFailureKind =
  | 'capability_unavailable'
  | 'update_required'
  | 'recovery'
  | 'network'
  | 'malformed';

/** A failed recovery call. `kind` separates a node that cannot do this from a request that failed. */
export interface RecoveryFailure {
  kind: RecoveryFailureKind;
  status: number | null;
  errorClass: RecoveryErrorClass | null;
  code: string | null;
  reason: string | null;
  message: string;
  retryAfterSeconds?: number;
}

export type RecoveryResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: RecoveryFailure };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  if (typeof value !== 'string') return false;
  for (const candidate of values) {
    if (candidate === value) return true;
  }
  return false;
}

function isRecoveryErrorClass(value: unknown): value is RecoveryErrorClass {
  return isOneOf(RECOVERY_ERROR_CLASSES, value);
}

function isRecoveryVolumeProtection(value: unknown): value is RecoveryVolumeProtection {
  if (!isRecord(value)) return false;
  return typeof value.capability === 'string'
    && typeof value.version === 'number'
    && isOneOf(['available', 'unavailable', 'update_required', 'unknown'] as const, value.state)
    && typeof value.reason === 'string';
}

function isRecoveryNodeDescriptor(value: unknown): value is RecoveryNodeDescriptor {
  if (!isRecord(value)) return false;
  return typeof value.contractVersion === 'number'
    && isRecoveryVolumeProtection(value.volumeProtection)
    && (value.operationId === null || typeof value.operationId === 'string');
}

const RECOVERY_COVERAGE_REASONS = [
  'covered',
  'no_point',
  'in_progress',
  'completion_unknown',
  'stale',
  'partial_point',
  'failed_only',
  'unverified',
  'integrity_mismatch',
  'older_generation',
  'unsupported',
  'inaccessible',
  'identity_unknown',
  'evidence_inconsistent',
] as const;

const RECOVERY_INELIGIBLE_REASONS = [
  'volume_missing',
  'reserved_name',
  'repository_volume',
  'sencho_volume',
  'anonymous_volume',
  'non_local_driver',
  'driver_options',
  'host_path_unreachable',
  'protected_host_path',
  'sencho_managed_path',
  'not_a_directory',
  'path_mapping_unknown',
  'docker_data_path',
  'docker_root_unknown',
  'outside_compose_base',
] as const;

function isOptionalString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string';
}

function isRecoveryStorageRoot(value: unknown): value is RecoveryStorageRoot {
  if (!isRecord(value)) return false;
  if (value.kind !== undefined && value.kind !== 'named_volume' && value.kind !== 'bind_root') return false;
  if (value.role !== undefined && value.role !== null && value.role !== 'stack_source' && value.role !== 'bind') return false;
  if (value.eligible !== undefined && typeof value.eligible !== 'boolean') return false;
  if (value.access !== undefined && value.access !== 'inaccessible') return false;
  if (value.aliases !== undefined && (!Array.isArray(value.aliases) || !value.aliases.every((alias) => typeof alias === 'string'))) return false;
  if (value.ineligibleReason !== undefined && value.ineligibleReason !== null && !isOneOf(RECOVERY_INELIGIBLE_REASONS, value.ineligibleReason)) return false;
  if (value.coverage !== undefined && !isOneOf(RECOVERY_COVERAGE_REASONS, value.coverage)) return false;
  return isOptionalString(value.volumeName)
    && isOptionalString(value.rootId)
    && isOptionalString(value.stackName)
    && isOptionalString(value.label)
    && isOptionalString(value.hostPath)
    && isOptionalString(value.storageId)
    && isOptionalString(value.reason)
    && isOptionalString(value.coveringPointId);
}

function isRecoveryCoverageVerdict(value: unknown): value is RecoveryCoverageVerdict {
  if (!isRecord(value)) return false;
  if (!isOneOf(['protected', 'partially_protected', 'unprotected', 'unknown'] as const, value.state)) return false;
  if (!isOneOf([
    'all_roots_covered',
    'some_roots_covered',
    'no_root_covered',
    'capability_unavailable',
    'capability_update_required',
    'capability_unknown',
    'no_qualifying_storage',
    'root_evidence_unknown',
  ] as const, value.reason)) return false;
  return Array.isArray(value.roots) && value.roots.every((root) => (
    isRecord(root)
    && isOptionalString(root.storageKey)
    && isOneOf(RECOVERY_COVERAGE_REASONS, root.reason)
    && isOptionalString(root.coveringPointId)
  ));
}

function isRecoveryStorageListing(value: unknown): value is RecoveryStorageListing {
  if (!isRecord(value)) return false;
  return Array.isArray(value.roots)
    && value.roots.every(isRecoveryStorageRoot)
    && isRecoveryCoverageVerdict(value.verdict)
    && isRecoveryVolumeProtection(value.capability);
}

function isRecoveryStorageIdentity(value: unknown): value is RecoveryStorageIdentity {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string'
    && typeof value.locator === 'string'
    && typeof value.generation === 'number'
    && (value.state === 'current' || value.state === 'superseded');
}

function isRecoveryPoint(value: unknown): value is RecoveryPoint {
  if (!isRecord(value)) return false;
  if (!Array.isArray(value.exclusions) || !value.exclusions.every((exclusion) => (
    isRecord(exclusion)
    && typeof exclusion.path === 'string'
    && isOneOf([
      'policy_excluded',
      'permission_denied',
      'unreadable',
      'vanished',
      'unsupported_type',
      'nested_mount',
    ] as const, exclusion.reason)
  ))) return false;
  if (value.capture !== null) {
    if (!isRecord(value.capture)) return false;
    if (typeof value.capture.fileCount !== 'number'
      || typeof value.capture.byteCount !== 'number'
      || typeof value.capture.skippedCount !== 'number') return false;
  }
  return typeof value.id === 'string'
    && typeof value.schemaVersion === 'number'
    && typeof value.storageId === 'string'
    && typeof value.storageGeneration === 'number'
    && typeof value.repositoryId === 'string'
    && isOneOf(['manual', 'policy', 'pre_change', 'pre_restore'] as const, value.trigger)
    && typeof value.actor === 'string'
    && typeof value.sourceOperationId === 'string'
    && typeof value.sourceNodeKey === 'string'
    && typeof value.engineId === 'string'
    && typeof value.capabilityVersion === 'number'
    && typeof value.startedAt === 'number'
    && (value.kind === 'root' || value.kind === 'path')
    && isOptionalString(value.pathScope)
    && isOneOf(['pending', 'succeeded', 'partial', 'failed', 'completion_unknown'] as const, value.status)
    && isOptionalString(value.snapshotId)
    && isOneOf(['crash_consistent_live', 'crash_consistent_stopped', 'unknown'] as const, value.consistency)
    && (value.completedAt === null || typeof value.completedAt === 'number')
    && isOptionalString(value.failureClass);
}

function isRecoveryVerification(value: unknown): value is RecoveryVerification {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string'
    && typeof value.pointId === 'string'
    && isOneOf(['engine_check_metadata', 'engine_check_read_data'] as const, value.method)
    && isOneOf(['verified', 'mismatch', 'error'] as const, value.result)
    && typeof value.verifiedAt === 'number';
}

function isRecoveryPointsListing(value: unknown): value is RecoveryPointsListing {
  if (!isRecord(value)) return false;
  if (!isRecoveryStorageIdentity(value.storage) || !Array.isArray(value.points)) return false;
  return value.points.every((entry) => (
    isRecord(entry)
    && isRecoveryPoint(entry.point)
    && (entry.latestVerification === null || isRecoveryVerification(entry.latestVerification))
  ));
}

function isRecoveryOperation(value: unknown): value is RecoveryOperation {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string'
    && typeof value.idempotencyKey === 'string'
    && isOneOf(RECOVERY_OPERATION_KINDS, value.kind)
    && (value.storageId === null || typeof value.storageId === 'string')
    && (value.pointId === null || typeof value.pointId === 'string')
    && typeof value.actor === 'string'
    && (value.transport === 'local' || value.transport === 'node_proxy' || value.transport === 'pilot_tunnel')
    && isOneOf(RECOVERY_OPERATION_STATES, value.state)
    && (value.errorClass === null || isRecoveryErrorClass(value.errorClass))
    && (value.errorDetail === null || typeof value.errorDetail === 'string')
    && typeof value.processEpoch === 'string'
    && typeof value.createdAt === 'number'
    && typeof value.updatedAt === 'number'
    && (value.completedAt === null || typeof value.completedAt === 'number');
}

function isRecoveryProgress(value: unknown): value is RecoveryProgress {
  if (!isRecord(value)) return false;
  return typeof value.operationId === 'string'
    && isOneOf(['preparing', 'scanning', 'transferring', 'verifying', 'finalizing'] as const, value.phase)
    && typeof value.filesDone === 'number'
    && typeof value.bytesDone === 'number'
    && (value.bytesTotal === null || typeof value.bytesTotal === 'number');
}

function isRecoveryRepositorySummary(value: unknown): value is RecoveryRepositorySummary {
  if (!isRecord(value)) return false;
  if (typeof value.locator !== 'string') return false;
  if (value.fingerprint !== null && typeof value.fingerprint !== 'string') return false;
  if (value.id !== undefined && typeof value.id !== 'string') return false;
  if (value.lastCheck !== null) {
    if (!isRecord(value.lastCheck)) return false;
    if (!isOneOf(['engine_check_metadata', 'engine_check_read_data'] as const, value.lastCheck.method)) return false;
    if (!isOneOf(['verified', 'mismatch', 'error'] as const, value.lastCheck.result)) return false;
    if (typeof value.lastCheck.checkedAt !== 'number') return false;
  }
  return true;
}

function isRecoveryOperationResult(value: unknown): value is RecoveryOperationResult {
  if (!isRecord(value)) return false;
  if (value.point !== undefined && value.point !== null && !isRecoveryPoint(value.point)) return false;
  if (value.verifications !== undefined && (!Array.isArray(value.verifications) || !value.verifications.every(isRecoveryVerification))) return false;
  if (value.intent !== undefined && value.intent !== null && !isRecord(value.intent)) return false;
  if (value.restore !== undefined && value.restore !== null && !isRecord(value.restore)) return false;
  if (value.repository !== undefined && value.repository !== null && !isRecoveryRepositorySummary(value.repository)) return false;
  return true;
}

function isRecoveryOperationDetail(value: unknown): value is RecoveryOperationDetail {
  if (!isRecord(value)) return false;
  return isRecoveryOperation(value.operation)
    && (value.progress === null || isRecoveryProgress(value.progress))
    && (value.result === null || isRecoveryOperationResult(value.result));
}

async function readBody(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function failureFromResponse(response: Response, body: unknown): RecoveryFailure {
  const record = isRecord(body) ? body : {};
  const errorClass = isRecoveryErrorClass(record.errorClass) ? record.errorClass : null;
  const code = typeof record.code === 'string' ? record.code : null;
  const retryAfter = Number(response.headers.get('retry-after'));
  const kind: RecoveryFailureKind = errorClass === 'capability_unavailable' || code === 'CAPABILITY_UNAVAILABLE'
    ? 'capability_unavailable'
    : errorClass === 'update_required' || code === 'UPDATE_REQUIRED'
      ? 'update_required'
      : 'recovery';
  return {
    kind,
    status: response.status,
    errorClass,
    code,
    reason: typeof record.reason === 'string' ? record.reason : null,
    message: typeof record.error === 'string'
      ? record.error
      : `Recovery request failed (${response.status}).`,
    ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
  };
}

function networkFailure(error: unknown): RecoveryFailure {
  return {
    kind: 'network',
    status: null,
    errorClass: null,
    code: null,
    reason: null,
    message: error instanceof Error && error.message
      ? error.message
      : 'The recovery request could not reach the node.',
  };
}

function malformedFailure(status: number | null): RecoveryFailure {
  return {
    kind: 'malformed',
    status,
    errorClass: null,
    code: null,
    reason: null,
    message: 'The node sent a recovery response Sencho could not read.',
  };
}

function responseFromError(error: unknown): Response | null {
  if (!(error instanceof Error) || !('response' in error)) return null;
  return error.response instanceof Response ? error.response : null;
}

type Answer =
  | { ok: true; response: Response; body: unknown }
  | { ok: false; error: RecoveryFailure };

async function fetchAnswer(path: string, init: ApiFetchOptions): Promise<Answer> {
  let response: Response;
  try {
    response = await apiFetch(path, init);
  } catch (error) {
    const attached = responseFromError(error);
    if (attached) {
      return { ok: false, error: failureFromResponse(attached, await readBody(attached)) };
    }
    return { ok: false, error: networkFailure(error) };
  }
  return { ok: true, response, body: await readBody(response) };
}

async function request<T>(
  path: string,
  init: ApiFetchOptions,
  accepts: (value: unknown) => value is T,
): Promise<RecoveryResult<T>> {
  const answer = await fetchAnswer(path, init);
  if (!answer.ok) return answer;
  if (!answer.response.ok) {
    return { ok: false, error: failureFromResponse(answer.response, answer.body) };
  }
  if (!accepts(answer.body)) {
    return { ok: false, error: malformedFailure(answer.response.status) };
  }
  return { ok: true, data: answer.body };
}

async function requestDecoded<T>(
  path: string,
  init: ApiFetchOptions,
  decode: (body: Record<string, unknown>, response: Response) => T | null,
): Promise<RecoveryResult<T>> {
  const answer = await fetchAnswer(path, init);
  if (!answer.ok) return answer;
  if (!answer.response.ok) {
    return { ok: false, error: failureFromResponse(answer.response, answer.body) };
  }
  if (!isRecord(answer.body)) {
    return { ok: false, error: malformedFailure(answer.response.status) };
  }
  try {
    const data = decode(answer.body, answer.response);
    if (data === null) return { ok: false, error: malformedFailure(answer.response.status) };
    return { ok: true, data };
  } catch {
    return { ok: false, error: malformedFailure(answer.response.status) };
  }
}

function operationIdFrom(response: Response, operation: RecoveryOperation): string {
  return response.headers.get(RECOVERY_OPERATION_ID_HEADER) || operation.id;
}

function decodeOperationAccepted(
  body: Record<string, unknown>,
  response: Response,
): RecoveryOperationAccepted | null {
  if (!isRecoveryOperation(body.operation)) return null;
  return { operation: body.operation, operationId: operationIdFrom(response, body.operation) };
}

/** Read this node's recovery capability and contract version. */
export function getRecoveryNode(
  options: RecoveryRequestOptions = {},
): Promise<RecoveryResult<RecoveryNodeDescriptor>> {
  return request(
    '/recovery/node',
    { signal: options.signal, nodeId: options.nodeId },
    isRecoveryNodeDescriptor,
  );
}

/** List the volumes and directories considered for protection, optionally for one stack. */
export function getRecoveryStorage(
  stack?: string,
  options: RecoveryRequestOptions = {},
): Promise<RecoveryResult<RecoveryStorageListing>> {
  const query = stack ? `?stack=${encodeURIComponent(stack)}` : '';
  return request(
    `/recovery/storage${query}`,
    { signal: options.signal, nodeId: options.nodeId },
    isRecoveryStorageListing,
  );
}

/** List the points recorded for one storage identity, newest first. */
export function listRecoveryPoints(
  storageId: string,
  options: RecoveryRequestOptions = {},
): Promise<RecoveryResult<RecoveryPointsListing>> {
  return request(
    `/recovery/storage/${encodeURIComponent(storageId)}/points`,
    { signal: options.signal, nodeId: options.nodeId },
    isRecoveryPointsListing,
  );
}

/** Admit a point capture of one named volume. */
export function createRecoveryPoint(
  body: CreateRecoveryPointRequest,
  options: RecoveryRequestOptions = {},
): Promise<RecoveryResult<RecoveryPointCreated>> {
  return requestDecoded(
    '/recovery/storage/points',
    {
      method: 'POST',
      body: JSON.stringify(body),
      signal: options.signal,
      nodeId: options.nodeId,
    },
    (responseBody, response) => {
      if (!isRecoveryOperation(responseBody.operation)) return null;
      if (responseBody.failureDomain !== 'same_failure_domain') return null;
      if (typeof responseBody.warning !== 'string') return null;
      return {
        operation: responseBody.operation,
        operationId: operationIdFrom(response, responseBody.operation),
        failureDomain: responseBody.failureDomain,
        warning: responseBody.warning,
      };
    },
  );
}

/** Run a verification over the repository that holds this point. */
export function verifyRecoveryPoint(
  pointId: string,
  body: VerifyRecoveryPointRequest,
  options: RecoveryRequestOptions = {},
): Promise<RecoveryResult<RecoveryOperationAccepted>> {
  return requestDecoded(
    `/recovery/points/${encodeURIComponent(pointId)}/verify`,
    {
      method: 'POST',
      body: JSON.stringify(body),
      signal: options.signal,
      nodeId: options.nodeId,
    },
    decodeOperationAccepted,
  );
}

/** Restore a point into a new volume. */
export function restoreRecoveryPoint(
  pointId: string,
  body: RestoreRecoveryPointRequest,
  options: RecoveryRequestOptions = {},
): Promise<RecoveryResult<RecoveryOperationAccepted>> {
  return requestDecoded(
    `/recovery/points/${encodeURIComponent(pointId)}/restore`,
    {
      method: 'POST',
      body: JSON.stringify(body),
      signal: options.signal,
      nodeId: options.nodeId,
    },
    decodeOperationAccepted,
  );
}

/** Read an operation with its bounded progress and evidence. */
export function getRecoveryOperation(
  operationId: string,
  options: RecoveryRequestOptions = {},
): Promise<RecoveryResult<RecoveryOperationDetail>> {
  return request(
    `/recovery/operations/${encodeURIComponent(operationId)}`,
    { signal: options.signal, nodeId: options.nodeId },
    isRecoveryOperationDetail,
  );
}

/** Ask a running operation to stop. */
export function cancelRecoveryOperation(
  operationId: string,
  options: RecoveryRequestOptions = {},
): Promise<RecoveryResult<RecoveryOperationAccepted>> {
  return requestDecoded(
    `/recovery/operations/${encodeURIComponent(operationId)}/cancel`,
    { method: 'POST', signal: options.signal, nodeId: options.nodeId },
    (responseBody) => {
      if (!isRecoveryOperation(responseBody.operation)) return null;
      return { operation: responseBody.operation, operationId: responseBody.operation.id };
    },
  );
}
