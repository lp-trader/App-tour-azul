import fs from 'fs';
import path from 'path';

// In-memory fallback for serverless execution
let memoryConfig: { webhookUrl?: string; sheetName?: string; spreadsheetName?: string } = {};

const DEFAULT_WEBHOOK_URL = process.env.GOOGLE_SHEETS_WEBHOOK_URL ||
  'https://script.google.com/macros/s/AKfycbzmgPJwdV2MfahHi_OQ_dJaMgb25585VLgpTtCXeG0iekM5zBm4H2BFCdteyVrdcB8-/exec';

function readFileConfig() {
  try {
    const configPath = path.join(process.cwd(), 'data', 'config.json');
    if (fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
  } catch (_) {}
  return null;
}

export default function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-token');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const fileCfg = readFileConfig();

  if (req.method === 'POST') {
    try {
      const data = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
      const webhookUrl = (data.webhookUrl !== undefined
        ? String(data.webhookUrl).trim()
        : (memoryConfig.webhookUrl || fileCfg?.webhookUrl || DEFAULT_WEBHOOK_URL));
      const sheetName = (data.sheetName !== undefined && String(data.sheetName).trim().length > 0
        ? String(data.sheetName).trim()
        : (fileCfg?.sheetName || 'Reservas'));
      const spreadsheetName = (data.spreadsheetName !== undefined && String(data.spreadsheetName).trim().length > 0
        ? String(data.spreadsheetName).trim()
        : (fileCfg?.spreadsheetName || 'Tour Azul - Reservas y Pasajeros'));

      memoryConfig = { webhookUrl, sheetName, spreadsheetName };

      return res.status(200).json({
        ok: true,
        config: {
          webhookUrl,
          sheetName,
          spreadsheetName
        },
        message: 'Configuración actualizada exitosamente'
      });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err.message || 'Error guardando configuración' });
    }
  }

  const activeWebhook = memoryConfig.webhookUrl || (fileCfg?.webhookUrl && String(fileCfg.webhookUrl).startsWith('http') ? fileCfg.webhookUrl : '') || DEFAULT_WEBHOOK_URL;
  const activeSheet = memoryConfig.sheetName || fileCfg?.sheetName || 'Reservas';
  const activeSpreadsheet = memoryConfig.spreadsheetName || fileCfg?.spreadsheetName || 'Tour Azul - Reservas y Pasajeros';

  return res.status(200).json({
    ok: true,
    config: {
      webhookUrl: activeWebhook,
      sheetName: activeSheet,
      spreadsheetName: activeSpreadsheet
    },
    isConfigured: Boolean(activeWebhook && activeWebhook.startsWith('http'))
  });
}
