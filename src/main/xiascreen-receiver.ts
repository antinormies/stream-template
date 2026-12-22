import { execFile, spawn, type ChildProcess } from 'node:child_process'
import http from 'node:http'
import WebSocket from 'ws'
import {
  BoundedPhoneEnvelopeQueue,
  sanitizeDiagnosticLine,
  type ListenerAction,
  type PairingDashboardState,
  type PhoneReceiverState,
  type PhoneReceiverStatus,
  type UsbDeviceChoice
} from '../shared/studio-protocol'

interface ReceiverHealth {
  ok: boolean
  appId: string
  mode: string
  listening?: boolean
  state?: string
  deviceName?: string
  transport?: string
  directTlsPort?: number
}

export interface ReceiverBridgeCallbacks {
  onStatus: (status: PhoneReceiverStatus) => void
  /** Return false when downstream cannot accept the envelope yet (backpressure); envelope stays queued until notifyDrain(). */
  onPhoneEnvelope: (envelope: Uint8Array) => boolean | void
  /** Optional readiness probe checked before popping each queued envelope so draining pauses immediately on backpressure. */
  canAcceptPhoneEnvelope?: () => boolean
  onPhoneStateChanged: (state: string, transport: string) => void
}

/**
 * Parses safe descriptor-only `xiascreen --list-usb` stdout lines into selectable <bus>:<address> targets.
 */
export function parseListUsbOutput(stdout: string): UsbDeviceChoice[] {
  const out: UsbDeviceChoice[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    const match = /^(\d{1,3}:\d{1,3})\s+(.+)$/.exec(line)
    if (!match) continue
    out.push({
      target: match[1]!,
      label: `${match[1]!} · ${match[2]!.replace(/\s+/g, ' ').trim()}`
    })
  }
  return out
}

/**
 * Supervises optional local XiaScreen receiver (`xiascreen --viewer browser --host 127.0.0.1`)
 * and connects over loopback Node `ws` (no browser Origin header -> preserves HttpWsServer CSWSH guards).
 * Never uses ADB by default; USB AOA is strictly opt-in via explicit `<bus>:<address>`.
 */
export class XiaScreenReceiverBridge {
  private readonly receiverBin: string | null
  private readonly studioBinFound: boolean
  private readonly callbacks: ReceiverBridgeCallbacks
  private child: ChildProcess | null = null
  private ws: WebSocket | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private queue = new BoundedPhoneEnvelopeQueue()
  private stopping = false
  private generation = 0
  private commandPending = false
  private httpPort: number
  private aoaTarget: string | null = null
  private managed = false
  private recentStderr: string[] = []
  private status: PhoneReceiverStatus
  private statusRevision = 0

  constructor(
    receiverBin: string | null,
    studioBinFound: boolean,
    callbacks: ReceiverBridgeCallbacks,
    httpPort = 8765
  ) {
    this.receiverBin = receiverBin
    this.studioBinFound = studioBinFound
    this.callbacks = callbacks
    this.httpPort = httpPort
    this.status = {
      state: receiverBin ? 'ready' : 'unavailable',
      managed: false,
      receiverBinaryFound: receiverBin !== null,
      studioBinaryFound: studioBinFound,
      httpPort: this.httpPort,
      transport: '',
      deviceName: '',
      message: receiverBin
        ? 'XiaScreen receiver ready'
        : 'XiaScreen receiver binary not found — running standalone mode',
      aoaTarget: null
    }
  }

  get currentStatus(): PhoneReceiverStatus {
    return this.status
  }

  get queuedEnvelopeCount(): number {
    return this.queue.size
  }

  get recentDiagnostics(): readonly string[] {
    return this.recentStderr
  }

  /** Called when downstream studio stdin drains so paused queued phone envelopes resume draining cleanly. */
  notifyDrain(): void {
    this.drainQueue()
  }

