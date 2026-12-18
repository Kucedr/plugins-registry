// Checks every plugin in plugins/. Mirrors the checks Kucedr runs at install.
// Usage: node scripts/validate.mjs [--base origin/main]
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import matter from 'gray-matter';
import { z } from 'zod';

const ROOT = 'plugins';
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const ICON = /^[\w-]+\.(?:png|svg|jpe?g|webp)$/;
const MAX_FILE = 256 * 1024;
const PROVIDER_KEYS = [
    'authentication', 'apiKeyUrl', 'icon_dark_url', 'icon_light_url', 'instructions',
    'vector_databases', 'web_search', 'storage', 'bots', 'settings',
];

const text = z.string().refine((s) => s.trim() !== '', 'must not be empty');
const Manifest = z
    .object({
        schemaVersion: z.literal(5),
        id: z.string().regex(ID, 'must be kebab-case').refine((s) => s !== 'kucedr', 'is reserved'),
        title: text,
        version: z.string().regex(SEMVER, 'must be semver'),
        description: text,
        categories: z.array(text).optional(),
        author: text,
        website: z.string().url().startsWith('https://').optional(),
        minAppVersion: z.string().regex(SEMVER, 'must be semver').optional(),
        icon: z.string().regex(ICON, 'must be a png, svg, jpg or webp file name').optional(),
        iconDark: z.string().regex(ICON, 'must be a png, svg, jpg or webp file name').optional(),
        iconFullBleed: z.boolean().optional(),
        order: z.number().int().nonnegative().optional(),
        retention: text.optional(),
        ...Object.fromEntries(PROVIDER_KEYS.map((k) => [k, z.any()])),
    })
    .strict();

const Skill = z.object({
    name: z.string().max(64).regex(ID, 'must be kebab-case'),
    description: text.pipe(z.string().max(1024)),
    license: z.string().optional(),
    compatibility: z.string().min(1).max(500).optional(),
    metadata: z.record(z.string(), z.string()).optional(),
    'allowed-tools': text.optional(),
});

// Mirrors PLUGIN_SCRIPT_TYPES in the app; hook scripts are never loaded by the agent, so they need no instructions.
const SCRIPT_TYPES = ['UI', 'STORAGE', 'VECTOR', 'PRE_TOOL_USE', 'POST_TOOL_USE', 'PRE_MODEL_TURN', 'POST_MODEL_TURN'];
const HOOK_TYPES = SCRIPT_TYPES.slice(3);
const relPath = z
    .string()
    .refine((s) => !s.startsWith('/') && !s.includes('\\') && s.split('/').every((p) => p !== '' && p !== '.' && p !== '..'), 'must be a relative path');

const Script = z
    .object({
        title: text,
        description: text.pipe(z.string().max(1024)),
        author: text.optional(),
        type: z.enum(SCRIPT_TYPES).default('UI'),
        metadata: z
            .object({
                version: text,
                category: text,
                entry: relPath,
                instructions: relPath.refine((s) => s.endsWith('.md'), 'must be a markdown file').optional(),
            })
            .strict(),
        inputSchema: z.object({ type: z.literal('object') }).passthrough().optional(),
        settings: z.object({ inputSchema: z.object({ type: z.literal('object') }).passthrough() }).strict().optional(),
        fence: z.string().regex(ID, 'must be kebab-case').optional(),
        height: z.number().int().min(80).max(2000).optional(),
    })
    .strict()
    .refine((t) => HOOK_TYPES.includes(t.type) || t.metadata.instructions !== undefined, 'metadata.instructions is required');

// mcp/<id>/manifest.json. Remote servers have a url; local ones a command run from their folder.
const McpServer = z
    .object({
        id: z.string(),
        name: text,
        description: text,
        url: z.string().startsWith('https://', 'must be https').optional(),
        command: text.optional(),
        args: z.array(z.string()).optional(),
        // What the user fills in MCP Settings, and the request headers built from it ({name} = that setting).
        settings: z.object({ inputSchema: z.object({ type: z.literal('object'), properties: z.record(z.string(), z.object({}).passthrough()) }).passthrough() }).strict().optional(),
        headers: z.record(z.string().regex(/^[A-Za-z0-9-]+$/, 'must be a header name'), z.string()).optional(),
    })
    .passthrough()
    .refine((m) => !m.url !== !m.command, 'needs exactly one of url (remote) or command (local)');

