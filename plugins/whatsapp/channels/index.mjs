// WhatsApp channel for Kucedr. It only moves text: what people write to the account goes to the app, and
// what the app answers goes back. The app decides who is answered. The connection is the one the plugin's
// MCP server uses, because an account's keys may only be in use once.
import { call, listen } from '../mcp/whatsapp/bridge.mjs';

const port = process.parentPort;
let started = false;
let sending = Promise.resolve();

console.log = console.info = console.debug = console.error;

// One message at a time, in order.
function send(jid, text) {
	sending = sending
		.then(() => call('channel_send', { jid, text }))
		.catch((error) =>
			port.postMessage({ type: 'status', state: 'error', error: `A reply could not be sent. ${error.message}` })
		);
}

port.on('message', ({ data }) => {
	if (data?.type === 'send') send(data.conversation, data.text);
	else if (data?.type === 'typing') call('channel_typing', { jid: data.conversation }).catch(() => {});
	else if (data?.type === 'stop') process.exit(0);
	else if (data?.type === 'start' && !started) {
		started = true;
		listen(data.settings?.phone_number, (event) => port.postMessage(event)).catch((error) => {
			console.error(error);
			process.exit(1);
		});
	}
});
