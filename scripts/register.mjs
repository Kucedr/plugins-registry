// Writes one registry entry per plugin in plugins/, pinned to its release tag.
// Usage: node scripts/register.mjs registry [git-ref, default origin/main]
// Reads manifests from the git ref, not the working tree, so only released versions are registered.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [out, ref = 'origin/main'] = process.argv.slice(2);
if (!out) {
    console.error('usage: node scripts/register.mjs registry [git-ref]');
    process.exit(1);
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const REPO = 'https://github.com/Kucedr/plugins-registry.git';

const ids = git('ls-tree', '--name-only', `${ref}:plugins`).split('\n').filter((n) => n && !n.startsWith('.'));
for (const id of ids) {
    const m = JSON.parse(git('show', `${ref}:plugins/${id}/manifest.json`));
    const entry = {
        $schema: '../plugin.schema.json',
        name: m.title,
        description: m.description,
        repository: REPO,
        path: `plugins/${id}`,
        ref: `${id}-v${m.version}`,
        author: { name: m.author },
        homepage: m.website,
        tags: [...new Set((m.categories ?? []).map((c) => c.toLowerCase().replace(/[^a-z0-9]+/g, '-')))],
    };
    writeFileSync(join(out, `${id}.json`), JSON.stringify(entry, null, 2) + '\n');
}
console.log(`wrote ${ids.length} entries to ${out}`);
