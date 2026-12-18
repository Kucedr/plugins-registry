// Runs the Telegram channel script against a stand-in Telegram server, with a stand-in for the port the app gives it.
// Usage: node scripts/telegram.test.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';

const TOKEN = '123:test';
const sent = [];
const calls = [];
let updates = [
	{ update_id: 7, message: { message_id: 1, date: 1_700_000_000, text: 'hello', chat: { id: 55, type: 'private' }, from: { id: 55, first_name: 'Ada', last_name: 'L' } } },
	{ update_id: 8, message: { message_id: 2, date: 1_700_000_001, text: 'in a group', chat: { id: -100, type: 'supergroup' }, from: { id: 56, username: 'bob' } } },
	{ update_id: 9, message: { message_id: 3, date: 1_700_000_002, chat: { id: 55, type: 'private' }, from: { id: 55, first_name: 'Ada' }, photo: [] } },
];
let busy = 1;
const server = createServer((request, response) => {
	let body = '';
	request.on('data', (chunk) => (body += chunk));
	request.on('end', () => {
		const [, token, method] = /^\/bot([^/]+)\/(\w+)$/.exec(request.url) ?? [];
		const input = JSON.parse(body || '{}');
		calls.push([method, input]);
		const answer = (status, reply) => {
			response.writeHead(status, { 'content-type': 'application/json' });
			response.end(JSON.stringify(reply));
		};
		if (token !== TOKEN) return answer(401, { ok: false, error_code: 401, description: 'Unauthorized' });
		if (method === 'getMe') return answer(200, { ok: true, result: { username: 'kucedr_test_bot' } });
		if (method === 'getUpdates') {
			const batch = updates.filter((update) => input.offset === undefined || update.update_id >= input.offset);
			updates = [];
			return batch.length ? answer(200, { ok: true, result: batch }) : setTimeout(() => answer(200, { ok: true, result: [] }), 200);
		}
		if (method === 'sendMessage') {
			// The first send is told to wait, as a busy Telegram does.
			if (busy-- > 0) return answer(429, { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 0.05 } });
			sent.push(input);
			return answer(200, { ok: true, result: {} });
		}
		answer(404, { ok: false, error_code: 404, description: 'Not Found' });
	});
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const api = `http://127.0.0.1:${server.address().port}`;

const toScript = new EventEmitter();
const fromScript = [];
process.parentPort = { on: (name, listener) => toScript.on(name, listener), postMessage: (message) => fromScript.push(message) };
await import('../plugins/telegram/channels/index.mjs');
const until = async (test) => {
	for (let tries = 0; !test(); tries += 1) {
		assert.ok(tries < 200, `timed out; the script said ${JSON.stringify(fromScript)}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
};

toScript.emit('message', { data: { type: 'start', settings: { token: TOKEN, api } } });
await until(() => fromScript.some((message) => message.type === 'message' && message.id === '8'));
assert.deepEqual(fromScript[0], { type: 'ready', account: '@kucedr_test_bot' });
assert.deepEqual(
	fromScript.filter((message) => message.type === 'message'),
	[
		{ type: 'message', id: '7', conversation: { id: '55', kind: 'direct' }, sender: { id: '55', name: 'Ada L' }, text: 'hello', at: 1_700_000_000_000 },
		{ type: 'message', id: '8', conversation: { id: '-100', kind: 'group' }, sender: { id: '56', name: 'bob' }, text: 'in a group', at: 1_700_000_001_000 },
	],
	'text messages are passed on with who sent them and when; one without text is not'
);
await until(() => calls.filter(([method]) => method === 'getUpdates').length >= 2);
assert.equal(calls.filter(([method]) => method === 'getUpdates')[1][1].offset, 10, 'the next poll confirms every update it was given');

toScript.emit('message', { data: { type: 'send', conversation: '55', text: 'first' } });
toScript.emit('message', { data: { type: 'send', conversation: '55', text: 'second' } });
await until(() => sent.length === 2);
assert.deepEqual(sent, [{ chat_id: '55', text: 'first' }, { chat_id: '55', text: 'second' }], 'replies arrive in order, the first after Telegram asked to wait');
assert.ok(!JSON.stringify(fromScript).includes(TOKEN), 'the token is in nothing the script tells the app');

// A second copy of the script with a token Telegram refuses: it says so and never reports ready.
const toRefused = new EventEmitter();
const fromRefused = [];
process.parentPort = { on: (name, listener) => toRefused.on(name, listener), postMessage: (message) => fromRefused.push(message) };
await import('../plugins/telegram/channels/index.mjs?refused');
toRefused.emit('message', { data: { type: 'start', settings: { token: 'wrong', api } } });
await until(() => fromRefused.length > 0);
assert.deepEqual(fromRefused, [{ type: 'status', state: 'error', error: 'Telegram refused the bot token. Check it and save it again.' }]);

console.log('telegram channel: ok');
server.close();
toScript.emit('message', { data: { type: 'stop' } });
