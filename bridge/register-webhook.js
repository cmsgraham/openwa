// One-shot helper: register this bridge's URL as a webhook in OpenWA.
import 'dotenv/config';

const {
  OPENWA_BASE_URL,
  OPENWA_API_KEY,
  OPENWA_SESSION_ID,
  WEBHOOK_SECRET,
  BRIDGE_PORT = '4000',
} = process.env;

const url = process.argv[2] || `http://host.docker.internal:${BRIDGE_PORT}/webhook`;

const body = {
  url,
  events: ['message.received'],
  secret: WEBHOOK_SECRET,
  retryCount: 3,
};

const res = await fetch(`${OPENWA_BASE_URL}/sessions/${OPENWA_SESSION_ID}/webhooks`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-API-Key': OPENWA_API_KEY },
  body: JSON.stringify(body),
});
console.log(res.status, await res.text());
