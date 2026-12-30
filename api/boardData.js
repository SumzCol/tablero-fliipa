import { mergeCollection } from "./boardMerge.js";

export const TASKS_KEY = "fliipa-kanban:tasks";
export const DELETED_TASKS_KEY = "fliipa-kanban:deleted-tasks";
const INITIATIVES_KEY = "fliipa-kanban:initiatives";
const DELETED_INITIATIVES_KEY = "fliipa-kanban:deleted-initiatives";

const COLLECTIONS = [
  [TASKS_KEY, DELETED_TASKS_KEY],
  [INITIATIVES_KEY, DELETED_INITIATIVES_KEY],
];

const isMap = (value) => !!value && typeof value === "object" && !Array.isArray(value);

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

/** Valor de una clave del blob (texto JSON o ya parseado). Falla si está corrupto. */
function parseKey(board, key, fallback, isValid) {
  const raw = board ? board[key] : null;
  if (raw == null || raw === "") return fallback;
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      throw badRequest(`${key} no es JSON válido`);
    }
  }
  if (!isValid(value)) throw badRequest(`${key} tiene un formato inesperado`);
  return value;
}

export function readCollection(board, itemsKey, deletedKey) {
  return {
    items: parseKey(board, itemsKey, [], Array.isArray),
    deleted: parseKey(board, deletedKey, {}, isMap),
  };
}

export function readTasks(board) {
  return readCollection(board, TASKS_KEY, DELETED_TASKS_KEY);
}

export function withTasks(board, { items, deleted }, now = Date.now()) {
  return {
    ...board,
    [TASKS_KEY]: JSON.stringify(items),
    [DELETED_TASKS_KEY]: JSON.stringify(deleted),
    _updatedAt: now,
  };
}

/** Guardado completo de un navegador: tareas e iniciativas se fusionan, el resto se reemplaza. */
export function mergeBoardPut(current, incoming, { author = null, now = Date.now() } = {}) {
  const stored = isMap(current) ? current : {};
  const sent = isMap(incoming) ? incoming : {};
  const merged = { ...stored, ...sent, _updatedAt: now };
  for (const [itemsKey, deletedKey] of COLLECTIONS) {
    if (sent[itemsKey] == null && sent[deletedKey] == null) continue;
    const next = mergeCollection({
      current: readCollection(stored, itemsKey, deletedKey),
      incoming: readCollection(sent, itemsKey, deletedKey),
      author,
    });
    merged[itemsKey] = JSON.stringify(next.items);
    merged[deletedKey] = JSON.stringify(next.deleted);
  }
  return merged;
}
