import { memberForLabel } from "./boardAccess.js";

/**
 * Acceso de servicio (fliipa-mcp): token de identidad de Google de una cuenta de servicio
 * permitida. Sin `BOARD_SERVICE_ACCOUNTS` y `BOARD_SERVICE_AUDIENCE` queda apagado.
 */

let oauthClient = null;

async function verifyGoogleIdToken(idToken, audience) {
  if (!oauthClient) {
    const { OAuth2Client } = await import("google-auth-library");
    oauthClient = new OAuth2Client();
  }
  const ticket = await oauthClient.verifyIdToken({ idToken, audience });
  return ticket.getPayload();
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function header(req, name) {
  const value = (req.headers || {})[name];
  return Array.isArray(value) ? value[0] || "" : String(value || "");
}

export function serviceAccounts() {
  return (process.env.BOARD_SERVICE_ACCOUNTS || "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}

export async function assertServiceCaller(req, { verify = verifyGoogleIdToken } = {}) {
  const allowed = serviceAccounts();
  const audience = (process.env.BOARD_SERVICE_AUDIENCE || "").trim();
  if (!allowed.length || !audience) throw httpError(401, "Acceso de servicio no configurado");
  const authorization = header(req, "authorization");
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!token) throw httpError(401, "Falta el token de servicio");
  let payload;
  try {
    payload = await verify(token, audience);
  } catch {
    throw httpError(401, "Token de servicio inválido");
  }
  const email = String((payload && payload.email) || "").toLowerCase();
  if (!payload || payload.email_verified !== true || !allowed.includes(email)) {
    throw httpError(403, "Cuenta de servicio sin acceso al tablero");
  }
  return email;
}

function decoded(req, name) {
  try {
    return decodeURIComponent(header(req, name)).trim();
  } catch {
    throw httpError(400, `Encabezado ${name} inválido`);
  }
}

/**
 * Quién pide el cambio, según el servicio que llama:
 * - `x-board-actor`: correo que el servicio autenticó (OAuth).
 * - `x-board-requested-by`: persona declarada en un canal compartido (Slack), sin verificar;
 *   tiene que ser alguien del tablero.
 */
export function resolveActor(req, board) {
  const email = decoded(req, "x-board-actor").toLowerCase();
  if (email) {
    const member = memberForLabel(email, board);
    return { name: member ? member.name : null, author: { email, via: "mcp" } };
  }
  const requestedBy = decoded(req, "x-board-requested-by");
  if (!requestedBy) return null;
  const member = memberForLabel(requestedBy, board);
  if (!member) throw httpError(422, `«${requestedBy}» no es una persona del tablero`);
  return {
    name: member.name,
    author: { email: member.email, via: "slack", verified: false },
  };
}
