import { DatabaseService } from '../services/DatabaseService';

/**
 * The env files that are the stack's own, whatever they link to and whatever
 * names them: the `.env` directly in the stack folder and the project env files.
 * The operator picks them, not the repository. Each is a name in that folder.
 */
export function ownEnvFiles(nodeId: number, stackName: string): ReadonlySet<string> {
  return new Set(['.env', ...DatabaseService.getInstance().getStackProjectEnvFiles(nodeId, stackName)]);
}
