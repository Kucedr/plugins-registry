import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { downloadMediaMessage, extractMessageContent, getContentType, logger } from './baileys/index.mjs';
import { createClient } from './client.mjs';
import { openPage } from './page.mjs';
import { unpack } from './record.mjs';
import { createStore } from './store.mjs';
import { createWatch } from './watch.mjs';

// Kucedr stops waiting for a tool after 30 seconds.
const ANSWER_WITHIN = 26000;
const MAX_SHOWN_IMAGE = 4 * 1024 * 1024;

const KINDS = {
	'.jpg': ['image', 'image/jpeg'],
	'.jpeg': ['image', 'image/jpeg'],
	'.png': ['image', 'image/png'],
	'.gif': ['image', 'image/gif'],
	'.webp': ['image', 'image/webp'],
	'.mp4': ['video', 'video/mp4'],
	'.mov': ['video', 'video/quicktime'],
	'.avi': ['video', 'video/avi'],
	'.mp3': ['audio', 'audio/mpeg'],
	'.m4a': ['audio', 'audio/mp4'],
	'.ogg': ['audio', 'audio/ogg; codecs=opus'],
	'.pdf': ['document', 'application/pdf'],
};
const EXTENSIONS = { image: '.jpg', video: '.mp4', audio: '.ogg', sticker: '.webp', document: '' };

const localTime = (seconds) => {
	const date = new Date(seconds * 1000);
	const offset = -date.getTimezoneOffset();
	const pad = (n) => String(Math.trunc(Math.abs(n))).padStart(2, '0');
	const local = new Date(date.getTime() + offset * 60000).toISOString().slice(0, 19);
	return `${local}${offset < 0 ? '-' : '+'}${pad(offset / 60)}:${pad(offset % 60)}`;
};

