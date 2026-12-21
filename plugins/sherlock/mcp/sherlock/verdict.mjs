const BLOCKED =
	/challenge-error-text|<title>(?:Just a moment|Client Challenge|Security Verification)|name="jsc_token"|SlardarWAF|AwsWafIntegration|POW_CHALLENGE_DATA/;

export function verdict(site, response, body) {
	const { status, headers } = response;
	if (headers.get('cf-mitigated') === 'challenge' || BLOCKED.test(body)) return 'blocked by a bot check';
	if ([404, 410, site.errorCode].includes(status)) return 'not_found';
	if (!response.ok) return `answered ${status}`;
	if (site.unclearMsg && body.includes(site.unclearMsg)) return 'gave no clear answer';
	return [site.errorMsg ?? []].flat().some((message) => body.includes(message))
		? 'not_found'
		: 'possible_match';
}
