import type { MissingExternalNetwork } from '../network/missingExternalNetworks';
import type { DigestPinsMap } from '../gitops/digestPins';
import type { OverlayBinding } from '../gitops/sops/types';
import type { KeptEntry } from '../keptFiles';

export type MissingExternalNetworksKind =
  | 'prompt'
  | 'unsupported'
  | 'unavailable'
  | 'create_failed';

/**
 * Typed pre-Compose gate error. Must be thrown before atomic backup so it is
 * never wrapped in ComposeRollbackError.
 */
export class MissingExternalNetworksError extends Error {
  readonly code: 'missing_external_networks' | 'external_network_create_failed';
  readonly kind: MissingExternalNetworksKind;
  readonly networks: MissingExternalNetwork[];
  readonly createdNames: string[];
  readonly remainingNames: string[];

  constructor(opts: {
    kind: MissingExternalNetworksKind;
    message: string;
    networks?: MissingExternalNetwork[];
    createdNames?: string[];
    remainingNames?: string[];
  }) {
    super(opts.message);
    this.name = 'MissingExternalNetworksError';
    this.kind = opts.kind;
    this.code = opts.kind === 'create_failed'
      ? 'external_network_create_failed'
      : 'missing_external_networks';
    this.networks = opts.networks ?? [];
    this.createdNames = opts.createdNames ?? [];
    this.remainingNames = opts.remainingNames ?? [];
  }
}

export function isMissingExternalNetworksError(error: unknown): error is MissingExternalNetworksError {
  return error instanceof MissingExternalNetworksError;
}

export interface DeployInvocationContext {
  actor?: string | null;
  source:
    | 'manual'
    | 'rollback'
    | 'template'
    | 'from_git'
    | 'git_apply'
    | 'fleet_snapshot'
    | 'labels'
    | 'scheduler'
    | 'webhook'
    | 'blueprint'
    | 'mesh_redeploy';
  /**
   * When set, Compose opens its GitOps deploy operation under this exact id
   * instead of minting its own. Git dispatch passes the id it durably
   * recorded as its deploy intent, and never starts a deploy whose intent
   * could not be recorded, so startup recovery of an interrupted dispatch
   * can find this deploy's transitions by that id and never has to guess
   * which deploy ran under the attempt.
   */
  gitopsDeployOperationId?: string;
  /** GitOps decrypt overlay directory; only valid for Git-sourced deploy/recovery arms. */
  overlayDir?: string;
  overlayBinding?: OverlayBinding;
  /**
   * Ephemeral per-service image pins (`serviceName → name@sha256:…`) used by
   * Blueprint Enforce digest repair and remote apply when pins are supplied.
   * Authored compose on disk stays tag/syntax unchanged; Compose layers a
   * temp overlay and uses `--pull never`.
   */
  digestPins?: DigestPinsMap;
  /**
   * Runs once, when nothing can refuse the deploy any more and nothing has
   * been started, stopped or removed yet. A throw stops the deploy there. A
   * caller that keeps its own rollback point supersedes the previous one here,
   * so a refused deploy leaves that one current.
   */
  beforeUp?: () => void;
  /**
   * Files a rollback kept before it replaced them. The containers still have
   * those mounted, so every one is made again, also when nothing else changed.
   */
  keptFiles?: readonly KeptEntry[];
}
