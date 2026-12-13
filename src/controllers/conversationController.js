const { v4: uuidv4 } = require('uuid');
const db = require('../config/db');
const { AppError } = require('../middlewares/errorHandler');
const logger = require('../config/logger');
const { sendWhatsAppMessage } = require('../services/whatsapp/whatsappClient');
const { sendMessengerMessage } = require('../services/messenger/messengerClient');

// The phone number staff can actually call: the number the person gave when they
// consented, or — for WhatsApp, where the client id IS the number — that number.
// (A Messenger client's `phone` is just an internal page-scoped id.)
const CONTACT_NUMBER_SQL = `COALESCE(cl.contact_phone, CASE WHEN c.channel = 'whatsapp' THEN cl.phone END)`;

async function listConversations(req, res) {
  const { status, channel, assignedToMe, handoffStatus } = req.query;
  const conditions = [];
  const params = [];

  if (status) {
    params.push(status);
    conditions.push(`c.status = $${params.length}`);
  }
  if (channel) {
    params.push(channel);
    conditions.push(`c.channel = $${params.length}`);
  }
  if (handoffStatus) {
    params.push(handoffStatus);
    conditions.push(`c.handoff_status = $${params.length}`);
  }
  if (assignedToMe === 'true') {
    params.push(req.user.id);
    conditions.push(`c.assigned_staff_id = $${params.length}`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows } = await db.query(
    `SELECT c.id, c.client_id, c.channel, c.language, c.status, c.category, c.scenario, c.section, c.handoff_status, c.consent_status,
            c.assigned_staff_id, c.created_at, c.updated_at,
            cl.name AS client_name, ${CONTACT_NUMBER_SQL} AS client_phone
     FROM conversations c
     LEFT JOIN clients cl ON cl.id = c.client_id
     ${where} ORDER BY c.updated_at DESC LIMIT 100`,
    params
  );
  res.json({ conversations: rows });
}

async function getConversation(req, res) {
  const { rows: convoRows } = await db.query('SELECT * FROM conversations WHERE id = $1', [req.params.id]);
  if (!convoRows[0]) throw new AppError('Conversation not found', 404);

  const { rows: messages } = await db.query(
    'SELECT id, sender_type, sender_id, content, language, answer_meta, created_at FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC',
    [req.params.id]
  );

  // Personal details the person agreed to share (only present after consent).
  let client = null;
  if (convoRows[0].client_id) {
    const { rows } = await db.query('SELECT * FROM clients WHERE id = $1', [convoRows[0].client_id]);
    const c = rows[0];
    if (c) {
      client = {
        id: c.id,
        name: c.name,
        contact_number: c.contact_phone || (convoRows[0].channel === 'whatsapp' ? c.phone : null),
        age: c.age,
        location: c.location,
        consent_given_at: c.consent_given_at,
      };
    }
  }

  res.json({ ...convoRows[0], client, messages });
}

async function staffReply(req, res) {
  const { content } = req.body;
  if (!content) throw new AppError('content is required', 400);

  const { rows: convoRows } = await db.query('SELECT * FROM conversations WHERE id = $1', [req.params.id]);
  if (!convoRows[0]) throw new AppError('Conversation not found', 404);

  await db.query(
    `INSERT INTO messages (id, conversation_id, sender_type, sender_id, content, language)
     VALUES ($1, $2, 'staff', $3, $4, $5)`,
    [uuidv4(), req.params.id, req.user.id, content, convoRows[0].language]
  );

  await db.query(
    `UPDATE conversations SET assigned_staff_id = COALESCE(assigned_staff_id, $1), updated_at = now() WHERE id = $2`,
    [req.user.id, req.params.id]
  );

  // Saving the message is not delivering it: on WhatsApp / Messenger it must also be
  // sent through the channel, or the person never sees it.
  const convo = convoRows[0];
  let delivered = true;
  let deliveryError = null;
  if (convo.channel === 'whatsapp' || convo.channel === 'messenger') {
    try {
      const { rows: clientRows } = await db.query('SELECT phone FROM clients WHERE id = $1', [convo.client_id]);
      const to = clientRows[0] && clientRows[0].phone;
      if (!to) throw new Error('This person has no WhatsApp/Messenger id on record.');
      if (convo.channel === 'whatsapp') await sendWhatsAppMessage(to, content);
      else await sendMessengerMessage(to, content);
    } catch (err) {
      delivered = false;
      deliveryError = err.message;
      logger.error(`Staff reply was saved but NOT delivered (${convo.channel}): ${err.message}`);
    }
  }

  res.status(201).json({ ok: true, delivered, deliveryError });
}

async function updateStatus(req, res) {
  const { status } = req.body;
  if (!['open', 'needs_human', 'resolved', 'closed'].includes(status)) {
    throw new AppError('Invalid status', 400);
  }

  const { rows } = await db.query(
    `UPDATE conversations SET status = $1, updated_at = now() WHERE id = $2 RETURNING *`,
    [status, req.params.id]
  );
  if (!rows[0]) throw new AppError('Conversation not found', 404);

  if (status === 'resolved') {
    await db.query(
      `UPDATE human_handoffs SET resolved_at = now(), status = 'resolved'
       WHERE conversation_id = $1 AND status != 'resolved'`,
      [req.params.id]
    );
  }

  res.json(rows[0]);
}

async function acceptHandoff(req, res) {
  const { rows } = await db.query(
    `UPDATE human_handoffs SET status = 'accepted', accepted_by = $1, accepted_at = now()
     WHERE conversation_id = $2 AND status = 'pending' RETURNING *`,
    [req.user.id, req.params.id]
  );
  if (!rows[0]) throw new AppError('No pending handoff for this conversation', 404);

  await db.query(
    `UPDATE conversations SET assigned_staff_id = $1, updated_at = now() WHERE id = $2`,
    [req.user.id, req.params.id]
  );

  res.json(rows[0]);
}

module.exports = { listConversations, getConversation, staffReply, updateStatus, acceptHandoff };
