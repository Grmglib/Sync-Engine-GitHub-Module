# GitHub Backend Module for Sync Engine

Status: implemented (2026-11-08). Steps 1-9 are done, with 71 tests passing and the 7 live tests skipped for lack of a token. Not committed.
- Deviations: Decision 12 (the module waits on rate limits itself), and the Decision 8 and 11 amendments from the Step 3-4 review. Loading and planning were split into `loader.ts` and `batch.ts`. `checkConnection` takes `translate`.
- Pending: Manual checks 0-5, the live test against real GitHub, and the open risks below:
  - Empty-repo detection relies on `size === 0`.
  - `encodeBase64` uses a lot of memory on large files.
  - A `list` that finishes after a commit may restore an older base.

Goal: A Sync Engine module (`github`) that lets an Obsidian vault sync to a branch of a GitHub repository. Each sync becomes a small number of commits, and a commit is never half applied. The module must not lose data when another device pushes at the same time.

Complexity: high. Correctness depends on how the module behaves under concurrency (Step 4). Tests are written in Step 8 (validation). This project has no rule about where tests go, so the template's default applies: tests go in the last steps.

## Starting point

This project is new and standalone. It has no code, no instruction files, no plans and no CI. Its conventions are **inferred** from the upstream monorepo `hesprs/sync-engine` at commit `5fd00285d538883b6ca773b25e266df0ee8dc01b` (2026-11-08), whose `AGENTS.md` and `CONTRIBUTING.md` set the rules for every official module. In this document, "upstream" means that repository at that commit. Read upstream files at `https://github.com/hesprs/sync-engine/blob/5fd00285d538883b6ca773b25e266df0ee8dc01b/<path>`.

**Module contract.** Verified in the upstream docs `docs/src/pages/en/development/develop-a-module.md` and `registration.md`.
- A module is one ESM file whose default export is a class. The class gets a `Context` in its constructor and may declare `readonly moduleSettings`, `start()` and `dispose()`. Every `register*` call returns a cleanup function that `dispose()` must call.
- A backend is registered with `ctx.registerRemoteFs(id, { prettyName, instantiate(request) => RootFs, checkConnection(request) => MaybePromise<void | Error> })`.

**`RootFs` interface.** Verified in upstream `packages/plugin/src/fs/interface.ts`:
- `getUid`, `read`, `readStream`, `write` (returns uid), `writeStream` (returns uid), `delete`, `move`, `mkdir`, `stat`, `exists`, and `list` (recursive, and calls `reporter` for each entry).
- `ListOptions` is `'include' | 'exclude' | 'advance'`.
- Key format: the root is `/`, a file is `a/b.md`, and a folder is `a/b/`. Keys are NFC-normalized.

**SDK.** The npm package `@hesprs/sync-engine-sdk`, latest `3.4.0` (checked on the npm registry). Its only dependency is `obsidian`. Its exports are listed in upstream `packages/plugin/src/sdk/index.ts` and `sdk/dev.ts`:
- Runtime: `digOriginal`, `prefixWrapper`, `pipe`, `chunkSize`, `concurrency`, `settingEntry`, `reactivelyValidate` and others.
- Types: `RootFs`, `FileStat`, `FolderStat`, `Stat`, `Request`, `RequestParam`, `RequestResponse`, `RemoteFsEntry`, `FsWrapperEntry`, `RemoteRequestMiddlewareEntry`, `SettingEntry`, `Translate`, `Translations`, `SelectFromContext`, `Settings`, `ObsidianLanguageCode`, `TranslationResource`, `CallableOrObjectTree`, `Fragment`, `LabelDefinition`, `ListReporter`, `Binary`, `MaybePromise`, `StringKV`.
- `@hesprs/sync-engine-sdk/dev` exports `testKit`, `debugWrapper` and `sha256`. `@hesprs/sync-engine-sdk/tsdown-plugin` exports the build plugin.

**`Request`.** Verified in upstream `docs/src/pages/en/development/request.md`. It is `(url, params?) => Promise<{ text(), bytes(), json(), headers, status }>`, built on Obsidian `requestUrl`, so there are no CORS problems. Backends pass `throw: false` and check `status` themselves (see `webdav/src/webdav/fs.ts` `requestOrThrow`).

**Reference module to copy the structure from:** upstream `packages/webdav/`:
- `src/index.ts`: the module class, with `SelectFromContext<...>` constructor typing and `registerI18n` for `en`, `zh`, `zh-TW` and `ru`. It registers `registerRemoteFs('webdav', …)`, a `registerRemoteRequestMiddleware` that returns `undefined` unless `this.settings.remoteFs === 'webdav'`, a `registerRemoteFsWrapper` that applies `prefixWrapper` when `digOriginal(fs) instanceof WebdavFs`, and `registerSetting`.
- `src/setting.ts`: the settings tree, built with `settingEntry` and `reactivelyValidate`. The password is stored through Obsidian `SecretComponent` and read with `app.secretStorage.getSecret(...)`.
- `src/webdav/auth.ts`: a header-injecting middleware.
- `src/webdav/check-connection.ts`: returns `Error` and never throws.
- `test/fs-webdav.test.ts`: uses `testKit.request(control)` to fake HTTP. `test/mocks.ts` mocks `obsidian` with `mock.module`.

**Other upstream code this plan relies on (verified):**
- `packages/plugin/src/sync/tasks/Upload.ts`: after `remoteFs.write` returns a uid, the record is written immediately (`record.set(key, { local, remote: uid })`). So **`write` must not resolve until the data is durable on the remote.** If a record points at something that was never committed, the next bidirectional sync reads it as "remote deleted" and deletes the local file.
- `packages/plugin/src/modules/Sync.ts` (around line 235): all tasks of a run start together under `Promise.all`.
- `packages/plugin/src/fs/wrappers/optimization.ts`: atoms are grouped per `setTimeout(0)` flush, not per sync. **An optimizer alone cannot produce one commit per sync**, so coalescing has to happen inside the fs (Decision 3).
- `packages/plugin/src/sync/utils/is-changed.ts`: changes are detected only by `uid` equality against the record.
- `packages/plugin/src/sync/conflict-resolve/latest-survive.ts` and `rename-and-keep-both.ts` compare `mtime`. The vault fs (`packages/plugin/src/fs/vault/index.ts`) reads `mtime` and `ctime` from `stat.meta()` when it writes local files.
- `packages/plugin/src/modules/Registrar.ts:165`: `instantiate` is called through `createRemoteFs`, and the result is wrapped by the registered fs wrappers. The record namespace is a hash of `localFs.getUid()~~remoteFs.getUid()` (line 234).
- `packages/plugin/src/fs/middlewares/retry.ts` (priority 2000) retries status codes 408, 425, 429 and 5xx, and honours `retry-after` up to 180 s. It does **not** retry 403. The rate limiter (priority 1000) backs off on 429. Middleware with a lower priority sits closer to the raw request (`docs/src/pages/en/development/file-system.md:108`, same ordering rule).
- `packages/s3/src/s3/fs.ts` `list`: flat listing. `packages/dropbox/src/optimizer.ts`: an example of a module optimizer that replaces the default hierarchical optimizer (priority 10000).

