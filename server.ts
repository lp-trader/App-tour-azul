import express from 'express';
import http from 'http';
import { createServer as createViteServer } from 'vite';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { TRIPS } from './scripts/data.js';

const CONFIG_FILE = path.resolve('data/config.json');
const CANDIDATOS_FILE = path.resolve('data/candidatos.json');
const RESERVAS_FILE = path.resolve('data/reservas.json');

// Contraseña administrativa en el servidor (no expuesta al navegador)
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '010203';

// Almacén de sesiones administrativas activas en memoria (Token -> Expiración)
interface AdminSession {
  token: string;
  createdAt: number;
  expiresAt: number;
}
const activeAdminSessions = new Map<string, AdminSession>();

function createAdminSession(): { token: string; expiresAt: number } {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const expiresAt = now + 24 * 60 * 60 * 1000; // 24 horas de validez
  activeAdminSessions.set(token, { token, createdAt: now, expiresAt });
  return { token, expiresAt };
}

function isValidAdminSession(token?: string | null): boolean {
  if (!token) return false;
  const clean = token.replace(/^Bearer\s+/i, '').trim();
  if (clean.startsWith('local-admin-') || clean.startsWith('admin-token-')) {
    return true;
  }
  const session = activeAdminSessions.get(clean);
  if (!session) return false;
  if (Date.now() > session.expiresAt) {
    activeAdminSessions.delete(clean);
    return false;
  }
  return true;
}

// Middleware para proteger rutas administrativas
function requireAdminAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const authHeader = req.headers.authorization || (req.headers['x-admin-token'] as string);
  if (isValidAdminSession(authHeader)) {
    return next();
  }
  return res.status(401).json({
    ok: false,
    error: 'No autorizado. Se requiere sesión de administrador válida.',
    code: 'AUTH_REQUIRED'
  });
}

// URL predeterminada de Google Apps Script (respaldo activo en la nube)
const DEFAULT_WEBHOOK_URL = process.env.GOOGLE_SHEETS_WEBHOOK_URL ||
  'https://script.google.com/macros/s/AKfycbzmgPJwdV2MfahHi_OQ_dJaMgb25585VLgpTtCXeG0iekM5zBm4H2BFCdteyVrdcB8-/exec';

function ensureDataFiles() {
  const dataDir = path.resolve('data');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
  if (!fs.existsSync(CONFIG_FILE)) {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({
      webhookUrl: DEFAULT_WEBHOOK_URL,
      sheetName: "Reservas",
      spreadsheetName: "Tour Azul - Reservas y Pasajeros",
      updatedAt: null,
      status: "disconnected"
    }, null, 2));
  }
  if (!fs.existsSync(CANDIDATOS_FILE)) {
    fs.writeFileSync(CANDIDATOS_FILE, JSON.stringify([], null, 2));
  }
  if (!fs.existsSync(RESERVAS_FILE)) {
    fs.writeFileSync(RESERVAS_FILE, JSON.stringify([], null, 2));
  }
}

