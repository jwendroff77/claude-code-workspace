// Run: node --test server/tests/portalPush.test.js   (fake database and fake portal, nothing real is touched)
import test from 'node:test';
import assert from 'node:assert/strict';
import { pushReplyToPortal, buildPortalReply, followUpDate, centralTime, portalPushOn } from '../services/portalPush.js';

const ENV = { PORTAL_PUSH_URL: 'https://portal.example/platform_in.php', PORTAL_PUSH_KEY: 'k'.repeat(32) };

function fakeDb({ sentiment = 'positive', status = 'engaged', company = 'Acme Health', partner = 'Steven Filek', prospect = 7 } = {}) {
  return {
    async execute(sql) {
      const s = sql.replace(/\s+/g, ' ');
      if (/FROM received_emails/.test(s)) return [[{ id: 55, prospect_id: prospect, agent_id: 9, sentiment, subject: 'Re: hi',
        body: '<p>Sure, call me Tuesday.</p><p>From: Kayla Pierce</p><p>our pitch about Comcast</p>', body_text: '', received_at: new Date('2026-11-27T15:15:00Z') }]];
      if (/FROM prospects/.test(s)) return [[{ id: 7, first_name: 'Pat', last_name: 'Lee', title: 'CIO', company, email: 'pat@acme.example', phone: '612-555-0100', status }]];
      if (/FROM partner_enrollments/.test(s)) return [partner ? [{ name: partner }] : []];
      if (/FROM agents/.test(s)) return [[{ name: 'Kayla Pierce' }]];
      return [[]];
    },
  };
}
function fakePortal(answer = { ok: true, account_id: 12, new_account: true }, status = 200) {
  const calls = [];
  const fn = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return { ok: status < 300, status, json: async () => answer }; };
  return { calls, fn };
}

test('off without both settings: sends nothing', async () => {
  const p = fakePortal();
  assert.equal(portalPushOn({ PORTAL_PUSH_URL: 'x' }), false);
  assert.equal(await pushReplyToPortal(fakeDb(), 55, { env: { PORTAL_PUSH_URL: 'x' }, fetchFn: p.fn }), 'off');
  assert.equal(p.calls.length, 0);
});

test('interested reply is sent with the key, person, partner and the reply only (quoted thread cut)', async () => {
  const p = fakePortal();
  const r = await pushReplyToPortal(fakeDb(), 55, { env: ENV, fetchFn: p.fn });
  assert.equal(r, 'filed on account 12 (new)');
  const { url, init, body } = p.calls[0];
  assert.equal(url, ENV.PORTAL_PUSH_URL);
  assert.equal(init.headers['X-Portal-Key'], ENV.PORTAL_PUSH_KEY);
  assert.deepEqual(
    { ...body },
    { reply_id: 55, company: 'Acme Health', name: 'Pat Lee', title: 'CIO', email: 'pat@acme.example', phone: '612-555-0100',
      said: 'Sure, call me Tuesday.', kind: 'positive', received_at: '2026-11-27 09:15:00', agent: 'Kayla', partner: 'Steven Filek',
      follow_up: '2026-11-30' });   // Fri 27 Nov -> Mon 30 Nov
});

test('not now follows up in 90 days', async () => {
  const p = fakePortal();
  await pushReplyToPortal(fakeDb({ sentiment: 'not_now' }), 55, { env: ENV, fetchFn: p.fn });
  assert.equal(p.calls[0].body.follow_up, '2027-02-25');
});

test('no / remove me, bounced, out of office and unknown senders are never sent', async () => {
  for (const db of [fakeDb({ sentiment: 'negative', status: 'unsubscribed' }), fakeDb({ sentiment: 'positive', status: 'bounced' }),
                    fakeDb({ sentiment: 'ooo', status: 'in_sequence' }), fakeDb({ prospect: null })]) {
    const p = fakePortal();
    assert.equal(await pushReplyToPortal(db, 55, { env: ENV, fetchFn: p.fn }), 'skipped');
    assert.equal(p.calls.length, 0);
  }
});

test('a no to Comcast that left them Engaged is still sent (go direct)', async () => {
  const b = await buildPortalReply(fakeDb({ sentiment: 'negative', status: 'engaged' }), 55);
  assert.equal(b.kind, 'negative');
});

test('no company: falls back to the email domain; no partner: blank', async () => {
  const b = await buildPortalReply(fakeDb({ company: '', partner: null }), 55);
  assert.equal(b.company, 'acme.example');
  assert.equal(b.partner, '');
});

test('portal error throws so the caller logs it; duplicate is reported plainly', async () => {
  await assert.rejects(pushReplyToPortal(fakeDb(), 55, { env: ENV, fetchFn: fakePortal({ ok: false, error: 'portal error' }, 500).fn }), /500 portal error/);
  assert.equal(await pushReplyToPortal(fakeDb(), 55, { env: ENV, fetchFn: fakePortal({ ok: true, dup: true, account_id: 4 }).fn }), 'already filed (account 4)');
});

test('follow-up dates: weekends skipped; catch-up leaves past dates blank', () => {
  assert.equal(followUpDate('positive', '2026-11-27'), '2026-11-30');
  assert.equal(followUpDate('question', '2026-11-24'), '2026-11-25');
  assert.equal(followUpDate('positive', '2026-10-01', { today: '2026-11-28', pastOk: false }), '');
  assert.equal(followUpDate('not_now', '2026-10-01', { today: '2026-11-28', pastOk: false }), '2026-12-30');
  assert.equal(centralTime(new Date('2026-07-01T17:00:00Z')), '2026-07-01 12:00:00');   // daylight time
});