// mcp/<id>/mcp.json: a local stdio server, as Kucedr reads bundled and installed plugins.
const LocalMcpServer = z
    .object({
        command: text,
        args: z.array(z.string()).optional(),
        env: z.record(z.string(), z.string()).optional(),
        require_approval: z.enum(['always', 'never']).optional(),
    })
    .passthrough();

// models/<id>/manifest.json: one model the provider offers.
const Model = z.object({ id: text, name: text }).passthrough();

const zodErrors =(prefix, error) =>
    error.issues.map((i) => `${prefix}${i.path.length ? i.path.join('.') + ' ' : ''}${i.message}`);

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

// Visible entries of a folder; [] when it doesn't exist.
const entries = (dir) => (existsSync(dir) ? readdirSync(dir).filter((n) => !n.startsWith('.')) : []);

function walk(dir, errors, rel = '') {
    for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        const relPath = rel + name;
        const stat = lstatSync(path);
        if (stat.isSymbolicLink()) {
            errors.push(`${relPath} is a symlink`);
        } else if (stat.isDirectory()) {
            // ponytail: node_modules is gitignored and npm nests workspace installs there; the release tarball excludes it.
            if (name !== 'node_modules') walk(path, errors, relPath + '/');
        } else if (name === 'package.json') {
            try {
                const scripts = readJson(path).scripts ?? {};
                for (const s of ['install', 'preinstall', 'postinstall']) {
                    if (s in scripts) errors.push(`${relPath} has an "${s}" script; Kucedr never runs npm install`);
                }
            } catch {
                errors.push(`${relPath} is not valid JSON`);
            }
        }
    }
}

function checkApp(dir, appId, errors) {
    const p = `apps/${appId}/`;
    const file = join(dir, 'manifest.json');
    if (!existsSync(file)) return errors.push(`${p}manifest.json is missing`);
    let m;
    try {
        m = readJson(file);
    } catch {
        return errors.push(`${p}manifest.json is not valid JSON`);
    }
    const str = (v) => typeof v === 'string' && v.trim() !== '';
    if (!str(m.title)) errors.push(`${p}manifest.json: title must be a non-empty string`);
    if (!str(m.description)) errors.push(`${p}manifest.json: description must be a non-empty string`);
    if (m.handle !== undefined && !/^@[a-z0-9][a-z0-9._-]*$/i.test(m.handle)) {
        errors.push(`${p}manifest.json: handle must look like @name`);
    }
    if (m.mode !== undefined && !['extension', 'window'].includes(m.mode)) {
        errors.push(`${p}manifest.json: mode must be "extension" or "window"`);
    }
    const md = m.metadata;
    if (typeof md !== 'object' || md === null || Array.isArray(md)) {
        return errors.push(`${p}manifest.json: metadata must be an object`);
    }
    if (!str(md.version)) errors.push(`${p}manifest.json: metadata.version must be a non-empty string`);
    if (!str(md.category)) errors.push(`${p}manifest.json: metadata.category must be a non-empty string`);
    const entry = md.entry;
    const safe =
        typeof entry === 'string' &&
        entry.endsWith('.html') &&
        !entry.startsWith('/') &&
        !entry.includes('\\') &&
        entry.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
    if (!safe) errors.push(`${p}manifest.json: metadata.entry must be a relative path to an .html file`);
    else if (!existsSync(join(dir, entry))) errors.push(`${p}${entry} (metadata.entry) does not exist`);
}

function checkSkill(dir, skillId, errors) {
    const p = `skills/${skillId}/SKILL.md`;
    const file = join(dir, 'SKILL.md');
    if (!existsSync(file)) return errors.push(`${p} is missing`);
    if (lstatSync(file).size > MAX_FILE) return errors.push(`${p} is larger than 256 KB`);
    let data;
    try {
        data = matter(readFileSync(file, 'utf8')).data;
    } catch (e) {
        return errors.push(`${p}: frontmatter is invalid (${e.message})`);
    }
    const r = Skill.safeParse(data);
    if (!r.success) errors.push(...zodErrors(`${p}: `, r.error));
    else if (data.name !== skillId) errors.push(`${p}: name "${data.name}" must equal the folder name "${skillId}"`);
}

