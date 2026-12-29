const tool = (name, description, properties, required, annotations) => ({
	name,
	description,
	inputSchema: { type: 'object', properties, required },
	annotations: { openWorldHint: true, ...annotations },
});
const READ = { readOnlyHint: true };

const string = (description) => ({ type: 'string', description });
const count = (description, byDefault, maximum) => ({
	type: 'integer',
	minimum: 0,
	maximum,
	default: byDefault,
	description,
});
const PERSON = string('Phone number with country code, or JID such as 391234567890@s.whatsapp.net.');
const RECIPIENT = string(
	'Phone number with country code, or the JID of a person (…@s.whatsapp.net) or group (…@g.us). For groups use the JID from list_chats.'
);
const LIMIT = count('How many to return.', 20, 100);
const PAGE = count('Page number, from 0.', 0, 100000);

export const TOOLS = [
	tool(
		'link_device',
		"Links the user's WhatsApp account, or tells which account is linked. Without phone_number it returns a link to a page with a QR code: give the user that link. With phone_number it returns a code the user types on the phone.",
		{ phone_number: string("The user's own number with country code, to link with a code instead of a QR code.") },
		[],
		{ readOnlyHint: false, destructiveHint: false }
	),
	tool(
		'unlink_device',
		'Unlinks the WhatsApp account and deletes its messages and downloaded files from this computer. Nothing is deleted on the phone.',
		{},
		[],
		{ readOnlyHint: false, destructiveHint: true }
	),
	tool(
		'search_contacts',
		'Search WhatsApp contacts by name or phone number.',
		{ query: string('Part of a name or phone number.') },
		['query'],
		READ
	),
	tool(
		'list_messages',
		'Search or list WhatsApp messages, newest matches first, with the messages around each match. The result is in order of time and marks the matches.',
		{
			after: string('Only messages after this ISO 8601 date or time.'),
			before: string('Only messages before this ISO 8601 date or time.'),
			sender_phone_number: PERSON,
			chat_jid: string('Only messages of this chat.'),
			query: string('Only messages that contain this text.'),
			limit: LIMIT,
			page: PAGE,
			include_context: { type: 'boolean', default: true, description: 'Include the messages around each match.' },
			context_before: count('Messages before each match.', 1, 20),
			context_after: count('Messages after each match.', 1, 20),
		},
		[],
		READ
	),
	tool(
		'list_chats',
		'List WhatsApp chats and groups with their last message.',
		{
			query: string('Only chats whose name or JID contains this text.'),
			limit: LIMIT,
			page: PAGE,
			include_last_message: { type: 'boolean', default: true, description: 'Include the last message of each chat.' },
			sort_by: { type: 'string', enum: ['last_active', 'name'], default: 'last_active' },
		},
		[],
		READ
	),
	tool(
		'get_chat',
		'Get one WhatsApp chat by its JID.',
		{ chat_jid: string('The JID of the chat.'), include_last_message: { type: 'boolean', default: true } },
		['chat_jid'],
		READ
	),
	tool(
		'get_direct_chat_by_contact',
		'Get the direct WhatsApp chat with a person.',
		{ sender_phone_number: PERSON },
		['sender_phone_number'],
		READ
	),
	tool(
		'get_contact_chats',
		'List every WhatsApp chat, groups included, in which a person has written.',
		{ jid: PERSON, limit: LIMIT, page: PAGE },
		['jid'],
		READ
	),
	tool(
		'get_last_interaction',
		'Get the most recent WhatsApp message from or with a person.',
		{ jid: PERSON },
		['jid'],
		READ
	),
	tool(
		'get_message_context',
		'Get the messages before and after one WhatsApp message.',
		{
			message_id: string('The ID of the message.'),
			chat_jid: string('The chat of the message.'),
			before: count('Messages before it.', 5, 50),
			after: count('Messages after it.', 5, 50),
		},
		['message_id'],
		READ
	),
	tool(
		'send_message',
		"Send a WhatsApp text message from the user's account.",
		{ recipient: RECIPIENT, message: string('The text to send.') },
		['recipient', 'message'],
		{ readOnlyHint: false, destructiveHint: true }
	),
	tool(
		'send_file',
		"Send a picture, video, audio file or document from the user's WhatsApp account.",
		{
			recipient: RECIPIENT,
			media_path: string('Absolute path of the file.'),
			caption: string('Text shown with the file.'),
		},
		['recipient', 'media_path'],
		{ readOnlyHint: false, destructiveHint: true }
	),
	tool(
		'send_audio_message',
		"Send an audio file as a WhatsApp voice message from the user's account. Files other than Ogg Opus need ffmpeg on this computer; without it, use send_file.",
		{ recipient: RECIPIENT, media_path: string('Absolute path of the audio file.') },
		['recipient', 'media_path'],
		{ readOnlyHint: false, destructiveHint: true }
	),
	tool(
		'download_media',
		'Download the picture, video, audio or document of a WhatsApp message and return the path of the file.',
		{ message_id: string('The ID of the message.'), chat_jid: string('The JID of its chat.') },
		['message_id', 'chat_jid'],
		{ readOnlyHint: false, destructiveHint: false }
	),
];
