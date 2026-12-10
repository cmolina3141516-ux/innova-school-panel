const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { createTiendanube, buildAccessCode: buildSecureAccessCode, TUTORS } = require("./tiendanube");
const { createDataStore } = require("./datos");

const rootDir = __dirname;
const port = Number(process.env.PORT || 8890);
// Sin ADMIN_PASSCODE (o con una muy corta) el administrador queda cerrado: nunca hay clave por defecto.
const ADMIN_PASSCODE = String(process.env.ADMIN_PASSCODE || "").trim();
if (ADMIN_PASSCODE.length < 12) {
  console.error("[admin] Falta ADMIN_PASSCODE (mínimo 12 caracteres): el panel de administrador queda cerrado.");
}
const SUPABASE_URL = String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SUPABASE_SERVICE_ROLE_KEY = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "");

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

// Base de datos: Firestore (con FIRESTORE_PROJECT_ID) o Supabase (anterior).
const store = createDataStore({ supabaseRequest, supabaseConfigured: Boolean(SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) });
console.log(`[datos] ${store ? store.description || store.name : "sin base de datos"}.`);
const tiendanube = createTiendanube({ store, isDatabaseConfigured });

// Solo en el servicio de Render del panel (o con MUDADO_A).
function getMovedToUrl(req) {
  const explicit = String(process.env.MUDADO_A || "").trim().replace(/\/+$/, "");
  if (explicit) {
    return explicit;
  }
  const host = String(process.env.RENDER_EXTERNAL_HOSTNAME || req.headers.host || "").toLowerCase().split(":")[0];
  return process.env.RENDER && host === "innova-school-panel.onrender.com" ? "https://panel-profesores-605963376380.us-central1.run.app" : "";
}

const server = http.createServer(async (req, res) => {
  if (!req.url) {
    sendJson(res, 400, { error: "Solicitud inválida." });
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host}`);

  // Mudanza a Google: el panel de Render redirige todo al panel nuevo (Cloud Run).
  const movedTo = getMovedToUrl(req);
  if (movedTo) {
    if (req.method === "GET" || req.method === "HEAD") {
      res.writeHead(308, { Location: `${movedTo}${url.pathname}${url.search}`, "Cache-Control": "no-store" });
      res.end();
    } else {
      sendJson(res, 410, { error: `El panel cambió de dirección: ${movedTo}` });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/admin/config") {
    sendJson(res, 200, {
      supabaseEnabled: isDatabaseConfigured()
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/admin/accesses") {
    if (!requireAdmin(req, res)) {
      return;
    }

    try {
      const accesses = await listAccesses();
      sendJson(res, 200, { accesses });
    } catch (error) {
      sendJson(res, 500, { error: getErrorMessage(error) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/admin/accesses") {
    if (!requireAdmin(req, res)) {
      return;
    }

    try {
      const body = await readJsonBody(req);
      const access = await createAccess(body);
      sendJson(res, 201, { access });
    } catch (error) {
      sendJson(res, 400, { error: getErrorMessage(error) });
    }
    return;
  }

  if (req.method === "PATCH" && url.pathname.startsWith("/api/admin/accesses/")) {
    if (!requireAdmin(req, res)) {
      return;
    }

    try {
      const code = decodeURIComponent(url.pathname.replace("/api/admin/accesses/", ""));
      const body = await readJsonBody(req);
      const access = await updateAccessStatus(code, body.active);
      sendJson(res, 200, { access });
    } catch (error) {
      sendJson(res, 400, { error: getErrorMessage(error) });
    }
    return;
  }

  // Recuperar el acceso a los profesores por correo (página /entrar).
  if (req.method === "POST" && url.pathname === "/api/recuperar") {
    try {
      const body = await readJsonBody(req);
      const result = await tiendanube.handleRecovery(body.email, getClientIp(req));
      sendJson(res, result.status, result.body);
    } catch (error) {
      console.error("[recuperar] Error:", getErrorMessage(error));
      sendJson(res, 500, { error: "No pudimos procesar la solicitud. Intenta de nuevo en unos minutos." });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/admin/test-email") {
    if (!requireAdmin(req, res)) {
      return;
    }
    try {
      const body = await readJsonBody(req);
      await tiendanube.sendTestEmail(body.email);
      sendJson(res, 200, { sent: true });
    } catch (error) {
      sendJson(res, 400, { error: getErrorMessage(error) });
    }
    return;
  }

  // Tiendanube: aviso de pedido pagado → códigos y correo automático (tiendanube.js).
  if (req.method === "POST" && url.pathname === "/api/webhooks/tiendanube") {
    try {
      const raw = await readRawBody(req);
      const result = await tiendanube.handleOrderWebhook(raw, req.headers["x-linkedstore-hmac-sha256"]);
      sendJson(res, result.status, result.body);
    } catch (error) {
      console.error("[tiendanube] Error en el aviso de pedido:", getErrorMessage(error));
      sendJson(res, 500, { error: "Error interno" });
    }
    return;
  }

  if (req.method === "POST" && url.pathname.startsWith("/api/webhooks/tiendanube/privacidad/")) {
    try {
      const raw = await readRawBody(req);
      const kind = url.pathname.replace("/api/webhooks/tiendanube/privacidad/", "");
      const result = await tiendanube.handlePrivacyWebhook(kind, raw, req.headers["x-linkedstore-hmac-sha256"]);
      sendJson(res, result.status, result.body);
    } catch (error) {
      console.error("[tiendanube] Error en el aviso de privacidad:", getErrorMessage(error));
      sendJson(res, 500, { error: "Error interno" });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/tiendanube/instalar") {
    try {
      const result = await tiendanube.handleInstall(url.searchParams.get("code") || "");
      res.writeHead(result.status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end(result.text);
    } catch (error) {
      console.error("[tiendanube] Error al instalar la app:", getErrorMessage(error));
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("No se pudo conectar la tienda.");
    }
    return;
  }

  if (req.method === "GET") {
    serveStatic(url.pathname, res);
    return;
  }

  sendJson(res, 405, { error: "Método no permitido." });
});

server.listen(port, () => {
  console.log(`Innova School admin disponible en http://localhost:${port}`);
});

