import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import path from 'path';
import { DatabaseService } from './DatabaseService';
import { NodeRegistry } from './NodeRegistry';
import {
  RegistryService,
  type DockerConfigHostResolution,
} from './RegistryService';
import { discoverRegistryReferences } from './registryReferenceDiscovery';
import {
  REMOTE_REGISTRY_EXACT_REF_CONTRACT_VERSION,
} from './CapabilityRegistry';
import { normalizePullRefList } from '../helpers/registryPullReference';
import { isTrustedProxyPeer } from '../helpers/trustedProxyCidrs';
import type { RegistryDeliveryEnvelope, RegistryDeliveryAuthEntry } from '../helpers/registryDeliveryContext';
import {
  buildSealedAuthsAad,
  getOrCreateSealingKey,
  sealAuths,
} from '../helpers/registryEnvelopeSeal';
import { attestationJtiFromToken } from '../helpers/registryDeliveryEvidence';
import { classifyRegistryDeliveryOp, type RegistryDeliveryStage } from '../helpers/registryOpClassifier';
import { isGitProject } from '../helpers/gitComposeOutput';
import { prepareSourceForDiscover, resolveBlueprintPostApplyDiscovery, type RegistryDeliverySourceKind } from '../helpers/registryDeliveryPrepare';
import { PreparedSourceStore } from './preparedSourceStore';
import { hashPullRefList, hashSelectionInputs } from '../helpers/registryDeliveryHashes';
import { isValidStackName } from '../utils/validation';
import { resolveRegistryDeliverySelection } from '../helpers/registryDeliverySelection';

const ATTESTATION_AUD = 'registry-delivery';
const ATTESTATION_TTL_SECONDS = 900;

export interface RegistryDeliveryDiscoverRequest {
  stack?: string;
  op: RegistryDeliveryStage;
  service?: string;
  sourceKind: RegistryDeliverySourceKind;
  sourceHash?: string;
  actionSetHash: string;
  prepId?: string;
  envVars?: Record<string, string>;
  template?: unknown;
  stackName?: string;
  git?: Record<string, unknown>;
  gitApply?: boolean;
  restoreVariant?: string;
  composeContent?: string;
  contractVersion?: number;
}

export interface RegistryDeliveryDiscoverResponse {
  prepId?: string;
  contractVersion: typeof REMOTE_REGISTRY_EXACT_REF_CONTRACT_VERSION;
  referencedHosts: string[];
  referencedPullRefs: string[];
  coveredHosts: string[];
  sourceHash: string;
  actionSetHash: string;
  deliverySourceId: string;
  attestation: string;
  /** Base64 of the target's raw 32-byte X25519 public sealing key. */
  sealingKey?: string;
  sealingKeyFingerprint?: string;
}

export class RegistryDeliveryService {
  private static instance: RegistryDeliveryService | null = null;
  private readonly targetSessionId = crypto.randomBytes(16).toString('hex');
  private readonly consumedJtis = new Map<string, number>();
  private maxConsumedJtis = 10_000;

  static getInstance(): RegistryDeliveryService {
    if (!this.instance) this.instance = new RegistryDeliveryService();
    return this.instance;
  }

  static resetForTests(): void {
    this.instance = null;
  }

  /** @internal Narrow replay-store capacity for unit tests. */
  setReplayStoreCapacityForTests(capacity: number): void {
    this.maxConsumedJtis = capacity;
    this.consumedJtis.clear();
  }

  getTargetSessionId(): string {
    return this.targetSessionId;
  }

  getDeliverySourceId(): string {
    const settings = DatabaseService.getInstance().getGlobalSettings();
    const id = settings.delivery_source_id;
    if (!id) {
      throw new Error('delivery_source_id is not configured');
    }
    return id;
  }

  private getJwtSecret(): string {
    const secret = DatabaseService.getInstance().getGlobalSettings().auth_jwt_secret;
    if (!secret) {
      throw new Error('auth_jwt_secret is not configured');
    }
    return secret;
  }

  hashHostList(hosts: string[]): string {
    return crypto.createHash('sha256').update(hosts.slice().sort().join('\n')).digest('hex');
  }

