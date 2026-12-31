// End-to-end check of the published package under a real OpenCode v2 binary.
//
//   bun scripts/v2-e2e.ts <opencode-v2-binary> <package-tarball>
//
// Installs the tarball (what npm would publish) into a fresh directory, and
// runs `opencode run` in an isolated HOME/XDG world against a scripted
// OpenAI-compatible mock model:
//
//   1. a note is written first through the installed package's v1 entrypoint
//      (`server()`), as v1 would;
//   2. under v2 the model calls note_read on that note, then note_save;
//   3. the requests v2 sends must carry the note tools as direct tools, the
//      bundled skill, the v1 note's content in the note_read result, and,
//      after the save, the <session-notes> index in the system prompt;
//   4. the note v2 wrote is then read back through the v1 entrypoint, with
//      its session title resolved from v2's session table.
//
// Exits non-zero, naming what failed, on any mismatch.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const [binArg, tarballArg] = process.argv.slice(2)
if (!binArg || !tarballArg) {
  console.error("usage: bun scripts/v2-e2e.ts <opencode-v2-binary> <package-tarball>")
  process.exit(2)
}
const bin = resolve(binArg)
const tarball = resolve(tarballArg)

const failures: string[] = []
function check(ok: unknown, what: string) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`)
  if (!ok) failures.push(what)
}

async function run(cmd: string[], opts: { cwd: string; env: Record<string, string>; timeoutMs: number }) {
  const proc = Bun.spawn(cmd, { cwd: opts.cwd, env: opts.env, stdout: "pipe", stderr: "pipe" })
  const timer = setTimeout(() => proc.kill("SIGKILL"), opts.timeoutMs)
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  clearTimeout(timer)
  return { code, out: out + err }
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "session-notes-v2-e2e-")))
const home = join(root, "home")
const work = join(root, "work")
const install = join(root, "install")
for (const d of [home, work, install]) mkdirSync(d, { recursive: true })
const xdg = {
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_DATA_HOME: join(home, ".local", "share"),
  XDG_CACHE_HOME: join(home, ".cache"),
  XDG_STATE_HOME: join(home, ".local", "state"),
}
const env: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: home,
  ...xdg,
  ...(process.env.SESSION_NOTES_DEBUG ? { SESSION_NOTES_DEBUG: "1" } : {}),
}

try {
  // The package as npm would install it, with its own dependencies.
  writeFileSync(join(install, "package.json"), JSON.stringify({ name: "e2e-install", private: true }))
  const npm = await run(["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund", tarball], {
    cwd: install,
    env: { ...env, HOME: process.env.HOME ?? home },
    timeoutMs: 300_000,
  })
  if (npm.code !== 0) throw new Error(`npm install failed:\n${npm.out}`)
  const pkgDir = join(install, "node_modules", "opencode-session-notes")

  // The plugin reads XDG_DATA_HOME when it is called, so the in-process v1
  // calls below use the same notes.db and opencode.db as the v2 run.
  Object.assign(process.env, xdg)
  const mod = (await import(join(pkgDir, "src", "index.ts"))).default
  check(typeof mod.server === "function" && typeof mod.setup === "function" && mod.id === "session-notes", "the installed package exports id, setup() and server()")
  const v1 = (await mod.server({})).tool
  const v1Ctx = (sessionID: string) => ({ sessionID, messageID: "m", agent: "build", directory: work, worktree: work, abort: new AbortController().signal })

  // 1. A note written under v1.
  const seeded = await v1.note_save.execute({ title: "written under v1", content: "V1-SEEDED-CONTENT", tags: ["e2e"] }, v1Ctx("ses_v1_seed"))
  const seededId = seeded.metadata.id as string
  check(seeded.metadata.created === true, "v1 server() wrote the seed note")

  // 2. The scripted model.
  const requests: any[] = []
  let agentTurn = 0
  const sse = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion.chunk", created: 0, model: "mock-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const toolCall = (id: string, name: string, args: object) =>
    sse({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, null) + sse({}, "tool_calls")
  const text = (content: string) => sse({ role: "assistant", content }, null) + sse({}, "stop")
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.json().catch(() => ({}))
      let out: string
      if (!Array.isArray(body.tools) || body.tools.length === 0) {
        out = text("session notes e2e") // the session title request
      } else {
        requests.push(body)
        agentTurn++
        if (agentTurn === 1) out = toolCall("call_read", "note_read", { id: seededId })
        else if (agentTurn === 2) out = toolCall("call_save", "note_save", { title: "written under v2", content: "V2-WRITTEN-CONTENT", type: "finding" })
        else out = text("done")
      }
      return new Response(out + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
    },
  })

  writeFileSync(
    join(work, "opencode.json"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        plugins: [pkgDir],
        providers: {
          mock: {
            name: "Mock",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "mock-key" },
            models: { "mock-model": { name: "Mock Model" } },
          },
        },
        agent: {
          build: { name: "Build", description: "e2e", mode: "primary", model: "mock/mock-model", system: "You are a build agent." },
        },
      },
      null,
      2,
    ),
  )
  await run(["git", "init", "-q"], { cwd: work, env, timeoutMs: 30_000 })

  const version = await run([bin, "--version"], { cwd: work, env, timeoutMs: 30_000 })
  console.log(`opencode ${version.out.trim()}`)
  check(/^opencode v?2\./.test(version.out.trim()), "the binary is OpenCode v2")

  const oc = await run([bin, "run", "--standalone", "--auto", "--agent", "build", "Use the session notes."], {
    cwd: work,
    env,
    timeoutMs: 180_000,
  })
  server.stop(true)
  check(oc.code === 0, `opencode run exited 0 (got ${oc.code})`)
  if (oc.code !== 0) console.log(oc.out)

  // 3. What v2 sent the model.
  check(requests.length === 3, `the model got 3 agent requests (got ${requests.length})`)
  const toolNames = (r: any) => (r?.tools ?? []).map((t: any) => t.function?.name)
  const toolMessages = (r: any) => (r?.messages ?? []).filter((m: any) => m.role === "tool").map((m: any) => JSON.stringify(m.content))
  const system = (r: any) => JSON.stringify((r?.messages ?? []).filter((m: any) => m.role === "system"))
  for (const name of ["note_save", "note_list", "note_read", "note_search", "note_delete"]) {
    check(toolNames(requests[0]).includes(name), `v2 offers ${name} as a direct tool`)
  }
  check(system(requests[0]).includes("<id>session-notes</id>"), "v2 lists the bundled session-notes skill")
  check(!system(requests[0]).includes("<session-notes>"), "no note index before this session has notes")
  check(toolMessages(requests[1]).some((m: string) => m.includes("V1-SEEDED-CONTENT")), "note_read under v2 returned the note written under v1")
  check(toolMessages(requests[2]).some((m: string) => m.includes("Created [finding]")), "note_save under v2 created a note")
  check(system(requests[2]).includes("<session-notes>") && system(requests[2]).includes("written under v2"), "the context hook put the note index in the system prompt")

  // 4. The note v2 wrote, read back under v1.
  const found = await v1.note_search.execute({ query: "V2-WRITTEN-CONTENT" }, v1Ctx("ses_v1_reader"))
  check(found.metadata.count === 1, "v1 server() finds the note written under v2")
  const v2Id = /id: ([0-9a-f-]{36})/.exec(found.output)?.[1]
  if (v2Id) {
    const read = await v1.note_read.execute({ id: v2Id }, v1Ctx("ses_v1_reader"))
    check(read.output.includes("V2-WRITTEN-CONTENT"), "v1 server() reads the note written under v2")
    check(read.output.includes(`- project: ${work}`), "the v2 note records the project directory")
    check(read.output.includes("- session: session notes e2e"), "the v2 session's title resolves from v2's session table")
  } else {
    check(false, "v1 note_search output carries the v2 note's id")
  }
} catch (err) {
  check(false, `e2e run: ${err instanceof Error ? err.stack ?? err.message : String(err)}`)
} finally {
  if (!process.env.KEEP_E2E_ROOT) rmSync(root, { recursive: true, force: true })
  else console.log(`kept ${root}`)
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log("\nall v2 checks passed")