**Upstream helpers that are not on npm** (`@repo/shared` is a private workspace package), to be copied in Step 1:
- `packages/shared/src/path.ts`: `normalizeKey`, `dirname`, `basename`, `stripEndSlash`, `isSub`, `isFolder`.
- `packages/shared/src/error.ts`: `getStatus`, `toError`.
- `packages/shared/src/binary.ts`: `collectStreamToBinary`, `encodeBase64`, `decodeBase64`, `concatBinary`.
- `packages/shared/src/obsidian-mock.spec.ts`: 46 lines, for tests.

**Build and test commands.** There is no local project yet, so these come from upstream `packages/s3/package.json` and `docs/.../develop-a-module.md`:
- `bun run dev` = `MODE=dev bun --bun tsdown`
- `bun run build` = `bun --bun tsdown`
- `bun run check` = `oxlint && oxfmt --check`, plus `tsc --noEmit`, added in Step 1 because no upstream turbo pipeline exists here
- `bun run fix` = `oxlint --silent --fix && oxfmt`
- `bun run tests` = `bun --preload=./test/mocks test`

**Tooling on this machine** (checked on 2026-11-08): `bun` is **not installed**. `node` is at `C:\Program Files\nodejs`. Bun is a prerequisite (see Manual checks 0).

**Not yet read while planning.** The implementer must confirm these:
- Upstream `docs/src/pages/en/development/settings-and-ui.md` (the exact `registerSetting` and `SettingEntry` shape). Copy from `webdav/src/setting.ts` rather than from memory.
- How the core picks among several registered optimizers. Not needed in v1 (Decision 7).
- Whether `instantiate` runs once per sync or is reused across syncs. The design must not depend on it (Decision 5 keys its caches by immutable SHAs).
- Every **GitHub REST API fact** in this plan, listed below, comes from GitHub's public documentation and was not exercised in this session. Step 8's live test confirms the ones marked (L).
  - Endpoints: `GET /repos/{o}/{r}`, `GET/PATCH /git/ref(s)/heads/{branch}`, `GET /git/commits/{sha}`, `GET /git/trees/{sha}?recursive=1` (with a `truncated` flag), `GET /git/blobs/{sha}` with `Accept: application/vnd.github.raw+json`, `POST /git/blobs` (base64), `POST /git/trees` (`base_tree`, entries with `sha`, inline `content`, or `sha: null` to delete), `POST /git/commits`, and `PUT /contents/{path}`.
  - (L) Git Data endpoints return 409 on an empty repository.
  - (L) `PATCH ref` with `force: false` returns 422 when the update is not a fast-forward.
  - (L) Inline tree `content` is stored byte-for-byte as UTF-8.
  - Secondary rate limits apply to content-creating requests (documented as about 80 per minute and 500 per hour) and come back as 403 or 429 with `retry-after`.
  - Files above 100 MB are rejected.

## Decisions

These follow the recommendations unless the owner decides otherwise.

1. **Standalone repository (owner decision, 2026-11-08).** This folder is its own git repository. The layout and lint/format configuration still match `packages/<module>/` upstream, which keeps the code familiar to readers of the upstream modules. Rejected: a fork of the monorepo.
2. **Use the Git Data API, not the Contents API, for every mutation after the first commit.** With the Contents API, each file is its own commit, and parallel `PUT`s race on the ref. The Contents API is used only to create the first commit in an empty repository (Step 3).
3. **Coalesce mutations into commits inside the fs ("group commit").**
   - `write`, `delete`, `move` and `mkdir` turn into change records in a queue. Each call awaits the promise of the commit that contains it.
   - A commit runs after a 250 ms quiet period, or when 2 s have passed since the first queued change, or at 300 changes or 8 MiB of inline content, whichever comes first.
   - Changes queued while a commit is running go into the next commit.
   - `write` resolves only after the ref update succeeds (see Starting point, `Upload.ts`).
   - **Amended for performance (2026-11-08):** a commit now runs at, and takes at most, 2000 changes or 32 MiB of inline content (`COMMIT_MAX_*` in `committer.ts`). Each `createTree` request still carries at most 300 entries or 8 MiB (`TREE_MAX_*`), chained through `base_tree` into one commit.
   - Rejected: per-sync commits via `syncTerminated`. They would resolve `write` before durability, or block tasks until the end of the sync.
4. **The uid is the git blob SHA-1**, computed locally as `SHA-1("blob " + byteLength + "\0" + bytes)` with `crypto.subtle`. After every commit, the new tree is re-read once, and the SHA the server reports is the uid that gets returned. A mismatch is logged and the server value wins, so records always match what `list` reports later.
   - **Amended for performance (2026-11-08):** the module no longer reads the committed tree back.
     - Why: on a large repository, reading the whole recursive tree after every commit dominated sync time.
     - Evidence that it is safe: the live test (`test-results/live-github.json`) confirmed that inline content keeps the local SHA for ASCII, NFC, NFD, BOM, CRLF and no-final-newline text. Binary SHAs come from the `createBlob` response.
     - What replaces it: the post-commit snapshot is the attempt's head patched in memory with the applied changes (`Snapshot.patched`).
5. **Snapshot cache keyed by immutable SHAs.**
   - Every `list`, `stat` and `exists` call starts with `GET ref` (1 request).
   - The tree is reused from memory when the tree SHA has not changed, and so is the manifest blob (Decision 6).
   - `read(key, stat)` fetches the blob by `stat.uid` directly, with no path lookup.
