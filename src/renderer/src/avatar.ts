import { CubismFramework, LogLevel, Option } from '@framework/live2dcubismframework'
import { CubismDefaultParameterId } from '@framework/cubismdefaultparameterid'
import { CubismModelSettingJson } from '@framework/cubismmodelsettingjson'
import { CubismBreath, BreathParameterData } from '@framework/effect/cubismbreath'
import { CubismEyeBlink } from '@framework/effect/cubismeyeblink'
import { CubismPose } from '@framework/effect/cubismpose'
import { CubismIdHandle } from '@framework/id/cubismid'
import { ICubismModelSetting } from '@framework/icubismmodelsetting'
import { CubismUserModel } from '@framework/model/cubismusermodel'
import { CubismMotionManager } from '@framework/motion/cubismmotionmanager'
import { CubismMotion } from '@framework/motion/cubismmotion'
import { CubismPhysics } from '@framework/physics/cubismphysics'
import { CubismMatrix44 } from '@framework/math/cubismmatrix44'
import { CubismWebGLOffscreenManager } from '@framework/rendering/cubismoffscreenmanager'
import type { Emotion } from '@shared/chat'

export interface AvatarHandle {
  /** Sets the lip-sync parameters, 0 (closed) .. 1 (open). */
  setMouth(v: number): void
  /** Plays a named motion group (Idle, Tap, Flick, ...). */
  playMotion(group: string, priority?: number): void
  /** Sets the facial expression driven by the reply's `[emotion]` tag. */
  setExpression(emotion: Emotion): void
  /** Resizes the renderer to the current container size. */
  resize(): void
  /** Intrinsic Live2D model canvas width/height from the asset (moc3 canvasinfo). */
  getAssetSize(): { width: number; height: number }
  destroy(): void
}

export interface AvatarOptions {
  /** Path to the model3.json (served via app://). */
  url: string
}

const MODEL_URL = 'app://resources/live2d/hiyori_pro/hiyori_pro_t11.model3.json'
const SHADER_PATH = 'app://resources/cubism/shaders/'

const PriorityIdle = 1
const PriorityForce = 3

/**
 * Emotion -> face parameter deltas. Applied every frame at partial weight so
 * the emotion reads through the idle motion instead of being overridden by it.
 * Parameter ranges follow Hiyori's cdi3 (smile/cheek/eyes 0..1, brows/mouth
 * -1..1).
 */
const EXPRESSIONS: Record<Emotion, Record<string, number>> = {
  neutral: {},
  happy: {
    ParamEyeLSmile: 0.9,
    ParamEyeRSmile: 0.9,
    ParamMouthForm: 0.6,
    ParamCheek: 0.6,
    ParamEyeLOpen: 0.7,
    ParamEyeROpen: 0.7
  },
  excited: {
    ParamEyeLOpen: 1,
    ParamEyeROpen: 1,
    ParamEyeLSmile: 0.8,
    ParamEyeRSmile: 0.8,
    ParamMouthForm: 0.4,
    ParamMouthOpenY: 0.4,
    ParamCheek: 0.7
  },
  sad: {
    ParamBrowLY: -0.6,
    ParamBrowRY: -0.6,
    ParamMouthForm: -0.5,
    ParamEyeLOpen: 0.6,
    ParamEyeROpen: 0.6
  },
  angry: {
    ParamBrowLY: -0.4,
    ParamBrowRY: -0.4,
    ParamBrowLAngle: 0.6,
    ParamBrowRAngle: 0.6,
    ParamMouthForm: -0.5,
    ParamEyeLOpen: 0.8,
    ParamEyeROpen: 0.8
  },
  surprised: {
    ParamEyeLOpen: 1,
    ParamEyeROpen: 1,
    ParamBrowLY: 1,
    ParamBrowRY: 1,
    ParamMouthForm: 0.8,
    ParamMouthOpenY: 0.6
  },
  laughing: {
    ParamEyeLSmile: 1,
    ParamEyeRSmile: 1,
    ParamMouthForm: 0.9,
    ParamMouthOpenY: 0.4,
    ParamCheek: 0.8,
    ParamEyeLOpen: 0.4,
    ParamEyeROpen: 0.4
  }
}

