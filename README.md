# Plugins Register

A registry of plugins. This repo stores **only metadata** — every plugin lives in its
own git repository, owned by its own developer, on any host (GitHub, GitLab, Bitbucket, self-hosted).

## Consuming the registry

Fetch the generated index:

```
https://raw.githubusercontent.com/Kucedr/plugins-register/main/index.json
```

```json
{
  "version": 1,
  "plugins": [
    { "id": "example-plugin", "name": "...", "repository": "https://github.com/...git", "author": { "name": "..." } }
  ]
}
```

Install a plugin by cloning its `repository` (at `ref` if set) and using the `path`
subfolder if set (otherwise the repository root).

## Registering a plugin

1. Fork this repo.
2. Add **one file** `plugins/<your-plugin-id>.json` (kebab-case id, must be unique):

   ```json
   {
     "$schema": "../plugin.schema.json",
     "name": "My Plugin",
     "description": "What it does, in one sentence.",
     "repository": "https://github.com/you/my-plugin.git",
     "ref": "v1.0.0",
     "author": { "name": "Your Name", "github": "you" },
     "homepage": "https://example.com",
     "license": "MIT",
     "tags": ["utility"]
   }
   ```

   Required: `name`, `description`, `repository` (public `https://` git URL), `author.name`.

   **Several plugins in one repository?** Register each one with its own file and set
   `path` to the plugin's folder inside the repo:

   ```json
   // plugins/acme-lint.json
   { "name": "Acme Lint", "repository": "https://github.com/acme/plugins.git", "path": "lint", ... }
   // plugins/acme-format.json
   { "name": "Acme Format", "repository": "https://github.com/acme/plugins.git", "path": "format", ... }
   ```

   Each repository + `path` pair can be registered only once. The names `bootstrap` and `multivac` are reserved and are rejected as an id or `name`.
3. Run `node scripts/registry.mjs --check-remote` locally (Node 20+, no install needed).
4. Open a pull request.

One file per plugin means developers never conflict with each other's PRs.
To update or remove your plugin, open a PR editing or deleting your file.

## Maintainers

- `node scripts/registry.mjs` — validate all entries
- `node scripts/registry.mjs --check-remote --build` — also ping each repo and write `index.json`
- `node scripts/registry.test.mjs` — validator self-check
