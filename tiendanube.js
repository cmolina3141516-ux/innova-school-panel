// Venta automática de los profesores IA por Tiendanube.
//
// 1. Carlos instala la app propia del panel en la tienda (partners.tiendanube.com). Tiendanube redirige a
//    /api/tiendanube/instalar con un código; el servidor lo cambia por el token de la tienda, lo guarda en
//    la base de datos (panel_integrations, solo el servidor lo lee) y registra el aviso «pedido pagado».
// 2. Por cada pedido pagado, Tiendanube llama a /api/webhooks/tiendanube (firmado con HMAC-SHA256 del cuerpo).
//    El servidor confirma el pedido con la API de Tiendanube, crea un código por profesor y por unidad
//    (variante «Profesor» del producto) y envía un correo con Resend con un enlace directo a cada profesor.
// 3. Cada pedido se procesa una sola vez (tabla tiendanube_orders): si Tiendanube reenvía el aviso, se
//    reutilizan los mismos códigos y el correo solo se reenvía si no salió.
//
// 4. Si el pedido se anula o se devuelve (order/cancelled, order/voided), sus códigos se desactivan y se avisa al
//    administrador. Cinco días antes de vencer, el comprador recibe un aviso para renovar (handleExpirySweep).
//    Es el mismo esquema de compra de la plataforma Saber 11, sin compartir nada con ella.
//
// Variables: TIENDANUBE_APP_ID, TIENDANUBE_APP_SECRET, APP_URL, RESEND_API_KEY, MAIL_FROM.
// Opcionales: TIENDANUBE_CONTACT_EMAIL (correo de contacto de la app, va en el User-Agent), TIENDANUBE_PRODUCT_IDS (por defecto el producto de los profesores), TIENDANUBE_ACCESS_DAYS (30),
// ADMIN_NOTIFY_EMAIL (a quién se le avisa si una venta necesita atención; por defecto, el correo de contacto),
// MAIL_BCC (copia oculta de cada correo), MAIL_REPLY_TO, TIENDANUBE_API_BASE y RESEND_API_BASE (solo pruebas).

const crypto = require("crypto");

const TN_API = String(process.env.TIENDANUBE_API_BASE || "https://api.tiendanube.com/v1").replace(/\/+$/, "");
const TN_AUTH_URL = process.env.TIENDANUBE_AUTH_URL || "https://www.tiendanube.com/apps/authorize/token";
const RESEND_API = String(process.env.RESEND_API_BASE || "https://api.resend.com").replace(/\/+$/, "");
// Tiendanube pide identificar cada consulta con el nombre de la app y el correo de contacto registrado.
const USER_AGENT = `Profesores IA - Nova School (${process.env.TIENDANUBE_CONTACT_EMAIL || "https://panel-profesores-605963376380.us-central1.run.app"})`;
// «PROFESORES ESPECIALISTAS CON I.A. (1 mes de acompañamiento full)» en virtualplanet3.mitiendanube.com.
const PRODUCT_IDS = String(process.env.TIENDANUBE_PRODUCT_IDS || "357172769")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);
const ACCESS_DAYS = Number(process.env.TIENDANUBE_ACCESS_DAYS || 30);
const MAX_CODES_PER_ORDER = 30;
// Eventos que el panel necesita de la tienda.
const WEBHOOK_EVENTS = ["order/paid", "order/cancelled", "order/voided"];
// Cómo prepararse y qué incluye el acceso. Si cambian los límites de los profesores (ACCESS_LIMITS y ENERGY_COST
// en tutor-fisica/server.js), cambiar también este texto y el de index.html.
const STUDY_TIPS = {
  title: "Para que cada sesión rinda",
  steps: [
    "Antes: lee el tema, reúne tus apuntes y fuentes, intenta un ejercicio y anota en qué punto te quedaste.",
    "Durante: muéstrale a tu profesor lo que hiciste y trabajen una idea a la vez.",
    "Después: explica lo aprendido con tus palabras y resuelve otro ejercicio sin ayuda."
  ],
  limits:
    "Cada sesión dura hasta 45 minutos, como una clase, y hay 30 mensajes al día por profesor. Una foto o un documento equivale a 4 mensajes, y una imagen creada por el profesor, a 9."
};
const EXPIRY_NOTICE_DAYS = 5;
const REQUEST_TIMEOUT_MS = 10_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const STORE_URL = "https://virtualplanet3.mitiendanube.com/productos/profesores-especialistas-con-i-a-er4s7/";
// Variante de cada profesor en la tienda (las mismas de app.js): «Renovar» abre con ese profesor escogido.
const STORE_VARIANTS = {
  JULIAN: "1645336260",
  ANDRES: "1645336261",
  FELIPE: "1645336262",
  MATEO: "1645336263",
  EMILY: "1645336264",
  LAURA: "1645336265"
};
const WHATSAPP_URL = "https://wa.me/573013364867";

// Nombre en la variante → profesor. El valor de la variante empieza por el nombre («Julián - Física…»).
// Dirección de cada profesor (Cloud Run, proyecto de Nova School). Se puede cambiar sin tocar el código con
// TUTOR_URL_<CLAVE>, por ejemplo TUTOR_URL_JULIAN, si más adelante se usa un dominio propio.
function tutorUrl(key, fallback) {
  return String(process.env[`TUTOR_URL_${key}`] || fallback).trim().replace(/\/+$/, "");
}