/**
 * Live2D (Cubism SDK for Web) model driven through the official
 * CubismWebFramework. Renders itself into a WebGL canvas; exposes
 * mouth/parameter control for lip-sync and motion playback.
 */
class AvatarModel extends CubismUserModel {
  private gl: WebGL2RenderingContext
  private setting: ICubismModelSetting | null = null
  private homeDir = ''
  private lipSyncIds: CubismIdHandle[] = []
  private eyeBlinkIds: CubismIdHandle[] = []
  private motions = new Map<string, CubismMotion>()
  private textures: WebGLTexture[] = []
  private ready = false
  private canvasW = 1
  private canvasH = 1
  private assetW = 1
  private assetH = 1
  private expression: Emotion = 'neutral'

  private _idParamAngleX: CubismIdHandle
  private _idParamAngleY: CubismIdHandle
  private _idParamAngleZ: CubismIdHandle
  private _idParamBodyAngleX: CubismIdHandle

  constructor(gl: WebGL2RenderingContext, width: number, height: number) {
    super()
    this.gl = gl
    this.canvasW = width
    this.canvasH = height
    this._idParamAngleX = CubismFramework.getIdManager().getId(CubismDefaultParameterId.ParamAngleX)
    this._idParamAngleY = CubismFramework.getIdManager().getId(CubismDefaultParameterId.ParamAngleY)
    this._idParamAngleZ = CubismFramework.getIdManager().getId(CubismDefaultParameterId.ParamAngleZ)
    this._idParamBodyAngleX = CubismFramework.getIdManager().getId(CubismDefaultParameterId.ParamBodyAngleX)
  }

  get isReady(): boolean {
    return this.ready
  }

  get assetWidth(): number {
    return this.assetW
  }

  get assetHeight(): number {
    return this.assetH
  }

  async load(dir: string, file: string): Promise<void> {
    this.homeDir = dir
    const settingBuf = await (await fetch(dir + file)).arrayBuffer()
    console.info('[avatar] model3.json', dir + file, settingBuf.byteLength)
    this.setting = new CubismModelSettingJson(settingBuf, settingBuf.byteLength)

    const mocName = this.setting.getModelFileName()
    const mocUrl = dir + mocName
    const mocResp = await fetch(mocUrl)
    const mocBuf = await mocResp.arrayBuffer()
    console.info('[avatar] moc3', mocUrl, mocResp.status, mocBuf.byteLength)
    this.loadModel(mocBuf)
    if (!this._model) throw new Error('failed to create model from moc3')
    this.assetW = this._model.getCanvasWidth()
    this.assetH = this._model.getCanvasHeight()

    this._motionManager = new CubismMotionManager()

    const physicsFile = this.setting.getPhysicsFileName()
    if (physicsFile) {
      const buf = await (await fetch(dir + physicsFile)).arrayBuffer()
      this._physics = CubismPhysics.create(buf, buf.byteLength)
    }

    const poseFile = this.setting.getPoseFileName()
    if (poseFile) {
      const buf = await (await fetch(dir + poseFile)).arrayBuffer()
      this._pose = CubismPose.create(buf, buf.byteLength)
    }

    if (this.setting.getEyeBlinkParameterCount() > 0) {
      this._eyeBlink = CubismEyeBlink.create(this.setting)
    }

    for (let i = 0; i < this.setting.getLipSyncParameterCount(); i++) {
      this.lipSyncIds.push(this.setting.getLipSyncParameterId(i))
    }

    this._breath = CubismBreath.create()
    this._breath.setParameters([
      new BreathParameterData(this._idParamAngleX, 0.0, 15.0, 6.5345, 0.5),
      new BreathParameterData(this._idParamAngleY, 0.0, 8.0, 3.5345, 0.5),
      new BreathParameterData(this._idParamAngleZ, 0.0, 10.0, 5.5345, 0.5),
      new BreathParameterData(this._idParamBodyAngleX, 0.0, 4.0, 15.5345, 0.5),
      new BreathParameterData(
        CubismFramework.getIdManager().getId(CubismDefaultParameterId.ParamBreath),
        0.5,
        0.5,
        3.2345,
        1
      )
    ])

    const layout = new Map<string, number>()
    this.setting.getLayoutMap(layout)
    this._modelMatrix.setupFromLayout(layout)

    this.createRenderer(this.canvasW, this.canvasH)
    this.getRenderer().startUp(this.gl)
    this.getRenderer().setIsPremultipliedAlpha(true)
    await this.getRenderer().loadShaders(SHADER_PATH)

    const texCount = this.setting.getTextureCount()
    for (let i = 0; i < texCount; i++) {
      const url = dir + this.setting.getTextureFileName(i)
      const tex = await loadTexture(this.gl, url)
      this.textures.push(tex)
      this.getRenderer().bindTexture(i, tex)
    }

    for (let i = 0; i < this.setting.getMotionGroupCount(); i++) {
      await this.preloadGroup(this.setting.getMotionGroupName(i))
    }
    this.ready = true
  }

