/**
 * SourceController automatic acceptance: when a poll settles with a staged
 * candidate and the source policy is 'automatic', the controller reads the
 * candidate's compose files off disk as evidence, evaluates them against the
 * security policy, and, when the verdict is allowed, accepts the candidate
 * on the policy's behalf (authority: configured_policy) and drives the
 * apply. Blocked or unprovable candidates hold for a human instead.
 *
 * evaluateCandidatePolicy is stubbed (the evaluator itself is covered by
 * policy-enforcement.test.ts) so each test decides the verdict, but the
 * compose file the controller reads as evidence is staged for real: a
 * verdict is only reachable when the evidence read succeeded, so these
 * tests cannot pass because of an unreadable candidate.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { directApplicationFixture } from './helpers/gitopsFixtures';
import { GitOpsStore } from '../services/gitops/store';
import { GitOpsTransitions } from '../services/gitops/transitions';
import { GitOpsBindingService } from '../services/gitops/binding';
import { commitBlueprintCreate } from '../services/gitops/blueprintProducers';
import * as gitManagedMaterialization from '../services/gitops/gitManagedMaterialization';
import * as gitManagedHandoff from '../services/gitops/gitManagedHandoff';
import { stackManagedRoot } from '../services/gitops/directApplication';
import { candidateContentFingerprint } from '../services/gitops/fingerprint';
import { GitSourceService } from '../services/GitSourceService';
import { SourceController } from '../services/gitops/SourceController';
import { decideEvidenceGate } from '../services/securityEvidence';
import { attentionReasons } from '../services/gitops/attention';
import { projectApplication } from '../services/gitops/derive';
import { DatabaseService } from '../services/DatabaseService';
import type { GitOpsApplicationRow } from '../services/gitops/types';
import type { ReconcileResult } from '../services/gitops/outcomes';

const TICK_MS = 60_000;
const okResult: ReconcileResult = { outcome: 'no_source_change', reason: 'ok', nextAction: 'none' };
const fetchedResult: ReconcileResult = { outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' };

type EvaluateCandidatePolicy = typeof import('../services/PolicyEnforcement')['evaluateCandidatePolicy'];

const evaluateCandidatePolicy = vi.hoisted(() =>
    vi.fn<(...args: Parameters<EvaluateCandidatePolicy>) => ReturnType<EvaluateCandidatePolicy>>(),
);
vi.mock('../services/PolicyEnforcement', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../services/PolicyEnforcement')>();
    return {
        ...actual,
        evaluateCandidatePolicy: ((...args: Parameters<EvaluateCandidatePolicy>) =>
            evaluateCandidatePolicy(...args)) as EvaluateCandidatePolicy,
    };
});

let tmpDir: string;
let controller: SourceController;

function mockDue(duePoll: GitOpsApplicationRow[], dueRetry: GitOpsApplicationRow[] = []): void {
    vi.spyOn(GitOpsStore.getInstance(), 'listSourcesDueForPoll').mockReturnValue(duePoll);
    vi.spyOn(GitOpsStore.getInstance(), 'listApplicationsDueForRetry').mockReturnValue(dueRetry);
}

function spyOnReconcile() {
    return vi.spyOn(GitSourceService.getInstance(), 'reconcile');
}

/** Stub the shared dispatch boundary so an accepted candidate never runs a
 *  real promotion against these fixtures; acceptance tests assert the handoff,
 *  and dispatch's own behavior is covered in git-source-service.test.ts. */
function spyOnDispatch() {
    return vi.spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration')
        .mockResolvedValue({ status: 'dispatched' });
}

async function advanceOneTick(): Promise<void> {
    await vi.advanceTimersByTimeAsync(TICK_MS);
}

function getApp(id: string): GitOpsApplicationRow {
    const app = GitOpsStore.getInstance().getApplication(id);
    if (!app) throw new Error(`application ${id} not found`);
    return app;
}

const STAGED_COMPOSE = 'services:\n  web:\n    image: nginx:1.27\n';

