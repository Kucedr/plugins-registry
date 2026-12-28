// Discord channel for Kucedr. It only moves text: direct messages to the bot, messages that mention it in a
// server channel, and its slash commands go to the app, and what the app answers or posts goes back. It tells the
// app which server channels the bot may post in. The app decides who is answered. This script holds the bot token and nothing else, and contacts discord.com and Discord's gateway only.
const port = process.parentPort;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Servers with their channels and roles, server and direct messages. Without the privileged Message Content
// intent Discord gives the text of a server message only when it mentions the bot, which is all this channel reads there.
const INTENTS = (1 << 0) | (1 << 9) | (1 << 12);
const ADMINISTRATOR = 1n << 3n;
const VIEW_AND_SEND = (1n << 10n) | (1n << 11n);
// The events that change where the bot may post.
const SERVER = new Set(['GUILD_CREATE', 'GUILD_UPDATE', 'GUILD_DELETE', 'CHANNEL_CREATE', 'CHANNEL_UPDATE', 'CHANNEL_DELETE', 'GUILD_ROLE_CREATE', 'GUILD_ROLE_UPDATE', 'GUILD_ROLE_DELETE', 'GUILD_MEMBER_UPDATE']);
// Close codes after which connecting again cannot help: it would only use up the bot's daily logins.
const FATAL = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const REFUSED = 'Discord refused the bot token. Check it and save it again.';
// What the invite link asks for in a server: see channels, send messages, reply to them, write in threads.
const PERMISSIONS = 1024 + 2048 + 65536 + 2 ** 38;
// Nothing an answer says notifies anyone; only the person whose message it answers is told.
const QUIET = { parse: [], replied_user: true };
// /link works for anyone; the app's own commands are added once it lists them for a linked conversation.
const LINK = {
	name: 'link',
	description: 'Link your Discord account to Kucedr with the code from its Settings',
	options: [{ type: 3, name: 'code', description: 'The six-digit code', required: true, min_length: 6, max_length: 6 }],
};

let api = '';
let token = '';
let gateway = '';
let account;
let invite;
let me;
let app;
let mention;
let live = false;
let troubled = false;
let failures = 0;
let sending = Promise.resolve();
let commands = [LINK];
let registering;
// Kept to resume after a dropped connection, so that nothing written meanwhile is lost.
let session;
let seq = null;
// Slash commands waiting for the app's answer, by id: it fills in the reply that only whoever used it sees.
const interactions = new Map();
// The bot's servers, each with its name, roles, channels and the bot's own roles there.
const guilds = new Map();
let places = '[]';