  async preloadGroup(group: string): Promise<void> {
    if (!this.setting) return
    const count = this.setting.getMotionCount(group)
    for (let i = 0; i < count; i++) {
      const name = `${group}_${i}`
      const fname = this.setting.getMotionFileName(group, i)
      const buf = await (await fetch(this.homeDir + fname)).arrayBuffer()
      const motion = this.loadMotion(
        buf,
        buf.byteLength,
        name,
        undefined,
        undefined,
        this.setting,
        group,
        i
      )
      if (motion) {
        motion.setEffectIds(this.eyeBlinkIds, this.lipSyncIds)
        this.motions.set(name, motion)
      }
    }
  }

  startIdle(): void {
    this.startMotionGroup('Idle', PriorityIdle)
  }

  startMotionGroup(group: string, priority: number): void {
    if (!this.setting) return
    if (this.setting.getMotionCount(group) === 0) return
    if (priority >= PriorityForce) {
      this._motionManager.setReservePriority(priority)
    } else if (!this._motionManager.reserveMotion(priority)) {
      return
    }
    const no = Math.floor(Math.random() * this.setting.getMotionCount(group))
    const name = `${group}_${no}`
    const motion = this.motions.get(name)
    if (motion) this._motionManager.startMotionPriority(motion, false, priority)
  }

  setMouthOpen(v: number): void {
    if (!this._model) return
    const value = clamp01(v)
    for (const id of this.lipSyncIds) {
      this._model.setParameterValueById(id, value)
    }
  }

  setExpression(emotion: Emotion): void {
    this.expression = emotion
  }

  resize(width: number, height: number): void {
    this.canvasW = Math.max(width, 1)
    this.canvasH = Math.max(height, 1)
    this.deleteRenderer()
    this.createRenderer(this.canvasW, this.canvasH)
    this.getRenderer().startUp(this.gl)
    this.getRenderer().setIsPremultipliedAlpha(true)
    this.getRenderer().loadShaders(SHADER_PATH)
    for (let i = 0; i < this.textures.length; i++) {
      this.getRenderer().bindTexture(i, this.textures[i])
    }
  }

  updateAndDraw(deltaSeconds: number): void {
    if (!this.ready || !this._model || !this._motionManager) return

    this._model.loadParameters()
    if (this._motionManager.isFinished()) {
      this.startIdle()
    } else {
      this._motionManager.updateMotion(this._model, deltaSeconds)
    }
    this._model.saveParameters()

    if (this._eyeBlink) this._eyeBlink.updateParameters(this._model, deltaSeconds)
    if (this._breath) this._breath.updateParameters(this._model, deltaSeconds)
    if (this._physics) this._physics.evaluate(this._model, deltaSeconds)
    if (this._pose) this._pose.updateParameters(this._model, deltaSeconds)
    // Blend the emotion into the face so the idle motion cannot overwrite it.
    const face = EXPRESSIONS[this.expression] ?? {}
    for (const [paramId, value] of Object.entries(face)) {
      this._model.setParameterValueById(
        CubismFramework.getIdManager().getId(paramId),
        value,
        0.6
      )
    }
    this._model.update()

    const gl = this.gl
    // preserveDrawingBuffer:true keeps the buffer for drawImage, so the
    // drawing buffer is NOT auto-cleared between frames — clear it or the
    // previous frame gets composited on top of the current one (stacking).
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    CubismWebGLOffscreenManager.getInstance().beginFrameProcess(gl)

    const projection = new CubismMatrix44()
    if (this._model.getCanvasWidth() > 1.0 && this.canvasW < this.canvasH) {
      this.getModelMatrix().setWidth(2.0)
      projection.scale(1.0, this.canvasW / this.canvasH)
    } else {
      projection.scale(this.canvasH / this.canvasW, 1.0)
    }
    projection.multiplyByMatrix(this.getModelMatrix())

    this.getRenderer().setMvpMatrix(projection)
    this.getRenderer().setRenderState(
      null as unknown as WebGLFramebuffer,
      [0, 0, this.canvasW, this.canvasH]
    )
    this.getRenderer().drawModel()

    CubismWebGLOffscreenManager.getInstance().endFrameProcess(gl)
    CubismWebGLOffscreenManager.getInstance().releaseStaleRenderTextures(gl)
  }
}

