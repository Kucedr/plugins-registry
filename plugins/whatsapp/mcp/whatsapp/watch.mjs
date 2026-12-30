const HOW = 'On your phone: WhatsApp > Settings > Linked devices > Link a device > Link with phone number instead. Type';
const CONNECTED = 30_000;
const LINKING = 3000;
const SLOWEST = 300_000;

/** Keeps the account connected while a channel listens, and tells each channel its state and the messages that come in. */
export function createWatch(client, pair) {
	const listeners = new Set();
	let timer;
	let failures = 0;

	async function unlinked(listener) {
		if (!listener.phone)
			return 'No WhatsApp account is linked. Save your number below and switch the channel off and on, or ask Kucedr in a chat to link WhatsApp.';
		if (!listener.paired) {
			listener.paired = true;
			try {
				listener.code = await pair(listener.phone);
			} catch (error) {
				listener.failed = error.message;
			}
		}
		if (listener.failed) return `WhatsApp gave no code. ${listener.failed}`;
		return client.link.failed
			? 'The code was not used in time. Switch the channel off and on to get another.'
			: `${HOW} ${listener.code}.`;
	}

	async function stateFor(listener) {
		if (!client.linked()) return { type: 'status', state: 'error', error: await unlinked(listener) };
		try {
			await client.ready();
			// Unlinked later on, it waits to be asked: each code makes the phone ring.
			listener.phone = undefined;
			return { type: 'ready', account: `+${client.account().id.split(/[:@]/)[0]}` };
		} catch (error) {
			return { type: 'status', state: 'starting', error: error.message };
		}
	}

	async function check() {
		clearTimeout(timer);
		let connected = false;
		for (const listener of listeners) {
			const state = await stateFor(listener);
			connected ||= state.type === 'ready';
			const said = JSON.stringify(state);
			if (said !== listener.said) listener.emit(state);
			listener.said = said;
		}
		failures = connected || !client.linked() ? 0 : failures + 1;
		clearTimeout(timer);
		if (listeners.size)
			timer = setTimeout(check, connected ? CONNECTED : Math.min(SLOWEST, LINKING * 2 ** failures));
	}

	return {
		add(phone, emit) {
			const listener = { phone, emit };
			listeners.add(listener);
			void check();
			return () => listeners.delete(listener);
		},
		heard({ id, chat_jid, sender, name, content, time }) {
			const message = {
				type: 'message',
				id,
				conversation: { id: chat_jid, kind: 'direct' },
				sender: { id: sender, ...(name ? { name: name.slice(0, 200) } : {}) },
				text: content,
				at: time * 1000,
			};
			for (const listener of listeners) listener.emit(message);
		},
		close() {
			listeners.clear();
			clearTimeout(timer);
		},
	};
}
