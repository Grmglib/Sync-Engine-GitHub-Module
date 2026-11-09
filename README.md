# GitHub module for Sync Engine

A Sync Engine module (`github`) that syncs an Obsidian vault to a branch of a GitHub repository. It is independent from the official Sync Engine module list: install it from this repository's releases, not from the official catalog.

## What it does

- Stores each sync as a small number of commits on one existing branch.
- Never leaves a commit half applied: a commit is either fully on the branch or not at all.
- Does not lose data when another device pushes to the same branch at the same time. A change that collides with a newer remote change for the same file is rejected, and the newer remote content stays at the tip.

### Limits

- **Size cap.** Files larger than `maxFileSizeMb` (default 50 MB, maximum 95 MB) are not uploaded. GitHub rejects files over 100 MB.
- **Text and binary files.** UTF-8 text files of 1 MiB or less are sent inline in the tree. Larger text files and all binary files are uploaded as blobs.
- **No Git LFS.** Files are stored as regular git blobs.
- **No ranged reads.** GitHub has no ranged reads or chunked uploads, so a stream read or write buffers the whole file.
- **Commits are batched.** A sync does not make exactly one commit. Changes made close together are grouped into one commit, and a large batch is split into several.
- **First sync of a large vault may be slow.** GitHub limits how fast content can be created. A first sync with many attachments can take a long time, and the module waits when GitHub asks it to.
- **Metadata.** Git does not store modification times or empty folders. See [The manifest file](#the-manifest-file).

## Create the token

1. Create a **private** repository for the vault, or use an existing one. The branch must already exist, unless the repository is completely empty. An empty repository is initialized on the first sync.
2. Open GitHub **Settings > Developer settings > Personal access tokens > Fine-grained tokens** and generate a new token.
3. Set **Repository access** to _Only select repositories_ and choose that one repository.
4. Under **Repository permissions**, set **Contents** to _Read and write_ and **Metadata** to _Read-only_. Leave everything else unset.
5. Copy the token and paste it into the module's **Token** setting. Obsidian stores it in its secret storage, not in the settings file.

## Install

Choose one of these two ways.

**From the release asset.** Download `github.js` from the latest release, then in Sync Engine choose **Install module from file** and select it.

**From the module source URL.** Add this source URL in Sync Engine's module settings:

```
https://github.com/<owner>/<repo>/releases/latest/download/modules.json
```

This URL always serves the newest release, so Sync Engine can offer updates. Replace `<owner>/<repo>` with the owner and name of this repository.

Then select **GitHub** as the remote backend.

In **Features**, keep **Asymmetric storage** turned off. The GitHub module rejects attempts to enable it and blocks connection checks and remote requests while it is enabled. If a repository already uses asymmetric storage, follow Sync Engine's storage migration instructions before switching to symmetric storage; the module does not convert existing data automatically.

## Settings

All settings are in the **GitHub** group.

| Setting | Default | Description |
| --- | --- | --- |
| Owner | empty | The user or organization that owns the repository. Pasting a repository URL fills in both owner and repository. |
| Repository | empty | The repository name, without the owner. |
| Branch | `main` | The branch to sync to. It must exist, unless the repository is empty. |
| Token | empty | The name of the secret that holds the fine-grained token. Use the **Token** field to enter it. |
| Base directory | `/` | The folder in the repository that the vault is synced to. `/` is the repository root. |
| Maximum file size (MB) | 50 | Files larger than this are not uploaded. The value is clamped to 1 to 95. |

Use **Check connection** after filling in the settings. It checks the token, repository access, write permission and the branch.

## The manifest file

Git stores neither modification times, creation times nor empty folders, but Obsidian needs them. The module keeps them in `.sync-engine-github/manifest.json` at the repository root:

```json
{
  "version": 1,
  "files": { "notes/a.md": { "mtime": "1762600000000", "ctime": "1762600000000" } },
  "folders": ["empty-folder/"]
}
```

- `files` holds the `mtime` and `ctime` of each file, in milliseconds.
- `folders` lists folders that have no file in them, so empty folders survive a round trip.

The module rewrites the manifest in each commit. Files that have no manifest entry, for example files edited directly on github.com, use the date of the latest commit as their modification time. The `.sync-engine-github/` folder is hidden from Sync Engine, and writes into it are rejected. Do not edit the file by hand.

## Using it with the Encryption module

The module works with the Encryption module because it wraps the remote file system like any other backend. Encrypted file names are opaque in the repository, so you cannot read the real paths on github.com.

## Development

Requirements: [Bun](https://bun.sh). On Windows, install it with `powershell -c "irm bun.sh/install.ps1 | iex"`.

```sh
bun install
bun run dev
```

Keep `bun.lockb` and `bunfig.toml` in version control. The binary lockfile avoids a Bun 1.4.4 text lockfile resolution error caused by the SDK's published `obsidian: "catalog:"` dependency. Do not convert it to `bun.lock` until that issue is fixed. CI installs dependencies with `bun install --frozen-lockfile`.

`bun run dev` builds `dist/github.js` without cleaning `dist/`. To try the build in a vault, link the vault's module folder to `dist/`:

- macOS and Linux: `ln -s "<vault>/.obsidian/plugins/sync-engine/modules" dist`
- Windows, in Command Prompt, after removing the `dist` folder: `mklink /J dist "<vault>\.obsidian\plugins\sync-engine\modules"`

While you develop, disable integrity verification for this module only, so Sync Engine loads the rebuilt file. Do not disable it for other modules.

### Commands

| Command                          | What it does                                                 |
| -------------------------------- | ------------------------------------------------------------ |
| `bun run build`                  | Builds `dist/github.js`.                                     |
| `bun run dev`                    | Builds without cleaning `dist/`.                             |
| `bun run check`                  | Type checks, lints and checks formatting.                    |
| `bun run fix`                    | Applies lint and format fixes.                               |
| `bun run tests`                  | Runs the test suite against a fake GitHub server.            |
| `bun run release <owner>/<repo>` | Builds, then writes `dist/modules.json` for that repository. |

### Live tests

`test/live-github.test.ts` runs against a real throwaway repository. It is skipped unless both variables are set:

- `GITHUB_TEST_TOKEN`: a fine-grained token limited to that repository (Contents: read and write).
- `GITHUB_TEST_REPO`: the repository, as `owner/repo`.

```sh
GITHUB_TEST_TOKEN=... GITHUB_TEST_REPO=owner/repo bun run tests
```

The test writes only to a branch it creates, and deletes that branch at the end. Its findings go to `test-results/live-github.json`.

## Releasing

1. Change `version` in `package.json`.
2. Commit, then push a tag named `v<version>`, for example `v0.0.2`.
3. The release workflow checks the tag against `package.json`, runs the checks and tests, and publishes a GitHub release with `github.js` and `modules.json`.

`modules.json` points at the versioned asset, so the integrity hash always matches the file it names.

## Credits

`src/shared/` and `test/obsidian-mock.ts` are copied from [hesprs/sync-engine](https://github.com/hesprs/sync-engine) at commit `5fd0028`, under the MIT License, Copyright (c) Hēsperus. Each copied file keeps its header.

## License

MIT. See [LICENSE](LICENSE).