async function createAccess(payload) {
  ensureDatabaseConfigured();
  const parsed = parseTutor(payload.tutor);
  const tutor = { ...parsed, ...getTutorInfo(parsed.key) };
  const access = buildAccessRecord({
    ...payload,
    tutor
  });

  await store.codes.create({
      code: access.code,
      tutor_prefix: access.tutorKey,
      student_name: access.studentName,
      email: access.email,
      grade: access.grade,
      expires_at: access.expiresAt,
      is_active: true,
      max_sessions_per_day: access.maxSessionsPerDay,
      max_messages_per_day: access.maxMessagesPerDay,
      notes: access.order ? `Orden/comprobante: ${access.order}` : null
  });

  return access;
}

async function listAccesses() {
  ensureDatabaseConfigured();
  const rows = await store.codes.list(200);
  return rows.map(mapSupabaseAccess);
}

async function updateAccessStatus(code, active) {
  ensureDatabaseConfigured();
  const normalizedCode = normalizeAccessCode(code);
  if (!normalizedCode) {
    throw new Error("Código inválido.");
  }

  const record = await store.codes.setActive(normalizedCode, active);
  if (!record) {
    throw new Error("No se encontró el código para actualizar.");
  }

  return mapSupabaseAccess(record);
}

function buildAccessRecord(data) {
  const code = buildAccessCode(data.tutor.key);
  const duration = String(data.duration || "30 días");
  const expiresAt = getExpirationDate(duration).toISOString();

  return {
    id: code,
    code,
    tutorKey: data.tutor.key,
    tutorName: data.tutor.name,
    tutorUrl: data.tutor.url,
    accessUrl: buildAccessUrl(data.tutor.url, code),
    studentName: requireText(data.name, "Nombre del estudiante"),
    grade: requireText(data.grade, "Grado"),
    email: requireText(data.email, "Correo"),
    duration,
    order: String(data.order || "").trim(),
    active: true,
    expiresAt,
    maxSessionsPerDay: Number(data.maxSessionsPerDay || 3),
    maxMessagesPerDay: Number(data.maxMessagesPerDay || 30),
    createdAt: new Date().toISOString()
  };
}

function mapSupabaseAccess(row) {
  const tutorKey = normalizeAccessCode(row.tutor_prefix || row.code.split("-")[0]);
  const tutor = getTutorInfo(tutorKey);
  const order = String(row.notes || "").replace(/^Orden\/comprobante:\s*/i, "");
  return {
    id: row.code,
    code: row.code,
    tutorKey,
    tutorName: tutor.name,
    tutorUrl: tutor.url,
    accessUrl: buildAccessUrl(tutor.url, row.code),
    studentName: row.student_name || "",
    grade: row.grade || "",
    email: row.email || "",
    duration: describeDuration(row.expires_at),
    order,
    active: row.is_active !== false,
    expiresAt: row.expires_at,
    maxSessionsPerDay: Number(row.max_sessions_per_day || 3),
    maxMessagesPerDay: Number(row.max_messages_per_day || 30),
    createdAt: row.created_at
  };
}

