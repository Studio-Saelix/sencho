/**
 * Child process for the decrypt overlay cleanup tests: builds one overlay in
 * the data folder the parent names, reports its path, and keeps running until
 * the parent kills it. A second process is the only way to exercise what a
 * SIGKILL does to a deploy that is reading its files.
 */
import path from 'path';
import { GitOpsDecryptOverlay, newOverlayOperationId } from '../../services/gitops/sops/overlay';

async function main(): Promise<void> {
  const [nodeId, stackName] = [Number(process.argv[2]), process.argv[3]];
  const overlayDir = await GitOpsDecryptOverlay.getInstance().buildFromTree({
    sourceRoot: path.join(process.env.COMPOSE_DIR ?? '', stackName),
    binding: {
      applicationId: 'app',
      commitSha: 'a'.repeat(40),
      generationId: 'gen',
      operationId: newOverlayOperationId(),
      nodeId,
      stackName,
    },
    inputs: [],
    identityByRecipient: new Map(),
  });
  process.stdout.write(`OVERLAY ${overlayDir}\n`);
  setInterval(() => undefined, 1000);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
