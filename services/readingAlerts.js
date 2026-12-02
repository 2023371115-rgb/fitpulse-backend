/**
 * Avisos que genera una lectura de un wearable o de los sensores del teléfono:
 * meta cumplida, ritmo cardíaco alto, batería baja y "dispositivo sincronizado".
 *
 * Uso:
 *   const check = await goalsBeforeReading(userId, offset);
 *   await saveReading(...);
 *   await alertsAfterReading(userId, deviceName, reading, check, { syncNotice });
 */
const { activeGoals, withProgress } = require('./goalProgress');
const { notify, notifyOnce } = require('./notify');

const HIGH_HR = 175;      // igual que en routes/sessions.js
const LOW_BATTERY = 20;
const SYNC_EVERY_MIN = 30;     // como mucho un aviso de sincronización cada 30 min
const HEART_EVERY_MIN = 30;
const BATTERY_EVERY_MIN = 360; // batería baja: como mucho cada 6 h

/** Avance de las metas antes de guardar la lectura. */
async function goalsBeforeReading(userId, offsetMin) {
  try {
    const goals = await activeGoals(userId);
    const before = await withProgress(userId, goals, offsetMin, new Date(), { history: false });
    return { goals, before, offsetMin };
  } catch (err) {
    console.warn('goal check skipped:', err.message);
    return null;
  }
}

async function alertsAfterReading(userId, deviceName, r, check, { syncNotice = true } = {}) {
  const name = deviceName || 'tu dispositivo';

  if (check) {
    try {
      const after = await withProgress(userId, check.goals, check.offsetMin, new Date(), { history: false });
      const completed = after.filter(g => g.done && !check.before.find(b => b.id === g.id)?.done);
      for (const g of completed) {
        await notify(userId, 'goal', '¡Meta cumplida!', `Completaste "${g.title || g.type}". ¡Sigue así!`);
      }
    } catch (err) {
      console.warn('goal check skipped:', err.message);
    }
  }

  if (r.heart_rate !== null && r.heart_rate >= HIGH_HR) {
    await notifyOnce(userId, 'heart', 'Ritmo cardíaco alto',
      `${name} registró ${r.heart_rate} bpm. Recuerda hidratarte y descansar.`, HEART_EVERY_MIN);
  }
  if (r.battery !== null && r.battery <= LOW_BATTERY) {
    await notifyOnce(userId, 'battery', 'Batería baja',
      `${name} tiene ${r.battery}%. Cárgalo para no perder datos.`, BATTERY_EVERY_MIN);
  }
  if (syncNotice) {
    await notifyOnce(userId, 'sync', 'Dispositivo sincronizado',
      r.steps ? `Se recibieron ${r.steps.toLocaleString('en-US')} pasos nuevos desde ${name}.` : `${name} envió nuevas lecturas.`,
      SYNC_EVERY_MIN);
  }
}

module.exports = { goalsBeforeReading, alertsAfterReading, HIGH_HR, LOW_BATTERY };
