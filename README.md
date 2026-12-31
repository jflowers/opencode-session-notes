# opencode-session-notes

opencode plugin: persistent session notes and plans with cross-session search.

## Install

OpenCode v1, in `~/.config/opencode/opencode.jsonc` (or a project's `opencode.json`):

```jsonc
{
  "plugin": ["opencode-session-notes"]
}
```

OpenCode v2 names the key `plugins`:

```jsonc
{
  "plugins": ["opencode-session-notes"]
}
```

The plugin also loads its `session-notes` skill (when and how to use the note
tools); there is nothing to link into `~/.config/opencode`.

## Supported OpenCode versions

One package serves both majors:

- **v1: 1.19.0 or later.** v1 calls the default export's `server()`.
- **v2: 2.6.7**, the version CI tests against (`.github/opencode/v2-pin.json`).
  v2 calls the default export's `setup()`. Later 2.x releases should work, but
  only the pinned one is tested; `@opencode/plugin` is pinned to the same
  version.

Both versions use the same notes database
(`$XDG_DATA_HOME/opencode-session-notes/notes.db`, by default
`~/.local/share/opencode-session-notes/notes.db`), so notes written under one
version can be read, searched and extended under the other. Session titles
come from OpenCode's own `opencode.db`, from v1's `session` table or v2's
`session_v2`.

What differs under v2: the note index reaches the model through v2's session
`context` hook (a system part) rather than v1's trailing context message, and
the compaction prompt gets it through the `compaction` hook. The note tools are
registered as direct tools, not in v2's Code Mode catalog, as they are on v1.

To run the v2 check locally, with a v2 binary:

```bash
npm pack --pack-destination /tmp/pack
bun scripts/v2-e2e.ts /path/to/opencode-v2 /tmp/pack/opencode-session-notes-*.tgz
```

## Releasing

Releases go through [`jflowers/ship`](https://github.com/jflowers/ship)'s shared
npm workflow, the same one the other opencode plugins use, so the pipeline
is fixed in one place. To release:

1. Make sure CI passed on `main`. There is no version bump: `package.json`
   holds `0.0.0-development`, and the release sets the version from the tag.
2. Dispatch the Publish workflow with the tag (don't push tags yourself):

   ```bash
   gh workflow run publish.yml -f tag=vX.Y.Z
   ```

ship's preflight checks the tag (semver, new, newer than the last), that CI
passed on `main`, and that there are unreleased commits, then creates the
tag. The package is published to npm with provenance through trusted
publishing (no token) and the GitHub release is created with generated
notes. A version already on npm is skipped, so a re-run is safe.

npm trusts `publish.yml` by name: renaming it breaks publishing until the
trusted publisher on npmjs.com is updated.
