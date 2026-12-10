// Datos del panel: códigos de acceso, pedidos de Tiendanube y la conexión con la tienda.
// Dos bases con la misma interfaz: Firestore (Google, proyecto de Nova School) y Supabase (anterior).
// Las filas siempre salen con el formato de Supabase (snake_case, fechas en texto ISO).
const { createFirestoreClient } = require("./firestore");

function createDataStore({ supabaseRequest, supabaseConfigured }) {
  const choice = String(process.env.DATA_STORE || "").trim().toLowerCase();
  const projectId = String(process.env.FIRESTORE_PROJECT_ID || "").trim();
  if (choice === "firestore" || (!choice && projectId)) {
    return createFirestoreStore({
      projectId,
      credentialsPath: String(process.env.FIRESTORE_CREDENTIALS_PATH || process.env.GOOGLE_APPLICATION_CREDENTIALS || "").trim(),
      tutorPrefix: String(process.env.FIRESTORE_TUTOR_PREFIX || "tutor_").trim(),
      panelPrefix: String(process.env.FIRESTORE_PANEL_PREFIX || "panel_").trim()
    });
  }
  if (supabaseConfigured) {
    return createSupabaseStore(supabaseRequest);
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
function createSupabaseStore(supabaseRequest) {
  return {
    name: "supabase",
    codes: {
      async create(row) {
        await supabaseRequest("access_codes", { method: "POST", body: row });
      },
      async list(limit = 200) {
        return (await supabaseRequest(`access_codes?select=*&order=created_at.desc&limit=${limit}`)) || [];
      },
      async setActive(code, active) {
        const rows = await supabaseRequest(`access_codes?code=eq.${encodeURIComponent(code)}&select=*`, {
          method: "PATCH",
          body: { is_active: Boolean(active) }
        });
        return Array.isArray(rows) ? rows[0] || null : null;
      },
      async ensure(rows) {
        await supabaseRequest("access_codes?on_conflict=code", {
          method: "POST",
          prefer: "return=minimal,resolution=ignore-duplicates",
          body: rows
        });
      },
      async findActiveByEmail(email) {
        // ilike para correos guardados con mayúsculas; quien llama exige coincidencia exacta.
        return (
          (await supabaseRequest(
            `access_codes?email=ilike.${encodeURIComponent(email)}&is_active=eq.true&select=code,tutor_prefix,email,expires_at&order=expires_at.asc&limit=50`
          )) || []
        );
      },
      async redactEmail(email) {
        await supabaseRequest(`access_codes?email=eq.${encodeURIComponent(email)}`, {
          method: "PATCH",
          prefer: "return=minimal",
          body: { email: null, student_name: null }
        });
      }
    },
    orders: {
      async get(orderId) {
        const rows = await supabaseRequest(`tiendanube_orders?order_id=eq.${encodeURIComponent(orderId)}&select=*`);
        return Array.isArray(rows) && rows[0] ? rows[0] : null;
      },
      async create(row) {
        try {
          const rows = await supabaseRequest("tiendanube_orders", { method: "POST", body: row });
          return Array.isArray(rows) ? rows[0] : null;
        } catch (error) {
          if (/\b409\b|duplicate key|23505/.test(String(error?.message))) {
            return null;
          }
          throw error;
        }
      },
      async claimEmail(record) {
        const now = new Date().toISOString();
        const id = encodeURIComponent(record.order_id);
        const claimed = await supabaseRequest(`tiendanube_orders?order_id=eq.${id}&status=in.(pendiente,revisar)`, {
          method: "PATCH",
          body: { status: "enviando", updated_at: now }
        });
        if (Array.isArray(claimed) && claimed.length) {
          return true;
        }
        const current = await this.get(record.order_id);
        if (!current || current.emailed_at || current.status !== "enviando" || !isStale(current.updated_at)) {
          return false;
        }
        const retaken = await supabaseRequest(
          `tiendanube_orders?order_id=eq.${id}&status=eq.enviando&updated_at=eq.${encodeURIComponent(current.updated_at)}`,
          { method: "PATCH", body: { status: "enviando", updated_at: now } }
        );
        return Array.isArray(retaken) && retaken.length > 0;
      },
      async patch(orderId, values) {
        await supabaseRequest(`tiendanube_orders?order_id=eq.${encodeURIComponent(orderId)}`, {
          method: "PATCH",
          body: { ...values, updated_at: new Date().toISOString() },
          prefer: "return=minimal"
        });
      },
      async redactBuyer(email) {
        await supabaseRequest(`tiendanube_orders?buyer_email=eq.${encodeURIComponent(email)}`, {
          method: "PATCH",
          prefer: "return=minimal",
          body: { buyer_email: null, buyer_name: null, updated_at: new Date().toISOString() }
        });
      }
    },
    integrations: {
      async get(key) {
        const rows = await supabaseRequest(`panel_integrations?key=eq.${encodeURIComponent(key)}&select=value`);
        return Array.isArray(rows) && rows[0] ? rows[0].value : null;
      },
      async set(key, value) {
        await supabaseRequest("panel_integrations?on_conflict=key", {
          method: "POST",
          prefer: "return=minimal,resolution=merge-duplicates",
          body: { key, value, updated_at: new Date().toISOString() }
        });
      },
      async delete(key) {
        await supabaseRequest(`panel_integrations?key=eq.${encodeURIComponent(key)}`, { method: "DELETE", prefer: "return=minimal" });
      }
    }
  };
}

// ---------------------------------------------------------------------------------------------
// Firestore. Colecciones (los códigos son los mismos que leen los profesores):
//   tutor_access_codes/{código}         campo extra email_lower para buscar por correo
//   panel_tiendanube_orders/{pedido}
//   panel_integrations/{clave}
const CODE_DATES = ["expires_at", "created_at"];
const ORDER_DATES = ["expires_at", "emailed_at", "created_at", "updated_at"];

function createFirestoreStore({ projectId, credentialsPath, tutorPrefix, panelPrefix }) {
  const db = createFirestoreClient({ projectId, credentialsPath });
  const CODES = `${tutorPrefix}access_codes`;
  const ORDERS = `${panelPrefix}tiendanube_orders`;
  const INTEGRATIONS = `${panelPrefix}integrations`;

  const codeOut = (id, data) => ({ ...withIsoDates(data, CODE_DATES), code: id });
  const codeIn = (row) => {
    const data = withDates(row, CODE_DATES);
    delete data.code;
    data.email_lower = row.email ? String(row.email).trim().toLowerCase() : null;
    return data;
  };
  const orderOut = (id, data) => ({ ...withIsoDates(data, ORDER_DATES), order_id: id });

  return {
    name: "firestore",
    description: `firestore (${projectId}, ${CODES}, ${ORDERS}, ${INTEGRATIONS})`,
    codes: {
      async create(row) {
        await db.commit([
          { collection: CODES, id: row.code, set: codeIn({ created_at: new Date(), ...row }), exists: false }
        ]);
      },
      async list(limit = 200) {
        const rows = await db.queryEqual(CODES, {}, limit, { field: "created_at", desc: true });
        return rows.map((row) => codeOut(row.id, row.data));
      },
      async setActive(code, active) {
        try {
          await db.commit([{ collection: CODES, id: code, set: { is_active: Boolean(active) }, merge: true, exists: true }]);
        } catch (error) {
          if (error.conflict || error.status === 404) {
            return null;
          }
          throw error;
        }
        const data = await db.get(CODES, code);
        return data ? codeOut(code, data) : null;
      },
      async ensure(rows) {
        // Uno por uno: si el código ya existe se deja como está.
        for (const row of rows) {
          try {
            await db.commit([
              { collection: CODES, id: row.code, set: codeIn({ created_at: new Date(), ...row }), exists: false }
            ]);
          } catch (error) {
            if (!error.conflict) {
              throw error;
            }
          }
        }
      },
      async findActiveByEmail(email) {
        const rows = await db.queryEqual(CODES, { email_lower: String(email).trim().toLowerCase(), is_active: true }, 50);
        return rows
          .map((row) => codeOut(row.id, row.data))
          .sort((a, b) => String(a.expires_at || "").localeCompare(String(b.expires_at || "")));
      },
      async redactEmail(email) {
        const rows = await db.queryEqual(CODES, { email_lower: String(email).trim().toLowerCase() }, 500);
        if (rows.length) {
          await db.commit(
            rows.map((row) => ({
              collection: CODES,
              id: row.id,
              set: { email: null, email_lower: null, student_name: null },
              merge: true
            }))
          );
        }
      }
    },
    orders: {
      async get(orderId) {
        const data = await db.get(ORDERS, String(orderId));
        return data ? orderOut(String(orderId), data) : null;
      },
      async create(row) {
        const now = new Date();
        const data = withDates({ created_at: now, updated_at: now, emailed_at: null, email_error: null, ...row }, ORDER_DATES);
        delete data.order_id;
        try {
          await db.commit([{ collection: ORDERS, id: String(row.order_id), set: data, exists: false }]);
        } catch (error) {
          if (error.conflict) {
            return null;
          }
          throw error;
        }
        return orderOut(String(row.order_id), data);
      },
      // Pasa el pedido a «enviando» solo si nadie más lo está enviando (cambio protegido con la hora de
      // la última escritura). Si un envío anterior quedó a medias, se retoma después de 5 minutos.
      async claimEmail(record) {
        const current = await db.getWithTime(ORDERS, String(record.order_id));
        if (!current || current.data.emailed_at) {
          return false;
        }
        const status = current.data.status;
        const updatedAt = current.data.updated_at instanceof Date ? current.data.updated_at.toISOString() : current.data.updated_at;
        const free = status === "pendiente" || status === "revisar" || (status === "enviando" && isStale(updatedAt));
        if (!free) {
          return false;
        }
        try {
          await db.commit([
            {
              collection: ORDERS,
              id: String(record.order_id),
              set: { status: "enviando", updated_at: new Date() },
              merge: true,
              updateTime: current.updateTime
            }
          ]);
          return true;
        } catch (error) {
          if (error.conflict) {
            return false;
          }
          throw error;
        }
      },
      async patch(orderId, values) {
        await db.commit([
          { collection: ORDERS, id: String(orderId), set: withDates({ ...values, updated_at: new Date() }, ORDER_DATES), merge: true }
        ]);
      },
      async redactBuyer(email) {
        const rows = await db.queryEqual(ORDERS, { buyer_email: email }, 500);
        if (rows.length) {
          await db.commit(
            rows.map((row) => ({
              collection: ORDERS,
              id: row.id,
              set: { buyer_email: null, buyer_name: null, updated_at: new Date() },
              merge: true
            }))
          );
        }
      }
    },
    integrations: {
      async get(key) {
        const data = await db.get(INTEGRATIONS, key);
        return data ? data.value ?? null : null;
      },
      async set(key, value) {
        await db.commit([{ collection: INTEGRATIONS, id: key, set: { value, updated_at: new Date() } }]);
      },
      async delete(key) {
        await db.delete(INTEGRATIONS, key);
      }
    }
  };
}

function isStale(updatedAt) {
  return Date.now() - new Date(updatedAt || 0).getTime() > 5 * 60 * 1000;
}

function withDates(row, fields) {
  const data = { ...row };
  for (const field of fields) {
    if (data[field] && !(data[field] instanceof Date)) {
      data[field] = new Date(data[field]);
    }
  }
  return data;
}

function withIsoDates(data, fields) {
  const row = { ...data };
  for (const field of fields) {
    if (row[field] instanceof Date) {
      row[field] = row[field].toISOString();
    }
  }
  delete row.email_lower;
  return row;
}

module.exports = { createDataStore };