function parseTutor(tutorValue) {
  const [key, name, url] = String(tutorValue || "").split("|");
  if (!key || !name || !url) {
    throw new Error("Selecciona un tutor válido.");
  }

  return {
    key: normalizeAccessCode(key),
    name,
    url
  };
}

function getTutorInfo(key) {
  const tutor = TUTORS[key];
  return tutor ? { name: tutor.name, url: tutor.url } : { name: key, url: "PENDIENTE_URL_TUTOR" };
}

// Azar criptográfico (antes Math.random, que es predecible).
function buildAccessCode(tutorKey) {
  return buildSecureAccessCode(tutorKey);
}

function buildAccessUrl(tutorUrl, code) {
  if (tutorUrl === "PENDIENTE_URL_TUTOR") {
    return "URL del tutor pendiente por configurar";
  }
  return `${tutorUrl}?code=${encodeURIComponent(code)}`;
}

function getExpirationDate(duration) {
  const now = new Date();
  const normalized = String(duration || "").toLowerCase();
  const numberMatch = normalized.match(/\d+/);
  const amount = numberMatch ? Number(numberMatch[0]) : 30;
  if (normalized.includes("minuto")) {
    now.setMinutes(now.getMinutes() + amount);
    return now;
  }
  if (normalized.includes("día") || normalized.includes("dia")) {
    now.setDate(now.getDate() + amount);
    return now;
  }
  now.setDate(now.getDate() + 30);
  return now;
}

function describeDuration(expiresAt) {
  if (!expiresAt) {
    return "Sin vencimiento";
  }
  const diffMs = new Date(expiresAt).getTime() - Date.now();
  if (diffMs <= 0) {
    return "Vencido";
  }
  const days = Math.ceil(diffMs / (24 * 60 * 60 * 1000));
  if (days <= 1) {
    return "1 día o menos";
  }
  return `${days} días`;
}

function requireText(value, label) {
  const text = String(value || "").trim();
  if (!text) {
    throw new Error(`${label} es obligatorio.`);
  }
  return text;
}

async function supabaseRequest(pathname, options = {}) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${pathname}`, {
    method: options.method || "GET",
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      Prefer: options.prefer || "return=representation"
    },
    body: options.body ? JSON.stringify(options.body) : undefined
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Supabase devolvió ${response.status}: ${detail || response.statusText}`);
  }

  if (response.status === 204) {
    return null;
  }

  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

// Límite de intentos fallidos de la clave de administrador.
// Por IP: 5 fallos en 15 minutos bloquean esa IP 15 minutos.
// Global: 30 fallos en 15 minutos (de cualquier IP) bloquean el panel 15 minutos,
// por si alguien cambia de IP para seguir probando claves.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_BLOCK_MS = 15 * 60 * 1000;
const MAX_FAILS_PER_IP = 5;
const MAX_FAILS_GLOBAL = 30;
const failedLoginsByIp = new Map();
const globalFailures = [];
let globalBlockedUntil = 0;

function isAdminAuthorized(req) {
  const ip = getClientIp(req);
  const now = Date.now();
  if (getAdminBlockRemainingMs(ip, now) > 0) {
    return false;
  }

  const provided = String(req.headers["x-admin-passcode"] || "");
  const authorized = ADMIN_PASSCODE.length >= 12 && safeEqual(provided, ADMIN_PASSCODE);
  if (authorized) {
    failedLoginsByIp.delete(ip);
  } else {
    registerFailedLogin(ip, now);
  }
  return authorized;
}

// Responde 401 o 429 según el caso. Devuelve true si la petición puede seguir.
function requireAdmin(req, res) {
  if (isAdminAuthorized(req)) {
    return true;
  }
  const remainingMs = getAdminBlockRemainingMs(getClientIp(req), Date.now());
  if (remainingMs > 0) {
    const minutes = Math.max(1, Math.ceil(remainingMs / 60000));
    res.setHeader("Retry-After", String(Math.ceil(remainingMs / 1000)));
    sendJson(res, 429, {
      error: `Demasiados intentos fallidos. Espera ${minutes} minuto${minutes === 1 ? "" : "s"} e intenta de nuevo.`
    });
  } else {
    sendJson(res, 401, { error: "No autorizado." });
  }
  return false;
}