const TUTORS = {
  JULIAN: { match: "julian", name: "Profesor Julián", subject: "Física y Matemáticas", url: tutorUrl("JULIAN", "https://tutor-julian-605963376380.us-central1.run.app") },
  ANDRES: { match: "andres", name: "Profesor Andrés", subject: "Ciencias Naturales y Química", url: tutorUrl("ANDRES", "https://tutor-andres-605963376380.us-central1.run.app") },
  FELIPE: { match: "felipe", name: "Profesor Felipe", subject: "Tecnología, Programación y Robótica", url: tutorUrl("FELIPE", "https://tutor-felipe-605963376380.us-central1.run.app") },
  MATEO: { match: "mateo", name: "Profesor Mateo", subject: "Lectura Crítica y Filosofía", url: tutorUrl("MATEO", "https://tutor-mateo-605963376380.us-central1.run.app") },
  EMILY: { match: "emily", name: "Miss Emily", subject: "Inglés y Francés", url: tutorUrl("EMILY", "https://tutor-emily-605963376380.us-central1.run.app") },
  LAURA: { match: "laura", name: "Profesora Laura", subject: "Ciencias Sociales", url: tutorUrl("LAURA", "https://tutor-laura-605963376380.us-central1.run.app") },
  ESTEBAN: { match: "esteban", name: "Profesor Esteban", subject: "Matemáticas", url: tutorUrl("ESTEBAN", "https://tutor-matematicas.onrender.com") }
};

