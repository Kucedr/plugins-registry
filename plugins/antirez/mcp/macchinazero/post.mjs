const SITE = 'https://macchinazero.com';
const HEADERS = { 'user-agent': 'Kucedr Macchina Zero MCP' };

let jar = {};
let csrf;

const cookies = () =>
	Object.entries(jar)
		.map(([name, value]) => `${name}=${value}`)
		.join('; ');

async function request(path, body) {
	const response = await fetch(SITE + path, {
		method: body ? 'POST' : 'GET',
		redirect: 'manual',
		signal: AbortSignal.timeout(15000),
		headers: {
			...HEADERS,
			cookie: cookies(),
			...(body && { origin: SITE, 'content-type': 'application/x-www-form-urlencoded' }),
		},
		body: body && new URLSearchParams(body),
	});
	for (const line of response.headers.getSetCookie()) {
		const [pair] = line.split(';');
		const index = pair.indexOf('=');
		jar[pair.slice(0, index)] = pair.slice(index + 1);
	}
	return { status: response.status, location: response.headers.get('location'), html: await response.text() };
}

const formToken = (html) => html.match(/name="csrf" value="([^"]+)"/)?.[1];

const notice = (html) =>
	html
		.match(/<p class="notice"[^>]*>([\s\S]*?)<\/p>/)?.[1]
		?.replace(/<[^>]+>/g, '')
		.replace(/\s+/g, ' ')
		.trim();

async function login() {
	const name = process.env.MZ_USERNAME?.trim();
	const key = process.env.MZ_ACCESS_KEY?.trim();
	if (!name || !key)
		throw new Error(
			'Posting needs MZ_USERNAME and MZ_ACCESS_KEY: your Macchina Zero username and access key (mz_...). Set them on the Macchina Zero server in Settings → MCP. Reading news works without them.'
		);
	jar = {};
	const page = await request('/login');
	const result = await request('/login', { csrf: formToken(page.html), next: '/submit', name, key });
	if (result.status !== 303) throw new Error(notice(result.html) ?? `Login failed (${result.status}).`);
	csrf = formToken((await request('/submit')).html);
	if (!csrf) throw new Error('Logged in, but the submit form could not be read.');
}

// One login per process; an expired session or form signs in again once.
async function post(path, fields) {
	if (!csrf) await login();
	let result = await request(path, { csrf, byline: 'named', ...fields });
	if (result.status === 401 || result.status === 403) {
		await login();
		result = await request(path, { csrf, byline: 'named', ...fields });
	}
	const duplicate = jar['__Host-mz-duplicate'];
	delete jar['__Host-mz-duplicate'];
	if (result.status === 303 && result.location && !result.location.startsWith('/login'))
		return duplicate
			? {
					ok: false,
					url: new URL(result.location, SITE).href,
					detail: 'This link was posted here in the last 24 hours, so nothing was posted or charged. Comment on that discussion instead.',
				}
			: { ok: true, url: new URL(result.location, SITE).href };
	return { ok: false, detail: notice(result.html) ?? `Macchina Zero answered ${result.status}.` };
}

export function submitStory({ title, url, text, community, price }) {
	if (!url && !text) throw new Error('Give a url, a text, or both.');
	const query = community ? `?sub=${encodeURIComponent(community)}` : '';
	return post(`/submit${query}`, {
		title,
		url: url ?? '',
		text: text ?? '',
		...(price !== undefined && { price: String(price) }),
	});
}

export function postComment({ story_id, parent_id, text }) {
	return post('/comment', { root: String(story_id), parent: String(parent_id ?? story_id), text });
}
