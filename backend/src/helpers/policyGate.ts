import type { Request, Response } from 'express';
import {
  enforcePolicyForImageRefs,
  enforcePolicyPreDeploy,
  evaluateRemoteCandidateSupport,
  jobImages,
  refuseChangedImageIds,
  type EvaluatedCandidate,
  type PolicyEnforcementOptions,
  type PolicyViolation,
} from '../services/PolicyEnforcement';
import { allowedPolicyEvidence, type AllowedPolicyEvidence } from '../services/allowedPolicyEvidence';
import DockerController from '../services/DockerController';
import { DatabaseService } from '../services/DatabaseService';
import type { ScanPolicy } from '../services/DatabaseService';
import { NotificationService } from '../services/NotificationService';
import TrivyService, { DIGEST_CACHE_TTL_MS } from '../services/TrivyService';
import { daemonTagDigest, heldImage, startedVariant } from '../services/candidateImage';
import { platformCacheKey } from '../services/gitops/platformNames';
import { isIdOfImage, isImageId } from '../services/imageReferenceKind';
import { parseImageRef } from '../services/registry-api';
import { probeRemoteCapability } from './remoteCapabilities';
import { CANDIDATE_IMAGE_GATE_CAPABILITY } from '../services/CapabilityRegistry';
import { deployPulls } from '../utils/deployPulls';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';
import { describeReason, summarizeBlockReasons } from '../utils/policy-risk';
import { IMAGE_ID_CHANGED, IMAGE_ID_MISMATCH, NODE_WIDE_EVIDENCE_TARGET, UNREADABLE_IMAGE_REFERENCE, UNREADABLE_PROJECT, evidenceSummaryPattern, type EvidenceGateDecision } from '../services/securityEvidence';

export { allowedPolicyEvidence, type AllowedPolicyEvidence };

type BlockableAction = 'deploy' | 'update' | 'rollback';

/**
 * Targets that stand for something other than an image. The node-wide sentinel is
 * the target a scanner-availability record carries; the other two are the
 * placeholders a node-wide refusal puts in the violation list so the caller has
 * something to render. None is an image, so none belongs in an `images=[...]`
 * list. Every entry is parenthesised on purpose: `node` alone is a valid bare
 * image name, so filtering on it would drop a real image from the message.
 */
const NON_IMAGE_TARGETS: ReadonlySet<string> = new Set([
  NODE_WIDE_EVIDENCE_TARGET,
  '(scanner unavailable)',
  '(compose parse error)',
]);

/** The image references an evidence refusal is about, de-duplicated. */
function unprovenImages(violations: PolicyViolation[], evidence?: EvidenceGateDecision): string[] {
  const images = new Set<string>();
  for (const v of violations) {
    if (v.error && !NON_IMAGE_TARGETS.has(v.imageRef)) images.add(v.imageRef);
  }
  for (const a of evidence?.applications ?? []) {
    if (a.outcome === 'block' && a.target && !NON_IMAGE_TARGETS.has(a.target)) images.add(a.target);
  }
  return [...images];
}

/** Append `images=[...]` when there is at least one image to name. */
function namedImages(images: readonly string[]): string {
  return images.length > 0 ? ` images=[${images.join(', ')}]` : '';
}

/**
 * The sentence for a payload carrying at least one genuine match.
 *
 * The matched images are named, as they were before the evidence-aware message:
 * on the unattended paths this sentence is the only account of which images were
 * involved.
 *
 * A payload can carry a genuine match *and* images the gate could not examine.
 * Naming only the matches leaves the second half of the block invisible here: the
 * operator fixes these, redeploys, and only then meets the other one. The matches
 * stay the subject of the sentence, since they are why the block happened, so the
 * unevaluated images are a second clause rather than a rewrite.
 *
 * "could not be evaluated" rather than "could not be scanned", because the clause
 * also covers an image whose scan completed and whose policy evaluation threw.
 * Calling that a scan failure would send the operator to the scanner instead of
 * to whatever made the evaluation fail.
 */
