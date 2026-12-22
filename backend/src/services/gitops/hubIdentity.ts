/**
 * The identity this hub gives nodes when it asks them to decrypt with their own
 * Blueprint keys: the same instance id the hub signs operator assertions with.
 * A node pins a key to the instance id a request names, and takes that id on
 * the caller's word: any holder of a node credential can name it. The pin keeps
 * an honest hub's key from decrypting for another hub or Blueprint; it does not
 * stop a credential holder who names this hub. Binding the id to the hub's
 * operator key is a follow-up.
 */
import { HubOperatorKeyService } from '../operatorAssertion/hubKey';

export function hubInstanceIdForBlueprintKeys(): string {
  return HubOperatorKeyService.getInstance().getInstanceId();
}
