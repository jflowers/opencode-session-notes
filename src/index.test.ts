import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import * as db from "./db"
import plugin, { PLUGIN_ID } from "./index"
import { readBundledSkills, SKILLS_DIR, splitFrontmatter } from "./skills"

const TOOL_NAMES = ["note_delete", "note_list", "note_read", "note_save", "note_search"]

let tmpDir: string
let savedXdg: string | undefined

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "session-notes-plugin-test-"))
  savedXdg = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = tmpDir
})

afterAll(() => {
  if (savedXdg === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = savedXdg
  rmSync(tmpDir, { recursive: true, force: true })
})

type V2Tool = {
  name: string
  description: string
  input: any
  options?: any
  execute: (input: unknown, context: any) => Promise<{ content?: string; metadata?: Record<string, unknown> }>
}

/** A stand-in for v2's plugin context: records what setup registers, and its disposals. */
function fakeV2Context(directory = "/tmp/v2-project") {
  const tools = new Map<string, V2Tool>()
  const skills = new Map<string, any>()
  const hooks = new Map<string, (event: any) => unknown>()
  let disposed = 0
  const registration = { dispose: async () => void disposed++ }
  const ctx = {
    location: { directory, project: { id: "prj", directory, canonical: directory } },
    tool: {
      transform: async (cb: (editor: any) => void) => {
        cb({ get: (id: string) => tools.get(id), add: (t: V2Tool) => tools.set(t.name, t) })
        return registration
      },
    },
    skill: {
      transform: async (cb: (editor: any) => void) => {
        cb({ get: (id: string) => skills.get(id), add: (s: any) => skills.set(s.id, s) })
        return registration
      },
    },
    session: {
      hook: async (name: string, cb: (event: any) => unknown) => {
        hooks.set(name, cb)
        return registration
      },
    },
  }
  return { ctx, tools, skills, hooks, disposed: () => disposed }
}

async function setupV2(directory?: string) {
  const fake = fakeV2Context(directory)
  const cleanup = (await plugin.setup(fake.ctx as any)) as () => Promise<void>
  return { ...fake, cleanup }
}

function v2Call(sessionID: string) {
  return { sessionID, agent: "build", messageID: "msg_1", id: "call_1", signal: new AbortController().signal }
}

async function v1Tools() {
  const hooks = await plugin.server({} as any)
  return hooks.tool!
}

function v1Call(sessionID: string, directory = "/tmp/v1-project") {
  return { sessionID, messageID: "msg_1", agent: "build", directory, worktree: directory, abort: new AbortController().signal } as any
}

describe("default export", () => {
  test("is a v1 module and a v2 plugin at once", () => {
    expect(plugin.id).toBe(PLUGIN_ID)
    expect(PLUGIN_ID).toBe("session-notes")
    expect(typeof plugin.server).toBe("function")
    expect(typeof plugin.setup).toBe("function")
  })

  test("v1's server() still returns the v1 hooks", async () => {
    const hooks = await plugin.server({} as any)
    expect(Object.keys(hooks.tool!).sort()).toEqual(TOOL_NAMES)
    expect(typeof hooks.config).toBe("function")
    expect(typeof hooks["experimental.chat.system.transform"]).toBe("function")
    expect(typeof hooks["experimental.chat.messages.transform"]).toBe("function")
    expect(typeof hooks["experimental.session.compacting"]).toBe("function")
  })
})

describe("v2 setup", () => {
  test("registers the five note tools as direct tools with JSON Schema input", async () => {
    const { tools } = await setupV2()
    expect([...tools.keys()].sort()).toEqual(TOOL_NAMES)
    const save = tools.get("note_save")!
    expect(save.options).toEqual({ codemode: false })
    expect(save.input.type).toBe("object")
    expect(save.input.$schema).toBeUndefined()
    expect(save.input.required).toEqual(["content"])
    expect(Object.keys(save.input.properties).sort()).toEqual(["append", "content", "id", "tags", "title", "type"])
    expect(save.input.properties.type.enum).toEqual(["note", "plan", "finding", "decision"])
    expect(tools.get("note_search")!.input.required).toEqual(["query"])
  })

  test("note tools save, read, list, search and delete", async () => {
    const { tools } = await setupV2("/tmp/v2-proj-a")
    const call = v2Call("ses_v2_tools")
    const saved = await tools.get("note_save")!.execute({ title: "v2 note", content: "body from v2", tags: ["x"] }, call)
    expect(saved.content).toContain(`Created [note] "v2 note"`)
    expect(saved.metadata?.created).toBe(true)
    expect(saved.metadata?.title).toBe("Created [note] v2 note")
    const id = saved.metadata!.id as string

    expect(db.getNote(id)?.projectDirectory).toBe("/tmp/v2-proj-a")
    expect(db.getNote(id)?.sessionId).toBe("ses_v2_tools")

    const read = await tools.get("note_read")!.execute({ id }, call)
    expect(read.content).toContain("body from v2")
    expect(read.content).toContain("(this session)")

    const list = await tools.get("note_list")!.execute({}, call)
    expect(list.content).toContain(id)

    const search = await tools.get("note_search")!.execute({ query: "from v2" }, call)
    expect(search.metadata?.count).toBe(1)

    const del = await tools.get("note_delete")!.execute({ id }, call)
    expect(del.metadata?.deleted).toBe(true)
    expect(db.getNote(id)).toBeNull()
  })

  test("invalid input comes back as a tool error, not a throw", async () => {
    const { tools } = await setupV2()
    const res = await tools.get("note_save")!.execute({ title: "no content" }, v2Call("ses_v2_bad"))
    expect(res.content).toMatch(/^note_save failed: /)
    expect(res.metadata?.error).toBe(true)
    const empty = await tools.get("note_search")!.execute({ query: "" }, v2Call("ses_v2_bad"))
    expect(empty.metadata?.error).toBe(true)
  })

  test("the context hook appends the session's note index to the system parts", async () => {
    const { tools, hooks } = await setupV2()
    const context = hooks.get("context")!

    const empty = { sessionID: "ses_v2_ctx", system: [{ type: "text", text: "base" }] }
    await context(empty)
    expect(empty.system).toHaveLength(1)

    const saved = await tools.get("note_save")!.execute({ title: "ctx note", content: "c" }, v2Call("ses_v2_ctx"))
    const event = { sessionID: "ses_v2_ctx", system: [{ type: "text", text: "base" }] }
    await context(event)
    expect(event.system).toHaveLength(2)
    expect(event.system[1]!.type).toBe("text")
    expect(event.system[1]!.text).toContain("<session-notes>")
    expect(event.system[1]!.text).toContain(saved.metadata!.id as string)
    expect(event.system[1]!.text).toContain("note_search")

    const other = { sessionID: "ses_v2_other", system: [] as any[] }
    await context(other)
    expect(other.system).toHaveLength(0)
  })

  test("the compaction hook asks the summary to keep the note ids", async () => {
    const { tools, hooks } = await setupV2()
    const saved = await tools.get("note_save")!.execute({ title: "cmp note", content: "c" }, v2Call("ses_v2_cmp"))
    const event = { sessionID: "ses_v2_cmp", system: [] as any[], messages: [] }
    await hooks.get("compaction")!(event)
    expect(event.system).toHaveLength(1)
    expect(event.system[0].text).toContain("Preserve these note ids verbatim")
    expect(event.system[0].text).toContain(saved.metadata!.id as string)
  })

  test("hooks tolerate events without a session or system array", async () => {
    const { hooks } = await setupV2()
    await hooks.get("context")!({ system: [] })
    await hooks.get("context")!({ sessionID: "ses_x" })
    await hooks.get("compaction")!({})
  })

  test("registers the bundled session-notes skill", async () => {
    const { skills } = await setupV2()
    const skill = skills.get("session-notes")
    expect(skill).toBeDefined()
    expect(skill.name).toBe("session-notes")
    expect(skill.description).toMatch(/^Proactive note-taking/)
    expect(isAbsolute(skill.path)).toBe(true)
    expect(skill.path).toBe(join(SKILLS_DIR, "session-notes", "SKILL.md"))
    expect(skill.content.startsWith("# Session Notes")).toBe(true)
    expect(skill.content).not.toContain("---\nname:")
  })

  test("the returned cleanup disposes every registration", async () => {
    const { cleanup, disposed } = await setupV2()
    expect(disposed()).toBe(0)
    await cleanup()
    expect(disposed()).toBe(4)
  })
})

describe("notes across versions", () => {
  test("a note written under v1 reads under v2", async () => {
    const v1 = await v1Tools()
    const out = (await v1.note_save!.execute({ title: "from v1", content: "v1 body" }, v1Call("ses_v1_writer"))) as any
    const id = out.metadata.id as string

    const { tools } = await setupV2()
    const read = await tools.get("note_read")!.execute({ id }, v2Call("ses_v2_reader"))
    expect(read.content).toContain("v1 body")
    expect(read.content).toContain("- project: /tmp/v1-project")
    const search = await tools.get("note_search")!.execute({ query: "v1 body" }, v2Call("ses_v2_reader"))
    expect(search.content).toContain(id)
  })

  test("a note written under v2 reads under v1", async () => {
    const { tools } = await setupV2("/tmp/v2-writer-project")
    const saved = await tools.get("note_save")!.execute({ title: "from v2", content: "v2 body" }, v2Call("ses_v2_writer"))
    const id = saved.metadata!.id as string

    const v1 = await v1Tools()
    const read = (await v1.note_read!.execute({ id }, v1Call("ses_v1_reader"))) as any
    expect(read.output).toContain("v2 body")
    expect(read.output).toContain("- project: /tmp/v2-writer-project")
    const list = (await v1.note_list!.execute({ session_id: "ses_v2_writer" }, v1Call("ses_v1_reader"))) as any
    expect(list.output).toContain(id)
  })
})

describe("lookupSessionTitles across OpenCode's session tables", () => {
  function opencodeDb(tables: { name: string; rows: [string, string | null][] }[]): string {
    const dir = mkdtempSync(join(tmpDir, "oc-"))
    mkdirSync(dir, { recursive: true })
    const path = join(dir, "opencode.db")
    const d = new Database(path)
    for (const t of tables) {
      d.exec(`CREATE TABLE ${t.name} (id TEXT PRIMARY KEY, title TEXT)`)
      for (const [id, title] of t.rows) d.prepare(`INSERT INTO ${t.name} (id, title) VALUES (?, ?)`).run(id, title)
    }
    d.close()
    return path
  }

  test("reads v2's session_v2 table", () => {
    const path = opencodeDb([{ name: "session_v2", rows: [["ses_a", "v2 title"]] }])
    expect(db.lookupSessionTitles(["ses_a"], path)).toEqual({ ses_a: "v2 title" })
  })

  test("reads v1's session table", () => {
    const path = opencodeDb([{ name: "session", rows: [["ses_b", "v1 title"]] }])
    expect(db.lookupSessionTitles(["ses_b"], path)).toEqual({ ses_b: "v1 title" })
  })

  test("reads both when a database has both, v2 first", () => {
    const path = opencodeDb([
      { name: "session", rows: [["ses_old", "old v1"], ["ses_both", "v1 name"]] },
      { name: "session_v2", rows: [["ses_new", "new v2"], ["ses_both", "v2 name"], ["ses_untitled", null]] },
    ])
    expect(db.lookupSessionTitles(["ses_old", "ses_new", "ses_both", "ses_untitled", "ses_missing"], path)).toEqual({
      ses_old: "old v1",
      ses_new: "new v2",
      ses_both: "v2 name",
    })
  })

  test("returns nothing when neither table exists", () => {
    const path = opencodeDb([{ name: "unrelated", rows: [] }])
    expect(db.lookupSessionTitles(["ses_a"], path)).toEqual({})
  })
})

describe("readBundledSkills", () => {
  test("reads every <name>/SKILL.md under the skills directory", () => {
    const skills = readBundledSkills()
    expect(skills.map((s) => s.id)).toEqual(["session-notes"])
  })

  test("returns nothing for a missing directory", () => {
    expect(readBundledSkills(join(tmpDir, "no-such-dir"))).toEqual([])
  })

  test("splitFrontmatter separates fields from the body", () => {
    const { fields, body } = splitFrontmatter(`---\nname: "x"\ndescription: does y\nmetadata:\n  k: "v"\n---\n\n# Body\n`)
    expect(fields).toEqual({ name: "x", description: "does y" })
    expect(body).toBe("# Body\n")
    expect(splitFrontmatter("# no frontmatter").body).toBe("# no frontmatter")
  })
})
