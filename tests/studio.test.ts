import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { execFileSync, spawn } from 'node:child_process'
import { Writable } from 'node:stream'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { WebSocketServer } from 'ws'
import {
  BoundedPhoneEnvelopeQueue,
  ExternalAudioSourceId,
  OverlayLayerId,
  StudioFrameDecoder,
  StudioFrameType,
  WS_FLAG_CONFIG,
  WS_FLAG_KEYFRAME,
  WS_MEDIA_HEADER_BYTES,
  WS_TYPE_AUDIO,
  WS_TYPE_GEOMETRY,
  WS_TYPE_VIDEO,
  defaultMixerConfig,
  defaultSceneConfig,
  encodeExternalPcmAudio,
  encodeOverlayLayerRgba,
  encodeStudioFrame,
  encodeStudioJson,
  redactSecrets,
  sanitizeDiagnosticLine,
  validateBroadcastUrl
} from '../src/shared/studio-protocol'
import { BroadcastSecretStore, type EncryptionBackend } from '../src/main/secret-store'
import { discoverXiaScreenBinaries } from '../src/main/xiascreen-discovery'
import { XiaScreenReceiverBridge, parseListUsbOutput } from '../src/main/xiascreen-receiver'
import { StudioProcessManager } from '../src/main/studio-process'

function makeWsEnvelope(type: number, flags: number, bodySize = 32): Uint8Array {
  const out = new Uint8Array(WS_MEDIA_HEADER_BYTES + bodySize)
  out[0] = type
  out[1] = flags
  out.fill(0x5a, WS_MEDIA_HEADER_BYTES)
  return out
}

test('StudioFrameDecoder handles split chunks, overlay RGBA, and external PCM framing', () => {
  const f1 = encodeStudioJson(StudioFrameType.ControlJson, 1, { type: 'probe_capabilities' })
  const f2 = encodeOverlayLayerRgba(2, OverlayLayerId.Camera, 4, 2, new Uint8Array(4 * 2 * 4).fill(0x80))
  const f3 = encodeExternalPcmAudio(3, ExternalAudioSourceId.Mic, 1, 48000, 12345, new Float32Array([0.25, -0.25]))
  // Separate phone-only preview frame shares the same RGBA payload layout as the program preview.
  const previewPayload = new Uint8Array(16 + 2 * 2 * 4)
  const pv = new DataView(previewPayload.buffer)
  pv.setUint16(2, 2, false)
  pv.setUint16(4, 2, false)
  pv.setBigInt64(8, 33333n, false)
  previewPayload.fill(0x66, 16)
  const f4 = encodeStudioFrame(StudioFrameType.PhonePreviewFrame, 0, 4, previewPayload)

  const wire = new Uint8Array(f1.byteLength + f2.byteLength + f3.byteLength + f4.byteLength)
  wire.set(f1, 0)
  wire.set(f2, f1.byteLength)
  wire.set(f3, f1.byteLength + f2.byteLength)
  wire.set(f4, f1.byteLength + f2.byteLength + f3.byteLength)

  const dec = new StudioFrameDecoder()
  const collected = []
  for (let i = 0; i < wire.byteLength; i += 7) {
    const res = dec.feed(wire.subarray(i, Math.min(wire.byteLength, i + 7)))
    assert.equal(res.error, null)
    collected.push(...res.frames)
  }

  assert.equal(collected.length, 4)
  assert.equal(collected[0]!.type, StudioFrameType.ControlJson)
  assert.equal(collected[0]!.seq, 1)
  assert.equal(collected[1]!.type, StudioFrameType.OverlayLayerRgba)
  assert.equal(collected[1]!.payload[0], OverlayLayerId.Camera)
  assert.equal(collected[2]!.type, StudioFrameType.ExternalPcmAudio)
  assert.equal(collected[2]!.payload[0], ExternalAudioSourceId.Mic)
  assert.equal(collected[3]!.type, StudioFrameType.PhonePreviewFrame)
  assert.equal(collected[3]!.seq, 4)
  assert.deepEqual(collected[3]!.payload, previewPayload)
  const sceneDefault = defaultSceneConfig()
  assert.equal(sceneDefault.phone.visible, false)
  assert.equal(sceneDefault.phoneOfflineSlate, false)
})

