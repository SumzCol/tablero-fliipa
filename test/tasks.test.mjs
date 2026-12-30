import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { beforeEach, test } from "node:test";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "board-"));
Object.assign(process.env, {
  BOARD_STORE: "file",
  BOARD_FILE: path.join(dir, "board.json"),
  BOARD_REQUIRE_AUTH: "1",
  BOARD_WRITE_KEY: "clave-de-prueba",
  BOARD_SERVICE_ACCOUNTS: "mcp@example.iam.gserviceaccount.com",
  BOARD_SERVICE_AUDIENCE: "https://board.test",
});
const { default: tasksHandler } = await import("../api/tasks.js");
const { mergeBoardPut, readTasks } = await import("../api/boardData.js");
const { changedAccessKeys, putOnlyTouchesAccessControl, withoutAccessControl } = await import("../api/boardAccess.js");
const { default: boardHandler } = await import("../api/board.js");

const T = "fliipa-kanban:tasks";
const D = "fliipa-kanban:deleted-tasks";
const MEMBERS = [
  { id: "m1", name: "Nicolás", email: "nico@sumz.co", aliases: ["Nico"], role: "member" },
  { id: "m2", name: "Fran", email: "fran@sumz.co", aliases: [], role: "admin" },
];
const stored = () => JSON.parse(fs.readFileSync(process.env.BOARD_FILE, "utf8"));
const save = (tasks, deleted = {}) =>
  fs.writeFileSync(
    process.env.BOARD_FILE,
    JSON.stringify({
      [T]: JSON.stringify(tasks),
      [D]: JSON.stringify(deleted),
      "fliipa-kanban:members": JSON.stringify(MEMBERS),
    })
  );
const board = (tasks, deleted = {}) => ({ [T]: JSON.stringify(tasks), [D]: JSON.stringify(deleted) });

function makeRes() {
  return { statusCode: 0, setHeader() {}, end(body) { this.body = JSON.parse(body); } };
}
const okVerify = async () => ({ email: "mcp@example.iam.gserviceaccount.com", email_verified: true });
async function call(method, { id = "", query = "", body, headers = {}, verify = okVerify } = {}) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  Object.assign(req, {
    method,
    url: `/${id}${query}`,
    headers: { authorization: "Bearer x", ...headers },
  });
  const res = makeRes();
  await tasksHandler(req, res, { path: `/${id}`, verify });
  return res;
}
const oauth = { "x-board-actor": "nico%40sumz.co" };
const slack = (who) => ({ "x-board-requested-by": encodeURIComponent(who) });

beforeEach(() => save([{ id: "a", title: "A", status: "backlog", assignee: "Fran", updatedAt: 10 }]));

test("rechaza tokens inválidos, otras cuentas y correos sin verificar", async () => {
  const bad = async () => { throw new Error("firma"); };
  assert.equal((await call("GET", { verify: bad })).statusCode, 401);
  const other = async () => ({ email: "otra@x.iam.gserviceaccount.com", email_verified: true });
  assert.equal((await call("GET", { verify: other })).statusCode, 403);
  const unverified = async () => ({ email: "mcp@example.iam.gserviceaccount.com" });
  assert.equal((await call("GET", { verify: unverified })).statusCode, 403);
  assert.equal((await call("GET", { headers: { authorization: "" } })).statusCode, 401);
});

test("la clave de escritura no abre la API de tareas", async () => {
  const res = await call("GET", { headers: { authorization: "", "x-fliipa-board-key": "clave-de-prueba" } });
  assert.equal(res.statusCode, 401);
});

test("dos creaciones simultáneas conservan ambas tareas y la existente", async () => {
  const [x, y] = await Promise.all([
    call("POST", { body: { title: "X" }, headers: oauth }),
    call("POST", { body: { title: "Y" }, headers: oauth }),
  ]);
  assert.deepEqual([x.statusCode, y.statusCode], [201, 201]);
  assert.notEqual(x.body.task.id, y.body.task.id);
  assert.deepEqual(readTasks(stored()).items.map((t) => t.title).sort(), ["A", "X", "Y"]);
  assert.deepEqual(x.body.task.createdBy, { email: "nico@sumz.co", via: "mcp" });
});

test("editar con una versión vieja responde 409 y no cambia nada", async () => {
  const first = await call("PATCH", { id: "a", body: { version: 10, status: "review" }, headers: oauth });
  assert.equal(first.statusCode, 200);
  const stale = await call("PATCH", { id: "a", body: { version: 10, status: "done" }, headers: oauth });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.body.task.status, "review");
  assert.equal(readTasks(stored()).items[0].status, "review");
});

test("eliminar manda a la papelera con la tarea completa y exige versión", async () => {
  assert.equal((await call("DELETE", { id: "a", body: {}, headers: oauth })).statusCode, 400);
  assert.equal((await call("DELETE", { id: "a", body: { version: 10 }, headers: oauth })).statusCode, 200);
  const { items, deleted } = readTasks(stored());
  assert.deepEqual(items, []);
  assert.equal(deleted.a.item.title, "A");
  assert.equal(deleted.a.deletedBy.email, "nico@sumz.co");
  assert.equal((await call("PATCH", { id: "a", body: { version: 10, title: "B" }, headers: oauth })).statusCode, 404);
});

