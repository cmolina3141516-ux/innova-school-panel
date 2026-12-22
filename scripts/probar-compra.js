// Prueba de la compra de punta a punta, sin tocar compradores, la tienda ni el correo reales.
//   FIRESTORE_CREDENTIALS_PATH=<clave de nova-school-f4f9c> node scripts/probar-compra.js [carpeta de los profesores]
// Arranca este panel y (si se pasa la carpeta) a la profesora Laura, los dos contra Firestore real en colecciones
// de prueba propias que se borran al final. Tiendanube y Resend se simulan.
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { createFirestoreClient } = require("../firestore");

const PROJECT = "nova-school-f4f9c";
const CRED = String(process.env.FIRESTORE_CREDENTIALS_PATH || "").trim();
const TUTOR_DIR = process.argv[2];
if (!CRED) {
  console.error("Falta FIRESTORE_CREDENTIALS_PATH.");
  process.exit(1);
}
const RUN = crypto.randomBytes(4).toString("hex");
const TUTOR_PREFIX = `prueba_compra_${RUN}_tutor_`;
const PANEL_PREFIX = `prueba_compra_${RUN}_panel_`;
const [MOCK, PANEL, TUTOR] = [9931, 9932, 9933];
const SECRET = crypto.randomBytes(24).toString("hex");
const CRON = crypto.randomBytes(24).toString("hex");
const ADMIN = crypto.randomBytes(16).toString("hex");
const STORE = 6500131;
const PRODUCT = 357172769;
const db = createFirestoreClient({ projectId: PROJECT, credentialsPath: CRED });
const CODES = `${TUTOR_PREFIX}access_codes`;
const ORDERS = `${PANEL_PREFIX}tiendanube_orders`;

const orders = {};
const emails = [];
const usedKeys = new Set();
let hooks = [{ id: 1, event: "order/paid", url: "https://viejo.ejemplo/api/webhooks/tiendanube" }];
let failBuyerMail = 0;

const mock = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const send = (s, o) => {
      res.writeHead(s, { "Content-Type": "application/json" });
      res.end(JSON.stringify(o ?? {}));
    };
    const body = raw ? JSON.parse(raw) : {};
    let m;
    if (req.url === "/token") return send(200, { access_token: "tok", user_id: STORE, scope: "read_orders" });
    if ((m = /^\/tn\/\d+\/webhooks(?:\/(\d+))?$/.exec(req.url))) {
      if (req.method === "GET") return send(200, hooks);
      if (req.method === "DELETE") {
        hooks = hooks.filter((h) => h.id !== Number(m[1]));
        return send(200);
      }
      hooks.push({ id: hooks.length + 10, ...body });
      return send(201);
    }
    if ((m = /^\/tn\/\d+\/orders\/(\d+)$/.exec(req.url))) return orders[m[1]] ? send(200, orders[m[1]]) : send(404);
    if (req.url === "/resend/emails") {
      const toBuyer = !String(body.subject).startsWith("[Profesores]");
      if (toBuyer && failBuyerMail > 0) {
        failBuyerMail -= 1;
        return send(500, { message: "caído" });
      }
      const key = req.headers["idempotency-key"];
      if (key && usedKeys.has(key)) return send(200, { id: "repetido" });
      if (key) usedKeys.add(key);
      emails.push({ ...body, key });
      return send(200, { id: `e${emails.length}` });
    }
    send(404);
  });
});