/** Write the compose file the controller reads as candidate evidence. */
function writeCandidateCompose(stackName: string, generationId: string, compose: string): void {
    const dir = path.join(stackManagedRoot(stackName), 'generations', `candidate-${generationId}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'compose.yaml'), compose);
}

/** Write the applied copy of a generation, the content the guard diffs against. */
function writeAppliedCompose(stackName: string, generationId: string, compose: string): void {
    const dir = path.join(stackManagedRoot(stackName), 'generations', `applied-${generationId}-0`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'compose.yaml'), compose);
}

type StageOpts = {
    blocked?: boolean;
    sourceEvidence?: string | null;
    securityEvidence?: string | null;
    composeInputs?: string | null;
    compose?: string;
};

/**
 * Insert a generation and drive it through the real fetch transitions,
 * mirroring the sequence GitSourceService drives: fetch opens, generation is
 * inserted, the commit lands, the candidate passes validation. reviewRequired
 * follows the production rule (anything not automatic needs a human sign-off).
 *
 * With opts.blocked the generation carries plan_blocked: 1 and the sequence
 * ends in sourceConflictBlocker instead: the durable state of a real
 * conflict-blocked candidate, which the acceptance boundary must refuse no
 * matter what the policy evaluator says.
 */
function insertAndStageGeneration(
    app: GitOpsApplicationRow,
    stackName: string,
    generationId: string,
    opts: StageOpts = {},
): void {
    const appId = app.id;
    const policy = app.source_policy;
    const compose = opts.compose ?? STAGED_COMPOSE;
    const contentSha = candidateContentFingerprint([{ path: 'compose.yaml', content: compose }]);
    GitOpsStore.getInstance().insertGeneration({
        id: generationId,
        application_id: appId,
        commit_sha: 'c'.repeat(40),
        repo_url: 'https://github.com/example/repo.git',
        resolved_ref_kind: 'branch',
        configured_ref: 'main',
        repo_identity_json: '{"host":"github.com","pathname":"/example/repo.git"}',
        manifest_version: 1,
        candidate_dir: `generations/candidate-${generationId}`,
        applied_dir: `generations/applied-${generationId}-0`,
        expected_invocation_json: '{"composeFileOrder":[],"projectName":null,"projectDirectory":null,"envFileOrder":[]}',
        materialization_fingerprint: app.materialization_fingerprint ?? 'a'.repeat(64),
        validation_ok: 1,
        plan_blocked: opts.blocked ? 1 : 0,
        change_plan_fingerprint: 'f'.repeat(64),
        operation_id: `gen-${generationId}`,
        trigger: 'poll',
        actor: 'system:source-controller',
        previous_generation_id: null,
        redacted_limitations_json: '[]',
        portable_manifest_json: null,
        compose_inputs_json: opts.composeInputs === undefined
            ? JSON.stringify({ candidateContentSha256: contentSha })
            : opts.composeInputs,
        source_policy_evidence_json: opts.sourceEvidence === undefined
            ? JSON.stringify({ sourcePolicy: policy })
            : opts.sourceEvidence,
        security_policy_evidence_json: opts.securityEvidence === undefined
            ? JSON.stringify({ status: 'allowed', policyId: null })
            : opts.securityEvidence,
        support_requirements_json: null,
        compatibility_requirements_json: null,
    secret_capability_json: null,
        created_at: Date.now(),
    });
    const env = { operationId: `fetch-${appId}`, actor: 'test', trigger: 'poll', at: Date.now() };
    GitOpsTransitions.getInstance().fetchStarted(appId, env);
    GitOpsTransitions.getInstance().fetched(appId, 'c'.repeat(40), env);
    if (opts.blocked) {
        GitOpsTransitions.getInstance().sourceConflictBlocker(appId, generationId, env);
    } else {
        GitOpsTransitions.getInstance().candidateReady(appId, generationId, policy !== 'automatic', env);
    }
    writeCandidateCompose(stackName, generationId, compose);
}

/** Activate a fresh Direct application and stage its first candidate. */
function stageCandidate(
    appId: string,
    stackName: string,
    generationId: string,
    policy: 'manual' | 'review' | 'automatic' = 'automatic',
    opts: StageOpts = {},
): void {
    const app = { ...directApplicationFixture(appId, stackName), source_policy: policy };
    GitOpsTransitions.getInstance().activateDirect({
        application: app,
        nodeId: 1,
        envelope: { operationId: `seed-${appId}`, actor: 'test', trigger: 'config_change', at: Date.now() },
    });
    insertAndStageGeneration(app, stackName, generationId, opts);
}

/** Arm the poll cursor in the past through the real transition, making the row poll-due. */
function armDuePoll(id: string): GitOpsApplicationRow {
    GitOpsTransitions.getInstance().sourcePollScheduled(
        id,
        Date.now() - 1_000,
        { operationId: `arm-${id}`, actor: 'test', trigger: 'poll', at: Date.now() },
    );
    return getApp(id);
}

/** A stored policy row shaped the way the evaluator hands it back. */
function policyRow() {
    return {
        id: 7,
        name: 'prod-gate',
        node_id: null,
        node_identity: 'control',
        stack_pattern: null,
        max_severity: 'HIGH' as const,
        block_on_deploy: 1,
        enabled: 1,
        replicated_from_control: 0,
        block_on_severity: 1,
        block_on_kev: 0,
        block_on_fixable: 1,
        created_at: 0,
        updated_at: 0,
    };
}

beforeAll(async () => {
    tmpDir = await setupTestDb();
    GitOpsStore.resetForTests();
    GitOpsTransitions.resetForTests();
});

afterAll(() => {
    cleanupTestDb(tmpDir);
});

beforeEach(() => {
    vi.useFakeTimers();
    SourceController.resetForTests();
    controller = SourceController.getInstance();
    evaluateCandidatePolicy.mockReset();
});

afterEach(() => {
    controller.stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('SourceController automatic acceptance', () => {
    it('accepts a staged candidate on an automatic source and drives the apply', async () => {
        stageCandidate('app-accept', 'accept-web', 'gen-accept');
        mockDue([armDuePoll('app-accept')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        const reconcile = spyOnReconcile()
            .mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });
        const dispatch = spyOnDispatch();

        controller.start();
        await advanceOneTick();

        const row = getApp('app-accept');
        expect(row.accepted_generation_id).toBe('gen-accept');
        expect(row.review_required).toBe(0);
        expect(evaluateCandidatePolicy).toHaveBeenCalledWith(
            'accept-web',
            expect.any(Number),
            expect.any(Array),
            expect.objectContaining({ actor: 'system:source-controller', bypass: false }),
        );
        // The apply is no longer a fused reconcile: the accepted generation
        // travels through the shared dispatch boundary with the generation's
        // own contract, a direct-mode context, and the poll trigger.
        expect(reconcile).toHaveBeenCalledTimes(1);
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(dispatch).toHaveBeenCalledWith(
            expect.objectContaining({
                generationId: 'gen-accept',
                applicationId: 'app-accept',
                commitSha: 'c'.repeat(40),
                changePlanFingerprint: 'f'.repeat(64),
            }),
            expect.objectContaining({ targetMode: 'direct', bindingRevision: null }),
            { trigger: 'poll', actor: 'system:source-controller' },
        );
    });

    it('gives the policy every image the staged candidate names, one given by its ID included', async () => {
        const id = `sha256:${'d'.repeat(64)}`;
        stageCandidate('app-image-id', 'image-id-web', 'gen-image-id', 'automatic', { compose: `services:\n  web:\n    image: nginx:1.27\n  api:\n    image: ${id}\n` });
        mockDue([armDuePoll('app-image-id')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });
        spyOnDispatch();

        controller.start();
        await advanceOneTick();

        expect(evaluateCandidatePolicy.mock.calls[0][2]).toEqual(['nginx:1.27', id]);
    });

    it('gives the policy the platforms of the staged candidate', async () => {
        stageCandidate('app-platforms', 'platforms-web', 'gen-platforms');
        mockDue([armDuePoll('app-platforms')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });
        spyOnDispatch();
        const platforms = { services: [{ name: 'web', image: 'web:1', platform: 'linux/arm64', hooks: [] }], fallback: 'linux/arm64' };
        const read = vi.spyOn(GitSourceService.getInstance(), 'stagedCandidatePlatforms').mockResolvedValue(platforms);

        controller.start();
        await advanceOneTick();

        await expect(evaluateCandidatePolicy.mock.calls[0][3].projectPlatforms?.()).resolves.toEqual(platforms);
        expect(read).toHaveBeenCalledWith(
            'platforms-web', expect.objectContaining({ id: 'app-platforms' }), expect.objectContaining({ id: 'gen-platforms' }),
        );
    });

    it('gives the policy the images its files name in plain text, those of hooks included', async () => {
        stageCandidate('app-names', 'names-web', 'gen-names', 'automatic', {
            compose: 'services:\n  web:\n    image: nginx:1.27\n    pre_start:\n      - image: hook:${HOOK_TAG:-2}\n      - command: ["true"]\n',
        });
        mockDue([armDuePoll('app-names')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });
        spyOnDispatch();

        controller.start();
        await advanceOneTick();

        expect(evaluateCandidatePolicy.mock.calls[0][2]).toEqual(['nginx:1.27', 'hook:2']);
    });

    it('logs the refusal when the dispatch boundary blocks an accepted generation', async () => {
        stageCandidate('app-dispatch-blocked', 'dispatch-blocked-web', 'gen-dispatch-blocked');
        mockDue([armDuePoll('app-dispatch-blocked')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });
        // The acceptance stands while the apply is refused, so the durable
        // rows alone cannot explain why nothing moved: the blocked arm must
        // log the reason the boundary returned.
        const dispatch = vi.spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration')
            .mockResolvedValue({ status: 'blocked', reason: 'The live target no longer matches the accepted generation.', holdable: false });
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        controller.start();
        await advanceOneTick();

        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(getApp('app-dispatch-blocked').accepted_generation_id).toBe('gen-dispatch-blocked');
        expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('[SourceController] automatic dispatch blocked for app-dispatch-blocked')
            && String(args[0]).includes('no longer matches'))).toBe(true);
    });

    it('logs the manual remedy, without the credential, when the dispatch fails before reserving an attempt', async () => {
        stageCandidate('app-dispatch-throw', 'dispatch-throw-web', 'gen-dispatch-throw');
        mockDue([armDuePoll('app-dispatch-throw')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });
        // A throw means nothing was reserved, so no row exists and the next
        // tick will not retry: the log is the only evidence, and it must say
        // what stands (the acceptance) and what the operator must do. The
        // error text emulates a transport failure embedding a credential,
        // which the handler must redact before the stack reaches the server
        // log: this line is the only record that will ever exist.
        const dispatch = vi.spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration')
            .mockRejectedValue(Object.assign(
                new Error("fatal: cannot reach 'https://user:sup3rs3cr3t@example.com/repo.git/'"),
                { stack: "Error: fatal: cannot reach 'https://user:sup3rs3cr3t@example.com/repo.git/'\n    at dispatchAcceptedGeneration (test)" },
            ));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

        controller.start();
        await advanceOneTick();

        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(getApp('app-dispatch-throw').accepted_generation_id).toBe('gen-dispatch-throw');
        const calls = errorSpy.mock.calls.filter((args) => String(args[0]).includes('[SourceController] automatic dispatch failed for app-dispatch-throw before reserving an attempt'));
        expect(calls.some((args) => String(args[0]).includes('dispatch it manually'))).toBe(true);
        // The scrubbed error is the second argument, and neither the message
        // nor the stack may carry the credential through to the server log.
        expect(calls).toHaveLength(1);
        const loggedError = String(calls[0]![1]);
        expect(loggedError).not.toContain('sup3rs3cr3t');
        expect(loggedError).toContain('[redacted]');
    });

    it('holds a blocked candidate for review without accepting it', async () => {
        stageCandidate('app-blocked', 'blocked-web', 'gen-blocked');
        mockDue([armDuePoll('app-blocked')]);
        evaluateCandidatePolicy.mockResolvedValue({
            status: 'blocked',
            violations: [],
        });
        const reconcile = spyOnReconcile()
            .mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });

        controller.start();
        await advanceOneTick();

        const row = getApp('app-blocked');
        // The evaluator was reached (the evidence read succeeded) and its
        // verdict, not a missing candidate file, is what holds the candidate.
        expect(evaluateCandidatePolicy).toHaveBeenCalled();
        expect(row.accepted_generation_id).toBeNull();
        expect(row.candidate_generation_id).toBe('gen-blocked');
        expect(reconcile).toHaveBeenCalledTimes(1);
        expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({ intent: 'fetch' }));
    });

    it('holds a candidate the evaluator could not prove either way', async () => {
        stageCandidate('app-unproven', 'unproven-web', 'gen-unproven');
        mockDue([armDuePoll('app-unproven')]);
        evaluateCandidatePolicy.mockResolvedValue({
            status: 'unavailable',
            reason: 'Vulnerability scanner is unavailable',
        });
        const reconcile = spyOnReconcile()
            .mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });

        controller.start();
        await advanceOneTick();

        expect(evaluateCandidatePolicy).toHaveBeenCalled();
        expect(getApp('app-unproven').accepted_generation_id).toBeNull();
        expect(reconcile).toHaveBeenCalledTimes(1);
    });

    it('never auto-accepts on a review-policy source', async () => {
        stageCandidate('app-review', 'review-web', 'gen-review', 'review');
        mockDue([armDuePoll('app-review')]);
        const reconcile = spyOnReconcile()
            .mockResolvedValue({ outcome: 'pending_review', reason: 'ok', nextAction: 'review' });

        controller.start();
        await advanceOneTick();

        expect(getApp('app-review').accepted_generation_id).toBeNull();
        expect(evaluateCandidatePolicy).not.toHaveBeenCalled();
        expect(reconcile).toHaveBeenCalledTimes(1);
    });

    it('never auto-accepts a source whose policy is manual', async () => {
        stageCandidate('app-manual-cand', 'manual-cand-web', 'gen-manual', 'manual');
        mockDue([armDuePoll('app-manual-cand')]);
        const reconcile = spyOnReconcile()
            .mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });

        controller.start();
        await advanceOneTick();

        // The manual guard skips the row before any fetch or acceptance.
        expect(reconcile).not.toHaveBeenCalled();
        expect(evaluateCandidatePolicy).not.toHaveBeenCalled();
        const row = getApp('app-manual-cand');
        expect(row.accepted_generation_id).toBeNull();
        expect(row.candidate_generation_id).toBe('gen-manual');
    });

    it('does not re-accept a generation that is already accepted', async () => {
        stageCandidate('app-twice', 'twice-web', 'gen-twice');
        GitOpsTransitions.getInstance().sourceAccepted({
            applicationId: 'app-twice',
            generationId: 'gen-twice',
            artifactSetId: 'as-twice',
            sourceAcceptanceId: 'sa-twice',
            authority: 'operator',
            envelope: { operationId: 'accept-first', actor: 'operator', trigger: 'manual', at: Date.now() },
        });
        mockDue([armDuePoll('app-twice')]);
        const reconcile = spyOnReconcile()
            .mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });

        controller.start();
        await advanceOneTick();

        expect(evaluateCandidatePolicy).not.toHaveBeenCalled();
        expect(reconcile).toHaveBeenCalledTimes(1);
    });

    it('never accepts a durably conflict-blocked candidate, even through an allowed verdict', async () => {
        // A real sourceConflictBlocker candidate (durable
        // candidate_plan_blocked = 1) driven through an allowed security
        // verdict must not be accepted or applied. In production a blocked
        // candidate settles into the 'blocked' outcome, so automatic
        // acceptance must not run at all on that tick, and the boundary
        // refusal below backstops a success-shaped outcome on a blocked row.
        stageCandidate('app-real-blk', 'real-blk-web', 'gen-real-blk', 'automatic', { blocked: true });
        mockDue([armDuePoll('app-real-blk')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        const reconcile = spyOnReconcile()
            .mockResolvedValue({ outcome: 'blocked', reason: 'conflict', nextAction: 'resolve_conflict' });

        controller.start();
        await advanceOneTick();

        const row = getApp('app-real-blk');
        expect(row.accepted_generation_id).toBeNull();
        expect(row.candidate_generation_id).toBe('gen-real-blk');
        expect(row.candidate_plan_blocked).toBe(1);
        expect(evaluateCandidatePolicy).not.toHaveBeenCalled();
        expect(reconcile).toHaveBeenCalledTimes(1);
        expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({ intent: 'fetch' }));
        expect(reconcile).not.toHaveBeenCalledWith(expect.objectContaining({ intent: 'apply' }));
    });

    it('refuses acceptance at the durable boundary when the row is blocked even under a success-shaped outcome', async () => {
        // Defense in depth: the reconcile mock reports a success-shaped
        // outcome while the durable row says the candidate is blocked, so the
        // outcome gate alone would run acceptance. The boundary re-reads the
        // row inside its own transaction and must refuse on the live state.
        stageCandidate('app-blk-durable', 'blk-durable-web', 'gen-blk-durable', 'automatic', { blocked: true });
        mockDue([armDuePoll('app-blk-durable')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        const reconcile = spyOnReconcile()
            .mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });

        controller.start();
        await advanceOneTick();

        expect(getApp('app-blk-durable').accepted_generation_id).toBeNull();
        expect(getApp('app-blk-durable').candidate_generation_id).toBe('gen-blk-durable');
        expect(reconcile).toHaveBeenCalledTimes(1);
        expect(reconcile).not.toHaveBeenCalledWith(expect.objectContaining({ intent: 'apply' }));
    });

    it('refuses acceptance when the policy changed during evaluation', async () => {
        // The race: a completed manual/review policy change must not be
        // bypassed by a policy evaluation that was already running when the
        // change landed. The evaluation returns 'allowed', but by then the
        // durable row has left 'automatic' through the real transition, so
        // the acceptance boundary re-reading the row inside its transaction
        // must refuse. Revalidation mints a replacement that records the
        // live source policy; the original generation stays byte-identical
        // and nothing is accepted.
        stageCandidate('app-raced', 'raced-web', 'gen-raced');
        mockDue([armDuePoll('app-raced')]);
        evaluateCandidatePolicy.mockImplementation(async () => {
            GitOpsTransitions.getInstance().sourcePolicyChanged(
                'app-raced',
                'review',
                { operationId: 'policy-flip-mid-eval', actor: 'test', trigger: 'config_change', at: Date.now() },
            );
            return { status: 'allowed' };
        });
        const reconcile = spyOnReconcile()
            .mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });
        const original = { ...GitOpsStore.getInstance().getGeneration('gen-raced')! };

        controller.start();
        await advanceOneTick();

        expect(evaluateCandidatePolicy).toHaveBeenCalled();
        const row = getApp('app-raced');
        expect(row.source_policy).toBe('review');
        expect(row.accepted_generation_id).toBeNull();
        expect(row.candidate_generation_id).not.toBe('gen-raced');
        expect(GitOpsStore.getInstance().getGeneration('gen-raced')).toEqual(original);
        expect(reconcile).toHaveBeenCalledTimes(1);
        expect(reconcile).not.toHaveBeenCalledWith(expect.objectContaining({ intent: 'apply' }));
    });

    it('leaves the accepted generation row byte-for-byte unchanged', async () => {
        stageCandidate('app-evidence', 'evidence-web', 'gen-evidence', 'automatic', {
            securityEvidence: JSON.stringify({ status: 'allowed', policyId: 7 }),
        });
        mockDue([armDuePoll('app-evidence')]);
        evaluateCandidatePolicy.mockResolvedValue({
            status: 'allowed',
            policy: policyRow(),
        });
        spyOnReconcile().mockResolvedValue(okResult);
        // The apply leg is this test's only side effect on the generation row
        // path; stubbing it keeps the assertion about acceptance evidence,
        // not dispatch.
        spyOnDispatch();
        const before = { ...GitOpsStore.getInstance().getGeneration('gen-evidence')! };

        controller.start();
        await advanceOneTick();

        // Acceptance records `configured_policy` authority without policy
        // provenance and leaves the immutable generation row untouched.
        const accepted = getApp('app-evidence');
        expect(accepted.source_acceptance_ref).toBeTruthy();
        const acceptance = GitOpsStore.getInstance().getApproval(accepted.source_acceptance_ref!);
        expect(accepted.accepted_generation_id).toBe('gen-evidence');
        expect(acceptance).toMatchObject({
            kind: 'source_acceptance',
            authority: 'configured_policy',
            generation_id: 'gen-evidence',
            policy_provenance_json: null,
        });
        expect(GitOpsStore.getInstance().getGeneration('gen-evidence')).toEqual(before);
    });

    it('inserts a new generation when security-policy evidence changed after candidate creation', async () => {
        stageCandidate('app-ev-changed', 'ev-changed-web', 'gen-ev-changed', 'automatic', {
            securityEvidence: JSON.stringify({ status: 'allowed', policyId: 1 }),
        });
        mockDue([armDuePoll('app-ev-changed')]);
        evaluateCandidatePolicy.mockResolvedValue({
            status: 'allowed',
            policy: policyRow(),
        });
        spyOnReconcile().mockResolvedValue(okResult);
        const dispatch = spyOnDispatch();
        const before = { ...GitOpsStore.getInstance().getGeneration('gen-ev-changed')! };

        controller.start();
        await advanceOneTick();

        expect(GitOpsStore.getInstance().getGeneration('gen-ev-changed')).toEqual(before);
        const generations = GitOpsStore.getInstance().listGenerationsForApplication('app-ev-changed');
        expect(generations).toHaveLength(2);
        const replacement = generations.find((row) => row.id !== 'gen-ev-changed');
        expect(replacement).toBeDefined();
        expect(replacement!.previous_generation_id).toBe('gen-ev-changed');
        expect(replacement!.security_policy_evidence_json).toContain('"policyId":7');
        expect(getApp('app-ev-changed').accepted_generation_id).toBe(replacement!.id);
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(dispatch.mock.calls[0][0].generationId).toBe(replacement!.id);
    });

    it('records which rule permitted an acceptance on unproven evidence', async () => {
        // The defect: with the candidate rule on allow, an unattended acceptance
        // of a candidate nothing proved safe used to persist `allowed` and
        // nothing else, which is exactly what a clean acceptance persists. The
        // verdict alone cannot tell the two apart, and this column is the only
        // place the difference can live, since nothing downstream reads the
        // applications.
        stageCandidate('app-ev-unproven', 'ev-unproven-web', 'gen-ev-unproven', 'automatic', {
            securityEvidence: null,
        });
        mockDue([armDuePoll('app-ev-unproven')]);
        evaluateCandidatePolicy.mockResolvedValue({
            status: 'allowed',
            policy: policyRow(),
            evidence: decideEvidenceGate(
                [{
                    source: 'vulnerability_scan',
                    state: 'failed',
                    target: 'nginx:1.27',
                    collectedAt: null,
                    reason: 'Pre-flight scan failed: timeout',
                }],
                [{
                    source: 'vulnerability_scan',
                    state: 'failed',
                    outcome: 'allow',
                    rule: 'security_candidate_unproven=allow',
                    target: 'nginx:1.27',
                }],
            ),
        });
        spyOnReconcile().mockResolvedValue(okResult);
        spyOnDispatch();

        controller.start();
        await advanceOneTick();

        const acceptedId = getApp('app-ev-unproven').accepted_generation_id;
        expect(acceptedId).not.toBeNull();
        const persisted = JSON.parse(
            GitOpsStore.getInstance().getGeneration(acceptedId!)!.security_policy_evidence_json!,
        );
        expect(persisted.status).toBe('allowed');
        expect(persisted.evidenceOutcome).toBe('allow');
        // The rule and the target, so the record says which image was accepted
        // unproven and which setting let it through.
        expect(persisted.evidenceApplications).toEqual([
            expect.objectContaining({ rule: 'security_candidate_unproven=allow', target: 'nginx:1.27' }),
        ]);
    });

    it('leaves no candidate rule on the record when the evidence was clean', async () => {
        // The other half of the pair: a clean acceptance must stay free of the
        // rule, or the column would name a rule that never acted.
        stageCandidate('app-ev-clean', 'ev-clean-web', 'gen-ev-clean', 'automatic', {
            securityEvidence: null,
        });
        mockDue([armDuePoll('app-ev-clean')]);
        evaluateCandidatePolicy.mockResolvedValue({
            status: 'allowed',
            policy: policyRow(),
            evidence: {
                outcome: 'allow',
                records: [{
                    source: 'vulnerability_scan',
                    state: 'current',
                    target: 'nginx:1.27',
                    collectedAt: Date.now(),
                }],
                applications: [],
                summary: 'No security evidence was required for this decision',
            },
        });
        spyOnReconcile().mockResolvedValue(okResult);
        spyOnDispatch();

        controller.start();
        await advanceOneTick();

        const acceptedId = getApp('app-ev-clean').accepted_generation_id;
        expect(acceptedId).not.toBeNull();
        const persisted = JSON.parse(
            GitOpsStore.getInstance().getGeneration(acceptedId!)!.security_policy_evidence_json!,
        );
        expect(persisted.evidenceApplications).toEqual([]);
    });

    it('replaces the generation when the recorded rule applications change', async () => {
        // The defect a verdict-only comparison leaves open. An acceptance on
        // unproven evidence and a clean one share a status and a policy id, so a
        // re-poll that reached the other verdict reused the generation recorded
        // for the first, and the attribution column kept describing a decision
        // this poll never reached. Same candidate, polled twice, the scan failing
        // on the second pass.
        stageCandidate('app-ev-rule', 'ev-rule-web', 'gen-ev-rule', 'automatic', {
            securityEvidence: JSON.stringify({
                status: 'allowed',
                policyId: null,
                evidenceOutcome: 'allow',
                evidenceApplications: [],
            }),
        });
        mockDue([armDuePoll('app-ev-rule')]);
        evaluateCandidatePolicy.mockResolvedValue({
            status: 'allowed',
            policy: undefined,
            evidence: decideEvidenceGate(
                [{
                    source: 'vulnerability_scan',
                    state: 'failed',
                    target: 'nginx:1.27',
                    collectedAt: null,
                    reason: 'Pre-flight scan failed: timeout',
                }],
                [
                    {
                        source: 'vulnerability_scan',
                        state: 'failed',
                        outcome: 'allow',
                        rule: 'security_scan_failure=allow',
                        target: 'nginx:1.27',
                    },
                    // The candidate rule as well. The evaluator adds one per
                    // unproven target whatever the deploy gate recorded, so a stub
                    // carrying only the scan-failure entry is not a decision this
                    // evaluator can produce.
                    {
                        source: 'vulnerability_scan',
                        state: 'failed',
                        outcome: 'allow',
                        rule: 'security_candidate_unproven=allow',
                        target: 'nginx:1.27',
                    },
                ],
            ),
        });
        spyOnReconcile().mockResolvedValue(okResult);
        spyOnDispatch();

        controller.start();
        await advanceOneTick();

        const acceptedId = getApp('app-ev-rule').accepted_generation_id;
        expect(acceptedId).not.toBe('gen-ev-rule');
        const generations = GitOpsStore.getInstance().listGenerationsForApplication('app-ev-rule');
        expect(generations).toHaveLength(2);
        const replacement = generations.find((row) => row.id === acceptedId)!;
        expect(replacement.previous_generation_id).toBe('gen-ev-rule');
        // The replacement has to carry the rule, or the acceptance is
        // indistinguishable from the clean one it stands in for.
        const persisted = JSON.parse(replacement.security_policy_evidence_json!);
        expect(persisted.evidenceApplications).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ rule: 'security_scan_failure=allow', target: 'nginx:1.27' }),
                expect.objectContaining({ rule: 'security_candidate_unproven=allow', target: 'nginx:1.27' }),
            ]),
        );
    });

    it('still reuses a legacy generation whose column predates the applications field', async () => {
        // The other side of that comparison, and the reason it is a projection
        // rather than raw text. A column written before the applications existed
        // decodes to an absent one, which normalizes to the same empty list a
        // clean verdict now stores. Without that, the first poll after an upgrade
        // would mint a replacement generation for every existing source on an
        // unchanged verdict, which the operator would read as its source history
        // being rewritten.
        //
        // The legacy column carries neither evidence field. The verdict under
        // test is a real clean one, with the evidence object the evaluator always
        // returns and the `allow` outcome it reports for no applications. A stub
        // without an evidence field would not do: that shape never occurs, and it
        // would let this pass while the real comparison still churned.
        const legacyJson = JSON.stringify({ status: 'allowed', policyId: 7 });
        stageCandidate('app-ev-legacy', 'ev-legacy-web', 'gen-ev-legacy', 'automatic', {
            securityEvidence: legacyJson,
        });
        mockDue([armDuePoll('app-ev-legacy')]);
        evaluateCandidatePolicy.mockResolvedValue({
            status: 'allowed',
            policy: policyRow(),
            evidence: {
                outcome: 'allow',
                records: [{ source: 'vulnerability_scan', state: 'current', target: 'nginx:1.27', collectedAt: Date.now() }],
                applications: [],
                summary: 'No security evidence was required for this decision',
            },
        });
        spyOnReconcile().mockResolvedValue(okResult);
        spyOnDispatch();

        controller.start();
        await advanceOneTick();

        expect(getApp('app-ev-legacy').accepted_generation_id).toBe('gen-ev-legacy');
        expect(GitOpsStore.getInstance().listGenerationsForApplication('app-ev-legacy')).toHaveLength(1);
        // The legacy row is left exactly as it was, not rewritten to the new shape.
        expect(GitOpsStore.getInstance().getGeneration('gen-ev-legacy')!.security_policy_evidence_json)
            .toBe(legacyJson);
    });

    it('reuses the generation when the same rules are recorded in another order', async () => {
        // The order the evaluator produces is not part of the decision. A
        // comparison that reads it as one would mint a replacement generation for
        // an unchanged outcome the first time image processing is reordered, which
        // is the kind of churn an operator reads as its source history moving.
        const application = (target: string) => ({
            source: 'vulnerability_scan' as const,
            state: 'failed' as const,
            outcome: 'allow' as const,
            rule: 'security_scan_failure=allow',
            target,
        });
        const [a, b] = [application('nginx:1.27'), application('redis:7')];
        const json = JSON.stringify({
            status: 'allowed',
            policyId: null,
            evidenceOutcome: 'allow',
            evidenceApplications: [a, b],
        });
        stageCandidate('app-ev-order', 'ev-order-web', 'gen-ev-order', 'automatic', {
            securityEvidence: json,
        });
        mockDue([armDuePoll('app-ev-order')]);
        // The same two rules, reached in the opposite order.
        evaluateCandidatePolicy.mockResolvedValue({
            status: 'allowed',
            policy: undefined,
            evidence: decideEvidenceGate([], [b, a]),
        });
        spyOnReconcile().mockResolvedValue(okResult);
        spyOnDispatch();

        controller.start();
        await advanceOneTick();

        expect(getApp('app-ev-order').accepted_generation_id).toBe('gen-ev-order');
        expect(GitOpsStore.getInstance().listGenerationsForApplication('app-ev-order')).toHaveLength(1);
    });

    describe('partial evidence in a candidate decision', () => {
        // Partial evidence has no rule application (no setting governs it), so a
        // partial-only allow carries the same status, policy and outcome as a
        // clean one. Only the records tell them apart.
        const partialRecord = (collectedAt: number) => ({
            source: 'vulnerability_scan' as const,
            state: 'partial' as const,
            target: 'nginx:1.27',
            collectedAt,
            digest: null,
            reason: 'The stored findings do not cover every vulnerability in this scan',
        });
        const partialEvaluation = (collectedAt: number) => ({
            status: 'allowed' as const,
            policy: policyRow(),
            evidence: {
                outcome: 'allow' as const,
                records: [partialRecord(collectedAt)],
                applications: [],
                summary: 'No security evidence was required for this decision',
            },
        });

        it('stores the records and replaces a clean generation instead of reusing it', async () => {
            const cleanJson = JSON.stringify({
                status: 'allowed',
                policyId: 7,
                evidenceOutcome: 'allow',
                evidenceApplications: [],
                evidenceRecords: [{ source: 'vulnerability_scan', state: 'current', target: 'nginx:1.27', collectedAt: 1 }],
            });
            stageCandidate('app-ev-partial', 'ev-partial-web', 'gen-ev-partial', 'automatic', {
                securityEvidence: cleanJson,
            });
            mockDue([armDuePoll('app-ev-partial')]);
            evaluateCandidatePolicy.mockResolvedValue(partialEvaluation(Date.now()));
            spyOnReconcile().mockResolvedValue(okResult);
            spyOnDispatch();

            controller.start();
            await advanceOneTick();

            const acceptedId = getApp('app-ev-partial').accepted_generation_id;
            expect(acceptedId).not.toBeNull();
            expect(acceptedId).not.toBe('gen-ev-partial');
            const persisted = JSON.parse(
                GitOpsStore.getInstance().getGeneration(acceptedId!)!.security_policy_evidence_json!,
            );
            expect(persisted.evidenceRecords).toEqual([expect.objectContaining({ state: 'partial', target: 'nginx:1.27' })]);
        });

        it('replaces a legacy generation that predates the records field', async () => {
            // A column written before records were stored cannot be shown to have
            // been a partial-only decision, and it never recorded one, so the new
            // partial state must not be absorbed into it.
            stageCandidate('app-ev-partial-legacy', 'ev-pl-web', 'gen-ev-partial-legacy', 'automatic', {
                securityEvidence: JSON.stringify({ status: 'allowed', policyId: 7 }),
            });
            mockDue([armDuePoll('app-ev-partial-legacy')]);
            evaluateCandidatePolicy.mockResolvedValue(partialEvaluation(Date.now()));
            spyOnReconcile().mockResolvedValue(okResult);
            spyOnDispatch();

            controller.start();
            await advanceOneTick();

            expect(GitOpsStore.getInstance().listGenerationsForApplication('app-ev-partial-legacy')).toHaveLength(2);
        });

        it('still reuses the generation when only the collection time and reason text moved', async () => {
            const storedJson = JSON.stringify({
                status: 'allowed',
                policyId: 7,
                evidenceOutcome: 'allow',
                evidenceApplications: [],
                evidenceRecords: [{ ...partialRecord(1_000), reason: 'an older wording of the same limitation' }],
            });
            stageCandidate('app-ev-partial-same', 'ev-ps-web', 'gen-ev-partial-same', 'automatic', {
                securityEvidence: storedJson,
            });
            mockDue([armDuePoll('app-ev-partial-same')]);
            evaluateCandidatePolicy.mockResolvedValue(partialEvaluation(Date.now()));
            spyOnReconcile().mockResolvedValue(okResult);
            spyOnDispatch();

            controller.start();
            await advanceOneTick();

            expect(getApp('app-ev-partial-same').accepted_generation_id).toBe('gen-ev-partial-same');
            expect(GitOpsStore.getInstance().listGenerationsForApplication('app-ev-partial-same')).toHaveLength(1);
        });
    });

    it('does not accept when the application fingerprint changed after candidate creation', async () => {
        stageCandidate('app-fp-changed', 'fp-changed-web', 'gen-fp-changed');
        DatabaseService.getInstance().getDb().prepare(
            'UPDATE gitops_applications SET materialization_fingerprint = ? WHERE id = ?',
        ).run('b'.repeat(64), 'app-fp-changed');
        mockDue([armDuePoll('app-fp-changed')]);
        evaluateCandidatePolicy.mockResolvedValue({
            status: 'allowed',
            policy: policyRow(),
        });
        spyOnReconcile().mockResolvedValue(okResult);
        const dispatch = spyOnDispatch();
        const before = { ...GitOpsStore.getInstance().getGeneration('gen-fp-changed')! };

        controller.start();
        await advanceOneTick();

        expect(GitOpsStore.getInstance().getGeneration('gen-fp-changed')).toEqual(before);
        expect(GitOpsStore.getInstance().listGenerationsForApplication('app-fp-changed')).toHaveLength(1);
        expect(getApp('app-fp-changed').accepted_generation_id).toBeNull();
        expect(dispatch).not.toHaveBeenCalled();
    });

    it('does not accept when the recorded content digest is missing', async () => {
        stageCandidate('app-ev-nohash', 'ev-nohash-web', 'gen-ev-nohash', 'automatic', {
            composeInputs: null,
        });
        mockDue([armDuePoll('app-ev-nohash')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue(okResult);
        const dispatch = spyOnDispatch();

        controller.start();
        await advanceOneTick();

        expect(getApp('app-ev-nohash').accepted_generation_id).toBeNull();
        expect(dispatch).not.toHaveBeenCalled();
        expect(GitOpsStore.getInstance().listGenerationsForApplication('app-ev-nohash')).toHaveLength(1);
    });

    it('does not accept when a compose path escapes the candidate directory', async () => {
        stageCandidate('app-ev-escape', 'ev-escape-web', 'gen-ev-escape');
        DatabaseService.getInstance().getDb().prepare(
            'UPDATE gitops_applications SET compose_paths_json = ? WHERE id = ?',
        ).run(JSON.stringify(['compose.yaml', '../outside.yaml']), 'app-ev-escape');
        mockDue([armDuePoll('app-ev-escape')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue(okResult);
        const dispatch = spyOnDispatch();

        controller.start();
        await advanceOneTick();

        expect(getApp('app-ev-escape').accepted_generation_id).toBeNull();
        expect(dispatch).not.toHaveBeenCalled();
        expect(GitOpsStore.getInstance().listGenerationsForApplication('app-ev-escape')).toHaveLength(1);
    });

    it('does not accept when candidate compose files were removed after staging', async () => {
        stageCandidate('app-ev-removed', 'ev-removed-web', 'gen-ev-removed');
        const composePath = path.join(
            stackManagedRoot('ev-removed-web'),
            'generations',
            'candidate-gen-ev-removed',
            'compose.yaml',
        );
        fs.unlinkSync(composePath);
        mockDue([armDuePoll('app-ev-removed')]);
        evaluateCandidatePolicy.mockResolvedValue({
            status: 'allowed',
            policy: policyRow(),
        });
        spyOnReconcile().mockResolvedValue(okResult);
        const dispatch = spyOnDispatch();

        controller.start();
        await advanceOneTick();

        expect(getApp('app-ev-removed').accepted_generation_id).toBeNull();
        expect(getApp('app-ev-removed').candidate_generation_id).toBe('gen-ev-removed');
        expect(dispatch).not.toHaveBeenCalled();
        expect(GitOpsStore.getInstance().listGenerationsForApplication('app-ev-removed')).toHaveLength(1);
    });

    it('does not accept when candidate compose files were replaced after staging', async () => {
        stageCandidate('app-ev-replaced', 'ev-replaced-web', 'gen-ev-replaced');
        const composePath = path.join(
            stackManagedRoot('ev-replaced-web'),
            'generations',
            'candidate-gen-ev-replaced',
            'compose.yaml',
        );
        fs.writeFileSync(composePath, 'services:\n  web:\n    image: nginx:1.28\n');
        mockDue([armDuePoll('app-ev-replaced')]);
        evaluateCandidatePolicy.mockResolvedValue({
            status: 'allowed',
            policy: policyRow(),
        });
        spyOnReconcile().mockResolvedValue(okResult);
        const dispatch = spyOnDispatch();

        controller.start();
        await advanceOneTick();

        expect(getApp('app-ev-replaced').accepted_generation_id).toBeNull();
        expect(dispatch).not.toHaveBeenCalled();
        expect(GitOpsStore.getInstance().listGenerationsForApplication('app-ev-replaced')).toHaveLength(1);
    });

    it('does not accept when candidate compose files were modified after staging', async () => {
        stageCandidate('app-ev-modified', 'ev-modified-web', 'gen-ev-modified');
        const composePath = path.join(
            stackManagedRoot('ev-modified-web'),
            'generations',
            'candidate-gen-ev-modified',
            'compose.yaml',
        );
        fs.appendFileSync(composePath, '# drifted\n');
        mockDue([armDuePoll('app-ev-modified')]);
        evaluateCandidatePolicy.mockResolvedValue({
            status: 'allowed',
            policy: policyRow(),
        });
        spyOnReconcile().mockResolvedValue(okResult);
        const dispatch = spyOnDispatch();

        controller.start();
        await advanceOneTick();

        expect(getApp('app-ev-modified').accepted_generation_id).toBeNull();
        expect(dispatch).not.toHaveBeenCalled();
    });

    it('reuses the existing generation when evidence is unchanged', async () => {
        stageCandidate('app-ev-same', 'ev-same-web', 'gen-ev-same', 'automatic', {
            securityEvidence: JSON.stringify({ status: 'allowed', policyId: 7 }),
        });
        mockDue([armDuePoll('app-ev-same')]);
        evaluateCandidatePolicy.mockResolvedValue({
            status: 'allowed',
            policy: policyRow(),
        });
        spyOnReconcile().mockResolvedValue(okResult);
        spyOnDispatch();

        controller.start();
        await advanceOneTick();

        expect(getApp('app-ev-same').accepted_generation_id).toBe('gen-ev-same');
        expect(GitOpsStore.getInstance().listGenerationsForApplication('app-ev-same')).toHaveLength(1);
    });

    it('inserts a new generation when source-policy evidence changed after candidate creation', async () => {
        stageCandidate('app-src-changed', 'src-changed-web', 'gen-src-changed', 'automatic', {
            sourceEvidence: JSON.stringify({ sourcePolicy: 'review' }),
        });
        mockDue([armDuePoll('app-src-changed')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue(okResult);
        const dispatch = spyOnDispatch();
        const before = { ...GitOpsStore.getInstance().getGeneration('gen-src-changed')! };

        controller.start();
        await advanceOneTick();

        expect(GitOpsStore.getInstance().getGeneration('gen-src-changed')).toEqual(before);
        const generations = GitOpsStore.getInstance().listGenerationsForApplication('app-src-changed');
        expect(generations).toHaveLength(2);
        const replacement = generations.find((row) => row.id !== 'gen-src-changed');
        expect(replacement).toBeDefined();
        expect(replacement!.previous_generation_id).toBe('gen-src-changed');
        expect(replacement!.source_policy_evidence_json).toContain('"sourcePolicy":"automatic"');
        expect(getApp('app-src-changed').accepted_generation_id).toBe(replacement!.id);
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(dispatch.mock.calls[0][0].generationId).toBe(replacement!.id);
    });

    it('leaves no security-policy evidence behind when the candidate is held', async () => {
        stageCandidate('app-ev-held', 'ev-held-web', 'gen-ev-held', 'automatic', {
            securityEvidence: null,
        });
        mockDue([armDuePoll('app-ev-held')]);
        evaluateCandidatePolicy.mockResolvedValue({
            status: 'blocked',
            violations: [],
        });
        spyOnReconcile().mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });

        controller.start();
        await advanceOneTick();

        // No acceptance, no evidence: a generation row must never imply a
        // policy verdict it does not have.
        expect(getApp('app-ev-held').accepted_generation_id).toBeNull();
        expect(GitOpsStore.getInstance().getGeneration('gen-ev-held')?.security_policy_evidence_json).toBeNull();
    });

    it('accepts an operator fetch on an automatic Git-managed Blueprint through the stored policy', async () => {
        const stackName = 'fetch-auto-web';
        stageCandidate('app-fetch-auto', stackName, 'gen-fetch-auto', 'automatic');
        const blueprint = commitBlueprintCreate({
            name: 'bp-fetch-auto',
            description: null,
            compose_content: 'services:\n  web:\n    image: nginx:1.27\n',
            selector: { type: 'nodes', ids: [1] },
            drift_mode: 'suggest',
            classification: 'stateless',
            classification_reasons: [],
            enabled: true,
            created_by: 'tester',
        }, () => [1]);
        GitOpsBindingService.getInstance().convertInlineToGit({
            blueprintId: blueprint.id,
            applicationId: 'app-fetch-auto',
            actor: 'tester',
        });
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });
        vi.spyOn(gitManagedMaterialization, 'prepareAcceptedGitManagedGeneration').mockResolvedValue({
            materialized: true,
            artifact: 'resolved',
            note: null,
        });
        const handoff = vi.spyOn(gitManagedHandoff, 'dispatchPreparedGitManagedGeneration')
            .mockResolvedValue({ status: 'dispatched', reason: null });

        const fetched = await controller.requestFetch('app-fetch-auto', 'ada');

        expect(fetched).toMatchObject({
            status: 'settled',
            authority: { status: 'accepted', rollout: 'started', note: null },
        });
        const row = getApp('app-fetch-auto');
        expect(row.target_mode).toBe('blueprint');
        expect(row.accepted_generation_id).toBe('gen-fetch-auto');
        expect(GitOpsStore.getInstance().getApproval(row.source_acceptance_ref!)?.authority).toBe('configured_policy');
        expect(GitOpsStore.getInstance().storedSourceConfirmation(row)).toEqual({ status: 'absent' });
        expect(handoff).toHaveBeenCalledWith(expect.objectContaining({
            applicationId: 'app-fetch-auto',
            generationId: 'gen-fetch-auto',
            actor: 'system:source-controller',
            trigger: 'manual',
        }));
    });

    it('reports a held automatic pull without accepting it', async () => {
        stageCandidate('app-fetch-held', 'fetch-held-web', 'gen-fetch-held', 'automatic');
        DatabaseService.getInstance().getDb().prepare(
            `UPDATE gitops_applications SET configured_repo_url = ? WHERE id = ?`,
        ).run('https://github.com/example/fetch-held.git', 'app-fetch-held');
        const blueprint = commitBlueprintCreate({
            name: 'bp-fetch-held',
            description: null,
            compose_content: 'services:\n  web:\n    image: nginx:1.27\n',
            selector: { type: 'nodes', ids: [1] },
            drift_mode: 'suggest',
            classification: 'stateless',
            classification_reasons: [],
            enabled: true,
            created_by: 'tester',
        }, () => [1]);
        GitOpsBindingService.getInstance().convertInlineToGit({
            blueprintId: blueprint.id,
            applicationId: 'app-fetch-held',
            actor: 'tester',
        });
        evaluateCandidatePolicy.mockResolvedValue({ status: 'blocked', violations: [] });
        spyOnReconcile().mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });

        const fetched = await controller.requestFetch('app-fetch-held', 'ada');

        expect(fetched).toMatchObject({
            status: 'settled',
            authority: {
                status: 'held',
                note: 'The security policy did not allow this candidate, so it was not accepted.',
            },
        });
        expect(getApp('app-fetch-held').accepted_generation_id).toBeNull();
    });

    it('reports an accepted pull whose rollout was held', async () => {
        stageCandidate('app-fetch-rollout-held', 'fetch-rollout-held-web', 'gen-fetch-rollout-held', 'automatic');
        DatabaseService.getInstance().getDb().prepare(
            `UPDATE gitops_applications SET configured_repo_url = ? WHERE id = ?`,
        ).run('https://github.com/example/fetch-rollout-held.git', 'app-fetch-rollout-held');
        const blueprint = commitBlueprintCreate({
            name: 'bp-fetch-rollout-held',
            description: null,
            compose_content: 'services:\n  web:\n    image: nginx:1.27\n',
            selector: { type: 'nodes', ids: [1] },
            drift_mode: 'suggest',
            classification: 'stateless',
            classification_reasons: [],
            enabled: true,
            created_by: 'tester',
        }, () => [1]);
        GitOpsBindingService.getInstance().convertInlineToGit({
            blueprintId: blueprint.id,
            applicationId: 'app-fetch-rollout-held',
            actor: 'tester',
        });
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });
        vi.spyOn(gitManagedMaterialization, 'prepareAcceptedGitManagedGeneration').mockResolvedValue({
            materialized: true,
            artifact: 'resolved',
            note: null,
        });
        vi.spyOn(gitManagedHandoff, 'dispatchPreparedGitManagedGeneration')
            .mockResolvedValue({
                status: 'blocked',
                reason: 'a target has an unfinished rollback; finish it, then resume the rollout',
            });

        const fetched = await controller.requestFetch('app-fetch-rollout-held', 'ada');

        expect(fetched).toMatchObject({
            status: 'settled',
            authority: {
                status: 'accepted',
                rollout: 'held',
                note: 'a target has an unfinished rollback; finish it, then resume the rollout',
            },
        });
        expect(getApp('app-fetch-rollout-held').accepted_generation_id).toBe('gen-fetch-rollout-held');
    });

    it('reports a paused rollout as accepted and not started', async () => {
        stageCandidate('app-fetch-paused', 'fetch-paused-web', 'gen-fetch-paused', 'automatic');
        DatabaseService.getInstance().getDb().prepare(
            `UPDATE gitops_applications SET configured_repo_url = ? WHERE id = ?`,
        ).run('https://github.com/example/fetch-paused.git', 'app-fetch-paused');
        const blueprint = commitBlueprintCreate({
            name: 'bp-fetch-paused',
            description: null,
            compose_content: 'services:\n  web:\n    image: nginx:1.27\n',
            selector: { type: 'nodes', ids: [1] },
            drift_mode: 'suggest',
            classification: 'stateless',
            classification_reasons: [],
            enabled: true,
            created_by: 'tester',
        }, () => [1]);
        GitOpsBindingService.getInstance().convertInlineToGit({
            blueprintId: blueprint.id,
            applicationId: 'app-fetch-paused',
            actor: 'tester',
        });
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });
        vi.spyOn(gitManagedMaterialization, 'prepareAcceptedGitManagedGeneration').mockResolvedValue({
            materialized: true,
            artifact: 'resolved',
            note: null,
        });
        vi.spyOn(gitManagedHandoff, 'dispatchPreparedGitManagedGeneration')
            .mockResolvedValue({ status: 'skipped', reason: 'the rollout is paused' });

        const fetched = await controller.requestFetch('app-fetch-paused', 'ada');

        expect(fetched).toMatchObject({
            status: 'settled',
            authority: { status: 'accepted', rollout: 'not_started', note: 'the rollout is paused' },
        });
        expect(getApp('app-fetch-paused').accepted_generation_id).toBe('gen-fetch-paused');
    });

    /** An automatic Blueprint whose next pull can accept under the stored policy. */
    function seedAutomaticPull(id: string, stackName: string, generationId: string): void {
        stageCandidate(id, stackName, generationId, 'automatic');
        DatabaseService.getInstance().getDb().prepare(
            `UPDATE gitops_applications SET configured_repo_url = ? WHERE id = ?`,
        ).run(`https://github.com/example/${stackName}.git`, id);
        const blueprint = commitBlueprintCreate({
            name: `bp-${id}`,
            description: null,
            compose_content: 'services:\n  web:\n    image: nginx:1.27\n',
            selector: { type: 'nodes', ids: [1] },
            drift_mode: 'suggest',
            classification: 'stateless',
            classification_reasons: [],
            enabled: true,
            created_by: 'tester',
        }, () => [1]);
        GitOpsBindingService.getInstance().convertInlineToGit({
            blueprintId: blueprint.id,
            applicationId: id,
            actor: 'tester',
        });
    }

    /** Pump the fake clock until the pull has reached `ready`, or fail. */
    async function flushUntil(ready: () => boolean): Promise<void> {
        for (let i = 0; i < 40 && !ready(); i++) {
            await vi.advanceTimersByTimeAsync(0);
        }
        expect(ready()).toBe(true);
    }

    it('answers while preparation continues and does not run that work twice', async () => {
        const id = 'app-bound-prepare';
        seedAutomaticPull(id, 'bound-prepare-web', 'gen-bound-prepare');
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });
        let releasePrepare!: (value: { materialized: boolean; artifact: 'resolved'; note: null }) => void;
        const prepareGate = new Promise<{ materialized: boolean; artifact: 'resolved'; note: null }>((resolve) => {
            releasePrepare = resolve;
        });
        const prepare = vi.spyOn(gitManagedMaterialization, 'prepareAcceptedGitManagedGeneration')
            .mockReturnValue(prepareGate);
        const dispatch = vi.spyOn(gitManagedHandoff, 'dispatchPreparedGitManagedGeneration')
            .mockResolvedValue({ status: 'skipped', reason: 'the artifact identity is not resolved yet' });
        const accept = vi.spyOn(GitOpsTransitions.getInstance(), 'sourceAccepted');

        const pending = controller.requestFetch(id, 'ada');
        await flushUntil(() => prepare.mock.calls.length === 1);
        await vi.advanceTimersByTimeAsync(15_000);
        const fetched = await pending;

        expect(fetched).toMatchObject({
            status: 'settled',
            result: { outcome: 'candidate_already_fetched' },
            authority: {
                status: 'accepted',
                rollout: 'not_started',
                note: 'preparation is still running; the rollout becomes authorizable when it completes',
            },
        });
        expect(getApp(id).accepted_generation_id).toBe('gen-bound-prepare');
        expect(accept).toHaveBeenCalledTimes(1);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(dispatch).toHaveBeenCalledTimes(1);

        const overlapped = await controller.requestFetch(id, 'ada');
        expect(overlapped).toMatchObject({ status: 'refused', code: 'fetch_in_flight' });
        expect(accept).toHaveBeenCalledTimes(1);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(dispatch).toHaveBeenCalledTimes(1);

        releasePrepare({ materialized: true, artifact: 'resolved', note: null });
        await vi.advanceTimersByTimeAsync(0);
        expect(accept).toHaveBeenCalledTimes(1);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(dispatch).toHaveBeenCalledTimes(1);

        const again = await controller.requestFetch(id, 'ada');
        expect(again).toMatchObject({ status: 'settled', authority: { status: 'fetched_only' } });
        expect(accept).toHaveBeenCalledTimes(1);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(dispatch).toHaveBeenCalledTimes(1);
    });

    it('answers while dispatch continues and does not dispatch twice', async () => {
        const id = 'app-bound-dispatch';
        seedAutomaticPull(id, 'bound-dispatch-web', 'gen-bound-dispatch');
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });
        vi.spyOn(gitManagedMaterialization, 'prepareAcceptedGitManagedGeneration').mockResolvedValue({
            materialized: true,
            artifact: 'resolved',
            note: null,
        });
        let releaseDispatch!: (value: { status: 'dispatched'; reason: null }) => void;
        const dispatchGate = new Promise<{ status: 'dispatched'; reason: null }>((resolve) => {
            releaseDispatch = resolve;
        });
        const dispatch = vi.spyOn(gitManagedHandoff, 'dispatchPreparedGitManagedGeneration')
            .mockReturnValue(dispatchGate);
        const accept = vi.spyOn(GitOpsTransitions.getInstance(), 'sourceAccepted');

        const pending = controller.requestFetch(id, 'ada');
        await flushUntil(() => dispatch.mock.calls.length === 1);
        await vi.advanceTimersByTimeAsync(15_000);
        const fetched = await pending;

        expect(fetched).toMatchObject({
            status: 'settled',
            result: { outcome: 'candidate_already_fetched' },
            authority: {
                status: 'accepted',
                rollout: 'not_started',
                note: 'the rollout is starting; watch the application for progress',
            },
        });
        expect(getApp(id).accepted_generation_id).toBe('gen-bound-dispatch');
        expect(accept).toHaveBeenCalledTimes(1);
        expect(dispatch).toHaveBeenCalledTimes(1);

        const overlapped = await controller.requestFetch(id, 'ada');
        expect(overlapped).toMatchObject({ status: 'refused', code: 'fetch_in_flight' });
        expect(accept).toHaveBeenCalledTimes(1);
        expect(dispatch).toHaveBeenCalledTimes(1);

        releaseDispatch({ status: 'dispatched', reason: null });
        await vi.advanceTimersByTimeAsync(0);
        expect(accept).toHaveBeenCalledTimes(1);
        expect(dispatch).toHaveBeenCalledTimes(1);

        const again = await controller.requestFetch(id, 'ada');
        expect(again).toMatchObject({ status: 'settled', authority: { status: 'fetched_only' } });
        expect(accept).toHaveBeenCalledTimes(1);
        expect(dispatch).toHaveBeenCalledTimes(1);
    });

    const refusalNote = 'the artifact identity cannot be resolved for this content: the accepted generation materializes 2 compose files, which this freeze cannot model';
    const transientNote = 'the accepted generation could not be materialized yet; the next reconcile retries it';

    async function pullPrepared(
        id: string,
        stackName: string,
        generationId: string,
        prepared: { materialized: boolean; artifact: 'resolved' | 'none' | 'refused'; note: string | null },
        handoff: { status: 'skipped' | 'blocked' | 'dispatched'; reason: string | null },
    ) {
        seedAutomaticPull(id, stackName, generationId);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });
        vi.spyOn(gitManagedMaterialization, 'prepareAcceptedGitManagedGeneration').mockResolvedValue(prepared);
        vi.spyOn(gitManagedHandoff, 'dispatchPreparedGitManagedGeneration').mockResolvedValue(handoff);
        return controller.requestFetch(id, 'ada');
    }

    it('reports a permanent preparation refusal instead of the unresolved-artifact skip', async () => {
        const fetched = await pullPrepared(
            'app-bound-refused',
            'bound-refused-web',
            'gen-bound-refused',
            { materialized: true, artifact: 'refused', note: refusalNote },
            { status: 'skipped', reason: gitManagedHandoff.GIT_MANAGED_ARTIFACT_UNRESOLVED_REASON },
        );

        expect(fetched).toMatchObject({
            status: 'settled',
            authority: { status: 'accepted', rollout: 'not_started', note: refusalNote },
        });
        expect(getApp('app-bound-refused').accepted_generation_id).toBe('gen-bound-refused');
    });

    it('reports a transient preparation failure instead of the unresolved-artifact skip', async () => {
        const fetched = await pullPrepared(
            'app-bound-transient',
            'bound-transient-web',
            'gen-bound-transient',
            { materialized: false, artifact: 'none', note: transientNote },
            { status: 'skipped', reason: gitManagedHandoff.GIT_MANAGED_ARTIFACT_UNRESOLVED_REASON },
        );

        expect(fetched).toMatchObject({
            status: 'settled',
            authority: { status: 'accepted', rollout: 'not_started', note: transientNote },
        });
        expect(getApp('app-bound-transient').accepted_generation_id).toBe('gen-bound-transient');
    });

    it('keeps a distinct handoff reason beside a completed preparation note', async () => {
        const fetched = await pullPrepared(
            'app-bound-paused-note',
            'bound-paused-note-web',
            'gen-bound-paused-note',
            { materialized: false, artifact: 'none', note: transientNote },
            { status: 'skipped', reason: 'the rollout is paused' },
        );

        expect(fetched).toMatchObject({
            status: 'settled',
            authority: {
                status: 'accepted',
                rollout: 'not_started',
                note: `${transientNote}. The rollout is paused`,
            },
        });
    });
});

