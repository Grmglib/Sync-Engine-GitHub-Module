# Changelog

## 0.0.1

- Sync an Obsidian vault to a branch of a GitHub repository.
- Group changes into commits, so a commit is never half applied and concurrent pushes from other devices are not overwritten.
- Keep modification times, creation times and empty folders in `.sync-engine-github/manifest.json`.
- Send UTF-8 text up to 1 MiB inline and upload other files as blobs.
- Configurable maximum file size, default 50 MB, up to 95 MB.
- Authenticate with a fine-grained personal access token stored in Obsidian's secret storage.
- Wait for GitHub's rate limits and retry.
- Share concurrent snapshot reads while keeping commit checks fresh.
- Reuse known blobs and deduplicate concurrent uploads without bypassing conflict checks.
- Reuse the serialized manifest within each commit attempt.
- Check the connection against the token, repository, write permission and branch.
- Release `github.js` and `modules.json` through GitHub Releases.
- Use a binary Bun lockfile so the SDK's published catalog dependency does not break installation.
- Prevent enabling asymmetric storage for GitHub and reject incompatible remote requests while preserving the core migration checks.