const base = `http://127.0.0.1:${PANEL}`;
let ok = 0;
let bad = 0;
const check = (name, cond, extra = "") => {
  cond ? (ok += 1) : (bad += 1);
  console.log(`${cond ? "OK   " : "FALLA"} ${name}${extra ? `   ${extra}` : ""}`);
};
const line = (name, quantity = 1, product_id = PRODUCT) => ({
  product_id,
  name: `PROFESORES ESPECIALISTAS CON I.A. (${name})`,
  variant_values: [name],
  quantity: String(quantity)
});
const setOrder = (id, products, extra = {}) => {
  orders[id] = { id, number: id - 9000, status: "open", payment_status: "paid", contact_email: `Compra${id}@Ejemplo.co`, contact_name: "María Pérez", products, ...extra };
};
const hook = async (event, id, { signed = true } = {}) => {
  const raw = JSON.stringify({ store_id: STORE, event, id });
  const signature = signed ? crypto.createHmac("sha256", SECRET).update(raw).digest("hex") : "abc";
  const r = await fetch(`${base}/api/webhooks/tiendanube`, { method: "POST", headers: { "Content-Type": "application/json", "x-linkedstore-hmac-sha256": signature }, body: raw });
  return r.status;
};
const post = async (url, body, headers = {}) => {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  return [r.status, await r.json().catch(() => ({}))];
};
const order = (id) => db.get(ORDERS, String(id));
const buyerMails = (id) => emails.filter((e) => e.to[0] === `compra${id}@ejemplo.co`);
const adminMails = (text) => emails.filter((e) => e.subject.startsWith("[Profesores]") && e.subject.includes(text));
const enter = async (code) => {
  const session_id = crypto.randomUUID();
  const [status, data] = await post(`http://127.0.0.1:${TUTOR}/api/access/validate`, { code, session_id });
  if (status === 200) await post(`http://127.0.0.1:${TUTOR}/api/access/end`, { code, session_id });
  return { status, error: data.error || "" };
};
const waitUp = async (url) => {
  for (let i = 0; i < 60; i += 1) {
    if (await fetch(url).then((r) => r.ok).catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`No arrancó ${url}`);
};

(async () => {
  await new Promise((r) => mock.listen(MOCK, r));
  const common = { ...process.env, FIRESTORE_PROJECT_ID: PROJECT, FIRESTORE_CREDENTIALS_PATH: CRED };
  delete common.RENDER;
  let log = "";
  const children = [
    spawn(process.execPath, ["server.js"], {
      cwd: path.join(__dirname, ".."),
      env: {
        ...common, PORT: String(PANEL), ADMIN_PASSCODE: ADMIN, CRON_SECRET: CRON,
        FIRESTORE_TUTOR_PREFIX: TUTOR_PREFIX, FIRESTORE_PANEL_PREFIX: PANEL_PREFIX,
        TIENDANUBE_APP_ID: "1", TIENDANUBE_APP_SECRET: SECRET, APP_URL: "https://panel.ejemplo",
        TIENDANUBE_API_BASE: `http://127.0.0.1:${MOCK}/tn`, TIENDANUBE_AUTH_URL: `http://127.0.0.1:${MOCK}/token`,
        RESEND_API_BASE: `http://127.0.0.1:${MOCK}/resend`, RESEND_API_KEY: "prueba", MAIL_FROM: "Prueba <prueba@ejemplo.co>",
        TIENDANUBE_CONTACT_EMAIL: "admin@ejemplo.co", MAIL_BCC: ""
      }
    })
  ];
  if (TUTOR_DIR) {
    children.push(spawn(process.execPath, ["server.js"], {
      cwd: TUTOR_DIR,
      env: { ...common, PORT: String(TUTOR), TUTOR_SUBJECT: "social_studies", TUTOR_NAME: "Profesora Laura", FIRESTORE_COLLECTION_PREFIX: TUTOR_PREFIX, ACCESS_STORE: "firestore", ACCESS_MAX_SESSIONS_PER_DAY: "20", OPENAI_API_BASE: `http://127.0.0.1:${MOCK}/nada` }
    }));
  }
  children.forEach((c) => [c.stdout, c.stderr].forEach((s) => s.on("data", (d) => (log += d))));

  try {
    await waitUp(`${base}/entrar`);
    if (TUTOR_DIR) await waitUp(`http://127.0.0.1:${TUTOR}/api/config`);

    let r = await fetch(`${base}/api/tiendanube/instalar?code=x`);
    check("instalar registra pagado, anulado y devuelto, y borra el aviso viejo", r.status === 200 && hooks.length === 3 && hooks.every((h) => h.url === "https://panel.ejemplo/api/webhooks/tiendanube"), hooks.map((h) => h.event).join(" "));

    // Compra normal
    setOrder(9001, [line("Laura - Ciencias Sociales"), line("Curso de robótica", 1, 111)]);
    check("aviso con firma falsa se rechaza", (await hook("order/paid", 9001, { signed: false })) === 401 && !(await order(9001)));
    check("compra normal", (await hook("order/paid", 9001)) === 200);
    let o = await order(9001);
    const laura = o.codes[0].code;
    let mail = buyerMails(9001)[0];
    check("un acceso de Laura y un correo con el enlace", o.codes.length === 1 && /^LAURA-/.test(laura) && buyerMails(9001).length === 1 && mail.html.includes(`?code=${laura}`) && o.status === "enviado");
    check("las respuestas del comprador llegan a un buzón real", mail.reply_to === "admin@ejemplo.co");
    if (TUTOR_DIR) check("Laura deja entrar con ese acceso", (await enter(laura)).status === 200);

    // Varios profesores y unidades
    setOrder(9002, [line("Miss Emily - Inglés y Francés"), line("Laura - Ciencias Sociales", 2), line("Julián - Física y Matemáticas")]);
    await hook("order/paid", 9002);
    o = await order(9002);
    check("varios profesores: 4 accesos en un solo correo", o.codes.map((c) => c.tutor).sort().join() === "EMILY,JULIAN,LAURA,LAURA" && buyerMails(9002).length === 1 && o.codes.every((c) => buyerMails(9002)[0].text.includes(c.code)));

    // Repetidos y simultáneos
    await hook("order/paid", 9002);
    check("aviso repetido: ni códigos ni correos nuevos", (await order(9002)).codes.length === 4 && buyerMails(9002).length === 1);
    setOrder(9003, [line("Mateo - Lectura Crítica y filosofía.")]);
    await Promise.all([1, 2, 3].map(() => hook("order/paid", 9003)));
    o = await order(9003);
    const mateos = (await db.queryEqual(CODES, { email_lower: "compra9003@ejemplo.co" }, 20)).length;
    check("tres avisos a la vez: un acceso y un correo", o.codes.length === 1 && mateos === 1 && buyerMails(9003).length === 1);

    // No pagados
    setOrder(9004, [line("Laura - Ciencias Sociales")], { payment_status: "pending" });
    setOrder(9005, [line("Laura - Ciencias Sociales")], { payment_status: undefined });
    setOrder(9006, [line("Laura - Ciencias Sociales")], { status: "cancelled" });
    await Promise.all([9004, 9005, 9006].map((id) => hook("order/paid", id)));
    check("pendiente, sin estado de pago o cancelado: no entregan nada", !(await order(9004)) && !(await order(9005)) && !(await order(9006)));

    // Correo caído
    setOrder(9007, [line("Felipe - Tecnología, Programación y Robótica.")]);
    failBuyerMail = 1;
    let st = await hook("order/paid", 9007);
    const felipe = (await order(9007)).codes[0].code;
    check("correo caído: pide reintento y avisa al administrador con el código", st === 500 && adminMails("No se pudo enviar").length === 1 && adminMails("No se pudo enviar")[0].text.includes(felipe));
    st = await hook("order/paid", 9007);
    check("al reintentar llega el mismo código", st === 200 && buyerMails(9007).length === 1 && buyerMails(9007)[0].text.includes(felipe));
    setOrder(9008, [line("Laura - Ciencias Sociales")], { contact_email: "" });
    await hook("order/paid", 9008);
    check("compra sin correo: avisa al administrador", adminMails("Venta sin correo").length === 1);
    setOrder(9009, [line("Profesor Desconocido")]);
    await hook("order/paid", 9009);
    check("profesor no reconocido: avisa al administrador", adminMails("sin profesor reconocido").length === 1 && !(await order(9009)));

    // Devolución
    check("anulación que la tienda no confirma: no toca nada", (await hook("order/cancelled", 9001)) === 200 && !(await order(9001)).reversed_at);
    orders[9001].payment_status = "refunded";
    await hook("order/voided", 9001);
    o = await order(9001);
    check("devolución: acceso desactivado y aviso al administrador", Boolean(o.reversed_at) && (await db.get(CODES, laura)).is_active === false && adminMails("Pedido anulado").length === 1);
    if (TUTOR_DIR) {
      const e = await enter(laura);
      check("Laura ya no deja entrar con el acceso devuelto", e.status === 403, e.error);
    }
    await hook("order/voided", 9001);
    await hook("order/paid", 9001);
    check("avisos repetidos tras la devolución no lo reviven ni duplican correos", (await db.get(CODES, laura)).is_active === false && adminMails("Pedido anulado").length === 1 && buyerMails(9001).length === 1);
    orders[9001].payment_status = "paid";
    await hook("order/paid", 9001);
    check("si la tienda lo confirma pagado otra vez, se reactiva", (await db.get(CODES, laura)).is_active === true && !(await order(9001)).reversed_at && buyerMails(9001).length === 1);

    // Vencimiento
    const cron = (body, secret = CRON) => post(`${base}/api/cron/vigencia`, body, { "X-Cron-Secret": secret });
    check("tarea de vencimientos sin clave se rechaza", (await cron({}, "mala"))[0] === 401);
    const inDays = (n) => new Date(Date.now() + n * 864e5);
    const setExpiry = (id, days) => db.commit([{ collection: ORDERS, id: String(id), set: { expires_at: inDays(days) }, merge: true }]);
    await setExpiry(9003, 3);
    await setExpiry(9007, -1);
    let [, sweep] = await cron({ dryRun: true });
    const n0 = emails.length;
    check("simulacro de vencimientos: cuenta 1 y no escribe a nadie", sweep.sent === 1 && emails.length === n0, JSON.stringify(sweep));
    [, sweep] = await cron({});
    mail = buyerMails(9003)[1];
    check("a 3 días de vencer: un aviso con botón para renovar a Mateo", sweep.sent === 1 && sweep.skipped >= 1 && mail?.html.includes("?variant=1645336263") && mail.subject.includes("termina pronto"), mail?.subject);
    [, sweep] = await cron({});
    check("el aviso de vencimiento sale una sola vez", sweep.sent === 0 && buyerMails(9003).length === 2);
    if (TUTOR_DIR) {
      await db.commit([{ collection: CODES, id: laura, set: { expires_at: inDays(-1) }, merge: true }]);
      const e = await enter(laura);
      check("acceso vencido: Laura no deja entrar", e.status === 403, e.error);
    }

    // Lo que ya existía sigue igual
    const [cs, created] = await post(`${base}/api/admin/accesses`, { tutor: "LAURA|Profesora Laura|https://x", name: "Ana", grade: "9", email: "ana@ejemplo.co", duration: "30 días", order: "manual" }, { "X-Admin-Passcode": ADMIN });
    check("crear un acceso a mano sigue funcionando", cs === 201 && /^LAURA-/.test(created.access?.code || ""));
    await post(`${base}/api/recuperar`, { email: "Compra9002@ejemplo.co" });
    check("recuperar acceso sigue funcionando", buyerMails(9002).length === 2);
  } catch (error) {
    bad += 1;
    console.error("ERROR", error, log.slice(-1500));
  } finally {
    children.forEach((c) => c.kill());
    mock.close();
    let left = 0;
    for (const collection of [CODES, `${TUTOR_PREFIX}access_sessions`, `${TUTOR_PREFIX}access_usage`, `${TUTOR_PREFIX}usage_log`, ORDERS, `${PANEL_PREFIX}integrations`]) {
      const rows = await db.queryEqual(collection, {}, 300);
      await Promise.all(rows.map((row) => db.delete(collection, row.id)));
      left += (await db.queryEqual(collection, {}, 5)).length;
    }
    console.log(`\n${ok} bien, ${bad} fallas. Datos de prueba sin borrar: ${left}`);
    process.exit(bad || left ? 1 : 0);
  }
})();
