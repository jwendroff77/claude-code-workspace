// Interested replies -> the portal's Accounts > Prospects (Jonathan, 27-28 Nov 2026).
//
// When a reply is sorted, a reply worth a person's time is sent to the portal (platform_in.php), which files
// it under the company (adds it as Engaged if it is new), adds the person as a contact, logs what they said
// as a Reply and sets a follow-up.  Sent:
//   positive, meeting_request, question, not_now     always (not_now follows up in 90 days, like the platform's own task)
//   anything else that left the prospect Engaged      (said no to Comcast but not to us, or asked for pricing)
// Never sent: no / remove me (Unsubscribed), bounced, disqualified, out of office, a reply from no known prospect.
//
// OFF unless PORTAL_PUSH_URL and PORTAL_PUSH_KEY are both set.  A failure is logged and never stops reply
// handling.  The portal files the same reply once, so sending it twice is harmless.

export const INTERESTED = ['positive', 'meeting_request', 'question', 'not_now'];
const GONE = ['unsubscribed', 'bounced', 'disqualified'];
const CHECK_BACK_DAYS = 90;

export function portalPushOn(env = process.env) {
  return !!(env.PORTAL_PUSH_URL && env.PORTAL_PUSH_KEY);
}

// 'YYYY-MM-DD HH:MM:SS' in Central time (the portal's clock).
export function centralTime(d) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(new Date(d));
}
function addDays(ymd, n) {
  const t = new Date(ymd + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10);
}
function nextBusinessDay(ymd) {
  let d = addDays(ymd, 1);
  while ([0, 6].includes(new Date(d + 'T12:00:00Z').getUTCDay())) d = addDays(d, 1);
  return d;
}
// When to follow up, from the day the reply came in (Central): not now = 90 days, otherwise the next business day.
// pastOk false (the one-time catch-up of old replies): a date already gone by is left blank instead of overdue.
export function followUpDate(sentiment, receivedYmd, { today = centralTime(Date.now()).slice(0, 10), pastOk = true } = {}) {
  const d = sentiment === 'not_now' ? addDays(receivedYmd, CHECK_BACK_DAYS) : nextBusinessDay(receivedYmd);
  return !pastOk && d < today ? '' : d;
}

// The reply as the portal wants it, or null when it is not one to send.
export async function buildPortalReply(db, receivedEmailId, opts = {}) {
  const { replyOnly } = await import('./replyAutoStop.js');
  const [[r]] = await db.execute(
    `SELECT id, prospect_id, agent_id, sentiment, subject, body, body_text, received_at FROM received_emails WHERE id=?`, [receivedEmailId]);
  if (!r || !r.prospect_id) return null;
  const [[p]] = await db.execute(
    `SELECT id, first_name, last_name, title, company, email, phone, status FROM prospects WHERE id=?`, [r.prospect_id]);
  if (!p || GONE.includes(p.status)) return null;
  const sentiment = String(r.sentiment || '');
  if (sentiment === 'ooo') return null;   // an auto-reply, even from someone Engaged
  if (!INTERESTED.includes(sentiment) && p.status !== 'engaged') return null;

  const [[ag]] = await db.execute(`SELECT name FROM agents WHERE id=?`, [r.agent_id || 0]);
  const [[pa]] = await db.execute(
    `SELECT a.name FROM partner_enrollments pe JOIN agents a ON a.id = pe.partner_agent_id
     WHERE pe.prospect_id=? ORDER BY pe.id DESC LIMIT 1`, [p.id]);
  const email = String(p.email || '').trim();
  const company = String(p.company || '').trim() || (email.split('@')[1] || '');
  const when = centralTime(r.received_at || Date.now());
  return {
    reply_id: r.id,
    company,
    name: [p.first_name, p.last_name].map(s => String(s || '').trim()).filter(Boolean).join(' '),
    title: String(p.title || '').trim(),
    email,
    phone: String(p.phone || '').trim(),
    said: replyOnly(r.body || r.body_text || '').slice(0, 2000),
    kind: sentiment,
    received_at: when,
    agent: String(ag?.name || '').trim().split(/\s+/)[0] || '',
    partner: String(pa?.name || '').trim(),
    follow_up: followUpDate(sentiment, when.slice(0, 10), opts),
  };
}

// Send one reply.  Returns 'off', 'skipped', or the portal's answer ('filed on account 12', 'already filed').
export async function pushReplyToPortal(db, receivedEmailId, { env = process.env, fetchFn = globalThis.fetch, ...opts } = {}) {
  if (!portalPushOn(env)) return 'off';
  const body = await buildPortalReply(db, receivedEmailId, opts);
  if (!body) return 'skipped';
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetchFn(env.PORTAL_PUSH_URL, {
      method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', 'X-Portal-Key': env.PORTAL_PUSH_KEY },
      body: JSON.stringify(body),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok || !out.ok) throw new Error(`portal answered ${res.status} ${out.error || ''}`.trim());
    return out.dup ? `already filed (account ${out.account_id})` : `filed on account ${out.account_id}${out.new_account ? ' (new)' : ''}`;
  } finally { clearTimeout(timer); }
}

// Ask the portal something ({protect:1} = customers + open deals).  null when the hookup is off or the portal did not answer.
export async function portalAsk(question, { env = process.env, fetchFn = globalThis.fetch } = {}) {
  if (!portalPushOn(env)) return null;
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetchFn(env.PORTAL_PUSH_URL, { method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', 'X-Portal-Key': env.PORTAL_PUSH_KEY }, body: JSON.stringify(question) });
    const out = await res.json().catch(() => ({}));
    return res.ok && out.ok ? out : null;
  } catch { return null; } finally { clearTimeout(timer); }
}
