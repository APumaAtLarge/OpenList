// Embedded PSD thumbnails.
//
// Upload: if a PSD has no JPEG thumbnail resource (ID 1036), build one from
// sampled rows of the merged image and insert it as the first image resource.
// Only section lengths change; every later section is length-prefixed, so the
// rest of the file is copied through untouched.
//
// Display: read the start of the file with a Range request and pull the JPEG
// out of the image resources, without downloading the document.

const SIG_8BPS = 0x38425053
const SIG_8BIM = 0x3842494d
const THUMBNAIL_RESOURCE = 1036
const VERSION_INFO_RESOURCE = 1057
const THUMBNAIL_HEADER_BYTES = 28
const JPEG_RGB = 1

const RGB = 3
const GRAYSCALE = 1

const thumbLongSide = 320
const maxLocalResourceBytes = 16 * 1024 * 1024
const remoteHeadBytes = 64 * 1024
const maxRemoteResourceBytes = 4 * 1024 * 1024
const maxConcurrentLoads = 4

interface PsdHead {
  channels: number
  height: number
  width: number
  depth: number
  mode: number
  /** Offset of the image resources length field. */
  resourcesLengthAt: number
  /** First byte after the image resources section. */
  resourcesEnd: number
}

interface Resource {
  id: number
  dataStart: number
  size: number
}

/** Parses the header up to the image resources; `need` asks for a longer prefix. */
const parseHead = (view: DataView): PsdHead | { need: number } | undefined => {
  if (view.byteLength < 30) return { need: 30 }
  if (view.getUint32(0) !== SIG_8BPS) return
  // Version 2 (PSB) uses wider length fields.
  if (view.getUint16(4) !== 1) return
  const colorModeLength = view.getUint32(26)
  const resourcesLengthAt = 30 + colorModeLength
  if (view.byteLength < resourcesLengthAt + 4) {
    return { need: resourcesLengthAt + 4 }
  }
  return {
    channels: view.getUint16(12),
    height: view.getUint32(14),
    width: view.getUint32(18),
    depth: view.getUint16(22),
    mode: view.getUint16(24),
    resourcesLengthAt,
    resourcesEnd: resourcesLengthAt + 4 + view.getUint32(resourcesLengthAt),
  }
}

/** Lists the image resources whose block header lies inside `view`. */
const listResources = (view: DataView, head: PsdHead) => {
  const resources: Resource[] = []
  const end = Math.min(head.resourcesEnd, view.byteLength)
  let p = head.resourcesLengthAt + 4
  while (p + 8 <= end) {
    if (view.getUint32(p) !== SIG_8BIM) break
    const id = view.getUint16(p + 4)
    let q = p + 6 + 1 + view.getUint8(p + 6)
    q += q % 2
    if (q + 4 > end) break
    const size = view.getUint32(q)
    resources.push({ id, dataStart: q + 4, size })
    p = q + 4 + size + (size % 2)
  }
  return { resources, complete: p >= head.resourcesEnd }
}

const findThumbnail = (resources: Resource[]) =>
  resources.find(
    (resource) =>
      resource.id === THUMBNAIL_RESOURCE &&
      resource.size > THUMBNAIL_HEADER_BYTES,
  )

const viewOf = async (blob: Blob, start = 0, end = blob.size) => {
  if (start < 0 || end > blob.size || start > end) {
    throw new Error("PSD section out of range")
  }
  return new DataView(await blob.slice(start, end).arrayBuffer())
}

const readLocalHead = async (file: Blob) => {
  let head = parseHead(await viewOf(file, 0, Math.min(file.size, 30)))
  if (head && "need" in head) {
    if (head.need > file.size) return
    head = parseHead(await viewOf(file, 0, head.need))
  }
  return head && !("need" in head) ? head : undefined
}

// ---------------------------------------------------------------- upload side

const unpackBits = (
  src: Uint8Array,
  start: number,
  end: number,
  out: Uint8Array,
) => {
  let s = start
  let d = 0
  while (s < end && d < out.length) {
    const n = src[s++]
    if (n < 128) {
      const count = Math.min(n + 1, out.length - d, end - s)
      out.set(src.subarray(s, s + count), d)
      s += n + 1
      d += count
    } else if (n > 128) {
      const count = Math.min(257 - n, out.length - d)
      out.fill(src[s++], d, d + count)
      d += count
    }
  }
}