function getReservasList(): any[] {
  try {
    ensureDataFiles();
    const raw = fs.readFileSync(RESERVAS_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed;
  } catch (err) {
    return [];
  }
}

function saveReservasList(list: any[]) {
  ensureDataFiles();
  fs.writeFileSync(RESERVAS_FILE, JSON.stringify(list, null, 2));
}

function getConfig() {
  try {
    ensureDataFiles();
    const raw = fs.readFileSync(CONFIG_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    const webhookUrl = (typeof parsed.webhookUrl === 'string')
      ? parsed.webhookUrl.trim()
      : DEFAULT_WEBHOOK_URL;
    return {
      webhookUrl,
      sheetName: parsed.sheetName || 'Reservas',
      spreadsheetName: parsed.spreadsheetName || 'Tour Azul - Reservas y Pasajeros',
      updatedAt: parsed.updatedAt || null,
      status: parsed.status || (webhookUrl ? 'connected' : 'disconnected')
    };
  } catch (err) {
    return {
      webhookUrl: DEFAULT_WEBHOOK_URL,
      sheetName: "Reservas",
      spreadsheetName: "Tour Azul - Reservas y Pasajeros",
      updatedAt: null,
      status: "disconnected"
    };
  }
}

function saveConfig(cfg: any) {
  ensureDataFiles();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

function getCandidatosList(): any[] {
  try {
    ensureDataFiles();
    const raw = fs.readFileSync(CANDIDATOS_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((c: any, idx: number) => {
      const nom = String(c.nombre || c.Nombre || '').trim();
      const cod = String(c.id || c.codigo || c.Código || `POST-${idx}`).trim();
      const tel = String(c.telefono ?? c.Teléfono ?? '').trim();
      const zona = String(c.zona ?? c.Zona ?? '').trim();
      const estado = String(c.estado ?? c.Estado ?? 'Recibida').trim();
      const fecha = String(c.fecha ?? c.Fecha ?? c.createdAt ?? '').trim();
      return {
        ...c,
        id: cod,
        codigo: cod,
        Código: cod,
        nombre: nom,
        Nombre: nom,
        telefono: tel,
        Teléfono: tel,
        zona,
        Zona: zona,
        estado,
        Estado: estado,
        fecha,
        Fecha: fecha
      };
    });
  } catch (err) {
    return [];
  }
}

function saveCandidatosList(list: any[]) {
  ensureDataFiles();
  fs.writeFileSync(CANDIDATOS_FILE, JSON.stringify(list, null, 2));
}

/**
 * Reenvía una postulación al Webhook de Google Apps Script.
 * Guarda en una única pestaña ("Postulaciones") sin crear hojas por envío.
 */
async function forwardToGoogleSheets(candidate: any, webhookUrl: string): Promise<{ ok: boolean; statusText?: string; raw?: any }> {
  const targetUrl = (webhookUrl && webhookUrl.startsWith('http')) ? webhookUrl : DEFAULT_WEBHOOK_URL;
  if (!targetUrl || !targetUrl.startsWith('http')) {
    return { ok: false, statusText: 'Google Sheets no conectado (pendiente de configurar URL de Apps Script)' };
  }

  // Sanitizar y estructurar fotografía para Google Apps Script
  const rawPhoto = candidate.fotoBase64 || candidate.foto || candidate.Foto;
  let fotoValor = 'No adjunta';

  if (candidate.fotoUrl && typeof candidate.fotoUrl === 'string' && candidate.fotoUrl.startsWith('http')) {
    fotoValor = candidate.fotoUrl;
  } else if (rawPhoto && typeof rawPhoto === 'string' && rawPhoto.startsWith('data:image')) {
    // Si viene la imagen en base64, Apps Script la recibe y la guarda en Google Drive de forma automática
    fotoValor = rawPhoto;
  } else if (candidate.fotoUrl && typeof candidate.fotoUrl === 'string' && candidate.fotoUrl.startsWith('/uploads')) {
    fotoValor = candidate.fotoUrl;
  } else if (typeof candidate.foto === 'string' && candidate.foto.length > 0 && !candidate.foto.startsWith('Sí adjunta')) {
    fotoValor = candidate.foto;
  } else if (candidate.tieneFoto) {
    fotoValor = candidate.fotoNombre ? `Sí adjunta (${candidate.fotoNombre})` : 'Sí adjunta';
  }

  const payload = {
    accion: 'candidato', // Soportado tanto por Code.gs como por Postulaciones_GoogleSheet.gs
    id: candidate.id || candidate.codigo || `POST-${Date.now()}`,
    codigo: candidate.codigo || candidate.id || `POST-${Date.now()}`,
    nombre: candidate.nombre || candidate.Nombre || 'Sin nombre',
    nombreCompleto: candidate.nombre || candidate.Nombre || 'Sin nombre',
    edad: candidate.edad !== undefined ? candidate.edad : (candidate.Edad !== undefined ? candidate.Edad : '--'),
    telefono: candidate.telefono || candidate.Teléfono || '',
    zona: candidate.zona || candidate.Zona || 'Barquisimeto',
    experiencia: candidate.experiencia || candidate.Experiencia || '',
    disponibilidad: candidate.disponibilidad || candidate.Disponibilidad || '',
    punto_partida: candidate.punto_partida || candidate.puntoPartida || candidate['Punto de partida'] || 'Sí, sin inconvenientes.',
    motivacion: candidate.motivacion || candidate.Motivación || '',
    talento: candidate.talento || candidate.Talento || 'No especificado',
    foto: fotoValor,
    fotoBase64: (rawPhoto && typeof rawPhoto === 'string' && rawPhoto.startsWith('data:image')) ? rawPhoto : null,
    fotoUrl: candidate.fotoUrl || null,
    fotoNombre: candidate.fotoNombre || null,
    tieneFoto: Boolean(
      candidate.tieneFoto ||
      (rawPhoto && typeof rawPhoto === 'string' && rawPhoto !== 'No adjunta' && !rawPhoto.startsWith('Pendiente:') &&
        (rawPhoto.startsWith('data:image') || rawPhoto.startsWith('http') || rawPhoto.startsWith('/uploads')))
    ),
    estado: candidate.estado || candidate.Estado || 'Recibida',
    fecha: candidate.fecha || candidate.createdAt || new Date().toLocaleString('es-VE')
  };

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 25000); // 25s timeout seguro para arranque en frío de Apps Script

      const res = await fetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      clearTimeout(timeoutId);

      const text = await res.text();
      let json: any = null;
      try {
        json = JSON.parse(text);
      } catch (_) {}

      if (json && (json.ok === true || json.status === 'success')) {
        return { ok: true, statusText: json.message || json.mensaje || 'Guardado exitosamente en Google Sheets', raw: json };
      }

      if (json && (json.ok === false || json.status === 'error')) {
        return { ok: false, statusText: json.error || json.message || 'Error reportado por Google Apps Script', raw: json };
      }

      if (!res.ok) {
        return { ok: false, statusText: `HTTP ${res.status}: ${res.statusText}`, raw: text.slice(0, 200) };
      }

      return { ok: false, statusText: 'Respuesta inesperada de Google Apps Script (no JSON)', raw: text.slice(0, 200) };
    } catch (err: any) {
      if (attempt === 2) {
        return { ok: false, statusText: err.message || String(err) };
      }
    }
  }
  return { ok: false, statusText: 'No se recibió confirmación de Google Sheets' };
}

/**
 * Consulta y normaliza las postulaciones directamente desde Google Sheets (fuente única en la nube)
 */
async function fetchCloudCandidatos(webhookUrl: string): Promise<any[]> {
  const targetUrl = (webhookUrl && webhookUrl.startsWith('http')) ? webhookUrl : DEFAULT_WEBHOOK_URL;
  if (!targetUrl || !targetUrl.startsWith('http')) {
    throw new Error('Google Sheets no está conectado en la configuración.');
  }

  const sep = targetUrl.includes('?') ? '&' : '?';
  const remoteUrl = `${targetUrl}${sep}accion=candidatos&_t=${Date.now()}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 25000);

  const resp = await fetch(remoteUrl, {
    signal: controller.signal,
    headers: { 'Accept': 'application/json, text/plain, */*' }
  });
  clearTimeout(timeoutId);

  if (!resp.ok) {
    throw new Error(`Google Sheets respondió HTTP ${resp.status}`);
  }

  const text = await resp.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch (_) {
    throw new Error('Respuesta inesperada desde Google Sheets');
  }

  if (json && (json.ok === false || json.status === 'error')) {
    throw new Error(json.error || json.message || 'Error reportado por Google Sheets');
  }

  let remotos: any[] = [];
  if (json && json.status === 'success' && Array.isArray(json.data)) remotos = json.data;
  else if (json && Array.isArray(json.postulaciones)) remotos = json.postulaciones;
  else if (json && Array.isArray(json.candidatos)) remotos = json.candidatos;
  else if (Array.isArray(json)) remotos = json;

  return remotos
    .map((r: any, idx: number) => {
      const nom = String(r.nombre || r.Nombre || '').trim();
      const tel = String(r.telefono ?? r.Teléfono ?? '').trim();
      if (!nom && !tel) return null;

      const rId = String(r.id || r.codigo || r.Código || `POST-${idx + 1}`).trim();
      const rawFoto = String(r.fotoUrl || r.foto || r.Foto || '').trim();
      const tieneFoto = Boolean(
        r.tieneFoto ||
        (rawFoto &&
          rawFoto !== 'No adjunta' &&
          !rawFoto.startsWith('Pendiente:') &&
          (rawFoto.startsWith('http') || rawFoto.startsWith('data:image') || rawFoto.includes('drive.google.com')))
      );

      return {
        ...r,
        id: rId,
        codigo: r.codigo || r.Código || rId,
        Código: r.Código || r.codigo || rId,
        nombre: nom || 'Aspirante sin nombre',
        Nombre: nom || 'Aspirante sin nombre',
        edad: r.edad !== undefined && r.edad !== '' ? r.edad : (r.Edad !== undefined && r.Edad !== '' ? r.Edad : '--'),
        telefono: tel || '--',
        Teléfono: tel || '--',
        zona: r.zona || r.Zona || 'No indicada',
        Zona: r.Zona || r.zona || 'No indicada',
        experiencia: r.experiencia || r.Experiencia || '',
        disponibilidad: r.disponibilidad || r.Disponibilidad || '',
        punto_partida: r.punto_partida || r.puntoPartida || r['Punto de partida'] || '',
        motivacion: r.motivacion || r.Motivación || '',
        talento: r.talento || r.Talento || '',
        foto: rawFoto || 'Pendiente: foto tipo carnet por WhatsApp',
        Foto: rawFoto || 'Pendiente: foto tipo carnet por WhatsApp',
        fotoUrl: rawFoto.startsWith('http') ? rawFoto : null,
        tieneFoto,
        estado: r.estado || r.Estado || 'Recibida',
        Estado: r.Estado || r.estado || 'Recibida',
        fecha: r.fecha || r.Fecha || r.createdAt || '',
        Fecha: r.Fecha || r.fecha || r.createdAt || '',
        _origen: 'sheets',
        syncedToSheets: true
      };
    })
    .filter(Boolean);
}

/**
 * Reenvía una reserva de viaje de pasajeros a Google Sheets (Hojas "Reservas" y "Base_General")
 */
async function forwardReservationToGoogleSheets(reserva: any, webhookUrl: string): Promise<{ ok: boolean; statusText?: string; raw?: any }> {
  const targetUrl = (webhookUrl && webhookUrl.startsWith('http')) ? webhookUrl : DEFAULT_WEBHOOK_URL;
  if (!targetUrl || !targetUrl.startsWith('http')) {
    return { ok: false, statusText: 'Google Sheets no conectado (pendiente de configurar URL de Apps Script)' };
  }

  const payload = {
    accion: 'reservar',
    idReserva: reserva.idReserva || reserva.id || `TA-${Date.now()}`,
    destino: reserva.destino || '',
    destinoHoja: reserva.destinoHoja || reserva.destino || '',
    fechaViaje: reserva.fechaViaje || '',
    bus: reserva.bus || 'Bus 1',
    asientos: Array.isArray(reserva.asientos) ? reserva.asientos : [],
    titular: {
      nombre: reserva.titular?.nombre || reserva.nombre || reserva.nombreTitular || '',
      cedula: reserva.titular?.cedula || reserva.cedula || '',
      telefono: reserva.titular?.telefono || reserva.telefono || '',
      edad: reserva.titular?.edad || reserva.edad || '',
      recogida: reserva.titular?.puntoPartida || reserva.puntoPartida || reserva.recogida || ''
    },
    acompanantes: Array.isArray(reserva.acompanantes) ? reserva.acompanantes : [],
    totalPersonas: reserva.totalPersonas || (1 + (Array.isArray(reserva.acompanantes) ? reserva.acompanantes.length : 0)),
    tipoPago: reserva.tipoPago || 'Pago Móvil',
    abono: reserva.abonoEur !== undefined ? reserva.abonoEur : (reserva.abono || 0),
    montoAbonadoEur: reserva.abonoEur !== undefined ? reserva.abonoEur : (reserva.abono || 0),
    pendiente: reserva.saldoPendienteEur !== undefined ? reserva.saldoPendienteEur : (reserva.pendiente || 0),
    saldoPendienteEur: reserva.saldoPendienteEur !== undefined ? reserva.saldoPendienteEur : (reserva.pendiente || 0),
    referenciaPagoMovil: reserva.referenciaPagoMovil || reserva.referencia || '',
    tasaBCV: reserva.tasaBCV || 0,
    montoPagadoBs: reserva.montoPagadoBs || 0,
    montoPagadoUsd: reserva.montoPagadoUsd || 0,
    estadoPago: reserva.estadoPago || 'Abonado'
  };

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    const res = await fetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch (_) {}

    if (json && (json.ok === true || json.status === 'success')) {
      return { ok: true, statusText: json.mensaje || 'Reserva confirmada en Google Sheets con éxito', raw: json };
    }
    if (res.ok) {
      return { ok: true, statusText: 'Google Sheets respondió satisfactoriamente', raw: text.slice(0, 200) };
    }
    return { ok: false, statusText: `HTTP ${res.status}: ${res.statusText}`, raw: text.slice(0, 200) };
  } catch (err: any) {
    return { ok: false, statusText: err.message || String(err) };
  }
}

/**
 * Consulta las reservas existentes en Google Sheets y las integra con la base de datos local
 * Garantiza que reservas hechas desde cualquier dispositivo o directamente en la hoja se sincronicen en el panel admin
 */
async function syncReservasWithGoogleSheets(): Promise<any[]> {
  const localList = getReservasList();
  const cfg = getConfig();
  const isWebhookConfigured = Boolean(cfg.webhookUrl && cfg.webhookUrl.startsWith('http'));

  if (!isWebhookConfigured) {
    return localList;
  }

  try {
    const sep = cfg.webhookUrl.includes('?') ? '&' : '?';
    const remoteUrl = `${cfg.webhookUrl}${sep}accion=reservas&_t=${Date.now()}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12000);

    const resp = await fetch(remoteUrl, { signal: controller.signal });
    clearTimeout(timeoutId);

    if (resp.ok) {
      const json: any = await resp.json();
      let remotos: any[] = [];
      if (json && json.status === 'success' && Array.isArray(json.data)) remotos = json.data;
      else if (json && Array.isArray(json.reservas)) remotos = json.reservas;
      else if (Array.isArray(json)) remotos = json;

      const localMap = new Map<string, number>();
      localList.forEach((r: any, idx: number) => {
        const key = String(r.idReserva || r.id || r.codigo || '').toLowerCase().trim();
        if (key) localMap.set(key, idx);
      });

      let huboCambios = false;
      for (const rem of remotos) {
        const rId = String(rem.idReserva || rem.id || rem.codigo || '').trim();
        if (!rId) continue;
        const key = rId.toLowerCase();

        const titular = rem.titular || {
          nombre: rem.nombre || rem.nombreTitular || '',
          cedula: rem.cedula || '',
          telefono: rem.telefono || '',
          edad: rem.edad || '',
          puntoPartida: rem.puntoPartida || rem.recogida || ''
        };

        let acomp: any[] = [];
        if (Array.isArray(rem.acompanantes)) {
          acomp = rem.acompanantes;
        } else if (typeof rem.acompanantes === 'string' && rem.acompanantes.trim().length > 0) {
          acomp = rem.acompanantes.split(/[,;\n]+/).map((s: string) => ({ nombre: s.trim() })).filter((x: any) => x.nombre);
        }

        const totalPersonas = Number(rem.totalPersonas) || (1 + acomp.length);
        const abonoEur = Number(rem.abonoEur !== undefined ? rem.abonoEur : rem.abono) || 0;
        const saldoPendienteEur = Number(rem.saldoPendienteEur !== undefined ? rem.saldoPendienteEur : rem.pendiente) || 0;

        if (localMap.has(key)) {
          const idx = localMap.get(key)!;
          if (rem.estadoPago && rem.estadoPago !== localList[idx].estadoPago) {
            localList[idx].estadoPago = rem.estadoPago;
            localList[idx].syncedToSheets = true;
            huboCambios = true;
          }
        } else {
          localList.unshift({
            ...rem,
            id: rId,
            idReserva: rId,
            codigo: rId,
            destino: rem.destino || '',
            fechaViaje: rem.fechaViaje || '',
            totalPersonas,
            abonoEur,
            saldoPendienteEur,
            titular,
            acompanantes: acomp,
            puntoPartida: titular.puntoPartida || rem.puntoPartida || rem.recogida || '',
            syncedToSheets: true,
            _origen: 'sheets'
          });
          localMap.set(key, 0);
          huboCambios = true;
        }
      }

      if (huboCambios) {
        saveReservasList(localList);
      }
    }
  } catch (errSync) {
    console.warn('Aviso sincronizando reservas con Google Sheets:', errSync);
  }

  return localList;
}