test('BoundedPhoneEnvelopeQueue enforces bounds, discards dependent deltas until IDR, and keeps audio independent', () => {
  const q = new BoundedPhoneEnvelopeQueue({
    maxVideoPackets: 2,
    maxVideoBytes: 1024,
    maxAgeMs: 200,
    maxAudioPackets: 4
  })

  // Video config + IDR + P-frame fill queue to maxVideoPackets = 2 (config not counted as frame drop)
  assert.equal(q.enqueue(makeWsEnvelope(WS_TYPE_VIDEO, WS_FLAG_CONFIG, 16), 100).requestKeyframe, false)
  assert.equal(q.enqueue(makeWsEnvelope(WS_TYPE_VIDEO, WS_FLAG_KEYFRAME, 64), 100).requestKeyframe, false)
  assert.equal(q.enqueue(makeWsEnvelope(WS_TYPE_VIDEO, 0, 64), 110).requestKeyframe, false)

  // Next delta overflows -> drops delta, requests keyframe, enters awaitingIdr
  assert.equal(q.enqueue(makeWsEnvelope(WS_TYPE_VIDEO, 0, 64), 120).requestKeyframe, true)
  assert.equal(q.awaitingIdr, true)

  // Subsequent dependent deltas are discarded cleanly while audio still enters independently
  assert.equal(q.enqueue(makeWsEnvelope(WS_TYPE_VIDEO, 0, 64), 130).requestKeyframe, false)
  assert.equal(q.enqueue(makeWsEnvelope(WS_TYPE_AUDIO, 0, 40), 135).requestKeyframe, false)
  assert.equal(q.droppedVideoCount, 2)

  // Fresh IDR clears awaitingIdr and evicts stale queued video frames while keeping config & audio
  assert.equal(q.enqueue(makeWsEnvelope(WS_TYPE_VIDEO, WS_FLAG_KEYFRAME, 64), 140).requestKeyframe, false)
  assert.equal(q.awaitingIdr, false)

  const drained: Uint8Array[] = []
  let pkt = q.shift()
  while (pkt) {
    drained.push(pkt)
    pkt = q.shift()
  }
  assert.equal(drained.length, 3) // config + audio + fresh IDR
  assert.equal(drained[0]![1], WS_FLAG_CONFIG)
  assert.equal(drained[1]![0], WS_TYPE_AUDIO)
  assert.equal(drained[2]![1], WS_FLAG_KEYFRAME)

  // Coalesce repeated geometry, video config, and audio config packets (bounded queue size).
  q.reset()
  for (let i = 0; i < 320; i++) {
    q.enqueue(makeWsEnvelope(WS_TYPE_GEOMETRY, 0, 16), 1000 + i)
    q.enqueue(makeWsEnvelope(WS_TYPE_VIDEO, WS_FLAG_CONFIG, 12), 1000 + i)
    q.enqueue(makeWsEnvelope(WS_TYPE_AUDIO, WS_FLAG_CONFIG, 12), 1000 + i)
  }
  assert.equal(q.size, 3)

  // Stale keyframe eviction must also purge dependent non-stale deltas and signal requestKeyframe=true.
  const q2 = new BoundedPhoneEnvelopeQueue({
    maxVideoBytes: 256,
    maxVideoPackets: 8,
    maxAgeMs: 250,
    maxAudioPackets: 8
  })
  const now = 10_000
  q2.enqueue(makeWsEnvelope(WS_TYPE_VIDEO, WS_FLAG_KEYFRAME, 24), now - 350)
  q2.enqueue(makeWsEnvelope(WS_TYPE_VIDEO, 0, 24), now - 245)
  const staleRes = q2.enqueue(makeWsEnvelope(WS_TYPE_VIDEO, 0, 24), now)
  assert.equal(staleRes.requestKeyframe, true)
  assert.equal(q2.shift(), null)

  // Oversized single keyframe (> maxVideoBytes) must be rejected instead of breaching byte cap.
  q2.reset()
  const bigRes = q2.enqueue(makeWsEnvelope(WS_TYPE_VIDEO, WS_FLAG_KEYFRAME, 2048), now)
  assert.equal(bigRes.requestKeyframe, true)
  assert.equal(q2.size, 0)
})

test('validateBroadcastUrl and redactSecrets enforce RTMPS security and strip stream keys', () => {
  assert.equal(validateBroadcastUrl('rtmp://live.example.com/app', 'secret123', false).ok, false)
  assert.equal(validateBroadcastUrl('rtmp://127.0.0.1:1935/live', 'secret123', false).ok, false)

  const loopbackOk = validateBroadcastUrl('rtmp://127.0.0.1:1935/live', 'secret123', true)
  assert.equal(loopbackOk.ok, true)
  if (loopbackOk.ok) {
    assert.equal(loopbackOk.redactedUrl, 'rtmp://127.0.0.1:1935/<redacted>')
  }

  const rtmpsOk = validateBroadcastUrl('rtmps://a.rtmp.youtube.com/live2', 'yt-key-9999', false)
  assert.equal(rtmpsOk.ok, true)
  if (rtmpsOk.ok) {
    assert.equal(rtmpsOk.redactedUrl, 'rtmps://a.rtmp.youtube.com/<redacted>')
  }

  assert.equal(validateBroadcastUrl('rtmps://user:pass@ingest.example.com/app', 'secret', false).ok, false)

  const cleaned = redactSecrets('connect failed rtmps://ingest.test/live/mySecret9876 (token mySecret9876)', ['mySecret9876'])
  assert.equal(cleaned.includes('mySecret9876'), false)
  assert.equal(cleaned.includes('<redacted>'), true)
})

