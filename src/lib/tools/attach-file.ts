import { statusOf } from "../joplin-api-client.js"
import {
  cleanFilename,
  fetchRemoteFile,
  formatSize,
  isReturnableImage,
  MAX_FILE_BYTES,
  mimeFromFilename,
} from "./attachment-helpers.js"
import type JoplinAPIClient from "../joplin-api-client.js"
import type { UploadStore } from "../upload-store.js"
import type { JoplinResource } from "./attachment-helpers.js"
import BaseTool, { ToolError } from "./base-tool.js"
import type { JoplinNote } from "./base-tool.js"

type AttachFileOptions = {
  note_id: string
  filename?: string | undefined
  source_url?: string | undefined
  data_base64?: string | undefined
  upload_id?: string | undefined
  mime_type?: string | undefined
}

class AttachFile extends BaseTool {
  private readonly uploads: UploadStore | undefined

  constructor(apiClient: JoplinAPIClient, uploads?: UploadStore) {
    super(apiClient)
    this.uploads = uploads
  }

  async call(options: AttachFileOptions): Promise<string> {
    const idError = this.validateId(options?.note_id, "note")
    if (idError) return idError

    const { source_url, data_base64, upload_id } = options
    if ([source_url, data_base64, upload_id].filter(Boolean).length !== 1) {
      throw new ToolError(
        "Provide exactly one source: upload_id (from the server's POST /upload endpoint), source_url (a public http/https link) or data_base64 (tiny files only).",
      )
    }

    const upload = upload_id ? this.uploads?.get(upload_id) : undefined
    if (upload_id && !upload) {
      throw new ToolError(
        `Upload "${upload_id}" not found. Uploads expire after 15 minutes and can be used once; upload the file again.`,
      )
    }

    try {
      const note = (
        await this.apiClient.get<JoplinNote>(`/notes/${options.note_id}`, { query: { fields: "id,title,body" } })
      ).fold(
        (error) => {
          throw error
        },
        (value) => value,
      )

      const remote = source_url ? await fetchRemoteFile(source_url) : undefined
      const data =
        upload?.data ??
        remote?.data ??
        new Uint8Array(Buffer.from((data_base64 ?? "").replace(/^data:[^,]*,/, ""), "base64"))
      if (data.byteLength === 0) throw new ToolError("The file is empty.")
      if (data.byteLength > MAX_FILE_BYTES)
        throw new ToolError(`The file is over the ${formatSize(MAX_FILE_BYTES)} limit.`)

      const filename = cleanFilename(options.filename ?? upload?.filename ?? remote?.name ?? "")
      const mime =
        options.mime_type || mimeFromFilename(filename) || upload?.mime || remote?.mime || "application/octet-stream"

      const created = (
        await this.apiClient.postFile<JoplinResource>(
          "/resources",
          { title: filename, filename, mime },
          { data, filename, mime },
        )
      ).fold(
        (error) => {
          throw error
        },
        (value) => value,
      )
      if (!created?.id) throw new ToolError("Joplin did not return an ID for the new attachment.")

      const link = `${isReturnableImage(mime) ? "!" : ""}[${filename.replace(/[[\]]/g, "")}](:/${created.id})`
      const body = note.body ?? ""
      const newBody = body.length === 0 ? link : `${body.replace(/\s+$/, "")}\n\n${link}`
      ;(await this.apiClient.put(`/notes/${options.note_id}`, { body: newBody })).fold(
        (error) => {
          throw error
        },
        () => undefined,
      )

      if (upload_id) this.uploads?.delete(upload_id)

      return [
        `✅ Attached "${filename}" (${mime}, ${formatSize(data.byteLength)}) to note "${note.title}"`,
        `   attachment_id: ${created.id}`,
        "   A link to it was added at the end of the note.",
      ].join("\n")
    } catch (error: unknown) {
      if (error instanceof ToolError) throw error
      if (statusOf(error) === 404) {
        throw new ToolError(
          `Note with ID "${options.note_id}" not found. Use search_notes to find notes and their IDs.`,
        )
      }
      const message = error instanceof Error ? error.message : "Unknown error"
      throw new ToolError(`Failed to attach file: ${message}`)
    }
  }
}

export default AttachFile
export type { AttachFileOptions }