/**
 * An operator pull on an automatic source confirms the placement and the
 * rollout consequence before it runs, and the request carries both. These
 * tests are the two halves of that guarantee: a confirmation that no longer
 * describes the application is refused before the fetch and again before the
 * acceptance, and a confirmation that still describes it changes nothing.
 */
describe('SourceController pull confirmation freshness', () => {
    /** A Git-managed Blueprint with a staged candidate, which a pull can act on. */
    function gitManagedBlueprint(
        appId: string,
        stackName: string,
        generationId: string,
        policy: 'manual' | 'automatic' = 'automatic',
    ): number {
        stageCandidate(appId, stackName, generationId, policy);
        DatabaseService.getInstance().getDb().prepare(
            `UPDATE gitops_applications SET configured_repo_url = ? WHERE id = ?`,
        ).run(`https://github.com/example/${stackName}.git`, appId);
        const blueprint = commitBlueprintCreate({
            name: `bp-${appId}`,
            description: null,
            compose_content: 'services:\n  web:\n    image: nginx:1.27\n',
            selector: { type: 'nodes', ids: [1] },
            drift_mode: 'suggest',
            classification: 'stateless',
            classification_reasons: [],
            enabled: true,
            created_by: 'tester',
        }, () => [1]);
        GitOpsBindingService.getInstance().convertInlineToGit({
            blueprintId: blueprint.id,
            applicationId: appId,
            actor: 'tester',
        });
        return blueprint.id;
    }

    /** Record the placement approval an operator would have read. */
    function approvePlacement(appId: string, approvalRef: string): void {
        DatabaseService.getInstance().getDb().prepare(
            'UPDATE gitops_applications SET placement_approval_ref = ? WHERE id = ?',
        ).run(approvalRef, appId);
    }

    it('refuses a pull whose confirmation named a placement that has moved on', async () => {
        gitManagedBlueprint('app-stale-entry', 'stale-entry-web', 'gen-stale-entry');
        approvePlacement('app-stale-entry', 'place-reviewed');
        const reconcile = spyOnReconcile();

        const fetched = await controller.requestFetch('app-stale-entry', 'ada', {
            placementApprovalRef: 'place-older',
            rolloutMayStart: false,
        });

        expect(fetched).toMatchObject({ status: 'refused', code: 'CONFIRMATION_STALE' });
        expect(reconcile).not.toHaveBeenCalled();
    });

    it('refuses a pull whose confirmation promised a waiting rollout that now authorizes one', async () => {
        gitManagedBlueprint('app-stale-policy', 'stale-policy-web', 'gen-stale-policy');
        DatabaseService.getInstance().getDb().prepare(
            `UPDATE gitops_applications SET rollout_authorization_policy = 'automatic' WHERE id = ?`,
        ).run('app-stale-policy');
        const reconcile = spyOnReconcile();

        const fetched = await controller.requestFetch('app-stale-policy', 'ada', {
            placementApprovalRef: null,
            rolloutMayStart: false,
        });

        expect(fetched).toMatchObject({ status: 'refused', code: 'CONFIRMATION_STALE' });
        expect(reconcile).not.toHaveBeenCalled();
    });

    it('holds the candidate when the placement moved while the fetch was running', async () => {
        gitManagedBlueprint('app-stale-settle', 'stale-settle-web', 'gen-stale-settle');
        approvePlacement('app-stale-settle', 'place-reviewed');
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockImplementation(async () => {
            // Another session approves a different placement while this fetch is
            // still reading the remote.
            approvePlacement('app-stale-settle', 'place-reapproved');
            return { outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' };
        });
        const handoff = vi.spyOn(gitManagedHandoff, 'dispatchPreparedGitManagedGeneration');

        const fetched = await controller.requestFetch('app-stale-settle', 'ada', {
            placementApprovalRef: 'place-reviewed',
            rolloutMayStart: false,
        });

        expect(fetched).toMatchObject({
            status: 'settled',
            authority: { status: 'held', note: expect.stringContaining('approved placement changed') },
        });
        expect(getApp('app-stale-settle').accepted_generation_id).toBeNull();
        expect(handoff).not.toHaveBeenCalled();
    });

    it('accepts a pull whose confirmation still describes the application', async () => {
        gitManagedBlueprint('app-fresh', 'fresh-web', 'gen-fresh');
        approvePlacement('app-fresh', 'place-reviewed');
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });
        vi.spyOn(gitManagedMaterialization, 'prepareAcceptedGitManagedGeneration').mockResolvedValue({
            materialized: true,
            artifact: 'resolved',
            note: null,
        });
        const handoff = vi.spyOn(gitManagedHandoff, 'dispatchPreparedGitManagedGeneration')
            .mockResolvedValue({ status: 'dispatched', reason: null });

        const fetched = await controller.requestFetch('app-fresh', 'ada', {
            placementApprovalRef: 'place-reviewed',
            rolloutMayStart: false,
        });

        expect(fetched).toMatchObject({
            status: 'settled',
            authority: { status: 'accepted', rollout: 'started', note: null },
        });
        expect(getApp('app-fresh').accepted_generation_id).toBe('gen-fresh');
        // The handoff reads the stored claim, not the request that has already
        // ended. A placement that moves after this is caught from that record.
        expect(GitOpsStore.getInstance().storedSourceConfirmation(getApp('app-fresh'))).toEqual({
            status: 'present',
            confirmation: { placementApprovalRef: 'place-reviewed', rolloutMayStart: false },
        });
        expect(handoff).toHaveBeenCalledWith(expect.objectContaining({
            applicationId: 'app-fresh',
            generationId: 'gen-fresh',
        }));
    });

    async function flushMicrotasks(): Promise<void> {
        for (let i = 0; i < 20; i += 1) await vi.advanceTimersByTimeAsync(0);
    }

    function deferred(): { promise: Promise<void>; resolve: () => void } {
        let resolve: () => void = () => {};
        const promise = new Promise<void>((done) => {
            resolve = done;
        });
        return { promise, resolve };
    }

    it('does not accept when rollout authorization is armed while the security check is running', async () => {
        gitManagedBlueprint('app-stale-eval', 'stale-eval-web', 'gen-stale-eval');
        approvePlacement('app-stale-eval', 'place-reviewed');
        const gate = deferred();
        let entered = false;
        evaluateCandidatePolicy.mockImplementation(async () => {
            entered = true;
            await gate.promise;
            return { status: 'allowed' };
        });
        spyOnReconcile().mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });
        const prepare = vi.spyOn(gitManagedMaterialization, 'prepareAcceptedGitManagedGeneration');
        const handoff = vi.spyOn(gitManagedHandoff, 'dispatchPreparedGitManagedGeneration');

        const pending = controller.requestFetch('app-stale-eval', 'ada', {
            placementApprovalRef: 'place-reviewed',
            rolloutMayStart: false,
        });
        await flushMicrotasks();
        expect(entered).toBe(true);
        GitOpsTransitions.getInstance().rolloutAuthorizationPolicyChanged({
            applicationId: 'app-stale-eval',
            policy: 'automatic',
            envelope: { operationId: 'policy-stale-eval', actor: 'tester', trigger: 'manual', at: Date.now() },
        });
        gate.resolve();
        const fetched = await pending;

        expect(fetched).toMatchObject({
            status: 'settled',
            authority: { status: 'held', note: expect.stringContaining('authorizes without an operator') },
        });
        expect(getApp('app-stale-eval').accepted_generation_id).toBeNull();
        expect(prepare).not.toHaveBeenCalled();
        expect(handoff).not.toHaveBeenCalled();
    });

    it('does not accept when the placement is replaced while the candidate is checked again', async () => {
        gitManagedBlueprint('app-stale-reval', 'stale-reval-web', 'gen-stale-reval');
        approvePlacement('app-stale-reval', 'place-reviewed');
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        const gate = deferred();
        let entered = false;
        vi.spyOn(GitSourceService.getInstance(), 'revalidateSourceCandidateBeforeAccept').mockImplementation(async () => {
            entered = true;
            await gate.promise;
            const generation = GitOpsStore.getInstance().getGeneration('gen-stale-reval');
            if (!generation) throw new Error('generation missing');
            return { status: 'reuse', generation };
        });
        spyOnReconcile().mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });
        const prepare = vi.spyOn(gitManagedMaterialization, 'prepareAcceptedGitManagedGeneration');
        const handoff = vi.spyOn(gitManagedHandoff, 'dispatchPreparedGitManagedGeneration');

        const pending = controller.requestFetch('app-stale-reval', 'ada', {
            placementApprovalRef: 'place-reviewed',
            rolloutMayStart: false,
        });
        await flushMicrotasks();
        expect(entered).toBe(true);
        approvePlacement('app-stale-reval', 'place-replaced');
        gate.resolve();
        const fetched = await pending;

        expect(fetched).toMatchObject({
            status: 'settled',
            authority: { status: 'held', note: expect.stringContaining('approved placement changed') },
        });
        expect(getApp('app-stale-reval').accepted_generation_id).toBeNull();
        expect(prepare).not.toHaveBeenCalled();
        expect(handoff).not.toHaveBeenCalled();
    });

    it('holds a confirmed waiting rollout after preparation outlasts the request', async () => {
        gitManagedBlueprint('app-delay', 'delay-web', 'gen-delay');
        approvePlacement('app-delay', 'place-reviewed');
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });
        let releasePrepare: (value: { materialized: boolean; artifact: 'resolved'; note: null }) => void = () => {};
        let prepareEntered = false;
        vi.spyOn(gitManagedMaterialization, 'prepareAcceptedGitManagedGeneration').mockImplementation(
            () => new Promise((resolve) => {
                prepareEntered = true;
                releasePrepare = resolve;
            }),
        );
        const dispatch = vi.spyOn(GitSourceService.getInstance(), 'dispatchAcceptedGeneration');

        const pending = controller.requestFetch('app-delay', 'ada', {
            placementApprovalRef: 'place-reviewed',
            rolloutMayStart: false,
        });
        await flushMicrotasks();
        expect(prepareEntered).toBe(true);
        await vi.advanceTimersByTimeAsync(15_000);
        const fetched = await pending;

        expect(fetched).toMatchObject({ status: 'settled', authority: { status: 'accepted', rollout: 'not_started' } });
        expect(getApp('app-delay').accepted_generation_id).toBe('gen-delay');
        expect(getApp('app-delay').pause_at).toBeNull();
        expect(dispatch).not.toHaveBeenCalled();
        expect(GitOpsStore.getInstance().storedSourceConfirmation(getApp('app-delay'))).toEqual({
            status: 'present',
            confirmation: { placementApprovalRef: 'place-reviewed', rolloutMayStart: false },
        });

        GitOpsTransitions.getInstance().rolloutAuthorizationPolicyChanged({
            applicationId: 'app-delay',
            policy: 'automatic',
            envelope: { operationId: 'policy-delay', actor: 'tester', trigger: 'manual', at: Date.now() },
        });
        SourceController.resetForTests();
        GitOpsTransitions.resetForTests();
        const handoff = await gitManagedHandoff.dispatchPreparedGitManagedGeneration({
            applicationId: 'app-delay',
            generationId: 'gen-delay',
            actor: 'system:blueprint-reconciler',
            trigger: 'retry',
        });

        expect(handoff.status).not.toBe('dispatched');
        expect(dispatch).not.toHaveBeenCalled();
        const held = getApp('app-delay');
        expect(held.pause_reason).toContain('authorizing without an operator');
        expect(held.rollout_authorization_ref).toBeNull();

        GitOpsTransitions.getInstance().rolloutUnpaused('app-delay', null, {
            operationId: 'resume-delay', actor: 'ada', trigger: 'manual', at: Date.now(),
        });
        const resumed = getApp('app-delay');
        expect(GitOpsStore.getInstance().storedSourceConfirmation(resumed)).toEqual({ status: 'absent' });
        const afterResume = await gitManagedHandoff.dispatchPreparedGitManagedGeneration({
            applicationId: 'app-delay',
            generationId: 'gen-delay',
            actor: 'system:blueprint-reconciler',
            trigger: 'retry',
        });
        expect(afterResume.status).toBe('skipped');
        expect(getApp('app-delay').pause_reason).toBeNull();
        expect(dispatch).not.toHaveBeenCalled();

        releasePrepare({ materialized: true, artifact: 'resolved', note: null });
        await flushMicrotasks();
    });

    it('does not re-hold a rollout an operator already authorized while preparation is still running', async () => {
        gitManagedBlueprint('app-released', 'released-web', 'gen-released');
        approvePlacement('app-released', 'place-reviewed');
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue({ outcome: 'candidate_already_fetched', reason: 'ok', nextAction: 'none' });
        let releasePrepare: (value: { materialized: boolean; artifact: 'resolved'; note: null }) => void = () => {};
        vi.spyOn(gitManagedMaterialization, 'prepareAcceptedGitManagedGeneration').mockImplementation(
            () => new Promise((resolve) => {
                releasePrepare = resolve;
            }),
        );

        const pending = controller.requestFetch('app-released', 'ada', {
            placementApprovalRef: 'place-reviewed',
            rolloutMayStart: false,
        });
        await flushMicrotasks();
        // Authorize rewrites the stored claim before the bounded handoff runs.
        // That handoff used to still be holding the request, whose promise was
        // that the rollout would wait.
        expect(GitOpsStore.getInstance().recordConfirmedPlacement('app-released', 'place-reviewed')).toBe(true);
        GitOpsTransitions.getInstance().rolloutAuthorizationPolicyChanged({
            applicationId: 'app-released',
            policy: 'automatic',
            envelope: { operationId: 'policy-released', actor: 'tester', trigger: 'manual', at: Date.now() },
        });
        await vi.advanceTimersByTimeAsync(15_000);
        const fetched = await pending;

        expect(fetched).toMatchObject({ status: 'settled', authority: { status: 'accepted' } });
        const row = getApp('app-released');
        expect(row.pause_at).toBeNull();
        expect(row.pause_reason).toBeNull();
        expect(GitOpsStore.getInstance().storedSourceConfirmation(row)).toEqual({
            status: 'present',
            confirmation: { placementApprovalRef: 'place-reviewed', rolloutMayStart: true },
        });

        releasePrepare({ materialized: true, artifact: 'resolved', note: null });
        await flushMicrotasks();
    });

    it('leaves a manual pull unchanged, because it has nothing to confirm', async () => {
        gitManagedBlueprint('app-manual-plain', 'manual-plain-web', 'gen-manual-plain', 'manual');
        approvePlacement('app-manual-plain', 'place-reviewed');
        const reconcile = spyOnReconcile().mockResolvedValue({ outcome: 'no_source_change', reason: 'ok', nextAction: 'none' });

        const fetched = await controller.requestFetch('app-manual-plain', 'ada');

        expect(fetched).toMatchObject({ status: 'settled', authority: { status: 'not_applicable' } });
        expect(reconcile).toHaveBeenCalledTimes(1);
    });
});