test('BroadcastSecretStore uses OS encryption only and never writes cleartext to disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xiascreen-sec-'))
  try {
    const filePath = join(dir, 'broadcast-secret.json')

    // 1. When OS encryption is UNAVAILABLE -> zero disk writes, memory-only session
    const unavailableCrypto: EncryptionBackend = {
      isEncryptionAvailable: () => false,
      encryptString: () => {
        throw new Error('must not encrypt when unavailable')
      },
      decryptString: () => {
        throw new Error('must not decrypt when unavailable')
      }
    }
    const memStore = new BroadcastSecretStore(filePath, unavailableCrypto)
    const saveRes = memStore.saveEncrypted('rtmps://a.rtmp.youtube.com/live2', 'super-secret-stream-key')
    assert.equal(saveRes.saved, false)
    assert.equal(existsSync(filePath), false)
    assert.equal(memStore.resolveForBroadcast('', '').key, 'super-secret-stream-key')
    memStore.clearSession()
    assert.equal(memStore.resolveForBroadcast('', '').key, '')

    // 1b. Linux safeStorage basic_text backend must count as encryption unavailable -> zero disk writes!
    const basicTextCrypto: EncryptionBackend = {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'basic_text',
      encryptString: () => {
        throw new Error('must not encrypt under basic_text backend')
      },
      decryptString: () => {
        throw new Error('must not decrypt under basic_text backend')
      }
    }
    const linuxFallbackStore = new BroadcastSecretStore(filePath, basicTextCrypto)
    assert.equal(linuxFallbackStore.status().encryptionAvailable, false)
    const btRes = linuxFallbackStore.saveEncrypted('rtmps://a.rtmp.youtube.com/live2', 'linux-key')
    assert.equal(btRes.saved, false)
    assert.equal(existsSync(filePath), false)

    // 2. When real OS encryption IS available -> V2 encrypted bundle (no cleartext URL path or key on disk!)
    const fakeCrypto: EncryptionBackend = {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: (pt) => Buffer.from(pt.split('').reverse().join(''), 'utf8'),
      decryptString: (ct) => ct.toString('utf8').split('').reverse().join('')
    }
    const urlA = 'rtmps://fixture.invalid/live/private-path'
    const urlB = 'rtmps://example.invalid/live'
    const encStore = new BroadcastSecretStore(filePath, fakeCrypto)
    const encRes = encStore.saveEncrypted(urlA, 'super-secret-stream-key')
    assert.equal(encRes.saved, true)
    assert.equal(existsSync(filePath), true)
    const onDisk = readFileSync(filePath, 'utf8')
    assert.equal(onDisk.includes('super-secret-stream-key'), false)
    assert.equal(onDisk.includes('private-path'), false)

    // Session key is strictly bound to exact destination URL (different server with blank key -> empty!).
    assert.equal(encStore.resolveForBroadcast(urlB, '').key, '')
    assert.equal(encStore.resolveForBroadcast(urlA, '').key, 'super-secret-stream-key')

    // Saved key is also strictly bound to exact destination URL after clearSession() / reload.
    encStore.clearSession()
    assert.equal(encStore.resolveForBroadcast(urlB, '').key, '')
    assert.equal(encStore.resolveForBroadcast(urlA, '').key, 'super-secret-stream-key')

    const reloaded = new BroadcastSecretStore(filePath, fakeCrypto)
    assert.equal(reloaded.status().hasSavedKey, true)
    assert.equal(reloaded.resolveForBroadcast(urlB, '').key, '')
    assert.equal(reloaded.resolveForBroadcast(urlA, '').key, 'super-secret-stream-key')
    reloaded.forgetSaved()
    assert.equal(existsSync(filePath), false)
    assert.equal(reloaded.resolveForBroadcast(urlA, '').key, '')

    // Legacy V1 cleartext-URL format on disk is ignored safely.
    writeFileSync(filePath, JSON.stringify({ version: 1, url: urlA, encryptedKeyBase64: 'AAAA' }))
    const legacyCheck = new BroadcastSecretStore(filePath, fakeCrypto)
    assert.equal(legacyCheck.status().hasSavedKey, false)
    assert.equal(legacyCheck.resolveForBroadcast(urlA, '').key, '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('discoverXiaScreenBinaries and parseListUsbOutput handle priority and safe bus:addr entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xiascreen-disc-'))
  try {
    const appRoot = join(dir, 'stream-template')
    const buildDir = join(dir, 'build', 'linux-release', 'pc-bridge')
    mkdirSync(appRoot, { recursive: true })
    mkdirSync(buildDir, { recursive: true })
    const fakeRecv = join(buildDir, process.platform === 'win32' ? 'xiascreen.exe' : 'xiascreen')
    const fakeStudio = join(buildDir, process.platform === 'win32' ? 'xiascreen-studio.exe' : 'xiascreen-studio')
    writeFileSync(fakeRecv, '')
    writeFileSync(fakeStudio, '')

    const found = discoverXiaScreenBinaries({ appRoot, env: {} })
    assert.equal(found.receiverBin, fakeRecv)
    assert.equal(found.studioBin, fakeStudio)

    const parsed = parseListUsbOutput(
      'USB devices (safe descriptor-only scan):\n' +
        '  001:004  18d1:4ee7  Google Pixel 8\n' +
        '  003:012  2717:ff48  Xiaomi Phone\n'
    )
    assert.equal(parsed.length, 2)
    assert.equal(parsed[0]!.target, '001:004')
    assert.equal(parsed[1]!.target, '003:012')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('index.html marks stream key and RTMPS fields non-persistent', () => {
  const html = readFileSync(resolve('src/renderer/index.html'), 'utf8')
  assert.match(html, /id="studio-rtmp-url"[\s\S]*?data-no-persist/)
  assert.match(html, /id="studio-stream-key"[\s\S]*?data-no-persist/)
  assert.match(html, /type="password"[\s\S]*?id="studio-stream-key"/)
  assert.match(html, /data-no-persist-scope/)
})

/** Splits the side menu markup into its panels: menu id -> panel HTML. */
function readMenuPanels(html: string): Map<string, string> {
  const panels = new Map<string, string>()
  for (const m of html.matchAll(/<section id="panel-([a-z]+)" class="menu-panel"[\s\S]*?<\/section>/g)) {
    panels.set(m[1], m[0])
  }
  return panels
}

test('side menu gives every item exactly one closed panel', () => {
  const html = readFileSync(resolve('src/renderer/index.html'), 'utf8')
  const items = [...html.matchAll(/data-menu="([a-z]+)" aria-controls="panel-([a-z]+)"/g)]
  assert.ok(items.length > 0)
  for (const [, id, target] of items) assert.equal(target, id)
  const panels = readMenuPanels(html)
  assert.deepEqual([...panels.keys()].sort(), items.map((m) => m[1]).sort())
  for (const panel of panels.values()) assert.match(panel, /^<section [^>]*\bhidden>/)
})

test('all Android connection controls live in the Android menu and pairing details start closed', () => {
  const html = readFileSync(resolve('src/renderer/index.html'), 'utf8')
  const android = readMenuPanels(html).get('android') ?? ''
  const phoneIds = [...html.matchAll(/\bid="((?:btn-phone|btn-pair|btn-studio-usb|studio-pair|studio-usb|studio-phone)-[a-z-]+)"/g)]
  assert.ok(phoneIds.length >= 16)
  for (const [, id] of phoneIds) assert.ok(android.includes(`id="${id}"`), `#${id} must be in the Android menu`)
  // The one-time QR must not be on screen until the user asks for it...
  assert.match(android, /<details class="subsection">\s*<summary>Pair a new phone<\/summary>[\s\S]*?id="studio-pair-qr"/)
  // ...but a phone waiting for approval must be visible without opening it.
  assert.ok(android.indexOf('id="studio-pair-pending"') < android.indexOf('<details'))
})

test('index.html has every element the renderer looks up, once', () => {
  const html = readFileSync(resolve('src/renderer/index.html'), 'utf8')
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1])
  assert.equal(new Set(ids).size, ids.length, 'duplicate element id')
  for (const file of ['main.ts', 'studio-client.ts', 'side-menu.ts']) {
    const source = readFileSync(resolve('src/renderer/src', file), 'utf8')
    for (const [, id] of source.matchAll(/\$(?:<\w+>)?\('([\w-]+)'\)/g)) {
      assert.ok(ids.includes(id), `${file} needs #${id}`)
    }
  }
})

test('XiaScreenReceiverBridge connects over loopback HTTP + WS without Origin header and forwards compressed envelopes', async () => {
  let sawOriginHeader: string | undefined
  let approvedId = ''

  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, appId: 'works.dreamteam.xiascreen', mode: 'direct' }))
      return
    }
    if (req.url === '/api/pair/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          pcName: 'LoopbackTestPC',
          shortFingerprint: 'ABCD-1234',
          certSha256: 'deadbeef',
          invitation: { host: '127.0.0.1', port: 27189, token: 'tok123', remainingSeconds: 90, qrDataUri: '' },
          pending: [{ requestId: 'req-1', deviceId: 'dev-1', deviceName: 'TestPhone', verifyCode: '123456', remember: false, remainingSeconds: 45 }],
          devices: []
        })
      )
      return
    }
    if (req.url?.startsWith('/api/pair/approve')) {
      approvedId = new URL(req.url, 'http://127.0.0.1').searchParams.get('id') ?? ''
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"ok":true}')
      return
    }
    res.writeHead(404)
    res.end()
  })

  const wss = new WebSocketServer({ server, path: '/ws' })
  wss.on('connection', (socket, req) => {
    sawOriginHeader = req.headers.origin
    socket.send(JSON.stringify({ type: 'status', state: 'streaming', deviceName: 'TestPhone', transport: 'wifi' }))
    socket.send(Buffer.from(makeWsEnvelope(WS_TYPE_VIDEO, WS_FLAG_KEYFRAME, 64)))
  })

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const addr = server.address()
  assert(addr && typeof addr === 'object')

  const envelopes: Uint8Array[] = []
  const states: string[] = []
  const bridge = new XiaScreenReceiverBridge(
    null,
    false,
    {
      onStatus: () => {},
      onPhoneEnvelope: (env) => envelopes.push(env),
      onPhoneStateChanged: (st) => states.push(st)
    },
    addr.port
  )

  try {
    await bridge.start()
    const deadline = Date.now() + 3000
    while (envelopes.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(sawOriginHeader, undefined)
    assert.equal(envelopes.length >= 1, true)
    assert.equal(states.includes('streaming'), true)

    const pair = await bridge.fetchPairingState()
    assert.equal(pair.available, true)
    assert.equal(pair.pcName, 'LoopbackTestPC')
    assert.equal(pair.pending.length, 1)
    assert.equal(pair.pending[0]!.verifyCode, '123456')

    await bridge.pairAction('approve', 'req-1')
    assert.equal(approvedId, 'req-1')
  } finally {
    bridge.stop()
    wss.close()
    await new Promise<void>((r) => server.close(() => r()))
  }
})

