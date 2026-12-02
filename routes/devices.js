const express = require('express');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { query } = require('../db');
const verifyToken = require('../middleware/auth');
const { setState } = require('../services/tvSync');
const { ensurePairingColumns } = require('../services/deviceSchema');
const { goalsBeforeReading, alertsAfterReading } = require('../services/readingAlerts');
const { tzOffset } = require('../services/time');
const { optInt, intParam } = require('../services/validate');


/** Normaliza una lectura recibida del wearable o de la app. */
function reading(body) {
  const b = body || {};
  return {
    heart_rate: optInt(b.heart_rate, 'heart_rate', 25, 250),
    steps: optInt(b.steps, 'steps', 0, 100000),
    spo2: optInt(b.spo2, 'spo2', 50, 100),
    temperature: b.temperature === undefined || b.temperature === null ? null : Number(b.temperature),
    battery: optInt(b.battery, 'battery', 0, 100),
    extra: b.extra ? JSON.stringify(b.extra) : null,
  };
}

async function saveReading(deviceId, r) {
  await query(
    `INSERT INTO metrics(device_id, heart_rate, steps, spo2, temperature, extra)
     VALUES(?, ?, ?, ?, ?, ?)`,
    [deviceId, r.heart_rate, r.steps, r.spo2, r.temperature, r.extra]
  );
  await query(
    `UPDATE devices SET last_sync_at = UTC_TIMESTAMP(), battery = COALESCE(?, battery) WHERE id = ?`,
    [r.battery, deviceId]
  );
}

const router = express.Router();

// ─── DEVICES ──────────────────────────────────────────────────────────────────

// GET /api/devices  — lista dispositivos del usuario autenticado
router.get('/', verifyToken, async (req, res) => {
  try {
    await ensurePairingColumns();
    const result = await query(
      'SELECT id, name, type, status, battery, last_sync_at, created_at FROM devices WHERE owner_id = ? ORDER BY created_at DESC',
      [req.user.id]
    );
    return res.json(result.rows);
  } catch (err) {
    console.error('devices list error', err);
    return res.status(500).json({ error: 'Error al obtener dispositivos' });
  }
});

// POST /api/devices  — registra un nuevo dispositivo y devuelve su token
router.post('/', verifyToken, async (req, res) => {
  try {
    await ensurePairingColumns();
    const { name, type } = req.body;
    if (!name) return res.status(400).json({ error: 'name requerido' });

    const id = uuidv4();
    const token = crypto.randomBytes(32).toString('hex');
    const deviceType = ['wearable', 'smarttv', 'phone', 'other'].includes(type) ? type : 'other';

    await query(
      'INSERT INTO devices(id, owner_id, name, type, token) VALUES(?,?,?,?,?)',
      [id, req.user.id, name, deviceType, token]
    );

    return res.status(201).json({ id, name, type: deviceType, status: 'idle', token });
  } catch (err) {
    console.error('device register error', err);
    return res.status(500).json({ error: 'Error al registrar dispositivo' });
  }
});

