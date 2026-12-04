import { randomUUID } from "node:crypto"

/** A file sent to the HTTP upload endpoint, waiting for attach_file to use it. */
type Upload = {
  data: Uint8Array
  filename: string
  mime: string
  expiresAt: number
}

type UploadInfo = {
  upload_id: string
  filename: string
  mime: string
  size: number
  expires_in_seconds: number
}

const UPLOAD_TTL_MS = 15 * 60 * 1000
const MAX_TOTAL_BYTES = 200 * 1024 * 1024

class UploadStoreFullError extends Error {}

/**
 * Uploads held in memory until attach_file uses them or they expire, so a file can reach a note without
 * its bytes passing through the model. Nothing is written to disk: the files are the user's.
 */
class UploadStore {
  private readonly uploads = new Map<string, Upload>()
  private readonly ttlMs: number
  private readonly maxTotalBytes: number
  private readonly now: () => number

  constructor(ttlMs: number = UPLOAD_TTL_MS, maxTotalBytes: number = MAX_TOTAL_BYTES, now: () => number = Date.now) {
    this.ttlMs = ttlMs
    this.maxTotalBytes = maxTotalBytes
    this.now = now
  }

  put(data: Uint8Array, filename: string, mime: string): UploadInfo {
    this.sweep()
    const held = [...this.uploads.values()].reduce((sum, u) => sum + u.data.byteLength, 0)
    if (held + data.byteLength > this.maxTotalBytes) {
      throw new UploadStoreFullError("Too many pending uploads. Attach or wait for them to expire, then try again.")
    }
    const id = randomUUID().replaceAll("-", "")
    this.uploads.set(id, { data, filename, mime, expiresAt: this.now() + this.ttlMs })
    return {
      upload_id: id,
      filename,
      mime,
      size: data.byteLength,
      expires_in_seconds: Math.round(this.ttlMs / 1000),
    }
  }

  get(id: string): Upload | undefined {
    this.sweep()
    return this.uploads.get(id)
  }

  delete(id: string): void {
    this.uploads.delete(id)
  }

  private sweep(): void {
    const now = this.now()
    for (const [id, upload] of this.uploads) if (upload.expiresAt <= now) this.uploads.delete(id)
  }
}

export { UploadStore, UploadStoreFullError }
export type { Upload, UploadInfo }
