import { createInterface } from 'node:readline';
import { checkUsername, SITES } from './search.mjs';

const TOOLS = [
	{
		name: 'check_username',
		description:
			"Check on which sites a username is taken, for example to see where the user's own name is used. Asks each site directly for that username's public page. A match only means the name is taken: never present matches as accounts of one person.",
		inputSchema: {
			type: 'object',
			properties: {
				username: {
					type: 'string',
					pattern: '^[A-Za-z0-9_][A-Za-z0-9_.\\-]{0,63}$',
					description: 'The exact username, without @.',
				},
				sites: {
					type: 'array',
					items: { type: 'string', enum: Object.keys(SITES) },
					minItems: 1,
					description: 'Only check these sites. Leave out to check all of them.',
				},
			},
			required: ['username'],
		},
		annotations: { readOnlyHint: true, openWorldHint: true },
	},
];

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

createInterface({ input: process.stdin }).on('line', async (line) => {
	let request;
	try {
		request = JSON.parse(line);
	} catch {
		return send({ id: null, error: { code: -32700, message: 'Parse error' } });
	}
	const { id, method, params } = request ?? {};
	if (id === undefined) return;
	if (method === 'initialize') {
		return send({
			id,
			result: {
				protocolVersion: params?.protocolVersion ?? '2025-06-18',
				capabilities: { tools: {} },
				serverInfo: { name: 'sherlock', version: '1.0.0' },
			},
		});
	}
	if (method === 'ping') return send({ id, result: {} });
	if (method === 'tools/list') return send({ id, result: { tools: TOOLS } });
	if (method === 'tools/call' && params?.name === 'check_username') {
		try {
			const text = JSON.stringify(await checkUsername(params.arguments ?? {}), null, 2);
			return send({ id, result: { content: [{ type: 'text', text }] } });
		} catch (error) {
			return send({
				id,
				result: { content: [{ type: 'text', text: String(error?.message ?? error) }], isError: true },
			});
		}
	}
	send({ id, error: { code: -32601, message: `Unknown method or tool: ${method}` } });
});
