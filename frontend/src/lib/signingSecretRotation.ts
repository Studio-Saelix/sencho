/**
 * Consequences shown in the instance signing-secret confirmation. Kept in one
 * place so the dialog and its tests cannot drift apart.
 */
export const SIGNING_SECRET_ROTATION_CONSEQUENCES: readonly string[] = [
    'Every user is signed out for new requests. An open console or exec WebSocket authenticated with an old session keeps working until it closes.',
    'Node tokens this instance issued are invalid. Replace them where they are used: on the parent hub that manages this instance as a node. A node token for a proxy-mode remote is issued by that remote and is unaffected. A live mesh stream authenticated with an old node token keeps working until it closes.',
    'Pilot tunnel credentials are invalid for the next handshake, live Pilot tunnels are closed now, and every Pilot must re-enroll.',
    'Registry delivery and image-update attestations signed with the old secret are invalidated. Each is re-issued automatically on next use, with no operator action.',
    'Opaque API tokens are database rows and are unaffected.',
];
