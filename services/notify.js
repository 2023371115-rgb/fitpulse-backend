const { v4: uuidv4 } = require('uuid');
const { query } = require('../db');

const KINDS = new Set(['goal', 'sync', 'heart', 'battery', 'session', 'tip', 'ticket']);

/** Crea una notificación para el usuario. Nunca rompe la petición que la origina. */
async function notify(userId, kind, title, body) {
  try {
    await query(
      'INSERT INTO notifications(id, user_id, kind, title, body) VALUES(?, ?, ?, ?, ?)',
      [uuidv4(), userId, KINDS.has(kind) ? kind : 'tip', String(title).slice(0, 120), String(body).slice(0, 500)]
    );
  } catch (err) {
    console.warn('notify skipped:', err.message);
  }
}

/**
 * Igual que notify, pero no repite un aviso con el mismo tipo y título si ya se
 * creó uno en los últimos `withinMinutes`. Evita llenar la bandeja (y la base de
 * datos) cuando un dispositivo sincroniza cada pocos minutos.
 */
async function notifyOnce(userId, kind, title, body, withinMinutes) {
  try {
    const since = new Date(Date.now() - withinMinutes * 60_000);
    const r = await query(
      'SELECT id FROM notifications WHERE user_id = ? AND kind = ? AND title = ? AND created_at >= ? LIMIT 1',
      [userId, kind, String(title).slice(0, 120), since]
    );
    if (r.rowCount > 0) return false;
  } catch (err) {
    console.warn('notifyOnce check skipped:', err.message);
  }
  await notify(userId, kind, title, body);
  return true;
}

module.exports = { notify, notifyOnce };