function checkScript(dir, scriptId, errors) {
    const p = `scripts/${scriptId}/`;
    if (!ID.test(scriptId)) errors.push(`${p} folder name must be kebab-case`);
    const file = join(dir, 'manifest.json');
    if (!existsSync(file)) return errors.push(`${p}manifest.json is missing`);
    let t;
    try {
        t = readJson(file);
    } catch {
        return errors.push(`${p}manifest.json is not valid JSON`);
    }
    const r = Script.safeParse(t);
    if (!r.success) return errors.push(...zodErrors(`${p}manifest.json: `, r.error));
    for (const key of ['entry', 'instructions']) {
        const f = t.metadata[key];
        if (f && !existsSync(join(dir, f))) errors.push(`${p}${f} (metadata.${key}) does not exist`);
    }
}

// channels/manifest.json: the one chat app a plugin connects to the agent. Mirrors src/main/channels/read.ts in the app.
const Channel = z
    .object({
        title: text,
        description: text.pipe(z.string().max(1024)),
        version: z.string().regex(SEMVER, 'must be semver'),
        entry: relPath,
        hosts: z.array(text).min(1),
        carries: z.array(z.enum(['text'])).min(1),
        limits: z.object({ text: z.number().int().min(100).max(100000) }).strict(),
        setup: z.string().url().startsWith('https://').optional(),
        settings: z
            .object({
                inputSchema: z.object({
                    type: z.literal('object'),
                    properties: z.record(z.string(), z.object({ type: z.literal('string'), title: text }).passthrough()),
                    required: z.array(z.string()).optional(),
                }),
            })
            .strict()
            .optional(),
    })
    .strict();

function checkChannel(dir, errors) {
    const file = join(dir, 'manifest.json');
    if (!existsSync(file)) return errors.push('channels/manifest.json is missing');
    let t;
    try {
        t = readJson(file);
    } catch {
        return errors.push('channels/manifest.json is not valid JSON');
    }
    const r = Channel.safeParse(t);
    if (!r.success) return errors.push(...zodErrors('channels/manifest.json: ', r.error));
    if (!existsSync(join(dir, t.entry))) errors.push(`channels/${t.entry} (entry) does not exist`);
}