async function call(method, path, body) {
	const response = await fetch(`${api}${path}`, {
		method,
		headers: {
			// An interaction's own token authorizes its answer.
			...(/^\/(interactions|webhooks)\//.test(path) ? {} : { authorization: `Bot ${token}` }),
			...(body ? { 'content-type': 'application/json' } : {}),
			'user-agent': 'DiscordBot (https://kucedr.com, 1.2.0)',
		},
		body: body && JSON.stringify(body),
		signal: AbortSignal.timeout(30_000),
	});
	const reply = await response.json().catch(() => undefined);
	if (response.ok) return reply;
	throw Object.assign(new Error(reply?.message ?? `Discord answered ${response.status}.`), {
		status: response.status,
		wait: reply?.retry_after,
	});
}

// What went wrong, without the token.
const problem = (error) =>
	error.status === 401 ? REFUSED : error.status ? `Discord: ${error.message}` : 'No connection to Discord; trying again.';

// One registration for a burst of changes: the app lists its commands for each linked conversation in turn.
function register() {
	clearTimeout(registering);
	registering = setTimeout(() => {
		const body = commands.map((command) => ({ ...command, type: 1, contexts: [0, 1], integration_types: [0] }));
		call('PUT', `/applications/${app}/commands`, body).catch((error) => console.warn(`The "/" commands could not be set. ${problem(error)}`));
	}, 1000);
}

// Discord's commands are the same for everyone, so an empty list, for a conversation that was unlinked, keeps them.
function menu(list) {
	if (!list.length) return;
	const next = [LINK, ...list.map(({ command, description }) => ({ name: command, description: description.slice(0, 100) }))];
	if (JSON.stringify(next) === JSON.stringify(commands)) return;
	commands = next;
	if (app) register();
}

// Whether the bot sees a channel and may write in it: its roles, then the channel's overwrites for everyone,
// for its roles and for itself, as Discord counts them.
function writable(guild, channel) {
	const role = (id) => BigInt(guild.roles.get(id)?.permissions ?? 0);
	let allowed = guild.mine.reduce((sum, id) => sum | role(id), role(guild.id));
	if (allowed & ADMINISTRATOR) return true;
	const apply = (test) => {
		const list = (channel.permission_overwrites ?? []).filter(test);
		allowed = (allowed & ~list.reduce((sum, item) => sum | BigInt(item.deny), 0n)) | list.reduce((sum, item) => sum | BigInt(item.allow), 0n);
	};
	apply((item) => item.id === guild.id);
	apply((item) => item.type === 0 && item.id !== guild.id && guild.mine.includes(item.id));
	apply((item) => item.type === 1 && item.id === me);
	return (allowed & VIEW_AND_SEND) === VIEW_AND_SEND;
}

// Keeps what decides where the bot may post: Discord sends each server whole after logging in, then its changes.
// ponytail: the bot's own roles change only with GUILD_MEMBER_UPDATE, which may need the privileged Server
// Members intent; without it a new role counts from the next login.
function server(t, d) {
	const guild = guilds.get(d.guild_id ?? d.id);
	const roles = (list) => new Map(list.map((item) => [item.id, item]));
	if (t === 'GUILD_CREATE' && !d.unavailable)
		guilds.set(d.id, {
			id: d.id,
			name: d.name,
			roles: roles(d.roles),
			channels: new Map(d.channels.map((item) => [item.id, item])),
			mine: d.members?.find((member) => member.user.id === me)?.roles ?? [],
		});
	else if (t === 'GUILD_DELETE' && !d.unavailable) guilds.delete(d.id);
	else if (!guild) return;
	else if (t === 'GUILD_UPDATE') Object.assign(guild, { name: d.name, roles: roles(d.roles) });
	else if (t === 'CHANNEL_DELETE') guild.channels.delete(d.id);
	else if (t.startsWith('CHANNEL_')) guild.channels.set(d.id, d);
	else if (t === 'GUILD_ROLE_DELETE') guild.roles.delete(d.role_id);
	else if (t.startsWith('GUILD_ROLE_')) guild.roles.set(d.role.id, d.role);
	else if (d.user?.id === me) guild.mine = d.roles;
	// Text and announcement channels, in the order the server shows them; the app hears of each change.
	const next = JSON.stringify(
		[...guilds.values()].flatMap((item) =>
			[...item.channels.values()]
				.filter((channel) => (channel.type === 0 || channel.type === 5) && writable(item, channel))
				.sort((a, b) => a.position - b.position)
				.map((channel) => ({ id: channel.id, name: `#${channel.name}`, group: item.name }))
		)
	);
	if (next === places) return;
	places = next;
	port.postMessage({ type: 'places', places: JSON.parse(next) });
}

function connect() {
	const socket = new WebSocket(`${session?.url ?? gateway}/?v=10&encoding=json`);
	const put = (op, d) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify({ op, d }));
	let beat;
	let acked = true;
	// Leaves this connection for a new one, which resumes the session while Discord still has it.
	const again = (wait = 0) => {
		clearTimeout(beat);
		live = false;
		socket.onmessage = socket.onclose = null;
		// Any code but 1000 and 1001, which would end the session.
		socket.close(4000);
		setTimeout(connect, wait);
	};
	socket.onmessage = ({ data }) => {
		const { op, d, s, t } = JSON.parse(data);
		if (s) seq = s;
		if (op === 10) {
			// A heartbeat Discord does not acknowledge means the connection is gone.
			const tick = () => {
				if (!acked) return again();
				acked = false;
				put(1, seq);
				beat = setTimeout(tick, d.heartbeat_interval);
			};
			beat = setTimeout(tick, d.heartbeat_interval * Math.random());
			if (session) put(6, { token, session_id: session.id, seq });
			else put(2, { token, intents: INTENTS, properties: { os: process.platform, browser: 'Kucedr', device: 'Kucedr' } });
		} else if (op === 11) acked = true;
		else if (op === 1) put(1, seq);
		else if (op === 7) again();
		else if (op === 9) {
			// A session Discord will not resume: log in afresh, after the one to five seconds it asks for.
			if (!d) [session, seq] = [undefined, null];
			again(1000 + Math.random() * 4000);
		} else if (t === 'READY' || t === 'RESUMED') {
			if (t === 'READY') {
				session = { id: d.session_id, url: d.resume_gateway_url };
				guilds.clear();
				[me, app, account] = [d.user.id, d.application.id, `@${d.user.username}`];
				mention = new RegExp(`<@!?${me}>`, 'g');
				invite = `https://discord.com/oauth2/authorize?client_id=${app}&scope=bot+applications.commands&permissions=${PERMISSIONS}`;
				register();
			}
			if (t === 'READY' || troubled) port.postMessage({ type: 'ready', account, invite });
			[live, troubled, failures] = [true, false, 0];
		} else if (t === 'MESSAGE_CREATE' && !d.author?.bot) {
			// In a server only what mentions the bot, or answers it with a mention on, which leaves its id out of the text.
			const text = d.content?.replaceAll(mention, '').trim();
			if (text && (!d.guild_id || d.mentions?.some((user) => user.id === me)))
				port.postMessage({
					type: 'message',
					id: d.id,
					conversation: { id: d.channel_id, kind: d.guild_id ? 'group' : 'direct' },
					sender: { id: d.author.id, name: d.member?.nick || d.author.global_name || d.author.username },
					text,
					at: Date.parse(d.timestamp),
				});
		} else if (t === 'INTERACTION_CREATE' && d.type === 2) command(d);
		else if (SERVER.has(t)) server(t, d);
	};
	socket.onclose = ({ code }) => {
		clearTimeout(beat);
		live = false;
		if (FATAL.has(code)) {
			// Stays so: wait here for the app to start the channel again, with another token.
			port.postMessage({ type: 'status', state: 'error', error: code === 4004 ? REFUSED : `Discord closed the connection (${code}).` });
			return;
		}
		if (code === 4007 || code === 4009) [session, seq] = [undefined, null];
		troubled = true;
		port.postMessage({ type: 'status', state: 'starting', error: 'No connection to Discord; trying again.' });
		setTimeout(connect, Math.min(30_000, 1000 * 2 ** failures++));
	};
}

