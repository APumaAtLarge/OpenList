import { initializeCanvas, readPsd } from "ag-psd"
import type { PsdWorkerResult } from "./psd"

const maxPixels = 4096 * 4096
const maxDimension = 8192

async function decode(buffer: ArrayBuffer): Promise<PsdWorkerResult> {
  if (buffer.byteLength < 26) return "failed_load_img"
  const header = new DataView(buffer)
  if (header.getUint32(0) !== 0x38425053) return "failed_load_img" // 8BPS
  const height = header.getUint32(14)
  const width = header.getUint32(18)
  if (
    header.getUint16(4) !== 1 ||
    header.getUint16(22) !== 8 ||
    header.getUint16(24) !== 3
  )
    return "psd_unsupported"
  if (!width || !height) return "failed_load_img"
  if (
    width > maxDimension ||
    height > maxDimension ||
    width * height > maxPixels
  ) {
    return "psd_preview_limit"
  }

  // ag-psd also accepts a worker canvas, but its factory type is DOM-only.
  initializeCanvas(
    (width, height) =>
      new OffscreenCanvas(width, height) as unknown as HTMLCanvasElement,
  )
  const psd = readPsd(buffer, {
    skipLayerImageData: true,
    skipLinkedFilesData: true,
    skipThumbnail: true,
    imageResourcesWhitelist: ["versionInfo"],
    totalMemoryLimit: 128 * 1024 * 1024,
  })
  if (
    !(psd.canvas instanceof OffscreenCanvas) ||
    psd.imageResources?.versionInfo?.hasRealMergedData === false
  ) {
    return "psd_unsupported"
  }
  return psd.canvas.convertToBlob({ type: "image/png" })
}

self.onmessage = async ({ data }: MessageEvent<ArrayBuffer>) => {
  try {
    self.postMessage(await decode(data))
  } catch {
    self.postMessage("failed_load_img")
  }
}
