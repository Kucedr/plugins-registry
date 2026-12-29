import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { qrSvg } from './baileys/index.mjs';

const html = (body, refresh) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Link WhatsApp</title>
${refresh ? '<meta http-equiv="refresh" content="3">' : ''}
<style>body{font:16px/1.5 system-ui,sans-serif;color:#111;background:#fff;max-width:24rem;margin:3rem auto;padding:0 1rem;text-align:center}ol{text-align:left}</style>
</head><body><h1>Link WhatsApp</h1>${body}</body></html>`;

/** A page on this computer that shows the QR code, which WhatsApp replaces every few seconds. Returns its address. */
export async function openPage(client) {
	const path = `/${randomUUID()}`;
	const server = createServer((request, response) => {
		if (request.url !== path) return response.writeHead(404).end();
		response.writeHead(200, {
			'content-type': 'text/html; charset=utf-8',
			'cache-control': 'no-store',
			'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
			'referrer-policy': 'no-referrer',
		});
		if (client.linked())
			return response.end(html('<p role="status">Linked. You can close this page and go back to Kucedr.</p>'));
		if (client.link.failed || !client.link.qr)
			return response.end(html('<p role="status">This code has expired. Ask Kucedr to link WhatsApp again.</p>'));
		response.end(
			html(
				`<div role="img" aria-label="QR code to link WhatsApp">${qrSvg(client.link.qr)}</div>
<ol><li>Open WhatsApp on your phone.</li><li>Go to Settings, then Linked devices.</li><li>Tap Link a device and scan this code.</li></ol>`,
				true
			)
		);
	});
	await new Promise((resolve, fail) => server.once('error', fail).listen(0, '127.0.0.1', resolve));
	setTimeout(() => server.close(), 10 * 60_000).unref();
	server.unref();
	return { url: `http://127.0.0.1:${server.address().port}${path}`, close: () => server.close() };
}
