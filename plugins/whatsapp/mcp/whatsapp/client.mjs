import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import {
	defaultReconnectPolicy,
	fetchLatestWaWebVersion,
	isJidBroadcast,
	isJidNewsletter,
	isLidUser,
	jidNormalizedUser,
	logger,
	makeWASocket,
	useSqliteAuthState,
} from './baileys/index.mjs';
import { pack, record, unpack } from './record.mjs';

const RESTART = 515;
const LOGGED_OUT = 401;

const within = (promise, ms, message) => {
	let timer;
	const late = new Promise((_, fail) => (timer = setTimeout(() => fail(new Error(message)), ms)));
	return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

/** The WhatsApp connection: keeps the linked device's keys in auth.db and the messages it receives in the store. heard: gets each new text
 * others write directly to the account, and what its owner writes in the chat with themselves. */
export async function createClient(home, store, heard) {
	const authFile = join(home, 'auth.db');
	const openAuth = () => useSqliteAuthState({ dbPath: authFile, driver: 'node:sqlite' });
	let auth = await openAuth();
	let sock;
	let caughtUp;
	// What this program sent, which must never count as something its owner wrote.
	const sent = new Set();
	const link = { qr: undefined, failed: undefined, onQr: undefined };

	const linked = () => Boolean(auth.state.creds.account);

	const person = (jid, alt) => {
		const id = jidNormalizedUser(jid ?? undefined);
		if (!isLidUser(id)) return id;
		const phone = jidNormalizedUser(alt ?? undefined);
		if (phone && !isLidUser(phone)) store.mapLid(id, phone);
		return store.phone(id);
	};

	const ignored = (jid) => !jid || isJidBroadcast(jid) || isJidNewsletter(jid);

	function saveMessage({ key, message, messageTimestamp, participant, pushName }, live) {
		if (ignored(key?.remoteJid) || !key.id || !message) return;
		const what = record(message);
		const chat = person(key.remoteJid, key.remoteJidAlt);
		const author = key.participant || participant;
		const sender = key.fromMe
			? jidNormalizedUser(auth.state.creds.me.id)
			: author
				? person(author, key.participantAlt)
				: chat;
		if (pushName && !key.fromMe) store.name(sender, { notify: pushName });
		if (!what) return;
		const known = store.message(key.id, chat);
		const saved = {
			...what,
			chat_jid: chat,
			id: key.id,
			sender,
			time: Number(messageTimestamp),
			from_me: key.fromMe ? 1 : 0,
			raw: pack(key, message),
		};
		store.save(saved);
		const me = jidNormalizedUser(auth.state.creds.me.id);
		if (live && !known && !what.media && !sent.has(key.id) && !chat.endsWith('@g.us') && (!key.fromMe || chat === me))
			heard({ ...saved, name: key.fromMe ? auth.state.creds.me.name : pushName });
	}

	function saveContact({ id, lid, phoneNumber, name, notify, verifiedName }) {
		if (ignored(id)) return;
		if (lid && phoneNumber) person(lid, phoneNumber);
		else if (lid && !isLidUser(id)) person(lid, id);
		store.name(person(id, phoneNumber), { name, notify: notify || verifiedName });
	}

	const saveGroup = ({ id, subject }) => store.name(id, { name: subject });

	const handlers = {
		'creds.update': () => auth.saveCreds(),
		'messaging-history.set': ({ lidPnMappings = [], contacts, chats, messages }) => {
			for (const { lid, pn } of lidPnMappings) person(lid, pn);
			contacts.forEach(saveContact);
			for (const { id, name } of chats) if (id?.endsWith('@g.us')) store.name(id, { name });
			for (const message of messages) saveMessage(message, false);
		},
		'messages.upsert': ({ messages }) => {
			for (const message of messages) saveMessage(message, true);
		},
		'messages.update': (updates) => {
			for (const { key, update } of updates) {
				if (ignored(key.remoteJid)) continue;
				const chat = person(key.remoteJid, key.remoteJidAlt);
				const edited = record(update.message?.editedMessage?.message);
				if (update.message === null) store.remove(chat, key.id);
				else if (edited) store.edit(chat, key.id, edited.content);
			}
		},
		'messages.delete': (deleted) => {
			if (deleted.all) store.removeChat(person(deleted.jid));
			else for (const key of deleted.keys) store.remove(person(key.remoteJid, key.remoteJidAlt), key.id);
		},
		'chats.delete': (ids) => ids.forEach((id) => store.removeChat(person(id))),
		'lid-mapping.update': ({ lid, pn }) => person(lid, pn),
		'contacts.upsert': (contacts) => contacts.forEach(saveContact),
		'contacts.update': (contacts) => contacts.forEach(saveContact),
		'groups.upsert': (groups) => groups.forEach(saveGroup),
		'groups.update': (groups) => groups.forEach(saveGroup),
	};

	async function forgetKeys() {
		const old = sock;
		sock = undefined;
		await old?.destroy().catch(() => {});
		auth.close();
		for (const end of ['', '-wal', '-shm']) rmSync(authFile + end, { force: true });
		auth = await openAuth();
	}

	async function createSocket() {
		const { version } = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(5000) });
		const { creds } = auth.state;
		const created = makeWASocket({
			auth: auth.state,
			version,
			logger,
			browser: ['Kucedr', 'Chrome', '1.0.0'],
			autoConnect: false,
			reconnect: (end) => (creds.account || end.statusCode === RESTART ? defaultReconnectPolicy(end) : false),
			markOnlineOnConnect: false,
			syncFullHistory: false,
			shouldIgnoreJid: ignored,
			getMessage: async (key) => {
				const found = store.message(key.id, person(key.remoteJid, key.remoteJidAlt));
				return found && unpack(found.raw).message;
			},
		});
		for (const [event, handle] of Object.entries(handlers))
			created.ev.on(event, (data) => {
				try {
					if (event === 'creds.update') handle().catch((error) => console.error(event, error));
					else store.batch(() => handle(data));
				} catch (error) {
					console.error(event, error);
				}
			});

		let done;
		caughtUp = new Promise((resolve) => (done = resolve));
		created.ev.on('connection.update', ({ connection, qr, lastDisconnect, receivedPendingNotifications }) => {
			if (created !== sock) return;
			if (qr) {
				link.qr = qr;
				link.onQr?.();
			}
			if (receivedPendingNotifications) done();
			if (connection === 'open') {
				link.qr = undefined;
				store.claim(jidNormalizedUser(creds.me.id));
				if (creds.me.lid) person(creds.me.lid, creds.me.id);
				created
					.groupFetchAllParticipating()
					.then((groups) => store.batch(() => Object.values(groups).forEach(saveGroup)))
					.catch((error) => console.error('groups:', error.message));
			}
			if (connection === 'close' && lastDisconnect?.error?.output?.statusCode === LOGGED_OUT)
				forgetKeys().catch((error) => console.error('auth:', error));
		});
		return created;
	}

	return {
		linked,
		account: () => auth.state.creds.me,
		link,

		/** The open connection, with the messages that came in while it was closed. */
		async ready() {
			if (!linked()) throw new Error('No WhatsApp account is linked. Call link_device first.');
			sock ??= await createSocket();
			const current = sock;
			await within(current.connect(), 15000, 'WhatsApp did not answer in time. Check the internet connection.');
			await within(caughtUp, 5000, '').catch(() => {});
			return current;
		},

		/** Starts linking and returns the pairing code for a phone number, or nothing once a QR code is there. */
		async startLink(phone) {
			await forgetKeys();
			Object.assign(link, { qr: undefined, failed: undefined });
			sock = await createSocket();
			const current = sock;
			const shown = new Promise((resolve) => (link.onQr = resolve));
			const ended = current.connect().catch((error) => {
				if (current === sock && !linked()) link.failed = error.message;
				throw error;
			});
			ended.catch(() => {});
			await within(Promise.race([shown, ended]), 20000, 'WhatsApp did not answer in time. Try again.');
			return phone && current.requestPairingCode(phone);
		},

		async send(jid, content) {
			const current = await this.ready();
			const messageId = `3EB0${randomBytes(9).toString('hex').toUpperCase()}`;
			sent.add(messageId);
			return current.sendMessage(jid, content, { messageId });
		},

		async unlink() {
			await sock?.logout().catch((error) => console.error('logout:', error.message));
			await forgetKeys();
			store.clear();
		},

		async close() {
			const old = sock;
			sock = undefined;
			await old?.destroy().catch(() => {});
			auth.close();
		},
	};
}
