const db = require('../config/db');
const { AppError } = require('../middlewares/errorHandler');

const DEFAULTS = {
  low_confidence_threshold: 0.72,
  retrieval_top_k: 5,
  // How long a WhatsApp/Messenger conversation can sit idle before a new
  // incoming message starts it over from the language/category menu instead
  // of resuming the old stage — a returning user may have a completely
  // different case days later. Also seeded into the settings table by
  // migration 004 so it's editable via PUT /api/settings/session_reset_hours
  // without a redeploy (R2L asked to start at 24h and tune it from there).
  session_reset_hours: 24,
  // 'hybrid'  — answer from the knowledge base when it has the material and
  //             from the AI's general knowledge otherwise (default).
  // 'kb_only' — answer only from the knowledge base; hand off when it lacks it.
  // Change live with PUT /api/settings/ai_mode  { "value": "kb_only" }.
  ai_mode: 'hybrid',
  // Turn a messaging channel off without redeploying. When off, incoming
  // messages on that channel get no reply (they are only logged).
  // After the greeting, ask the person once to explain what happened in more detail.
  ask_details_first: true,
  channel_messenger_enabled: true,
  channel_whatsapp_enabled: true,
  // How documents are stored and answers are built:
  // 'classic' — documents are cut into passages; the AI answers from the best passages (the original method).
  // 'topics'  — R2L question-and-answer documents are stored whole (initial answer + follow-up) and matched as topics.
  kb_mode: 'classic',
  // Picture shown on the dashboard's logo/icon (a small image as a data URL), or null.
  dashboard_avatar: null,
};

const AVATAR_MAX_CHARS = 400000; // ~300 KB of image; the dashboard sends a 256px picture

async function getSetting(key) {
  const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
  if (rows[0]) return rows[0].value;
  return DEFAULTS[key];
}

async function isChannelEnabled(channel) {
  const key = `channel_${channel}_enabled`;
  if (!(key in DEFAULTS)) return true; // website and unknown channels are always on
  try {
    const v = await getSetting(key);
    return !(v === false || v === 'false');
  } catch (err) {
    return true; // never silence a channel because the settings lookup failed
  }
}

async function listSettings(req, res) {
  const { rows } = await db.query('SELECT key, value, updated_at FROM settings');
  const merged = { ...DEFAULTS };
  rows.forEach((r) => {
    merged[r.key] = r.value;
  });
  res.json({ settings: merged });
}

/** GET /api/settings/branding — what every staff member's sidebar needs (any role). */
async function getBranding(req, res) {
  res.json({ avatar: (await getSetting('dashboard_avatar')) || null });
}

async function updateSetting(req, res) {
  const { key } = req.params;
  const { value } = req.body;
  if (value === undefined) throw new AppError('value is required', 400);
  if (key === 'kb_mode' && !['classic', 'topics'].includes(value)) {
    throw new AppError('kb_mode must be "classic" or "topics"', 400);
  }
  if (key === 'dashboard_avatar' && value !== null) {
    if (typeof value !== 'string' || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value)) {
      throw new AppError('The picture must be a PNG, JPEG or WebP image', 400);
    }
    if (value.length > AVATAR_MAX_CHARS) throw new AppError('The picture is too large — choose a smaller image', 400);
  }

  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = now()`,
    [key, JSON.stringify(value)]
  );
  res.json({ key, value });

  // Switching the method re-stores the documents to match it (safely, in the background).
  if (key === 'kb_mode') {
    const { syncDocumentsToMode } = require('../services/rag/upgradeDocuments');
    syncDocumentsToMode().catch((err) => require('../config/logger').error(`[kb_mode] sync failed: ${err.message}`));
  }
}

module.exports = { isChannelEnabled, getSetting, listSettings, updateSetting, getBranding, DEFAULTS };