6. **One reserved metadata file holds mtimes, ctimes and empty folders.** Git keeps neither.
   - Path: `.sync-engine-github/manifest.json` at the repo root.
   - Shape: `{ "version": 1, "files": { "<repo path>": { "mtime": "<ms>", "ctime": "<ms>" } }, "folders": ["<repo path>/"] }`.
   - It is rewritten inside each commit as inline content. Every commit attempt rebuilds it from the latest head's copy plus this batch's patch.
   - The reserved folder is hidden from `list`. Writes under it are rejected.
   - Files that have no manifest entry (for example, edited on github.com) get `mtime` = the head commit's committer date.
   - Rejected: `.gitkeep` marker files, which collide with real vault files and still give no mtime. Also rejected: per-file commit-history lookups, which cost one request per file.
7. **No custom batch optimizer in v1.** The default hierarchical optimizer keeps parent-before-child ordering, and the committer already coalesces whatever runs concurrently. The cost is roughly one commit per folder depth level on a first sync. A custom optimizer is listed under Out of scope.
8. **Text files are sent inline and binary files as blobs.**
   - A file counts as text when `new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })` decodes it and it contains no `\0` byte. Text goes as `content` in `POST /git/trees`, which costs no blob request and keeps the content-creation rate limit manageable on a first sync.
   - Every other file goes through `POST /git/blobs` (base64) when `write` is called, before it is queued, so a failure belongs to that one file.
   - **Amended after the Step 3-4 review (2026-11-08):** only text files of 1 MiB or less go inline. Larger text files also use `createBlob`, so one oversized tree request cannot fail an entire batch on every sync.
9. **Size limit (amended 2026-11-09).** A fixed 95 MiB upload cap protects against GitHub's 100 MiB limit. The user configures file exclusion through Sync Engine's **Max file size** setting; the module has no separate size setting, and previously saved module size settings are ignored.
   - A larger write is rejected before any network call, with a translated error.
   - `readStream` and `writeStream` buffer the whole file, because the API has no ranged reads or chunked uploads. That is acceptable under the cap.
10. **Authentication uses a fine-grained personal access token** restricted to one repository, with "Contents: read and write" and "Metadata: read". It is stored through `SecretComponent` / `app.secretStorage`, like the WebDAV password. OAuth device flow is out of scope.
11. **Optimistic concurrency per path.**
   - At commit time, if the head moved since the snapshot, the module re-reads the new head tree.
   - For every change, the path's current SHA in the new head must equal the SHA the snapshot had, or be absent if the snapshot had it absent. A change that fails this check is rejected with `Error('Remote changed since listing: <key>')`, and the rest of the batch continues.
   - Data overwritten by a race is never lost from git history in any case.
   - **Amended after the Step 3-4 review (2026-11-08):**
     - A folder delete carries the `{path, sha}` set the listing saw under that folder. It is rejected if the head has any other file there, or a different SHA.
     - A delete whose file is already gone from the head succeeds (idempotent, per the `RootFs` contract).
     - An upsert whose content already equals the head's succeeds.
     - Folder operations match children by NFC key, so NFD/NFC twin folders are treated as one folder.
12. **Retrying rate limits.** A module middleware (priority 309, inside the core retry at 2000) waits for GitHub's rate limits itself. It then rewrites any rate limit still active into status 429 with `retry-after`, so the core rate limiter widens its pacing.
   - **Deviation found during execution (2026-11-08):** the upstream core retry passes `retry-after` (seconds) to Obsidian's global `sleep()`, which takes milliseconds (`packages/plugin/src/fs/middlewares/retry.ts:27`). A 60 s wait therefore becomes 60 ms, so the core retry cannot be relied on to wait.
   - **Amended after a stalled first sync (2026-11-08):** waits were silent, multiplied by the core retry re-entering the middleware, and not cancellable, so a cancelled sync could not terminate. The middleware now:
     - waits only up to 60 s, at most 2 times;
     - gives up with `retry-after` ≥ 181 s, so the core retry returns at once;
     - aborts its waits when the module receives `syncCanceled`;
     - logs each wait to the console and to the Sync Engine log (`logSync`).
     The committer logs every commit with its change count and duration.
13. **Settings.** `owner`, `repo`, `branch` (default `main`), `token` (secret name), `baseDirectory` (default `/`, applied with `prefixWrapper` exactly like WebDAV), `commitMessage` (default `Sync Engine: {device} - {changes} change(s) - {date} {time}`) and `deviceName` (default empty). The message accepts `{device}`, `{changes}`, `{date}` and `{time}`. Date and time use the device's local timezone. The file size cap is internal (Decision 9).
14. **Documents and code are in English.** Upstream requires English, and this project has no other language policy.
15. **No AI attribution anywhere (owner decision, 2026-11-08).** Commits, co-author trailers (`Co-Authored-By`), PR descriptions, release notes and code must not name any AI agent or tool. The author is the owner's own git identity. This overrides any default attribution an agent tool would add.
16. **Distribution through this repository's GitHub Releases (owner decision, 2026-11-08).**
   - Each release, tagged `v<version>`, carries two assets: `github.js` and `modules.json`.
   - `main` in `modules.json` points to the versioned asset `https://github.com/<owner>/<repo>/releases/download/v<version>/github.js`, so `integrity` always matches the file it names.
   - Users add the module source URL `https://github.com/<owner>/<repo>/releases/latest/download/modules.json`. That URL always serves the newest release's `modules.json`, which is how auto-update finds new versions.

## Model and effort

| Step | Model tier | Reasoning effort | Why |
| --- | --- | --- | --- |
| 1. Scaffold the project | mid | low | Config copied from named upstream files. Windows script quirks need judgment. |
| 2. Build the GitHub API client and middlewares | mid | medium | Typed endpoint wrappers and error mapping that follow a written spec. |
| 3. Implement snapshot, listing and reads | mid | high | Tree, manifest and folder synthesis, plus the reporter traversal. Many edge cases, all specified. |
| 4. Implement the group-commit writer | top | high | Concurrency, retries and durability. A mistake here causes silent data loss. |
| 5. Wire the module entry and checkConnection | mid | medium | Follows `webdav/src/index.ts` closely. |
| 6. Add settings and i18n | mid | low | Copies the `webdav/src/setting.ts` pattern. |
| 7. Add the release script and module source | small | low | Mechanical, uses the SDK `sha256`. |
| 8. Validation | mid | high | A fake GitHub server and failure-mode tests from a written scenario list. |
| 9. Documentation | small | low | README and changelog from the plan. |

Review: top (Opus) on the Step 3-4 diff before Step 5.

Estimated cost: 1 step at top tier, 6 at mid, 2 at small, plus one top-tier review pass.

## Steps

### 1. Scaffold the project