  async start(aoaTarget: string | null = null): Promise<void> {
    const generation = ++this.generation
    this.stopping = false
    this.cancelReconnect()
    this.updateStatus({ state: 'checking', message: 'Checking local receiver…' })
    this.aoaTarget = aoaTarget && /^\d{1,3}:\d{1,3}$/.test(aoaTarget) ? aoaTarget : null

    // Attach cleanly to an already-running local xiascreen on 127.0.0.1 if healthy (and no AOA restart needed).
    const alreadyHealthy = !this.aoaTarget && (await this.checkHealth())
    if (generation !== this.generation || this.stopping) return
    if (alreadyHealthy) {
      this.managed = this.child !== null
      this.handleStatusJson(JSON.stringify({ ...alreadyHealthy, type: 'status' }))
      this.connectWebSocket()
      return
    }

    if (!this.receiverBin) {
      this.updateStatus({
        state: 'unavailable',
        managed: false,
        message: 'Built xiascreen binary not found (build pc-bridge or start xiascreen locally)'
      })
      return
    }

    this.stopChildOnly()
    const args = [
      '--viewer',
      'browser',
      '--host',
      '127.0.0.1',
      '--port',
      String(this.httpPort)
    ]
    if (this.aoaTarget) {
      args.push('--aoa', this.aoaTarget)
    }

    // Ignore child stdout (terminal QR & one-time pairing token) so secrets never enter Node buffers/logs.
    const child = spawn(this.receiverBin, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    })
    this.child = child
    this.managed = true

    child.stderr?.on('data', (chunk: Buffer) => {
      for (const raw of chunk.toString('utf8').split(/\r?\n/)) {
        this.recordStderr(raw)
      }
    })
    child.on('error', (err) => {
      if (this.child !== child) return
      this.child = null
      this.managed = false
      this.updateStatus({
        state: 'error',
        managed: false,
        message: `Failed to start xiascreen: ${err.message}`
      })
    })
    child.on('exit', (code, signal) => {
      if (this.child !== child) return
      this.child = null
      this.managed = false
      this.closeWebSocket()
      this.cancelReconnect()
      if (!this.stopping) {
        this.resetPhone()
        this.updateStatus({
          state: 'disconnected', deviceName: '', transport: '',
          managed: false,
          message: `Local XiaScreen receiver stopped (${signal ?? code ?? 'exit'})`
        })
      }
    })

    this.updateStatus({
      state: 'connecting',
      managed: true,
      aoaTarget: this.aoaTarget,
      message: this.aoaTarget
        ? `Starting XiaScreen (targeted USB AOA ${this.aoaTarget})…`
        : `Starting local XiaScreen receiver on 127.0.0.1:${this.httpPort}…`
    })