function describeMatchedBlock(
  name: string,
  action: BlockableAction,
  genuine: PolicyViolation[],
  unevaluated: readonly string[],
): string {
  const images = genuine
    .map((v) => v.imageRef)
    .filter((ref) => !NON_IMAGE_TARGETS.has(ref))
    .join(', ');
  const matched = `Policy "${name}" blocked ${action}: ${genuine.length} image(s) matched ${summarizeBlockReasons(genuine)} images=[${images}]`;
  if (unevaluated.length === 0) return matched;
  return `${matched}; ${unevaluated.length} image(s) could not be evaluated images=[${unevaluated.join(', ')}]`;
}

/**
 * One-line block message, shared by the thrown-error and 409-response paths so
 * they never drift.
 *
 * A block is reached two ways, and the message has to tell them apart. Either a
 * scanned image matched a risk input, or the gate could not obtain the evidence
 * it needed and the configured availability policy refused. Reporting the
 * second as "matched scan policy conditions" is false and, on the unattended
 * paths that only have this sentence (bulk deploy, the scheduler, auto-update,
 * Git sources, rollback), it is the operator's only explanation.
 *
 * The images are named in every branch. On those same unattended paths this one
 * sentence is the only account of which images were involved, so an image the
 * gate could not examine has to appear even when the block happened for another
 * reason on a sibling image.
 */
export function describePolicyBlock(
  policy: ScanPolicy | undefined,
  violations: PolicyViolation[],
  action: BlockableAction = 'deploy',
  evidence?: EvidenceGateDecision,
): string {
  const block = describeBlock(policy, violations, action, evidence);
  // Unlike a failed scan, which is tried again, this stays until the operator
  // acts, so the message says on what.
  const causes = new Set(violations.flatMap(({ error }) =>
    (error && ([UNREADABLE_PROJECT, IMAGE_ID_CHANGED, IMAGE_ID_MISMATCH].includes(error) || error.startsWith(UNREADABLE_IMAGE_REFERENCE)) ? [error] : [])));
  return causes.size > 0 ? `${block}. ${[...causes].join(' ')}` : block;
}

function describeBlock(
  policy: ScanPolicy | undefined,
  violations: PolicyViolation[],
  action: BlockableAction,
  evidence?: EvidenceGateDecision,
): string {
  const name = policy?.name ?? 'policy';
  // A genuine match is one with no `error` set; an `error` marks a violation
  // standing in for evidence the gate could not obtain.
  const genuine = violations.filter((v) => !v.error);
  // Collected before the branch, because a payload can carry both kinds and the
  // unscanned images have to be named either way. Both sources of an unproven
  // image are used here, not just the violations, so an image a rule blocked is
  // named whether or not it also produced a violation row.
  const unproven = unprovenImages(violations, evidence);
  if (genuine.length > 0) {
    return describeMatchedBlock(name, action, genuine, unproven);
  }
  // Only a rule that actually blocked makes this sentence the account of the
  // block. An application that merely allowed or warned about one image is not
  // why the deploy stopped, and citing it would name the wrong rule while
  // omitting the cause that is: an image whose policy evaluation threw produces
  // a record and a violation but no application at all, because no setting
  // governs it. That case falls through to the sentence below, which says what
  // it actually is.
  const blocking = (evidence?.applications ?? []).filter((a) => a.outcome === 'block');
  if (blocking.length > 0) {
    // The images are named here too. Before this, an evidence block on a
    // multi-image stack reported the rule and nothing else, so a scheduled
    // auto-update blocked by one failed scan could not say which image failed.
    return `Policy "${name}" blocked ${action} because required security evidence was unavailable: ${evidence?.summary}${namedImages(unproven)}`;
  }
  const unevaluated = violations
    .map((v) => v.imageRef)
    .filter((ref) => !NON_IMAGE_TARGETS.has(ref));
  return `Policy "${name}" blocked ${action}: ${violations.length} image(s) could not be evaluated${namedImages(unevaluated)}`;
}

/**
 * Whether a text is, from start to end, a sentence `describePolicyBlock` writes
 * for a rollback. A caller that stores what another node answered uses it to
 * keep out anything else that arrives under the same refusal code.
 */