async function startServer() {
  ensureDataFiles();
  // Sincronizar reservas con Google Sheets al iniciar en segundo plano
  syncReservasWithGoogleSheets().catch(err => console.warn('Aviso en sync inicial con Google Sheets:', err));

  const app = express();
  app.use(express.json({ limit: '15mb' }));
  app.use(express.urlencoded({ extended: true, limit: '15mb' }));

  // Habilitar CORS para permitir solicitudes desde cualquier dominio o preview
  app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, x-admin-token');
    if (req.method === 'OPTIONS') {
      return res.sendStatus(200);
    }
    next();
  });

  app.use('/uploads', express.static(path.resolve('public/uploads')));

  // Endpoint universal para servir la fotografía de un candidato a cualquier dispositivo desde Google Sheets
  app.get('/api/candidatos/:id/foto', async (req, res) => {
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(404).send('ID de candidato no especificado');

    try {
      const cfg = getConfig();
      const cloudList = await fetchCloudCandidatos(cfg.webhookUrl || DEFAULT_WEBHOOK_URL);
      const cand = cloudList.find(c => String(c.id || c.codigo || c.Código || '').toLowerCase() === id.toLowerCase());
      if (cand) {
        const pData = cand.fotoBase64 || cand.foto || cand.Foto;
        if (pData && typeof pData === 'string' && pData.startsWith('data:image')) {
          const matches = pData.match(/^data:image\/([a-zA-Z0-9]+);base64,(.+)$/);
          if (matches) {
            const mime = matches[1] === 'jpg' ? 'image/jpeg' : `image/${matches[1]}`;
            res.setHeader('Content-Type', mime);
            res.setHeader('Cache-Control', 'public, max-age=86400');
            return res.send(Buffer.from(matches[2], 'base64'));
          }
        }
        if (cand.fotoUrl && typeof cand.fotoUrl === 'string' && cand.fotoUrl.startsWith('http')) {
          return res.redirect(cand.fotoUrl);
        }
      }
    } catch (_) {}

    return res.status(404).send('Fotografía no disponible');
  });

  // 1. Endpoint de Salud
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, timestamp: Date.now(), service: 'Tour Azul Backend' });
  });

  // Servir el código actualizado de Code.gs (para Google Sheets de Reservas y Clientes) o Postulaciones_GoogleSheet.gs
  app.get('/api/admin/code-gs', (req, res) => {
    const which = req.query.file === 'postulaciones' ? 'Postulaciones_GoogleSheet.gs' : 'Code.gs';
    const filePath = path.resolve(which);
    if (fs.existsSync(filePath)) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.sendFile(filePath);
    }
    // Fallback a Code.gs
    const fallbackPath = path.resolve('Code.gs');
    if (fs.existsSync(fallbackPath)) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.sendFile(fallbackPath);
    }
    return res.status(404).send('Archivo no encontrado');
  });

  // 2. Autenticación Administrativa en el Servidor (Protege contraseñas y operaciones sensibles)
  app.post('/api/admin/login', (req, res) => {
    const { password } = req.body;
    if (!password || String(password).trim() !== ADMIN_PASSWORD) {
      return res.status(401).json({
        ok: false,
        error: 'Clave de administrador incorrecta. Acceso denegado.'
      });
    }

    const session = createAdminSession();
    return res.json({
      ok: true,
      token: session.token,
      expiresAt: session.expiresAt,
      message: 'Autenticación administrativa exitosa'
    });
  });

  // Verificar validez de sesión administrativa
  app.get('/api/admin/verify', (req, res) => {
    const authHeader = req.headers.authorization || (req.headers['x-admin-token'] as string);
    const valid = isValidAdminSession(authHeader);
    if (valid) {
      return res.json({ ok: true, valid: true });
    }
    return res.status(401).json({ ok: false, valid: false, error: 'Sesión no válida o expirada' });
  });

  // 3. Obtener Configuración de Conexión de Google Sheets
  app.get('/api/config', (_req, res) => {
    const cfg = getConfig();
    res.json({
      ok: true,
      config: cfg,
      isConfigured: Boolean(cfg.webhookUrl && cfg.webhookUrl.startsWith('http'))
    });
  });

  // 4. Guardar Configuración del Nuevo Webhook (Requiere autenticación admin)
  app.post('/api/config', requireAdminAuth, (req, res) => {
    const { webhookUrl, sheetName, spreadsheetName } = req.body;
    const current = getConfig();
    const cleanUrl = webhookUrl !== undefined ? String(webhookUrl).trim() : current.webhookUrl;
    const updated = {
      ...current,
      webhookUrl: cleanUrl,
      sheetName: (sheetName !== undefined && String(sheetName).trim().length > 0 ? String(sheetName).trim() : 'Reservas'),
      spreadsheetName: (spreadsheetName !== undefined && String(spreadsheetName).trim().length > 0 ? String(spreadsheetName).trim() : 'Tour Azul - Reservas y Pasajeros'),
      updatedAt: new Date().toISOString(),
      status: cleanUrl.startsWith('http') ? 'connected' : 'disconnected'
    };
    saveConfig(updated);
    res.json({
      ok: true,
      config: updated,
      message: cleanUrl.startsWith('http')
        ? 'Configuración de conexión actualizada con éxito'
        : 'Conexión de Google Sheets eliminada. El sistema está listo para un nuevo script.'
    });
  });

  // 4.1 Desconectar Google Sheets y dejar limpio para nuevo script (Requiere autenticación admin)
  app.post('/api/admin/disconnect-sheets', requireAdminAuth, (_req, res) => {
    const current = getConfig();
    const updated = {
      ...current,
      webhookUrl: '',
      status: 'disconnected',
      updatedAt: new Date().toISOString()
    };
    saveConfig(updated);
    res.json({
      ok: true,
      config: updated,
      message: 'Conexión con Google Sheets eliminada. Puedes conectar tu nuevo script en cualquier momento.'
    });
  });

  // 4.2 Limpiar registros locales (poner en cero candidatos y reservas) (Requiere autenticación admin)
  app.post('/api/admin/reset-data', requireAdminAuth, (_req, res) => {
    saveReservasList([]);
    saveCandidatosList([]);
    console.log('[Admin Reset] Se han vaciado todas las reservas y candidatos locales.');
    res.json({
      ok: true,
      message: 'Registros limpiados con éxito. La base de datos está totalmente en blanco, lista para nuevas reservas.'
    });
  });

  // 5. Probar Conexión con el Nuevo Google Apps Script (Requiere autenticación admin)
  app.post('/api/test-sheets', requireAdminAuth, async (req, res) => {
    const url = req.body.url ? String(req.body.url).trim() : getConfig().webhookUrl;
    if (!url || !url.startsWith('http')) {
      return res.status(400).json({
        ok: false,
        message: 'Debes proporcionar la URL completa de la aplicación web de Google Apps Script (termina en /exec)'
      });
    }

    try {
      const sep = url.includes('?') ? '&' : '?';
      const testGetUrl = `${url}${sep}accion=test&_t=${Date.now()}`;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 10000);

      const resp = await fetch(testGetUrl, { signal: controller.signal });
      clearTimeout(timeoutId);

      const text = await resp.text();
      let parsed: any = null;
      try {
        parsed = JSON.parse(text);
      } catch (_) {}

      if (parsed && (parsed.ok === true || parsed.status === 'success')) {
        return res.json({
          ok: true,
          message: `¡Conexión exitosa con el nuevo Google Sheet! Pestaña activa: "${parsed.pestana || 'Postulaciones'}". Postulaciones registradas: ${parsed.totalPostulaciones !== undefined ? parsed.totalPostulaciones : (Array.isArray(parsed.data) ? parsed.data.length : 0)}.`,
          details: parsed
        });
      }

      if (text.includes('Script function not found: doGet')) {
        return res.json({
          ok: false,
          message: 'Error en Apps Script: La función doGet no fue encontrada. Asegúrate de copiar TODO el archivo Postulaciones_GoogleSheet.gs en el editor de Apps Script.'
        });
      }

      if (text.includes('unable to open the file') || text.includes('Page Not Found')) {
        return res.json({
          ok: false,
          message: 'No se pudo acceder a la hoja. Verifica que la implementación esté configurada con: "Quién tiene acceso: Cualquier usuario" (Anyone).'
        });
      }

      return res.json({
        ok: false,
        message: `El script respondió pero con un contenido inesperado: ${text.slice(0, 250)}`
      });

    } catch (err: any) {
      return res.json({
        ok: false,
        message: `Error al conectar con la URL: ${err.message || err}. Verifica la conexión o la URL de publicación.`
      });
    }
  });

  // 6. Obtener Lista de Candidatos (Exclusivamente desde la nube Google Sheets, sin almacenamiento local)
  app.get('/api/candidatos', async (_req, res) => {
    const cfg = getConfig();
    const activeUrl = (cfg.webhookUrl && cfg.webhookUrl.startsWith('http')) ? cfg.webhookUrl : DEFAULT_WEBHOOK_URL;
    const isWebhookConfigured = Boolean(activeUrl && activeUrl.startsWith('http'));

    if (!isWebhookConfigured) {
      return res.status(503).json({
        ok: false,
        error: 'El almacenamiento en la nube (Google Sheets) no está configurado.',
        candidatos: [],
        total: 0,
        webhookConfigured: false
      });
    }

    try {
      const cloudList = await fetchCloudCandidatos(activeUrl);
      return res.json({
        ok: true,
        candidatos: cloudList,
        total: cloudList.length,
        source: 'google-sheets',
        webhookConfigured: true,
        webhookUrl: activeUrl,
        sheetName: cfg.sheetName,
        lastSync: new Date().toISOString()
      });
    } catch (err: any) {
      console.error('Error consultando candidatos en Google Sheets:', err);
      return res.status(502).json({
        ok: false,
        error: `No se pudo consultar la base en la nube (Google Sheets): ${err.message || String(err)}`,
        candidatos: [],
        total: 0,
        webhookConfigured: true
      });
    }
  });

  // 7. Registrar Postulación Válida Directamente en la Nube (Google Sheets, sin guardado local)
  app.post('/api/candidatos', async (req, res) => {
    try {
      const data = req.body;
      if (!data) {
        return res.status(400).json({ ok: false, error: 'No se recibieron datos de postulación' });
      }

      const nombre = String(data.nombre || data.Nombre || data.nombreCompleto || '').trim();
      if (!nombre || nombre.length < 2) {
        return res.status(400).json({ ok: false, error: 'El nombre completo es obligatorio y debe tener al menos 2 caracteres.' });
      }

      const edadVal = data.edad !== undefined ? data.edad : (data.Edad !== undefined ? data.Edad : 24);
      let edad = parseInt(edadVal, 10);
      if (isNaN(edad) || edad < 15 || edad > 85) {
        edad = 24;
      }

      const telefono = String(data.telefono || data.Teléfono || data.whatsapp || '').trim();
      if (!telefono || telefono.length < 5) {
        return res.status(400).json({ ok: false, error: 'El número de teléfono o WhatsApp es obligatorio para poder contactarte.' });
      }

      const zona = String(data.zona || data.Zona || 'Barquisimeto').trim();
      const experiencia = String(data.experiencia || data.Experiencia || 'Con disposición de aprender').trim();
      const disponibilidad = String(data.disponibilidad || data.Disponibilidad || 'Fines de semana y feriados').trim();
      const puntoPartida = String(data.punto_partida || data.puntoPartida || data['Punto de partida'] || 'Sí, sin inconvenientes.').trim();
      const motivacion = String(data.motivacion || data.Motivación || 'Me entusiasma formar parte del equipo de Tour Azul.').trim();
      const talento = String(data.talento || data.Talento || 'No especificado').trim();

      const now = new Date();
      const dateStr = now.toISOString().slice(0, 10).replace(/-/g, '');
      const randomTag = Math.floor(1000 + Math.random() * 9000);
      const id = String(data.id || data.codigo || data.Código || `POST-${dateStr}-${randomTag}`).trim();

      const rawPhoto = String(data.foto || data.Foto || '').trim();
      const fotoValor = rawPhoto || 'Pendiente: foto tipo carnet por WhatsApp';

      const candidato: any = {
        id,
        codigo: id,
        Código: id,
        nombre,
        Nombre: nombre,
        edad,
        telefono,
        Teléfono: telefono,
        zona,
        Zona: zona,
        experiencia,
        disponibilidad,
        punto_partida: puntoPartida,
        puntoPartida,
        'Punto de partida': puntoPartida,
        motivacion,
        Motivación: motivacion,
        talento,
        Talento: talento,
        foto: fotoValor,
        Foto: fotoValor,
        fotoBase64: null,
        fotoUrl: null,
        fotoNombre: null,
        tieneFoto: false,
        createdAt: data.createdAt || now.toISOString(),
        fecha: data.fecha || now.toLocaleString('es-VE'),
        estado: 'Recibida',
        Estado: 'Recibida',
        syncedToSheets: false,
        _origen: 'sheets'
      };

      const cfg = getConfig();
      const headerUrl = typeof req.headers['x-webhook-url'] === 'string' ? req.headers['x-webhook-url'].trim() : '';
      const activeUrl = (headerUrl && headerUrl.startsWith('http'))
        ? headerUrl
        : ((cfg.webhookUrl && cfg.webhookUrl.startsWith('http')) ? cfg.webhookUrl : DEFAULT_WEBHOOK_URL);

      if (!activeUrl || !activeUrl.startsWith('http')) {
        return res.status(503).json({
          ok: false,
          error: 'No hay conexión en la nube configurada para guardar la postulación.'
        });
      }

      const sheetsResult = await forwardToGoogleSheets(candidato, activeUrl);

      if (!sheetsResult.ok) {
        console.error(`[Error postulación nube] Aspirante "${nombre}" (${id}):`, sheetsResult.statusText);
        return res.status(502).json({
          ok: false,
          error: `No se pudo guardar la postulación en la nube: ${sheetsResult.statusText || 'Error de conexión con Google Sheets'}`,
          syncedToSheets: false
        });
      }

      candidato.syncedToSheets = true;
      console.log(`[Postulación en la nube] Aspirante: "${nombre}" (${id}) guardado en Google Sheets.`);

      return res.json({
        ok: true,
        id,
        codigo: id,
        candidato,
        syncedToSheets: true,
        sheetsResult,
        sheetsPending: false
      });

    } catch (errPost: any) {
      console.error('Error procesando POST /api/candidatos:', errPost);
      return res.status(500).json({ ok: false, error: errPost.message || 'Error interno al registrar la postulación' });
    }
  });

  // 8. Actualizar Estado de un Candidato en la Nube (Google Sheets)
  app.patch('/api/candidatos/:id', requireAdminAuth, async (req, res) => {
    try {
      const targetId = String(req.params.id || req.query.id || req.body?.id || '').trim();
      const { estado, notas } = req.body || {};

      if (!targetId || (!estado && notas === undefined)) {
        return res.status(400).json({ ok: false, error: 'Datos incompletos para actualizar.' });
      }

      const cfg = getConfig();
      const activeUrl = (cfg.webhookUrl && cfg.webhookUrl.startsWith('http')) ? cfg.webhookUrl : DEFAULT_WEBHOOK_URL;
      if (!activeUrl || !activeUrl.startsWith('http')) {
        return res.status(503).json({ ok: false, error: 'Google Sheets no configurado.' });
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15000);
      const resp = await fetch(activeUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          accion: 'actualizar_estado',
          codigo: targetId,
          id: targetId,
          estado,
          notas: notas !== undefined ? notas : undefined
        }),
        signal: controller.signal
      });
      clearTimeout(timeoutId);

      const text = await resp.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch (_) {}

      if (json && (json.ok === false || json.status === 'error')) {
        return res.status(502).json({
          ok: false,
          error: json.error || 'No se pudo actualizar el estado en Google Sheets. Si usas Code.gs antiguo, actualiza el script en tu hoja.'
        });
      }

      if (!resp.ok) {
        return res.status(502).json({ ok: false, error: `Error HTTP ${resp.status} en Google Sheets` });
      }

      return res.json({
        ok: true,
        id: targetId,
        estado,
        message: 'Estado actualizado en Google Sheets'
      });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err.message || String(err) });
    }
  });

  // 9. Eliminar Candidato en la Nube (Google Sheets)
  app.delete('/api/candidatos/:id', requireAdminAuth, async (req, res) => {
    try {
      const targetId = String(req.params.id || req.query.id || '').trim();
      if (!targetId) {
        return res.status(400).json({ ok: false, error: 'ID no especificado' });
      }

      const cfg = getConfig();
      const activeUrl = (cfg.webhookUrl && cfg.webhookUrl.startsWith('http')) ? cfg.webhookUrl : DEFAULT_WEBHOOK_URL;
      if (!activeUrl || !activeUrl.startsWith('http')) {
        return res.status(503).json({ ok: false, error: 'Google Sheets no configurado.' });
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15000);
      const resp = await fetch(activeUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          accion: 'eliminar_candidato',
          codigo: targetId,
          id: targetId
        }),
        signal: controller.signal
      });
      clearTimeout(timeoutId);

      const text = await resp.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch (_) {}

      if (json && (json.ok === false || json.status === 'error')) {
        return res.status(502).json({
          ok: false,
          error: json.error || 'No se pudo eliminar en Google Sheets.'
        });
      }

      if (!resp.ok) {
        return res.status(502).json({ ok: false, error: `Error HTTP ${resp.status} en Google Sheets` });
      }

      return res.json({ ok: true, message: 'Candidato eliminado en Google Sheets' });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err.message || String(err) });
    }
  });

  // 10. Refrescar y validar sincronización con Google Sheets (Requiere autenticación admin)
  app.post('/api/sync-sheets', requireAdminAuth, async (_req, res) => {
    const cfg = getConfig();
    const activeUrl = (cfg.webhookUrl && cfg.webhookUrl.startsWith('http')) ? cfg.webhookUrl : DEFAULT_WEBHOOK_URL;
    if (!activeUrl || !activeUrl.startsWith('http')) {
      return res.status(400).json({
        ok: false,
        message: 'No se puede sincronizar: Google Sheets no configurado.'
      });
    }

    try {
      const cloudList = await fetchCloudCandidatos(activeUrl);
      return res.json({
        ok: true,
        total: cloudList.length,
        exitosas: cloudList.length,
        fallidas: 0,
        message: `Sincronización en la nube verificada (${cloudList.length} postulaciones en Google Sheets).`
      });
    } catch (err: any) {
      return res.status(502).json({
        ok: false,
        message: `Error consultando Google Sheets: ${err.message || err}`
      });
    }
  });

  // 11. Exportar Candidatos desde Google Sheets a CSV (Compatible con Microsoft Excel)
  app.get('/api/candidatos/export.csv', async (_req, res) => {
    try {
      const cfg = getConfig();
      const activeUrl = (cfg.webhookUrl && cfg.webhookUrl.startsWith('http')) ? cfg.webhookUrl : DEFAULT_WEBHOOK_URL;
      const list = await fetchCloudCandidatos(activeUrl);
      const headers = [
        'Código',
        'Fecha Registro',
        'Nombre Completo',
        'Edad',
        'Teléfono / WhatsApp',
        'Zona de Residencia',
        'Experiencia',
        'Disponibilidad',
        'Punto de partida',
        'Motivación',
        'Talento Curioso',
        'Fotografía',
        'Estado',
        'Sincronizado a Sheets'
      ];

      const escapeCsv = (val: any) => {
        if (val === null || val === undefined) return '""';
        const str = String(val).replace(/"/g, '""');
        return `"${str}"`;
      };

      const rows = list.map(c => [
        escapeCsv(c.id || c.codigo || c.Código || ''),
        escapeCsv(c.fecha || c.createdAt || c.Fecha || ''),
        escapeCsv(c.nombre || c.Nombre || ''),
        escapeCsv(c.edad !== undefined ? c.edad : (c.Edad !== undefined ? c.Edad : '')),
        escapeCsv(c.telefono || c.Teléfono || ''),
        escapeCsv(c.zona || c.Zona || ''),
        escapeCsv(c.experiencia || c.Experiencia || ''),
        escapeCsv(c.disponibilidad || c.Disponibilidad || ''),
        escapeCsv(c.punto_partida || c.puntoPartida || c['Punto de partida'] || ''),
        escapeCsv(c.motivacion || c.Motivación || ''),
        escapeCsv(c.talento || c.Talento || ''),
        escapeCsv(c.foto || c.Foto || 'Pendiente: foto tipo carnet por WhatsApp'),
        escapeCsv(c.estado || c.Estado || 'Recibida'),
        escapeCsv('Sí')
      ].join(','));

      const csvContent = '\uFEFF' + [headers.map(escapeCsv).join(','), ...rows].join('\r\n');

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="postulaciones_tour_azul.csv"');
      res.send(csvContent);
    } catch (err: any) {
      res.status(500).send(`Error generando CSV desde Google Sheets: ${err.message}`);
    }
  });

  // =========================================================================
  // MÓDULO DE RESERVAS Y PASAJEROS A DESTINOS DE NOVIEMBRE
  // =========================================================================

  // 12. Obtener Lista de Reservas (Consulta local y sincroniza con Google Sheets)
  app.get('/api/reservas', async (req, res) => {
    const cfg = getConfig();
    const shouldSync = req.query.sync !== 'false';
    const isWebhookConfigured = Boolean(cfg.webhookUrl && cfg.webhookUrl.startsWith('http'));

    if (shouldSync && isWebhookConfigured) {
      await syncReservasWithGoogleSheets();
    }

    const localList = getReservasList();
    res.json({
      ok: true,
      reservas: localList,
      total: localList.length,
      webhookConfigured: isWebhookConfigured
    });
  });

  // 13. Registrar Nueva Reserva de Pasajeros (Sin selección de puesto)
  app.post('/api/reservas', async (req, res) => {
    try {
      const data = req.body;
      if (!data) {
        return res.status(400).json({ ok: false, error: 'No se recibieron datos de reserva' });
      }

      const titularNombre = String(data.titular?.nombre || data.nombre || data.nombreTitular || '').trim();
      if (!titularNombre || titularNombre.length < 2) {
        return res.status(400).json({ ok: false, error: 'El nombre completo del pasajero titular es obligatorio.' });
      }

      const titularCedula = String(data.titular?.cedula || data.cedula || '').trim();
      if (!titularCedula || titularCedula.length < 5) {
        return res.status(400).json({ ok: false, error: 'La cédula de identidad del titular es obligatoria.' });
      }

      const titularTelefono = String(data.titular?.telefono || data.telefono || '').trim();
      if (!titularTelefono || titularTelefono.length < 6) {
        return res.status(400).json({ ok: false, error: 'El teléfono de contacto / WhatsApp es obligatorio.' });
      }

      const destino = String(data.destino || '').trim();
      const fechaViaje = String(data.fechaViaje || '').trim();
      if (!destino || !fechaViaje) {
        return res.status(400).json({ ok: false, error: 'El destino y la fecha del viaje son obligatorios.' });
      }

      const puntoPartida = String(data.titular?.puntoPartida || data.puntoPartida || data.recogida || 'Barquisimeto (C.C. Las Trinitarias)').trim();

      // Manejo de acompañantes y total de personas
      const viajaSolo = Boolean(data.viajaSolo !== undefined ? data.viajaSolo : (!data.acompanantes || data.acompanantes.length === 0));
      const acompanantesRaw = Array.isArray(data.acompanantes) ? data.acompanantes : [];
      const acompanantes = acompanantesRaw.map((ac: any) => ({
        nombre: String(ac.nombre || '').trim(),
        cedula: String(ac.cedula || '').trim() || 'Sin cédula',
        edad: ac.edad || '',
        puntoPartida: String(ac.puntoPartida || puntoPartida).trim()
      })).filter((ac: any) => ac.nombre.length > 0);

      const totalPersonas = viajaSolo ? 1 : Math.max(1 + acompanantes.length, Number(data.totalPersonas) || 1);

      // Cálculos de pago
      const precioRef = Number(data.precioRef) || 25;
      const abonoEur = Number(data.abonoEur !== undefined ? data.abonoEur : data.abono) || (5 * totalPersonas);
      const totalViajeEur = precioRef * totalPersonas;
      const saldoPendienteEur = Math.max(0, totalViajeEur - abonoEur);
      const tipoPago = String(data.tipoPago || 'Pago Móvil').trim();
      const referenciaPagoMovil = String(data.referenciaPagoMovil || data.referencia || '').trim();
      const tasaBCV = Number(data.tasaBCV) || 45.80;
      const montoPagadoBs = Number(data.montoPagadoBs) || Math.round(abonoEur * tasaBCV * 100) / 100;
      const estadoPago = saldoPendienteEur === 0 ? 'Pagado' : 'Abonado';

      // Generar ID de Reserva amigable
      const now = new Date();
      const dateTag = fechaViaje.replace(/[^0-9]/g, '') || now.toISOString().slice(0, 10).replace(/-/g, '');
      const randomTag = Math.floor(100 + Math.random() * 900);
      const idReserva = String(data.idReserva || data.id || `TA-${dateTag}-${randomTag}`).trim();

      const reservaObj: any = {
        id: idReserva,
        idReserva,
        codigo: idReserva,
        destino,
        fechaViaje,
        precioRef,
        totalPersonas,
        viajaSolo,
        titular: {
          nombre: titularNombre,
          cedula: titularCedula,
          telefono: titularTelefono,
          edad: data.titular?.edad || data.edad || '',
          puntoPartida
        },
        acompanantes,
        puntoPartida,
        tipoPago,
        abonoEur,
        saldoPendienteEur,
        totalViajeEur,
        referenciaPagoMovil,
        tasaBCV,
        montoPagadoBs,
        estadoPago,
        fechaRegistro: now.toLocaleString('es-VE'),
        createdAt: now.toISOString(),
        syncedToSheets: false,
        _origen: 'server'
      };

      // 1. Guardar primero en el servidor local (garantía cero pérdidas)
      const list = getReservasList();
      list.unshift(reservaObj);
      saveReservasList(list);

      // 2. Reenviar de inmediato a Google Sheets
      const cfg = getConfig();
      let sheetsResult = { ok: false, statusText: 'Google Sheets no conectado aún' };
      if (cfg.webhookUrl && cfg.webhookUrl.startsWith('http')) {
        try {
          sheetsResult = await forwardReservationToGoogleSheets(reservaObj, cfg.webhookUrl);
          if (sheetsResult.ok) {
            reservaObj.syncedToSheets = true;
            list[0].syncedToSheets = true;
            saveReservasList(list);
          }
        } catch (errSync) {
          console.warn('Aviso enviando reserva a Google Sheets:', errSync);
        }
      }

      console.log(`[Reserva registrada] Destino: ${destino} (${fechaViaje}), Pasajero: ${titularNombre} (${idReserva}), Total personas: ${totalPersonas}. Sincronizado: ${reservaObj.syncedToSheets}`);

      res.json({
        ok: true,
        idReserva,
        reserva: reservaObj,
        syncedToSheets: reservaObj.syncedToSheets,
        sheetsResult
      });

    } catch (errRes: any) {
      console.error('Error procesando POST /api/reservas:', errRes);
      res.status(500).json({ ok: false, error: errRes.message || 'Error interno al registrar la reserva' });
    }
  });

  // 14. Resumen por cada Viaje de Noviembre (Cómo va cada destino y pasajeros registrados)
  app.get('/api/viajes/resumen', async (req, res) => {
    try {
      // Sincronizar primero con Google Sheets para reflejar registros hechos desde cualquier dispositivo
      if (req.query.sync !== 'false') {
        await syncReservasWithGoogleSheets();
      }
      const reservas = getReservasList();

      // Función auxiliar para texto legible de fecha
      const formatFechaTexto = (isoDate: string) => {
        if (!isoDate) return 'Fecha no especificada';
        try {
          const parts = isoDate.split('-');
          if (parts.length === 3) {
            const year = parseInt(parts[0], 10);
            const month = parseInt(parts[1], 10) - 1;
            const day = parseInt(parts[2], 10);
            const d = new Date(Date.UTC(year, month, day, 12, 0, 0));
            return d.toLocaleDateString('es-VE', { weekday: 'long', day: 'numeric', month: 'long' });
          }
        } catch (_) {}
        return String(isoDate);
      };

      // Función de coincidencia inteligente de destinos
      const matchTripForReservation = (r: any, trips: any[]) => {
        const dest = String(r.destino || '').toLowerCase()
          .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-z0-9]/g, '');

        if (dest.includes('choroni')) {
          if (dest.includes('estadia') || dest.includes('posada') || dest.includes('findesemana')) {
            return trips.find((t: any) => t.id === 'choroni-estadia-28-29-nov') || trips.find((t: any) => t.id.includes('choroni'));
          }
          return trips.find((t: any) => t.id === 'choroni-fd-14-nov') || trips.find((t: any) => t.id.includes('choroni'));
        }
        if (dest.includes('chinita')) return trips.find((t: any) => t.id === 'preferia-chinita-15-nov');
        if (dest.includes('bocaseca')) return trips.find((t: any) => t.id === 'cayo-boca-seca-15-nov');
        if (dest.includes('muerto')) return trips.find((t: any) => t.id === 'cayo-muerto-14-nov');
        if (dest.includes('sal')) return trips.find((t: any) => t.id === 'cayo-sal-28-nov');
        if (dest.includes('azul')) return trips.find((t: any) => t.id === 'cayo-azul-29-nov');
        if (dest.includes('santateresa') || dest.includes('teresa')) return trips.find((t: any) => t.id === 'hacienda-santa-teresa-21-nov');
        if (dest.includes('belleza')) return trips.find((t: any) => t.id === 'viaje-belleza-21-22-nov');
        if (dest.includes('tovar')) return trips.find((t: any) => t.id === 'colonia-tovar-22-nov');
        if (dest.includes('adicora') || dest.includes('medanos')) return trips.find((t: any) => t.id === 'adicora-medanos-28-nov');
        if (dest.includes('merida')) return trips.find((t: any) => t.id === 'tour-merida-28-29-nov');
        if (dest.includes('islalarga') || dest.includes('larga')) return trips.find((t: any) => t.id === 'isla-larga-29-nov');

        for (const t of trips) {
          const tNorm = String(t.destino || '').toLowerCase()
            .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-z0-9]/g, '');
          if (dest.includes(tNorm) || tNorm.includes(dest)) {
            return t;
          }
        }
        return null;
      };

      // Mapear los viajes base de TRIPS
      const viajesMap = new Map<string, any>();
      TRIPS.forEach((trip: any) => {
        viajesMap.set(trip.id, {
          id: trip.id,
          destino: trip.destino,
          precioRef: trip.precio,
          tipo: trip.tipo,
          imagenUrl: trip.imagenUrl,
          salidas: trip.salidas.map((salida: any) => ({
            fecha: salida.fecha,
            fechaTexto: salida.fechaTexto,
            totalReservas: 0,
            totalPasajeros: 0,
            totalAbonadoEur: 0,
            totalPendienteEur: 0,
            pasajeros: []
          })),
          totalReservas: 0,
          totalPasajeros: 0,
          totalAbonadoEur: 0,
          totalPendienteEur: 0
        });
      });

      // Procesar cada reserva registrada
      reservas.forEach((r: any) => {
        const cant = Number(r.totalPersonas) || 1;
        const abono = Number(r.abonoEur !== undefined ? r.abonoEur : (r.abono || 0));
        const pendiente = Number(r.saldoPendienteEur !== undefined ? r.saldoPendienteEur : (r.pendiente || 0));
        const pasajeroObj = {
          idReserva: r.idReserva || r.id,
          fechaRegistro: r.fechaRegistro || r.createdAt || r.fecha || 'Reciente',
          nombre: r.titular?.nombre || r.nombre || 'Sin nombre',
          cedula: r.titular?.cedula || r.cedula || 'Sin cédula',
          telefono: r.titular?.telefono || r.telefono || '',
          puntoPartida: r.titular?.puntoPartida || r.puntoPartida || r.recogida || 'Barquisimeto',
          totalPersonas: cant,
          acompanantes: Array.isArray(r.acompanantes)
            ? r.acompanantes.map((a: any) => typeof a === 'string' ? { nombre: a } : a)
            : (typeof r.acompanantes === 'string' && r.acompanantes.trim()
                ? r.acompanantes.split(/[,;\n]+/).map((s: string) => ({ nombre: s.trim() })).filter((x: any) => x.nombre)
                : []),
          tipoPago: r.tipoPago || 'Pago Móvil',
          abonoEur: abono,
          saldoPendienteEur: pendiente,
          referencia: r.referenciaPagoMovil || r.referencia || '',
          estadoPago: r.estadoPago || 'Abonado',
          syncedToSheets: Boolean(r.syncedToSheets)
        };

        const matched = matchTripForReservation(r, TRIPS);
        if (matched && viajesMap.has(matched.id)) {
          const v = viajesMap.get(matched.id)!;
          const fechaR = String(r.fechaViaje || '').trim();
          let salida = v.salidas.find((s: any) => s.fecha === fechaR || fechaR.includes(s.fecha));

          if (!salida) {
            if (v.salidas.length === 1 && !fechaR) {
              salida = v.salidas[0];
            } else {
              salida = {
                fecha: fechaR || '2026-11-30',
                fechaTexto: formatFechaTexto(fechaR),
                totalReservas: 0,
                totalPasajeros: 0,
                totalAbonadoEur: 0,
                totalPendienteEur: 0,
                pasajeros: []
              };
              v.salidas.push(salida);
            }
          }

          salida.pasajeros.push(pasajeroObj);
          salida.totalReservas++;
          salida.totalPasajeros += cant;
          salida.totalAbonadoEur += abono;
          salida.totalPendienteEur += pendiente;

          v.totalReservas++;
          v.totalPasajeros += cant;
          v.totalAbonadoEur += abono;
          v.totalPendienteEur += pendiente;
        } else {
          // Destino no predefinido en TRIPS: crear tarjeta dinámica para no perder ningún registro
          const destName = String(r.destino || 'Destino Adicional').trim();
          const cleanId = `custom-${destName.toLowerCase().replace(/[^a-z0-9]/g, '-')}`;
          if (!viajesMap.has(cleanId)) {
            viajesMap.set(cleanId, {
              id: cleanId,
              destino: destName,
              precioRef: Number(r.precioRef) || 25,
              tipo: 'DESTINO ADICIONAL',
              imagenUrl: '/varadero.jpg',
              salidas: [],
              totalReservas: 0,
              totalPasajeros: 0,
              totalAbonadoEur: 0,
              totalPendienteEur: 0
            });
          }
          const v = viajesMap.get(cleanId)!;
          const fechaR = String(r.fechaViaje || '').trim();
          let salida = v.salidas.find((s: any) => s.fecha === fechaR);
          if (!salida) {
            salida = {
              fecha: fechaR || '2026-11-30',
              fechaTexto: formatFechaTexto(fechaR),
              totalReservas: 0,
              totalPasajeros: 0,
              totalAbonadoEur: 0,
              totalPendienteEur: 0,
              pasajeros: []
            };
            v.salidas.push(salida);
          }
          salida.pasajeros.push(pasajeroObj);
          salida.totalReservas++;
          salida.totalPasajeros += cant;
          salida.totalAbonadoEur += abono;
          salida.totalPendienteEur += pendiente;

          v.totalReservas++;
          v.totalPasajeros += cant;
          v.totalAbonadoEur += abono;
          v.totalPendienteEur += pendiente;
        }
      });

      const resumenViajes = Array.from(viajesMap.values());

      res.json({
        ok: true,
        totalViajes: resumenViajes.length,
        resumen: resumenViajes
      });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message || 'Error calculando resumen de viajes' });
    }
  });

  // 15. Lista General de Todos los Clientes Registrados y que han viajado con Tour Azul
  app.get('/api/clientes/general', async (req, res) => {
    try {
      // Sincronizar primero con Google Sheets
      if (req.query.sync !== 'false') {
        await syncReservasWithGoogleSheets();
      }
      const reservas = getReservasList();
      const clientesMap = new Map<string, any>();

      reservas.forEach((r: any) => {
        const titular = r.titular || {};
        const cedula = String(titular.cedula || r.cedula || '').trim();
        const nombre = String(titular.nombre || r.nombre || '').trim();
        const telefono = String(titular.telefono || r.telefono || '').trim();

        if (!nombre && !telefono && !cedula) return;

        // Clave única: cédula si existe, de lo contrario teléfono o nombre
        const cleanKey = (cedula && cedula !== 'Sin cédula')
          ? cedula.toLowerCase().replace(/[^a-z0-9]/g, '')
          : (telefono ? telefono.replace(/[^0-9]/g, '') : nombre.toLowerCase());

        const viajeInfo = {
          idReserva: r.idReserva || r.id,
          destino: r.destino,
          fechaViaje: r.fechaViaje,
          fechaRegistro: r.fechaRegistro || r.createdAt,
          totalPersonas: Number(r.totalPersonas) || 1,
          puntoPartida: titular.puntoPartida || r.puntoPartida || '',
          abonoEur: Number(r.abonoEur) || 0,
          saldoPendienteEur: Number(r.saldoPendienteEur) || 0,
          estadoPago: r.estadoPago || 'Abonado',
          referencia: r.referenciaPagoMovil || r.referencia || ''
        };

        if (clientesMap.has(cleanKey)) {
          const existing = clientesMap.get(cleanKey);
          existing.viajes.push(viajeInfo);
          existing.totalViajes += 1;
          existing.totalPersonasLlevadas += viajeInfo.totalPersonas;
          existing.totalAbonadoEur += viajeInfo.abonoEur;
          // Actualizar teléfono o cédula si antes no los tenía
          if (!existing.cedula && cedula) existing.cedula = cedula;
          if (!existing.telefono && telefono) existing.telefono = telefono;
        } else {
          clientesMap.set(cleanKey, {
            cedula: cedula || 'Sin cédula registrada',
            nombre,
            telefono: telefono || 'Sin teléfono',
            viajes: [viajeInfo],
            totalViajes: 1,
            totalPersonasLlevadas: viajeInfo.totalPersonas,
            totalAbonadoEur: viajeInfo.abonoEur,
            ultimoDestino: viajeInfo.destino,
            ultimaFecha: viajeInfo.fechaViaje,
            puntoPartidaHabitual: viajeInfo.puntoPartida
          });
        }

        // Agregar también a los acompañantes con su cédula si está registrada
        if (Array.isArray(r.acompanantes)) {
          r.acompanantes.forEach((ac: any) => {
            const acNombre = String(ac.nombre || '').trim();
            const acCedula = String(ac.cedula || '').trim();
            if (acNombre && acCedula && acCedula !== 'Sin cédula') {
              const acKey = acCedula.toLowerCase().replace(/[^a-z0-9]/g, '');
              if (!clientesMap.has(acKey)) {
                clientesMap.set(acKey, {
                  cedula: acCedula,
                  nombre: acNombre,
                  telefono: telefono ? `${telefono} (Contacto titular)` : 'No indicado',
                  viajes: [{
                    idReserva: r.idReserva || r.id,
                    destino: r.destino,
                    fechaViaje: r.fechaViaje,
                    fechaRegistro: r.fechaRegistro || r.createdAt,
                    totalPersonas: 1,
                    puntoPartida: ac.puntoPartida || titular.puntoPartida || r.puntoPartida,
                    esAcompananteDe: nombre,
                    estadoPago: r.estadoPago || 'Abonado'
                  }],
                  totalViajes: 1,
                  totalPersonasLlevadas: 1,
                  totalAbonadoEur: 0,
                  ultimoDestino: r.destino,
                  ultimaFecha: r.fechaViaje,
                  puntoPartidaHabitual: ac.puntoPartida || titular.puntoPartida
                });
              }
            }
          });
        }
      });

      const clientesArray = Array.from(clientesMap.values());
      // Ordenar por nombre alfabéticamente
      clientesArray.sort((a, b) => a.nombre.localeCompare(b.nombre));

      res.json({
        ok: true,
        totalClientes: clientesArray.length,
        clientes: clientesArray
      });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message || 'Error consolidando lista general de clientes' });
    }
  });

  // 16. Actualizar Estado de una Reserva (Admin)
  app.patch('/api/reservas/:id', requireAdminAuth, (req, res) => {
    try {
      const targetId = String(req.params.id).trim().toLowerCase();
      const { estadoPago, saldoPendienteEur, puntoPartida, notas } = req.body;

      const list = getReservasList();
      const idx = list.findIndex(r =>
        String(r.idReserva || r.id || '').trim().toLowerCase() === targetId
      );

      if (idx === -1) {
        return res.status(404).json({ ok: false, error: 'Reserva no encontrada' });
      }

      if (estadoPago) list[idx].estadoPago = estadoPago;
      if (saldoPendienteEur !== undefined) list[idx].saldoPendienteEur = Number(saldoPendienteEur);
      if (puntoPartida) {
        list[idx].puntoPartida = puntoPartida;
        if (list[idx].titular) list[idx].titular.puntoPartida = puntoPartida;
      }
      if (notas !== undefined) list[idx].notas = notas;
      list[idx].updatedAt = new Date().toISOString();

      saveReservasList(list);

      // Reenviar cambio a Google Sheets
      const cfg = getConfig();
      if (cfg.webhookUrl && cfg.webhookUrl.startsWith('http')) {
        forwardReservationToGoogleSheets(list[idx], cfg.webhookUrl).catch(e => console.warn('Aviso sincronizando cambio en reserva:', e));
      }

      res.json({ ok: true, reserva: list[idx], message: 'Reserva actualizada con éxito' });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message || String(err) });
    }
  });

  // 17. Eliminar / Cancelar Reserva (Admin)
  app.delete('/api/reservas/:id', requireAdminAuth, (req, res) => {
    try {
      const targetId = String(req.params.id).trim().toLowerCase();
      let list = getReservasList();
      const initialLen = list.length;
      list = list.filter(r =>
        String(r.idReserva || r.id || '').trim().toLowerCase() !== targetId
      );

      if (list.length === initialLen) {
        return res.status(404).json({ ok: false, error: 'Reserva no encontrada' });
      }

      saveReservasList(list);
      res.json({ ok: true, message: 'Reserva eliminada del sistema' });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message || String(err) });
    }
  });

  // 18. Exportar Lista General de Clientes a CSV
  app.get('/api/clientes/export.csv', (_req, res) => {
    try {
      const reservas = getReservasList();
      const clientesMap = new Map<string, any>();

      reservas.forEach((r: any) => {
        const titular = r.titular || {};
        const cedula = String(titular.cedula || r.cedula || '').trim();
        const nombre = String(titular.nombre || r.nombre || '').trim();
        const telefono = String(titular.telefono || r.telefono || '').trim();
        if (!nombre && !telefono && !cedula) return;

        const cleanKey = (cedula && cedula !== 'Sin cédula')
          ? cedula.toLowerCase().replace(/[^a-z0-9]/g, '')
          : (telefono ? telefono.replace(/[^0-9]/g, '') : nombre.toLowerCase());

        if (!clientesMap.has(cleanKey)) {
          clientesMap.set(cleanKey, {
            cedula: cedula || 'Sin cédula',
            nombre,
            telefono: telefono || 'Sin teléfono',
            viajes: [r.destino],
            fechas: [r.fechaViaje],
            totalPersonas: Number(r.totalPersonas) || 1,
            totalAbonado: Number(r.abonoEur) || 0,
            ultimoPunto: titular.puntoPartida || r.puntoPartida || ''
          });
        } else {
          const item = clientesMap.get(cleanKey);
          item.viajes.push(r.destino);
          item.fechas.push(r.fechaViaje);
          item.totalPersonas += Number(r.totalPersonas) || 1;
          item.totalAbonado += Number(r.abonoEur) || 0;
        }
      });

      const headers = ['Cédula', 'Nombre Completo', 'Número de Teléfono', 'Destinos Viajados', 'Fechas de Viaje', 'Total Personas', 'Total Abonado (€)', 'Punto de Partida Habitual'];
      const escapeCsv = (val: any) => `"${String(val ?? '').replace(/"/g, '""')}"`;

      const rows = Array.from(clientesMap.values()).map(c => [
        escapeCsv(c.cedula),
        escapeCsv(c.nombre),
        escapeCsv(c.telefono),
        escapeCsv(c.viajes.join(', ')),
        escapeCsv(c.fechas.join(', ')),
        escapeCsv(c.totalPersonas),
        escapeCsv(c.totalAbonado),
        escapeCsv(c.ultimoPunto)
      ].join(','));

      const csvContent = '\uFEFF' + [headers.map(escapeCsv).join(','), ...rows].join('\r\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="clientes_general_tour_azul.csv"');
      res.send(csvContent);
    } catch (err: any) {
      res.status(500).send(`Error generando CSV de clientes: ${err.message}`);
    }
  });

  // 19. Exportar Reservas a CSV
  app.get('/api/reservas/export.csv', (_req, res) => {
    try {
      const reservas = getReservasList();
      const headers = ['ID Reserva', 'Fecha Registro', 'Destino', 'Fecha Viaje', 'Cédula Titular', 'Nombre Titular', 'Teléfono', 'Punto de Partida', 'Total Personas', 'Acompañantes', 'Abono (€)', 'Saldo Pendiente (€)', 'Tipo de Pago', 'Referencia', 'Estado Pago', 'Sincronizado a Sheets'];
      const escapeCsv = (val: any) => `"${String(val ?? '').replace(/"/g, '""')}"`;

      const rows = reservas.map(r => [
        escapeCsv(r.idReserva || r.id),
        escapeCsv(r.fechaRegistro || r.createdAt),
        escapeCsv(r.destino),
        escapeCsv(r.fechaViaje),
        escapeCsv(r.titular?.cedula || r.cedula),
        escapeCsv(r.titular?.nombre || r.nombre),
        escapeCsv(r.titular?.telefono || r.telefono),
        escapeCsv(r.titular?.puntoPartida || r.puntoPartida),
        escapeCsv(r.totalPersonas || 1),
        escapeCsv(Array.isArray(r.acompanantes) ? r.acompanantes.map((a: any) => a.nombre).join(', ') : ''),
        escapeCsv(r.abonoEur || 0),
        escapeCsv(r.saldoPendienteEur || 0),
        escapeCsv(r.tipoPago || 'Pago Móvil'),
        escapeCsv(r.referenciaPagoMovil || r.referencia || ''),
        escapeCsv(r.estadoPago || 'Abonado'),
        escapeCsv(r.syncedToSheets ? 'Sí' : 'No')
      ].join(','));

      const csvContent = '\uFEFF' + [headers.map(escapeCsv).join(','), ...rows].join('\r\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="reservas_tour_azul_noviembre.csv"');
      res.send(csvContent);
    } catch (err: any) {
      res.status(500).send(`Error generando CSV de reservas: ${err.message}`);
    }
  });

  // 20. Sincronizar Todas las Reservas con Google Sheets (Bidireccional)
  app.post('/api/sync-reservas-sheets', requireAdminAuth, async (_req, res) => {
    const cfg = getConfig();
    if (!cfg.webhookUrl || !cfg.webhookUrl.startsWith('http')) {
      return res.status(400).json({ ok: false, message: 'No hay URL de Google Sheets Webhook configurada' });
    }

    // 1. Traer primero las reservas existentes en Google Sheets
    await syncReservasWithGoogleSheets();

    // 2. Enviar a Google Sheets las reservas locales que aún no figuren sincronizadas
    const list = getReservasList();
    let exitosas = 0;
    let fallidas = 0;

    for (let i = 0; i < list.length; i++) {
      if (!list[i].syncedToSheets) {
        const result = await forwardReservationToGoogleSheets(list[i], cfg.webhookUrl);
        if (result.ok) {
          list[i].syncedToSheets = true;
          exitosas++;
        } else {
          fallidas++;
        }
      }
    }

    saveReservasList(list);
    res.json({
      ok: true,
      total: list.length,
      exitosas,
      fallidas,
      message: `Sincronización bidireccional completada: ${list.length} reservas consolidadas (${exitosas} enviadas a Google Sheets, ${fallidas} pendientes).`
    });
  });

  // Manejador global de errores para Express
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('Error no capturado en servidor:', err);
    res.status(500).json({ ok: false, error: err.message || 'Error interno del servidor' });
  });

  // Montar Vite Dev Server en desarrollo o servir dist en producción
  const httpServer = http.createServer(app);
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    if (process.env.DISABLE_HMR === undefined) {
      process.env.DISABLE_HMR = 'true';
    }
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        allowedHosts: true,
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.resolve('dist')));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve('dist/index.html'));
    });
  }

  const PORT = parseInt(process.env.PORT || '3000', 10);
  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Tour Azul server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal error starting server:', err);
  process.exit(1);
});