function checkPlugin(id) {
    const dir = join(ROOT, id);
    const errors = [];
    walk(dir, errors);

    const manifestFile = join(dir, 'manifest.json');
    let m = {};
    if (!existsSync(manifestFile)) {
        errors.push('manifest.json is missing');
    } else {
        try {
            m = readJson(manifestFile);
            const r = Manifest.safeParse(m);
            if (!r.success) errors.push(...zodErrors('manifest.json: ', r.error));
        } catch {
            errors.push('manifest.json is not valid JSON');
        }
    }
    if (m.id !== undefined && m.id !== id) errors.push(`manifest.json: id "${m.id}" must equal the folder name "${id}"`);
    for (const key of ['icon', 'iconDark']) {
        if (typeof m[key] !== 'string' || !ICON.test(m[key])) continue;
        const file = join(dir, 'assets', m[key]);
        if (!existsSync(file)) errors.push(`manifest.json: ${key} assets/${m[key]} does not exist`);
        else if (lstatSync(file).size > MAX_FILE) errors.push(`assets/${m[key]} is larger than 256 KB`);
    }

    const folders = (kind, allow = []) =>
        entries(join(dir, kind)).filter((n) => {
            if (allow.includes(n)) return false;
            if (lstatSync(join(dir, kind, n)).isDirectory()) return true;
            errors.push(`${kind}/${n} must be a folder`);
            return false;
        });
    const apps = folders('apps');
    const mcpDirs = folders('mcp', ['README.md']);
    const skills = folders('skills');
    const scripts = folders('scripts');
    const models = folders('models', ['README.md']);

    // mcp/<id>/manifest.json and models/<id>/manifest.json: one entry per folder, named after its id.
    // Model ids may be namespaced (openrouter/auto); the folder takes the last segment.
    const checkEntries = (kind, ids, schema, folderOf = (id) => id) => {
        for (const id of ids) {
            const p = `${kind}/${id}/manifest.json`;
            const file = join(dir, p);
            if (!existsSync(file)) {
                errors.push(`${p} is missing`);
                continue;
            }
            let m;
            try {
                m = readJson(file);
            } catch {
                errors.push(`${p} is not valid JSON`);
                continue;
            }
            const r = schema.safeParse(m);
            if (!r.success) errors.push(...zodErrors(`${p}: `, r.error));
            else if (folderOf(m.id) !== id) errors.push(`${p}: id "${m.id}" must match the folder name "${id}"`);
        }
    };
    const isLocal = (id) => existsSync(join(dir, 'mcp', id, 'mcp.json'));
    checkEntries('mcp', mcpDirs.filter((id) => !isLocal(id)), McpServer);
    for (const id of mcpDirs.filter(isLocal)) {
        const p = `mcp/${id}/mcp.json`;
        try {
            const r = LocalMcpServer.safeParse(readJson(join(dir, p)));
            if (!r.success) errors.push(...zodErrors(`${p}: `, r.error));
        } catch {
            errors.push(`${p} is not valid JSON`);
        }
    }
    checkEntries('models', models, Model, (id) => id.split(/[/:]/).pop());
    const hasModels = models.length > 0;

    for (const a of apps) checkApp(join(dir, 'apps', a), a, errors);
    for (const s of skills) checkSkill(join(dir, 'skills', s), s, errors);
    for (const s of scripts) checkScript(join(dir, 'scripts', s), s, errors);
    const channel = existsSync(join(dir, 'channels'));
    if (channel) checkChannel(join(dir, 'channels'), errors);

    const isProvider = hasModels || PROVIDER_KEYS.some((k) => k in m);
    if (!apps.length && !mcpDirs.length && !skills.length && !scripts.length && !channel && !isProvider) {
        errors.push('must contain at least one app, MCP server, skill, script, channel, or provider field');
    }
    return errors;
}

// Numeric major.minor.patch comparison; pre-release and build tags are ignored.
const newer = (a, b) => {
    const pa = a.split(/[-+]/)[0].split('.').map(Number);
    const pb = b.split(/[-+]/)[0].split('.').map(Number);
    for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] > pb[i];
    return false;
};

function checkBump(base, ids) {
    const errors = [];
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const changed = new Set(
        git('diff', '--name-only', `${base}...HEAD`, '--', ROOT)
            .split('\n')
            .filter(Boolean)
            .map((f) => f.split('/')[1]),
    );
    for (const id of changed) {
        if (!ids.includes(id)) {
            // Deletions are allowed only with a code owner's approval, which branch protection enforces.
            console.log(`notice: plugins/${id} is deleted; a code owner must approve`);
            continue;
        }
        let old;
        try {
            old = JSON.parse(git('show', `${base}:${ROOT}/${id}/manifest.json`)).version;
        } catch {
            continue; // new plugin
        }
        let now;
        try {
            now = readJson(join(ROOT, id, 'manifest.json')).version;
        } catch {
            continue; // reported by checkPlugin
        }
        if (typeof now !== 'string' || !newer(now, old)) {
            errors.push(`plugins/${id}: version ${now} must be higher than ${old} on ${base}`);
        }
    }
    return errors;
}

const baseIdx = process.argv.indexOf('--base');
const base = baseIdx === -1 ? null : process.argv[baseIdx + 1];
const ids = entries(ROOT).filter((n) => lstatSync(join(ROOT, n)).isDirectory());

const errors = ids.flatMap((id) => checkPlugin(id).map((e) => `plugins/${id}: ${e}`));
if (base) errors.push(...checkBump(base, ids));

if (errors.length) {
    console.error(errors.join('\n'));
    process.exit(1);
}
console.log(`ok: ${ids.length} plugin(s) valid`);
