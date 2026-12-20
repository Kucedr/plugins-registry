import { createInterface } from 'node:readline';
import { news } from './news.mjs';
import { postComment, submitStory } from './post.mjs';

const TOOLS = [
	{
		name: 'news',
		description:
			'Latest news from Macchina Zero (macchinazero.com), newest first. Each entry has title, author, date, link and text.',
		inputSchema: { type: 'object', properties: {} },
		annotations: { readOnlyHint: true },
	},
	{
		name: 'submit_story',
		description:
			'Post a story to Macchina Zero with your own account (MZ_USERNAME and MZ_ACCESS_KEY). Give a url, a text, or both. Costs 4 streetcred up to 5,000 characters of text; longer text-only stories cost 6, 8 or 10 and need price set to that amount. A link posted in the last 24 hours is not posted again: the existing discussion is returned. Limits: 4 stories per UTC day, 10 minutes apart. Text uses Markdown-style formatting.',
		inputSchema: {
			type: 'object',
			properties: {
				title: { type: 'string', maxLength: 140, description: 'Single line, up to 140 characters.' },
				url: { type: 'string', description: 'Link to the original source.' },
				text: {
					type: 'string',
					description: 'Story text. Up to 5,000 characters with a url, up to 100,000 without.',
				},
				community: { type: 'string', description: 'Community name. Leave out to post to Home.' },
				price: {
					type: 'integer',
					enum: [6, 8, 10],
					description: 'Confirms the price of a text-only story over 5,000 characters.',
				},
			},
			required: ['title'],
		},
	},
	{
		name: 'post_comment',
		description:
			'Comment on a Macchina Zero story, or reply to a comment, with your own account. Costs 1 streetcred. Up to 4,000 characters, 30 seconds between comments, 60 per UTC day.',
		inputSchema: {
			type: 'object',
			properties: {
				story_id: { type: 'integer', description: 'The story id, from its /item/<id> link.' },
				parent_id: { type: 'integer', description: 'The comment id to reply to. Leave out to comment on the story.' },
				text: { type: 'string', maxLength: 4000 },
			},
			required: ['story_id', 'text'],
		},
	},
];

const HANDLERS = { news: () => news(), submit_story: submitStory, post_comment: postComment };

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

createInterface({ input: process.stdin }).on('line', async (line) => {
	let request;
	try {
		request = JSON.parse(line);
	} catch {
		return send({ id: null, error: { code: -32700, message: 'Parse error' } });
	}
	const { id, method, params } = request;
	if (id === undefined) return;
	if (method === 'initialize') {
		return send({
			id,
			result: {
				protocolVersion: params?.protocolVersion ?? '2025-06-18',
				capabilities: { tools: {} },
				serverInfo: { name: 'macchinazero', version: '1.1.0' },
			},
		});
	}
	if (method === 'ping') return send({ id, result: {} });
	if (method === 'tools/list') return send({ id, result: { tools: TOOLS } });
	const handler = method === 'tools/call' && HANDLERS[params?.name];
	if (handler) {
		try {
			const result = await handler(params.arguments ?? {});
			const text = JSON.stringify(result, null, 2);
			return send({ id, result: { content: [{ type: 'text', text }], isError: result?.ok === false } });
		} catch (error) {
			return send({
				id,
				result: { content: [{ type: 'text', text: String(error?.message ?? error) }], isError: true },
			});
		}
	}
	send({ id, error: { code: -32601, message: `Unknown method or tool: ${method}` } });
});