function getAdminBlockRemainingMs(ip, now) {
  const entry = failedLoginsByIp.get(ip);
  const ipRemaining = entry && entry.blockedUntil > now ? entry.blockedUntil - now : 0;
  const globalRemaining = globalBlockedUntil > now ? globalBlockedUntil - now : 0;
  return Math.max(ipRemaining, globalRemaining);
}

function registerFailedLogin(ip, now) {
  let entry = failedLoginsByIp.get(ip);
  if (!entry || now - entry.firstAt > LOGIN_WINDOW_MS) {
    entry = { count: 0, firstAt: now, blockedUntil: 0 };
    failedLoginsByIp.set(ip, entry);
  }
  entry.count += 1;
  if (entry.count >= MAX_FAILS_PER_IP) {
    entry.blockedUntil = now + LOGIN_BLOCK_MS;
    console.warn(`[admin] IP bloqueada ${LOGIN_BLOCK_MS / 60000} min por ${entry.count} intentos fallidos: ${ip}`);
  }

  globalFailures.push(now);
  while (globalFailures.length && now - globalFailures[0] > LOGIN_WINDOW_MS) {
    globalFailures.shift();
  }
  if (globalFailures.length >= MAX_FAILS_GLOBAL && globalBlockedUntil <= now) {
    globalBlockedUntil = now + LOGIN_BLOCK_MS;
    globalFailures.length = 0;
    console.warn(`[admin] Panel bloqueado ${LOGIN_BLOCK_MS / 60000} min por ${MAX_FAILS_GLOBAL} intentos fallidos en total.`);
  }
}

// Limpia registros viejos para que la memoria no crezca.
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of failedLoginsByIp) {
    if (entry.blockedUntil <= now && now - entry.firstAt > LOGIN_WINDOW_MS) {
      failedLoginsByIp.delete(ip);
    }
  }
}, 10 * 60 * 1000).unref();

function getClientIp(req) {
  // Render pone la IP real del visitante al principio de x-forwarded-for.
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return forwarded || req.socket.remoteAddress || "desconocida";
}

// Compara sin filtrar por tiempo cuántos caracteres coinciden.
function safeEqual(a, b) {
  const hashA = crypto.createHash("sha256").update(a).digest();
  const hashB = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function ensureDatabaseConfigured() {
  if (!isDatabaseConfigured()) {
    throw new Error("Falta configurar la base de datos (FIRESTORE_PROJECT_ID o Supabase).");
  }
}

function isDatabaseConfigured() {
  return Boolean(store);
}

function normalizeAccessCode(value) {
  return removeAccents(String(value || ""))
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");
}

function removeAccents(value) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

// Solo estos archivos son públicos; el código del servidor, el SQL y package.json no.
const PUBLIC_FILES = new Set(["/index.html", "/admin.html", "/entrar.html", "/app.js", "/admin.js", "/styles.css"]);

function serveStatic(urlPath, res) {
  const safePath = urlPath === "/" ? "/index.html" : urlPath === "/entrar" || urlPath === "/entrar/" ? "/entrar.html" : urlPath;
  if (!PUBLIC_FILES.has(safePath) && !/^\/assets\/[\w.-]+\.(png|jpe?g|svg|ico|webp)$/i.test(safePath)) {
    sendJson(res, 404, { error: "Archivo no encontrado." });
    return;
  }
  const normalized = path.normalize(safePath).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(rootDir, normalized);

  if (!filePath.startsWith(rootDir)) {
    sendJson(res, 403, { error: "Acceso denegado." });
    return;
  }

  fs.readFile(filePath, (error, data) => {
    if (error) {
      sendJson(res, 404, { error: "Archivo no encontrado." });
      return;
    }

    const extension = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[extension] || "application/octet-stream",
      "Cache-Control": "no-store"
    });
    res.end(data);
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error("La solicitud es demasiado grande."));
      }
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (_error) {
        reject(new Error("JSON inválido en la solicitud."));
      }
    });
    req.on("error", reject);
  });
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error("La solicitud es demasiado grande."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function getErrorMessage(error) {
  return error instanceof Error ? error.message : "Error inesperado.";
}
