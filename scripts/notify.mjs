#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createSign } from 'node:crypto';

const SHELF = required('SHELF');
const PROJECT = required('PROJECT_ID');
const TOPIC = required('FCM_TOPIC');
const [rangeBefore, rangeAfter] = required('RANGE').split('..');
const DRY = (process.env.DRY_RUN ?? '') === '1';
const DB = process.env.PUSH_DB ?? 'webpush';
const DOCS = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/${DB}/documents`;

async function main() {
  const rawEvents = collectEvents();
  if (rawEvents.length === 0) {
    console.log('no shelf events in this push');
    return;
  }
  console.log(`${rawEvents.length} shelf event(s): ${rawEvents.map((e) => `${e.event} ${e.isbn ?? e.title}`).join(', ')}`);
  const events = await enrich(rawEvents);
  if (DRY) {
    console.log(JSON.stringify({ v: '1', shelf: SHELF, events }, null, 2));
    return;
  }

  const token = await accessToken();
  const state = await firestoreGet(`state/notify-${SHELF}`, token);
  if (state?.fields?.sha?.stringValue === rangeAfter && (process.env.FORCE ?? "") !== "1") {
    console.log(`already notified for ${rangeAfter}, skipping`);
    return;
  }

  if ((process.env.SKIP_FCM ?? "") === "1") {
    console.log("SKIP_FCM=1: FCM topic message not sent");
  } else {
    await sendFcm(token, events);
  }
  await sendWebPush(token, events);

  await firestorePatch(`state/notify-${SHELF}`, { sha: { stringValue: rangeAfter }, notified_at: { timestampValue: new Date().toISOString() } }, token);
  console.log(`state stamped at ${rangeAfter}`);
}

function git(args) {
  try {
    return { out: execFileSync('git', args, { encoding: 'utf8' }) };
  } catch {
    return { out: null };
  }
}

function resolveRange() {
  const hasBase = rangeBefore !== '0'.repeat(40) && git(['rev-parse', '--verify', `${rangeBefore}^{commit}`]).out !== null;
  if (!hasBase) {
    console.log(`range base ${rangeBefore} unavailable (first push or force-push?), falling back to ${rangeAfter}^..${rangeAfter}`);
    return [`${rangeAfter}^`, rangeAfter];
  }
  return [rangeBefore, rangeAfter];
}

function collectEvents() {
  const [from, to] = resolveRange();
  const diff = git(['diff', '--name-status', from, to, '--', 'content/book/']);
  if (diff.out === null) throw new Error(`git diff ${from}..${to} failed`);
  const events = [];
  for (const line of diff.out.split('\n').filter(Boolean)) {
    const [code, ...paths] = line.split('\t');
    if (!code.startsWith('A') && !code.startsWith('M') && !code.startsWith('R')) continue;
    const path = code.startsWith('R') ? paths[1] : paths[0];
    const after = frontmatter(git(['show', `${to}:${path}`]).out);
    const before = code.startsWith('A') ? null : frontmatter(git(['show', `${from}:${path}`]).out);
    if (!after?.title) continue;
    const base = { isbn: after.isbn ?? null, title: after.title, author: after.author ?? null };
    if (isRead(after) && !isRead(before)) {
      events.push({ event: 'read', ...base, read_date: dated(after.read_date) ? after.read_date : null });
    } else if (!isRead(after) && after.ongoing === 'true' && before?.ongoing !== 'true') {
      events.push({ event: 'ongoing', ...base, read_date: null });
    }
  }
  const byTitle = new Intl.Collator('fr', { sensitivity: 'base', numeric: true }).compare;
  events.sort((a, b) => (b.read_date ?? '0000').localeCompare(a.read_date ?? '0000') || byTitle(a.title, b.title));
  return events;
}

// Url shapes belong to the site generator, not to this script: lift them from the published payload.
async function enrich(events) {
  if (!process.env.BOOKS_URL) return events;
  let rows;
  try {
    const res = await fetch(process.env.BOOKS_URL, { headers: { 'cache-control': 'no-cache' } });
    if (!res.ok) throw new Error(`books.json answered ${res.status}`);
    rows = (await res.json()).books ?? [];
  } catch (e) {
    console.log(`event urls not enriched: ${e.message}`);
    return events;
  }
  const byIsbn = new Map(rows.map((row) => [row.isbn, row]));
  return events.map((event) => {
    const row = byIsbn.get(event.isbn);
    if (!row) return event;
    return { ...event, cover: row.cover ?? null, link: row.link ?? null, detail: row.detail ?? null };
  });
}

function frontmatter(blob) {
  const block = blob?.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!block) return null;
  const fm = {};
  for (const line of block[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_]+):\s*(.*)$/);
    if (kv) fm[kv[1]] = kv[2].trim().replace(/^['"](.*)['"]$/, '$1');
  }
  return fm;
}

const dated = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s ?? '');
const rated = (s) => /^\d+$/.test(s ?? '') && +s >= 1 && +s <= 10;
const isRead = (fm) => fm !== null && (rated(fm.rating) || dated(fm.read_date));

async function accessToken() {
  if (process.env.ACCESS_TOKEN) return process.env.ACCESS_TOKEN;
  const key = JSON.parse(readFileSync(required('GOOGLE_APPLICATION_CREDENTIALS'), 'utf8'));
  const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: key.client_email,
    sub: key.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3500,
  };
  const input = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}`;
  const signature = createSign('RSA-SHA256').update(input).sign(key.private_key).toString('base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${input}.${signature}` }),
  });
  const json = await res.json();
  if (!json.access_token) throw new Error(`oauth token failed: ${json.error_description ?? JSON.stringify(json)}`);
  return json.access_token;
}