function createTiendanube({ store, isDatabaseConfigured }) {
  // ---------------------------------------------------------------------------------------------
  // Firma de Tiendanube: HMAC-SHA256 (hex) del cuerpo crudo con el secreto de la app.
  function isValidSignature(rawBody, signature) {
    const secret = process.env.TIENDANUBE_APP_SECRET;
    if (!secret || !rawBody || !signature) {
      return false;
    }
    const expected = Buffer.from(crypto.createHmac("sha256", secret).update(rawBody).digest("hex"));
    const received = Buffer.from(String(signature).trim().toLowerCase());
    return expected.length === received.length && crypto.timingSafeEqual(expected, received);
  }

  async function getIntegration() {
    return store.integrations.get("tiendanube");
  }

  async function fetchOrder(storeId, orderId) {
    const integration = await getIntegration();
    if (!integration || String(integration.storeId) !== String(storeId)) {
      throw new Error(`Tienda ${storeId} sin conectar: instala la app del panel en Tiendanube.`);
    }
    const response = await fetch(`${TN_API}/${encodeURIComponent(storeId)}/orders/${encodeURIComponent(orderId)}`, {
      headers: { Authentication: `bearer ${integration.accessToken}`, "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    if (!response.ok) {
      throw new Error(`Tiendanube respondió ${response.status} al consultar el pedido ${orderId}.`);
    }
    return response.json();
  }

  // ---------------------------------------------------------------------------------------------
  // Qué profesores trae el pedido: una entrada por unidad (cantidad 2 de Julián = 2 códigos de Julián).
  function tutorUnits(order) {
    const units = [];
    const unknown = [];
    let purchased = 0;
    for (const line of order.products || []) {
      if (!PRODUCT_IDS.includes(String(line.product_id ?? ""))) {
        continue;
      }
      const quantity = Math.max(0, Math.floor(Number(line.quantity) || 0));
      const key = tutorKeyFromLine(line);
      if (!key) {
        unknown.push(String(line.name || line.variant_id || "producto sin nombre"));
        continue;
      }
      purchased += quantity;
      for (let i = 0; i < quantity && units.length < MAX_CODES_PER_ORDER; i += 1) {
        units.push(key);
      }
    }
    return { units, unknown, purchased };
  }

  function tutorKeyFromLine(line) {
    const candidates = [
      ...(Array.isArray(line.variant_values) ? line.variant_values : []),
      line.name
    ].map((value) => normalizeText(value));
    for (const text of candidates) {
      for (const [key, tutor] of Object.entries(TUTORS)) {
        if (new RegExp(`\\b${tutor.match}\\b`).test(text)) {
          return key;
        }
      }
    }
    return "";
  }

  // Pedido anulado o devuelto: sus códigos dejan de servir.
  const isOrderReversed = (order) =>
    order.status === "cancelled" || order.payment_status === "refunded" || order.payment_status === "voided";

  const buyerOf = (order) => ({
    email: String(order.contact_email || order.customer?.email || "").trim().toLowerCase(),
    name: String(order.contact_name || order.customer?.name || "").trim()
  });

  // ---------------------------------------------------------------------------------------------
  // Avisos de pedidos: pagado, anulado o devuelto. Devuelve { status, body }.
  async function handleOrderWebhook(rawBody, signature) {
    if (!isDatabaseConfigured()) {
      return { status: 500, body: { error: "Base de datos no configurada" } };
    }
    if (!isValidSignature(rawBody, signature)) {
      return { status: 401, body: { error: "Firma inválida" } };
    }

    let payload;
    try {
      payload = JSON.parse(rawBody.toString("utf8"));
    } catch (_error) {
      return { status: 400, body: { error: "JSON inválido" } };
    }
    const { event, id: orderId, store_id: storeId } = payload || {};
    if (!orderId) {
      return { status: 200, body: { ignored: true } };
    }
    const orderKey = String(orderId);
    if (event === "order/cancelled" || event === "order/voided") {
      return handleReversal(String(storeId ?? ""), orderKey, event);
    }
    if (event !== "order/paid") {
      return { status: 200, body: { ignored: true } };
    }

    let record = await getOrderRecord(orderKey);
    if (record?.reversed_at) {
      // Se había anulado. Un aviso viejo repetido no lo revive; solo si la tienda dice que hoy está pagado.
      const order = await fetchOrder(String(storeId ?? ""), orderKey);
      if (order.payment_status !== "paid" || isOrderReversed(order)) {
        return { status: 200, body: { ignored: true } };
      }
      await setCodesActive(record, true);
      const status = record.emailed_at ? "enviado" : "pendiente";
      await patchOrder(orderKey, { reversed_at: null, reversed_reason: null, status });
      record = { ...record, reversed_at: null, status };
    }
    if (!record) {
      // El cuerpo del aviso solo trae el id: el pedido se confirma con la API de Tiendanube.
      const order = await fetchOrder(String(storeId ?? ""), orderKey);
      if (order.payment_status !== "paid" || isOrderReversed(order)) {
        return { status: 200, body: { ignored: true } };
      }
      const { units, unknown, purchased } = tutorUnits(order);
      const buyer = buyerOf(order);
      const label = `pedido ${order.number ?? orderKey}`;
      if (unknown.length) {
        console.error(`[tiendanube] Pedido ${orderKey}: no se reconoció el profesor en ${unknown.join(" | ")}.`);
        await notifyAdmin(`Venta sin profesor reconocido · ${label}`, [
          `El ${label} (${buyer.email || "sin correo"}) está pagado, pero no se reconoció el profesor en: ${unknown.join(" | ")}.`,
          "Revisa las opciones de «Profesor» del producto en Tiendanube y crea a mano el código que falta."
        ], `nova-unknown-${orderKey}`);
      }
      if (!units.length) {
        return { status: 200, body: { ignored: true } };
      }
      if (purchased > units.length) {
        await notifyAdmin(`Pedido con ${purchased} accesos · solo se crearon ${units.length}`, [
          `El ${label} (${buyer.email || "sin correo"}) compró ${purchased} accesos; el panel crea máximo ${MAX_CODES_PER_ORDER} por pedido.`,
          `Crea a mano los ${purchased - units.length} que faltan y envíaselos al comprador.`
        ], `nova-overcap-${orderKey}`);
      }

      const expiresAt = new Date(Date.now() + ACCESS_DAYS * 24 * 60 * 60 * 1000).toISOString();
      const codes = units.map((key) => ({ code: buildAccessCode(key), tutor: key }));
      // Se reserva el pedido con sus códigos antes de crearlos: si Tiendanube reenvía el aviso
      // (o llegan dos a la vez), solo uno gana y el otro reutiliza estos mismos códigos.
      const claimed = await claimOrder({
        order_id: orderKey,
        store_id: String(storeId ?? ""),
        order_number: order.number != null ? String(order.number) : null,
        buyer_email: buyer.email || null,
        buyer_name: buyer.name || null,
        codes,
        expires_at: expiresAt,
        expiry_notice: "pendiente",
        status: unknown.length ? "revisar" : "pendiente"
      });
      record = claimed || (await getOrderRecord(orderKey));
      if (!record) {
        throw new Error(`No se pudo reservar el pedido ${orderKey}.`);
      }
    }

    await ensureAccessCodes(record);

    if (!record.emailed_at) {
      const label = `pedido ${record.order_number || orderKey}`;
      const cantSend = !record.buyer_email
        ? "El pedido no trae el correo del comprador."
        : !isMailConfigured()
          ? "El correo del panel no está configurado (RESEND_API_KEY o MAIL_FROM)."
          : "";
      if (cantSend) {
        console.error(`[tiendanube] Pedido ${orderKey}: los códigos quedaron en el panel sin enviar. ${cantSend}`);
        await patchOrder(orderKey, { email_error: cantSend });
        await notifyAdmin(`Venta sin correo al comprador · ${label}`, [
          `${cantSend} ${record.buyer_name || "El comprador"} pagó y no ha recibido su acceso.`,
          ...codeLines(record),
          "Envíaselo tú por WhatsApp o correo cuanto antes."
        ], `nova-nomail-${orderKey}`);
        return { status: 200, body: { success: true, emailed: false } };
      }
      // Solo un aviso envía el correo: se reserva el envío antes de mandarlo.
      if (!(await claimEmail(record))) {
        return { status: 200, body: { success: true } };
      }
      try {
        await sendCodesEmail(record);
        await patchOrder(orderKey, { emailed_at: new Date().toISOString(), email_error: null, status: "enviado" });
      } catch (error) {
        const message = String(error?.message || error).slice(0, 300);
        console.error(`[tiendanube] No se pudo enviar el correo del pedido ${orderKey}: ${message}`);
        await patchOrder(orderKey, { email_error: message, status: "pendiente" });
        await notifyAdmin(`No se pudo enviar el acceso · ${label}`, [
          `El correo para ${record.buyer_name || "el comprador"} (${record.buyer_email}) falló: ${message}`,
          ...codeLines(record),
          "Tiendanube volverá a intentarlo solo. Si el correo del comprador está mal escrito, envíaselo tú."
        ], `nova-mailfail-${orderKey}`);
        // Error para que Tiendanube vuelva a intentar más tarde.
        return { status: 500, body: { error: "No se pudo enviar el correo" } };
      }
    }

    // Los códigos nunca se devuelven en esta respuesta.
    return { status: 200, body: { success: true } };
  }

  // Pedido anulado o devuelto: los códigos se desactivan (los profesores los rechazan desde el siguiente mensaje).
  async function handleReversal(storeId, orderKey, event) {
    const order = await fetchOrder(storeId, orderKey);
    if (!isOrderReversed(order)) {
      return { status: 200, body: { ignored: true } };
    }
    const record = await getOrderRecord(orderKey);
    if (!record || record.reversed_at) {
      return { status: 200, body: { success: true } };
    }
    const reason = `${event} (estado ${order.status || "?"}, pago ${order.payment_status || "?"})`;
    // Primero se marca el pedido: así un aviso de pago en camino ya no envía el correo.
    await patchOrder(orderKey, { reversed_at: new Date().toISOString(), reversed_reason: reason, status: "anulado" });
    try {
      await setCodesActive(record, false);
    } catch (error) {
      // Se desmarca para que el reintento de Tiendanube vuelva a desactivarlos.
      await patchOrder(orderKey, { reversed_at: null, reversed_reason: null, status: record.status });
      throw error;
    }
    console.warn(`[tiendanube] Pedido ${orderKey} anulado: ${(record.codes || []).length} códigos desactivados.`);
    await notifyAdmin(`Pedido anulado · pedido ${record.order_number || orderKey}`, [
      `Tiendanube avisó que el pedido ${record.order_number || orderKey} (${record.buyer_email || "sin correo"}) se anuló o se devolvió.`,
      "Sus accesos quedaron desactivados:",
      ...codeLines(record),
      "Si fue un error, puedes volver a activarlos en el administrador."
    ], `nova-revoke-${orderKey}-${event.replace("/", "-")}`);
    return { status: 200, body: { success: true } };
  }

  async function setCodesActive(record, active) {
    for (const { code } of record.codes || []) {
      await store.codes.setActive(code, active);
    }
  }

  const codeLines = (record) =>
    (record.codes || []).map(({ code, tutor }) => `• ${TUTORS[tutor]?.name || tutor}: ${code}`);

  // Aviso interno al administrador. Nunca rompe la venta: si el correo falla, queda en el registro.
  async function notifyAdmin(subject, paragraphs, idempotencyKey) {
    const to = String(process.env.ADMIN_NOTIFY_EMAIL || process.env.TIENDANUBE_CONTACT_EMAIL || "").trim();
    if (!to || !isMailConfigured()) {
      console.error(`[aviso sin enviar] ${subject}`);
      return;
    }
    try {
      await sendMail({ to, subject: `[Profesores] ${subject}`, idempotencyKey, ...renderNotice(["Hola, Carlos:", ...paragraphs]) });
    } catch (error) {
      console.error(`[aviso sin enviar] ${subject}: ${String(error?.message || error).slice(0, 200)}`);
    }
  }

  function renderNotice(paragraphs, button) {
    const lines = button ? [...paragraphs, `${button.label}: ${button.url}`] : paragraphs;
    const text = [...lines, "Virtual Planet"].join("\n\n");
    const html = `<div style="font-family:Arial,sans-serif;max-width:540px;margin:auto;color:#1e293b">
  ${paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("\n  ")}
  ${button ? `<p style="margin:22px 0"><a href="${escapeHtml(button.url)}" style="background:#1d4e89;color:#ffffff;padding:12px 24px;border-radius:999px;text-decoration:none;font-weight:bold">${escapeHtml(button.label)}</a></p>` : ""}
  <p style="font-size:13px;color:#475569">Virtual Planet</p>
</div>`;
    return { html, text };
  }

  // Tarea diaria: avisa al comprador cinco días antes de que venzan sus profesores. Cada pedido se avisa una vez.
  // Con dryRun solo cuenta a cuántos les escribiría.
  async function handleExpirySweep({ dryRun = false } = {}) {
    if (!isDatabaseConfigured() || (!dryRun && !isMailConfigured())) {
      return { status: 500, body: { error: "Falta configurar la base de datos o el correo" } };
    }
    const now = Date.now();
    const result = { checked: 0, sent: 0, skipped: 0, failed: 0, dryRun };
    for (const record of await store.orders.listExpiryPending()) {
      result.checked += 1;
      const left = new Date(record.expires_at).getTime() - now;
      if (record.reversed_at) {
        continue; // si se reactiva, todavía puede recibir el aviso
      }
      if (left <= 0 || !record.buyer_email) {
        result.skipped += 1;
        if (!dryRun) {
          await patchOrder(record.order_id, { expiry_notice: "omitido" });
        }
        continue;
      }
      if (left > EXPIRY_NOTICE_DAYS * DAY_MS) {
        continue;
      }
      if (dryRun) {
        result.sent += 1;
        continue;
      }
      try {
        await sendExpiryEmail(record);
        await patchOrder(record.order_id, { expiry_notice: "enviado" });
        result.sent += 1;
      } catch (error) {
        console.error(`[vigencia] No se pudo avisar el pedido ${record.order_id}: ${String(error?.message || error).slice(0, 200)}`);
        result.failed += 1;
      }
    }
    return { status: 200, body: result };
  }

  async function sendExpiryEmail(record) {
    const keys = [...new Set((record.codes || []).map(({ tutor }) => tutor))];
    const names = keys.map((key) => TUTORS[key]?.name || key);
    const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} y ${names[names.length - 1]}` : names[0];
    const firstName = String(record.buyer_name || "").split(/\s+/)[0];
    const variant = keys.length === 1 ? STORE_VARIANTS[keys[0]] : "";
    await sendMail({
      to: record.buyer_email,
      subject: `Tu acceso a ${names.length > 1 ? "tus profesores" : list} termina pronto · Nova School`,
      idempotencyKey: `nova-vence-${record.order_id}`,
      ...renderNotice(
        [
          firstName ? `Hola, ${firstName}:` : "Hola:",
          `El acceso a ${list} de Nova School termina el ${formatDate(record.expires_at)}.`,
          "Si el estudiante quiere seguir aprendiendo, puedes comprar un mes más. Te llegará un acceso nuevo a este correo.",
          `Si tienes alguna pregunta, escríbenos por WhatsApp: ${WHATSAPP_URL}`
        ],
        { label: "Renovar por un mes más", url: variant ? `${STORE_URL}?variant=${variant}` : STORE_URL }
      )
    });
  }

  async function getOrderRecord(orderId) {
    return store.orders.get(orderId);
  }

  // Inserta el pedido; si ya existe (otro aviso ganó), devuelve null.
  async function claimOrder(row) {
    return store.orders.create(row);
  }

  // Pasa el pedido a «enviando» solo si nadie más lo está enviando. Si un envío anterior quedó a medias
  // (el servidor se reinició), se retoma después de 5 minutos.
  async function claimEmail(record) {
    return store.orders.claimEmail(record);
  }

  async function patchOrder(orderId, values) {
    await store.orders.patch(orderId, values);
  }

  // Crea en access_codes los códigos del pedido (los que ya existan se dejan como están).
  async function ensureAccessCodes(record) {
    const codes = Array.isArray(record.codes) ? record.codes : [];
    if (!codes.length) {
      return;
    }
    const label = record.order_number ? `Tiendanube pedido #${record.order_number}` : `Tiendanube pedido ${record.order_id}`;
    await store.codes.ensure(
      codes.map(({ code, tutor }) => ({
        code,
        tutor_prefix: tutor,
        student_name: null,
        email: record.buyer_email || null,
        grade: null,
        expires_at: record.expires_at,
        is_active: true,
        notes: label
      }))
    );
  }

  // ---------------------------------------------------------------------------------------------
  // Correo con Resend.
  function isMailConfigured() {
    return Boolean(process.env.RESEND_API_KEY && process.env.MAIL_FROM);
  }

  // idempotencyKey: Resend no envía dos veces el mismo correo aunque se repita la solicitud.
  async function sendMail({ to, subject, html, text, idempotencyKey }) {
    const body = { from: process.env.MAIL_FROM, to: [to], subject, html, text };
    if (process.env.MAIL_BCC) {
      body.bcc = String(process.env.MAIL_BCC).split(",").map((s) => s.trim()).filter(Boolean);
    }
    // Las respuestas de los compradores llegan a un buzón que sí se lee.
    const replyTo = process.env.MAIL_REPLY_TO || process.env.TIENDANUBE_CONTACT_EMAIL;
    if (replyTo) {
      body.reply_to = replyTo;
    }
    const response = await fetch(`${RESEND_API}/emails`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey.slice(0, 256) } : {})
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    if (!response.ok) {
      throw new Error(`Resend respondió ${response.status}: ${await response.text()}`);
    }
  }

  // Correo con los accesos: una tarjeta por profesor con el código, el botón para entrar y un botón para
  // reenviárselo al estudiante por WhatsApp (el comprador suele ser el padre, en otro dispositivo).
  function renderAccessEmail({ hello, intro, items, notes }) {
    const cards = items.map(({ code, tutor, expiresAt }) => {
      const info = TUTORS[tutor] || { name: tutor, subject: "", url: "" };
      const link = `${info.url}/?code=${encodeURIComponent(code)}`;
      const until = expiresAt ? formatDate(expiresAt) : "";
      const share = [
        `Hola. Este es tu acceso a ${info.name} (${info.subject}) de Nova School${until ? `, válido hasta el ${until}` : ""}.`,
        `Entra aquí: ${link}`,
        "Ábrelo en tu celular o computador: quedará guardado para la próxima vez.",
        "Antes de entrar, ten a la mano tu cuaderno y la pregunta que quieres resolver."
      ].join("\n");
      return { ...info, code, link, until, whatsapp: `https://wa.me/?text=${encodeURIComponent(share)}` };
    });

    const text = [
      hello,
      "",
      intro,
      "",
      ...cards.flatMap((card) => [
        `${card.name} (${card.subject})`,
        `  Código: ${card.code}`,
        ...(card.until ? [`  Vigente hasta: ${card.until}`] : []),
        `  Entrar: ${card.link}`,
        `  Enviar al estudiante por WhatsApp: ${card.whatsapp}`,
        ""
      ]),
      STUDY_TIPS.title,
      ...STUDY_TIPS.steps.map((step) => `- ${step}`),
      STUDY_TIPS.limits,
      "",
      ...notes,
      "",
      "Virtual Planet"
    ].join("\n");

    const cardHtml = (card) => `
  <div style="border:1px solid #dbe3ee;border-radius:14px;padding:16px;margin:14px 0">
    <p style="margin:0;font-size:12px;letter-spacing:1px;color:#1d4e89;text-transform:uppercase">${escapeHtml(card.subject)}</p>
    <p style="margin:4px 0 10px;font-size:18px;font-weight:bold;color:#0f172a">${escapeHtml(card.name)}</p>
    <p style="margin:0 0 6px"><span style="display:inline-block;padding:8px 14px;border-radius:10px;background:#eef2ff;color:#1e3a8a;font-size:18px;font-weight:bold;letter-spacing:1px;font-family:Consolas,monospace">${escapeHtml(card.code)}</span></p>
    ${card.until ? `<p style="margin:0 0 12px;font-size:13px;color:#475569">Vigente hasta el ${escapeHtml(card.until)}</p>` : '<p style="margin:0 0 6px"></p>'}
    <a href="${escapeHtml(card.link)}" style="display:inline-block;background:#1d4e89;color:#ffffff;padding:10px 20px;border-radius:999px;text-decoration:none;font-weight:bold;margin:0 8px 8px 0">Entrar con ${escapeHtml(card.name)}</a>
    <a href="${escapeHtml(card.whatsapp)}" style="display:inline-block;background:#25d366;color:#ffffff;padding:10px 20px;border-radius:999px;text-decoration:none;font-weight:bold;margin:0 0 8px 0">Enviar al estudiante por WhatsApp</a>
  </div>`;
    const html = `<div style="font-family:Arial,sans-serif;max-width:540px;margin:auto;color:#1e293b">
  <p>${escapeHtml(hello)}</p>
  <p>${escapeHtml(intro)}</p>
  ${cards.map(cardHtml).join("")}
  <div style="border-left:3px solid #efb64a;padding:2px 0 2px 16px;margin:22px 0">
    <p style="margin:0 0 6px;font-weight:bold;color:#0f172a">${escapeHtml(STUDY_TIPS.title)}</p>
    ${STUDY_TIPS.steps.map((step) => `<p style="margin:0 0 4px;font-size:14px">${escapeHtml(step)}</p>`).join("\n    ")}
    <p style="margin:10px 0 0;font-size:13px;color:#475569">${escapeHtml(STUDY_TIPS.limits)}</p>
  </div>
  ${notes.map((note) => `<p style="font-size:13px;color:#475569">${escapeHtml(note)}</p>`).join("\n  ")}
  <p style="font-size:13px;color:#475569">Virtual Planet</p>
</div>`;
    return { html, text };
  }

  function recoveryUrl() {
    const appUrl = String(process.env.APP_URL || "https://panel-profesores-605963376380.us-central1.run.app").replace(/\/+$/, "");
    return `${appUrl}/entrar`;
  }

  async function sendCodesEmail(record) {
    const codes = record.codes || [];
    const firstName = String(record.buyer_name || "").split(/\s+/)[0];
    const hello = firstName ? `Hola, ${firstName}:` : "Hola:";
    const many = codes.length > 1;
    const until = formatDate(record.expires_at);
    const orderLabel = record.order_number ? ` #${record.order_number}` : "";
    const subject = (record.test ? "[Prueba] " : "") + (many
      ? `Tus ${codes.length} accesos a los profesores con I.A. · Nova School`
      : `Tu acceso a ${TUTORS[codes[0].tutor]?.name || "tu profesor"} con I.A. · Nova School`);
    const intro = `Gracias por tu compra${orderLabel}. ${many ? "Estos son tus accesos" : "Este es tu acceso"} a los profesores con inteligencia artificial de Nova School by Virtual Planet, válido${many ? "s" : ""} hasta el ${until}.`;
    const notes = [
      ...(record.test ? ["ESTE ES UN CORREO DE PRUEBA enviado desde el panel: los códigos son de muestra y no permiten entrar."] : []),
      "Si el estudiante usa otro celular o computador, tócale «Enviar al estudiante por WhatsApp» y elige su contacto. Al abrir el enlace en su dispositivo, el acceso queda guardado y la próxima vez entra directo.",
      "Cada código es para un solo estudiante y funciona en una sesión a la vez.",
      `¿Perdieron el enlace? Recupéralo cuando quieras con este correo en ${recoveryUrl()}`,
      `Si tienes algún problema, escríbenos por WhatsApp: ${WHATSAPP_URL}`
    ];
    const { html, text } = renderAccessEmail({ hello, intro, items: codes, notes });
    await sendMail({
      to: record.buyer_email,
      subject,
      html,
      text,
      idempotencyKey: record.test ? undefined : `nova-codes-${record.order_id}`
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Recuperar el acceso: /entrar. Se escribe un correo y, si tiene profesores vigentes, se le envían
  // a ESE correo (nunca se muestran en pantalla ni se dice si el correo existe).
  const recoveryByIp = new Map();
  const recoveryByEmail = new Map();
  const recoveryGlobal = [];
  const RECOVERY_WINDOW_MS = 15 * 60 * 1000;
  const RECOVERY_OK = "Si ese correo tiene profesores vigentes, en unos minutos le llegará un mensaje con sus enlaces de entrada. Revisa también la carpeta de spam.";

  function underLimit(map, key, max, windowMs, now) {
    const list = (map.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length >= max) {
      map.set(key, list);
      return false;
    }
    list.push(now);
    map.set(key, list);
    return true;
  }

  async function handleRecovery(rawEmail, ip) {
    const email = String(rawEmail || "").trim().toLowerCase();
    if (!/^[^\s@*%,;()]+@[^\s@*%,;()]+\.[^\s@*%,;()]+$/.test(email) || email.length > 120) {
      return { status: 400, body: { error: "Escribe un correo válido." } };
    }
    const now = Date.now();
    while (recoveryGlobal.length && now - recoveryGlobal[0] > 60 * 60 * 1000) {
      recoveryGlobal.shift();
    }
    if (!underLimit(recoveryByIp, ip || "?", 5, RECOVERY_WINDOW_MS, now) || recoveryGlobal.length >= 200) {
      return { status: 429, body: { error: "Hiciste muchas solicitudes seguidas. Espera unos minutos e intenta de nuevo." } };
    }
    recoveryGlobal.push(now);
    // Por correo: máximo 3 envíos por hora (si se pasa, se responde igual pero no se envía).
    if (!underLimit(recoveryByEmail, email, 3, 60 * 60 * 1000, now)) {
      return { status: 200, body: { message: RECOVERY_OK } };
    }
    if (!isDatabaseConfigured() || !isMailConfigured()) {
      console.error("[recuperar] Falta configurar la base de datos o el correo.");
      return { status: 503, body: { error: "La recuperación no está disponible en este momento. Escríbenos por WhatsApp." } };
    }

    // ilike para encontrar correos guardados con mayúsculas; luego se exige coincidencia EXACTA
    // (en ilike «_» es comodín y podría traer códigos de otro correo).
    const rows = await store.codes.findActiveByEmail(email);
    const valid = (Array.isArray(rows) ? rows : []).filter(
      (row) =>
        String(row.email || "").trim().toLowerCase() === email &&
        TUTORS[String(row.tutor_prefix || "").toUpperCase()] &&
        (!row.expires_at || new Date(row.expires_at).getTime() > now)
    );
    if (!valid.length) {
      console.log("[recuperar] Solicitud sin profesores vigentes.");
      return { status: 200, body: { message: RECOVERY_OK } };
    }

    const items = valid.map((row) => ({ code: row.code, tutor: String(row.tutor_prefix).toUpperCase(), expiresAt: row.expires_at }));
    const many = items.length > 1;
    const { html, text } = renderAccessEmail({
      hello: "Hola:",
      intro: `Pediste recuperar tus accesos de Nova School. ${many ? `Estos son tus ${items.length} profesores vigentes` : "Este es tu profesor vigente"}.`,
      items,
      notes: [
        "Toca «Entrar» desde el dispositivo del estudiante, o «Enviar al estudiante por WhatsApp» para pasárselo. Al abrirlo, el acceso queda guardado en ese dispositivo.",
        "Si no pediste este correo, puedes ignorarlo.",
        `Si tienes algún problema, escríbenos por WhatsApp: ${WHATSAPP_URL}`
      ]
    });
    try {
      await sendMail({
        to: email,
        subject: many ? `Tus ${items.length} profesores de Nova School` : `Tu acceso a ${TUTORS[items[0].tutor].name} · Nova School`,
        html,
        text
      });
      console.log(`[recuperar] Enviados ${items.length} accesos.`);
    } catch (error) {
      console.error(`[recuperar] No se pudo enviar el correo: ${String(error?.message || error).slice(0, 200)}`);
      return { status: 502, body: { error: "No pudimos enviar el correo en este momento. Intenta de nuevo en unos minutos." } };
    }
    return { status: 200, body: { message: RECOVERY_OK } };
  }

  // ---------------------------------------------------------------------------------------------
  // Instalación de la app en la tienda (redirección de Tiendanube).
  async function handleInstall(code) {
    const appId = process.env.TIENDANUBE_APP_ID;
    const secret = process.env.TIENDANUBE_APP_SECRET;
    const appUrl = String(process.env.APP_URL || "").replace(/\/+$/, "");
    if (!isDatabaseConfigured() || !appId || !secret || !appUrl) {
      return { status: 500, text: "Falta configurar Tiendanube en el servidor (TIENDANUBE_APP_ID, TIENDANUBE_APP_SECRET y APP_URL)." };
    }
    if (!code) {
      return { status: 400, text: "Falta el código de autorización." };
    }

    const tokenResponse = await fetch(TN_AUTH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: appId, client_secret: secret, grant_type: "authorization_code", code })
    });
    const token = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || !token.access_token || !token.user_id) {
      console.error("[tiendanube] No entregó el token:", token?.error || tokenResponse.status);
      return { status: 502, text: "Tiendanube no autorizó la instalación. Inténtalo de nuevo." };
    }

    const storeId = String(token.user_id);
    const previous = await getIntegration();
    if (previous && String(previous.storeId) !== storeId) {
      return { status: 409, text: "Ya hay otra tienda conectada con este panel." };
    }

    const headers = { Authentication: `bearer ${token.access_token}`, "User-Agent": USER_AGENT, "Content-Type": "application/json" };
    const hookUrl = `${appUrl}/api/webhooks/tiendanube`;
    const hooks = await (await fetch(`${TN_API}/${storeId}/webhooks`, { headers })).json().catch(() => []);
    // Avisos de pedidos que apuntan a otra dirección (por ejemplo, el panel viejo de Render): se borran,
    // para que un pedido no lo procesen dos paneles ni llegue el correo dos veces.
    for (const hook of Array.isArray(hooks) ? hooks : []) {
      if (WEBHOOK_EVENTS.includes(hook.event) && hook.url !== hookUrl && hook.id) {
        await fetch(`${TN_API}/${storeId}/webhooks/${encodeURIComponent(hook.id)}`, { method: "DELETE", headers });
        console.log(`[tiendanube] Aviso viejo ${hook.event} borrado (${hook.url}).`);
      }
    }
    for (const event of WEBHOOK_EVENTS) {
      if (Array.isArray(hooks) && hooks.some((hook) => hook.event === event && hook.url === hookUrl)) {
        continue;
      }
      const created = await fetch(`${TN_API}/${storeId}/webhooks`, {
        method: "POST",
        headers,
        body: JSON.stringify({ event, url: hookUrl })
      });
      if (!created.ok) {
        console.error(`[tiendanube] No se pudo registrar el aviso ${event}:`, created.status, await created.text());
        return { status: 502, text: "La tienda se autorizó, pero no se pudieron registrar los avisos de pedidos. Inténtalo de nuevo." };
      }
    }

    await store.integrations.set("tiendanube", {
      storeId,
      accessToken: token.access_token,
      scope: token.scope || null,
      connectedAt: new Date().toISOString()
    });
    console.log(`[tiendanube] Tienda ${storeId} conectada.`);
    return { status: 200, text: "Tienda conectada con el panel de los profesores. Ya puedes cerrar esta ventana." };
  }

  // ---------------------------------------------------------------------------------------------
  // Avisos de privacidad que Tiendanube exige a toda app.
  async function handlePrivacyWebhook(kind, rawBody, signature) {
    if (!isValidSignature(rawBody, signature)) {
      return { status: 401, body: { error: "Firma inválida" } };
    }
    let payload = {};
    try {
      payload = JSON.parse(rawBody.toString("utf8"));
    } catch (_error) {
      return { status: 400, body: { error: "JSON inválido" } };
    }
    const storeId = String(payload.store_id ?? "");

    if (kind === "store-redact") {
      const integration = await getIntegration();
      if (integration && String(integration.storeId) === storeId) {
        await store.integrations.delete("tiendanube");
      }
    } else if (kind === "customers-redact") {
      const email = String(payload.customer?.email || "").trim().toLowerCase();
      if (email) {
        await store.codes.redactEmail(email);
        await store.orders.redactBuyer(email);
      }
    } else if (kind === "customers-data-request") {
      // Solo se guarda el correo y el nombre del comprador junto a sus códigos; la solicitud se atiende a mano.
      console.log(`[tiendanube] Solicitud de datos de un comprador de la tienda ${storeId}.`);
    } else {
      return { status: 404, body: { error: "Aviso desconocido" } };
    }
    return { status: 200, body: { success: true } };
  }

  // Correo de prueba desde el panel de administración: mismo diseño, códigos de muestra que no existen.
  async function sendTestEmail(to) {
    const email = String(to || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error("Escribe un correo válido.");
    }
    if (!isMailConfigured()) {
      throw new Error("Faltan RESEND_API_KEY o MAIL_FROM en el servidor.");
    }
    await sendCodesEmail({
      test: true,
      buyer_email: email,
      buyer_name: "",
      order_number: "PRUEBA",
      expires_at: new Date(Date.now() + ACCESS_DAYS * 24 * 60 * 60 * 1000).toISOString(),
      codes: [
        { code: "FELIPE-MUES-TRA0-00000000", tutor: "FELIPE" },
        { code: "LAURA-MUES-TRA0-00000000", tutor: "LAURA" }
      ]
    });
    console.log("[tiendanube] Correo de prueba enviado desde el panel.");
  }

  return { handleOrderWebhook, handleInstall, handlePrivacyWebhook, handleRecovery, handleExpirySweep, sendTestEmail, tutorUnits, isValidSignature };
}

// Código del profesor con azar criptográfico: PREFIJO-XXXX-XXXX-AAAAMMDD.
function buildAccessCode(tutorKey) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const block = () => Array.from({ length: 4 }, () => alphabet[crypto.randomInt(alphabet.length)]).join("");
  const now = new Date();
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
  return `${tutorKey}-${block()}-${block()}-${stamp}`;
}

function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

function formatDate(iso) {
  try {
    return new Date(iso).toLocaleDateString("es-CO", { day: "numeric", month: "long", year: "numeric", timeZone: "America/Bogota" });
  } catch (_error) {
    return String(iso || "").slice(0, 10);
  }
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

module.exports = { createTiendanube, buildAccessCode, TUTORS, WEBHOOK_EVENTS };
