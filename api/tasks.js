import { randomUUID } from "node:crypto";
import { memberForLabel, parseMembers, SEED_MEMBERS } from "./boardAccess.js";
import { readTasks, withTasks } from "./boardData.js";
import { isDeletedItem, itemStamp, nextStamp } from "./boardMerge.js";
import { boardStoreConfigError, readBoardBlob, updateBoardBlob } from "./boardStore.js";
import { assertServiceCaller, resolveActor } from "./serviceAuth.js";

/**
 * Tareas una por una para servicios (fliipa-mcp):
 *   GET    /api/tasks?assignee=&mine=1&status=&includeDone=1
 *   POST   /api/tasks
 *   PATCH  /api/tasks/:id   { version, ...cambios }
 *   DELETE /api/tasks/:id   { version }   → papelera
 * `version` es la que se leyó; si la tarea cambió desde entonces responde 409.
 */

export const TASK_STATUSES = [
  "backlog",
  "blocked",
  "in_progress",
  "review",
  "dev_qa",
  "product_qa",
  "done",
];
export const TASK_TYPES = ["Task", "Feature", "Bug", "Mejora"];
const NOTE_HISTORY_LIMIT = 20;
const TITLE_MAX = 300;
const DESCRIPTION_MAX = 20_000;
const BODY_MAX_BYTES = 256 * 1024;

function httpError(status, message, extra) {
  const err = new Error(message);
  err.status = status;
  err.extra = extra;
  return err;
}

export function publicTask(task) {
  return {
    id: task.id,
    title: task.title || "",
    type: task.type || "Task",
    status: task.status || "backlog",
    assignee: task.assignee || null,
    description: task.description || "",
    dueDate: task.dueDate || null,
    blocked: !!task.blocked,
    createdAt: task.createdAt || null,
    statusChangedAt: task.statusChangedAt || null,
    createdBy: task.createdBy || null,
    updatedBy: task.updatedBy || null,
    version: itemStamp(task),
  };
}

function isCalendarDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function memberNames(board) {
  const members = parseMembers(board);
  return (members.length ? members : SEED_MEMBERS).map((member) => member.name);
}

function assigneeName(label, board) {
  const member = memberForLabel(label, board);
  if (member) return member.name;
  throw httpError(422, `«${label}» no es una persona del tablero`, { members: memberNames(board) });
}

/** Solo los campos editables, validados. */
function readFields(body, board) {
  const fields = {};
  if (body.title !== undefined) {
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title || title.length > TITLE_MAX) {
      throw httpError(400, `El título es obligatorio (máximo ${TITLE_MAX} caracteres)`);
    }
    fields.title = title;
  }
  if (body.description !== undefined) {
    if (typeof body.description !== "string" || body.description.length > DESCRIPTION_MAX) {
      throw httpError(400, `Descripción inválida (máximo ${DESCRIPTION_MAX} caracteres)`);
    }
    fields.description = body.description.trim();
  }
  if (body.type !== undefined) {
    if (!TASK_TYPES.includes(body.type)) {
      throw httpError(400, `Tipo inválido. Opciones: ${TASK_TYPES.join(", ")}`);
    }
    fields.type = body.type;
  }
  if (body.status !== undefined) {
    if (!TASK_STATUSES.includes(body.status)) {
      throw httpError(400, `Estado inválido. Opciones: ${TASK_STATUSES.join(", ")}`);
    }
    fields.status = body.status;
  }
  if (body.dueDate !== undefined) {
    if (body.dueDate !== null && !isCalendarDay(body.dueDate)) {
      throw httpError(400, "Fecha límite inválida (YYYY-MM-DD)");
    }
    fields.dueDate = body.dueDate;
  }
  if (body.blocked !== undefined) {
    if (typeof body.blocked !== "boolean") throw httpError(400, "`blocked` debe ser booleano");
    fields.blocked = body.blocked;
  }
  if (body.assignee !== undefined) {
    fields.assignee = body.assignee ? assigneeName(body.assignee, board) : "";
  }
  return fields;
}

export function listTasks(board, query, actor) {
  const { items, deleted } = readTasks(board);
  let assignee = null;
  if (query.mine === "1") {
    if (!actor || !actor.name) {
      throw httpError(422, "Quien pregunta no está en el tablero; indica un responsable", {
        members: memberNames(board),
      });
    }
    assignee = actor.name;
  } else if (query.assignee) {
    assignee = assigneeName(query.assignee, board);
  }
  if (query.status && !TASK_STATUSES.includes(query.status)) {
    throw httpError(400, `Estado inválido. Opciones: ${TASK_STATUSES.join(", ")}`);
  }
  const tasks = items
    .filter((task) => task && task.id && !isDeletedItem(task, deleted))
    .filter((task) => {
      if (query.status) return task.status === query.status;
      return query.includeDone === "1" || task.status !== "done";
    })
    .filter((task) => {
      if (!assignee) return true;
      const owner = memberForLabel(task.assignee, board);
      return (owner ? owner.name : task.assignee) === assignee;
    })
    .map(publicTask);
  return { tasks, assignee, members: memberNames(board) };
}

