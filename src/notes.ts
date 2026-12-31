// The note tools and the note index, shared by the v1 and v2 entrypoints.
// Each version's adapter only maps its own plugin API onto these: tool
// arguments are defined once (zod, as v1's tool() wants; v2 gets the JSON
// Schema made from them), and every handler returns the same result.
import { tool } from "@opencode-ai/plugin/tool"
import { appendFileSync } from "node:fs"
import { dirname, join } from "node:path"
import * as db from "./db"

export const INDEX_CAP = 10
const MAX_CONTENT_CHARS = 100_000

export const DISCIPLINE_DIRECTIVE = `You have persistent note tools — note_save, note_list, note_read, note_search, note_delete — backed by a SQLite store that survives context compaction and is searchable across sessions. Proactively save important context as you work: findings, decisions (with rationale), and evolving plans. Do not wait to be asked. Before exploring a topic, check for existing notes with note_search. Full guidance: load skill "session-notes".`

const z = tool.schema

/** A zod schema, as v1's tool() takes for each argument. */
export type ArgSchema = Parameters<typeof tool>[0]["args"][string]

export type ToolResult = {
  title: string
  output: string
  metadata: Record<string, unknown>
}

/** What a tool needs from the call, whichever version made it. */
export type CallContext = {
  sessionID: string
  directory?: string | null
}

export type ToolSpec = {
  description: string
  args: Record<string, ArgSchema>
  run: (args: any, context: CallContext) => ToolResult
}

export function fmtTs(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC"
}

export function errorResult(operation: string, err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err)
  return {
    title: `Error: ${operation} failed`,
    output: `${operation} failed: ${message}`,
    metadata: { error: true, message },
  }
}

function indexLines(notes: db.Note[]): string[] {
  return notes.map((n) => `- [${n.type}] ${n.title} (id: ${n.id}, updated ${fmtTs(n.updatedAt)})`)
}

export function debugLog(hook: string, entry: Record<string, unknown>) {
  if (!process.env.SESSION_NOTES_DEBUG) return
  try {
    appendFileSync(join(dirname(db.notesDbPath()), "debug.log"), `${JSON.stringify({ ts: new Date().toISOString(), hook, ...entry })}\n`)
  } catch {}
}

export function renderNotesIndex(notes: db.Note[]): string {
  const lines = indexLines(notes)
  return [
    `<session-notes>`,
    DISCIPLINE_DIRECTIVE,
    ``,
    `Recent notes in this session (newest first — load with note_read, extend with note_save using the id and append: true):`,
    ...lines,
    `</session-notes>`,
  ].join("\n")
}

export function renderCompactingIndex(notes: db.Note[]): string {
  return [
    `<session-notes>`,
    `Persistent note index for this session. These notes live in a SQLite store that survives compaction, but their ids exist only here and in the conversation being summarized.`,
    `Preserve these note ids verbatim in the summary (one line per note: id + title) so the next model instance can reload them with note_read. Without the ids the notes are recoverable only via note_search.`,
    ``,
    `Recent notes in this session (newest first):`,
    ...indexLines(notes),
    `</session-notes>`,
  ].join("\n")
}

function sessionLabel(sessionId: string, titles: Record<string, string>, currentId: string): string {
  const title = titles[sessionId] ?? "untitled session"
  const suffix = sessionId === currentId ? " (this session)" : ""
  return `${title}${suffix}`
}

/** The session's most recent notes, for the index, or none when it has none. */
export function recentNotes(sessionID: string): db.Note[] {
  return db.listNotes({ sessionId: sessionID, limit: INDEX_CAP })
}

function guarded(operation: string, run: ToolSpec["run"]): ToolSpec["run"] {
  return (args, context) => {
    try {
      return run(args, context)
    } catch (err) {
      return errorResult(operation, err)
    }
  }
}

