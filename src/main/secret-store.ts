import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  normalizeBroadcastDestination,
  type BroadcastSecretStatus
} from '../shared/studio-protocol'

export { normalizeBroadcastDestination }
export type { BroadcastSecretStatus }

export interface EncryptionBackend {
  isEncryptionAvailable(): boolean
  encryptString(plaintext: string): Buffer
  decryptString(ciphertext: Buffer): string
  /** Electron on Linux exposes getSelectedStorageBackend(); 'basic_text' is NOT real OS encryption. */
  getSelectedStorageBackend?: () => string
}

interface PersistedSecretsV2 {
  version: 2
  /** Encrypted JSON of { url, key } — neither stream key nor URL path is ever stored in cleartext. */
  encryptedPayloadBase64: string
}

interface DecryptedBundle {
  url: string
  key: string
}

/**
 * Protects RTMPS destination URLs and stream keys using real OS-backed Electron safeStorage ONLY.
 * - Rejects Electron Linux `basic_text` / `unknown` fallback backend (treats encryption as unavailable).
 * - Encrypts BOTH destination URL (which may carry private path tokens) AND stream key in V2 format;
 *   never writes cleartext path or key to disk; safely ignores legacy V1 files.
 * - Strictly binds credential reuse (both session and saved) to the exact intended destination URL
 *   so switching servers with a blank key field can never send another server's stream key.
 */
export class BroadcastSecretStore {
  private readonly storagePath: string
  private readonly cryptoBackend: EncryptionBackend
  private sessionUrl = ''
  private sessionKey = ''

  constructor(storagePath: string, cryptoBackend: EncryptionBackend) {
    this.storagePath = storagePath
    this.cryptoBackend = cryptoBackend
  }

  private isStrongEncryptionAvailable(): boolean {
    if (!this.cryptoBackend.isEncryptionAvailable()) {
      return false
    }
    if (typeof this.cryptoBackend.getSelectedStorageBackend === 'function') {
      const backend = this.cryptoBackend.getSelectedStorageBackend()
      if (backend === 'basic_text' || backend === 'unknown') {
        return false
      }
    }
    return true
  }

  status(): BroadcastSecretStatus {
    const encryptionAvailable = this.isStrongEncryptionAvailable()
    const persisted = encryptionAvailable ? this.readDecryptedPersisted() : null
    return {
      encryptionAvailable,
      hasSavedKey: persisted !== null,
      hasSessionKey: this.sessionKey.length > 0,
      savedUrl: this.sessionUrl || persisted?.url || ''
    }
  }

  setSessionCredentials(url: string, key: string): void {
    this.sessionUrl = url.trim()
    this.sessionKey = key.trim()
  }

  saveEncrypted(url: string, key: string): { saved: boolean; error?: string } {
    const cleanUrl = url.trim()
    const cleanKey = key.trim()
    this.sessionUrl = cleanUrl
    this.sessionKey = cleanKey

    if (!this.isStrongEncryptionAvailable()) {
      // Never write cleartext stream keys or URL paths to disk (including Linux basic_text fallback).
      return {
        saved: false,
        error: 'OS keychain encryption unavailable; stream key kept in session memory only.'
      }
    }
    if (!cleanUrl || !cleanKey) {
      this.forgetSaved()
      return { saved: false, error: 'Destination URL and stream key are required.' }
    }

    const bundle: DecryptedBundle = { url: cleanUrl, key: cleanKey }
    const encrypted = this.cryptoBackend.encryptString(JSON.stringify(bundle))
    const payload: PersistedSecretsV2 = {
      version: 2,
      encryptedPayloadBase64: encrypted.toString('base64')
    }
    mkdirSync(dirname(this.storagePath), { recursive: true })
    writeFileSync(this.storagePath, JSON.stringify(payload), { mode: 0o600 })
    return { saved: true }
  }

  /**
   * Resolves credentials just-in-time on explicit Go Live confirmation.
   * Credential reuse when `keyOverride` is empty is strictly bound to the exact intended destination!
   */
  resolveForBroadcast(urlOverride: string, keyOverride: string): { url: string; key: string } {
    const cleanUrl = urlOverride.trim()
    const cleanKey = keyOverride.trim()
    const persisted = this.isStrongEncryptionAvailable() ? this.readDecryptedPersisted() : null

    // Explicit key provided by user: use with explicit URL (or current session/saved URL if URL omitted).
    if (cleanKey) {
      return { url: cleanUrl || this.sessionUrl || persisted?.url || '', key: cleanKey }
    }

    // Explicit destination URL provided with blank key: reuse ONLY if destination matches EXACTLY.
    if (cleanUrl) {
      const targetNorm = normalizeBroadcastDestination(cleanUrl)
      if (this.sessionKey && this.sessionUrl && normalizeBroadcastDestination(this.sessionUrl) === targetNorm) {
        return { url: cleanUrl, key: this.sessionKey }
      }
      if (persisted && normalizeBroadcastDestination(persisted.url) === targetNorm) {
        return { url: cleanUrl, key: persisted.key }
      }
      return { url: cleanUrl, key: '' }
    }

    // Both URL and key omitted: fall back to active session or saved bundle for its own stored destination.
    if (this.sessionUrl && this.sessionKey) {
      return { url: this.sessionUrl, key: this.sessionKey }
    }
    if (persisted) {
      return { url: persisted.url, key: persisted.key }
    }
    return { url: '', key: '' }
  }

  clearSession(): void {
    this.sessionKey = ''
    this.sessionUrl = ''
  }

  forgetSaved(): void {
    this.sessionKey = ''
    this.sessionUrl = ''
    try {
      if (existsSync(this.storagePath)) {
        unlinkSync(this.storagePath)
      }
    } catch {
      /* ignore removal race */
    }
  }

  private readDecryptedPersisted(): DecryptedBundle | null {
    try {
      if (!existsSync(this.storagePath)) return null
      const raw = JSON.parse(readFileSync(this.storagePath, 'utf8')) as Partial<PersistedSecretsV2>
      // Strictly require V2 encrypted bundle; safely ignore legacy V1 cleartext-URL format.
      if (
        raw.version !== 2 ||
        typeof raw.encryptedPayloadBase64 !== 'string' ||
        !raw.encryptedPayloadBase64
      ) {
        return null
      }
      const decryptedJson = this.cryptoBackend.decryptString(
        Buffer.from(raw.encryptedPayloadBase64, 'base64')
      )
      const parsed = JSON.parse(decryptedJson) as Partial<DecryptedBundle>
      if (
        typeof parsed.url !== 'string' ||
        !parsed.url.trim() ||
        typeof parsed.key !== 'string' ||
        !parsed.key.trim()
      ) {
        return null
      }
      return { url: parsed.url.trim(), key: parsed.key.trim() }
    } catch {
      return null
    }
  }
}
