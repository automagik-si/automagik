import { isAbsolute, join, resolve } from 'node:path'
import { readCommand } from './child.js'
import { satisfies } from '../lane-verify.js'

// A host-owned IPC client. The privileged peer independently verifies the release and
// stages immutable host assets. No gate settings or destination paths cross this boundary.
export async function hostAction(client, action, { runId, from, to, laneDigest }, signal) {
  if (!isAbsolute(client) || !/^[a-f0-9]{64}$/.test(laneDigest)) throw new Error('Invalid host update binding')
  return readCommand(client, [action, runId, from, to, laneDigest], {
    env: { PATH: '/usr/bin:/bin' }, signal, timeout: 45_000,
  })
}

export function suppliedDsh(lane) {
  const host = lane.host
  if (host?.platform !== `${process.platform}-${process.arch}` ||
    !satisfies(process.versions.node, host.requires?.node) ||
    !host.runtime?.engines?.dsh || host.runtime.engines.dsh !== host.bundled?.dsh) throw new Error('Unsupported host runtime')
  for (const asset of [host.runtime, host.gate]) {
    if (!/^[a-f0-9]{64}$/.test(asset?.sha256) || !Number.isSafeInteger(asset.size) || asset.size <= 0) {
      throw new Error('Missing host archive identity')
    }
  }
  return host.runtime.engines.dsh
}

// The host stages a verified, read-only release beside the live runtime link.
// Use that release's DSH and pnpm to validate and install the new plugins.
export function candidateConfig(config, version) {
  const suffix = 'node_modules/@deepseek-ai/dsh/lib/bin.js'
  const [node, entry, ...args] = config.command
  if (!entry.endsWith('/runtime/' + suffix)) throw new Error('Expected the package runtime link')
  const root = entry.slice(0, -('/runtime/' + suffix).length)
  const runtime = resolve(root, 'releases', version, 'runtime')
  return {
    ...config,
    command: [node, join(runtime, suffix), ...args],
    env: { ...config.env, PATH: join(runtime, 'node_modules/.bin') + ':' + config.env.PATH },
  }
}