export function isRollbackPolicyBlock(text: string): boolean {
  const image = '[A-Za-z0-9][A-Za-z0-9._/:@+-]*';
  const images = ` images=\\[(?:${image}(?:, ${image})*)?\\]`;
  const count = '\\d+ image\\(s\\)';
  const input = `(?:${(['severity', 'kev', 'fixable'] as const)
    .map((reason) => describeReason(reason).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`;
  const unevaluated = `${count} could not be evaluated`;
  return new RegExp(`^Policy "[^\\n]+?" blocked rollback(?:${[
    `: ${count} matched (?:${input}(?: \\+ ${input})*|scan policy conditions)${images}(?:; ${unevaluated}${images})?`,
    ` because required security evidence was unavailable: ${evidenceSummaryPattern()}(?:${images})?`,
    `: ${unevaluated}(?:${images})?`,
  ].join('|')})$`).test(text);
}

// Bypass requires `?ignorePolicy=true` AND `req.user.role === 'admin'`. The
// `stack:deploy` permission alone is not sufficient because the `deployer`
// role has that permission for day-to-day deploys.
export function buildPolicyGateOptions(
  req: Request,
  overrides: {
    bypass?: boolean;
    actor?: string;
    /** Which image this operation will run. Defaults to the installed one. */
    imageSource?: PolicyEnforcementOptions['imageSource'];
    /** True when no person is in the loop for this operation. */
    unattended?: boolean;
  } = {},
): PolicyEnforcementOptions {
  const defaultBypass = req.query.ignorePolicy === 'true' && req.user?.role === 'admin';
  return {
    bypass: overrides.bypass ?? defaultBypass,
    actor: overrides.actor ?? req.user?.username ?? 'unknown',
    ip: (req.ip ?? req.socket.remoteAddress ?? '') as string,
    auditMethod: req.method,
    auditPath: req.originalUrl || req.url,
    ...(overrides.imageSource ? { imageSource: overrides.imageSource } : {}),
    ...(overrides.unattended === undefined ? {} : { unattended: overrides.unattended }),
    // Put the decision on the response when the gate is reached through a service
    // several calls deep; `policyEvidenceFor(res)` then reads it at the success
    // response. `req.res` is absent only for a request built outside Express.
    onAllowed: (allowed) => {
      if (req.res) req.res.locals.policyEvidence = allowed;
    },
  };
}

/**
 * Build the gate options for an unattended operation (scheduler, auto-update,
 * webhook, Git source, mesh). `unattended: true` by default because every caller
 * of this builder runs without a person present; a caller that is actually
 * attended passes `unattended: false`.
 */
export function buildSystemPolicyGateOptions(
  actor: string,
  overrides: Partial<Pick<PolicyEnforcementOptions,
    'bypass' | 'auditPath' | 'auditMethod' | 'onAllowed' | 'imageSource' | 'unattended' | 'projectPlatforms' | 'overlayDir'>> = {},
): PolicyEnforcementOptions {
  return {
    bypass: overrides.bypass ?? false,
    actor,
    auditMethod: overrides.auditMethod ?? 'POST',
    auditPath: overrides.auditPath,
    onAllowed: overrides.onAllowed,
    unattended: overrides.unattended ?? true,
    ...(overrides.imageSource ? { imageSource: overrides.imageSource } : {}),
    ...(overrides.projectPlatforms ? { projectPlatforms: overrides.projectPlatforms } : {}),
    ...(overrides.overlayDir ? { overlayDir: overrides.overlayDir } : {}),
  };
}

/**
 * Spread into the success body of a handler that called `runPolicyGate`, so the
 * caller of an operation that proceeded on incomplete evidence can see that it did.
 */
export function policyEvidenceFor(res: Response): { policyEvidence?: AllowedPolicyEvidence } {
  const policyEvidence = res.locals.policyEvidence as AllowedPolicyEvidence | undefined;
  return policyEvidence ? { policyEvidence } : {};
}

/**
 * Throws when the gate blocks. Returns what the operation was allowed on, for
 * callers that report it; the unattended ones rely on the audit row the gate
 * writes and may ignore the return value. `evaluatedCandidates` is what the
 * pull executor compares its fetched digests against.
 */
export async function assertPolicyGateAllows(
  stackName: string,
  nodeId: number,
  options: PolicyEnforcementOptions,
): Promise<{
  policyEvidence?: AllowedPolicyEvidence;
  evaluatedCandidates?: EvaluatedCandidate[];
  pullServices?: string[];
  noPullOnUp?: boolean;
}> {
  const gate = await enforcePolicyPreDeploy(stackName, nodeId, options);
  if (!gate.ok) {
    throw new Error(describePolicyBlock(gate.policy, gate.violations, 'deploy', gate.evidence));
  }
  return {
    ...allowedPolicyEvidence(gate),
    ...(gate.evaluatedCandidates ? { evaluatedCandidates: gate.evaluatedCandidates } : {}),
    ...(gate.pullServices ? { pullServices: gate.pullServices } : {}),
    ...(gate.noPullOnUp ? { noPullOnUp: true } : {}),
  };
}