// PATCH /api/devices/:deviceId/status  — cambia estado (idle/linked/offline)
router.patch('/:deviceId/status', verifyToken, async (req, res) => {
  try {
    await ensurePairingColumns();
    const { status } = req.body;
    if (!['idle', 'linked', 'offline'].includes(status)) {
      return res.status(400).json({ error: 'status inválido' });
    }
    if (status === 'idle' || status === 'offline') {
      const nextToken = crypto.randomBytes(32).toString('hex');
      await query(
        `UPDATE devices
         SET status = ?, token = ?, pair_code = NULL, pair_code_expires_at = NULL
         WHERE id = ? AND owner_id = ?`,
        [status, nextToken, req.params.deviceId, req.user.id]
      );
    } else {
      await query(
        'UPDATE devices SET status = ? WHERE id = ? AND owner_id = ?',
        [status, req.params.deviceId, req.user.id]
      );
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error('device status error', err);
    return res.status(500).json({ error: 'Error al actualizar estado' });
  }
});

// DELETE /api/devices/:deviceId
router.delete('/:deviceId', verifyToken, async (req, res) => {
  try {
    await query(
      'DELETE FROM devices WHERE id = ? AND owner_id = ?',
      [req.params.deviceId, req.user.id]
    );
    return res.json({ ok: true });
  } catch (err) {
    console.error('device delete error', err);
    return res.status(500).json({ error: 'Error al eliminar dispositivo' });
  }
});

// ─── METRICS ──────────────────────────────────────────────────────────────────

// POST /api/devices/:deviceId/pairing-code — genera codigo temporal para reloj
router.post('/:deviceId/pairing-code', verifyToken, async (req, res) => {
  try {
    await ensurePairingColumns();
    const devResult = await query(
      'SELECT id, type FROM devices WHERE id = ? AND owner_id = ?',
      [req.params.deviceId, req.user.id]
    );
    if (devResult.rowCount === 0) return res.status(404).json({ error: 'Dispositivo no encontrado' });

    const code = String(Math.floor(100000 + Math.random() * 900000));
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await query(
      'UPDATE devices SET pair_code = ?, pair_code_expires_at = ?, status = ? WHERE id = ? AND owner_id = ?',
      [code, expiresAt, 'idle', req.params.deviceId, req.user.id]
    );

    return res.json({ code, expiresAt: expiresAt.toISOString() });
  } catch (err) {
    console.error('pairing code error', err);
    return res.status(500).json({ error: 'No se pudo generar el codigo de enlace' });
  }
});

// POST /api/devices/pair — el reloj canjea codigo por token propio del dispositivo
router.post('/pair', async (req, res) => {
  try {
    await ensurePairingColumns();
    const code = String(req.body?.code || '').trim();
    if (!/^\d{6}$/.test(code)) return res.status(400).json({ error: 'Codigo invalido' });

    const result = await query(
      `SELECT id, name, type, token, owner_id
       FROM devices
       WHERE pair_code = ? AND pair_code_expires_at > NOW()
       ORDER BY pair_code_expires_at DESC
       LIMIT 1`,
      [code]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Codigo vencido o incorrecto' });

    const device = result.rows[0];
    await query(
      'UPDATE devices SET pair_code = NULL, pair_code_expires_at = NULL, status = ? WHERE id = ?',
      ['linked', device.id]
    );

    setState(device.owner_id, {
      selectedCardId: 'devices',
      selectedIndex: 3,
      lastAction: 'Wear OS enlazado por codigo'
    });

    return res.json({
      deviceId: device.id,
      deviceToken: device.token,
      name: device.name,
      type: device.type
    });
  } catch (err) {
    console.error('pair device error', err);
    return res.status(500).json({ error: 'No se pudo enlazar el reloj' });
  }
});

// POST /api/devices/:deviceId/metrics/user — app Wear OS autenticada envia demo/sensores
router.post('/:deviceId/metrics/user', verifyToken, async (req, res) => {
  try {
    const deviceResult = await query(
      'SELECT id, owner_id FROM devices WHERE id = ? AND owner_id = ?',
      [req.params.deviceId, req.user.id]
    );
    if (deviceResult.rowCount === 0) {
      return res.status(404).json({ error: 'Dispositivo no encontrado' });
    }

    let r;
    try {
      r = reading(req.body);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    const goalCheck = await goalsBeforeReading(req.user.id, tzOffset(req));
    await saveReading(req.params.deviceId, r);

    await query(
      'UPDATE devices SET status = ? WHERE id = ? AND owner_id = ?',
      ['linked', req.params.deviceId, req.user.id]
    );

    const devName = (await query('SELECT name FROM devices WHERE id = ?', [req.params.deviceId])).rows[0]?.name;
    // Meta cumplida, ritmo alto, batería baja y "sincronizado" (este último como mucho cada 30 min).
    await alertsAfterReading(req.user.id, devName, r, goalCheck, { syncNotice: req.body?.notify !== false });

    setState(req.user.id, {
      selectedCardId: 'heart',
      selectedIndex: 1,
      lastAction: 'Wear OS envio metricas demo'
    });

    return res.status(201).json({ ok: true });
  } catch (err) {
    console.error('metrics user post error', err);
    return res.status(500).json({ error: 'Error al guardar metricas desde Wear OS' });
  }
});

// POST /api/devices/:deviceId/metrics  — el dispositivo envía métricas usando su token
router.post('/:deviceId/metrics', async (req, res) => {
  try {
    const bearerToken = (req.headers['authorization'] || '').replace('Bearer ', '').trim();
    if (!bearerToken) return res.status(401).json({ error: 'Token de dispositivo requerido' });

    const deviceResult = await query(
      'SELECT id, owner_id, status, name FROM devices WHERE id = ? AND token = ?',
      [req.params.deviceId, bearerToken]
    );
    if (deviceResult.rowCount === 0) {
      return res.status(401).json({ error: 'Dispositivo no autorizado' });
    }
    if (deviceResult.rows[0].status !== 'linked') {
      return res.status(409).json({ error: 'Dispositivo no enlazado' });
    }

    let r;
    try {
      r = reading(req.body);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    const owner = deviceResult.rows[0].owner_id;
    const goalCheck = await goalsBeforeReading(owner, tzOffset(req));
    await saveReading(req.params.deviceId, r);
    // El reloj envía cada pocos segundos: sin aviso de "sincronizado", solo meta, pulso y batería.
    await alertsAfterReading(owner, deviceResult.rows[0].name, r, goalCheck, { syncNotice: false });

    setState(deviceResult.rows[0].owner_id, {
      selectedCardId: 'heart',
      selectedIndex: 1,
      lastAction: 'Wearable envio nuevas metricas'
    });

    return res.status(201).json({ ok: true });
  } catch (err) {
    console.error('metrics post error', err);
    return res.status(500).json({ error: 'Error al guardar métricas' });
  }
});

// GET /api/devices/:deviceId/metrics  — últimas métricas (requiere auth de usuario)
router.get('/:deviceId/metrics', verifyToken, async (req, res) => {
  try {
    const limit = intParam(req.query.limit, 50, 1, 200);

    // Verificar que el dispositivo pertenece al usuario
    const devResult = await query(
      'SELECT id FROM devices WHERE id = ? AND owner_id = ?',
      [req.params.deviceId, req.user.id]
    );
    if (devResult.rowCount === 0) return res.status(404).json({ error: 'Dispositivo no encontrado' });

    const result = await query(
      `SELECT id, heart_rate, steps, spo2, temperature, extra, recorded_at
       FROM metrics WHERE device_id = ? ORDER BY recorded_at DESC, id DESC LIMIT ?`,
      [req.params.deviceId, limit]
    );
    return res.json(result.rows);
  } catch (err) {
    console.error('metrics get error', err);
    return res.status(500).json({ error: 'Error al obtener métricas' });
  }
});

// GET /api/devices/:deviceId/metrics/latest  — última métrica registrada
router.get('/:deviceId/metrics/latest', verifyToken, async (req, res) => {
  try {
    const devResult = await query(
      'SELECT id FROM devices WHERE id = ? AND owner_id = ?',
      [req.params.deviceId, req.user.id]
    );
    if (devResult.rowCount === 0) return res.status(404).json({ error: 'Dispositivo no encontrado' });

    const result = await query(
      `SELECT id, heart_rate, steps, spo2, temperature, extra, recorded_at
       FROM metrics WHERE device_id = ? ORDER BY recorded_at DESC, id DESC LIMIT 1`,
      [req.params.deviceId]
    );
    if (result.rowCount === 0) return res.json(null);
    return res.json(result.rows[0]);
  } catch (err) {
    console.error('metrics latest error', err);
    return res.status(500).json({ error: 'Error al obtener última métrica' });
  }
});

module.exports = router;
