/**
 * Structural validation for stack-update recovery services_json payloads.
 * Fail closed on any unexpected shape so eligibility, compensate, and probe
 * share one authoritative parser.
 */
import type { ImageReferenceKind } from './composeProjectContext';

export interface StackRecoveryReplicaCapture {
  containerId: string | null;
  imageId: string | null;
  repoDigest: string | null;
  /** The reference the container was created from. Absent on captures made before it was recorded. */
  imageRef?: string | null;
  state: 'running' | 'stopped' | 'none';
  rollbackTag: string | null;
}

export interface StackRecoveryServiceCapture {
  serviceName: string;
  /** Observed running replica count at capture (supported restore scale). */
  scale: number;
  hasBuild: boolean;
  declaredImageRef: string | null;
  referenceKind: ImageReferenceKind;
  replicas: StackRecoveryReplicaCapture[];
  /**
   * True for a service that ran at capture but that the captured files do not
   * declare, such as the old name of a renamed service. `scale` is how many ran.
   * It has no replicas: nothing is held for it, because the files cannot start it.
   */
  notInFiles?: true;
  /** The captured files set the service to no replicas, so it is expected to have had none. */
  zeroReplicas?: true;
  /**
   * Set when a replica did not run and nobody is known to have stopped it: its
   * container never started or kept restarting, it was stopped for a successor
   * that had not started, or it was down while a Compose run of the stack had
   * not finished. Absent on points of earlier releases.
   */
  unsettled?: true;
}

export type ParsedServicesJson =
  | { ok: true; services: StackRecoveryServiceCapture[] }
  | { ok: false };

const REPLICA_STATES = new Set(['running', 'stopped', 'none']);
const REFERENCE_KINDS = new Set<ImageReferenceKind>(['moving_tag', 'digest_pinned', 'none']);

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/** Accepts null/undefined/string; rejects any other type. */
function isNullableString(v: unknown): v is string | null | undefined {
  return v === null || v === undefined || typeof v === 'string';
}

function asNullableString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function parseReplicaCapture(raw: unknown): StackRecoveryReplicaCapture | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!isNullableString(r.containerId)
    || !isNullableString(r.imageId)
    || !isNullableString(r.repoDigest)
    || !isNullableString(r.imageRef)
    || !isNullableString(r.rollbackTag)) {
    return null;
  }
  if (typeof r.state !== 'string' || !REPLICA_STATES.has(r.state)) return null;

  const state = r.state as StackRecoveryReplicaCapture['state'];
  const imageId = asNullableString(r.imageId);
  // Running/stopped replicas must carry a protectable image identity.
  if ((state === 'running' || state === 'stopped') && !imageId?.trim()) {
    return null;
  }
  return {
    containerId: asNullableString(r.containerId),
    imageId,
    repoDigest: asNullableString(r.repoDigest),
    ...(typeof r.imageRef === 'string' ? { imageRef: r.imageRef } : {}),
    state,
    rollbackTag: asNullableString(r.rollbackTag),
  };
}

function parseServiceCapture(raw: unknown): StackRecoveryServiceCapture | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  if (!isNonEmptyString(s.serviceName)) return null;
  if (typeof s.scale !== 'number' || !Number.isInteger(s.scale) || s.scale < 0) return null;
  if (typeof s.hasBuild !== 'boolean') return null;
  if (!isNullableString(s.declaredImageRef)) return null;
  if (typeof s.referenceKind !== 'string' || !REFERENCE_KINDS.has(s.referenceKind as ImageReferenceKind)) {
    return null;
  }
  if (!Array.isArray(s.replicas)) return null;

  const replicas: StackRecoveryReplicaCapture[] = [];
  for (const item of s.replicas) {
    const replica = parseReplicaCapture(item);
    if (!replica) return null;
    replicas.push(replica);
  }
  return {
    serviceName: s.serviceName,
    scale: s.scale,
    hasBuild: s.hasBuild,
    declaredImageRef: asNullableString(s.declaredImageRef),
    referenceKind: s.referenceKind as ImageReferenceKind,
    replicas,
    ...(s.notInFiles === true ? { notInFiles: true } : {}),
    ...(s.zeroReplicas === true ? { zeroReplicas: true } : {}),
    ...(s.unsettled === true ? { unsettled: true as const } : {}),
  };
}

/** Strict structural validation for recovery services_json (fail closed). */
export function parseServicesJsonStrict(raw: string): ParsedServicesJson {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return { ok: false };
    const services: StackRecoveryServiceCapture[] = [];
    for (const item of parsed) {
      const svc = parseServiceCapture(item);
      if (!svc) return { ok: false };
      services.push(svc);
    }
    return { ok: true, services };
  } catch {
    return { ok: false };
  }
}

/** Lenient parse for callers that treat empty as no services (legacy). Prefer strict. */
export function parseServicesJson(raw: string): StackRecoveryServiceCapture[] {
  const parsed = parseServicesJsonStrict(raw);
  return parsed.ok ? parsed.services : [];
}

/** States of a container that does not run although nobody stopped it. */
export const UNSETTLED_STATES: ReadonlySet<string> = new Set(['created', 'restarting', 'removing']);