/**
 * Returns true if the deploy may proceed. Returns false after sending a 409,
 * in which case the caller must return immediately. When it proceeds on
 * incomplete evidence the decision is kept on `res.locals` for
 * `policyEvidenceFor` to add to the success response, and the candidates it
 * evaluated are kept there for `pulledCandidateVerifier`.
 *
 * `describeRefusal` runs before the 409 is sent, for a caller that has to put
 * something back first and say in the answer whether it could.
 */
export async function runPolicyGate(
  req: Request,
  res: Response,
  stackName: string,
  nodeId: number,
  overrides: {
    imageSource?: PolicyEnforcementOptions['imageSource'];
    unattended?: boolean;
  } = {},
  describeRefusal: (message: string) => Promise<{ error: string; failureClass?: 'post_mutation' }> = async (message) => ({ error: message }),
): Promise<boolean> {
  const gate = await enforcePolicyPreDeploy(stackName, nodeId, buildPolicyGateOptions(req, overrides));
  if (!gate.ok) {
    const described = await describeRefusal(describePolicyBlock(gate.policy, gate.violations, 'deploy', gate.evidence));
    res.status(409).json({
      ...described,
      ...policyBlockPayload(gate.policy, gate.violations, gate.evidence),
    });
    return false;
  }
  if (gate.evaluatedCandidates) res.locals.evaluatedCandidates = gate.evaluatedCandidates;
  if (gate.pullServices) res.locals.pullServices = gate.pullServices;
  if (gate.noPullOnUp) res.locals.noPullOnUp = true;
  return true;
}

/** Thrown when the image the pull actually fetched is not the one the gate proved. */
export class PulledCandidateBlockedError extends Error {
  public constructor(
    public readonly gate: { policy?: ScanPolicy; violations: PolicyViolation[]; evidence?: EvidenceGateDecision },
    action: BlockableAction = 'update',
  ) {
    super(describePolicyBlock(gate.policy, gate.violations, action, gate.evidence));
    this.name = 'PulledCandidateBlockedError';
  }
}

/**
 * Confirm that the pull installed the image the gate evaluated.
 *
 * A tag can move between the gate and the pull, so the digest that was proven and
 * the digest that landed can differ. The pulled image is local by then and not
 * yet running, so it is re-evaluated as an installed image: a block throws before
 * `up`, and the previous workload is untouched. A matching digest costs one
 * inspect per ref and no scan.
 *
 * The platform child is chosen before the pull, from each service's own
 * `platform:` or the project's default platform before the node's, so the variant
 * Compose resolves is the one the gate scanned, and a moved image is evaluated
 * again as that same variant. That is the only reliable boundary: after a pull the
 * image store can hold several children of one index, and it does not record
 * which one Compose will select.
 *
 * An image a `pre_start` hook runs is the exception: Compose names no platform
 * for the hook, and pulls the image with rules of its own, so what Docker picks
 * from the images the node holds now is what the hook starts. That variant, and
 * the variant of each service that runs the same image, is evaluated here unless
 * the gate decided on exactly that image.
 *
 * A job is another one: `up` pulls for it after this check. The image it then
 * starts, held or still in the registry, is evaluated here too. A pull neither
 * Sencho nor the daemon gets an answer for counts as a failed scan.
 *
 * An image given by its ID must still be the one that was evaluated. A pull or a
 * build can leave a tag with the text of a shortened ID, which Docker reads first,
 * so any change is refused and not evaluated again.
 */