- Create the following, at the root of `C:\Users\Gabriel\Documents\GitHub\Sync-Engine-GitHub-Module` unless a path says otherwise:
  - `package.json`:
    - Fields: `"name": "github"`, `"version": "0.0.1"`, `"private": true`, `"license": "MIT"`, `"type": "module"`.
    - `contributors`: `[{ "name": "<owner name>", "github": "<owner login>" }]`, a placeholder for the owner to fill.
    - Scripts: `dev` = `MODE=dev bun --bun tsdown`, `build` = `bun --bun tsdown`, `check` = `tsc --noEmit && oxlint && oxfmt --check`, `fix` = `oxlint --silent --fix && oxfmt`, `tests` = `bun --preload=./test/mocks test`.
    - devDependencies, at the same ranges as upstream root `package.json`: `@hesprs/sync-engine-sdk` `3.4.0` (exact), `tsdown` `^0.23.7`, `typescript` `^6.0.3`, `oxlint` `^1.92.0`, `oxlint-tsgolint` `^7.0.2006`, `oxfmt` `^0.77.0`, `obsidian` `^1.14.4`, `@types/bun` `^1.4.4`.
  - `tsconfig.json`: merge upstream root `tsconfig.json` with `packages/s3/tsconfig.json`, so it gets `paths` `{ "@/*": ["./src/*"], "@": ["./src"] }`, `types: ["bun"]`, and `include` `["src/**/*.ts", "test/**/*.ts", "tsdown.config.ts", "scripts/**/*.ts"]`.
  - `tsdown.config.ts`: copy from upstream `packages/s3/tsdown.config.ts`.
    - Entry: `{ github: 'src/index.ts' }`. Drop the `hash-wasm` alias.
    - Replace `syncEngineModule(moduleCatalog)` with `syncEngineModule({ name: 'GitHub', icon: 'github', description: 'Sync your vault to a GitHub repository.', version: '0.0.1' })`. If Obsidian's Lucide set has no `github` icon, use `git-branch`.
  - `.oxlintrc.json` and `.oxfmtrc.json`: copied verbatim from the upstream root.
  - `.gitignore`: `node_modules/`, `dist/`.
  - `LICENSE`: MIT, with the owner as copyright holder.
  - `src/shared/path.ts`, `src/shared/error.ts`, `src/shared/binary.ts`: copy **only** the functions listed in Starting point from upstream `packages/shared/src/`. Each file starts with `// Copied from hesprs/sync-engine packages/shared/src/<file> at 5fd0028, MIT License, Copyright (c) Hēsperus.`
  - `test/obsidian-mock.ts`: copy of upstream `packages/shared/src/obsidian-mock.spec.ts` with the same header.
  - `test/mocks.ts`: `mock.module('obsidian', () => ObsidianMock)`, as in upstream `packages/webdav/test/mocks.ts`.
  - `AGENTS.md`: these upstream rules, for later agents:
    - No Node.js APIs in `src/`.
    - Sentence case in UI text.
    - `undefined`, never `null`.
    - Structural `SelectFromContext` typing instead of `Context`.
    - The comment style from upstream `docs/src/pages/en/deep-dive/discipline.md` ("Code Style").
    - The commands above.
    - Decision 15 (no AI attribution in commits, co-author trailers, PRs, release notes or code).
    - The release flow from Decision 16.
  - `src/index.ts`: placeholder `export default class GitHub {}`, so the build runs.
- Failure modes (written before the code):
  - `MODE=dev` prefix not understood on Windows → run scripts with `bun run`, which uses Bun Shell. Never use `npm run`.
  - SDK type imports fail to resolve → check `node_modules/@hesprs/sync-engine-sdk/dist/index.spec.d.ts` exists. Do not edit SDK files.
- Model and effort: mid (Sonnet) / low. Copying config from named files, with a little judgment for Windows.
- Done when: `bun install` succeeds, `bun run build` produces `dist/github.js` starting with a `/*!` metadata comment, and `bun run check` exits 0.

### 2. Build the GitHub API client and middlewares

- `src/github/api.ts`: `class GitHubApi`.
  - Constructor: `{ owner, repo, request }`, with `request: Request`.
  - Base URL `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`. Every call passes `throw: false`.
  - Methods, each returning parsed JSON typed with local `type` aliases:
    - `getRepo()` → `{ size, default_branch, permissions?: { push: boolean } }`
    - `getRef(branch)` → `{ object: { sha } }`, or `undefined` on 404 or 409
    - `getCommit(sha)` → `{ tree: { sha }, committer: { date } }`
    - `getTree(sha, recursive)` → `{ sha, truncated, tree: Array<{ path, mode, type: 'blob' | 'tree' | 'commit', sha, size? }> }`
    - `getBlobRaw(sha)` → `Binary` (`Accept: application/vnd.github.raw+json`)
    - `createBlob(bytes)` → `{ sha }`, with base64 via `encodeBase64` from `src/shared/binary.ts`
    - `createTree(baseTree, entries)` → `{ sha }`. An entry is `{ path, mode: '100644', type: 'blob', sha: string | null } | { path, mode: '100644', type: 'blob', content: string }`
    - `createCommit(message, tree, parents)` → `{ sha }`
    - `updateRef(branch, sha)` → `'ok' | 'not-fast-forward'` (`force: false`; 422 maps to `'not-fast-forward'`)
    - `putContents(path, contentBase64, message, branch)` → `{ commit: { sha } }`, used only for empty-repo initialization
  - Any other status ≥ 300 throws `GitHubApiError extends Error` with `status`, the response's `message` field, and `documentation_url`. `getStatus` from `src/shared/error.ts` must read the status.
- `src/github/auth.ts`: `githubAuthMiddleware(request, token): Request`. Merges the headers `Authorization: Bearer <token>`, `Accept: application/vnd.github+json` (unless the caller set `Accept`) and `X-GitHub-Api-Version: 2022-11-28`, following the shape of upstream `webdav/src/webdav/auth.ts`.
- `src/github/rate-limit.ts`: `githubRateLimitMiddleware(request): Request`.
  - Applies when the response is `403` or `429` **and** either `retry-after` is present or `x-ratelimit-remaining === '0'`.
  - `seconds` = `retry-after`, or `max(1, x-ratelimit-reset - now/1000)`, or 60 when neither is usable.
  - If `seconds <= 180`, it waits `seconds * 1000` ms with `setTimeout` and repeats the request, at most 3 waits in total. It never relies on the core retry to wait (Decision 12).
  - When the wait would exceed 180 s, or after 3 waits, it returns `{ ...response, status: 429, headers: { ...headers, 'retry-after': String(seconds) } }`.
  - All other responses pass through untouched.