export const TOOLS: Record<string, ToolSpec> = {
  note_save: {
    description:
      "Create or update a persistent note. PROACTIVE USE: save important findings, decisions (with rationale), and evolving plans as you work — do not wait to be asked. Notes survive compaction and are searchable by any future session. Omit id to create a new note (returns its id). Provide id (from note_list, note_search, or the session-notes index delivered with each request and in the compaction summary) to update: with append: true the content is added to the existing note (timestamped separator) — use this to evolve plans; without it the content replaces the existing note.",
    args: {
      content: z
        .string()
        .max(MAX_CONTENT_CHARS)
        .describe(
          "Markdown content. Findings: include the question/context that led to it. Decisions: rationale + alternatives considered. Plans: numbered steps with status.",
        ),
      title: z
        .string()
        .optional()
        .describe("Short descriptive title (required when creating; omit to keep the existing title on update)"),
      type: z.enum(["note", "plan", "finding", "decision"]).optional().describe("Note type (default: note)"),
      tags: z.array(z.string()).optional().describe('Retrieval tags, e.g. ["auth", "migration"]'),
      id: z.string().optional().describe("Existing note id to update or append to"),
      append: z
        .boolean()
        .optional()
        .describe("Append content to the existing note instead of replacing (requires id)"),
    },
    run: guarded("note_save", (args, context) => {
      const result = db.saveNote({
        id: args.id,
        sessionId: context.sessionID,
        title: args.title,
        content: args.content,
        type: args.type,
        tags: args.tags,
        projectDirectory: context.directory,
        append: args.append,
      })
      const { note, created, appended } = result
      const verb = created ? "Created" : appended ? "Appended to" : "Updated"
      const lines = [
        `${verb} [${note.type}] "${note.title}"`,
        `- id: ${note.id}`,
        `- tags: ${note.tags.length > 0 ? note.tags.join(", ") : "(none)"}`,
        `- updated: ${fmtTs(note.updatedAt)}`,
      ]
      if (created) {
        lines.push(`- extend later with note_save using this id and append: true`)
      }
      return {
        title: `${verb} [${note.type}] ${note.title}`,
        output: lines.join("\n"),
        metadata: {
          id: note.id,
          type: note.type,
          title: note.title,
          created,
          appended,
          updatedAt: note.updatedAt,
        },
      }
    }),
  },

  note_list: {
    description:
      "List notes for a session (default: the current session), newest first. Each line shows type, title, id, and updated time — use the id with note_read to load full content, or note_save with append: true to extend. Filter by type, project_directory, or tags if needed.",
    args: {
      session_id: z.string().optional().describe("Session id (default: current session)"),
      type: z.enum(["note", "plan", "finding", "decision"]).optional(),
      project_directory: z.string().optional().describe("Filter by project directory"),
      tags: z
        .array(z.string())
        .optional()
        .describe("Restrict to notes having any of these tags (exact, case-sensitive match)"),
      limit: z.number().optional().describe("Max notes to return (default: 20, max: 100)"),
    },
    run: guarded("note_list", (args, context) => {
      const sessionId = args.session_id ?? context.sessionID
      const notes = db.listNotes({
        sessionId,
        type: args.type,
        projectDirectory: args.project_directory,
        tags: args.tags,
        limit: args.limit,
      })
      if (notes.length === 0) {
        return {
          title: "0 notes",
          output: "No notes found. Create one with note_save.",
          metadata: { count: 0 },
        }
      }
      const titles = db.lookupSessionTitles([...new Set(notes.map((n) => n.sessionId))])
      const lines = notes.map(
        (n) =>
          `- [${n.type}] ${n.title} — id: ${n.id} — updated ${fmtTs(n.updatedAt)} — session: ${sessionLabel(n.sessionId, titles, context.sessionID)}`,
      )
      return {
        title: `${notes.length} note(s)`,
        output: lines.join("\n"),
        metadata: { count: notes.length },
      }
    }),
  },

  note_read: {
    description:
      "Read a note's full content by id. Use to reload findings, decisions, or plans — especially after compaction, when ids are available from the session-notes index (delivered as a per-request context message and in the compaction summary) or via note_search.",
    args: {
      id: z.string().describe("Note id"),
    },
    run: guarded("note_read", (args, context) => {
      const note = db.getNote(args.id)
      if (!note) {
        return {
          title: "Note not found",
          output: `No note with id ${args.id}. Use note_list or note_search to find note ids.`,
          metadata: { error: true, notFound: true },
        }
      }
      const titles = db.lookupSessionTitles([note.sessionId])
      const header = [
        `## [${note.type}] ${note.title}`,
        ``,
        `- id: ${note.id}`,
        `- tags: ${note.tags.length > 0 ? note.tags.join(", ") : "(none)"}`,
        `- created: ${fmtTs(note.createdAt)}`,
        `- updated: ${fmtTs(note.updatedAt)}`,
        `- session: ${sessionLabel(note.sessionId, titles, context.sessionID)}`,
      ]
      if (note.projectDirectory) header.push(`- project: ${note.projectDirectory}`)
      return {
        title: `[${note.type}] ${note.title}`,
        output: header.join("\n") + "\n\n" + note.content,
        metadata: {
          id: note.id,
          type: note.type,
          title: note.title,
          updatedAt: note.updatedAt,
        },
      }
    }),
  },

  note_search: {
    description:
      "Search notes across ALL sessions (including past sessions) by title, content, or tags — use this when starting work on a topic to find prior findings, decisions, and plans before re-exploring. Filter by type, session_id, project_directory, or tags. Results show a snippet per match; use note_read with the id for full content.",
    args: {
      query: z.string().min(1).describe("Substring to match (case-insensitive)"),
      type: z.enum(["note", "plan", "finding", "decision"]).optional(),
      session_id: z.string().optional().describe("Restrict to one session"),
      project_directory: z.string().optional().describe("Restrict to one project directory"),
      tags: z
        .array(z.string())
        .optional()
        .describe("Restrict to notes having any of these tags (exact, case-sensitive match)"),
      limit: z.number().optional().describe("Max notes to return (default: 25, max: 200)"),
    },
    run: guarded("note_search", (args, context) => {
      const matches = db.searchNotes({
        query: args.query,
        type: args.type,
        sessionId: args.session_id,
        projectDirectory: args.project_directory,
        tags: args.tags,
        limit: args.limit,
      })
      if (matches.length === 0) {
        return {
          title: `0 matches for "${args.query}"`,
          output: `No notes match "${args.query}".`,
          metadata: { count: 0, query: args.query },
        }
      }
      const titles = db.lookupSessionTitles([...new Set(matches.map((m) => m.sessionId))])
      const lines = matches.map(
        (m) =>
          `- [${m.type}] ${m.title} — id: ${m.id} — session: ${sessionLabel(m.sessionId, titles, context.sessionID)} — updated ${fmtTs(m.updatedAt)}\n  ${m.snippet}`,
      )
      return {
        title: `${matches.length} match(es) for "${args.query}"`,
        output: lines.join("\n"),
        metadata: { count: matches.length, query: args.query },
      }
    }),
  },

  note_delete: {
    description:
      "Delete a note by id. Permanent. Use only when a note is wrong or obsolete; prefer appending corrections otherwise.",
    args: {
      id: z.string().describe("Note id"),
    },
    run: guarded("note_delete", (args) => {
      const note = db.deleteNote(args.id)
      if (!note) {
        return {
          title: "Note not found",
          output: `No note with id ${args.id}.`,
          metadata: { error: true, notFound: true },
        }
      }
      return {
        title: `Deleted [${note.type}] ${note.title}`,
        output: `Deleted [${note.type}] "${note.title}" (${note.id}).`,
        metadata: { id: note.id, deleted: true },
      }
    }),
  },
}
