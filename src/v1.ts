// OpenCode v1 (`@opencode-ai/plugin`) entrypoint: v1 calls `server()`.
import type { Hooks, Plugin } from "@opencode-ai/plugin"
import { tool } from "@opencode-ai/plugin/tool"
import { debugLog, recentNotes, renderCompactingIndex, renderNotesIndex, TOOLS } from "./notes"
import { registerSkills } from "./skills"

let indexMessageSeq = 0

function v1Tools(): NonNullable<Hooks["tool"]> {
  const out: NonNullable<Hooks["tool"]> = {}
  for (const [name, spec] of Object.entries(TOOLS)) {
    out[name] = tool({
      description: spec.description,
      args: spec.args,
      async execute(args, context) {
        return spec.run(args, { sessionID: context.sessionID, directory: context.directory })
      },
    })
  }
  return out
}

export const server: Plugin = async () => ({
  config: async (config) => registerSkills(config),
  tool: v1Tools(),

  "experimental.chat.system.transform": async (input, output) => {
    let state = "fired"
    try {
      const sessionID = input?.sessionID
      if (!sessionID) {
        state = "no-session-id"
        return
      }
      if (!Array.isArray(output?.system) || output.system.length === 0) {
        state = "no-system-array"
        return
      }
      const notes = recentNotes(sessionID)
      if (notes.length === 0) {
        state = "no-notes"
        return
      }
      output.system[output.system.length - 1] += "\n\n" + renderNotesIndex(notes)
      state = "appended"
    } catch (err) {
      state = `error: ${err instanceof Error ? err.message : String(err)}`
    } finally {
      debugLog("chat.system.transform", {
        state,
        sessionID: input?.sessionID ?? null,
        systemElements: Array.isArray(output?.system) ? output.system.length : 0,
      })
    }
  },

  "experimental.session.compacting": async (input, output) => {
    let state = "fired"
    try {
      const sessionID = input?.sessionID
      if (!sessionID) {
        state = "no-session-id"
        return
      }
      const context = output?.context
      if (!Array.isArray(context)) {
        state = "no-context-array"
        return
      }
      const notes = recentNotes(sessionID)
      if (notes.length === 0) {
        state = "no-notes"
        return
      }
      context.push(renderCompactingIndex(notes))
      state = "appended"
    } catch (err) {
      state = `error: ${err instanceof Error ? err.message : String(err)}`
    } finally {
      debugLog("session.compacting", {
        state,
        sessionID: input?.sessionID ?? null,
        contextElements: Array.isArray(output?.context) ? output.context.length : 0,
      })
    }
  },

  "experimental.chat.messages.transform": async (_input, output) => {
    let state = "fired"
    try {
      const msgs = Array.isArray(output?.messages) ? output.messages : undefined
      if (!msgs || msgs.length === 0) {
        state = "no-messages"
        return
      }
      let sessionID: string | undefined
      for (const candidate of msgs) {
        const candidateId = candidate?.info?.sessionID
        if (typeof candidateId === "string") {
          sessionID = candidateId
          break
        }
      }
      if (!sessionID) {
        state = "no-session-id"
        return
      }
      const notes = recentNotes(sessionID)
      if (notes.length === 0) {
        state = "no-notes"
        return
      }
      msgs.push({
        info: {
          id: `session-notes-index-${++indexMessageSeq}`,
          sessionID,
          role: "user",
          time: { created: Date.now() },
        },
        parts: [
          {
            type: "text",
            text: `[session-notes] persistent note index — plugin context, not user input:\n${renderNotesIndex(notes)}`,
          },
        ],
      } as unknown as (typeof msgs)[number])
      state = "appended"
    } catch (err) {
      state = `error: ${err instanceof Error ? err.message : String(err)}`
    } finally {
      debugLog("chat.messages.transform", {
        state,
        messageCount: Array.isArray(output?.messages) ? output.messages.length : 0,
      })
    }
  },
})
