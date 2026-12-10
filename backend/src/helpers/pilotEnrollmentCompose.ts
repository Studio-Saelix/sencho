export const PILOT_CA_HOST_SOURCE = './sencho-hub-ca.pem';
export const PILOT_CA_CONTAINER_PATH = '/etc/ssl/sencho-hub-ca.pem';

function yamlString(value: string): string {
  return JSON.stringify(value);
}

/** The four values the agent reads to pin the hub operator key at boot. */
export interface HubOperatorEnvValues {
  SENCHO_HUB_OPERATOR_INSTANCE: string;
  SENCHO_HUB_OPERATOR_KID: string;
  SENCHO_HUB_OPERATOR_KEY_B64: string;
  SENCHO_HUB_OPERATOR_ACTIVATED_AT: string;
}

export interface HubOperatorEnvInput {
  instanceId: string;
  kid: string;
  publicKeyDerBase64: string;
  activatedAt: number;
}

export interface HubOperatorEnvBlock {
  /** The exact environment values, keyed by variable name. */
  values: HubOperatorEnvValues;
  /** The same values as compose `environment:` lines, at service indentation. */
  yamlLines: string[];
}

/**
 * The one builder shared by an enrollment compose and the per-node pin block.
 *
 * Both artifacts carry the same four values for the active hub operator key, so
 * a new enrollment and a pin applied to an existing Pilot cannot drift. The key
 * is base64 SPKI DER, the shape the agent imports, and never PEM: one line keeps
 * the compose and the copyable block unambiguous.
 */
export function buildHubOperatorEnv(input: HubOperatorEnvInput): HubOperatorEnvBlock {
  const values: HubOperatorEnvValues = {
    SENCHO_HUB_OPERATOR_INSTANCE: input.instanceId,
    SENCHO_HUB_OPERATOR_KID: input.kid,
    SENCHO_HUB_OPERATOR_KEY_B64: input.publicKeyDerBase64,
    SENCHO_HUB_OPERATOR_ACTIVATED_AT: String(input.activatedAt),
  };
  return {
    values,
    yamlLines: [
      `      SENCHO_HUB_OPERATOR_INSTANCE: ${yamlString(values.SENCHO_HUB_OPERATOR_INSTANCE)}`,
      `      SENCHO_HUB_OPERATOR_KID: ${yamlString(values.SENCHO_HUB_OPERATOR_KID)}`,
      `      SENCHO_HUB_OPERATOR_KEY_B64: ${yamlString(values.SENCHO_HUB_OPERATOR_KEY_B64)}`,
      `      SENCHO_HUB_OPERATOR_ACTIVATED_AT: ${yamlString(values.SENCHO_HUB_OPERATOR_ACTIVATED_AT)}`,
    ],
  };
}

export function buildPilotEnrollmentCompose(input: {
  primaryUrl: string;
  token: string;
  composeDir: string;
  caPem?: string;
  hubOperatorKey?: HubOperatorEnvInput;
}): string {
  const caVolumeLines = input.caPem
    ? [`      - ${PILOT_CA_HOST_SOURCE}:${PILOT_CA_CONTAINER_PATH}:ro`]
    : [];
  const caEnvLines = input.caPem
    ? [`      SENCHO_PILOT_CA_FILE: ${yamlString(PILOT_CA_CONTAINER_PATH)}`]
    : [];
  // The hub operator public key rides the enrollment payload the operator
  // already copies from the hub UI. Base64 SPKI DER keeps the YAML single-line;
  // the agent installs it before its first connect, so a new node has a pin
  // without a second enrollment. The per-node pin block renders the exact same
  // lines through this builder.
  const keyEnvLines = input.hubOperatorKey
    ? buildHubOperatorEnv(input.hubOperatorKey).yamlLines
    : [];

  // Top-level `name` plus `container_name` make the agent container's HOSTNAME
  // equal to `sencho-agent`, which is how SelfUpdateService locates its own
  // compose context to enable remote self-update.
  return [
    `name: sencho-agent`,
    `services:`,
    `  agent:`,
    `    image: saelix/sencho:latest`,
    `    container_name: sencho-agent`,
    `    restart: unless-stopped`,
    `    volumes:`,
    `      - /var/run/docker.sock:/var/run/docker.sock`,
    `      - sencho-agent-data:/app/data`,
    `      - type: bind`,
    `        source: ${yamlString(input.composeDir)}`,
    `        target: ${yamlString(input.composeDir)}`,
    ...caVolumeLines,
    `    environment:`,
    `      SENCHO_MODE: pilot`,
    `      SENCHO_PRIMARY_URL: ${yamlString(input.primaryUrl)}`,
    `      SENCHO_ENROLL_TOKEN: ${yamlString(input.token)}`,
    `      COMPOSE_DIR: ${yamlString(input.composeDir)}`,
    ...caEnvLines,
    ...keyEnvLines,
    ``,
    `volumes:`,
    `  sencho-agent-data:`,
    ``,
  ].join('\n');
}