export async function verifyPulledCandidates(
  stackName: string,
  nodeId: number,
  candidates: readonly EvaluatedCandidate[] | undefined,
  options: PolicyEnforcementOptions,
  action: BlockableAction = 'update',
): Promise<void> {
  if (!candidates || candidates.length === 0) return;
  const changedIds = new Map<string, string>();
  for (const candidate of candidates) {
    if (!('heldAs' in candidate)) continue;
    const held = await heldImage(nodeId, candidate.ref);
    const { id, platform } = candidate.heldAs;
    if ((held?.id ?? null) === id && (held?.platform ?? null) === platform) continue;
    const mismatch = held?.id && !isIdOfImage(candidate.ref, held.id);
    changedIds.set(candidate.shownAs ?? candidate.ref, mismatch ? IMAGE_ID_MISMATCH : IMAGE_ID_CHANGED);
  }
  if (changedIds.size > 0) {
    const gate = refuseChangedImageIds(stackName, nodeId, changedIds, options);
    if (!gate.ok) throw new PulledCandidateBlockedError(gate, action);
  }
  const checks: Array<{ ref: string; platform: string | null }> = [];
  const pulledForJobs: Array<{ ref: string; platform: string | null }> = [];
  for (const ref of new Set(candidates.map((candidate) => candidate.ref))) {
    const ofRef = candidates.filter((candidate) => candidate.ref === ref);
    const hook = ofRef.find((candidate) => 'variants' in candidate);
    // An image given by its ID is confirmed above. One only the hook of an update names is evaluated here.
    if (!hook && !parseImageRef(ref)) continue;
    // An image that is not on the node after a pull that was supposed to fetch
    // it certainly is not provably the one that was scanned.
    const held = await heldImage(nodeId, ref);
    const digests = new Set([held?.id, ...held?.digests ?? []].map((digest) => digest?.toLowerCase()));
    const holds = (evaluated: readonly string[]) => evaluated.some((digest) => digests.has(digest.toLowerCase()));
    if (hook) {
      const variantOf = (platform: string | null) => (platform ? platformCacheKey(platform) : held?.platform ?? null);
      const variants = hook.variants.map((variant) => variant && startedVariant(held, variant));
      for (const [index, starts] of (await jobImages(nodeId, hook.jobs, held)).entries()) {
        if (starts.held) variants.push(null);
        const decided = (platform: string | null, named: readonly string[]) => hook.decided.some((image) =>
          image.platform === platform && image.digests.some((digest) => named.includes(digest)));
        // The daemon does the pull, so its own answer says whether the tag still names an image the gate decided on.
        const proven = starts.unanswered
          ? decided(starts.unanswered.platform, [await daemonTagDigest(nodeId, ref) ?? ''])
          : !starts.pulled || decided(starts.pulled.platform, starts.pulled.digests);
        if (!proven) pulledForJobs.push({ ref, platform: hook.jobs[index].platform });
      }
      const undecided = [...new Set(variants)].filter((variant) => variantOf(variant) === null || !hook.decided.some((decided) =>
        decided.platform === variantOf(variant) && holds(decided.digests)));
      // What Docker picks is checked once when a service names that variant.
      checks.push(...undecided
        .filter((variant) => variant || !undecided.some((other) => other && variantOf(other) === variantOf(null)))
        .map((platform) => ({ ref, platform })));
      if (hook.variants.length > 0) continue;
    }
    for (const candidate of ofRef) {
      if ('indexDigest' in candidate && !holds([candidate.indexDigest, candidate.platformDigest])) {
        checks.push({ ref, platform: candidate.platform ? startedVariant(held, candidate.platform) : null });
      }
    }
  }
  if (checks.length + pulledForJobs.length === 0) return;
  const checkedRefs = [...new Set([...checks, ...pulledForJobs].map(({ ref }) => ref))];
  const imageNames = new Map(candidates.flatMap(({ ref, shownAs }) => (shownAs ? [[ref, shownAs] as const] : [])));
  console.warn(
    '[Policy] The pull for %s left an image the gate did not evaluate; evaluating: %s',
    sanitizeForLog(stackName), sanitizeForLog(checkedRefs.map((ref) => imageNames.get(ref) ?? ref).join(', ')),
  );
  for (const { images, ...source } of [
    // It lives on the node now, so it is scanned as one; `pulledCandidate` keeps
    // the candidate vocabulary, so an unattended update is still held by the
    // rule that governs unattended evidence.
    { images: checks, imageSource: 'installed' as const, pulledCandidate: true },
    // What `up` pulls for a job is still in the registry.
    { images: pulledForJobs, imageSource: 'registry' as const },
  ]) {
    if (images.length === 0) continue;
    const gate = await enforcePolicyForImageRefs(stackName, nodeId, [...new Set(images.map(({ ref }) => ref))], {
      ...options,
      ...source,
      ...(imageNames.size > 0 ? { imageNames } : {}),
      projectPlatforms: async () => ({
        services: images.map(({ ref, platform }) => ({ name: ref, image: ref, platform, hooks: [] })),
        fallback: null,
      }),
    });
    if (!gate.ok) throw new PulledCandidateBlockedError(gate, action);
  }
}

