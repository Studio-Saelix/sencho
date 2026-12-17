/**
 * The identity this hub gives nodes when it asks them to decrypt with their own
 * Blueprint keys: the same instance id the hub signs operator assertions with,
 * so a node pins a key to one hub and no other hub can use it.
 */
import { HubOperatorKeyService } from '../operatorAssertion/hubKey';

export function hubInstanceIdForBlueprintKeys(): string {
  return HubOperatorKeyService.getInstance().getInstanceId();
}
