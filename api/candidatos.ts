import fs from 'fs';
import path from 'path';

const DEFAULT_WEBHOOK_URL = process.env.GOOGLE_SHEETS_WEBHOOK_URL ||
  'https://script.google.com/macros/s/AKfycbzmgPJwdV2MfahHi_OQ_dJaMgb25585VLgpTtCXeG0iekM5zBm4H2BFCdteyVrdcB8-/exec';

function resolveWebhookUrl(req: any): string {
  const queryUrl = req.query && typeof req.query.webhookUrl === 'string' ? req.query.webhookUrl.trim() : '';
  if (queryUrl && queryUrl.startsWith('http')) return queryUrl;

  const headerUrl = req.headers && typeof req.headers['x-webhook-url'] === 'string' ? req.headers['x-webhook-url'].trim() : '';
  if (headerUrl && headerUrl.startsWith('http')) return headerUrl;

  try {
    const configPath = path.join(process.cwd(), 'data', 'config.json');
    if (fs.existsSync(configPath)) {
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (cfg && cfg.webhookUrl && cfg.webhookUrl.startsWith('http')) {
        return cfg.webhookUrl;
      }
    }
  } catch (_) {}

  return DEFAULT_WEBHOOK_URL;
}

export default async function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-token, x-webhook-url');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const webhookUrl = resolveWebhookUrl(req);
  if (!webhookUrl || !webhookUrl.startsWith('http')) {
    return res.status(503).json({
      ok: false,
      error: 'Google Sheets no está configurado en la nube.'
    });
  }

  // 1. Guardar postulación directamente en la nube (Google Sheets)
  if (req.method === 'POST') {
    try {
      const data = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
      const nombre = String(data.nombre || data.Nombre || data.nombreCompleto || '').trim();
      if (!nombre) {
        return res.status(400).json({ ok: false, error: 'El nombre completo es obligatorio.' });
      }

      const id = String(data.id || data.codigo || data.Código || `POST-${Date.now()}`).trim();
      const rawFoto = String(data.foto || data.Foto || '').trim();
      const fotoValor = rawFoto || 'Pendiente: foto tipo carnet por WhatsApp';

      const payload = {
        accion: 'candidato',
        id,
        codigo: id,
        Código: id,
        nombre,
        nombreCompleto: nombre,
        Nombre: nombre,
        edad: data.edad !== undefined ? data.edad : (data.Edad !== undefined ? data.Edad : 24),
        telefono: String(data.telefono || data.Teléfono || ''),
        Teléfono: String(data.telefono || data.Teléfono || ''),
        zona: String(data.zona || data.Zona || 'Barquisimeto'),
        Zona: String(data.zona || data.Zona || 'Barquisimeto'),
        experiencia: String(data.experiencia || data.Experiencia || 'Con disposición de aprender'),
        disponibilidad: String(data.disponibilidad || data.Disponibilidad || 'Fines de semana y feriados'),
        punto_partida: String(data.punto_partida || data['Punto de partida'] || 'Sí, sin inconvenientes.'),
        motivacion: String(data.motivacion || data.Motivación || 'Me entusiasma formar parte del equipo de Tour Azul.'),
        talento: String(data.talento || data.Talento || 'No especificado'),
        Talento: String(data.talento || data.Talento || 'No especificado'),
        foto: fotoValor,
        Foto: fotoValor,
        fotoBase64: null,
        fotoUrl: null,
        fotoNombre: null,
        tieneFoto: false,
        estado: String(data.estado || data.Estado || 'Recibida'),
        fecha: String(data.fecha || data.Fecha || new Date().toLocaleString('es-VE'))
      };

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 25000);
      const respGas = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      clearTimeout(timeoutId);

      const textGas = await respGas.text();
      let jsonGas: any = null;
      try { jsonGas = JSON.parse(textGas); } catch (_) {}

      const sheetsOk = Boolean(
        respGas.ok &&
        jsonGas &&
        (jsonGas.ok === true || jsonGas.status === 'success')
      );

      if (!sheetsOk) {
        const errMsg = (jsonGas && (jsonGas.error || jsonGas.message)) || `HTTP ${respGas.status}`;
        return res.status(502).json({
          ok: false,
          syncedToSheets: false,
          error: `No se pudo guardar en Google Sheets: ${errMsg}`
        });
      }

      return res.status(200).json({
        ok: true,
        id,
        codigo: id,
        syncedToSheets: true,
        candidato: { ...payload, syncedToSheets: true, _origen: 'sheets' },
        message: 'Postulación registrada exitosamente en Google Sheets'
      });
    } catch (err: any) {
      return res.status(502).json({
        ok: false,
        error: `Error conectando con Google Sheets: ${err.message || String(err)}`
      });
    }
  }

  // 2. Obtener lista de candidatos (Consulta directa y exclusiva a Google Sheets)
  if (req.method === 'GET') {
    try {
      const sep = webhookUrl.includes('?') ? '&' : '?';
      const targetQuery = `${webhookUrl}${sep}accion=candidatos&_t=${Date.now()}`;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 25000);

      const resp = await fetch(targetQuery, {
        signal: controller.signal,
        headers: { 'Accept': 'application/json, text/plain, */*' }
      });
      clearTimeout(timeoutId);

      if (!resp.ok) {
        return res.status(502).json({
          ok: false,
          error: `Google Sheets respondió HTTP ${resp.status}`,
          candidatos: [],
          total: 0
        });
      }

      const json: any = await resp.json();
      if (json && (json.ok === false || json.status === 'error')) {
        return res.status(502).json({
          ok: false,
          error: json.error || json.message || 'Error reportado por Google Sheets',
          candidatos: [],
          total: 0
        });
      }

      let remotos: any[] = [];
      if (json && json.status === 'success' && Array.isArray(json.data)) {
        remotos = json.data;
      } else if (Array.isArray(json)) {
        remotos = json;
      } else if (json && Array.isArray(json.postulaciones)) {
        remotos = json.postulaciones;
      } else if (json && Array.isArray(json.candidatos)) {
        remotos = json.candidatos;
      }

      const normalizados = remotos.map((r: any, idx: number) => {
        const cod = String(r.Código || r.codigo || r.id || `POST-${idx + 1}`).trim();
        const nom = String(r.Nombre || r.nombre || '').trim();
        const tel = String(r.Teléfono ?? r.telefono ?? '').trim();
        const fotoVal = String(r.Foto || r.foto || r.fotoBase64 || r.fotoUrl || '').trim();
        const tieneFoto = Boolean(
          r.tieneFoto ||
          (fotoVal &&
            fotoVal !== 'No adjunta' &&
            !fotoVal.startsWith('Pendiente:') &&
            (fotoVal.startsWith('http') || fotoVal.startsWith('data:image') || fotoVal.includes('drive.google.com')))
        );

        return {
          ...r,
          id: cod,
          codigo: cod,
          Código: cod,
          nombre: nom || 'Aspirante sin nombre',
          Nombre: nom || 'Aspirante sin nombre',
          edad: r.Edad !== undefined && r.Edad !== '' ? r.Edad : (r.edad !== undefined && r.edad !== '' ? r.edad : '--'),
          telefono: tel || '--',
          Teléfono: tel || '--',
          zona: r.Zona || r.zona || 'No indicada',
          Zona: r.Zona || r.zona || 'No indicada',
          experiencia: r.Experiencia || r.experiencia || '',
          disponibilidad: r.Disponibilidad || r.disponibilidad || '',
          punto_partida: r['Punto de partida'] || r.punto_partida || r.puntoPartida || '',
          motivacion: r.Motivación || r.motivacion || '',
          talento: r.Talento || r.talento || '',
          foto: fotoVal || 'Pendiente: foto tipo carnet por WhatsApp',
          Foto: fotoVal || 'Pendiente: foto tipo carnet por WhatsApp',
          fotoBase64: String(fotoVal).startsWith('data:image/') ? fotoVal : null,
          fotoUrl: String(fotoVal).startsWith('http') ? fotoVal : null,
          tieneFoto,
          estado: r.Estado || r.estado || 'Recibida',
          Estado: r.Estado || r.estado || 'Recibida',
          fecha: r.Fecha || r.fecha || '',
          Fecha: r.Fecha || r.fecha || '',
          syncedToSheets: true,
          _origen: 'sheets'
        };
      }).filter((c: any) => {
        const nom = String(c.nombre).trim();
        const tel = String(c.telefono).trim();
        return (nom && nom !== 'Sin nombre' && nom !== 'Aspirante sin nombre') || (tel && tel !== '--');
      });

      return res.status(200).json({
        ok: true,
        candidatos: normalizados,
        total: normalizados.length,
        source: 'google-sheets',
        webhookConfigured: true,
        webhookUrl
      });
    } catch (err: any) {
      return res.status(502).json({
        ok: false,
        error: `No se pudo consultar Google Sheets: ${err.message || String(err)}`,
        candidatos: [],
        total: 0
      });
    }
  }

  // 3. Actualizar estado
  if (req.method === 'PATCH') {
    try {
      const data = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
      const id = String(req.query.id || data.id || data.codigo || '').trim();
      const estado = data.estado;
      if (!id || !estado) {
        return res.status(400).json({ ok: false, error: 'Se requiere id y estado.' });
      }
      const resp = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ accion: 'actualizar_estado', id, codigo: id, estado, notas: data.notas })
      });
      const json: any = await resp.json().catch(() => null);
      if (json && (json.ok === false || json.status === 'error')) {
        return res.status(502).json({ ok: false, error: json.error || 'Error actualizando en Google Sheets' });
      }
      return res.status(200).json({ ok: true, id, estado, message: 'Estado actualizado en Google Sheets' });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }

  // 4. Eliminar postulación
  if (req.method === 'DELETE') {
    try {
      const id = String(req.query.id || '').trim();
      if (!id) {
        return res.status(400).json({ ok: false, error: 'ID no especificado' });
      }
      const resp = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ accion: 'eliminar_candidato', id, codigo: id })
      });
      const json: any = await resp.json().catch(() => null);
      if (json && (json.ok === false || json.status === 'error')) {
        return res.status(502).json({ ok: false, error: json.error || 'Error eliminando en Google Sheets' });
      }
      return res.status(200).json({ ok: true, message: 'Candidato eliminado en Google Sheets' });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }

  return res.status(405).json({ ok: false, error: 'Método no permitido' });
}