/**
 * Boots a WebGL canvas rendering the Hiyori Live2D model via the official
 * Cubism SDK for Web. Idle animation starts immediately; the avatar keeps
 * animating on its own requestAnimationFrame loop.
 */
export async function createAvatar(
  container: HTMLElement,
  canvas: HTMLCanvasElement,
  opts: AvatarOptions = { url: MODEL_URL }
): Promise<AvatarHandle> {
  CubismFramework.startUp(frameworkOption())
  CubismFramework.initialize()

  const gl = canvas.getContext('webgl2', {
    alpha: true,
    premultipliedAlpha: true,
    antialias: true,
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance'
  })
  if (!gl) throw new Error('webgl2 context unavailable')

  const size = () => ({
    w: Math.max(container.clientWidth, 1),
    h: Math.max(container.clientHeight, 1)
  })
  const dpr = () => Math.min(window.devicePixelRatio || 1, 2)
  const pixelSize = () => {
    const { w, h } = size()
    const scale = dpr()
    return {
      w: Math.max(1, Math.round(w * scale)),
      h: Math.max(1, Math.round(h * scale))
    }
  }
  const applySize = () => {
    const { w, h } = pixelSize()
    canvas.width = w
    canvas.height = h
    model.resize(w, h)
  }

  const dir = opts.url.slice(0, opts.url.lastIndexOf('/') + 1)
  const file = opts.url.slice(opts.url.lastIndexOf('/') + 1)

  const initial = pixelSize()
  const model = new AvatarModel(gl, initial.w, initial.h)
  await model.load(dir, file)
  model.startIdle()

  applySize()
  const observer = new ResizeObserver(() => applySize())
  observer.observe(container)

  let last = performance.now()
  let raf = 0
  const tick = () => {
    const now = performance.now()
    const dt = Math.min((now - last) / 1000, 0.05)
    last = now
    model.updateAndDraw(dt)
    raf = requestAnimationFrame(tick)
  }
  raf = requestAnimationFrame(tick)

  return {
    setMouth: (v: number) => model.setMouthOpen(v),
    playMotion: (group: string, priority?: number) =>
      model.startMotionGroup(group, priority ?? PriorityIdle),
    setExpression: (emotion: Emotion) => model.setExpression(emotion),
    resize: () => applySize(),
    getAssetSize: () => ({ width: model.assetWidth, height: model.assetHeight }),
    destroy() {
      observer.disconnect()
      cancelAnimationFrame(raf)
      model.release()
    }
  }
}

function frameworkOption(): Option {
  const opt = new Option()
  opt.loggingLevel = LogLevel.LogLevel_Error
  return opt
}

function loadTexture(gl: WebGL2RenderingContext, url: string): Promise<WebGLTexture> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      const tex = gl.createTexture()
      if (!tex) return reject(new Error('texture alloc failed'))
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.generateMipmap(gl.TEXTURE_2D)
      gl.bindTexture(gl.TEXTURE_2D, null)
      resolve(tex)
    }
    img.onerror = () => reject(new Error(`texture load failed: ${url}`))
    img.src = url
  })
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}
