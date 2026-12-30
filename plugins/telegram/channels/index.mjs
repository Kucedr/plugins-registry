// Telegram channel for Kucedr. It only moves text: what people write to the bot goes to the app, and
// what the app answers goes back. The app decides who is answered. This script holds the bot token
// and nothing else, and contacts api.telegram.org only.
const port = process.parentPort;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let api = '';
let account;
let offset;
let stopped = false;
let troubled = false;
let sending = Promise.resolve();

async function call(method, body, timeout = 30_000) {
	const response = await fetch(`${api}/${method}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(timeout),
	});
	const reply = await response.json().catch(() => undefined);
	if (reply?.ok) return reply.result;
	throw Object.assign(new Error(reply?.description ?? `Telegram answered ${response.status}.`), {
		code: reply?.error_code ?? response.status,
		wait: reply?.parameters?.retry_after,
	});
}

// What went wrong, without the request address: that holds the token.
const problem = (error) =>
	error.code === 401 || error.code === 404
		? 'Telegram refused the bot token. Check it and save it again.'
		: error.code === 409
			? "Another program is reading this bot's messages. Stop it, or use a bot of its own for Kucedr."
			: error.code
				? `Telegram: ${error.message}`
				: 'No connection to Telegram; trying again.';

async function poll() {
	let failures = 0;
	while (!stopped) {
		try {
			// Long polling: Telegram holds the request until someone writes, for up to 50 seconds.
			const updates = await call('getUpdates', { offset, timeout: 50, allowed_updates: ['message'] }, 70_000);
			if (troubled) port.postMessage({ type: 'ready', account });
			troubled = false;
			failures = 0;
			for (const update of updates) {
				offset = update.update_id + 1;
				const message = update.message;
				if (typeof message?.text !== 'string' || !message.from || message.from.is_bot) continue;
				port.postMessage({
					type: 'message',
					id: String(update.update_id),
					conversation: { id: String(message.chat.id), kind: message.chat.type === 'private' ? 'direct' : 'group' },
					sender: {
						id: String(message.from.id),
						name: [message.from.first_name, message.from.last_name].filter(Boolean).join(' ') || message.from.username,
					},
					text: message.text,
					at: message.date * 1000,
					...(message.forward_origin ? { forwarded: true } : {}),
				});
			}
		} catch (error) {
			if (stopped) return;
			troubled = true;
			const refused = error.code === 401 || error.code === 404;
			port.postMessage({ type: 'status', state: refused || error.code === 409 ? 'error' : 'starting', error: problem(error) });
			// A refused token stays refused: wait here for the app to start the channel again with another.
			if (refused) return;
			failures += 1;
			await sleep(Math.min(30_000, 1000 * 2 ** failures));
		}
	}
}

// One message at a time, in order; a busy or failing Telegram is tried three times.
function send(conversation, text) {
	sending = sending.then(async () => {
		for (let attempt = 1; ; attempt += 1) {
			try {
				await call('sendMessage', { chat_id: conversation, text });
				return;
			} catch (error) {
				const final = attempt === 3 || (error.code && error.code !== 429 && error.code < 500);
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

// The commands the app lists for a linked conversation, as that chat's "/" menu; none takes the menu away.
function menu(conversation, commands) {
	const scope = { type: 'chat', chat_id: conversation };
	sending = sending.then(() =>
		(commands.length ? call('setMyCommands', { commands, scope }) : call('deleteMyCommands', { scope })).catch((error) =>
			console.warn(`The "/" menu could not be set. ${problem(error)}`)
		)
	);
}

port.on('message', async ({ data }) => {
	if (data?.type === 'send') send(data.conversation, data.text);
	// Shows "typing" for five seconds, or until the bot writes; the app repeats it while its agent works.
	else if (data?.type === 'typing') call('sendChatAction', { chat_id: data.conversation, action: 'typing' }).catch(() => {});
	else if (data?.type === 'menu' && Array.isArray(data.commands)) menu(data.conversation, data.commands);
	else if (data?.type === 'stop') {
		stopped = true;
		process.exit(0);
	} else if (data?.type === 'start' && !api) {
		// `api` is only ever set by the plugin's own test, to point at a stand-in server.
		api = `${data.settings.api ?? 'https://api.telegram.org'}/bot${data.settings.token}`;
		for (let failures = 1; !stopped; failures += 1) {
			try {
				account = `@${(await call('getMe', {})).username}`;
				break;
			} catch (error) {
				const refused = error.code === 401 || error.code === 404;
				port.postMessage({ type: 'status', state: refused ? 'error' : 'starting', error: problem(error) });
				if (refused) return;
				await sleep(Math.min(30_000, 1000 * 2 ** failures));
			}
		}
		port.postMessage({ type: 'ready', account });
		void poll();
	}
});
