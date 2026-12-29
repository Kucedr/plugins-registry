import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
	PRAGMA journal_mode = WAL;
	PRAGMA secure_delete = ON;
	CREATE TABLE IF NOT EXISTS account (jid TEXT PRIMARY KEY);
	CREATE TABLE IF NOT EXISTS names (jid TEXT PRIMARY KEY, name TEXT, notify TEXT);
	CREATE TABLE IF NOT EXISTS lids (lid TEXT PRIMARY KEY, pn TEXT NOT NULL);
	CREATE TABLE IF NOT EXISTS messages (
		chat_jid TEXT NOT NULL, id TEXT NOT NULL, sender TEXT NOT NULL, content TEXT NOT NULL, time INTEGER NOT NULL,
		from_me INTEGER NOT NULL, media TEXT, filename TEXT, raw BLOB NOT NULL, PRIMARY KEY (chat_jid, id)
	);
	CREATE INDEX IF NOT EXISTS messages_chat ON messages (chat_jid, time, id);
	CREATE INDEX IF NOT EXISTS messages_time ON messages (time);
	CREATE INDEX IF NOT EXISTS messages_sender ON messages (sender, time);
`;

const SELECT = `SELECT m.*, coalesce(c.name, c.notify) AS chat, coalesce(s.name, s.notify) AS sender_name
	FROM messages m LEFT JOIN names c ON c.jid = m.chat_jid LEFT JOIN names s ON s.jid = m.sender`;

const fold = (text) =>
	String(text ?? '')
		.normalize('NFKD')
		.replace(/\p{M}/gu, '')
		.toLowerCase();

export function createStore(file) {
	const db = new DatabaseSync(file);
	db.exec(SCHEMA);
	// LIKE ignores case for plain ASCII letters only.
	db.function('has', { deterministic: true }, (text, part) => (fold(text).includes(fold(part)) ? 1 : 0));
	const all = (sql, ...params) => db.prepare(sql).all(...params);
	const get = (sql, ...params) => db.prepare(sql).get(...params);
	const run = (sql, ...params) => db.prepare(sql).run(...params);

	const store = {
		batch(work) {
			db.exec('BEGIN');
			try {
				work();
				db.exec('COMMIT');
			} catch (error) {
				db.exec('ROLLBACK');
				throw error;
			}
		},
		clear() {
			for (const table of ['account', 'names', 'lids', 'messages']) db.exec(`DELETE FROM ${table}`);
		},
		/** Another account than before starts empty. */
		claim(jid) {
			if (get('SELECT 1 FROM account WHERE jid = ?', jid)) return;
			store.clear();
			run('INSERT INTO account VALUES (?)', jid);
		},
		/** The phone number JID of a hidden @lid one, when known. */
		phone: (jid) => get('SELECT pn FROM lids WHERE lid = ?', jid)?.pn ?? jid,
		mapLid(lid, pn) {
			if (!run('INSERT OR IGNORE INTO lids VALUES (?, ?)', lid, pn).changes) return;
			run('UPDATE OR REPLACE messages SET chat_jid = ? WHERE chat_jid = ?', pn, lid);
			run('UPDATE messages SET sender = ? WHERE sender = ?', pn, lid);
			const known = get('SELECT name, notify FROM names WHERE jid = ?', lid);
			if (known) store.name(pn, known);
			run('DELETE FROM names WHERE jid = ?', lid);
		},
		name(jid, { name, notify }) {
			if (!name && !notify) return;
			run(
				`INSERT INTO names VALUES (?, ?, ?) ON CONFLICT (jid) DO UPDATE
				SET name = coalesce(excluded.name, name), notify = coalesce(excluded.notify, notify)`,
				jid,
				name || null,
				notify || null
			);
		},
		save: (m) =>
			run(
				'INSERT OR REPLACE INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
				...[m.chat_jid, m.id, m.sender, m.content, m.time, m.from_me, m.media, m.filename, m.raw]
			),
		edit: (chat, id, content) =>
			run('UPDATE messages SET content = ? WHERE chat_jid = ? AND id = ?', content, chat, id),
		remove: (chat, id) => run('DELETE FROM messages WHERE chat_jid = ? AND id = ?', chat, id),
		removeChat: (chat) => run('DELETE FROM messages WHERE chat_jid = ?', chat),
		count: () => get('SELECT count(*) AS n FROM messages').n,

		message: (id, chat) =>
			get(`${SELECT} WHERE m.id = ? AND (? IS NULL OR m.chat_jid = ?)`, id, chat ?? null, chat ?? null),
		around: (m, before, after) => [
			...all(
				`${SELECT} WHERE m.chat_jid = ? AND (m.time, m.id) < (?, ?) ORDER BY m.time DESC, m.id DESC LIMIT ?`,
				...[m.chat_jid, m.time, m.id, before]
			),
			...all(
				`${SELECT} WHERE m.chat_jid = ? AND (m.time, m.id) > (?, ?) ORDER BY m.time, m.id LIMIT ?`,
				...[m.chat_jid, m.time, m.id, after]
			),
		],
		messages({ after, before, sender, chat, query }, limit, page) {
			const filters = [
				['m.time > ?', after],
				['m.time < ?', before],
				['m.sender = ?', sender],
				['m.chat_jid = ?', chat],
				['has(m.content, ?)', query || undefined],
			].filter(([, value]) => value !== undefined);
			const where = filters.length ? `WHERE ${filters.map(([sql]) => sql).join(' AND ')}` : '';
			return all(
				`${SELECT} ${where} ORDER BY m.time DESC, m.id DESC LIMIT ? OFFSET ?`,
				...filters.map(([, value]) => value),
				limit,
				limit * page
			);
		},
		last: (chat) => get(`${SELECT} WHERE m.chat_jid = ? ORDER BY m.time DESC, m.id DESC LIMIT 1`, chat),
		lastWith: (jid) =>
			get(`${SELECT} WHERE m.sender = ? OR m.chat_jid = ? ORDER BY m.time DESC, m.id DESC LIMIT 1`, jid, jid),
		chats: ({ query, jid, member, byName }, limit, page) =>
			all(
				`SELECT c.jid, coalesce(n.name, n.notify) AS name, (SELECT max(time) FROM messages WHERE chat_jid = c.jid) AS time
				FROM (SELECT DISTINCT chat_jid AS jid FROM messages UNION SELECT jid FROM names WHERE jid LIKE '%@g.us') c
				LEFT JOIN names n ON n.jid = c.jid
				WHERE (?1 IS NULL OR has(n.name, ?1) OR has(n.notify, ?1) OR has(c.jid, ?1)) AND (?2 IS NULL OR c.jid = ?2)
				AND (?3 IS NULL OR c.jid = ?3 OR c.jid IN (SELECT chat_jid FROM messages WHERE sender = ?3))
				ORDER BY ${byName ? 'name IS NULL, name COLLATE NOCASE' : 'time DESC'}, c.jid LIMIT ?4 OFFSET ?5`,
				...[query || null, jid ?? null, member ?? null, limit, limit * page]
			),
		contacts: (query, digits) =>
			all(
				`SELECT p.jid, name, notify FROM (SELECT jid FROM names UNION SELECT DISTINCT chat_jid FROM messages) p
				LEFT JOIN names n ON n.jid = p.jid WHERE p.jid NOT LIKE '%@g.us'
				AND (has(name, ?1) OR has(notify, ?1) OR (?2 <> '' AND instr(p.jid, ?2)))
				ORDER BY name IS NULL, name COLLATE NOCASE, notify, p.jid LIMIT 50`,
				query,
				digits
			),
		close: () => db.close(),
	};
	return store;
}
