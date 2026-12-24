# Repository Guidelines

## Project Structure

CAS Snapshot Sync is an Obsidian plugin for desktop and mobile.

- `src/main.ts` registers commands and lifecycle hooks. `src/ui/` contains settings and modals. Keep their styles in the root `styles.css`.
- `src/engine.ts` coordinates sync. Keep three-way merge decisions in `src/merge.ts`, vault access in `src/vault-io.ts`, and remote locking in `src/lock.ts`.
- `src/backend/` contains the S3 and WebDAV implementations of `CloudBackend`, defined in `interface.ts`. Shared types and default settings live in `src/types.ts`.

## Build and Local Development

Use Node.js 22 to match the release workflow. Run commands from the repository root.

- `npm ci` installs dependencies from `package-lock.json`.
- `npm run dev` watches source files and rebuilds `main.js` with inline source maps.
- `npm run typecheck` checks TypeScript without emitting files.
- `npm run build` type-checks and produces a minified `main.js` with esbuild.

Copy `main.js`, `manifest.json`, and `styles.css` into `<vault>/.obsidian/plugins/cas-snapshot-sync/` in a disposable vault. Enable CAS Snapshot Sync in Obsidian. After rebuilding, copy the updated files and reload the plugin.

## Coding Style and Naming

Use strict TypeScript, two-space indentation, double quotes, and semicolons. Use `import type` for type-only imports. Follow kebab-case filenames (`history-modal.ts`), PascalCase types and classes, and camelCase functions and variables. Prefix CSS classes with `snapshot-sync-`. No formatter or linter is configured.

## Testing Guidelines

Run `npm test` for Node regression tests in `tests/sync.test.mjs`. The suite uses in-memory vaults and cloud storage. No coverage threshold is configured. Run `npm run build` and verify affected behavior in Obsidian.

For sync changes, point two test vaults at the same isolated remote path. Sync a note between them, edit it independently in both, then sync again. Check that both versions remain recoverable and test restoration from history. Use separate remote paths for encrypted and unencrypted tests.

## Commits and Pull Requests

Use a short imperative subject, as in `docs: streamline README with usage guide first`. Git history uses the prefixes `feat:`, `fix:`, `docs:`, and `chore:`.

Describe the change, link related issues, and list the backends tested and checks performed. Include screenshots for UI changes. Keep credentials, exported configuration ZIPs, `data.json`, and `sync-state.json` out of commits and PR attachments.