async function sendFcm(token, events) {
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${PROJECT}/messages:send`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      message: {
        topic: TOPIC,
        android: { priority: 'high' },
        data: { v: '1', shelf: SHELF, events: JSON.stringify(events) },
      },
    }),
  });
  if (!res.ok) throw new Error(`fcm send failed (${res.status}): ${await res.text()}`);
  console.log('fcm topic message sent:', (await res.json()).name);
}

async function sendWebPush(token, events) {
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  const publicKey = process.env.VAPID_PUBLIC_KEY || vapidPublicKeyFromSite();
  if (!privateKey || !publicKey) {
    console.log('web push skipped: VAPID keys not configured');
    return;
  }
  // web-push 4 is ESM with named exports only (no default export)
  const webpush = await import('web-push');
  const vapidDetails = { subject: process.env.VAPID_SUBJECT ?? `https://${SHELF === 'fanny' ? 'fanny-lit.web.app' : 'lecture.opatry.net'}`, publicKey, privateKey };

  let delivered = 0;
  let pruned = 0;
  for (const doc of await firestoreQuery(`webpush/${SHELF}`, 'subscribers', token)) {
    const fields = doc.fields ?? {};
    const keys = fields.keys?.mapValue?.fields ?? {};
    const endpoint = fields.endpoint?.stringValue;
    const p256dh = keys.p256dh?.stringValue;
    const auth = keys.auth?.stringValue;
    if (!endpoint || !p256dh || !auth) continue;
    try {
      await webpush.sendNotification({ endpoint, keys: { p256dh, auth } }, JSON.stringify({ v: '1', shelf: SHELF, events }), {
        TTL: 86400,
        headers: { Urgency: 'high' },
        vapidDetails,
      });
      delivered++;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) {
        const path = doc.name.replace(`projects/${PROJECT}/databases/${DB}/documents/`, '');
        await firestoreDelete(path, token);
        pruned++;
      } else {
        console.error(`web push failed for one subscriber (${e.statusCode ?? 'transport'}): ${e.reason ?? e.message}`);
      }
    }
  }
  console.log(`web push delivered to ${delivered} subscriber(s), pruned ${pruned} dead endpoint(s)`);
}

async function firestoreGet(path, token) {
  const res = await fetch(`${DOCS}/${path}`, { headers: auth(token) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`firestore read ${path} failed (${res.status})`);
  return res.json();
}

async function firestoreQuery(parent, collectionId, token) {
  const res = await fetch(`${DOCS}/${parent}:runQuery`, {
    method: 'POST',
    headers: { ...auth(token), 'content-type': 'application/json' },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId }] } }),
  });
  if (!res.ok) throw new Error(`firestore query failed (${res.status})`);
  const rows = await res.json();
  return rows.map((row) => row.document).filter(Boolean);
}

async function firestoreDelete(path, token) {
  const res = await fetch(`${DOCS}/${path}`, { method: 'DELETE', headers: auth(token) });
  if (!res.ok) throw new Error(`firestore delete ${path} failed (${res.status})`);
}

async function firestorePatch(path, fields, token) {
  const mask = Object.keys(fields).map((f) => `updateMask.fieldPaths=${f}`).join('&');
  const res = await fetch(`${DOCS}/${path}?${mask}`, {
    method: 'PATCH',
    headers: { ...auth(token), 'content-type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw new Error(`firestore write ${path} failed (${res.status})`);
}

function auth(token) {
  return { authorization: `Bearer ${token}` };
}

function vapidPublicKeyFromSite() {
  const line = readFileSync('nanoc.yaml', 'utf8').match(/^ {2}vapid_public_key:\s*'([^']+)'/m);
  return line?.[1] ?? null;
}

function required(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`missing ${name} environment variable`);
    process.exit(2);
  }
  return value;
}

main().catch((e) => {
  console.error(String(e.message ?? e));
  process.exit(1);
});
