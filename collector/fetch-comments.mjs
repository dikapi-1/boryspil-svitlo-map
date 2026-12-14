// Residents' comments under posts of public Telegram channels (their linked discussion groups).
// The web preview does not show comments, so this uses the Telegram API with a user account:
// repository secrets TG_API_ID, TG_API_HASH (my.telegram.org) and TG_SESSION (npm run tg-login).
// Only reads; nothing is posted. Author names and ids are not kept.

import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';

/**
 * Comments from the last `hours` under the newest posts of each channel.
 * Returns { comments: [{ channel, date, url, text }], errors: { channel: message } }.
 */
export async function readComments({ apiId, apiHash, session, channels, hours = 6, posts = 15 }) {
  const client = new TelegramClient(new StringSession(session), Number(apiId), apiHash, { connectionRetries: 3 });
  client.setLogLevel('error');
  const since = Date.now() / 1000 - hours * 3600;
  const comments = [];
  const errors = {};
  await client.connect();
  try {
    for (const channel of channels) {
      try {
        const list = await client.getMessages(channel, { limit: posts });
        for (const post of list) {
          if (!post.replies?.replies) continue;
          // Posts are newest first; an old post can still get new comments, so all `posts` are checked.
          const replies = await client.getMessages(channel, { replyTo: post.id, limit: 100 });
          for (const c of replies) {
            if (c.date < since || !c.message) continue;
            comments.push({
              channel,
              date: new Date(c.date * 1000).toISOString(),
              url: `https://t.me/${channel}/${post.id}?comment=${c.id}`,
              text: c.message,
            });
          }
          await new Promise((r) => setTimeout(r, 500));
        }
      } catch (e) {
        errors[channel] = e.errorMessage || e.message;
      }
    }
  } finally {
    await client.disconnect();
  }
  comments.sort((a, b) => (a.date < b.date ? 1 : -1));
  return { comments, errors };
}
