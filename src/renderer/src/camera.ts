export interface CameraOptions {
  deviceId?: string
  width: number
  height: number
}

export async function listCameras(): Promise<MediaDeviceInfo[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return []
  try {
    const probe = await navigator.mediaDevices.getUserMedia({ video: true })
    probe.getTracks().forEach((t) => t.stop())
  } catch {
    // ignore; the real start call surfaces permission errors
  }
  const devices = await navigator.mediaDevices.enumerateDevices()
  return devices.filter((d) => d.kind === 'videoinput')
}

export async function startCamera(opts: CameraOptions): Promise<MediaStream> {
  const constraints: MediaStreamConstraints = {
    video: {
      width: { ideal: opts.width },
      height: { ideal: opts.height },
      ...(opts.deviceId ? { deviceId: { exact: opts.deviceId } } : {})
    },
    audio: false
  }
  return navigator.mediaDevices.getUserMedia(constraints)
}
