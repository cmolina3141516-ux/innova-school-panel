// Copia de tutor-fisica/firestore.js (mantener iguales).
// Cliente mínimo de Firestore (API REST), sin dependencias.
// - En Cloud Run usa la identidad del servicio (servidor de metadatos de Google).
// - En local usa una clave de cuenta de servicio (GOOGLE_APPLICATION_CREDENTIALS o
//   FIRESTORE_CREDENTIALS_PATH), firmando el JWT con node:crypto.
// Las peticiones con un token de cuenta de servicio no pasan por las reglas de Firestore:
// las reglas de Nova School siguen cerrando estas colecciones a los navegadores.
const { createSign } = require("crypto");
const { readFileSync } = require("fs");

const SCOPE = "https://www.googleapis.com/auth/datastore";
// Proyectos que este código nunca debe tocar (Saber 11).
const FORBIDDEN_PROJECTS = new Set(["marco-saber-11", "ai-studio-applet-webapp-4b83e"]);

function createFirestoreClient({ projectId, databaseId = "(default)", credentialsPath = "" }) {
  if (!projectId) {
    throw new Error("Falta FIRESTORE_PROJECT_ID.");
  }
  if (FORBIDDEN_PROJECTS.has(projectId)) {
    throw new Error(`El proyecto ${projectId} es de Saber 11 y no se usa aquí.`);
  }

  let serviceAccount = null;
  if (credentialsPath) {
    serviceAccount = JSON.parse(readFileSync(credentialsPath, "utf8"));
    if (serviceAccount.project_id !== projectId) {
      throw new Error(`La clave de servicio es del proyecto ${serviceAccount.project_id}, no de ${projectId}.`);
    }
  }

  const root = `projects/${projectId}/databases/${databaseId}/documents`;
  const baseUrl = `https://firestore.googleapis.com/v1/${root}`;
  let cachedToken = { value: "", expiresAt: 0 };

  async function getAccessToken() {
    if (cachedToken.value && cachedToken.expiresAt - 60_000 > Date.now()) {
      return cachedToken.value;
    }
    let token;
    if (serviceAccount) {
      token = await fetchServiceAccountToken(serviceAccount);
    } else {
      token = await fetchMetadataToken();
    }
    cachedToken = { value: token.access_token, expiresAt: Date.now() + Number(token.expires_in || 3000) * 1000 };
    return cachedToken.value;
  }

  async function request(method, url, body) {
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${await getAccessToken()}`,
        "Content-Type": "application/json"
      },
      body: body ? JSON.stringify(body) : undefined
    });
    if (response.status === 404 && method === "GET") {
      return null;
    }
    const text = await response.text();
    if (!response.ok) {
      const error = new Error(`Firestore devolvió ${response.status}: ${text.slice(0, 500)}`);
      error.status = response.status;
      // ALREADY_EXISTS (409) o FAILED_PRECONDITION (400): otro proceso escribió antes.
      error.conflict = response.status === 409 || /FAILED_PRECONDITION|ALREADY_EXISTS/.test(text);
      throw error;
    }
    return text ? JSON.parse(text) : null;
  }

  function docName(collection, id) {
    return `${root}/${collection}/${encodeURIComponent(id)}`;
  }

  return {
    async get(collection, id) {
      const doc = await request("GET", `${baseUrl}/${collection}/${encodeURIComponent(id)}`);
      return doc ? decodeFields(doc.fields) : null;
    },

    // Igual que get, pero con la hora de la última escritura (para cambios protegidos con updateTime).
    async getWithTime(collection, id) {
      const doc = await request("GET", `${baseUrl}/${collection}/${encodeURIComponent(id)}`);
      return doc ? { data: decodeFields(doc.fields), updateTime: doc.updateTime } : null;
    },

    // Escribe varios cambios de forma atómica. Cada cambio:
    //   { collection, id, set: {...} }            reemplaza o crea (con merge: solo esos campos)
    //   { collection, id, set, merge: true }
    //   { collection, id, increment: { campo: n }, set?: {...} }  suma de forma atómica
    //   { collection, id, delete: true }          borra
    // Condiciones opcionales: exists: true|false, updateTime: "<hora de getWithTime>".
    // Si una condición falla, nada se escribe y el error trae conflict = true.
    async commit(changes) {
      const writes = changes.map((change) => {
        const write = {};
        if (change.exists !== undefined) {
          write.currentDocument = { exists: Boolean(change.exists) };
        } else if (change.updateTime) {
          write.currentDocument = { updateTime: change.updateTime };
        }
        if (change.delete) {
          write.delete = docName(change.collection, change.id);
          return write;
        }
        const fields = change.set || {};
        const fieldNames = Object.keys(fields);
        const hasIncrement = change.increment && Object.keys(change.increment).length > 0;
        write.update = { name: docName(change.collection, change.id), fields: encodeFields(fields) };
        if (change.merge || hasIncrement) {
          write.updateMask = { fieldPaths: fieldNames.map(quoteFieldPath) };
        }
        if (hasIncrement) {
          write.updateTransforms = Object.entries(change.increment).map(([field, value]) => ({
            fieldPath: quoteFieldPath(field),
            increment: encodeValue(Math.trunc(Number(value) || 0))
          }));
        }
        return write;
      });
      return request("POST", `${baseUrl}:commit`, { writes });
    },

    async add(collection, data) {
      const doc = await request("POST", `${baseUrl}/${collection}`, { fields: encodeFields(data) });
      return doc?.name?.split("/").pop() || "";
    },

    async delete(collection, id) {
      await request("DELETE", `${baseUrl}/${collection}/${encodeURIComponent(id)}`);
    },

    // Consulta por igualdad (where = { campo: valor }), con orden opcional. Devuelve [{ id, data }].
    async queryEqual(collection, where, limit = 50, orderBy = null) {
      const filters = Object.entries(where).map(([field, value]) => ({
        fieldFilter: { field: { fieldPath: quoteFieldPath(field) }, op: "EQUAL", value: encodeValue(value) }
      }));
      const structuredQuery = {
        from: [{ collectionId: collection }],
        limit
      };
      if (filters.length === 1) {
        structuredQuery.where = filters[0];
      } else if (filters.length > 1) {
        structuredQuery.where = { compositeFilter: { op: "AND", filters } };
      }
      if (orderBy) {
        structuredQuery.orderBy = [
          { field: { fieldPath: quoteFieldPath(orderBy.field) }, direction: orderBy.desc ? "DESCENDING" : "ASCENDING" }
        ];
      }
      const rows = await request("POST", `${baseUrl}:runQuery`, { structuredQuery });
      return (rows || [])
        .filter((row) => row.document)
        .map((row) => ({ id: decodeURIComponent(row.document.name.split("/").pop()), data: decodeFields(row.document.fields) }));
    }
  };
}

async function fetchMetadataToken() {
  const response = await fetch(
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
    { headers: { "Metadata-Flavor": "Google" } }
  );
  if (!response.ok) {
    throw new Error(`No se pudo obtener el token de Google (metadatos ${response.status}).`);
  }
  return response.json();
}

async function fetchServiceAccountToken(serviceAccount) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: serviceAccount.client_email,
      scope: SCOPE,
      aud: serviceAccount.token_uri || "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600
    })
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  const signature = signer.sign(serviceAccount.private_key).toString("base64url");
  const response = await fetch(serviceAccount.token_uri || "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claims}.${signature}`
    })
  });
  if (!response.ok) {
    throw new Error(`No se pudo obtener el token de Google (${response.status}).`);
  }
  return response.json();
}

function base64url(text) {
  return Buffer.from(text).toString("base64url");
}

function quoteFieldPath(field) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(field) ? field : `\`${field.replace(/[`\\]/g, "\\$&")}\``;
}

function encodeFields(data) {
  return Object.fromEntries(
    Object.entries(data || {})
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, encodeValue(value)])
  );
}

function encodeValue(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") {
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (typeof value === "string") return { stringValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encodeValue) } };
  return { mapValue: { fields: encodeFields(value) } };
}

function decodeFields(fields) {
  return Object.fromEntries(Object.entries(fields || {}).map(([key, value]) => [key, decodeValue(value)]));
}

function decodeValue(value) {
  if ("nullValue" in value) return null;
  if ("booleanValue" in value) return value.booleanValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return value.doubleValue;
  if ("timestampValue" in value) return new Date(value.timestampValue);
  if ("stringValue" in value) return value.stringValue;
  if ("arrayValue" in value) return (value.arrayValue.values || []).map(decodeValue);
  if ("mapValue" in value) return decodeFields(value.mapValue.fields);
  return null;
}

module.exports = { createFirestoreClient };
