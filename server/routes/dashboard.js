import { Router } from 'express';
import pool from '../db/connection.js';

const router = Router();

// GET /metrics - aggregate metrics
router.get('/metrics', async (req, res) => {
  try {
    // A closed deal started as a booked meeting, so 'won' still counts as an appointment
    const [[{ appointments }]] = await pool.query(
      "SELECT COUNT(*) AS appointments FROM prospects WHERE status IN ('booked','won')"
    );

    const [[{ emailsToday }]] = await pool.query(
      'SELECT COUNT(*) AS emailsToday FROM sent_emails WHERE DATE(sent_at) = CURDATE()'
    );

    const [[{ totalSent }]] = await pool.query(
      'SELECT COUNT(*) AS totalSent FROM sent_emails WHERE sent_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)'
    );

    const [[{ totalReplies }]] = await pool.query(
      // Prospect replies only: partner reply-alls and bounce notices are logged here too
      'SELECT COUNT(*) AS totalReplies FROM received_emails WHERE prospect_id IS NOT NULL AND received_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)'
    );

    const replyRate = totalSent > 0 ? ((totalReplies / totalSent) * 100).toFixed(1) : 0;

    const [[won]] = await pool.query(
      "SELECT COALESCE(SUM(COALESCE(won_deals, 1)), 0) AS deals, COALESCE(SUM(won_mrc), 0) AS mrc, COALESCE(SUM(won_mrc * won_term_months), 0) AS contract FROM prospects WHERE status = 'won'"
    );

    // The deals behind the Closed Won total, newest first (no won date last).  Sourced by =
    // the drip SDR, else the partner-cadence SDR, plus the partner, same as the Pipeline page.
    const [wonDeals] = await pool.query(
      `SELECT p.id, p.company, p.first_name, p.last_name, p.won_at, p.won_mrc, p.won_term_months,
              COALESCE(p.won_deals, 1) AS deals,
              (SELECT a.name FROM enrollments e JOIN agents a ON a.id = e.agent_id
                WHERE e.prospect_id = p.id ORDER BY e.id DESC LIMIT 1) AS sdr_name,
              (SELECT pa.name FROM partner_enrollments pe JOIN agents pa ON pa.id = pe.agent_id
                WHERE pe.prospect_id = p.id ORDER BY pe.id DESC LIMIT 1) AS partner_sdr_name,
              (SELECT pp.name FROM partner_enrollments pe JOIN agents pp ON pp.id = pe.partner_agent_id
                WHERE pe.prospect_id = p.id ORDER BY pe.id DESC LIMIT 1) AS partner_name
       FROM prospects p
       WHERE p.status = 'won'
       ORDER BY p.won_at IS NULL, p.won_at DESC, p.id DESC`
    );

    const [[{ inSequence }]] = await pool.query(
      "SELECT COUNT(*) AS inSequence FROM enrollments WHERE status = 'active'"
    );

    res.json({
      appointmentsBooked: appointments,
      emailsSentToday: emailsToday,
      replyRate: parseFloat(replyRate),
      prospectsInSequence: inSequence,
      dealsWon: Number(won.deals),
      wonMrc: parseFloat(won.mrc),
      wonContract: parseFloat(won.contract),
      wonDeals: wonDeals.map((d) => ({
        id: d.id,
        company: d.company,
        contact: [d.first_name, d.last_name].filter(Boolean).join(' '),
        wonAt: d.won_at,
        mrc: d.won_mrc == null ? null : parseFloat(d.won_mrc),
        termMonths: d.won_term_months,
        contract: d.won_mrc != null && d.won_term_months ? parseFloat(d.won_mrc) * d.won_term_months : null,
        deals: Number(d.deals),
        sdr: d.sdr_name || d.partner_sdr_name || null,
        partner: d.partner_name || null,
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /agents - agent performance summary for dashboard cards
router.get('/agents', async (req, res) => {
  try {
    // SDR cards only: Comcast partners (role 'manual') and Jonathan ('closer') never send.
    // "Today" is the Central day measured on the DB clock (Railway MySQL runs ~5h ahead,
    // so CURDATE() rolled over at ~2pm CT).
    const ct = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' }));
    const minsToday = ct.getHours() * 60 + ct.getMinutes();
    const [rows] = await pool.query(
      `SELECT
        a.id, a.name, a.status, a.role,
        COUNT(DISTINCT e.prospect_id) AS active_prospects,
        (SELECT COUNT(*) FROM sent_emails se WHERE se.agent_id = a.id AND se.sent_at >= NOW() - INTERVAL ${minsToday} MINUTE) AS sent_today,
        (SELECT COUNT(*) FROM sent_emails se WHERE se.agent_id = a.id AND se.sent_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)) AS sent_7d,
        (SELECT COUNT(*) FROM received_emails re WHERE re.agent_id = a.id AND re.prospect_id IS NOT NULL AND re.received_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)) AS replies_7d,
        (SELECT COUNT(*) FROM received_emails re WHERE re.agent_id = a.id AND re.actioned = 0) AS unactioned_replies,
        -- Partner-cadence SDRs run under the 125/day platform cap, drip-only SDRs under their own limit
        CASE WHEN EXISTS (SELECT 1 FROM partner_sequences ps WHERE ps.agent_id = a.id AND ps.status = 'active')
             THEN 125 ELSE a.daily_send_limit END AS daily_limit,
        -- Waiting to send: active drip enrollments + partner intros queued at step 1
        (SELECT COUNT(*) FROM enrollments e2 WHERE e2.agent_id = a.id AND e2.status = 'active')
          + (SELECT COUNT(*) FROM partner_enrollments pe WHERE pe.agent_id = a.id AND pe.status = 'active' AND pe.current_step = 1) AS queue_size,
        -- Booked appointments sourced by this SDR (drip or partner cadence), all time; won deals were booked first
        (SELECT COUNT(DISTINCT p.id) FROM prospects p
          WHERE p.status IN ('booked','won')
            AND (EXISTS (SELECT 1 FROM enrollments e3 WHERE e3.prospect_id = p.id AND e3.agent_id = a.id)
              OR EXISTS (SELECT 1 FROM partner_enrollments pe2 WHERE pe2.prospect_id = p.id AND pe2.agent_id = a.id))) AS appointments
       FROM agents a
       LEFT JOIN enrollments e ON e.agent_id = a.id AND e.status = 'active'
       WHERE a.role = 'outbound'
       GROUP BY a.id
       ORDER BY a.name`
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /attention - attention feed items
router.get('/attention', async (req, res) => {
  try {
    const items = [];

    // Unactioned positive/interested replies
    const [hotReplies] = await pool.query(
      `SELECT r.id, r.subject, r.sentiment, r.received_at,
              p.first_name, p.last_name, p.company,
              a.name AS agent_name,
              'hot_reply' AS attention_type
       FROM received_emails r
       JOIN prospects p ON r.prospect_id = p.id
       JOIN agents a ON r.agent_id = a.id
       WHERE r.actioned = 0 AND r.sentiment IN ('positive', 'interested')
       ORDER BY r.received_at DESC
       LIMIT 10`
    );
    items.push(...hotReplies);

    // Bounced or failed emails
    const [failedEmails] = await pool.query(
      `SELECT se.id, se.subject, se.status, se.sent_at,
              p.first_name, p.last_name, p.company,
              a.name AS agent_name,
              'send_failure' AS attention_type
       FROM sent_emails se
       JOIN prospects p ON se.prospect_id = p.id
       JOIN agents a ON se.agent_id = a.id
       WHERE se.status IN ('bounced', 'failed')
       AND se.sent_at >= DATE_SUB(NOW(), INTERVAL 3 DAY)
       ORDER BY se.sent_at DESC
       LIMIT 10`
    );
    items.push(...failedEmails);

    // Agents below queue threshold
    const [lowQueue] = await pool.query(
      `SELECT a.id, a.name, a.queue_threshold,
              COUNT(e.id) AS active_count,
              'low_queue' AS attention_type
       FROM agents a
       LEFT JOIN enrollments e ON e.agent_id = a.id AND e.status = 'active'
       WHERE a.status = 'active' AND a.queue_threshold > 0
       GROUP BY a.id
       HAVING active_count < a.queue_threshold`
    );
    items.push(...lowQueue);

    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /queue-today - today's full send queue (partner cadence + drip)
router.get('/queue-today', async (req, res) => {
  try {
    const [partner] = await pool.query(
      `SELECT pe.id AS enrollment_id, p.id AS prospect_id,
              p.first_name, p.last_name, p.company, p.title,
              a.name AS agent, pe.current_step AS step,
              pe.status, pe.enrolled_at
       FROM partner_enrollments pe
       JOIN prospects p ON p.id = pe.prospect_id
       JOIN agents a ON a.id = pe.agent_id
       WHERE pe.status IN ('active','waiting_partner')
       AND NOT EXISTS (
         SELECT 1 FROM sent_emails se
         WHERE se.prospect_id = pe.prospect_id
           AND se.agent_id = pe.agent_id
           AND DATE(se.sent_at) = CURDATE()
       )
       ORDER BY pe.current_step ASC, pe.enrolled_at ASC`
    );

    const [drip] = await pool.query(
      `SELECT p.id AS prospect_id, NULL AS enrollment_id,
              p.first_name, p.last_name, p.company, p.title,
              a.name AS agent, 'drip' AS step, p.status
       FROM prospects p
       JOIN agents a ON a.id = p.assigned_agent_id
       WHERE p.status = 'in_sequence'
       AND NOT EXISTS (
         SELECT 1 FROM sent_emails se
         WHERE se.prospect_id = p.id
           AND DATE(se.sent_at) = CURDATE()
       )
       ORDER BY a.name, p.id ASC`
    );

    const [sent] = await pool.query(
      `SELECT COUNT(*) AS sent_today FROM sent_emails WHERE DATE(sent_at) = CURDATE()`
    );

    res.json({
      sent_today: sent[0].sent_today,
      partner_cadence_remaining: partner.length,
      drip_remaining: drip.length,
      total_remaining: partner.length + drip.length,
      partner_cadence: partner,
      drip: drip,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /prospect-search?q= - find ANY prospect by person name, email, or company.
// Not limited to today's queue: this is how you locate someone at step 5 next week.
router.get('/prospect-search', async (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    if (q.length < 2) return res.json({ query: q, count: 0, results: [] });
    const like = `%${q}%`;

    const [results] = await pool.query(
      `SELECT p.id AS prospect_id, p.first_name, p.last_name, p.email, p.company,
              p.title, p.status, a.name AS agent,
              (SELECT COUNT(*) FROM partner_enrollments pe
                WHERE pe.prospect_id = p.id
                  AND pe.status IN ('active','waiting_partner','paused')) AS active_partner,
              (SELECT COUNT(*) FROM enrollments e
                WHERE e.prospect_id = p.id
                  AND e.status IN ('active','paused')) AS active_drip,
              (SELECT COUNT(*) FROM prospect_sequence_enrollment pse
                WHERE pse.prospect_id = p.id
                  AND pse.status IN ('active','paused')) AS active_pse,
              (SELECT MAX(pe.current_step) FROM partner_enrollments pe
                WHERE pe.prospect_id = p.id
                  AND pe.status IN ('active','waiting_partner','paused')) AS step,
              (SELECT MAX(se.sent_at) FROM sent_emails se WHERE se.prospect_id = p.id) AS last_sent,
              EXISTS (SELECT 1 FROM exclusion_list x WHERE x.email = p.email) AS excluded
         FROM prospects p
         LEFT JOIN agents a ON a.id = p.assigned_agent_id
        WHERE p.first_name LIKE ?
           OR p.last_name LIKE ?
           OR CONCAT(p.first_name, ' ', p.last_name) LIKE ?
           OR p.email LIKE ?
           OR p.company LIKE ?
        ORDER BY p.company, p.last_name, p.first_name
        LIMIT 100`,
      [like, like, like, like, like]
    );

    res.json({ query: q, count: results.length, results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /remove-from-queue - full stop for one prospect.
// Cancels EVERY enrollment (partner + both drip tables), marks the prospect
// unsubscribed, and adds them to exclusion_list so a future import or Apollo
// pull cannot re-enroll them.  All of it in one transaction.
router.post('/remove-from-queue', async (req, res) => {
  const { prospect_id, reason } = req.body;
  if (!prospect_id) return res.status(400).json({ error: 'prospect_id required' });

  const conn = await pool.getConnection();
  try {
    const [[prospect]] = await conn.query('SELECT * FROM prospects WHERE id = ?', [prospect_id]);
    if (!prospect) return res.status(404).json({ error: 'prospect not found' });

    const why = (reason || '').trim() || 'Removed from cadence via portal';
    const NOT_DONE = "status NOT IN ('cancelled','completed')";

    await conn.beginTransaction();

    const [partner] = await conn.execute(
      `UPDATE partner_enrollments SET status = 'cancelled', completed_at = NOW(), updated_at = NOW()
        WHERE prospect_id = ? AND ${NOT_DONE}`,
      [prospect_id]
    );
    const [drip] = await conn.execute(
      `UPDATE enrollments SET status = 'cancelled', completed_at = NOW()
        WHERE prospect_id = ? AND ${NOT_DONE}`,
      [prospect_id]
    );
    const [pse] = await conn.execute(
      `UPDATE prospect_sequence_enrollment SET status = 'cancelled', completed_at = NOW()
        WHERE prospect_id = ? AND ${NOT_DONE}`,
      [prospect_id]
    );
    await conn.execute(
      "UPDATE prospects SET status = 'unsubscribed', updated_at = NOW() WHERE id = ?",
      [prospect_id]
    );

    let addedToExclusionList = false;
    if (prospect.email) {
      const [[dupe]] = await conn.query('SELECT id FROM exclusion_list WHERE email = ?', [prospect.email]);
      if (!dupe) {
        await conn.execute(
          'INSERT INTO exclusion_list (email, company, reason, added_at) VALUES (?, ?, ?, NOW())',
          [prospect.email, prospect.company, why]
        );
        addedToExclusionList = true;
      }
    }

    await conn.execute(
      `INSERT INTO pipeline_events (prospect_id, from_status, to_status, notes)
       VALUES (?, ?, 'unsubscribed', ?)`,
      [prospect_id, prospect.status, why]
    );

    await conn.commit();

    res.json({
      success: true,
      prospect_id,
      email: prospect.email,
      partner_cancelled: partner.affectedRows,
      drip_cancelled: drip.affectedRows + pse.affectedRows,
      added_to_exclusion_list: addedToExclusionList,
      already_on_exclusion_list: !addedToExclusionList && !!prospect.email,
    });
  } catch (err) {
    try { await conn.rollback(); } catch { /* already rolled back */ }
    res.status(500).json({ error: err.message });
  } finally {
    conn.release();
  }
});

export default router;