test('StudioProcessManager communicates with native C++20 xiascreen-studio over private stdio pipes', async (t) => {
  const { studioBin } = discoverXiaScreenBinaries({ appRoot: resolve('.'), env: process.env })
  if (!studioBin) {
    t.skip('xiascreen-studio binary not built yet')
    return
  }

  let gotCaps = false
  let gotStats = false
  let gotPreview = false

  const proc = new StudioProcessManager(studioBin, {
    onCapabilities: (caps) => {
      assert.equal(typeof caps.compositorBackend, 'string')
      assert.equal(Array.isArray(caps.videoEncoders), true)
      gotCaps = true
    },
    onStats: (st) => {
      assert.equal(st.programWidth > 0, true)
      gotStats = true
    },
    onPreviewFrame: (frame) => {
      assert.equal(frame.width > 0 && frame.height > 0, true)
      gotPreview = true
      proc.ackPreview(frame.seq)
    },
    onMonitorAudio: () => {},
    onLayerAck: () => {},
    onBroadcastEvent: () => {},
    onRequestPhoneKeyframe: () => {},
    onProcessState: () => {}
  })

  try {
    assert.equal(proc.start(), true)
    proc.configureProgram({
      width: 640,
      height: 360,
      fps: 30,
      previewWidth: 320,
      previewHeight: 180,
      previewFps: 15,
      previewEnabled: true
    })
    proc.setScene(defaultSceneConfig())
    proc.setMixer(defaultMixerConfig())
    proc.sendPhoneState('disconnected', 'wifi')

    const deadline = Date.now() + 4000
    while ((!gotCaps || !gotStats || !gotPreview) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30))
    }
    assert.equal(gotCaps, true, 'expected capabilities JSON from xiascreen-studio')
    assert.equal(gotStats, true, 'expected stats JSON from xiascreen-studio')
    assert.equal(gotPreview, true, 'expected preview RGBA frame from xiascreen-studio')
  } finally {
    proc.stop()
    // Give helper a brief moment to flush clean shutdown.
    await new Promise((r) => setTimeout(r, 150))
  }
})