/**
 * The post-pull verifier for the candidates one gate decision evaluated, for
 * callers that hold the decision directly rather than on a request. Returns
 * undefined when the operation pulls nothing, so a caller can pass it straight
 * through to the update executor without adding a pointless check.
 */
export function evaluatedCandidateVerifier(
  stackName: string,
  nodeId: number,
  candidates: readonly EvaluatedCandidate[] | undefined,
  options: PolicyEnforcementOptions,
  action: BlockableAction = 'update',
): (() => Promise<void>) | undefined {
  if (!candidates || candidates.length === 0) return undefined;
  return () => verifyPulledCandidates(stackName, nodeId, candidates, options, action);
}

/**
 * The pull boundary a plain `up` deploy needs: the services and references to
 * pull first and the verifier to run on what landed. Undefined when the gate
 * evaluated no candidate and no pull-disabling guard is needed, so a non-pulling
 * deploy keeps its ordinary `up`. A no-pull guard without candidates covers a
 * not-yet-due interval policy and a model that would not render in compose mode.
 */
export interface DeployCandidateVerification {
  pullServices: string[];
  /**
   * Candidate refs no Compose service declares: references from Compose's own
   * image list that the rendered model does not attribute to a service. They
   * are pulled by ref so the boundary never refreshes an unrelated service, as
   * the variant the project names when it names one. The image of a service that
   * `compose pull` cannot pull because of its hooks is pulled the same way.
   */
  pullRefs: Array<{ ref: string; platform?: string }>;
  /**
   * Set when a hook or a job runs an image, or one is given by its ID: the verifier
   * waits until Compose has fetched and built what is left for `up`. `build` only
   * builds, because the pulls above fetch the evaluated images. `pull` also fetches
   * by the pull policies: the gate evaluated no registry image, or a service cannot
   * be pulled above.
   */
  imagesFirst?: 'pull' | 'build';
  /** Services whose image is given by its ID, which nothing may pull. */
  keepImages?: string[];
  /** Absent when the boundary exists only to keep `up` from fetching. */
  verifyPulled?: () => Promise<void>;
}

export function evaluatedDeployCandidateVerification(
  stackName: string,
  nodeId: number,
  candidates: readonly EvaluatedCandidate[] | undefined,
  options: PolicyEnforcementOptions,
  evaluatedPullServices?: readonly string[],
  noPullOnUp = false,
): DeployCandidateVerification | undefined {
  const verifyPulled = evaluatedCandidateVerifier(stackName, nodeId, candidates, options, 'deploy');
  if (!verifyPulled && !noPullOnUp) return undefined;
  const registryCandidates = (candidates ?? []).filter((candidate) => 'indexDigest' in candidate);
  // A service that `compose pull` cannot pull leaves the images of its hooks to `up`.
  const hookImages = (candidates ?? []).filter((candidate) => 'variants' in candidate);
  const { plainUp, upPulls } = deployPulls(registryCandidates.length, noPullOnUp, hookImages.some(({ unpullable }) => unpullable));
  const pullServices = [...new Set(
    evaluatedPullServices && evaluatedPullServices.length > 0
      ? evaluatedPullServices
      : registryCandidates.flatMap((candidate) => candidate.services ?? []),
  )];
  const byReference = plainUp ? [] : (candidates ?? []).filter((candidate) => 'pullByReference' in candidate);
  // The plan orders the pulls of one image, so they go before the candidates that name no service.
  const pullRefs = [...new Map([...byReference, ...registryCandidates.filter((candidate) => !candidate.services?.length)]
    .map(({ ref, platform }) => [`${ref} ${platform ?? ''}`, { ref, ...(platform ? { platform } : {}) }] as const)).values()];
  const imagesFirst = hookImages.length > 0 || candidates?.some((candidate) => 'heldAs' in candidate) ? { imagesFirst: upPulls ? 'pull' as const : 'build' as const } : {};
  const keepImages = (candidates ?? []).flatMap((candidate) => ('heldAs' in candidate ? candidate.keptBy ?? [] : []));
  return { pullServices: plainUp ? [] : pullServices, pullRefs, ...imagesFirst, ...(keepImages.length > 0 ? { keepImages } : {}), ...(verifyPulled ? { verifyPulled } : {}) };
}