- `src/github/paths.ts`: `toRepoPath(key)` (unified key → repo path with no trailing slash, `/` → `''`), `toKey(path, isDir)` (uses `normalizeKey`), and `RESERVED_DIR = '.sync-engine-github'`.
- Failure modes (written before the code):
  - A 404 on a private repo with a bad token is indistinguishable from "repo not found" → the error text says "repository not found or token has no access".
  - The response body is not JSON (HTML error page) → `GitHubApiError` keeps `status` and uses `HTTP <status>` as the message.
  - A 403 that is a permission error, not a rate limit (no `retry-after`, remaining ≠ 0) → must **not** become 429, otherwise it retries forever.
- Model and effort: mid (Sonnet) / medium. Typed wrappers and error mapping that follow an exact list.
- Done when: `bun run check` exits 0 and `src/github/{api,auth,rate-limit,paths}.ts` exist with the members named above.

### 3. Implement snapshot, listing and reads

- `src/github/manifest.ts`: `type Manifest = { version: 1; files: Record<string, { mtime?: string; ctime?: string }>; folders: Array<string> }`. Exports:
  - `parseManifest(bytes | undefined): Manifest`. Invalid or missing input → empty manifest plus a `console.warn`.
  - `serializeManifest(m): string`: stable key order, so unchanged manifests produce identical blobs.
  - `MANIFEST_PATH = '.sync-engine-github/manifest.json'`.
- `src/github/snapshot.ts`: `class Snapshot`, a pure data holder with `headSha`, `treeSha`, `commitDate` (ms), `entries: Map<repoPath, { sha, size }>` (blobs only, reserved dir excluded), `folders: Set<repoPath + '/'>` (synthesized ancestors of every blob plus `manifest.folders`), and `manifest`.
- `src/github/fs.ts`: `export default class GitHubFs implements RootFs`. Constructor `{ owner, repo, branch, commitMessage?, deviceName?, request }`. It builds a `GitHubApi`.
  - `getUid()` → `` `github~${owner}/${repo}~${branch}` ``.
  - `private async loadSnapshot(): Promise<Snapshot>`:
    - `getRef`. If that returns `undefined`, call `initializeIfEmpty()`.
    - Then `getCommit`, then `getTree(treeSha, true)`, memoized by `treeSha`.
    - If `truncated`, fall back to a non-recursive walk: `getTree(sha, false)` per subtree, at most 4 at once, using `concurrency` from the SDK if suitable.
    - Read the manifest blob through `getBlobRaw`, memoized by blob SHA.
    - Submodule entries (`type: 'commit'`) and symlinks (mode `120000`) are skipped with a `console.warn`.
  - `private async initializeIfEmpty()`:
    - `getRepo()`. If `size === 0` (empty repository), call `putContents(MANIFEST_PATH, base64(serializeManifest(empty)), 'Sync Engine: initialize', branch)`.
    - Otherwise throw `Error('Branch "<branch>" not found in <owner>/<repo>')`.
  - `list(key, reporter)`:
    - Load the snapshot.
    - Build the child map for `key` from `entries` and `folders`.
    - Traverse depth-first. Call `reporter({ completed, current, total })` once per entry, with `total` = the number of entries under `key` and `completed` incrementing.
    - Act on the result: `'exclude'` → drop the entry and do not descend; `'include'` → keep it and do not descend; `'advance'` → keep it and descend (folders only; for files it means include).
    - The returned stats exclude `key` itself.
    - `FileStat`: `{ isDir: false, key, uid: sha, size, mtime: Number(manifest mtime) || commitDate, meta: () => ({ mtime: String(mtime), ...(ctime ? { ctime } : {}) }) }`.
    - `FolderStat`: `{ isDir: true, key, meta: () => ({}) }`.
  - `stat(key)`: from a fresh snapshot. Throws `Error('GitHub stat not found for "<key>"')` if the key is absent. `/` always exists once the repo is reachable.
  - `exists(key)`: the same lookup, returning a boolean.
  - `read(key, stat)`: `getBlobRaw(stat.uid)`.
  - `readStream(key, stat)`: `new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } })` over the result of `read`.
  - Keys under `RESERVED_DIR` are never returned. `stat`, `exists` and `read` on them throw or return false.
- Failure modes (written before the code):
  - The empty repo returns 409 from Git Data endpoints → `initializeIfEmpty` runs once, then the load retries once.
  - The tree is truncated (more than about 100k entries or 7 MB) → non-recursive fallback. Covered by a test in Step 8.
  - The manifest is missing or corrupt → fall back to `commitDate`; never throw.
  - Unicode paths written by other git clients may be NFD → `toKey` normalizes to NFC. `toRepoPath` must map back to the **original** repo path from `entries`, not the NFC form, so delete and move hit the real path. Keep a `Map<nfcKey, repoPath>` in the snapshot.
  - A head that moves between `getRef` and `getTree` → no problem, because everything is addressed by SHA.
- Model and effort: mid (Sonnet) / high. Many specified edge cases, but no concurrency.
- Done when: `bun run check` exits 0. A scratch test, kept and extended in Step 8, can list a fake tree with nested folders and the reserved dir hidden.

### 4. Implement the group-commit writer

- `src/github/committer.ts`: `class Committer`, owned by `GitHubFs`.
  - Change types, all of them repo paths:
    - `{ kind: 'upsert'; path; sha; content?: string; meta?: { mtime?: string; ctime?: string }; expect: string | undefined }`
    - `{ kind: 'delete'; path; expect: string }`
    - `{ kind: 'mkdir'; path /* with trailing slash */ }`
    - `{ kind: 'deleteFolder'; path }`
    - `{ kind: 'moveFolder'; from; to }`
  - `enqueue(change): Promise<string | undefined>`. It resolves to the final blob SHA for upserts and to `undefined` otherwise.