test('Native xiascreen-studio rejects remote unencrypted rtmp:// and never leaks streamKey in events', async (t) => {
  const { studioBin } = discoverXiaScreenBinaries({ appRoot: resolve('.'), env: process.env })
  if (!studioBin) {
    t.skip('xiascreen-studio binary not built yet')
    return
  }

  const secretKey = 'DO-NOT-LEAK-KEY-98765'
  const events: Array<{ state: string; message: string }> = []
  let leaked = false

  const proc = new StudioProcessManager(studioBin, {
    onCapabilities: () => {},
    onStats: (st) => {
      if (JSON.stringify(st).includes(secretKey)) leaked = true
    },
    onPreviewFrame: (f) => proc.ackPreview(f.seq),
    onMonitorAudio: () => {},
    onLayerAck: () => {},
    onBroadcastEvent: (state, message) => {
      if (message.includes(secretKey)) leaked = true
      events.push({ state, message })
    },
    onRequestPhoneKeyframe: () => {},
    onProcessState: () => {}
  })

  try {
    assert.equal(proc.start(), true)
    proc.startBroadcast({
      url: 'rtmp://ingest.example.com/live',
      streamKey: secretKey,
      allowLoopbackRtmp: false,
      videoBitrateKbps: 2500,
      audioBitrateKbps: 128
    })

    const deadline = Date.now() + 3000
    while (!events.some((e) => e.state === 'error') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(events.some((e) => e.state === 'error'), true)
    assert.equal(leaked, false)
  } finally {
    proc.stop()
    await new Promise((r) => setTimeout(r, 150))
  }
})

test('Native xiascreen-studio --compositor gpu stays on probed GPU backend across real preview frames', async (t) => {
  const { studioBin } = discoverXiaScreenBinaries({ appRoot: resolve('.'), env: process.env })
  if (!studioBin) {
    t.skip('xiascreen-studio binary not built yet')
    return
  }

  const probeOut = execFileSync(studioBin, ['--compositor', 'gpu', '--probe'], {
    encoding: 'utf8',
    timeout: 5000
  })
  const probe = JSON.parse(probeOut.trim()) as { compositorBackend?: string }
  assert.equal(typeof probe.compositorBackend, 'string')

  const child = spawn(studioBin, ['--compositor', 'gpu', '--hwdec', 'software'], {
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const dec = new StudioFrameDecoder()
  let previewFrames = 0
  let statsBackendAfterPreview = ''

  child.stdout?.on('data', (chunk: Buffer) => {
    const res = dec.feed(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
    for (const f of res.frames) {
      if (f.type === StudioFrameType.PreviewFrame) {
        previewFrames++
        const ack = encodeStudioJson(StudioFrameType.ControlJson, previewFrames + 10, {
          type: 'preview_ack',
          seq: f.seq
        })
        child.stdin?.write(Buffer.from(ack))
      } else if (f.type === StudioFrameType.StatusJson && previewFrames >= 2) {
        const obj = JSON.parse(Buffer.from(f.payload).toString('utf8')) as {
          type?: string
          compositorBackend?: string
        }
        if (obj.type === 'stats' && obj.compositorBackend) {
          statsBackendAfterPreview = obj.compositorBackend
        }
      }
    }
  })

  try {
    const cfg = encodeStudioJson(StudioFrameType.ControlJson, 1, {
      type: 'configure_program',
      width: 320,
      height: 180,
      fps: 30,
      previewWidth: 160,
      previewHeight: 90,
      previewFps: 20,
      previewEnabled: true
    })
    child.stdin?.write(Buffer.from(cfg))

    const deadline = Date.now() + 4000
    while ((previewFrames < 3 || !statsBackendAfterPreview) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(previewFrames >= 3, true, 'expected >= 3 preview frames')
    assert.equal(
      statsBackendAfterPreview,
      probe.compositorBackend,
      `expected runtime compositorBackend (${statsBackendAfterPreview}) to match --probe (${probe.compositorBackend})`
    )
  } finally {
    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        res({ code: child.exitCode, signal: child.signalCode })
      } else {
        child.once('exit', (code, signal) => res({ code, signal }))
      }
    })
    child.stdin?.end()
    const exited = await exitPromise
    assert.equal(exited.signal, null, `expected clean EOF exit without signal, got ${exited.signal}`)
    assert.equal(exited.code, 0)
  }
})

test('Native xiascreen-studio exits cleanly without std::terminate when stdout pipe breaks', async (t) => {
  const { studioBin } = discoverXiaScreenBinaries({ appRoot: resolve('.'), env: process.env })
  if (!studioBin) {
    t.skip('xiascreen-studio binary not built yet')
    return
  }

  const child = spawn(studioBin, ['--compositor', 'cpu', '--hwdec', 'software'], {
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const dec = new StudioFrameDecoder()
  let gotPreview = false

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => {
    child.once('exit', (code, signal) => res({ code, signal }))
  })

  child.stdout?.on('data', (chunk: Buffer) => {
    const res = dec.feed(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
    for (const f of res.frames) {
      if (f.type === StudioFrameType.PreviewFrame) {
        gotPreview = true
      }
    }
  })

  const cfg = encodeStudioJson(StudioFrameType.ControlJson, 1, {
    type: 'configure_program',
    width: 320,
    height: 180,
    fps: 30,
    previewWidth: 160,
    previewHeight: 90,
    previewFps: 30,
    previewEnabled: true
  })
  child.stdin?.write(Buffer.from(cfg))

  const deadline = Date.now() + 3000
  while (!gotPreview && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.equal(gotPreview, true, 'expected preview output before breaking stdout')

  // Break stdout pipe abruptly while frames are flowing — StdoutFrameWriter must still join cleanly (no SIGABRT!).
  child.stdout?.destroy()
  // Also close stdin shortly after so if stdout wasn't written yet, process still exits cleanly.
  setTimeout(() => child.stdin?.end(), 150)

  const exited = await Promise.race([
    exitPromise,
    new Promise<null>((r) => setTimeout(() => r(null), 3000))
  ])
  if (exited === null) {
    child.kill('SIGKILL')
    assert.fail('xiascreen-studio did not exit promptly after broken stdout')
  }
  assert.equal(exited.signal, null, `expected clean exit (no SIGABRT/std::terminate), got signal ${exited.signal}`)
  assert.equal(exited.code, 0)
})

test('StudioProcessManager gates stdin backpressure via drain, prioritizes controls, and handles stdin errors', async () => {
  const receivedFrames: Array<{ type: number; seq: number }> = []
  const dec = new StudioFrameDecoder()
  const pendingWrites: Array<() => void> = []
  let drainCount = 0
  const processStates: Array<{ running: boolean; detail: string }> = []

  const slowStdin = new Writable({
    highWaterMark: 32,
    write(chunk: Buffer, _enc, cb) {
      const res = dec.feed(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
      for (const f of res.frames) {
        receivedFrames.push({ type: f.type, seq: f.seq })
      }
      // Defer completion so stdin.write() returns false (backpressure) until manually released.
      pendingWrites.push(cb)
    }
  })

  const proc = new StudioProcessManager(null, {
    onCapabilities: () => {},
    onStats: () => {},
    onPreviewFrame: () => {},
    onMonitorAudio: () => {},
    onLayerAck: () => {},
    onBroadcastEvent: () => {},
    onRequestPhoneKeyframe: () => {},
    onProcessState: (running, detail) => processStates.push({ running, detail }),
    onStdinDrain: () => {
      drainCount++
    }
  })
  proc.attachStdinForTest(slowStdin)

  // First phone envelope exceeds highWaterMark (32): write() accepts it and returns false -> backpressured!
  assert.equal(proc.canWriteMedia(), true)
  assert.equal(proc.sendPhoneEnvelope(makeWsEnvelope(WS_TYPE_VIDEO, WS_FLAG_KEYFRAME, 48)), true)
  assert.equal(proc.isBackpressured, true)
  assert.equal(proc.canWriteMedia(), false)

  // Subsequent media writes are refused (not buffered unboundedly into stdin) until 'drain' fires.
  assert.equal(proc.sendPhoneEnvelope(makeWsEnvelope(WS_TYPE_VIDEO, 0, 48)), false)

  // Control commands sent during backpressure queue at higher priority than paused media.
  assert.equal(proc.sendPhoneState('streaming', 'wifi'), true)
  assert.equal(proc.pendingControlCount, 1)

  // Release the stalled write -> 'drain' flushes control FIRST, then fires onStdinDrain so media can resume.
  while (pendingWrites.length > 0) {
    pendingWrites.shift()!()
  }
  await new Promise((r) => setImmediate(r))
  while (pendingWrites.length > 0) {
    pendingWrites.shift()!()
  }
  await new Promise((r) => setImmediate(r))

  assert.equal(proc.isBackpressured, false)
  assert.equal(proc.pendingControlCount, 0)
  assert.equal(drainCount >= 1, true)
  assert.equal(proc.canWriteMedia(), true)
  assert.equal(receivedFrames.length, 2)
  assert.equal(receivedFrames[0]!.type, StudioFrameType.PhoneWsEnvelope)
  assert.equal(receivedFrames[1]!.type, StudioFrameType.ControlJson)

  // Emitting an EPIPE error on stdin must be handled cleanly without crashing.
  slowStdin.emit('error', new Error('write EPIPE'))
  assert.equal(processStates.some((s) => !s.running && s.detail.includes('EPIPE')), true)
})

test('sanitizeDiagnosticLine strips QR art and redacts stream keys, RTMP URLs, and pairing tokens', () => {
  assert.equal(sanitizeDiagnosticLine('  ████████████████  '), '')
  const line = sanitizeDiagnosticLine(
    'pair xiascreen://pair?token=ONE_TIME_TOK99 err rtmps://ingest.test/live/SECRET_KEY_777 {"streamKey":"SECRET_KEY_777"}',
    ['SECRET_KEY_777']
  )
  assert.equal(line.includes('ONE_TIME_TOK99'), false)
  assert.equal(line.includes('SECRET_KEY_777'), false)
  assert.equal(line.includes('xiascreen://<redacted>'), true)
  assert.equal(line.includes('rtmps://ingest.test/<redacted>'), true)
})

test('XiaScreenReceiverBridge refuses to attach to non-direct (adb) health endpoint and gates WS drain on backpressure', async () => {
  // 1. Health endpoint reporting mode="adb" must NOT be attached to as direct receiver.
  const adbServer = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, appId: 'works.dreamteam.xiascreen', mode: 'adb' }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((r) => adbServer.listen(0, '127.0.0.1', r))
  const adbAddr = adbServer.address()
  assert(adbAddr && typeof adbAddr === 'object')

  const adbBridge = new XiaScreenReceiverBridge(
    null,
    false,
    {
      onStatus: () => {},
      onPhoneEnvelope: () => true,
      onPhoneStateChanged: () => {}
    },
    adbAddr.port
  )
  try {
    await adbBridge.start()
    assert.equal(adbBridge.currentStatus.state, 'unavailable')
  } finally {
    adbBridge.stop()
    await new Promise<void>((r) => adbServer.close(() => r()))
  }

  // 2. Direct receiver pauses WS draining when downstream reports backpressure and resumes cleanly on notifyDrain().
  const directServer = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, appId: 'works.dreamteam.xiascreen', mode: 'direct' }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  const wss = new WebSocketServer({ server: directServer, path: '/ws' })
  wss.on('connection', (socket) => {
    socket.send(Buffer.from(makeWsEnvelope(WS_TYPE_VIDEO, WS_FLAG_KEYFRAME, 32)))
    socket.send(Buffer.from(makeWsEnvelope(WS_TYPE_VIDEO, 0, 32)))
    socket.send(Buffer.from(makeWsEnvelope(WS_TYPE_VIDEO, 0, 32)))
  })
  await new Promise<void>((r) => directServer.listen(0, '127.0.0.1', r))
  const directAddr = directServer.address()
  assert(directAddr && typeof directAddr === 'object')

  let ready = true
  const delivered: Uint8Array[] = []
  const directBridge = new XiaScreenReceiverBridge(
    null,
    false,
    {
      onStatus: () => {},
      canAcceptPhoneEnvelope: () => ready,
      onPhoneEnvelope: (env) => {
        if (!ready) return false
        delivered.push(env)
        // Simulate stdin.write() returning false on the very first envelope: accept it, then backpressure!
        ready = false
        return true
      },
      onPhoneStateChanged: () => {}
    },
    directAddr.port
  )

  try {
    await directBridge.start()
    const deadline = Date.now() + 3000
    while ((delivered.length < 1 || directBridge.queuedEnvelopeCount < 2) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(delivered.length, 1, 'must pause after first backpressured write')
    assert.equal(directBridge.queuedEnvelopeCount, 2, 'remaining envelopes must stay in bounded queue')

    // Drain resumes cleanly when downstream signals ready.
    ready = true
    directBridge.notifyDrain()
    assert.equal(delivered.length, 2)
    assert.equal(directBridge.queuedEnvelopeCount, 1)
    ready = true
    directBridge.notifyDrain()
    assert.equal(delivered.length, 3)
    assert.equal(directBridge.queuedEnvelopeCount, 0)
  } finally {
    directBridge.stop()
    wss.close()
    await new Promise<void>((r) => directServer.close(() => r()))
  }
})

test('StudioProcessManager avoids pre-subscribe preview deadlock, recovers via reattachPreview, and prioritizes Stop under overlay load', async (t) => {
  const { studioBin } = discoverXiaScreenBinaries({ appRoot: resolve('.'), env: process.env })
  if (!studioBin) {
    t.skip('xiascreen-studio binary not built yet')
    return
  }

  let previews = 0
  let autoAck = false
  let lastBroadcastState = 'idle'
  const proc = new StudioProcessManager(studioBin, {
    onCapabilities: () => {},
    onStats: () => {},
    onPreviewFrame: (f) => {
      previews++
      if (autoAck) {
        proc.ackPreview(f.seq)
      }
    },
    onMonitorAudio: () => {},
    onLayerAck: () => {},
    onBroadcastEvent: (st) => {
      lastBroadcastState = st
    },
    onRequestPhoneKeyframe: () => {},
    onProcessState: () => {}
  })

  try {
    assert.equal(proc.start(), true)

    // 1. Before configureProgram/reattachPreview, ZERO previews emit -> cannot exhaust ACK window before renderer subscribes!
    await new Promise((r) => setTimeout(r, 220))
    assert.equal(previews, 0, 'must not emit preview frames before renderer subscribes/configures')

    // 2. Enable preview without ACKing frame #1 (simulates lost ACK during reload), then reattachPreview() recovers cleanly!
    proc.configureProgram({
      width: 640,
      height: 360,
      fps: 30,
      previewWidth: 320,
      previewHeight: 180,
      previewFps: 25,
      previewEnabled: true
    })
    const wait1 = Date.now() + 2000
    while (previews < 1 && Date.now() < wait1) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(previews, 1)
    await new Promise((r) => setTimeout(r, 140))
    assert.equal(previews, 1, 'strict 1-in-flight preview pauses when un-ACKed')

    autoAck = true
    proc.pausePreview()
    proc.reattachPreview(true)
    const wait3 = Date.now() + 2500
    while (previews < 3 && Date.now() < wait3) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(previews >= 3, true, 'reattachPreview must resume live preview frames immediately')

    // 3. Under heavy camera overlay load, stopBroadcast() immediately pauses media writes and completes promptly.
    const camRgba = new Uint8Array(320 * 180 * 4).fill(0xaa)
    for (let i = 0; i < 6; i++) {
      proc.sendOverlayRgba(OverlayLayerId.Camera, 320, 180, camRgba)
    }
    const stopT0 = Date.now()
    assert.equal(proc.stopBroadcast(), true)
    assert.equal(proc.canWriteMedia(), false, 'stopBroadcast must pause bulk media immediately')
    // Wait for idle/fallback recovery (here broadcast wasn't live, so safety fallback or immediate event keeps it responsive).
    assert.equal(Date.now() - stopT0 < 1000, true)
    assert.equal(lastBroadcastState, 'idle')
  } finally {
    proc.stop()
    await new Promise((r) => setTimeout(r, 150))
  }
})

test('Phone listener controls check without restarting, disconnect media and accept a fresh connection', async () => {
  let listening = true
  let active = true
  let mode = 'direct'
  const posts: string[] = []
  const states: string[] = []
  const server = http.createServer((req, res) => {
    if (req.method === 'POST') {
      posts.push(req.url!)
      listening = req.url !== '/api/pair/disconnect'
      active = false
    }
    res.end(JSON.stringify({
      ok: true, appId: 'works.dreamteam.xiascreen', mode, listening,
      state: active ? 'streaming' : 'idle', deviceName: active ? 'Test phone' : '',
      directTlsPort: listening ? 18766 : 0
    }))
  })
  const wss = new WebSocketServer({ server, path: '/ws' })
  wss.on('connection', socket => {
    socket.send(JSON.stringify({ type: 'status', state: 'streaming', listening: true, deviceName: 'Test phone' }))
    socket.send(Buffer.from(makeWsEnvelope(WS_TYPE_VIDEO, WS_FLAG_KEYFRAME)))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert(addr && typeof addr === 'object')
  const bridge = new XiaScreenReceiverBridge(null, false, {
    onStatus: status => states.push(status.state),
    canAcceptPhoneEnvelope: () => false,
    onPhoneEnvelope: () => false,
    onPhoneStateChanged: () => {}
  }, addr.port)
  try {
    await bridge.start()
    const deadline = Date.now() + 3000
    while (!bridge.queuedEnvelopeCount && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
    assert.equal(bridge.queuedEnvelopeCount, 1)
    await bridge.listenerAction('check')
    assert.equal(states.includes('checking'), true)
    assert.equal(bridge.currentStatus.state, 'live')
    assert.equal(bridge.queuedEnvelopeCount, 1)
    // A transient check failure while the WS stream is live must keep the stream/queue and allow retry.
    mode = 'adb'
    await bridge.listenerAction('check')
    assert.equal(bridge.currentStatus.state, 'live')
    assert.equal(bridge.currentStatus.deviceName, 'Test phone')
    assert.equal(bridge.queuedEnvelopeCount, 1)
    assert.match(bridge.currentStatus.message, /unavailable/i)
    mode = 'direct'
    await bridge.listenerAction('check')
    assert.equal(bridge.currentStatus.state, 'live')
    assert.equal(bridge.queuedEnvelopeCount, 1)
    await bridge.listenerAction('disconnect')
    assert.equal(bridge.currentStatus.state, 'disconnected')
    assert.equal(bridge.currentStatus.deviceName, '')
    assert.equal(bridge.queuedEnvelopeCount, 0)
    await bridge.listenerAction('check')
    assert.equal(bridge.currentStatus.state, 'disconnected')
    await bridge.listenerAction('connect')
    assert.equal(bridge.currentStatus.state, 'waiting')
    await bridge.listenerAction('reconnect')
    assert.equal(bridge.currentStatus.state, 'waiting')
    assert.equal(wss.clients.size, 1)
    mode = 'adb'
    await bridge.listenerAction('disconnect')
    assert.equal(bridge.currentStatus.state, 'error')
    assert.deepEqual(posts, ['/api/pair/disconnect', '/api/pair/connect', '/api/pair/reconnect'])
  } finally {
    bridge.stop()
    wss.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
