import { readFileSync } from 'node:fs';
import { checkSite } from './check.mjs';

export const { sites: SITES } = JSON.parse(readFileSync(new URL('sites.json', import.meta.url), 'utf8'));

export async function checkUsername({ username, sites = Object.keys(SITES) }) {
	if (typeof username !== 'string' || !/^\w[\w.-]{0,63}$/.test(username))
		throw new Error('username must be 1 to 64 letters, numbers, dots, dashes or underscores, without @ or spaces.');
	if (!Array.isArray(sites) || sites.length === 0) throw new Error('sites must be a list of site names.');
	const unknown = sites.filter((name) => !Object.hasOwn(SITES, name));
	if (unknown.length) throw new Error(`Unknown sites: ${unknown.join(', ')}.`);
	const results = await Promise.all(
		[...new Set(sites)].map((name) => checkSite(name, SITES[name], username))
	);
	const named = (result) => results.filter((entry) => entry.result === result);
	const settled = ['possible_match', 'not_found', 'not_allowed'];
	return {
		username,
		note: 'A possible match means the name is taken on that site. It does not show who owns the account, and accounts on different sites can belong to different people. For common words such as "about" the link may be one of the site\'s own pages. Not found does not guarantee that the name is free to register.',
		possible_matches: named('possible_match').map(({ site, url }) => ({ site, url })),
		not_found: named('not_found').map(({ site }) => site),
		name_not_allowed: named('not_allowed').map(({ site }) => site),
		no_answer: results
			.filter(({ result }) => !settled.includes(result))
			.map(({ site, url, result }) => ({ site, url, reason: result })),
	};
}