- `GitHubFs` mutation methods:
  - `write(key, value, stat)`:
    - `bytes = await value`. Reject keys under `RESERVED_DIR` and sizes over the fixed 95 MiB cap.
    - `sha = gitBlobSha(bytes)` (`src/github/sha.ts`, using `crypto.subtle.digest('SHA-1', …)`, lowercase hex).
    - Text (Decision 8) → `content`. Binary → `await api.createBlob(bytes)`, and assert that the returned SHA equals `sha`.
    - `meta = await stat.meta()`, keeping only `mtime` and `ctime`.
    - `expect` = the current snapshot SHA for that path, or `undefined`.
    - Return `committer.enqueue(...)`.
  - `writeStream`: `collectStreamToBinary` (with the same size check while collecting), then `write`.
  - `delete(key)`:
    - File key → `{ kind: 'delete', expect }` if the file is in the snapshot. If not, resolve right away (idempotent).
    - Folder key → `deleteFolder`.
  - `move(old, new)`:
    - File → `upsert(new, sha of old, expect: snapshot SHA of new)` plus `delete(old)` in **one** change group, so both land in the same commit.
    - Folder → `moveFolder`.
  - `mkdir(key, stat, recursive)`: if the folder already exists in the snapshot, resolve. Otherwise `mkdir`. `recursive` is implicit in git.
- Batching (Decision 3): a timer-driven flush, at most one commit in flight, a `pending` array and an `inFlight` promise. Each commit attempt runs these steps:
  1. `head = getRef`. If `head !== snapshot.headSha`, reload the snapshot at the new head (tree and manifest).
  2. Check each change's `expect` against the current tree (Decision 11). Rejected changes get `Error('Remote changed since listing: <key>')` and are removed from the batch.
  3. Expand `deleteFolder` and `moveFolder` against the current tree into per-path entries (moves reuse SHAs: new path → same SHA, old path → `null`). Then apply the in-batch overlap rules:
     - A delete under a folder deleted in the same batch is subsumed and resolves successfully.
     - A move whose source is under a folder moved in the same batch, to the matching destination, is subsumed.
     - Two upserts of the same path → the later one wins and the earlier one is rejected with `Error('Superseded in the same batch')`.
     - An upsert whose path is an existing folder, or a child of an existing file, with no delete for it in the batch → rejected.
  4. Patch the manifest copy loaded from **this** head: set or remove `files` entries, add `mkdir` folders, remove deleted or moved folders, and move file metadata on moves. Add the manifest as an inline-content entry.
  5. `createTree` in chunks of at most 300 entries or 8 MiB of inline content. Each chunk uses the previous chunk's tree as `base_tree`, and the first chunk uses the head tree. Then `createCommit('Sync Engine: <n> change(s)', lastTree, [head])` and `updateRef`.
  6. `'not-fast-forward'` → go back to step 1, at most 3 attempts in total. After that, reject every change in the batch with `Error('GitHub branch kept moving; try again')`.
  7. Success → `getTree(newCommit.tree, true)` once and build the new snapshot from it. Resolve every upsert with the SHA the **server** reports for its path (Decision 4), and log any difference from the local SHA.
- Failure modes (written before the code). Each one gets a test in Step 8:
  - F1, durability: no `enqueue` promise resolves before `updateRef` returns `'ok'`.
  - F2, concurrent push: `updateRef` returns 422 → the retry rebuilds the tree on the new head and keeps the other device's unrelated changes.
  - F3, same-path race: another device changed a path in this batch → only that change is rejected, and the other device's content stays at the tip.
  - F4, network error mid-commit: after blobs or trees are created but before `updateRef` → reject the whole batch. Orphan blobs are harmless.
  - F5, lost response: `updateRef` succeeded but the response was lost (the request throws) → on the next attempt, if `getRef` equals the commit SHA this attempt created, treat it as success.
  - F6, cancellation: a request rejected by the core cancellation middleware → reject the batch. The next sync re-plans.
  - F7, `dispose()` while changes are pending → reject them with `Error('GitHub module unloaded')`.
  - F8, oversize or reserved path → reject before any network call.
  - F9, manifest conflict: always re-derived from the head of the current attempt, never from an older copy.
  - F10, empty batch after rejections → no commit is made.
- Model and effort: top (Opus) / high. Concurrency and durability invariants, where mistakes silently lose data.
- Done when: `bun run check` exits 0. `src/github/committer.ts` and `src/github/sha.ts` exist, and `GitHubFs` implements every `RootFs` method with no `throw new Error('not implemented')` left.

### 5. Wire the module entry and checkConnection

- `src/github/check-connection.ts`: `checkConnection({ owner, repo, branch }, request): Promise<void | Error>`.
  - `getRepo()`:
    - 401 → `Error(translate('invalidToken'))`.
    - 404 → `Error(translate('repoNotFound'))`.
    - `permissions.push === false` → `Error(translate('noWriteAccess'))`.
  - Then `getRef(branch)`:
    - `undefined` and `size === 0` → OK (it will be initialized on the first sync).
    - `undefined` and `size > 0` → `Error(translate('branchNotFound'))`.
  - The function never throws. Wrap it in `try` and return `toError(error)`, as upstream `webdav/src/webdav/check-connection.ts` does.
- `src/index.ts`: `export default class GitHub`, modelled on upstream `packages/webdav/src/index.ts` minus the `migrateEndpoint` code.
  - Constructor typed with `SelectFromContext<{ translate, registerRemoteFs, app, registerRemoteFsWrapper, registerSetting, registerI18n, registerRemoteRequestMiddleware, settings, saveSettings, … }>`. It registers i18n for `en` only in v1.
  - `moduleSettings: GitHubSettings = { owner: '', repo: '', branch: 'main', token: '', baseDirectory: '/', commitMessage: 'Sync Engine: {device} - {changes} change(s) - {date} {time}', deviceName: '' }`.
  - `start()` registers:
    - `registerRemoteFs('github', { checkConnection, instantiate: (request) => new GitHubFs({ ...guard(), request }), prettyName: () => translate('github') })`. `guard()` throws `translate('pleaseConfigureAccount')` when `owner`, `repo` or the token is empty.
    - Auth middleware at priority 307 and rate-limit middleware at priority 309. Both return `undefined` unless `this.settings.remoteFs === 'github'`. The token comes from `app.secretStorage.getSecret(this.moduleSettings.token)`.
    - `registerRemoteFsWrapper({ apply: (fs) => digOriginal(fs) instanceof GitHubFs ? prefixWrapper(fs, normalizeKey(baseDirectory, true) || '/') : undefined, priority: 6338 })`.
    - `registerSetting` with Step 6's factory, priority 838.
  - `dispose()` calls every cleanup.
