/**
 * Estimaciones a partir de los pasos de los sensores (teléfono o reloj).
 * Las lecturas del wearable solo traen pasos, así que la distancia, el tiempo
 * activo y las calorías se calculan con:
 *  - zancada: 41.5 % de la estatura (0.75 m si el usuario no registró estatura)
 *  - 100 pasos por minuto activo
 *  - 0.0005 kcal por paso y kg de peso (70 kg si no registró peso)
 * Lo usan el resumen de la app (/api/metrics/summary) y el de la web y la TV
 * (/api/sessions/summary), para que los dos muestren los mismos números.
 */
const { query } = require('../db');

async function stepFactors(userId) {
  const prof = (await query('SELECT height_cm, weight_kg FROM users WHERE id = ?', [userId])).rows[0] || {};
  return {
    strideKm: (Number(prof.height_cm) > 0 ? Number(prof.height_cm) * 0.415 / 100 : 0.75) / 1000,
    kcalPerStep: (Number(prof.weight_kg) > 0 ? Number(prof.weight_kg) : 70) * 0.0005,
  };
}

function estimate(steps, factors) {
  return {
    steps,
    km: steps * factors.strideKm,
    minutes: Math.round(steps / 100),
    kcal: Math.round(steps * factors.kcalPerStep),
  };
}

module.exports = { stepFactors, estimate };
