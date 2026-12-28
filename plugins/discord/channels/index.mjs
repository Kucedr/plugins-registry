// Discord channel for Kucedr. It only moves text: what people write to the bot in direct messages goes to
// the app, and what the app answers goes back. The app decides who is answered. This script holds the bot
// token and nothing else, and contacts discord.com and Discord's gateway only.
const port = process.parentPort;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Direct messages only; their text comes without Discord's privileged Message Content intent.
const DIRECT_MESSAGES = 1 << 12;
// Close codes after which connecting again cannot help: it would only use up the bot's daily logins.
const FATAL = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const REFUSED = 'Discord refused the bot token. Check it and save it again.';

let api = '';
let token = '';
let gateway = '';
let account;
let live = false;
let troubled = false;
let failures = 0;
let sending = Promise.resolve();
// Kept to resume after a dropped connection, so that nothing written meanwhile is lost.
let session;
let seq = null;

async function call(method, path, body) {
	const response = await fetch(`${api}${path}`, {
		method,
		headers: {
			authorization: `Bot ${token}`,
			'content-type': 'application/json',
			'user-agent': 'DiscordBot (https://kucedr.com, 1.0.0)',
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
			else put(2, { token, intents: DIRECT_MESSAGES, properties: { os: process.platform, browser: 'Kucedr', device: 'Kucedr' } });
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
				account = `@${d.user.username}`;
			}
			if (t === 'READY' || troubled) port.postMessage({ type: 'ready', account });
			[live, troubled, failures] = [true, false, 0];
		} else if (t === 'MESSAGE_CREATE' && d.content && !d.author?.bot)
			port.postMessage({
				type: 'message',
				id: d.id,
				conversation: { id: d.channel_id, kind: d.guild_id ? 'group' : 'direct' },
				sender: { id: d.author.id, name: d.author.global_name || d.author.username },
				text: d.content,
				at: Date.parse(d.timestamp),
			});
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

// One message at a time, in order; a busy or failing Discord is tried three times.
function send(conversation, text) {
	sending = sending.then(async () => {
		for (let attempt = 1; ; attempt += 1) {
			try {
				await call('POST', `/channels/${conversation}/messages`, { content: text });
				if (troubled && live) {
					troubled = false;
					port.postMessage({ type: 'ready', account });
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

// ponytail: `menu` is ignored. Discord's "/" commands are shown to everyone who writes to the bot, not
// only to linked conversations, so /new, /stop and /help are typed as text instead.
port.on('message', async ({ data }) => {
	if (data?.type === 'send') send(data.conversation, data.text);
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