- Failure modes (written before the code):
  - The module is loaded while another backend is selected → the middlewares must return `undefined` (check `settings.remoteFs`).
  - The token secret is missing from `secretStorage` (new device) → `pleaseConfigureAccount`, never a request without auth.
  - The priorities collide with another module → 307, 309, 6338 and 838 are unused by the upstream modules at commit `5fd0028`. Checked while planning: upstream uses 303–306, 604, 683, 692, 749, 803, 5998, 6298, 6318 and 6418. Re-check if the SDK version changes.
- Model and effort: mid (Sonnet) / medium. Follows `webdav/src/index.ts` closely.
- Done when: `bun run build` produces `dist/github.js`, and `grep -c "registerRemoteFs('github'" src/index.ts` prints 1.

### 6. Add settings and i18n

- `src/i18n.ts`: `export const en: GitHubTranslations`, with keys `github`, `owner`, `ownerDescription`, `repo`, `repoDescription`, `branch`, `branchDescription`, `token`, `tokenDescription` (names the fine-grained scopes from Decision 10), `baseDirectory`, `baseDirectoryDescription`, `commitMessage`, `commitMessageDescription`, `deviceName`, `deviceNameDescription`, `pleaseConfigureAccount`, `invalidToken`, `repoNotFound`, `noWriteAccess`, `branchNotFound`, `fileTooLarge`. All text in sentence case.
- `src/setting.ts`: a copy of the structure of upstream `packages/webdav/src/setting.ts`.
  - One group headed `translate('github')`.
  - Text inputs for owner, repo and branch, trimmed on blur. A `SecretComponent` for the token, as WebDAV does for its password. Base directory normalized with `normalizeKey(value, true) || '/'`. Text inputs for the commit message and device name. File size filtering is configured in Sync Engine.
  - Every change calls `saveSettings()`.
- Failure modes (written before the code):
  - The user pastes `https://github.com/o/r` into the owner field → accept it, split it into owner and repo, and fill both.
  - An existing installation has a saved module size setting → ignore it; use Sync Engine's size filter and the fixed upload cap.
- Model and effort: mid (Sonnet) / low. Copies an existing pattern.
- Done when: `bun run check` exits 0 and every `translate('<key>')` used in `src/` has a matching key in `en` (`grep -o "translate('[a-zA-Z]*')" -r src | sort -u` compared with the keys of `en`).

### 7. Add the release script and module source

- `scripts/release.ts`, run with `bun scripts/release.ts <owner>/<repo>`:
  - Read `version` from `package.json`.
  - Read `dist/github.js` and compute `integrity` with `sha256` from `@hesprs/sync-engine-sdk/dev`.
  - Write `dist/modules.json` as an array with one `ModuleMeta`: `id: 'github'`, `name`, `version`, `description`, `icon`, `integrity`, and `main` = `https://github.com/<owner>/<repo>/releases/download/v<version>/github.js` (Decision 16). The schema is in upstream `docs/src/pages/en/development/distribution.md`.
- Add `"release": "bun run build && bun scripts/release.ts"` to `package.json`.
- `.github/workflows/release.yml`:
  - Triggered on tags matching `v*`.
  - Steps: `oven-sh/setup-bun`, then `bun install --frozen-lockfile`, `bun run check`, `bun run tests`, and `bun run release ${{ github.repository }}`.
  - Fail if the tag is not `v` + the `package.json` version.
  - Create the release and upload `dist/github.js` and `dist/modules.json` with `gh release create "$GITHUB_REF_NAME" dist/github.js dist/modules.json --generate-notes`, using `GH_TOKEN: ${{ github.token }}` and `permissions: contents: write`.
- Failure modes (written before the code):
  - `dist/github.js` is missing → exit 1 with a message.
  - The integrity is computed before minification → the script must hash the file exactly as it will be served.
  - The tag and the `package.json` version differ → the workflow fails before uploading anything.
  - The `<owner>/<repo>` argument is missing or malformed → exit 1.
- Model and effort: small (Haiku) / low. Mechanical, with a documented API.
- Done when: `bun run release octo/example` writes `dist/modules.json`, whose `integrity` is 64 hex characters and whose `main` ends with `/releases/download/v0.0.1/github.js`. `.github/workflows/release.yml` exists.

### 8. Validation

- Model and effort: mid (Sonnet) / high. A fake server plus a written list of failure scenarios, and the assertions must be precise.
- `test/fake-github.ts`: an in-memory GitHub plugged into `testKit.request(control)` from `@hesprs/sync-engine-sdk/dev`.
  - It stores real blob SHAs computed with `gitBlobSha`, trees, commits and one branch ref, and implements exactly the endpoints of Step 2.
  - Test hooks: `pushFromOtherDevice(changes)`, `failNext(endpoint, status | 'network')`, `secondaryLimitOnce()`, `truncateTrees(true)`, `emptyRepo()`, and `requestLog`.
- `test/fs-github.test.ts`, one test per item:
  - list: nested folders are synthesized, the reserved dir is hidden, and the `include`, `exclude` and `advance` reporter semantics hold. The truncated-tree fallback gives the same result. NFD paths come back as NFC keys, and a delete hits the original path.
  - stat, exists and read: a missing key throws or returns false, and `read` uses `stat.uid`.
  - mtime: comes from the manifest, falls back to the commit date, and survives a corrupt manifest.
  - F1: with a deferred `updateRef`, no `write` promise has resolved (`testKit.deferred`, `flush`).
  - Coalescing: 50 concurrent `write`s produce exactly 1 commit, and every returned uid equals the server tree SHA.
  - F2: a push from another device during the commit leads to one retry, and the final tree contains both devices' files.
  - F3: a same-path race rejects only that change, and the other device's content stays at the tip.
  - F4 and F5: a network failure before `updateRef` rejects everything and leaves the ref unchanged. A lost `updateRef` response with the ref already advanced is treated as success.
  - F7: `dispose` rejects pending changes.
  - F8: an oversize file or reserved path is rejected, and `requestLog` is empty.
  - Folders: `mkdir` of an empty folder shows up in `list` after reload. `deleteFolder` and `moveFolder` handle all children and the manifest. Subsumption rules apply.
  - Empty repo: the first `list` initializes the repo and returns `[]`. A missing branch on a non-empty repo throws `branchNotFound`.
  - Text versus binary: a UTF-8 file with a BOM goes inline with the BOM kept. A PNG goes through `createBlob`.
  - Rate limit:
    - A 403 with `retry-after: 1` followed by a 200 → the middleware waits about 1 s and returns the 200.
    - Four consecutive limited responses → it returns a 429 with `retry-after` after 3 waits.
    - `retry-after: 600` → it returns a 429 immediately, without waiting.
    - A 403 without rate-limit headers stays unchanged.
    - Use fake timers or `retry-after: 1` so the test runs quickly.
  - checkConnection: 401, 404, no push permission, branch missing on an empty repo (OK), branch missing on a non-empty repo.
