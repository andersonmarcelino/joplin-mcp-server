import { Right } from "functype"
import { beforeEach, describe, expect, it, vi } from "vitest"

import JoplinAPIClient from "../../src/lib/joplin-api-client.js"
import AttachFile from "../../src/lib/tools/attach-file.js"
import { ToolError } from "../../src/lib/tools/base-tool.js"
import { UploadStore, UploadStoreFullError } from "../../src/lib/upload-store.js"
import { handleUpload, type UploadTarget } from "../../src/upload-route.js"

const mockApiClient = {
  get: vi.fn(),
  put: vi.fn(),
  postFile: vi.fn(),
}

vi.mock("../../src/lib/joplin-api-client.js", async function (importOriginal) {
  return {
    ...(await importOriginal<typeof import("../../src/lib/joplin-api-client.js")>()),
    default: vi.fn(function () {
      return mockApiClient
    }),
  }
})

const NOTE_ID = "58a0a29f68bc4141b49c99f5d367638a"
const RES_ID = "92b33716502a4b34acba715cc6101617"
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)

describe("UploadStore", () => {
  it("keeps an upload until it expires", () => {
    let now = 1_000
    const store = new UploadStore(60_000, 1024, () => now)
    const info = store.put(bytes("hello"), "a.txt", "text/plain")
    expect(info).toMatchObject({ filename: "a.txt", size: 5, expires_in_seconds: 60 })
    expect(info.upload_id).toMatch(/^[a-f0-9]{32}$/)
    expect(store.get(info.upload_id)?.filename).toBe("a.txt")
    now += 60_000
    expect(store.get(info.upload_id)).toBeUndefined()
  })

  it("refuses an upload past the total limit", () => {
    const store = new UploadStore(60_000, 8)
    store.put(bytes("12345"), "a.txt", "text/plain")
    expect(() => store.put(bytes("12345"), "b.txt", "text/plain")).toThrow(UploadStoreFullError)
  })
})

describe("handleUpload", () => {
  let target: UploadTarget & { storeUpload: ReturnType<typeof vi.fn>; attachFile: ReturnType<typeof vi.fn> }
  const info = { upload_id: "u1", filename: "ticket.pdf", mime: "application/pdf", size: 4, expires_in_seconds: 900 }

  beforeEach(() => {
    target = { storeUpload: vi.fn().mockReturnValue(info), attachFile: vi.fn() }
  })

  const post = (path: string, init: RequestInit): Promise<Response> =>
    handleUpload(new Request(`http://joplin.test${path}`, { method: "POST", ...init }), target)

  it("stores a raw body named by ?filename=", async () => {
    const response = await post("/upload?filename=ticket.pdf", { body: "%PDF" })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ upload_id: "u1" })
    const [data, name, mime] = target.storeUpload.mock.calls[0] ?? []
    expect(new TextDecoder().decode(data as Uint8Array)).toBe("%PDF")
    expect([name, mime]).toEqual(["ticket.pdf", "application/pdf"])
  })

  it("reads a percent-encoded X-Filename header", async () => {
    await post("/upload", { body: "x", headers: { "x-filename": encodeURIComponent("Aquário.pdf") } })
    expect(target.storeUpload.mock.calls[0]?.[1]).toBe("Aquário.pdf")
  })

  it("takes a multipart file field", async () => {
    const form = new FormData()
    form.append("file", new Blob(["%PDF"], { type: "application/pdf" }), "ingresso.pdf")
    const response = await post("/upload", { body: form })
    expect(response.status).toBe(200)
    expect(target.storeUpload.mock.calls[0]?.[1]).toBe("ingresso.pdf")
  })

  it("asks for a name when there is none", async () => {
    expect((await post("/upload", { body: "x" })).status).toBe(400)
  })

  it("refuses an empty body", async () => {
    expect((await post("/upload?filename=a.txt", { body: "" })).status).toBe(400)
  })

  it("refuses a body declared over the limit", async () => {
    const response = await post("/upload?filename=a.txt", {
      body: "x",
      headers: { "content-length": String(100 * 1024 * 1024) },
    })
    expect(response.status).toBe(413)
  })

  it("attaches right away with ?note_id=", async () => {
    target.attachFile.mockResolvedValue("✅ Attached")
    const response = await post(`/upload?filename=ticket.pdf&note_id=${NOTE_ID}`, { body: "%PDF" })
    expect(target.attachFile).toHaveBeenCalledWith({ note_id: NOTE_ID, upload_id: "u1" })
    expect(await response.json()).toMatchObject({ attached: true })
  })

  it("keeps the upload and reports the error when attaching fails", async () => {
    target.attachFile.mockRejectedValue(new ToolError("Note not found"))
    const response = await post(`/upload?filename=ticket.pdf&note_id=${NOTE_ID}`, { body: "%PDF" })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ upload_id: "u1", attached: false, error: "Note not found" })
  })
})

describe("attach_file with upload_id", () => {
  let client: JoplinAPIClient

  beforeEach(() => {
    vi.clearAllMocks()
    client = new JoplinAPIClient({ token: "test-token" })
  })

  it("attaches the uploaded bytes and uses the upload only once", async () => {
    const store = new UploadStore()
    const { upload_id } = store.put(bytes("%PDF-1.4"), "ingresso.pdf", "application/pdf")
    mockApiClient.get.mockResolvedValue(Right({ id: NOTE_ID, title: "Aquário", body: "" }))
    mockApiClient.postFile.mockResolvedValue(Right({ id: RES_ID }))
    mockApiClient.put.mockResolvedValue(Right({}))

    const tool = new AttachFile(client, store)
    expect(await tool.call({ note_id: NOTE_ID, upload_id })).toContain("ingresso.pdf")
    expect(mockApiClient.postFile).toHaveBeenCalledWith(
      "/resources",
      expect.objectContaining({ filename: "ingresso.pdf", mime: "application/pdf" }),
      expect.objectContaining({ data: bytes("%PDF-1.4") }),
    )
    await expect(tool.call({ note_id: NOTE_ID, upload_id })).rejects.toThrow("not found")
  })

  it("refuses two sources at once", async () => {
    const tool = new AttachFile(client, new UploadStore())
    await expect(tool.call({ note_id: NOTE_ID, upload_id: "x", data_base64: "AQID" })).rejects.toThrow("exactly one")
  })
})
