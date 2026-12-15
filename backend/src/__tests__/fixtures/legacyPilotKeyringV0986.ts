/**
 * A frozen double of how a Pilot agent at v0.98.6 handles hub operator keys.
 *
 * It is deliberately NOT the current agent code. It pins the released
 * behavior so a later change cannot quietly claim parity with it:
 *
 * - it installs every key a keyring frame carries and only ever adds pins;
 * - it has no notion of a retired pin, so the retirement notices a newer hub
 *   sends in the same frame are ignored;
 * - it reports every pin it holds as trusted and sends no retired-key header;
 * - it accepts any pinned key id for as long as the pin exists.
 *
 * Signature checks on the frame are left out on purpose: they are not what
 * this double pins. Do not "fix" this file to match the current agent.
 */
export interface LegacyKeyPin {
  kid: string;
  publicKeyPem: string;
  hubInstanceId: string;
}

export class LegacyPilotKeyringV0986 {
  private readonly pins = new Map<string, LegacyKeyPin>();

  /** Pin a key the way enrollment or an earlier keyring frame did. */
  public pin(pin: LegacyKeyPin): void {
    this.pins.set(pin.kid, pin);
  }

  /** Apply a keyring frame payload: add every key, ignore anything else in it. */
  public receiveKeyringFrame(payload: { keys: LegacyKeyPin[]; retired?: unknown }): void {
    for (const key of payload.keys) {
      this.pins.set(key.kid, {
        kid: key.kid,
        publicKeyPem: key.publicKeyPem,
        hubInstanceId: key.hubInstanceId,
      });
    }
  }

  /** Whether an assertion signed by this key id would still find a pin. */
  public acceptsKey(kid: string): boolean {
    return this.pins.has(kid);
  }

  /** The headers this agent version sends on a tunnel connect. */
  public connectHeaders(): Record<string, string> {
    return {
      'x-sencho-supports-operator-assertion': '1',
      'x-sencho-keyring-kids': [...this.pins.keys()].join(','),
    };
  }
}
