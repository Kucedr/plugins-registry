import { createHash } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';

// Two connections with the same keys break the WhatsApp session, and Kucedr can run this server more
// than once. The process that holds the lock owns the account; the others pass their calls to it.
const HOME = resolve(process.env.WHATSAPP_HOME || join(homedir(), '.kucedr-whatsapp'));
const SOCKET =
	process.platform === 'win32'
		? `\\\\.\\pipe\\kucedr-whatsapp-${createHash('sha256').update(HOME).digest('hex').slice(0, 16)}`
		: join(HOME, 'bridge.sock');

mkdirSync(HOME, { recursive: true, mode: 0o700 });
const lock = new DatabaseSync(join(HOME, 'lock.db'));

let owner;
let server;

function own() {
	if (owner) return owner;
	try {
		// The system releases this lock when the process ends, however it ends.
		lock.exec('BEGIN EXCLUSIVE');
	} catch {
		return undefined;
	}
	owner = import('./run.mjs').then(({ createRunner }) => createRunner(HOME));
	if (process.platform !== 'win32') rmSync(SOCKET, { force: true });
	server = createServer((socket) => {
		socket.on('error', () => {});
		createInterface({ input: socket }).on('line', async (line) => {
			let answer;
			try {
				const { name, args, listen: wanted, phone } = JSON.parse(line);
				if (wanted) {
					const stop = (await owner).listen(phone, (event) => socket.write(`${JSON.stringify(event)}\n`));
					return void (socket.destroyed ? stop() : socket.on('close', stop));
				}
				answer = { content: await (await owner).run(name, args) };
			} catch (error) {
				answer = { error: String(error?.message ?? error) };
			}
			socket.end(`${JSON.stringify(answer)}\n`);
		});
	}).listen(SOCKET);
	server.on('error', (error) => console.error('bridge socket:', error.message));
	return owner;
}

const pass = (name, args) =>
	new Promise((done, fail) => {
		const socket = createConnection(SOCKET, () => socket.write(`${JSON.stringify({ name, args })}\n`));
		let connected = false;
		socket.on('connect', () => (connected = true));
		socket.on('error', (error) => fail(Object.assign(error, { connected })));
		createInterface({ input: socket })
			.on('error', () => {})
			.on('line', (line) => {
				const { content, error } = JSON.parse(line);
				if (error) fail(Object.assign(new Error(error), { connected }));
				else done(content);
			})
			.on('close', () =>
				fail(Object.assign(new Error('The WhatsApp connection closed during the call.'), { connected }))
			);
	});

export async function call(name, args) {
	for (let attempt = 0; ; attempt++) {
		const runner = await own();
		if (runner) return runner.run(name, args);
		try {
			return await pass(name, args);
		} catch (error) {
			// A call that reached the owner is never repeated: it may have sent a message.
			if (error.connected || attempt === 20) throw error;
			await new Promise((next) => setTimeout(next, 100));
		}
	}
}

/** Hands on the state of the account and the messages that come in, whichever process holds the connection. */
export async function listen(phone, emit) {
	for (;;) {
		const runner = await own();
		if (runner) return void runner.listen(phone, emit);
		await new Promise((ended) => {
			const socket = createConnection(SOCKET, () => socket.write(`${JSON.stringify({ listen: true, phone })}\n`));
			socket.on('error', () => {});
			socket.on('close', ended);
			createInterface({ input: socket })
				.on('error', () => {})
				.on('line', (line) => {
					const event = JSON.parse(line);
					if (event.type) emit(event);
				});
		});
		await new Promise((next) => setTimeout(next, 500));
	}
}

export async function close() {
	server?.close();
	await (await owner?.catch(() => undefined))?.close();
	lock.close();
}