  signAttestation(payload: {
    nodeIdClaim: number;
    stack?: string;
    op: string;
    service?: string;
    sourceHash: string;
    referencedHostsHash: string;
    referencedPullRefsHash: string;
    coveredHostsHash: string;
    actionSetHash: string;
    deliveryContractVersion: number;
    prepId?: string;
  }): string {
    const jti = crypto.randomBytes(16).toString('hex');
    return jwt.sign(
      {
        aud: ATTESTATION_AUD,
        nodeIdClaim: payload.nodeIdClaim,
        stack: payload.stack,
        op: payload.op,
        service: payload.service,
        sourceHash: payload.sourceHash,
        referencedHostsHash: payload.referencedHostsHash,
        referencedPullRefsHash: payload.referencedPullRefsHash,
        coveredHostsHash: payload.coveredHostsHash,
        actionSetHash: payload.actionSetHash,
        deliveryContractVersion: payload.deliveryContractVersion,
        prepId: payload.prepId,
        jti_t: jti,
        target_session_id: this.targetSessionId,
      },
      this.getJwtSecret(),
      { expiresIn: ATTESTATION_TTL_SECONDS },
    );
  }

  parseAttestation(token: string): jwt.JwtPayload {
    const decoded = jwt.verify(token, this.getJwtSecret(), { audience: ATTESTATION_AUD });
    if (typeof decoded === 'string') {
      throw new Error('Invalid attestation payload');
    }
    if (decoded.target_session_id !== this.targetSessionId) {
      throw new Error('Attestation session mismatch');
    }
    return decoded;
  }

  private evictExpiredJtis(now = Date.now()): void {
    for (const [jti, expiresAt] of this.consumedJtis) {
      if (expiresAt <= now) {
        this.consumedJtis.delete(jti);
      }
    }
  }

  consumeAttestationJti(jti: string, expiresAtMs?: number): void {
    const now = Date.now();
    this.evictExpiredJtis(now);
    if (this.consumedJtis.has(jti)) {
      throw new Error('Attestation already consumed');
    }
    if (this.consumedJtis.size >= this.maxConsumedJtis) {
      throw new Error('Attestation replay store at capacity');
    }
    const expiresAt = expiresAtMs ?? now + ATTESTATION_TTL_SECONDS * 1000;
    this.consumedJtis.set(jti, expiresAt);
  }

  /** @deprecated Use parseAttestation at the middleware and consumeAttestationJti at the seam. */
  verifyAttestation(token: string): jwt.JwtPayload {
    const decoded = this.parseAttestation(token);
    const jti = decoded.jti_t;
    if (typeof jti !== 'string' || !jti) {
      throw new Error('Attestation missing jti');
    }
    this.consumeAttestationJti(jti);
    return decoded;
  }

