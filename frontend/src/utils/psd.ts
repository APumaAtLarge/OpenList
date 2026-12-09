import { ObjType, type Obj } from "~/types"
import workerUrl from "./psd.worker?worker&url"

const maxFileBytes = 64 * 1024 * 1024

export const isPsd = (name: string) => /\.psd$/i.test(name)

export const isGalleryImage = (obj: Obj) =>
  !obj.is_dir && (obj.type === ObjType.IMAGE || isPsd(obj.name))

type PsdErrorKey = "psd_preview_limit" | "psd_unsupported" | "failed_load_img"
export type PsdWorkerResult = Blob | PsdErrorKey

class PsdPreviewError extends Error {
  constructor(readonly key: PsdErrorKey) {
    super(key)
  }
}

export const psdErrorKey = (error: unknown) =>
  error instanceof PsdPreviewError ? error.key : "failed_load_img"

export const psdPlaceholder =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"

async function fetchPsd(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal })
  if (response.ok) return response
  void response.body?.cancel().catch(() => {})
  throw new Error(`PSD request failed (${response.status})`)
}

export async function loadPsdPreview(
  url: string,
  size: number,
  signal: AbortSignal,
  proxy?: string,
) {
  if (size > maxFileBytes) throw new PsdPreviewError("psd_preview_limit")
  const response = await fetchPsd(url, signal).catch((error) => {
    if (!proxy || signal.aborted) throw error
    return fetchPsd(proxy, signal)
  })
  if (Number(response.headers.get("Content-Length")) > maxFileBytes) {
    void response.body?.cancel().catch(() => {})
    throw new PsdPreviewError("psd_preview_limit")
  }
  if (!response.body) throw new Error("PSD response has no body")

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxFileBytes) throw new PsdPreviewError("psd_preview_limit")
      chunks.push(value)
    }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }

  signal.throwIfAborted()
  const input = new Uint8Array(bytes)
  let offset = 0
  for (const chunk of chunks) {
    input.set(chunk, offset)
    offset += chunk.byteLength
  }
  chunks.length = 0

  const workerSource = new URL(workerUrl, location.href)
  // The Worker constructor requires a same-origin entry point even when the bundle is served by a CDN.
  const workerEntry =
    workerSource.origin === location.origin
      ? undefined
      : URL.createObjectURL(
          new Blob([`import ${JSON.stringify(workerSource.href)}`], {
            type: "text/javascript",
          }),
        )
  let worker: Worker | undefined
  let timeout: number | undefined
  let abort: (() => void) | undefined
  try {
    const decoder = new Worker(workerEntry ?? workerSource, { type: "module" })
    worker = decoder
    return await new Promise<Blob>((resolve, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener("abort", abort, { once: true })
      timeout = window.setTimeout(
        () => reject(new Error("PSD decode timed out")),
        20000,
      )
      decoder.onmessage = ({ data }: MessageEvent<PsdWorkerResult>) => {
        if (data instanceof Blob) resolve(data)
        else reject(new PsdPreviewError(data))
      }
      decoder.onerror = () => reject(new Error("PSD worker failed"))
      decoder.postMessage(input.buffer, [input.buffer])
    })
  } finally {
    window.clearTimeout(timeout)
    if (abort) signal.removeEventListener("abort", abort)
    worker?.terminate()
    if (workerEntry) URL.revokeObjectURL(workerEntry)
  }
}
