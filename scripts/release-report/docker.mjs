/** Read-only docker access for the release checks: run a command, describe an image. */

import { spawnSync } from 'node:child_process'

const ARCH = { x64: 'linux/amd64', arm64: 'linux/arm64' }
export const hostPlatform = () => ARCH[process.arch] ?? `linux/${process.arch}`

export function run(command, args, { timeoutMs = 60_000 } = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 })
  if (result.error) throw new Error(`${command} ${args[0]}: ${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(`${command} ${args[0]} exited ${result.status}: ${result.stderr.trim().split('\n').slice(-3).join(' ')}`)
  }
  return result.stdout.trim()
}

export function describeImage(image) {
  const [info] = JSON.parse(run('docker', ['image', 'inspect', image]))
  return {
    imageId: info.Id,
    platform: `${info.Os}/${info.Architecture}`,
    imageRevision: info.Config?.Labels?.['org.opencontainers.image.revision'] ?? null,
  }
}