// A slash command goes to the app as the text it stands for, such as "/link 123456". Discord waits three
// seconds at most for a sign of life, so the reply is begun at once; one the app leaves unanswered, as it
// does for anyone not linked, says so after ten seconds.
function command(d) {
	const user = d.member?.user ?? d.user;
	const pending = { token: d.token, replies: 0 };
	pending.started = call('POST', `/interactions/${d.id}/${d.token}/callback`, { type: 5, data: { flags: 64 } }).catch((error) =>
		console.warn(`A command could not be answered. ${problem(error)}`)
	);
	interactions.set(d.id, pending);
	setTimeout(() => {
		interactions.delete(d.id);
		if (!pending.replies) send(d.channel_id, 'No answer.', d.id, pending);
	}, 10_000);
	port.postMessage({
		type: 'message',
		id: d.id,
		conversation: { id: d.channel_id, kind: d.guild_id ? 'group' : 'direct' },
		sender: { id: user.id, name: d.member?.nick || user.global_name || user.username },
		text: [`/${d.data.name}`, ...(d.data.options ?? []).map((option) => String(option.value))].join(' '),
	});
}

// One message at a time, in order; a busy or failing Discord is tried three times. An answer to a slash
// command fills in its reply, and further pieces follow it, seen by the same person only.
function send(conversation, text, reply, pending = interactions.get(reply)) {
	const first = pending && ++pending.replies === 1;
	sending = sending.then(async () => {
		for (let attempt = 1; ; attempt += 1) {
			try {
				if (pending) {
					await pending.started;
					const path = `/webhooks/${app}/${pending.token}${first ? '/messages/@original' : ''}`;
					await call(first ? 'PATCH' : 'POST', path, { content: text, allowed_mentions: QUIET, ...(first ? {} : { flags: 64 }) });
				} else {
					const answer = reply ? { message_reference: { message_id: reply, fail_if_not_exists: false } } : {};
					await call('POST', `/channels/${conversation}/messages`, { content: text, allowed_mentions: QUIET, ...answer });
				}
				if (troubled && live) {
					troubled = false;
					port.postMessage({ type: 'ready', account, invite });
				}
				return;
			} catch (error) {
				const final = attempt === 3 || (error.status && error.status !== 429 && error.status < 500);
				if (final) {
					troubled = true;
					port.postMessage({ type: 'status', state: 'error', error: `A reply could not be sent. ${problem(error)}` });
					return;
				}
				await sleep((error.wait ?? 2 ** attempt) * 1000);
			}
		}
	});
}

port.on('message', async ({ data }) => {
	if (data?.type === 'send') send(data.conversation, data.text, data.reply);
	// Shows "typing" for ten seconds, or until the bot writes; the app repeats it while its agent works.
	else if (data?.type === 'typing') call('POST', `/channels/${data.conversation}/typing`).catch(() => {});
	else if (data?.type === 'menu' && Array.isArray(data.commands)) menu(data.commands);
	else if (data?.type === 'stop') process.exit(0);
	else if (data?.type === 'start' && !api) {
		// `api` is only ever set by a check against a stand-in server.
		api = data.settings.api ?? 'https://discord.com/api/v10';
		token = data.settings.token;
		for (let tries = 1; ; tries += 1) {
			try {
				gateway = (await call('GET', '/gateway/bot')).url;
				break;
			} catch (error) {
				const refused = error.status === 401;
				port.postMessage({ type: 'status', state: refused ? 'error' : 'starting', error: problem(error) });
				// A refused token stays refused: wait here for the app to start the channel again with another.
				if (refused) return;
				await sleep(Math.min(30_000, 1000 * 2 ** tries));
			}
		}
		connect();
	}
});