/**
 * The automatic path is the only acceptance route with no human in the loop,
 * so it must never withdraw a stateful workload on its own. Each test stages a
 * real accepted generation with a stateful service on disk, then drives the
 * controller against a follow-up candidate that either preserves or withdraws
 * it. The block falls back to the review behavior and must be visible as a
 * canonical attention state, never a silent skip.
 */
describe('SourceController stateful withdrawal guard', () => {
    const STATEFUL_COMPOSE = [
        'services:',
        '  db:',
        '    image: postgres:16',
        '    volumes:',
        '      - pgdata:/var/lib/postgresql/data',
        'volumes:',
        '  pgdata:',
        '',
    ].join('\n');
    const KEEPS_STATEFUL_COMPOSE = [
        'services:',
        '  db:',
        '    image: postgres:17',
        '    volumes:',
        '      - pgdata:/var/lib/postgresql/data',
        '  cache:',
        '    image: redis:7',
        'volumes:',
        '  pgdata:',
        '',
    ].join('\n');
    const WITHDRAWN_COMPOSE = 'services:\n  web:\n    image: nginx:1.27\n';

    /** Accept the staged candidate through the real transition and lay down the applied copy. */
    function acceptAndApply(appId: string, stackName: string, generationId: string, compose: string): void {
        GitOpsTransitions.getInstance().sourceAccepted({
            applicationId: appId,
            generationId,
            artifactSetId: `as-${generationId}`,
            sourceAcceptanceId: `sa-${generationId}`,
            authority: 'operator',
            envelope: { operationId: `accept-${generationId}`, actor: 'operator', trigger: 'manual', at: Date.now() },
        });
        writeAppliedCompose(stackName, generationId, compose);
    }

    function stageFollowUp(
        appId: string,
        stackName: string,
        generationId: string,
        compose: string,
    ): void {
        insertAndStageGeneration(getApp(appId), stackName, generationId, { compose });
    }

    it('holds a candidate that withdraws a stateful service instead of auto-accepting', async () => {
        stageCandidate('app-withdraw', 'withdraw-web', 'wd-prev', 'automatic', { compose: STATEFUL_COMPOSE });
        acceptAndApply('app-withdraw', 'withdraw-web', 'wd-prev', STATEFUL_COMPOSE);
        stageFollowUp('app-withdraw', 'withdraw-web', 'wd-next', WITHDRAWN_COMPOSE);
        mockDue([armDuePoll('app-withdraw')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue(fetchedResult);
        const dispatch = spyOnDispatch();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        controller.start();
        await advanceOneTick();

        const row = getApp('app-withdraw');
        // The refusal falls back to review exactly as if the policy were
        // 'review': the candidate stays staged, nothing is accepted or
        // dispatched, and the reason names the stateful block.
        expect(row.accepted_generation_id).toBe('wd-prev');
        expect(row.candidate_generation_id).toBe('wd-next');
        expect(row.review_required).toBe(1);
        expect(row.review_block_reason).toBe('stateful_withdrawal');
        expect(dispatch).not.toHaveBeenCalled();
        expect(warnSpy.mock.calls.some((args) =>
            String(args[0]).includes('[SourceController] automatic candidate held for app-withdraw')
            && String(args[0]).includes('withdraws or renames stateful services')
            && String(args[0]).includes('db'))).toBe(true);

        // The block reaches the hub-side classifier as its own named reason.
        const projection = projectApplication('app-withdraw', false);
        expect(attentionReasons(projection)).toContain('stateful_withdrawal_blocked');
    });

    it('blocks a renamed stateful service the same as a removed one', async () => {
        stageCandidate('app-rename', 'rename-web', 'rn-prev', 'automatic', { compose: STATEFUL_COMPOSE });
        acceptAndApply('app-rename', 'rename-web', 'rn-prev', STATEFUL_COMPOSE);
        // The same data-bearing service under a new name: the old name leaves
        // the stateful set, so the data it owned is orphaned by the rename.
        stageFollowUp('app-rename', 'rename-web', 'rn-next', [
            'services:',
            '  database:',
            '    image: postgres:17',
            '    volumes:',
            '      - pgdata:/var/lib/postgresql/data',
            'volumes:',
            '  pgdata:',
            '',
        ].join('\n'));
        mockDue([armDuePoll('app-rename')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue(fetchedResult);
        const dispatch = spyOnDispatch();

        controller.start();
        await advanceOneTick();

        expect(getApp('app-rename').review_block_reason).toBe('stateful_withdrawal');
        expect(getApp('app-rename').accepted_generation_id).toBe('rn-prev');
        expect(dispatch).not.toHaveBeenCalled();
    });

    it('still auto-accepts a change that keeps every stateful service', async () => {
        stageCandidate('app-additive', 'additive-web', 'ad-prev', 'automatic', { compose: STATEFUL_COMPOSE });
        acceptAndApply('app-additive', 'additive-web', 'ad-prev', STATEFUL_COMPOSE);
        stageFollowUp('app-additive', 'additive-web', 'ad-next', KEEPS_STATEFUL_COMPOSE);
        mockDue([armDuePoll('app-additive')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue(fetchedResult);
        const dispatch = spyOnDispatch();

        controller.start();
        await advanceOneTick();

        const row = getApp('app-additive');
        expect(row.accepted_generation_id).toBe('ad-next');
        expect(row.review_required).toBe(0);
        expect(row.review_block_reason).toBeNull();
        expect(dispatch).toHaveBeenCalledTimes(1);
    });

    it('does not re-evaluate a source that already fell back to review', async () => {
        stageCandidate('app-once', 'once-web', 'on-prev', 'automatic', { compose: STATEFUL_COMPOSE });
        acceptAndApply('app-once', 'once-web', 'on-prev', STATEFUL_COMPOSE);
        stageFollowUp('app-once', 'once-web', 'on-next', WITHDRAWN_COMPOSE);
        mockDue([armDuePoll('app-once')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue(fetchedResult);
        spyOnDispatch();

        controller.start();
        await advanceOneTick();
        await advanceOneTick();

        // The refusal is durable: the next tick re-runs the fetch mock but
        // never re-evaluates the policy, so the block cannot turn into a
        // retry loop that eventually slips an acceptance through.
        expect(evaluateCandidatePolicy).toHaveBeenCalledTimes(1);
        expect(getApp('app-once').review_block_reason).toBe('stateful_withdrawal');
    });

    it('holds when the generation in force cannot be read', async () => {
        stageCandidate('app-unreadable', 'unreadable-web', 'un-prev', 'automatic', { compose: STATEFUL_COMPOSE });
        acceptAndApply('app-unreadable', 'unreadable-web', 'un-prev', STATEFUL_COMPOSE);
        // Both copies of the generation in force disappear (an operator pruned
        // the managed area by hand): the guard cannot prove the stateful
        // services survive, so it holds rather than guess.
        fs.rmSync(path.join(stackManagedRoot('unreadable-web'), 'generations', 'applied-un-prev-0'), { recursive: true, force: true });
        fs.rmSync(path.join(stackManagedRoot('unreadable-web'), 'generations', 'candidate-un-prev'), { recursive: true, force: true });
        stageFollowUp('app-unreadable', 'unreadable-web', 'un-next', KEEPS_STATEFUL_COMPOSE);
        mockDue([armDuePoll('app-unreadable')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue(fetchedResult);
        const dispatch = spyOnDispatch();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        controller.start();
        await advanceOneTick();

        expect(getApp('app-unreadable').accepted_generation_id).toBe('un-prev');
        expect(getApp('app-unreadable').review_block_reason).toBe('stateful_withdrawal');
        expect(dispatch).not.toHaveBeenCalled();
    });

    it('holds a candidate that keeps a stateful service name but strips its volumes', async () => {
        stageCandidate('app-strip', 'strip-web', 'st-prev', 'automatic', { compose: STATEFUL_COMPOSE });
        acceptAndApply('app-strip', 'strip-web', 'st-prev', STATEFUL_COMPOSE);
        // Same service name, no mount: the data the service owned is left
        // behind, which is a withdrawal even though the name survives.
        stageFollowUp('app-strip', 'strip-web', 'st-next', 'services:\n  db:\n    image: postgres:17\n');
        mockDue([armDuePoll('app-strip')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue(fetchedResult);
        const dispatch = spyOnDispatch();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        controller.start();
        await advanceOneTick();

        // The withdrawal branch, not an unreadable-evidence hold.
        expect(warnSpy.mock.calls.some((args) =>
            String(args[0]).includes('withdraws or renames stateful services (db)'))).toBe(true);
        expect(getApp('app-strip').accepted_generation_id).toBe('st-prev');
        expect(getApp('app-strip').review_block_reason).toBe('stateful_withdrawal');
        expect(dispatch).not.toHaveBeenCalled();
    });

    it('holds when the candidate compose does not parse', async () => {
        // A stateless baseline, so no withdrawal is possible: only the parse
        // failure itself can hold. It must read as missing evidence, never as
        // "nothing stateful here".
        stageCandidate('app-badyaml', 'badyaml-web', 'by-prev', 'automatic', { compose: WITHDRAWN_COMPOSE });
        acceptAndApply('app-badyaml', 'badyaml-web', 'by-prev', WITHDRAWN_COMPOSE);
        stageFollowUp('app-badyaml', 'badyaml-web', 'by-next', 'services:\n  db: [unclosed\n');
        mockDue([armDuePoll('app-badyaml')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue(fetchedResult);
        const dispatch = spyOnDispatch();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        controller.start();
        await advanceOneTick();

        expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('compose does not parse'))).toBe(true);
        expect(getApp('app-badyaml').accepted_generation_id).toBe('by-prev');
        expect(getApp('app-badyaml').review_block_reason).toBe('stateful_withdrawal');
        expect(dispatch).not.toHaveBeenCalled();
    });

    it('accepts the first candidate when no generation is in force yet', async () => {
        // No managed baseline exists, so the first acceptance defines it,
        // even for a stateful compose.
        stageCandidate('app-first', 'first-web', 'fi-first', 'automatic', { compose: STATEFUL_COMPOSE });
        mockDue([armDuePoll('app-first')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue(fetchedResult);
        const dispatch = spyOnDispatch();

        controller.start();
        await advanceOneTick();

        expect(getApp('app-first').accepted_generation_id).toBe('fi-first');
        expect(getApp('app-first').review_block_reason).toBeNull();
        expect(dispatch).toHaveBeenCalledTimes(1);
    });
});

/**
 * The durable block makes the controller skip the source on every tick, so
 * every exit from the held state must clear the reason. A reason left behind
 * would silently stop automatic acceptance for that application forever.
 */
describe('stateful review block lifecycle', () => {
    function envelope(id: string) {
        return { operationId: id, actor: 'operator', trigger: 'manual' as const, at: Date.now() };
    }

    /** Stage an accepted baseline plus a follow-up candidate, then record the block. */
    function blocked(appId: string, stackName: string): void {
        stageCandidate(appId, stackName, `${appId}-prev`, 'automatic');
        GitOpsTransitions.getInstance().sourceAccepted({
            applicationId: appId,
            generationId: `${appId}-prev`,
            artifactSetId: `as-${appId}-prev`,
            sourceAcceptanceId: `sa-${appId}-prev`,
            authority: 'operator',
            envelope: envelope(`accept-${appId}-prev`),
        });
        insertAndStageGeneration(getApp(appId), stackName, `${appId}-next`);
        GitOpsTransitions.getInstance().sourceReviewBlocked({
            applicationId: appId,
            generationId: `${appId}-next`,
            reason: 'stateful_withdrawal',
            envelope: envelope(`block-${appId}`),
        });
        expect(getApp(appId).review_block_reason).toBe('stateful_withdrawal');
        expect(getApp(appId).review_required).toBe(1);
    }

    it('clears on explicit operator acceptance', () => {
        blocked('blk-accept', 'blk-accept-web');
        GitOpsTransitions.getInstance().sourceAccepted({
            applicationId: 'blk-accept',
            generationId: 'blk-accept-next',
            artifactSetId: 'as-blk-accept-next',
            sourceAcceptanceId: 'sa-blk-accept-next',
            authority: 'operator',
            envelope: envelope('accept-blk-accept-next'),
        });
        const row = getApp('blk-accept');
        expect(row.accepted_generation_id).toBe('blk-accept-next');
        expect(row.review_block_reason).toBeNull();
        expect(row.review_required).toBe(0);
    });

    it('clears on dismissal', () => {
        blocked('blk-dismiss', 'blk-dismiss-web');
        GitOpsTransitions.getInstance().dismissed('blk-dismiss', envelope('dismiss-blk'));
        const row = getApp('blk-dismiss');
        expect(row.candidate_generation_id).toBeNull();
        expect(row.review_block_reason).toBeNull();
    });

    it('clears when a newer candidate is staged', () => {
        blocked('blk-newer', 'blk-newer-web');
        insertAndStageGeneration(getApp('blk-newer'), 'blk-newer-web', 'blk-newer-third');
        const row = getApp('blk-newer');
        expect(row.candidate_generation_id).toBe('blk-newer-third');
        expect(row.review_block_reason).toBeNull();
        expect(row.review_required).toBe(0);
    });

    it.each(['review', 'manual'] as const)('clears when the policy moves to %s', (policy) => {
        const id = `blk-policy-${policy}`;
        blocked(id, `${id}-web`);
        GitOpsTransitions.getInstance().sourcePolicyChanged(id, policy, envelope(`policy-${id}`));
        const row = getApp(id);
        expect(row.review_block_reason).toBeNull();
        // The candidate still needs a decision; only the automatic refusal
        // label goes away, leaving the generic review state.
        expect(row.review_required).toBe(1);
        expect(attentionReasons(projectApplication(id, false))).not.toContain('stateful_withdrawal_blocked');
    });

    it('resumes automatic acceptance once a newer candidate clears the block', async () => {
        blocked('blk-resume', 'blk-resume-web');
        insertAndStageGeneration(getApp('blk-resume'), 'blk-resume-web', 'blk-resume-third');
        mockDue([armDuePoll('blk-resume')]);
        evaluateCandidatePolicy.mockResolvedValue({ status: 'allowed' });
        spyOnReconcile().mockResolvedValue(fetchedResult);
        const dispatch = spyOnDispatch();

        controller.start();
        await advanceOneTick();

        expect(getApp('blk-resume').accepted_generation_id).toBe('blk-resume-third');
        expect(dispatch).toHaveBeenCalledTimes(1);
    });

    it('keeps the block when the policy is re-saved as automatic', () => {
        blocked('blk-auto', 'blk-auto-web');
        GitOpsTransitions.getInstance().sourcePolicyChanged('blk-auto', 'automatic', envelope('policy-blk-auto'));
        expect(getApp('blk-auto').review_block_reason).toBe('stateful_withdrawal');
    });

    it('refuses to record a block while an apply is in flight', () => {
        stageCandidate('blk-inflight', 'blk-inflight-web', 'blk-inflight-gen', 'automatic');
        GitOpsTransitions.getInstance().applyStarted('blk-inflight', 'blk-inflight-gen', envelope('apply-blk-inflight'));
        expect(() => GitOpsTransitions.getInstance().sourceReviewBlocked({
            applicationId: 'blk-inflight',
            generationId: 'blk-inflight-gen',
            reason: 'stateful_withdrawal',
            envelope: envelope('block-blk-inflight'),
        })).toThrow('cannot hold acceptance while an apply is in flight');
        expect(getApp('blk-inflight').review_block_reason).toBeNull();
    });

    it('projects an unknown stored reason as the plain review state', () => {
        blocked('blk-unknown', 'blk-unknown-web');
        // A value written by a newer build this one does not know.
        DatabaseService.getInstance().getDb().prepare(
            'UPDATE gitops_applications SET review_block_reason = ? WHERE id = ?',
        ).run('future_reason', 'blk-unknown');
        const projection = projectApplication('blk-unknown', false);
        const reasons = attentionReasons(projection);
        expect(reasons).toContain('source_review_pending');
        expect(reasons).not.toContain('stateful_withdrawal_blocked');
    });
});