test("desde Slack exige una persona del tablero y la marca como no verificada", async () => {
  assert.equal((await call("POST", { body: { title: "X" } })).statusCode, 400);
  assert.equal((await call("POST", { body: { title: "X" }, headers: slack("Nadie") })).statusCode, 422);
  const ok = await call("POST", { body: { title: "X" }, headers: slack("nicolas") });
  assert.deepEqual(ok.body.task.createdBy, { email: "nico@sumz.co", via: "slack", verified: false });
});

test("mis tareas, por persona y sin completadas", async () => {
  save([
    { id: "a", title: "A", status: "done", assignee: "Nico", updatedAt: 1 },
    { id: "b", title: "B", status: "review", assignee: "Nico", updatedAt: 1 },
    { id: "c", title: "C", status: "review", assignee: "Fran", updatedAt: 1 },
  ]);
  const ids = (res) => res.body.tasks.map((t) => t.id);
  assert.deepEqual(ids(await call("GET", { query: "?mine=1", headers: oauth })), ["b"]);
  assert.deepEqual(ids(await call("GET", { query: "?assignee=fran" })), ["c"]);
  assert.deepEqual(ids(await call("GET", { query: "?includeDone=1" })), ["a", "b", "c"]);
  assert.equal((await call("GET", { query: "?mine=1" })).statusCode, 422);
});

test("valida estado, fecha y responsable", async () => {
  for (const body of [{ status: "nope" }, { dueDate: "2026-02-31" }, { type: "X" }, { title: " " }, {}]) {
    const res = await call("PATCH", { id: "a", body: { version: 10, ...body }, headers: oauth });
    assert.equal(res.statusCode, 400, JSON.stringify(body));
  }
  const who = await call("PATCH", { id: "a", body: { version: 10, assignee: "X" }, headers: oauth });
  assert.equal(who.statusCode, 422);
  assert.deepEqual(who.body.members, ["Nicolás", "Fran"]);
});

test("PUT de una pestaña vieja no borra ni pisa tareas más nuevas", () => {
  const current = board([
    { id: "nueva", updatedAt: 50 },
    { id: "a", title: "del MCP", updatedAt: 40 },
  ]);
  const next = readTasks(mergeBoardPut(current, board([{ id: "a", title: "vieja", updatedAt: 10 }])));
  assert.deepEqual(next.items.map((t) => [t.id, t.title]).sort(), [["a", "del MCP"], ["nueva", undefined]]);
});

test("PUT de una pestaña vieja no revive una eliminada, pero restaurar sí funciona", () => {
  const current = board([], { a: { deletedAt: 20, item: { id: "a" } } });
  const stale = readTasks(mergeBoardPut(current, board([{ id: "a", updatedAt: 10 }])));
  assert.deepEqual(stale.items, []);
  assert.ok(stale.deleted.a);
  const restored = mergeBoardPut(current, board([{ id: "a", updatedAt: 30 }]));
  assert.deepEqual(readTasks(restored), { items: [{ id: "a", updatedAt: 30 }], deleted: {} });
  const again = mergeBoardPut(restored, board([], { a: { deletedAt: 20, item: { id: "a" } } }));
  assert.equal(readTasks(again).items.length, 1);
});

test("PUT borra con su marca aunque la lista enviada aún traiga la tarea", () => {
  const items = [{ id: "a", updatedAt: 10 }];
  const next = readTasks(mergeBoardPut(board(items), board(items, { a: { deletedAt: 20 } })));
  assert.deepEqual(next.items, []);
});

test("PUT firma solo lo que cambió y conserva la firma del servidor", () => {
  const author = { email: "fran@sumz.co", via: "web" };
  const mcp = { email: "nico@sumz.co", via: "mcp" };
  const current = board([{ id: "a", updatedAt: 10, updatedBy: mcp }, { id: "b", updatedAt: 10, updatedBy: mcp }]);
  const sent = board([{ id: "a", updatedAt: 10 }, { id: "b", updatedAt: 11, updatedBy: mcp }, { id: "c", updatedAt: 5 }]);
  const byId = Object.fromEntries(readTasks(mergeBoardPut(current, sent, { author })).items.map((t) => [t.id, t]));
  assert.deepEqual(byId.a.updatedBy, mcp);
  assert.deepEqual(byId.b.updatedBy, author);
  assert.deepEqual(byId.c.createdBy, author);
});

test("PUT con tareas corruptas falla sin tocar lo guardado", async () => {
  const res = makeRes();
  await boardHandler(
    { method: "PUT", headers: { "x-fliipa-board-key": "clave-de-prueba" }, body: { [T]: "{roto" }, url: "/" },
    res
  );
  assert.equal(res.statusCode, 400);
  assert.equal(readTasks(stored()).items.length, 1);
});

test("quien no es admin guarda tareas, pero no usuarios ni acceso", () => {
  const full = { [T]: "[]", "fliipa-kanban:members": "[]", "fliipa-kanban:access": "{}", "fliipa-kanban:deleted-members": '{"m2":{"deletedAt":9}}', _updatedAt: 1 };
  assert.equal(putOnlyTouchesAccessControl(full), false);
  assert.deepEqual(Object.keys(withoutAccessControl(full)), [T, "_updatedAt"]);
  assert.equal(putOnlyTouchesAccessControl({ "fliipa-kanban:members": "[]", _updatedAt: 1 }), true);
  assert.equal(putOnlyTouchesAccessControl({ "fliipa-kanban:deleted-members": "{}" }), true);
  const current = { "fliipa-kanban:members": "[ ]", "fliipa-kanban:access": "{}", "fliipa-kanban:deleted-members": "{}" };
  assert.deepEqual(changedAccessKeys(full, current), ["fliipa-kanban:deleted-members"]);
});