/** Renders a JPEG from sampled rows of the merged image. */
async function renderThumbnail(
  file: Blob,
  head: PsdHead,
  resources: Resource[],
) {
  const { channels, height, width, depth, mode } = head
  const colorChannels = mode === RGB ? 3 : mode === GRAYSCALE ? 1 : 0
  if (!colorChannels || depth !== 8 || channels < colorChannels) return
  if (!width || !height || typeof OffscreenCanvas === "undefined") return

  // Photoshop writes a blank merged image when "Maximize Compatibility" is off.
  const versionInfo = resources.find((r) => r.id === VERSION_INFO_RESOURCE)
  if (versionInfo && versionInfo.size >= 5) {
    const flag = await viewOf(
      file,
      versionInfo.dataStart + 4,
      versionInfo.dataStart + 5,
    )
    if (flag.getUint8(0) === 0) return
  }

  let p = head.resourcesEnd
  p += 4 + (await viewOf(file, p, p + 4)).getUint32(0) // layer and mask info
  const compression = (await viewOf(file, p, p + 2)).getUint16(0)
  p += 2

  // Sample at about twice the output size, then let the canvas smooth it down.
  const step = Math.max(
    1,
    Math.floor(Math.max(width, height) / (thumbLongSide * 2)),
  )
  const sampledWidth = Math.ceil(width / step)
  const sampledHeight = Math.ceil(height / step)
  const pixels = new Uint8ClampedArray(sampledWidth * sampledHeight * 4)
  const row = new Uint8Array(width)

  const writeRow = (channel: number, ty: number, source: Uint8Array) => {
    let o = ty * sampledWidth * 4
    for (let x = 0; x < width; x += step, o += 4) {
      const value = source[x]
      if (colorChannels === 1) {
        pixels[o] = pixels[o + 1] = pixels[o + 2] = value
      } else {
        pixels[o + channel] = value
      }
      pixels[o + 3] = 255
    }
  }

  if (compression === 0) {
    const data = new Uint8Array(
      (await viewOf(file, p, p + colorChannels * height * width)).buffer,
    )
    for (let c = 0; c < colorChannels; c++) {
      for (let y = 0, ty = 0; y < height; y += step, ty++) {
        const start = (c * height + y) * width
        writeRow(c, ty, data.subarray(start, start + width))
      }
    }
  } else if (compression === 1) {
    const rowCount = channels * height
    const counts = await viewOf(file, p, p + rowCount * 2)
    const offsets = new Float64Array(colorChannels * height + 1)
    for (let r = 0; r < colorChannels * height; r++) {
      offsets[r + 1] = offsets[r] + counts.getUint16(r * 2)
    }
    const dataStart = p + rowCount * 2
    const data = new Uint8Array(
      (
        await viewOf(
          file,
          dataStart,
          dataStart + offsets[colorChannels * height],
        )
      ).buffer,
    )
    for (let c = 0; c < colorChannels; c++) {
      for (let y = 0, ty = 0; y < height; y += step, ty++) {
        const r = c * height + y
        row.fill(0)
        unpackBits(data, offsets[r], offsets[r + 1], row)
        writeRow(c, ty, row)
      }
    }
  } else {
    return // ZIP-compressed merged images are rare; skip them.
  }

  const bitmap = await createImageBitmap(
    new ImageData(pixels, sampledWidth, sampledHeight),
  )
  try {
    const scale = Math.min(
      1,
      thumbLongSide / Math.max(sampledWidth, sampledHeight),
    )
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(sampledWidth * scale)),
      Math.max(1, Math.round(sampledHeight * scale)),
    )
    const context = canvas.getContext("2d")
    if (!context) return
    context.imageSmoothingQuality = "high"
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const jpeg = await canvas.convertToBlob({
      type: "image/jpeg",
      quality: 0.85,
    })
    return { jpeg, width: canvas.width, height: canvas.height }
  } finally {
    bitmap.close()
  }
}

/** Builds an image resource block (ID 1036) holding a JPEG thumbnail. */
const thumbnailResource = (jpeg: Uint8Array, width: number, height: number) => {
  const size = THUMBNAIL_HEADER_BYTES + jpeg.length
  const block = new Uint8Array(12 + size + (size % 2))
  const view = new DataView(block.buffer)
  const widthBytes = Math.floor((width * 24 + 31) / 32) * 4
  view.setUint32(0, SIG_8BIM)
  view.setUint16(4, THUMBNAIL_RESOURCE)
  // bytes 6-7: empty Pascal name padded to an even length
  view.setUint32(8, size)
  view.setUint32(12, JPEG_RGB)
  view.setUint32(16, width)
  view.setUint32(20, height)
  view.setUint32(24, widthBytes)
  view.setUint32(28, widthBytes * height)
  view.setUint32(32, jpeg.length)
  view.setUint16(36, 24) // bits per pixel
  view.setUint16(38, 1) // planes
  block.set(jpeg, 12 + THUMBNAIL_HEADER_BYTES)
  return block
}