    // Poll loopback /health briefly until HttpWsServer is listening.
    for (let i = 0; i < 25 && !this.stopping; i++) {
      const health = await this.checkHealth()
      if (this.child !== child || generation !== this.generation || this.stopping) return
      if (health) {
        this.handleStatusJson(JSON.stringify({ ...health, type: 'status' }))
        this.connectWebSocket()
        return
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    if (this.child === child && !this.stopping && generation === this.generation) {
      this.stopChildOnly()
      this.updateStatus({ state: 'error', message: 'Direct receiver did not become ready. Check the ports.' })
    }
  }

  async restartWithAoa(aoaTarget: string | null): Promise<void> {
    this.stop()
    await this.start(aoaTarget)
  }

  stop(): void {
    ++this.generation
    this.stopping = true
    this.cancelReconnect()
    this.closeWebSocket()
    this.stopChildOnly()
    this.resetPhone()
  }

  requestKeyframe(): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'request_reset_video' }))
      } catch {
        /* ignore send errors on closing socket */
      }
    }
  }

  async listUsbDevices(): Promise<{ devices: UsbDeviceChoice[]; error?: string }> {
    if (!this.receiverBin) {
      return { devices: [], error: 'xiascreen binary not found' }
    }
    return new Promise((resolve) => {
      execFile(
        this.receiverBin!,
        ['--list-usb'],
        { timeout: 4000, windowsHide: true },
        (err, stdout, stderr) => {
          if (err) {
            resolve({ devices: [], error: (stderr || err.message).trim() })
            return
          }
          resolve({ devices: parseListUsbOutput(stdout) })
        }
      )
    })
  }

  async fetchPairingState(): Promise<PairingDashboardState> {
    const empty: PairingDashboardState = {
      available: false,
      pcName: 'XiaScreen PC',
      shortFingerprint: '',
      certSha256: '',
      host: '',
      port: 0,
      token: '',
      qrSvgDataUri: '',
      expiresInSeconds: 0,
      pending: [],
      paired: []
    }
    try {
      const res = await this.loopbackHttp('GET', '/api/pair/status')
      if (res.status !== 200) {
        return { ...empty, error: `Pairing API returned HTTP ${res.status}` }
      }
      const d = JSON.parse(res.body) as {
        pcName?: string
        shortFingerprint?: string
        certSha256?: string
        invitation?: {
          host?: string
          port?: number
          token?: string
          qrDataUri?: string
          remainingSeconds?: number
        } | null
        pending?: Array<{
          requestId?: string
          deviceId?: string
          deviceName?: string
          verifyCode?: string
          remember?: boolean
          remainingSeconds?: number
        }>
        devices?: Array<{
          deviceId?: string
          deviceName?: string
          persistent?: boolean
        }>
      }
      return {
        available: true,
        pcName: d.pcName ?? 'XiaScreen PC',
        shortFingerprint: d.shortFingerprint ?? '',
        certSha256: d.certSha256 ?? '',
        host: d.invitation?.host ?? '',
        port: d.invitation?.port ?? 0,
        token: d.invitation?.token ?? '',
        qrSvgDataUri: d.invitation?.qrDataUri ?? '',
        expiresInSeconds: d.invitation?.remainingSeconds ?? 0,
        pending: (d.pending ?? []).map((p) => ({
          requestId: p.requestId ?? '',
          deviceId: p.deviceId ?? '',
          deviceName: p.deviceName ?? 'Phone',
          verifyCode: p.verifyCode ?? '',
          remember: Boolean(p.remember),
          remainingSeconds: p.remainingSeconds ?? 0
        })),
        paired: (d.devices ?? []).map((dev) => ({
          deviceId: dev.deviceId ?? '',
          deviceName: dev.deviceName ?? 'Phone',
          persistent: Boolean(dev.persistent)
        }))
      }
    } catch (err) {
      return {
        ...empty,
        error: err instanceof Error ? err.message : 'Local receiver unreachable'
      }
    }
  }

  async pairAction(
    action: 'new' | 'approve' | 'reject' | 'forget' | 'forget-all',
    id?: string
  ): Promise<PairingDashboardState> {
    const query = id ? `?id=${encodeURIComponent(id)}` : ''
    try {
      await this.loopbackHttp('POST', `/api/pair/${action}${query}`)
    } catch {
      /* fetchPairingState will surface current error state */
    }
    return this.fetchPairingState()
  }

  private connectWebSocket(): void {
    if (this.stopping) return
    this.cancelReconnect()
    this.closeWebSocket()

    // Node ws sends NO browser Origin header -> compatible with HttpWsServer CSWSH same-origin checks!
    const ws = new WebSocket(`ws://127.0.0.1:${this.httpPort}/ws`, {
      handshakeTimeout: 3000
    })
    ws.binaryType = 'nodebuffer'
    this.ws = ws

    ws.on('open', () => {
      // The cached direct status, not a loopback socket opening, indicates a phone.
      this.queue.reset()
    })

    ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
      if (!isBinary) {
        const text = typeof data === 'string' ? data : Buffer.from(data as Buffer).toString('utf8')
        this.handleStatusJson(text)
        return
      }
      if (this.status.state === 'disconnected' || this.status.state === 'error') return
      const buf = Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data as ArrayBuffer)])
      const env = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      const { requestKeyframe } = this.queue.enqueue(env)
      if (requestKeyframe) {
        this.requestKeyframe()
      }
      this.drainQueue()
    })

    ws.on('close', () => {
      if (this.ws !== ws) return
      this.ws = null
      this.resetPhone()
      if (!this.stopping && this.status.state !== 'disconnected') {
        this.updateStatus({
          state: 'reconnecting', deviceName: '', transport: '',
          message: 'Reconnecting to local XiaScreen receiver…'
        })
        this.scheduleReconnect()
      }
    })

    ws.on('error', () => {
      // close event handles reconnect cleanly
    })
  }

  private handleStatusJson(raw: string): void {
    try {
      const msg = JSON.parse(raw) as {
        type?: string
        listening?: boolean
        directTlsPort?: number
        state?: string
        deviceName?: string
        transport?: string
        message?: string
      }
      if (msg.type !== 'status') return
      if (msg.listening === false) {
        this.resetPhone()
        this.statusRevision++
        const detail = String(msg.message ?? '').trim()
        this.updateStatus({ state: 'disconnected', deviceName: '', transport: '',
          message: detail || 'Listener off. Select Connect to receive a phone.' })
        return
      }
      const rawState = String(msg.state ?? 'idle').toLowerCase()
      const transport = String(msg.transport ?? '')
      const deviceName = String(msg.deviceName ?? '')
      const detail = rawState === 'idle' && msg.directTlsPort
        ? `Listening on port ${msg.directTlsPort} · Start sharing on Android`
        : String(msg.message ?? '')

      let mapped: PhoneReceiverState = 'waiting'
      if (rawState === 'streaming') mapped = 'live'
      else if (rawState === 'connecting') mapped = 'connecting'
      else if (rawState === 'reconnecting') mapped = 'reconnecting'
      else if (rawState === 'busy') mapped = 'busy'
      else if (rawState === 'error') mapped = 'error'
      else if (rawState === 'idle') mapped = 'waiting'

      if (rawState === 'idle' || rawState === 'reconnecting' || rawState === 'error' || rawState === 'busy') {
        this.queue.reset()
      }
      this.statusRevision++
      this.callbacks.onPhoneStateChanged(rawState, transport)
      this.updateStatus({
        state: mapped,
        transport,
        deviceName,
        message: detail || (mapped === 'live' ? 'Receiving video' :
          mapped === 'connecting' ? 'Waiting for video' : 'Waiting for paired phone')
      })
    } catch {
      /* ignore malformed status text */
    }
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
  }

  private scheduleReconnect(): void {
    if (this.stopping || this.reconnectTimer) return
    const generation = this.generation
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null
      const health = await this.checkHealth()
      if (this.stopping || generation !== this.generation || this.ws) return
      if (health) this.connectWebSocket()
      else this.scheduleReconnect()
    }, 1000)
  }

  private closeWebSocket(): void {
    const ws = this.ws
    this.ws = null
    if (ws) {
      try {
        ws.removeAllListeners()
        ws.on('error', () => {})
        ws.terminate()
      } catch {
        /* ignore */
      }
    }
  }

  private stopChildOnly(): void {
    const child = this.child
    this.child = null
    this.managed = false
    if (!child) return
    try {
      if (!child.killed) child.kill('SIGTERM')
    } catch {
      /* ignore */
    }
  }

  private drainQueue(): void {
    while (this.queue.size > 0) {
      if (this.callbacks.canAcceptPhoneEnvelope && !this.callbacks.canAcceptPhoneEnvelope()) {
        return
      }
      const next = this.queue.peek()
      if (!next) return
      const accepted = this.callbacks.onPhoneEnvelope(next)
      if (accepted === false) {
        return
      }
      this.queue.shift()
    }
  }

  private recordStderr(rawLine: string): void {
    const clean = sanitizeDiagnosticLine(rawLine)
    if (!clean) return
    this.recentStderr.push(clean)
    if (this.recentStderr.length > 20) {
      this.recentStderr.shift()
    }
    if (process.env.XIASCREEN_DEBUG_LOGS === '1') {
      console.warn(`[xiascreen] ${clean}`)
    }
  }

  private async checkHealth(): Promise<ReceiverHealth | null> {
    try {
      const res = await this.loopbackHttp('GET', '/health')
      if (res.status !== 200) return null
      const parsed = JSON.parse(res.body) as ReceiverHealth
      return parsed.ok === true && parsed.appId === 'works.dreamteam.xiascreen' &&
        parsed.mode === 'direct' ? parsed : null
    } catch {
      return null
    }
  }

  async listenerAction(action: ListenerAction): Promise<void> {
    if (!['connect', 'reconnect', 'check', 'disconnect'].includes(action) || this.commandPending) return
    this.commandPending = true
    const generation = this.generation
    const statusRevision = this.statusRevision
    const previousStatus = this.status
    this.updateStatus({
      state: action === 'reconnect' ? 'reconnecting' : 'checking',
      message: action === 'disconnect' ? 'Disconnecting phone…' : action === 'reconnect'
        ? 'Restarting phone listener…' : 'Checking connection…'
    })
    try {
      let health = await this.checkHealth()
      if (generation !== this.generation || this.stopping) return
      if (!health && (action === 'connect' || action === 'reconnect')) {
        await this.start(this.aoaTarget)
        return
      }
      if (!health) throw new Error('Direct receiver unavailable. Check the connection again.')
      if (action !== 'check') {
        const res = await this.loopbackHttp('POST', '/api/pair/' + action)
        if (generation !== this.generation || this.stopping) return
        if (res.status !== 200) throw new Error('Listener request failed. Check the receiver port and version.')
        health = await this.checkHealth()
        if (generation !== this.generation || this.stopping) return
        if (!health || health.listening !== (action !== 'disconnect')) {
          throw new Error('Could not verify listener state. Check the receiver version.')
        }
      }
      if (this.statusRevision !== statusRevision) return
      if (!this.ws) this.connectWebSocket()
      this.handleStatusJson(JSON.stringify({ ...health, type: 'status' }))
    } catch (err) {
      if (generation !== this.generation || this.stopping) return
      const message = err instanceof Error ? err.message : 'Receiver check failed'
      const wsOpen = this.ws !== null && this.ws.readyState === WebSocket.OPEN
      if (action === 'check' && wsOpen) {
        if (this.statusRevision === statusRevision) {
          this.updateStatus({
            state: previousStatus.state,
            deviceName: previousStatus.deviceName,
            transport: previousStatus.transport,
            message
          })
        }
        return
      }
      this.resetPhone()
      this.updateStatus({ state: 'error', deviceName: '', transport: '',
        message })
    } finally {
      this.commandPending = false
    }
  }

  private resetPhone(): void {
    this.queue.reset()
    this.callbacks.onPhoneStateChanged('disconnected', '')
  }

  private loopbackHttp(method: 'GET' | 'POST', path: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: this.httpPort,
          path,
          method,
          timeout: 2500,
          headers: {
            Host: `127.0.0.1:${this.httpPort}`
          }
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8')
            })
          })
        }
      )
      req.on('error', reject)
      req.on('timeout', () => {
        req.destroy(new Error('Loopback HTTP request timed out'))
      })
      req.end()
    })
  }

  private updateStatus(patch: Partial<PhoneReceiverStatus>): void {
    this.status = {
      ...this.status,
      ...patch,
      managed: patch.managed ?? this.managed,
      receiverBinaryFound: this.receiverBin !== null,
      studioBinaryFound: this.studioBinFound,
      httpPort: this.httpPort
    }
    this.callbacks.onStatus(this.status)
  }
}
