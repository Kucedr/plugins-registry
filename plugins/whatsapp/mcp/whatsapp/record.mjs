import { extractMessageContent, getContentType, proto } from './baileys/index.mjs';

const MEDIA = {
	imageMessage: 'image',
	videoMessage: 'video',
	ptvMessage: 'video',
	audioMessage: 'audio',
	documentMessage: 'document',
	stickerMessage: 'sticker',
};

/** What a WhatsApp message says and carries, or undefined for reactions, calls and other events. */
export function record(message) {
	const content = extractMessageContent(message);
	const type = getContentType(content);
	const body = content?.[type];
	const media = MEDIA[type] ?? null;
	if (!body || (!media && type !== 'conversation' && type !== 'extendedTextMessage')) return undefined;
	const text = typeof body === 'string' ? body : (body.text ?? body.caption ?? '');
	if (!text && !media) return undefined;
	return { content: text, media, filename: body.fileName || null };
}

/** The message as bytes, to download its file or send it again later. */
export const pack = (key, message) =>
	proto.WebMessageInfo.encode({
		key: { remoteJid: key.remoteJid, id: key.id, fromMe: !!key.fromMe, participant: key.participant },
		message,
	}).finish();

export const unpack = (raw) => proto.WebMessageInfo.decode(raw);
