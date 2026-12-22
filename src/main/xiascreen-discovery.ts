import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

export interface DiscoveredBinaries {
  receiverBin: string | null
  studioBin: string | null
}

function exeName(base: string): string {
  return process.platform === 'win32' ? `${base}.exe` : base
}

function findFirstExisting(candidates: string[]): string | null {
  for (const cand of candidates) {
    if (cand && existsSync(cand)) {
      return cand
    }
  }
  return null
}

/**
 * Discovers built XiaScreen native binaries in deterministic priority order:
 * 1. Explicit environment overrides (XIASCREEN_BIN / XIASCREEN_STUDIO_BIN)
 * 2. Sibling XiaScreen parent build directories (linux-release, linux-debug, windows-release, windows-debug)
 * 3. Packaged app resourcesPath/bin
 */
export function discoverXiaScreenBinaries(opts: {
  appRoot: string
  resourcesPath?: string
  env?: NodeJS.ProcessEnv
}): DiscoveredBinaries {
  const env = opts.env ?? process.env
  const parentRoot = resolve(opts.appRoot, '..')
  const receiverExe = exeName('xiascreen')
  const studioExe = exeName('xiascreen-studio')

  const buildDirs = [
    join(parentRoot, 'build', 'linux-release', 'pc-bridge'),
    join(parentRoot, 'build', 'linux-debug', 'pc-bridge'),
    join(parentRoot, 'build', 'windows-release', 'pc-bridge', 'Release'),
    join(parentRoot, 'build', 'windows-release', 'pc-bridge'),
    join(parentRoot, 'build', 'windows-debug', 'pc-bridge', 'Debug'),
    join(parentRoot, 'build', 'windows-debug', 'pc-bridge')
  ]

  const receiverCandidates: string[] = []
  const studioCandidates: string[] = []

  if (env.XIASCREEN_BIN?.trim()) receiverCandidates.push(resolve(env.XIASCREEN_BIN.trim()))
  if (env.XIASCREEN_STUDIO_BIN?.trim()) studioCandidates.push(resolve(env.XIASCREEN_STUDIO_BIN.trim()))

  for (const dir of buildDirs) {
    receiverCandidates.push(join(dir, receiverExe))
    studioCandidates.push(join(dir, studioExe))
  }

  if (opts.resourcesPath) {
    receiverCandidates.push(join(opts.resourcesPath, 'bin', receiverExe))
    studioCandidates.push(join(opts.resourcesPath, 'bin', studioExe))
  }

  return {
    receiverBin: findFirstExisting(receiverCandidates),
    studioBin: findFirstExisting(studioCandidates)
  }
}