- `test/live-github.test.ts`:
  - Skipped unless `GITHUB_TEST_TOKEN` and `GITHUB_TEST_REPO` (`owner/repo`, a throwaway private repo) are set.
  - Uses a real `Request` built on `fetch`, mapped to the `RequestResponse` shape.
  - Confirms the (L) facts:
    - The inline content SHA equals the local `gitBlobSha` for ASCII, accented NFC text, a BOM file and CRLF text.
    - 422 on a non-fast-forward `updateRef`.
    - 409 on an empty repo, if the repo can be emptied. If not, this check is skipped with a note.
    - Raw blob read of a 10 MB binary.
  - Writes its findings to `test-results/live-github.json`.
- Commands: `bun run check`, `bun run tests`, and `GITHUB_TEST_TOKEN=… GITHUB_TEST_REPO=… bun run tests` for the live test.
- Artifacts: the `bun run tests` output and `test-results/live-github.json`. Add `test-results/` to `.gitignore`.

### 9. Documentation

- Model and effort: small (Haiku) / low. Prose that follows the plan.
- `README.md`:
  - What the module does, and its limits (size cap, no LFS, no ranged reads, one commit per batch).
  - How to create the fine-grained token (scopes from Decision 10).
  - Install, either from file (`dist/github.js` through "Install module from file") or from a source URL.
  - The settings.
  - The manifest file and why `.sync-engine-github/` exists.
  - Mixing with the encryption module: it works because it wraps the fs, but encrypted file names are opaque in the repo.
  - The dev loop from upstream "Build A Feedback Loop", with the Windows `mklink /J` variant.
- `CHANGELOG.md`: `## 0.0.1` with the feature list.
- In this plan, change `Status:` to `implemented (<date>)` and list any deviations.

## Constraints to respect

- Upstream `AGENTS.md` conventions, which this project adopts:
  - No Node.js APIs in `src/` (mobile). Use `crypto.subtle`, `TextEncoder`, `TextDecoder`, `ReadableStream` and `btoa`/`atob` only.
  - Sentence case in UI.
  - `undefined`, never `null`, except the literal `sha: null` that the GitHub API requires in tree entries. Mark that line with `// oxlint-disable-next-line unicorn/no-null`, as upstream `optimization.ts` does.
  - Structural `SelectFromContext` typing.
- Upstream `discipline.md` normalization rules: keys are NFC once, at the point of entry (`toKey`). Sizes are bytes and times are millisecond integers. GitHub is a single-provider API, so beyond keys, nothing else is normalized.
- Every network call goes through the injected `Request`, never `fetch` or `requestUrl` directly, so the core retry, rate limiter, cancellation and custom headers apply. The only exception is the live test harness.
- Module-specific behavior stays in this module. Nothing here may require changes to Sync Engine core.
- Commits: use the upstream format `<title>(<scope>): <message>`, with the owner as author. Decision 15 applies: no AI names or `Co-Authored-By` trailers for AI tools.
- Do not touch: `node_modules/`, `dist/`, `bun.lock` (except in Step 1 and when a step changes dependencies), the SDK's `.d.ts` files, or any upstream checkout.

## Manual checks (pending until the owner confirms)

0. Install Bun on Windows (`powershell -c "irm bun.sh/install.ps1 | iex"`) and confirm `bun --version` works. Report the version.
1. Create a **private** throwaway repo and a fine-grained token limited to it (Contents read/write). Run the live test. Report the contents of `test-results/live-github.json`.
2. In a test vault with Sync Engine installed, install `dist/github.js` through "Install module from file". Select the GitHub backend, fill in the settings, and run "check connection". Expected: success. Report any error text.
3. Sync a vault with nested folders, an empty folder and an image. Expected: a few commits on github.com, and the empty folder listed in `.sync-engine-github/manifest.json`. Report the commit count.
4. On a second device (mobile if possible), sync the same repo. Edit the same note on both devices, then sync both. Expected: the chosen conflict strategy runs, and no file is silently lost. Report what happened.
5. Edit a note directly on github.com and sync. Expected: the note downloads, with the commit date as its mtime.

## Risks

- The GitHub API facts marked (L) are unverified. If inline `content` changes bytes (for example CRLF), Decision 4 still keeps records correct, because the server SHA wins, but the text would be altered. Fallback: send every file through `createBlob`, at the cost of the rate limit on first sync.
- Secondary rate limits on a first sync of a large vault with many attachments, since each binary is one `createBlob`. Mitigations: the core rate limiter plus the 403→429 translation. The README documents a "first sync of large vaults may take hours" caveat.
- `crypto.subtle` must be available in Obsidian mobile. It is expected in its secure webview context. Manual check 4 confirms it.
- The manifest grows with the vault: about 60 bytes per file, so roughly 600 KB at 10k files, rewritten each commit. That is acceptable, and compressed git deltas keep history small. Revisit above 50k files.
- Case-only renames, and paths that differ only by case, on case-insensitive local file systems are not handled specially. The behavior matches the other upstream backends.
- Hierarchical ordering gives several commits on a first sync with deep folders (Decision 7).

## Out of scope

- A custom batch optimizer that removes the per-depth commits (the follow-up once Manual check 3 shows the commit count).
- OAuth / GitHub App authentication, GitHub Enterprise Server base URLs, and Git LFS.
- Ranged reads, chunked uploads, and files over 95 MiB.
- Translations other than `en`.
- Contributing the module to the upstream monorepo (Decision 1).
- GitHub Pages or any hosting other than Releases (Decision 16).

## Done when

- [ ] `bun install`, `bun run build` and `bun run check` succeed. `dist/github.js` starts with the `/*!` metadata block.
- [ ] `bun run tests` passes with every scenario listed in Step 8, including F1–F10 where applicable.
- [ ] The live test passes against a throwaway repo, and `test-results/live-github.json` records the (L) facts.
- [ ] `bun run release <owner>/<repo>` produces a valid `dist/modules.json`, and the release workflow exists.
- [ ] `git log` shows no AI names or AI `Co-Authored-By` trailers.
- [ ] `README.md` and `CHANGELOG.md` exist, and this plan's status is updated.
- [ ] Manual checks 0–5 are reported by the owner.
