import { verdict } from './verdict.mjs';

export async function checkSite(name, site, username) {
	const fill = (text) => text.replaceAll('{}', site.lowercase ? username.toLowerCase() : username);
	const url = fill(site.url);
	if (site.regexCheck && !new RegExp(site.regexCheck).test(username))
		return { site: name, url, result: 'not_allowed' };
	try {
		const response = await fetch(fill(site.urlProbe ?? site.url), {
			headers: { 'User-Agent': 'username-check/1.0' },
			signal: AbortSignal.timeout(10000),
		});
		return { site: name, url, result: verdict(site, response, await response.text()) };
	} catch (error) {
		return { site: name, url, result: error?.name === 'TimeoutError' ? 'timed out' : 'could not connect' };
	}
}