/** The services that did not run at this capture although nobody is known to have stopped them. */
export function unsettledServicesOf(servicesJson: string): string[] {
  return parseServicesJson(servicesJson).filter((svc) => svc.unsettled).map((svc) => svc.serviceName);
}

/**
 * The way to a rollback that is refused while the stack runs. `outOfReach` are the
 * ids of the containers that Stop does not find: it reads the files as they are on
 * disk, so it misses what runs under a name saved after the deploy or an encrypted one.
 */
export function stopThenRollBack(outOfReach: readonly string[]): string {
  const step = outOfReach.length > 0
    ? 'stop the containers on the host first, because Stop does not find them '
      + `(container ids: ${outOfReach.map((id) => id.slice(0, 12)).join(', ')})`
    : 'stop the stack first';
  return `To go back anyway, ${step}, then roll back.`;
}

/** What to do first when the stack's own Rollback is the way to a point at which nothing ran: it is refused while the stack runs. */
export function stopFirstAdvice(servicesJson: string): string {
  return recordedNothingRunning(servicesJson) && !recordedNoContainers(servicesJson)
    ? 'Stop the stack before that, because no service was running when the recovery point was taken. '
    : '';
}

/** Why a point names no version, for an answer that refuses it; null when its services were as they should be. */
export function unsettledPointReason(servicesJson: string): string | null {
  const names = unsettledServicesOf(servicesJson);
  if (names.length === 0) return null;
  return `The recovery point was taken while a service was not running normally (${names.join(', ')}), so it names no version. `
    + 'The stack\'s own Rollback can still restore it, but leaves that service as it was. '
    + `${stopFirstAdvice(servicesJson)}Rolling the Blueprint out again starts it.`;
}

/**
 * The services a restore of this capture leaves stopped, because none of their
 * containers ran. One that its files set to no replicas is as they say. One with neither an image nor a build is run by a provider
 * program and never has a container.
 */
export function stoppedServicesOf(servicesJson: string): string[] {
  return parseServicesJson(servicesJson)
    .filter((svc) => svc.scale === 0 && !svc.zeroReplicas && (svc.hasBuild || svc.declaredImageRef !== null))
    .map((svc) => svc.serviceName);
}

export function collectImageIds(services: StackRecoveryServiceCapture[]): string[] {
  const ids = new Set<string>();
  for (const svc of services) {
    for (const replica of svc.replicas) {
      if (replica.imageId?.trim()) ids.add(replica.imageId);
    }
  }
  return [...ids];
}

export function collectImageIdsFromServicesJson(servicesJson: string): string[] {
  return collectImageIds(parseServicesJson(servicesJson));
}

export function collectRollbackTags(services: StackRecoveryServiceCapture[]): string[] {
  const tags = new Set<string>();
  for (const svc of services) {
    for (const replica of svc.replicas) {
      if (replica.rollbackTag?.trim()) tags.add(replica.rollbackTag);
    }
  }
  return [...tags];
}

/**
 * Best-effort rollbackTag scrape for cleanup paths. Prefer strict parse; on
 * structural failure walk nested objects for string rollbackTag fields so
 * opaque holds are still removed when possible.
 */
export function scrapeRollbackTagsLenient(raw: string): string[] {
  const strict = parseServicesJsonStrict(raw);
  if (strict.ok) return collectRollbackTags(strict.services);
  try {
    const parsed: unknown = JSON.parse(raw);
    const tags = new Set<string>();
    const walk = (value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) {
        for (const item of value) walk(item);
        return;
      }
      const obj = value as Record<string, unknown>;
      if (typeof obj.rollbackTag === 'string' && obj.rollbackTag.trim()) {
        tags.add(obj.rollbackTag);
      }
      for (const nested of Object.values(obj)) walk(nested);
    };
    walk(parsed);
    return [...tags];
  } catch {
    return [];
  }
}

/** Whether a capture found no container at all, so it holds no version to bring back, not even a stopped one. */
export function recordedNoContainers(servicesJson: string): boolean {
  return recordedNothingRunning(servicesJson)
    && parseServicesJson(servicesJson).every((service) => service.replicas.length === 0);
}

/** Whether a capture found no running container, so a restore of it starts nothing. */
export function recordedNothingRunning(servicesJson: string): boolean {
  const parsed = parseServicesJsonStrict(servicesJson);
  return parsed.ok && parsed.services.every((service) => service.scale === 0);
}

export interface ServicesNotInFiles {
  /** The services that ran at capture and that the captured files cannot bring back. */
  names: string[];
  /** There are such services, and none that the files define ran: a restore would start nothing. */
  noneLeft: boolean;
  /**
   * There are such services, and the files define one that should have had a
   * container at capture and had none. That is what a renamed service looks
   * like; when services were only removed, every service in the files had one.
   */
  looksRenamed: boolean;
}

export function recordedServicesNotInFiles(servicesJson: string): ServicesNotInFiles {
  const services = parseServicesJson(servicesJson);
  const names = services.filter((service) => service.notInFiles).map((service) => service.serviceName);
  const inFiles = services.filter((service) => !service.notInFiles);
  return {
    names,
    noneLeft: names.length > 0 && inFiles.every((service) => service.scale === 0),
    looksRenamed: names.length > 0 && inFiles.some((service) => service.replicas.length === 0 && !service.zeroReplicas),
  };
}
