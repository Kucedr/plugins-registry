# Plugins Registry

The plugin registry for [Kucedr](https://github.com/Kucedr), plus the source of Kucedr's own plugins.

- `registry/<id>.json` — one entry per plugin: its git repository, folder (`path`) and release `ref`.
  Plugins can live in their own repository on any host, or in `plugins/` here.
- `plugins/<id>/` — Kucedr's own plugins. See [CONTRIBUTING.md](CONTRIBUTING.md) to add one.
- `index.json` — every entry with the checksum of its release asset. Kucedr and kucedr.com read it.

## Consuming the registry

```
https://raw.githubusercontent.com/Kucedr/plugins-registry/main/index.json
```

```json
{
  "version": 1,
  "plugins": [
    { "id": "example-plugin", "name": "...", "repository": "https://github.com/...git", "path": "...", "ref": "...", "integrity": "sha512-...", "contains": ["providers"] }
  ]
}
```

Kucedr reads `manifest.json` from the entry's `repository` at `ref` (in `path` if set) and installs the
release asset `<id>-<version>.tgz` of that tag, refusing it unless it matches `integrity`.

## Registering a plugin from your own repository

1. Fork this repo.
2. Add **one file** `registry/<your-plugin-id>.json` (kebab-case id, must be unique):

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
   // registry/acme-lint.json
   { "name": "Acme Lint", "repository": "https://github.com/acme/plugins.git", "path": "lint", ... }
   // registry/acme-format.json
   { "name": "Acme Format", "repository": "https://github.com/acme/plugins.git", "path": "format", ... }
   ```

   Each repository + `path` pair can be registered only once. The names `bootstrap` and `multivac` are reserved and are rejected as an id or `name`.
3. Run `node scripts/registry.mjs --check-remote` locally (Node 20+, no install needed).
4. Open a pull request.

One file per plugin means developers never conflict with each other's PRs.
To update or remove your plugin, open a PR editing or deleting your file.

## How releases work

- Pull requests run `node scripts/validate.mjs --base origin/main`, which applies the same checks
  Kucedr runs at install and requires a version bump for changed plugins, and check `registry/`.
- Merges to `main` release each plugin version in `plugins/` that has no release yet: a GitHub Release
  tagged `<id>-v<version>` with `<id>-<version>.tgz` attached. Existing releases are never overwritten.
- After a release, point the entries at the new tags and rebuild the index, then push:

  ```
  node scripts/register.mjs registry
  node scripts/registry.mjs --check-remote --build
  ```

## Maintainers

- `node scripts/validate.mjs` — validate the plugins in `plugins/` (`npm ci` first)
- `node scripts/registry.mjs` — validate all entries in `registry/`
- `node scripts/registry.mjs --check-remote --build` — also ping each repo and write `index.json`
- `npm test` and `node scripts/registry.test.mjs` — validator self-checks
- `node scripts/telegram.test.mjs` — the Telegram channel script against a stand-in Telegram server
- `node scripts/whatsapp.mjs` — rebuild the bundled WhatsApp library after changing the `baileys` version
