// OpenCode v2 (`@opencode/plugin`) entrypoint: v2 calls `setup(ctx)`.
//
// The same tools, index and skill as v1, mapped onto v2's domains:
// - tools: `ctx.tool.transform` (JSON Schema input made from the shared zod
//   args, which also validate the call), returning `{ content, metadata }`
// - v1's chat.system.transform / chat.messages.transform: the session
//   `context` hook, which appends the note index to `event.system`
// - v1's session.compacting: the session `compaction` hook, likewise
// - v1's config `skills.paths`: `ctx.skill.transform`
import type { Plugin } from "@opencode/plugin"
import { tool } from "@opencode-ai/plugin/tool"
import { type ArgSchema, debugLog, errorResult, recentNotes, renderCompactingIndex, renderNotesIndex, TOOLS, type ToolResult } from "./notes"
import { readBundledSkills } from "./skills"

const z = tool.schema

type Registration = { dispose: () => Promise<void> }
type SystemEvent = { readonly sessionID?: string; system?: Array<{ type: "text"; text: string }> }

/** The JSON Schema v2 shows the model for a tool's arguments. */
export function inputSchema(args: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _, ...schema } = z.toJSONSchema(z.object(args as Record<string, ArgSchema>)) as Record<string, unknown>
  return schema
}

/** A shared tool result as v2's tool result: the text as `content`, the rest in `metadata`. */
export function toV2Result(result: ToolResult) {
  return { content: result.output, metadata: { ...result.metadata, title: result.title } }
}

function appendIndex(hook: string, event: SystemEvent, render: typeof renderNotesIndex) {
  let state = "fired"
  try {
    const sessionID = event?.sessionID
    if (!sessionID) {
      state = "no-session-id"
      return
    }
    if (!Array.isArray(event.system)) {
      state = "no-system-array"
      return
    }
    const notes = recentNotes(sessionID)
    if (notes.length === 0) {
      state = "no-notes"
      return
    }
    event.system.push({ type: "text", text: render(notes) })
    state = "appended"
  } catch (err) {
    state = `error: ${err instanceof Error ? err.message : String(err)}`
  } finally {
    debugLog(hook, {
      state,
      sessionID: event?.sessionID ?? null,
      systemElements: Array.isArray(event?.system) ? event.system.length : 0,
    })
  }
}

export async function setup(ctx: Plugin.Context): Promise<Plugin.Cleanup> {
  const directory: string | null = ctx.location?.directory ?? null
  const skills = readBundledSkills()
  const registrations: Registration[] = []

  try {
    registrations.push(
      await ctx.tool.transform((editor) => {
        for (const [name, spec] of Object.entries(TOOLS)) {
          if (editor.get(name)) continue
          const validator = z.object(spec.args)
          editor.add({
            name,
            description: spec.description,
            input: inputSchema(spec.args),
            options: { codemode: false },
            execute: async (input, context) => {
              const parsed = validator.safeParse(input ?? {})
              if (!parsed.success) return toV2Result(errorResult(name, new Error(z.prettifyError(parsed.error))))
              return toV2Result(spec.run(parsed.data, { sessionID: context.sessionID, directory }))
            },
          })
        }
      }),
    )

    registrations.push(
      await ctx.skill.transform((editor) => {
        for (const skill of skills) {
          if (editor.get(skill.id)) continue
          editor.add(skill as unknown as Parameters<typeof editor.add>[0])
        }
      }),
    )

    registrations.push(
      await ctx.session.hook("context", (event) => appendIndex("session.context", event as SystemEvent, renderNotesIndex)),
    )
    registrations.push(
      await ctx.session.hook("compaction", (event) =>
        appendIndex("session.compaction", event as SystemEvent, renderCompactingIndex),
      ),
    )
  } catch (err) {
    await Promise.allSettled(registrations.map((r) => r.dispose()))
    throw err
  }

  return async () => {
    await Promise.allSettled(registrations.map((r) => r.dispose()))
  }
}
