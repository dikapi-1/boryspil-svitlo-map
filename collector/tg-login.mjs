// One-time login to Telegram, run on your own computer: prints the session string for the
// repository secret TG_SESSION. Asks for api_id and api_hash (from https://my.telegram.org),
// the phone number, the code Telegram sends, and the two-step password if you have one.
// Everything stays on your computer; the session string itself is the only output.
//
// Usage: npm run tg-login

import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';

const rl = readline.createInterface({ input: stdin, output: stdout });
const ask = (q) => rl.question(q);

const apiId = Number(process.env.TG_API_ID || await ask('api_id: '));
const apiHash = process.env.TG_API_HASH || await ask('api_hash: ');
const client = new TelegramClient(new StringSession(''), apiId, apiHash, { connectionRetries: 3 });
client.setLogLevel('error');
await client.start({
  phoneNumber: () => ask('Номер телефону (+380...): '),
  phoneCode: () => ask('Код, який прийшов у Telegram: '),
  password: () => ask('Пароль двоетапної перевірки (якщо є): '),
  onError: (e) => console.error(e.message),
});
console.log('\nГотово. Скопіюйте рядок нижче в секрет репозиторію TG_SESSION і нікому його не показуйте:\n');
console.log(client.session.save());
await client.disconnect();
rl.close();
process.exit(0);