/**
 * The post-pull verifier for a request that already ran `runPolicyGate`.
 * `runPolicyGate` keeps the evaluated candidates on `res.locals`; this closes
 * over the same request so the re-gate honors the same bypass.
 */
export function pulledCandidateVerifier(
  req: Request,
  res: Response,
  stackName: string,
  nodeId: number,
): (() => Promise<void>) | undefined {
  const candidates = res.locals.evaluatedCandidates as EvaluatedCandidate[] | undefined;
  return evaluatedCandidateVerifier(stackName, nodeId, candidates, buildPolicyGateOptions(req));
}

/** The plain-up pull boundary for a request that already ran `runPolicyGate`. */
export function pulledDeployCandidateVerification(
  req: Request,
  res: Response,
  stackName: string,
  nodeId: number,
): DeployCandidateVerification | undefined {
  const candidates = res.locals.evaluatedCandidates as EvaluatedCandidate[] | undefined;
  const pullServices = res.locals.pullServices as string[] | undefined;
  return evaluatedDeployCandidateVerification(
    stackName, nodeId, candidates, buildPolicyGateOptions(req), pullServices,
    res.locals.noPullOnUp === true,
  );
}

/**
 * What a hub-driven unattended update should do about a remote node that
 * evaluates the installed image rather than the image an update would pull.
 *
 * Returns false when the configured Candidate not evaluated rule holds the
 * update, after dispatching the shared `scan_finding` alert. A node that cannot
 * be reached is not this function's business: the forward attempt fails on its
 * own, exactly as before.
 */
export async function remoteCandidateGateRefusal(
  nodeId: number,
  stackName: string,
  options: PolicyEnforcementOptions,
): Promise<string | null> {
  const probe = await probeRemoteCapability(nodeId, CANDIDATE_IMAGE_GATE_CAPABILITY);
  if (probe.kind !== 'unsupported') return null;
  const gate = evaluateRemoteCandidateSupport(stackName, nodeId, options);
  if (gate.ok) return null;
  // The shared sentence names the rule and the source; this clause says what the
  // unsupported state actually means for the update, because on an unattended
  // path this sentence is all the operator gets.
  const message = `${describePolicyBlock(gate.policy, gate.violations, 'update', gate.evidence)}`
    + ' This node\'s version checks the image already installed, not the image this update would pull.';
  NotificationService.getInstance().dispatchAlert(
    'warning',
    'scan_finding',
    `Update blocked for "${stackName}": ${message}`,
    { stackName, actor: 'system:policy' },
  );
  return message;
}

/**
 * The part of a policy-block 409 body the block dialog reads. Shared by the
 * deploy gate and the rollback route, so the dialog and its bypass button open
 * the same way for either refusal.
 */
export function policyBlockPayload(
  policy: ScanPolicy | undefined,
  violations: PolicyViolation[],
  evidence?: EvidenceGateDecision,
) {
  return {
    policy: policy && {
      id: policy.id,
      name: policy.name,
      maxSeverity: policy.max_severity,
      blockOnSeverity: policy.block_on_severity,
      blockOnKev: policy.block_on_kev,
      blockOnFixable: policy.block_on_fixable,
    },
    violations,
    // Why the gate lacked the evidence it needed, and which configured rule
    // turned that into the refusal. Without it the dialog can only say a scan
    // did not complete, which reads the same as a proven violation.
    ...(evidence ? { evidence } : {}),
  };
}

// Scans running right now, keyed by node and stack. The attempt row is written
// only when a scan ends, so this is the only record that one is under way.
const scansInFlight = new Map<string, number>();
const scanKey = (nodeId: number, stackName: string): string => `${nodeId}:${stackName}`;

/** True while a post-deploy scan (from a deploy or a rescan) is running for this stack on this node. */
export function isPostDeployScanRunning(nodeId: number, stackName: string): boolean {
  return (scansInFlight.get(scanKey(nodeId, stackName)) ?? 0) > 0;
}