export function createTask(board, body, actor, now = Date.now()) {
  if (body.title === undefined) throw httpError(400, "El título es obligatorio");
  const fields = readFields(body, board);
  const task = {
    type: "Task",
    status: "backlog",
    assignee: "",
    description: "",
    dueDate: null,
    blocked: false,
    ...fields,
    id: `t${now}-${randomUUID().slice(0, 8)}`,
    createdAt: now,
    statusChangedAt: now,
    updatedAt: now,
    createdBy: actor.author,
    updatedBy: actor.author,
  };
  const { items, deleted } = readTasks(board);
  return { board: withTasks(board, { items: [task, ...items], deleted }, now), result: publicTask(task) };
}

function findForChange(board, id, version) {
  if (!Number.isFinite(version)) throw httpError(400, "Falta `version` (la que devolvió la lectura)");
  const { items, deleted } = readTasks(board);
  const task = items.find((item) => item && item.id === id && !isDeletedItem(item, deleted));
  if (!task) throw httpError(404, "La tarea no existe o está en la papelera");
  if (itemStamp(task) !== version) {
    throw httpError(409, "La tarea cambió desde que la leíste", { task: publicTask(task) });
  }
  return { items, deleted, task };
}

export function updateTask(board, id, body, actor, now = Date.now()) {
  const { items, deleted, task } = findForChange(board, id, body.version);
  const fields = readFields(body, board);
  if (!Object.keys(fields).length) throw httpError(400, "No hay cambios para aplicar");
  const stamp = nextStamp(itemStamp(task), now);
  const next = { ...task, ...fields, updatedAt: stamp, updatedBy: actor.author };
  if (fields.status && fields.status !== task.status) next.statusChangedAt = stamp;
  const previousText = (task.description || "").trim();
  if (fields.description !== undefined && fields.description !== previousText) {
    next.notesHistory = [{ text: previousText, at: now }, ...(task.notesHistory || [])].slice(
      0,
      NOTE_HISTORY_LIMIT
    );
  }
  return {
    board: withTasks(board, { items: items.map((x) => (x === task ? next : x)), deleted }, now),
    result: publicTask(next),
  };
}

export function trashTask(board, id, body, actor, now = Date.now()) {
  const { items, deleted, task } = findForChange(board, id, body.version);
  const entry = { deletedAt: nextStamp(itemStamp(task), now), item: task, deletedBy: actor.author };
  return {
    board: withTasks(
      board,
      { items: items.filter((x) => x !== task), deleted: { ...deleted, [id]: entry } },
      now
    ),
    result: publicTask(task),
  };
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_MAX_BYTES) throw httpError(413, "Solicitud demasiado grande");
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw httpError(400, "JSON inválido");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw httpError(400, "JSON inválido");
  return body;
}

function logChange(action, taskId, actor, caller) {
  console.log(
    JSON.stringify({ severity: "INFO", event: "board_task_change", action, taskId, author: actor.author, caller })
  );
}

/** `path` es lo que sigue a `/api/tasks`: vacío o `/<id>`. */
export default async function tasksHandler(req, res, { path = "", verify } = {}) {
  try {
    const configError = boardStoreConfigError();
    if (configError) throw httpError(500, configError);
    const caller = await assertServiceCaller(req, { verify });
    const url = new URL(req.url || "/", "http://localhost");
    const id = decodeURIComponent(path.replace(/^\//, ""));

    if (req.method === "GET" && !id) {
      const board = await readBoardBlob();
      send(res, 200, listTasks(board, Object.fromEntries(url.searchParams), resolveActor(req, board)));
      return;
    }

    const changes = {
      POST: !id && ["create", (board, body, actor) => createTask(board, body, actor)],
      PATCH: id && ["update", (board, body, actor) => updateTask(board, id, body, actor)],
      DELETE: id && ["trash", (board, body, actor) => trashTask(board, id, body, actor)],
    };
    const change = changes[req.method];
    if (!change) throw httpError(405, "Método no permitido");
    const [action, apply] = change;
    const body = await readJson(req);
    let actor = null;
    const task = await updateBoardBlob((board) => {
      actor = resolveActor(req, board);
      if (!actor) throw httpError(400, "Falta quién pide el cambio");
      return apply(board, body, actor);
    });
    logChange(action, task.id, actor, caller);
    send(res, action === "create" ? 201 : 200, { task });
  } catch (e) {
    if (!e.status) console.error("[tasks]", e);
    send(res, e.status || 500, { error: e.status ? e.message : "Error del tablero", ...(e.extra || {}) });
  }
}
