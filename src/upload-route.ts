import { cleanFilename, MAX_FILE_BYTES, mimeFromFilename } from "./lib/tools/attachment-helpers.js"
import type { AttachFileOptions } from "./lib/tools/attach-file.js"
import { ToolError } from "./lib/tools/base-tool.js"
import { type UploadInfo, UploadStoreFullError } from "./lib/upload-store.js"

/** What the upload route needs from the manager. */
type UploadTarget = {
  storeUpload(data: Uint8Array, filename: string, mime: string): UploadInfo
  attachFile(params: AttachFileOptions): Promise<string>
  /** The note an upload link sends to, or undefined when the link is unknown or expired. */
  uploadLinkNote(token: string): string | undefined
  closeUploadLink(token: string): void
}

/** Room for the multipart boundaries and headers around a file at the size limit. */
const MULTIPART_OVERHEAD = 1024 * 1024

const json = (status: number, body: Record<string, unknown>): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } })

class BodyTooLargeError extends Error {}

/** Read a request body, giving up as soon as it passes `max` bytes, so a huge body is never held whole. */
const readCapped = async (request: Request, max: number): Promise<Uint8Array> => {
  if (!request.body) return new Uint8Array()
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel()
      throw new BodyTooLargeError()
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  chunks.reduce((offset, chunk) => {
    out.set(chunk, offset)
    return offset + chunk.byteLength
  }, 0)
  return out
}

const decodeHeader = (value: string | null): string | undefined => {
  if (!value) return undefined
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

const baseMime = (value: string | null | undefined): string | undefined => {
  const mime = value?.split(";")[0]?.trim().toLowerCase()
  return mime && mime !== "application/octet-stream" ? mime : undefined
}

const tooLarge = (): Response => json(413, { error: `The file is over the ${MAX_FILE_BYTES / 1024 / 1024} MB limit.` })

/**
 * POST /upload: take a file and hold it for attach_file, so its bytes never pass through the model.
 *
 * The body is either the raw file, named by `?filename=` or an `X-Filename` header (percent-encode non-ASCII),
 * or a multipart form with a `file` field (`curl -F file=@ticket.pdf`). With `?note_id=` the file is also
 * attached to that note right away. The answer is JSON with the `upload_id` to pass to attach_file.
 */
const handleUpload = (request: Request, target: UploadTarget): Promise<Response> =>
  receiveUpload(request, target, new URL(request.url).searchParams.get("note_id") ?? undefined)

/**
 * POST /upload/<token>: the same upload, through a one-time link from the prepare_upload tool. The link names
 * the note and is the permission, so the client needs no API key. It closes once the file is attached.
 */
const handleLinkUpload = async (request: Request, target: UploadTarget): Promise<Response> => {
  const token = new URL(request.url).pathname.split("/").pop() ?? ""
  const noteId = /^[a-f0-9]{32}$/.test(token) ? target.uploadLinkNote(token) : undefined
  if (!noteId) {
    return json(404, { error: "This upload link is unknown, used or expired. Ask for a new one with prepare_upload." })
  }
  return receiveUpload(request, target, noteId, () => target.closeUploadLink(token))
}

const receiveUpload = async (
  request: Request,
  target: UploadTarget,
  noteId: string | undefined,
  onAttached?: () => void,
): Promise<Response> => {
  const url = new URL(request.url)
  const contentType = request.headers.get("content-type") ?? ""
  const isMultipart = contentType.toLowerCase().startsWith("multipart/form-data")
  const max = MAX_FILE_BYTES + (isMultipart ? MULTIPART_OVERHEAD : 0)

  if (Number(request.headers.get("content-length") ?? "0") > max) return tooLarge()

  let body: Uint8Array
  try {
    body = await readCapped(request, max)
  } catch (error: unknown) {
    if (error instanceof BodyTooLargeError) return tooLarge()
    throw error
  }

  let data = body
  let name = url.searchParams.get("filename") ?? decodeHeader(request.headers.get("x-filename"))
  let mime = baseMime(contentType)
  if (isMultipart) {
    const form = await new Response(body as BodyInit, { headers: { "content-type": contentType } })
      .formData()
      .catch(() => undefined)
    const file = form?.get("file")
    if (!(file instanceof Blob)) {
      return json(400, { error: 'A multipart upload needs the file in a field named "file" (curl -F file=@name.pdf).' })
    }
    data = new Uint8Array(await file.arrayBuffer())
    name = name ?? (file instanceof File ? file.name : undefined)
    mime = baseMime(file.type)
  }

  if (data.byteLength === 0) return json(400, { error: "The file is empty." })
  if (data.byteLength > MAX_FILE_BYTES) return tooLarge()
  if (!name) {
    return json(400, { error: "Name the file with ?filename=ticket.pdf or an X-Filename header." })
  }

  const filename = cleanFilename(name)
  const finalMime = mimeFromFilename(filename) ?? mime ?? "application/octet-stream"

  let info: UploadInfo
  try {
    info = target.storeUpload(data, filename, finalMime)
  } catch (error: unknown) {
    if (error instanceof UploadStoreFullError) return json(507, { error: error.message })
    throw error
  }

  if (!noteId) return json(200, { ...info, next: "Call attach_file with this upload_id and a note_id." })

  try {
    const result = await target.attachFile({ note_id: noteId, upload_id: info.upload_id })
    onAttached?.()
    return json(200, { ...info, attached: true, result })
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    // The upload stays, so attach_file can still use it once the problem is fixed.
    return json(error instanceof ToolError ? 400 : 500, { ...info, attached: false, error: message })
  }
}

export { handleLinkUpload, handleUpload }
export type { UploadTarget }