/**
 * Returns the file unchanged when it already has a thumbnail or cannot be
 * handled, otherwise a copy with a generated thumbnail resource.
 */
export async function embedPsdThumbnail(file: File): Promise<File> {
  const head = await readLocalHead(file)
  if (!head || head.resourcesEnd > file.size) return file
  if (head.resourcesEnd - head.resourcesLengthAt > maxLocalResourceBytes)
    return file
  const { resources } = listResources(
    await viewOf(file, 0, head.resourcesEnd),
    head,
  )
  if (findThumbnail(resources)) return file

  const thumb = await renderThumbnail(file, head, resources)
  if (!thumb) return file
  const block = thumbnailResource(
    new Uint8Array(await thumb.jpeg.arrayBuffer()),
    thumb.width,
    thumb.height,
  )
  const length = new DataView(new ArrayBuffer(4))
  length.setUint32(
    0,
    head.resourcesEnd - head.resourcesLengthAt - 4 + block.length,
  )
  return new File(
    [
      file.slice(0, head.resourcesLengthAt),
      length.buffer,
      block,
      file.slice(head.resourcesLengthAt + 4),
    ],
    file.name,
    { type: file.type, lastModified: file.lastModified },
  )
}

// --------------------------------------------------------------- display side

/** Reads bytes [0, end) of a remote file, tolerating servers that ignore Range. */
async function fetchPrefix(url: string, end: number) {
  const response = await fetch(url, {
    headers: { Range: `bytes=0-${end - 1}` },
  })
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {})
    throw new Error(`PSD thumbnail request failed (${response.status})`)
  }
  const reader = response.body.getReader()
  const out = new Uint8Array(end)
  let length = 0
  try {
    while (length < end) {
      const { done, value } = await reader.read()
      if (done) break
      const count = Math.min(value.byteLength, end - length)
      out.set(value.subarray(0, count), length)
      length += count
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
  return new DataView(out.buffer, 0, length)
}

async function readRemoteThumbnail(url: string, size: number) {
  let view = await fetchPrefix(url, Math.min(size, remoteHeadBytes))
  let head = parseHead(view)
  if (head && "need" in head) {
    if (head.need > size || head.need > maxRemoteResourceBytes) return
    view = await fetchPrefix(url, head.need)
    head = parseHead(view)
  }
  if (!head || "need" in head) return

  let { resources, complete } = listResources(view, head)
  let thumb = findThumbnail(resources)
  if (!thumb && !complete) {
    if (head.resourcesEnd > Math.min(size, maxRemoteResourceBytes)) return
    view = await fetchPrefix(url, head.resourcesEnd)
    ;({ resources } = listResources(view, head))
    thumb = findThumbnail(resources)
  }
  if (!thumb) return
  const end = thumb.dataStart + thumb.size
  if (end > view.byteLength) {
    if (end > Math.min(size, maxRemoteResourceBytes)) return
    view = await fetchPrefix(url, end)
  }
  if (view.getUint32(thumb.dataStart) !== JPEG_RGB) return
  const start = view.byteOffset + thumb.dataStart + THUMBNAIL_HEADER_BYTES
  return new Blob(
    [
      new Uint8Array(
        view.buffer,
        start,
        end - thumb.dataStart - THUMBNAIL_HEADER_BYTES,
      ),
    ],
    {
      type: "image/jpeg",
    },
  )
}

const loaded = new Map<string, string | null>()
const pending = new Map<string, Promise<string | undefined>>()
let active = 0
const queue: (() => void)[] = []

const withSlot = async <T>(task: () => Promise<T>) => {
  if (active >= maxConcurrentLoads) {
    await new Promise<void>((resolve) => queue.push(resolve))
  }
  active++
  try {
    return await task()
  } finally {
    active--
    queue.shift()?.()
  }
}

/** Object URL of an already loaded thumbnail, if any. */
export const cachedPsdThumbnail = (key: string) => loaded.get(key) ?? undefined

/**
 * Loads the embedded thumbnail of a remote PSD, trying each URL in order
 * (e.g. the direct link, then the proxy link). Results are cached by `key`.
 */
export function loadPsdThumbnail(key: string, urls: string[], size: number) {
  if (loaded.has(key)) return Promise.resolve(loaded.get(key) ?? undefined)
  let request = pending.get(key)
  if (!request) {
    request = withSlot(async () => {
      for (const url of urls) {
        try {
          const blob = await readRemoteThumbnail(url, size)
          const objectUrl = blob ? URL.createObjectURL(blob) : null
          loaded.set(key, objectUrl)
          return objectUrl ?? undefined
        } catch {
          // try the next URL
        }
      }
      return undefined
    }).finally(() => pending.delete(key))
    pending.set(key, request)
  }
  return request
}