  async discoverOnTarget(request: RegistryDeliveryDiscoverRequest): Promise<RegistryDeliveryDiscoverResponse> {
    // Contract tolerance: a request without a contract version comes from a
    // hub that predates the exact-ref contract; only this version check is
    // skipped, the response is otherwise identical. A request naming a
    // different version speaks a contract this node does not implement, which
    // is a client error, not a server failure.
    if (
      request.contractVersion !== undefined
      && request.contractVersion !== REMOTE_REGISTRY_EXACT_REF_CONTRACT_VERSION
    ) {
      throw Object.assign(new Error('Registry delivery contract version not supported'), { status: 400 });
    }
    const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
    if (
      request.sourceKind === 'restore-candidate'
      || request.sourceKind === 'live-project'
      || request.sourceKind === 'body-content'
      || request.gitApply === true
    ) {
      const stack = request.stack ?? request.stackName;
      if (typeof stack !== 'string' || !isValidStackName(stack)) {
        throw new Error('Invalid stack name');
      }
      request.stack = stack;
    }

    let referencedHosts: string[] = [];
    let rawPullRefs: string[] = [];
    let sourceHash = request.sourceHash;
    let prepId = request.prepId;

    const prepared = await prepareSourceForDiscover(request);
    if (prepared) {
      prepId = prepared.prepId;
      sourceHash = prepared.sourceHash;
      const store = PreparedSourceStore.getInstance();
      const payloadPath = store.peekPayloadPath(prepId);
      const entry = store.getEntry(prepId);
      if (!entry) {
        throw new Error('Prepared source entry missing');
      }
      const selection = await resolveRegistryDeliverySelection({
        kind: entry.sourceKind,
        stackName: request.stack ?? request.stackName ?? '',
        nodeId,
        rootDir: payloadPath,
        capturedBasis: entry.capturedBasis,
      });
      const discovery = await discoverRegistryReferences(
        payloadPath,
        selection.envVars,
        request.service,
        selection.composeFiles,
        entry.sourceKind === 'git-candidate' || await isGitProject(request.stack ?? request.stackName ?? '', nodeId),
      );
      referencedHosts = discovery.referencedHosts;
      rawPullRefs = discovery.referencedPullRefs;
    } else if (request.sourceKind === 'body-content' && typeof request.composeContent === 'string') {
      const MAX_COMPOSE_CONTENT_BYTES = 2 * 1024 * 1024;
      if (Buffer.byteLength(request.composeContent, 'utf8') > MAX_COMPOSE_CONTENT_BYTES) {
        throw new Error('Compose content exceeds size limit');
      }
      const stack = request.stack ?? request.stackName;
      if (typeof stack !== 'string') {
        throw new Error('Invalid stack name');
      }
      const discovery = await resolveBlueprintPostApplyDiscovery(
        stack,
        request.composeContent,
        nodeId,
      );
      sourceHash = discovery.sourceHash;
      referencedHosts = discovery.referencedHosts;
      rawPullRefs = discovery.referencedPullRefs;
    } else if (request.stack) {
      if (!isValidStackName(request.stack)) {
        throw new Error('Invalid stack name');
      }
      const { FileSystemService } = await import('./FileSystemService');
      const fs = FileSystemService.getInstance(nodeId);
      const baseResolved = path.resolve(fs.getBaseDir());
      const projectDir = path.resolve(baseResolved, request.stack);
      if (!projectDir.startsWith(baseResolved + path.sep)) {
        throw new Error('Invalid stack path');
      }
      const selection = await resolveRegistryDeliverySelection({
        kind: request.sourceKind,
        stackName: request.stack,
        nodeId,
        rootDir: projectDir,
      });
      if (!sourceHash || request.sourceKind === 'live-project') {
        sourceHash = hashSelectionInputs(projectDir, selection.composeFiles, selection.envFiles);
      }
      const discovery = await discoverRegistryReferences(
        projectDir,
        selection.envVars,
        request.service,
        selection.composeFiles,
        await isGitProject(request.stack, nodeId),
      );
      referencedHosts = discovery.referencedHosts;
      rawPullRefs = discovery.referencedPullRefs;
    }

    if (!sourceHash) {
      sourceHash = crypto.createHash('sha256').update('').digest('hex');
    }

    const referencedPullRefs = normalizePullRefList(rawPullRefs);

    const registry = RegistryService.getInstance();
    const coveredHosts: string[] = [];
    for (const host of referencedHosts) {
      const resolution = await registry.resolveDockerConfigForHostDetailed(host);
      if (resolution.state === 'unavailable') {
        throw new Error(`Registry credentials unavailable for ${host}`);
      }
      if (resolution.state === 'available') {
        coveredHosts.push(host);
      }
    }

    const referencedHostsHash = this.hashHostList(referencedHosts);
    const referencedPullRefsHash = hashPullRefList(referencedPullRefs);
    const coveredHostsHash = this.hashHostList(coveredHosts);
    const deliverySourceId = this.getDeliverySourceId();
    const contractVersion = REMOTE_REGISTRY_EXACT_REF_CONTRACT_VERSION;

    const attestation = this.signAttestation({
      nodeIdClaim: nodeId,
      stack: request.stack,
      op: request.op,
      service: request.service,
      sourceHash,
      referencedHostsHash,
      referencedPullRefsHash,
      coveredHostsHash,
      actionSetHash: request.actionSetHash,
      deliveryContractVersion: contractVersion,
      prepId,
    });

    const sealing = getOrCreateSealingKey();

    return {
      prepId,
      contractVersion,
      referencedHosts,
      referencedPullRefs,
      coveredHosts,
      sourceHash,
      actionSetHash: request.actionSetHash,
      deliverySourceId,
      attestation,
      sealingKey: sealing.publicKeyBase64,
      sealingKeyFingerprint: sealing.fingerprint,
    };
  }

