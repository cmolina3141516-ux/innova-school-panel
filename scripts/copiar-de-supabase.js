// Copia los datos del panel y de los profesores de Supabase (innova-school-tutores) a Firestore (nova-school-f4f9c).
// Se usa UNA vez, el día del cambio, con el panel de Render detenido o sin ventas en curso.
//
//   node scripts/copiar-de-supabase.js            Solo cuenta lo que copiaría (no escribe nada).
//   node scripts/copiar-de-supabase.js --escribir Copia. Nunca sobrescribe: lo que ya exista en Firestore se deja igual.
//
// Variables: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (no se guardan en el repo), FIRESTORE_PROJECT_ID,
// FIRESTORE_CREDENTIALS_PATH (en local), FIRESTORE_TUTOR_PREFIX (tutor_), FIRESTORE_PANEL_PREFIX (panel_).
// Qué copia:
//   - access_codes vigentes (sin vencer), activos o no, menos los de Nova School (*-NOVA-*: se rehacen solos)
//     y los de Esteban (decisión de Carlos, 2026-12-10: Esteban no pasa a Google y se apaga con Render).
//   - tiendanube_orders, todos (evitan reenviar correos si Tiendanube repite un aviso viejo).
//   - panel_integrations (la conexión con la tienda).
//   - access_usage de hoy (para no regalar energía el día del cambio).
// Las sesiones abiertas no se copian: el estudiante vuelve a entrar. tutor_usage_log se guarda aparte
// como archivo (scripts/exportar-uso.js), no en Firestore.
const { createFirestoreClient } = require("../firestore");

const WRITE = process.argv.includes("--escribir");
const SUPABASE_URL = String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const KEY = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
const projectId = String(process.env.FIRESTORE_PROJECT_ID || "").trim();
const T = String(process.env.FIRESTORE_TUTOR_PREFIX || "tutor_").trim();
const P = String(process.env.FIRESTORE_PANEL_PREFIX || "panel_").trim();
if (!SUPABASE_URL || !KEY || !projectId) {
  console.error("Faltan SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY o FIRESTORE_PROJECT_ID.");
  process.exit(1);
}
const db = createFirestoreClient({
  projectId,
  credentialsPath: String(process.env.FIRESTORE_CREDENTIALS_PATH || process.env.GOOGLE_APPLICATION_CREDENTIALS || "").trim()
});

async function supabase(pathname) {
  const all = [];
  for (let offset = 0; ; offset += 1000) {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/${pathname}`, {
      headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, Range: `${offset}-${offset + 999}` }
    });
    if (!response.ok) {
      throw new Error(`Supabase ${response.status}: ${(await response.text()).slice(0, 200)}`);
    }
    const rows = await response.json();
    all.push(...rows);
    if (rows.length < 1000) return all;
  }
}

const toDate = (value) => (value ? new Date(value) : null);

async function createIfMissing(collection, id, data) {
  if (!WRITE) return "nuevo";
  try {
    await db.commit([{ collection, id, set: data, exists: false }]);
    return "nuevo";
  } catch (error) {
    if (error.conflict) return "ya estaba";
    throw error;
  }
}

(async () => {
  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  const summary = {};
  const count = (name, result) => {
    summary[name] = summary[name] || { nuevo: 0, "ya estaba": 0 };
    summary[name][result] += 1;
  };

  const codes = await supabase(`access_codes?select=*&or=(expires_at.is.null,expires_at.gt.${encodeURIComponent(now)})`);
  const skip = (r) => /-NOVA-/.test(r.code) || String(r.tutor_prefix || r.code.split("-")[0]).toUpperCase() === "ESTEBAN";
  const esteban = codes.filter((r) => !/-NOVA-/.test(r.code) && String(r.tutor_prefix || r.code.split("-")[0]).toUpperCase() === "ESTEBAN");
  for (const row of codes.filter((r) => !skip(r))) {
    const data = {
      tutor_prefix: row.tutor_prefix,
      student_name: row.student_name ?? null,
      email: row.email ?? null,
      email_lower: row.email ? String(row.email).trim().toLowerCase() : null,
      grade: row.grade ?? null,
      expires_at: toDate(row.expires_at),
      is_active: row.is_active !== false,
      max_sessions_per_day: Number(row.max_sessions_per_day || 3),
      max_messages_per_day: Number(row.max_messages_per_day || 30),
      notes: row.notes ?? null,
      created_at: toDate(row.created_at) || new Date(),
      copied_from: "supabase"
    };
    count("códigos vigentes", await createIfMissing(`${T}access_codes`, row.code, data));
  }

  const usage = await supabase(`access_usage?select=*&usage_date=eq.${today}`);
  for (const row of usage.filter((r) => !skip(r))) {
    const data = { code: row.code, usage_date: today, sessions_count: Number(row.sessions_count || 0), messages_count: Number(row.messages_count || 0), updated_at: new Date() };
    count("energía de hoy", await createIfMissing(`${T}access_usage`, `${row.code}_${today}`, data));
  }

  const orders = await supabase("tiendanube_orders?select=*");
  for (const row of orders) {
    const data = {
      store_id: row.store_id ?? null,
      order_number: row.order_number ?? null,
      buyer_email: row.buyer_email ?? null,
      buyer_name: row.buyer_name ?? null,
      codes: Array.isArray(row.codes) ? row.codes : [],
      expires_at: toDate(row.expires_at),
      status: row.status || "pendiente",
      emailed_at: toDate(row.emailed_at),
      email_error: row.email_error ?? null,
      created_at: toDate(row.created_at) || new Date(),
      updated_at: toDate(row.updated_at) || new Date()
    };
    count("pedidos de Tiendanube", await createIfMissing(`${P}tiendanube_orders`, String(row.order_id), data));
  }

  const integrations = await supabase("panel_integrations?select=*");
  for (const row of integrations) {
    count("conexión con la tienda", await createIfMissing(`${P}integrations`, row.key, { value: row.value, updated_at: toDate(row.updated_at) || new Date() }));
  }

  console.log(WRITE ? "COPIA HECHA (no se sobrescribió nada):" : "SIMULACRO (no se escribió nada). Esto se copiaría:");
  for (const [name, c] of Object.entries(summary)) {
    console.log(`  ${name}: ${c.nuevo} ${WRITE ? "copiados" : "por copiar"}${c["ya estaba"] ? `, ${c["ya estaba"]} ya estaban` : ""}`);
  }
  if (esteban.length) {
    console.log(`  OJO: ${esteban.length} código(s) vigente(s) de Esteban NO se copian (Esteban se apaga con Render):`);
    for (const r of esteban) console.log(`    ${r.code} · ${r.is_active === false ? "desactivado" : "activo"} · vence ${String(r.expires_at || "sin fecha").slice(0, 10)}`);
  }
  console.log(`  (en Supabase: ${codes.length} códigos sin vencer, ${orders.length} pedidos, ${integrations.length} conexiones, ${usage.length} filas de energía de hoy)`);
})().catch((error) => {
  console.error("Error:", error.message);
  process.exit(1);
});
