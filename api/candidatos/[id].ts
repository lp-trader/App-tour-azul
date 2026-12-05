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
  res.setHeader('Access-Control-Allow-Methods', 'PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-token, x-webhook-url');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const webhookUrl = resolveWebhookUrl(req);
  if (!webhookUrl || !webhookUrl.startsWith('http')) {
    return res.status(503).json({ ok: false, error: 'Google Sheets no configurado.' });
  }

  const targetId = String(req.query.id || '').trim();
  if (!targetId) {
    return res.status(400).json({ ok: false, error: 'ID de candidato requerido.' });
  }

  if (req.method === 'PATCH') {
    try {
      const data = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
      const { estado, notas } = data;
      if (!estado && notas === undefined) {
        return res.status(400).json({ ok: false, error: 'Nada para actualizar.' });
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15000);
      const resp = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ accion: 'actualizar_estado', id: targetId, codigo: targetId, estado, notas }),
        signal: controller.signal
      });
      clearTimeout(timeoutId);

      const text = await resp.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch (_) {}

      if (json && (json.ok === false || json.status === 'error')) {
        return res.status(502).json({ ok: false, error: json.error || 'Error actualizando estado en Google Sheets' });
      }
      if (!resp.ok) {
        return res.status(502).json({ ok: false, error: `HTTP ${resp.status}` });
      }
      return res.status(200).json({ ok: true, id: targetId, estado, message: 'Estado actualizado en Google Sheets' });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err.message || String(err) });
    }
  }

  if (req.method === 'DELETE') {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15000);
      const resp = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ accion: 'eliminar_candidato', id: targetId, codigo: targetId }),
        signal: controller.signal
      });
      clearTimeout(timeoutId);

      const text = await resp.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch (_) {}

      if (json && (json.ok === false || json.status === 'error')) {
        return res.status(502).json({ ok: false, error: json.error || 'Error eliminando candidato en Google Sheets' });
      }
      if (!resp.ok) {
        return res.status(502).json({ ok: false, error: `HTTP ${resp.status}` });
      }
      return res.status(200).json({ ok: true, message: 'Candidato eliminado en Google Sheets' });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err.message || String(err) });
    }
  }

  return res.status(405).json({ ok: false, error: 'Método no permitido' });
}
