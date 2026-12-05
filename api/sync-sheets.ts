import fs from 'fs';
import path from 'path';

const DEFAULT_WEBHOOK_URL = process.env.GOOGLE_SHEETS_WEBHOOK_URL ||
  'https://script.google.com/macros/s/AKfycbzmgPJwdV2MfahHi_OQ_dJaMgb25585VLgpTtCXeG0iekM5zBm4H2BFCdteyVrdcB8-/exec';

function resolveWebhookUrl(data: any): string {
  if (data && typeof data.webhookUrl === 'string' && data.webhookUrl.startsWith('http')) {
    return data.webhookUrl.trim();
  }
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
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-token');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const data = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
  const candidatos = Array.isArray(data.candidatos) ? data.candidatos : [];
  const webhookUrl = resolveWebhookUrl(data);
  if (!webhookUrl || !webhookUrl.startsWith('http')) {
    return res.status(503).json({
      ok: false,
      total: candidatos.length,
      exitosas: 0,
      fallidas: 0,
      message: 'Google Sheets no configurado aún'
    });
  }

  let exitosas = 0;
  let fallidas = 0;

  for (const c of candidatos) {
    try {
      const resp = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          accion: 'candidato',
          ...c
        })
      });
      if (resp.ok) exitosas++;
      else fallidas++;
    } catch (_) {
      fallidas++;
    }
  }

  return res.status(200).json({
    ok: true,
    total: candidatos.length,
    exitosas,
    fallidas,
    message: `Sincronización completada. Exitosas: ${exitosas}, Fallidas: ${fallidas}.`
  });
}
