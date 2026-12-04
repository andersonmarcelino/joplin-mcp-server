import type JoplinAPIClient from "../joplin-api-client.js"
import { statusOf } from "../joplin-api-client.js"
import type { UploadStore } from "../upload-store.js"
import { UploadStoreFullError } from "../upload-store.js"
import BaseTool, { ToolError } from "./base-tool.js"
import type { JoplinNote } from "./base-tool.js"

type PrepareUploadOptions = {
  note_id: string
}

/**
 * Hands out a one-time link to send a file straight to a note, so an agent with a shell can attach a file
 * from its own disk with curl. The bytes never pass through the model, and the link carries the permission.
 */
class PrepareUpload extends BaseTool {
  private readonly uploads: UploadStore
  private readonly publicUrl: string | undefined

  constructor(apiClient: JoplinAPIClient, uploads: UploadStore, publicUrl?: string) {
    super(apiClient)
    this.uploads = uploads
    this.publicUrl = publicUrl?.trim().replace(/\/+$/, "") || undefined
  }

  async call(options: PrepareUploadOptions): Promise<string> {
    const idError = this.validateId(options?.note_id, "note")
    if (idError) return idError

    try {
      const note = (
        await this.apiClient.get<JoplinNote>(`/notes/${options.note_id}`, { query: { fields: "id,title" } })
      ).fold(
        (error) => {
          throw error
        },
        (value) => value,
      )

      const { token, expires_in_seconds } = this.uploads.createLink(options.note_id)
      const url = `${this.publicUrl ?? ""}/upload/${token}`
      const lines = [
        `Upload link for note "${note.title}" (one file, valid ${Math.round(expires_in_seconds / 60)} minutes):`,
        url,
        "",
        "Send the file from a shell. No API key or other header is needed: the link is the permission.",
        `  curl -sS -F file=@/path/to/file.pdf "${url}"`,
        "Or the raw bytes, naming the file:",
        `  curl -sS --data-binary @/path/to/file.pdf "${url}?filename=file.pdf"`,
        "",
        'The server attaches the file to the note and answers with JSON: "attached": true means done. ' +
          "Files up to 25 MB, sent as they are (no base64, no resizing).",
      ]
      if (!this.publicUrl) {
        lines.push(
          "",
          "This server does not know its public address (JOPLIN_MCP_PUBLIC_URL is not set), so the link is only " +
            "a path: put the address you use for this MCP server (without /mcp) in front of it.",
        )
      }
      return lines.join("\n")
    } catch (error: unknown) {
      if (error instanceof ToolError) throw error
      if (error instanceof UploadStoreFullError) throw new ToolError(error.message)
      if (statusOf(error) === 404) {
        throw new ToolError(
          `Note with ID "${options.note_id}" not found. Use search_notes to find notes and their IDs.`,
        )
      }
      const message = error instanceof Error ? error.message : "Unknown error"
      throw new ToolError(`Failed to prepare the upload: ${message}`)
    }
  }
}

export default PrepareUpload
export type { PrepareUploadOptions }
