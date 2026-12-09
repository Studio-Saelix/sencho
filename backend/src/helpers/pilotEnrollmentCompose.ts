export const PILOT_CA_HOST_SOURCE = './sencho-hub-ca.pem';
export const PILOT_CA_CONTAINER_PATH = '/etc/ssl/sencho-hub-ca.pem';

function yamlString(value: string): string {
  return JSON.stringify(value);
}

export function buildPilotEnrollmentCompose(input: {
  primaryUrl: string;
  token: string;
  composeDir: string;
  caPem?: string;
  hubOperatorKey?: {
    instanceId: string;
    kid: string;
    publicKeyDerBase64: string;
    activatedAt: number;
  };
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
  // without a second enrollment.
  const keyEnvLines = input.hubOperatorKey
    ? [
        `      SENCHO_HUB_OPERATOR_INSTANCE: ${yamlString(input.hubOperatorKey.instanceId)}`,
        `      SENCHO_HUB_OPERATOR_KID: ${yamlString(input.hubOperatorKey.kid)}`,
        `      SENCHO_HUB_OPERATOR_KEY_B64: ${yamlString(input.hubOperatorKey.publicKeyDerBase64)}`,
        `      SENCHO_HUB_OPERATOR_ACTIVATED_AT: ${yamlString(String(input.hubOperatorKey.activatedAt))}`,
      ]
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
