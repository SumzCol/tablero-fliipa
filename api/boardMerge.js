/**
 * Fusión de registros del tablero (tareas e iniciativas) con su papelera.
 * Puro y sin dependencias: lo usan la API (dentro de la transacción) y el navegador.
 */

export function itemStamp(item) {
  return (item && (item.updatedAt || item.statusChangedAt || item.createdAt)) || 0;
}

/** Marca nueva que siempre supera a la anterior, aunque el reloj de quien edita esté atrasado. */
export function nextStamp(previous, now = Date.now()) {
  return Math.max(now, (Number(previous) || 0) + 1);
}

export function trashStamp(entry) {
  if (typeof entry === "number") return entry;
  return (entry && entry.deletedAt) || 0;
}

/** Eliminado, salvo que el registro se haya restaurado o editado después de borrarse. */
export function isDeletedItem(item, deleted) {
  const entry = deleted && deleted[item.id];
  if (!entry) return false;
  const deletedAt = trashStamp(entry);
  // Marcas antiguas sin fecha: se respetan siempre.
  if (!deletedAt) return true;
  return itemStamp(item) <= deletedAt;
}

function newerTrash(a, b) {
  if (!a) return b;
  if (!b) return a;
  const diff = trashStamp(a) - trashStamp(b);
  if (diff !== 0) return diff > 0 ? a : b;
  return b && b.purged ? b : a;
}

/** Une dos papeleras y descarta las marcas de registros que siguen vivos en `liveItems`. */
export function mergeDeleted(a, b, liveItems = []) {
  const out = { ...(a || {}) };
  for (const [id, entry] of Object.entries(b || {})) out[id] = newerTrash(out[id], entry);
  for (const item of liveItems || []) {
    if (item && item.id && out[item.id] && !isDeletedItem(item, out)) delete out[item.id];
  }
  return out;
}

/** Registro por registro gana el más reciente; en empate, `local`. */
export function mergeRecords(local, remote, deleted) {
  const map = new Map();
  (remote || []).forEach((item) => {
    if (item && item.id && !isDeletedItem(item, deleted)) map.set(item.id, item);
  });
  (local || []).forEach((item) => {
    if (!item || !item.id || isDeletedItem(item, deleted)) return;
    const current = map.get(item.id);
    map.set(item.id, !current || itemStamp(item) >= itemStamp(current) ? item : current);
  });
  return Array.from(map.values());
}

/**
 * Lo que un navegador envía contra lo guardado. Un registro que falta en `incoming` se
 * conserva (la pestaña puede estar desactualizada): para borrarlo hace falta su marca.
 * `author` firma solo lo que este guardado crea o cambia.
 */
export function mergeCollection({ current, incoming, author }) {
  const storedById = new Map(current.items.map((item) => [item.id, item]));
  const signed = incoming.items
    .filter((item) => item && item.id)
    .map((item) => {
      const stored = storedById.get(item.id);
      if (!stored) return author ? { ...item, createdBy: author, updatedBy: author } : item;
      if (itemStamp(item) > itemStamp(stored)) {
        return author ? { ...item, updatedBy: author } : item;
      }
      // Misma versión: no perder campos que el servidor agregó y la pestaña aún no conoce.
      return itemStamp(item) === itemStamp(stored) ? { ...stored, ...item } : stored;
    });
  const deleted = mergeDeleted(current.deleted, incoming.deleted, [...current.items, ...signed]);
  const items = mergeRecords(signed, current.items, deleted);
  // Las nuevas van primero, como las agrega el navegador.
  const isNew = (item) => !storedById.has(item.id);
  return { items: [...items.filter(isNew), ...items.filter((item) => !isNew(item))], deleted };
}
