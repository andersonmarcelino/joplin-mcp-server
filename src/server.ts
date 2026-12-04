import { createServer, type SomaServerInstance, UserError } from "somamcp/node"
import { z } from "zod"

import { ToolError } from "./lib/tools/index.js"
import type { JoplinServerManager } from "./server-core.js"
import { handleLinkUpload, handleUpload } from "./upload-route.js"

declare const __VERSION__: `${number}.${number}.${number}`

/**
 * Convert a ToolError thrown by a tool into a somamcp UserError, so the agent gets the tool's own
 * message with isError: true, labelled as an execution failure with no generic suggestions.
 */
const runWithUserError = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn()
  } catch (e) {
    if (e instanceof ToolError) throw new UserError(e.message, { suggestions: [] })
    throw e
  }
}

export type HttpServerOptions = {
  httpPort?: number
  /** The interface to listen on. Defaults to localhost; the Docker image passes 0.0.0.0. */
  httpHost?: string
  endpoint?: string
}

/** The Joplin MCP server, with every tool registered. Both transports serve this same server. */
// No telemetry: a tool call's input and output are the user's notes, and nothing should copy them to disk.
export function createJoplinServer(manager: JoplinServerManager): SomaServerInstance {
  // The `info` introspection tool is left out, so the tool list is exactly Joplin's 18 tools.
  const server = createServer({
    name: "joplin-mcp-server",
    version: __VERSION__,
    enableIntrospection: false,
    // A note created with an inline image_data_url can be several MB, and POST /upload takes files up to 25 MiB.
    // The upload route also enforces its own limit while reading.
    maxRequestBodySize: 27 * 1024 * 1024,
  })

  // Add list_notebooks tool
  server.addTool({
    name: "list_notebooks",
    description: "Retrieve the complete notebook hierarchy from Joplin",
    parameters: z.object({}),
    execute: () => runWithUserError(() => manager.listNotebooks()),
  })

  // Add search_notes tool
  server.addTool({
    name: "search_notes",
    description: "Search for notes in Joplin and return matching notebooks",
    parameters: z.object({
      query: z.string().describe("Search query for notes"),
    }),
    execute: (args) => runWithUserError(() => manager.searchNotes(args.query)),
  })

  // Add read_notebook tool
  server.addTool({
    name: "read_notebook",
    description: "Read the contents of a specific notebook",
    parameters: z.object({
      notebook_id: z.string().describe("ID of the notebook to read"),
    }),
    execute: (args) => runWithUserError(() => manager.readNotebook(args.notebook_id)),
  })

  // Add read_note tool
  server.addTool({
    name: "read_note",
    description: "Read the full content of a specific note",
    parameters: z.object({
      note_id: z.string().describe("ID of the note to read"),
    }),
    execute: (args) => runWithUserError(() => manager.readNote(args.note_id)),
  })

  // Add read_multinote tool
  server.addTool({
    name: "read_multinote",
    description: "Read the full content of multiple notes at once",
    parameters: z.object({
      note_ids: z.array(z.string()).describe("Array of note IDs to read"),
    }),
    execute: (args) => runWithUserError(() => manager.readMultiNote(args.note_ids)),
  })

  // Add create_note tool
  server.addTool({
    name: "create_note",
    description: "Create a new note in Joplin",
    parameters: z.object({
      title: z.string().optional().describe("Note title"),
      body: z.string().optional().describe("Note content in Markdown"),
      body_html: z.string().optional().describe("Note content in HTML"),
      parent_id: z.string().optional().describe("ID of parent notebook"),
      is_todo: z.boolean().optional().describe("Whether this is a todo note"),
      image_data_url: z.string().optional().describe("Base64 encoded image data URL"),
      tags: z.array(z.string()).optional().describe("Tag names to apply to the new note (created if missing)"),
    }),
    execute: (args) => runWithUserError(() => manager.createNote(args)),
  })

  // Add create_folder tool
  server.addTool({
    name: "create_folder",
    description: "Create a new folder/notebook in Joplin",
    parameters: z.object({
      title: z.string().describe("Notebook title"),
      parent_id: z.string().optional().describe("ID of parent notebook"),
    }),
    execute: (args) => runWithUserError(() => manager.createFolder(args)),
  })

  // Add edit_note tool
  server.addTool({
    name: "edit_note",
    description: "Edit/update an existing note in Joplin",
    parameters: z.object({
      note_id: z.string().describe("ID of the note to edit"),
      title: z.string().optional().describe("New note title"),
      body: z.string().optional().describe("New note content in Markdown"),
      body_html: z.string().optional().describe("New note content in HTML"),
      parent_id: z.string().optional().describe("New parent notebook ID"),
      is_todo: z.boolean().optional().describe("Whether this is a todo note"),
      todo_completed: z.boolean().optional().describe("Whether todo is completed"),
      todo_due: z.number().optional().describe("Todo due date (Unix timestamp)"),
    }),
    execute: (args) => runWithUserError(() => manager.editNote(args)),
  })

  // Add edit_folder tool
  server.addTool({
    name: "edit_folder",
    description: "Edit/update an existing folder/notebook in Joplin",
    parameters: z.object({
      folder_id: z.string().describe("ID of the folder to edit"),
      title: z.string().optional().describe("New folder title"),
      parent_id: z.string().optional().describe("New parent folder ID"),
    }),
    execute: (args) => runWithUserError(() => manager.editFolder(args)),
  })

  // Add delete_note tool
  server.addTool({
    name: "delete_note",
    description: "Delete a note from Joplin (requires confirmation)",
    parameters: z.object({
      note_id: z.string().describe("ID of the note to delete"),
      confirm: z.boolean().optional().describe("Confirmation flag"),
    }),
    execute: (args) => runWithUserError(() => manager.deleteNote(args)),
  })

  // Add delete_folder tool
  server.addTool({
    name: "delete_folder",
    description: "Delete a folder/notebook from Joplin (requires confirmation)",
    parameters: z.object({
      folder_id: z.string().describe("ID of the folder to delete"),
      confirm: z.boolean().optional().describe("Confirmation flag"),
      force: z.boolean().optional().describe("Force delete even if folder has contents"),
    }),
    execute: (args) => runWithUserError(() => manager.deleteFolder(args)),
  })

  // Add list_tags tool
  server.addTool({
    name: "list_tags",
    description: "List all tags in Joplin",
    parameters: z.object({}),
    execute: () => runWithUserError(() => manager.listTags()),
  })

  // Add edit_note_tags tool
  server.addTool({
    name: "edit_note_tags",
    description: "Add and/or remove tags on a note. Tags that do not exist yet are created.",
    parameters: z.object({
      note_id: z.string().describe("ID of the note"),
      add: z.array(z.string()).optional().describe("Tag names to add"),
      remove: z.array(z.string()).optional().describe("Tag names to remove"),
    }),
    execute: (args) => runWithUserError(() => manager.editNoteTags(args)),
  })

  // Add list_note_attachments tool
  server.addTool({
    name: "list_note_attachments",
    description: "List the files attached to a note (name, type, size and attachment_id)",
    parameters: z.object({
      note_id: z.string().describe("ID of the note"),
    }),
    execute: (args) => runWithUserError(() => manager.listNoteAttachments(args.note_id)),
  })

  // Add download_attachment tool
  server.addTool({
    name: "download_attachment",
    description:
      "Read an attachment by its attachment_id (the ID in a note link like (:/92b3...)). Text files come back as text, " +
      "images as images, and PDFs as extracted text (with the first pages as images when the PDF is a scan).",
    parameters: z.object({
      attachment_id: z.string().describe("32-character attachment ID"),
    }),
    execute: (args) =>
      runWithUserError(async () => {
        const { text, images } = await manager.downloadAttachment(args.attachment_id)
        return {
          content: [
            { type: "text" as const, text },
            ...images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
          ],
        }
      }),
  })

  // Add attach_file tool
  server.addTool({
    name: "attach_file",
    description:
      "Attach a file to a note and add a link to it at the end of the note. For a file on your own disk, do not " +
      "use this: call prepare_upload and run the curl command it returns. Here, give exactly one source: " +
      "upload_id (from an upload already made), source_url (a public http/https link) or data_base64 (tiny files " +
      "only: long base64 written by a model gets corrupted).",
    parameters: z.object({
      note_id: z.string().describe("ID of the note"),
      filename: z.string().optional().describe("File name with extension, e.g. ticket.pdf"),
      source_url: z.string().optional().describe("Public http/https URL to fetch the file from"),
      data_base64: z.string().optional().describe("Base64 file content (tiny files only; prefer upload_id)"),
      upload_id: z.string().optional().describe("ID returned by this server's POST /upload endpoint"),
      mime_type: z.string().optional().describe("MIME type; guessed from the file name when omitted"),
    }),
    execute: (args) => runWithUserError(() => manager.attachFile(args)),
  })

  // Add prepare_upload tool
  server.addTool({
    name: "prepare_upload",
    description:
      "Get a one-time link to send a file straight to a note, with a ready curl command. Use it whenever the file " +
      "is on a disk you can reach with a shell: the bytes go to the server untouched, with no base64 and no API key.",
    parameters: z.object({
      note_id: z.string().describe("ID of the note that gets the file"),
    }),
    execute: (args) => runWithUserError(() => manager.prepareUpload(args)),
  })

  // Add sync tool
  server.addTool({
    name: "sync",
    description: "Trigger a Joplin sync to push/pull changes with the configured sync target",
    parameters: z.object({}),
    execute: () => runWithUserError(() => manager.sync()),
  })

  // POST /upload: files reach attach_file without their bytes passing through the model. Only HTTP mode serves it.
  server.addRoute({
    method: ["POST", "PUT"],
    path: "/upload",
    protected: false,
    handler: (c) => handleUpload(c.req.raw, manager),
  })

  // POST /upload/<token>: a one-time link from prepare_upload. The token is the permission, so a proxy that asks
  // for an API key can let this path through.
  server.addRoute({
    method: ["POST", "PUT"],
    path: "/upload/:token",
    protected: false,
    handler: (c) => handleLinkUpload(c.req.raw, manager),
  })

  return server
}

export async function startHttpServer(manager: JoplinServerManager, options: HttpServerOptions = {}): Promise<void> {
  const server = createJoplinServer(manager)

  const port = options.httpPort ?? 3000
  // A blank host would listen on every interface, so it falls back to localhost too.
  const host = options.httpHost !== undefined && options.httpHost.trim() !== "" ? options.httpHost : "localhost"
  const endpoint = options.endpoint ?? "/mcp"

  await server.start({
    transportType: "httpStream",
    httpStream: {
      host,
      port,
      endpoint: endpoint as `/${string}`,
    },
  })

  process.stderr.write(`somamcp server running on http://${host}:${port}${endpoint}\n`)
}

export async function startStdioServer(manager: JoplinServerManager): Promise<void> {
  const server = createJoplinServer(manager)
  await server.start({ transportType: "stdio" })
  process.stderr.write("MCP server started and ready to receive commands\n")
}