const seconds = (value, name) => {
	if (value === undefined || value === null || value === '') return undefined;
	const time = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00` : value);
	if (Number.isNaN(time)) throw new Error(`"${name}" must be an ISO 8601 date or time, not ${JSON.stringify(value)}.`);
	return Math.floor(time / 1000);
};

const number = (value, byDefault, max) => {
	const n = Math.trunc(Number(value ?? byDefault));
	return Number.isFinite(n) ? Math.min(Math.max(n, 0), max) : byDefault;
};

const text = (value, name) => {
	if (typeof value !== 'string' || !value.trim()) throw new Error(`"${name}" is required.`);
	return value;
};

const digitsOf = (value) => value.replace(/[\s()+./-]/g, '').replace(/^00/, '');

const isJid = (value) => /^[\w.-]+@(s\.whatsapp\.net|g\.us|lid)$/.test(value);

const toJid = (value, name) => {
	const given = text(value, name).trim();
	if (isJid(given)) return given;
	const digits = digitsOf(given);
	if (!/^\d{6,15}$/.test(digits))
		throw new Error(`"${name}" must be a phone number with country code or a JID. Find it with search_contacts or list_chats.`);
	return `${digits}@s.whatsapp.net`;
};

const showMessage = (m) =>
	m && {
		id: m.id,
		time: localTime(m.time),
		chat_jid: m.chat_jid,
		chat: m.chat ?? undefined,
		from: m.from_me ? 'me' : (m.sender_name ?? m.sender.split('@')[0]),
		sender_jid: m.from_me ? undefined : m.sender,
		text: m.content || undefined,
		media: m.media ?? undefined,
		filename: m.filename ?? undefined,
	};

export async function createRunner(home) {
	const store = createStore(join(home, 'messages.db'));
	const client = await createClient(home, store, (message) => watch.heard(message));
	const watch = createWatch(client, pair);
	const mediaFolder = join(home, 'media');
	let page;
	let pairing;

	/** One code at a time: asking for another ends the first, and two channels can ask for the same number. */
	async function pair(value) {
		const phone = toJid(value, 'phone_number').split('@')[0];
		if (pairing?.phone !== phone || client.link.failed || Date.now() > pairing.until) {
			page?.close();
			page = undefined;
			pairing = { phone, code: client.startLink(phone), until: Date.now() + 120_000 };
		}
		const code = await pairing.code.catch((error) => {
			pairing = undefined;
			throw error;
		});
		return `${code.slice(0, 4)}-${code.slice(4)}`;
	}

	/** Reads work on the saved messages when WhatsApp cannot be reached, and say so. */
	async function read(work) {
		let note;
		await client.ready().catch((error) => {
			if (!client.linked()) throw error;
			note = `Not up to date: ${error.message}`;
		});
		const result = work();
		return note ? { note, result } : result;
	}

	const showChat = (chat, withLast = true) =>
		chat && {
			jid: chat.jid,
			name: chat.name ?? undefined,
			is_group: chat.jid.endsWith('@g.us'),
			last_active: chat.time ? localTime(chat.time) : undefined,
			last_message: withLast ? showMessage(store.last(chat.jid)) : undefined,
		};

	const oneChat = (jid, withLast) => {
		const [chat] = store.chats({ jid }, 1, 0);
		if (!chat) throw new Error(`There is no chat ${jid}.`);
		return showChat(chat, withLast);
	};

	async function recipientOf(sock, value) {
		const jid = toJid(value, 'recipient');
		if (!jid.endsWith('@s.whatsapp.net')) return jid;
		const [found] = (await sock.onWhatsApp(jid)) ?? [];
		if (!found?.exists) throw new Error(`${jid.split('@')[0]} is not on WhatsApp. Check the country code.`);
		return found.jid;
	}

	function fileOf(value) {
		const path = text(value, 'media_path');
		if (!isAbsolute(path)) throw new Error('"media_path" must be an absolute path.');
		if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`There is no file ${path}.`);
		const real = realpathSync(path);
		// The keys of the account are in this folder: whoever has them can read and write as the user.
		const inside = realpathSync(home) + sep;
		if (real.startsWith(inside) && !real.startsWith(join(inside, 'media') + sep))
			throw new Error('Files of the WhatsApp connection itself cannot be sent.');
		return real;
	}

	async function send(recipient, content, after = () => {}) {
		const deadline = Date.now() + ANSWER_WITHIN;
		const sock = await client.ready();
		const jid = await recipientOf(sock, recipient);
		const sending = client.send(jid, content).finally(after);
		sending.catch((error) => console.error('send:', error.message));
		let timer;
		const late = new Promise((resolve) => (timer = setTimeout(resolve, deadline - Date.now())));
		const sent = await Promise.race([sending, late]);
		clearTimeout(timer);
		return sent
			? { sent: true, message_id: sent.key.id, chat_jid: jid }
			: { sent: false, note: 'Still being sent. Do not send it again: look in list_messages in a minute.', chat_jid: jid };
	}

	async function download(id, chat) {
		const found = store.message(text(id, 'message_id'), store.phone(text(chat, 'chat_jid')));
		if (!found) throw new Error('There is no such message.');
		if (!found.media) throw new Error('This message has no file.');
		const message = unpack(found.raw);
		const content = extractMessageContent(message.message);
		const { mimetype } = content[getContentType(content)];
		// The sender chose the file name, so only its last part is used, without special characters.
		const name = basename((found.filename ?? '').replaceAll('\\', '/'))
			.replace(/[^\p{L}\p{N}._ -]/gu, '_')
			.replace(/^[. ]+/, '')
			.slice(-100);
		const folder = join(mediaFolder, found.id.replace(/[^A-Za-z0-9]/g, '_'));
		const file = join(folder, name || `${found.media}${EXTENSIONS[found.media]}`);
		if (!existsSync(file)) {
			const sock = await client.ready();
			const stream = await downloadMediaMessage(message, 'stream', {}, { logger, reuploadRequest: sock.updateMediaMessage });
			mkdirSync(folder, { recursive: true });
			const part = join(folder, `.${randomUUID()}.part`);
			try {
				await pipeline(stream, createWriteStream(part));
				renameSync(part, file);
			} finally {
				rmSync(part, { force: true });
			}
		}
		const size = statSync(file).size;
		const answer = [{ type: 'text', text: JSON.stringify({ file_path: file, media: found.media, mimetype, size }, null, 2) }];
		if (/^image\/(jpeg|png)$/.test(mimetype) && size <= MAX_SHOWN_IMAGE)
			answer.push({ type: 'image', data: readFileSync(file).toString('base64'), mimeType: mimetype });
		return answer;
	}

	const tools = {
		// For the plugin's channel only: these two are not in tools.mjs, so no agent can call them.
		channel_send: async ({ jid, text: words }) => ({ message_id: (await client.send(jid, { text: words })).key.id }),
		channel_typing: async ({ jid }) => (await client.ready()).sendPresenceUpdate('composing', jid),
		async link_device({ phone_number }) {
			if (client.linked()) {
				const { id, name } = client.account();
				const state = await client.ready().then(
					() => 'connected',
					(error) => error.message
				);
				if (client.linked())
					return { linked: true, account: `+${id.split(/[:@]/)[0]}`, name, state, saved_messages: store.count() };
			}
			if (phone_number) {
				pairing = undefined;
				const code = await pair(phone_number);
				return {
					linked: false,
					code,
					next: 'On the phone: WhatsApp > Settings > Linked devices > Link a device > Link with phone number instead, then type this code. It works for a few minutes.',
				};
			}
			page?.close();
			pairing = undefined;
			await client.startLink();
			page = await openPage(client);
			return {
				linked: false,
				url: page.url,
				next: 'Give the user this link as it is. The page shows the QR code to scan on the phone in WhatsApp > Settings > Linked devices > Link a device. It works for about two minutes.',
			};
		},
		async unlink_device() {
			if (client.linked()) await client.ready().catch(() => {});
			await client.unlink();
			pairing = undefined;
			rmSync(mediaFolder, { recursive: true, force: true });
			return {
				unlinked: true,
				next: 'If Kucedr is still in WhatsApp > Settings > Linked devices on the phone, remove it there.',
			};
		},
		search_contacts: ({ query }) =>
			read(() => {
				const digits = digitsOf(text(query, 'query'));
				return store.contacts(query, /^\d{3,}$/.test(digits) ? digits : '').map(({ jid, name, notify }) => ({
					jid,
					phone_number: jid.endsWith('@s.whatsapp.net') ? `+${jid.split('@')[0]}` : undefined,
					name: name ?? undefined,
					own_name: notify ?? undefined,
				}));
			}),
		list_messages: (args) =>
			read(() => {
				const found = store.messages(
					{
						after: seconds(args.after, 'after'),
						before: seconds(args.before, 'before'),
						sender: args.sender_phone_number ? store.phone(toJid(args.sender_phone_number, 'sender_phone_number')) : undefined,
						chat: args.chat_jid ? store.phone(toJid(args.chat_jid, 'chat_jid')) : undefined,
						query: args.query,
					},
					number(args.limit, 20, 100),
					number(args.page, 0, 100000)
				);
				const shown = new Map(found.map((m) => [`${m.chat_jid} ${m.id}`, { ...m, match: true }]));
				if (args.include_context !== false)
					for (const match of found)
						for (const m of store.around(match, number(args.context_before, 1, 20), number(args.context_after, 1, 20))) {
							const key = `${m.chat_jid} ${m.id}`;
							if (!shown.has(key)) shown.set(key, m);
						}
				return [...shown.values()]
					.sort((a, b) => a.time - b.time || (a.id < b.id ? -1 : 1))
					.map((m) => ({ ...showMessage(m), match: args.include_context !== false && m.match ? true : undefined }));
			}),
		list_chats: ({ query, limit, page: at, include_last_message, sort_by }) =>
			read(() =>
				store
					.chats({ query, byName: sort_by === 'name' }, number(limit, 20, 100), number(at, 0, 100000))
					.map((chat) => showChat(chat, include_last_message !== false))
			),
		get_chat: ({ chat_jid, include_last_message }) =>
			read(() => oneChat(store.phone(toJid(chat_jid, 'chat_jid')), include_last_message !== false)),
		get_direct_chat_by_contact: ({ sender_phone_number }) =>
			read(() => oneChat(store.phone(toJid(sender_phone_number, 'sender_phone_number')))),
		get_contact_chats: ({ jid, limit, page: at }) =>
			read(() =>
				store
					.chats({ member: store.phone(toJid(jid, 'jid')) }, number(limit, 20, 100), number(at, 0, 100000))
					.map((chat) => showChat(chat))
			),
		get_last_interaction: ({ jid }) =>
			read(() => {
				const message = store.lastWith(store.phone(toJid(jid, 'jid')));
				if (!message) throw new Error('There are no messages with this person.');
				return showMessage(message);
			}),
		get_message_context: ({ message_id, chat_jid, before, after }) =>
			read(() => {
				const message = store.message(text(message_id, 'message_id'), chat_jid ? store.phone(chat_jid) : undefined);
				if (!message) throw new Error('There is no such message.');
				const around = store.around(message, number(before, 5, 50), number(after, 5, 50));
				return [...around, { ...message, match: true }]
					.sort((a, b) => a.time - b.time || (a.id < b.id ? -1 : 1))
					.map((m) => ({ ...showMessage(m), match: m.match }));
			}),
		send_message: ({ recipient, message }) => send(recipient, { text: text(message, 'message') }),
		send_file({ recipient, media_path, caption }) {
			const file = fileOf(media_path);
			const [kind, mimetype] = KINDS[extname(file).toLowerCase()] ?? ['document', 'application/octet-stream'];
			return send(recipient, {
				[kind]: { url: file },
				mimetype,
				...(kind === 'document' ? { fileName: basename(media_path) } : {}),
				...(caption && kind !== 'audio' ? { caption } : {}),
			});
		},
		async send_audio_message({ recipient, media_path }) {
			const file = fileOf(media_path);
			let voice = file;
			if (!/\.(ogg|opus)$/i.test(file)) {
				voice = join(home, `${randomUUID()}.ogg`);
				const settings = '-vn -ac 1 -c:a libopus -b:a 32k -ar 24000 -application voip -frame_duration 60 -map_metadata -1';
				await promisify(execFile)('ffmpeg', ['-v', 'error', '-i', file, ...settings.split(' '), voice], { timeout: 10000 }).catch(
					(error) => {
						rmSync(voice, { force: true });
						throw new Error(
							error.code === 'ENOENT'
								? 'ffmpeg is not installed, so this file cannot become a voice message. Send it with send_file instead.'
								: `ffmpeg could not convert this file: ${error.stderr || error.message}`
						);
					}
				);
			}
			return send(recipient, { audio: { url: voice }, mimetype: 'audio/ogg; codecs=opus', ptt: true }, () => {
				if (voice !== file) rmSync(voice, { force: true });
			});
		},
	};

	return {
		async run(name, args) {
			if (name === 'download_media') return download(args.message_id, args.chat_jid);
			return [{ type: 'text', text: JSON.stringify((await tools[name](args)) ?? null, null, 2) }];
		},
		listen: (phone, emit) => watch.add(phone, emit),
		async close() {
			watch.close();
			page?.close();
			await client.close();
			store.close();
		},
	};
}