export async function triggerPostDeployScan(
  stackName: string,
  nodeId: number,
): Promise<void> {
  const key = scanKey(nodeId, stackName);
  scansInFlight.set(key, (scansInFlight.get(key) ?? 0) + 1);
  try {
    await runPostDeployScan(stackName, nodeId);
  } finally {
    const remaining = (scansInFlight.get(key) ?? 1) - 1;
    if (remaining > 0) scansInFlight.set(key, remaining);
    else scansInFlight.delete(key);
  }
}

async function runPostDeployScan(
  stackName: string,
  nodeId: number,
): Promise<void> {
  const svc = TrivyService.getInstance();
  const db = DatabaseService.getInstance();
  if (!svc.isTrivyAvailable()) {
    db.recordStackScanAttempt(nodeId, stackName, 'skipped', 'Trivy is not available on this node');
    return;
  }
  let imageFailures = 0;
  let imageSuccesses = 0;
  try {
    const docker = DockerController.getInstance(nodeId).getDocker();
    const containers = await docker.listContainers({
      all: true,
      filters: { label: [`com.docker.compose.project=${stackName}`] },
    });
    const imageRefs = new Set<string>();
    for (const { Image: ref, ImageID: id } of containers as Array<{ Image?: string; ImageID?: string }>) {
      // A tag can carry the text of an ID, and then the container runs another image than that ID.
      if (ref) imageRefs.add(id && isImageId(ref) && !isIdOfImage(ref, id) ? id : ref);
    }
    if (imageRefs.size === 0) {
      db.recordStackScanAttempt(nodeId, stackName, 'skipped', 'No images to scan');
      return;
    }

    for (const imageRef of imageRefs) {
      try {
        // For an ID, a stored scan counts only when it read the image Docker runs.
        if (isImageId(imageRef) && await svc.findReusableScan(imageRef, nodeId)) {
          imageSuccesses += 1;
          continue;
        }
        const digest = isImageId(imageRef) ? null : await svc.getImageDigest(imageRef, nodeId);
        if (digest) {
          // Keyed by the image the row read too: a multi-arch ref's children
          // share the index digest, and the post-deploy scan is of the local
          // child.
          const platform = await svc.getImagePlatform(imageRef, nodeId);
          const cached = platform
            ? db.getLatestScanByDigestForNode(digest, nodeId, 'vuln', platform)
            : db.getLatestScanByDigestForNode(digest, nodeId, 'vuln');
          if (cached && Date.now() - cached.scanned_at < DIGEST_CACHE_TTL_MS) {
            imageSuccesses += 1;
            continue;
          }
        }
        const scan = await svc.runScanAndPersist(imageRef, nodeId, 'deploy', stackName);
        imageSuccesses += 1;

        if (scan.critical_count > 0 || scan.high_count > 0) {
          NotificationService.getInstance().dispatchAlert(
            scan.critical_count > 0 ? 'error' : 'warning',
            'scan_finding',
            `Vulnerability scan for ${imageRef}: ${scan.critical_count} critical, ${scan.high_count} high`,
            { stackName, actor: 'system:policy' },
          );
        }
      } catch (err) {
        imageFailures += 1;
        const message = getErrorMessage(err, 'unknown error');
        console.error(`[Security] Post-deploy scan failed for ${imageRef}:`, message);
        NotificationService.getInstance().dispatchAlert(
          'warning',
          'scan_finding',
          `Post-deploy scan failed for ${imageRef} (${stackName}): ${message}`,
          { stackName, actor: 'system:policy' },
        );
      }
    }

    if (imageFailures === 0) {
      db.recordStackScanAttempt(nodeId, stackName, 'ok', null);
    } else if (imageSuccesses === 0) {
      db.recordStackScanAttempt(nodeId, stackName, 'failed', `${imageFailures} image(s) failed to scan`);
    } else {
      db.recordStackScanAttempt(nodeId, stackName, 'partial', `${imageFailures} of ${imageFailures + imageSuccesses} image(s) failed`);
    }
  } catch (err) {
    const message = getErrorMessage(err, 'unknown error');
    console.error('[Security] triggerPostDeployScan error for %s:', sanitizeForLog(stackName), sanitizeForLog(message));
    db.recordStackScanAttempt(nodeId, stackName, 'failed', message);
  }
}