  async buildHubEnvelope(
    nodeId: number,
    discover: RegistryDeliveryDiscoverResponse,
    challengedHosts: string[],
    recipientPublicKeyRaw?: Buffer,
  ): Promise<RegistryDeliveryEnvelope | null> {
    // Envelope coverage is all-or-nothing. Only hosts holding at least one
    // challenged exact ref may enter the envelope, and every challenged host
    // must be covered: a partially covered envelope would let the target
    // mutate the services it can pull and then fail mid-operation on the ones
    // it cannot. The caller answers 409 CREDENTIAL_UNAVAILABLE for the whole
    // delivery as soon as one challenged host is uncoverable.
    const registry = RegistryService.getInstance();
    const auths: RegistryDeliveryAuthEntry[] = [];
    let uncovered = false;

    for (const host of challengedHosts) {
      const hubResolution: DockerConfigHostResolution = await registry.resolveDockerConfigForHostDetailed(host);
      // 'missing' means the hub has no configured credentials for this host;
      // 'unavailable' means a row exists but resolution failed (for example a
      // role assumption or decrypt error). Either state, like a resolved row
      // without usable auth, makes the delivery uncoverable for that host.
      // Each uncovered host is logged so an operator can fix every missing
      // credential in one pass instead of discovering them one refusal at a
      // time.
      if (hubResolution.state !== 'available' || !hubResolution.auth) {
        const state = hubResolution.state !== 'available' ? hubResolution.state : 'no-auth';
        console.warn('[registryDelivery] REGISTRY_DELIVERY_HOST_NOT_COVERED', { nodeId, host, state });
        uncovered = true;
        continue;
      }
      auths.push({
        host,
        username: hubResolution.auth.username,
        password: hubResolution.auth.password,
        expiresAt: hubResolution.expiresAt,
      });
    }

    if (uncovered) {
      return null;
    }

    if (auths.length === 0) {
      return null;
    }

    const now = Date.now();
    const envelopeExp = now + ATTESTATION_TTL_SECONDS * 1000;
    const providerExpiries = auths.map(a => a.expiresAt).filter((v): v is number => typeof v === 'number');
    // The envelope never outlives the attestation TTL or the earliest
    // provider credential, whichever expires first.
    const notAfter = Math.min(envelopeExp, ...providerExpiries.length > 0 ? providerExpiries : [envelopeExp]);

    const base = {
      attestation: discover.attestation,
      prepId: discover.prepId,
      notAfter,
      deliverySourceId: discover.deliverySourceId,
    };

    if (!recipientPublicKeyRaw) {
      return { ...base, auths };
    }

    const jtiT = attestationJtiFromToken(discover.attestation);
    if (!jtiT) {
      throw new Error('Registry delivery attestation missing jti');
    }
    const aad = buildSealedAuthsAad(discover.deliverySourceId, jtiT, discover.prepId);
    const sealedAuths = sealAuths(recipientPublicKeyRaw, auths, aad);
    return { ...base, sealedAuths };
  }

  isProxyTransportConfidential(nodeId: number): boolean {
    const node = NodeRegistry.getInstance().getNode(nodeId);
    if (!node?.api_url) return false;
    return node.api_url.trim().toLowerCase().startsWith('https://');
  }

  isPilotTransportConfidential(socketEncrypted: boolean, forwardedProto: string | undefined, peerAddress: string | undefined): boolean {
    if (socketEncrypted) return true;
    if (forwardedProto?.toLowerCase() === 'https' && isTrustedProxyPeer(peerAddress)) {
      return true;
    }
    return false;
  }


  isDeliveryEligibleRoute(method: string, apiPath: string): boolean {
    return classifyRegistryDeliveryOp(method, apiPath).eligible;
  }
}
