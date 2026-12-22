// Deja los avisos de pedidos de Tiendanube (pagado, anulado, devuelto) apuntando a este panel, con el token guardado en Firestore
// (panel_integrations/tiendanube, copiado desde Supabase). No hace falta reinstalar la app.
//
//   node scripts/mover-aviso-tiendanube.js            Solo muestra los avisos actuales y lo que haría.
//   node scripts/mover-aviso-tiendanube.js --aplicar  Crea el aviso a la dirección nueva y DESPUÉS borra los viejos.
//
// Variables: FIRESTORE_PROJECT_ID, FIRESTORE_CREDENTIALS_PATH (en local), FIRESTORE_PANEL_PREFIX (panel_),
// APP_URL (dirección del panel nuevo), TIENDANUBE_CONTACT_EMAIL (para el User-Agent que pide Tiendanube).
const { createFirestoreClient } = require("../firestore");
const { WEBHOOK_EVENTS } = require("../tiendanube");

const APPLY = process.argv.includes("--aplicar");
const TN_API = String(process.env.TIENDANUBE_API_BASE || "https://api.tiendanube.com/v1").replace(/\/+$/, "");
const appUrl = String(process.env.APP_URL || "").trim().replace(/\/+$/, "");
const projectId = String(process.env.FIRESTORE_PROJECT_ID || "").trim();
if (!appUrl || !projectId) {
  console.error("Faltan APP_URL o FIRESTORE_PROJECT_ID.");
  process.exit(1);
}
const db = createFirestoreClient({
  projectId,
  credentialsPath: String(process.env.FIRESTORE_CREDENTIALS_PATH || process.env.GOOGLE_APPLICATION_CREDENTIALS || "").trim()
});
const hookUrl = `${appUrl}/api/webhooks/tiendanube`;

(async () => {
  const row = await db.get(`${String(process.env.FIRESTORE_PANEL_PREFIX || "panel_").trim()}integrations`, "tiendanube");
  const integration = row?.value;
  if (!integration?.storeId || !integration?.accessToken) {
    throw new Error("No hay conexión con la tienda en Firestore (¿ya se copió desde Supabase?).");
  }
  const headers = {
    Authentication: `bearer ${integration.accessToken}`,
    "User-Agent": `Profesores IA - Nova School (${process.env.TIENDANUBE_CONTACT_EMAIL || appUrl})`,
    "Content-Type": "application/json"
  };
  const base = `${TN_API}/${integration.storeId}/webhooks`;
  const list = async () => {
    const response = await fetch(base, { headers });
    if (!response.ok) throw new Error(`Tiendanube respondió ${response.status} al listar los avisos.`);
    return response.json();
  };

  const hooks = await list();
  console.log(`Tienda ${integration.storeId}. Avisos actuales de la app:`);
  for (const hook of hooks) console.log(`  #${hook.id} ${hook.event} → ${hook.url}`);
  const ours = hooks.filter((hook) => WEBHOOK_EVENTS.includes(hook.event));
  const old = ours.filter((hook) => hook.url !== hookUrl);
  const missing = WEBHOOK_EVENTS.filter((event) => !ours.some((hook) => hook.event === event && hook.url === hookUrl));
  console.log(`Plan: crear ${missing.length ? `${missing.join(", ")} → ${hookUrl}` : "ninguno (ya existen)"}; borrar ${old.length} aviso(s) viejo(s).`);
  if (!APPLY) {
    console.log("SIMULACRO: no se cambió nada. Para aplicarlo: --aplicar");
    return;
  }
  for (const event of missing) {
    const created = await fetch(base, { method: "POST", headers, body: JSON.stringify({ event, url: hookUrl }) });
    if (!created.ok) throw new Error(`No se pudo crear el aviso ${event} (${created.status}): ${(await created.text()).slice(0, 200)}`);
    console.log(`Aviso ${event} creado.`);
  }
  for (const hook of old) {
    const deleted = await fetch(`${base}/${encodeURIComponent(hook.id)}`, { method: "DELETE", headers });
    console.log(`Aviso viejo #${hook.id} ${deleted.ok ? "borrado" : `NO se pudo borrar (${deleted.status})`}.`);
  }
  console.log("Avisos ahora:");
  for (const hook of await list()) console.log(`  #${hook.id} ${hook.event} → ${hook.url}`);
})().catch((error) => {
  console.error("Error:", error.message);
  process.exit(1);
});
