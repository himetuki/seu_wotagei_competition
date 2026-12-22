/**
 * server/core-plugins.test.js — 共享路由插件化后的核心插件行为回归
 *
 * core-data-api（原 server/routes/api-routes.js）：winners/winner/data/reset 端到端 +
 * 原型污染键拦截（__proto__/constructor/prototype）与危险 id 路径段 400。
 * core-static-routes（原 static-routes 的 json 端点）：路径穿越 400 + 真实 JSON 文件 200。
 *
 * 用真实 http.Server + bodyParser（与生产同路径），db 用内存 fake（不触真实 SQLite）。
 */
const http = require("http");
const path = require("path");
const bodyParser = require("body-parser");
const { test, runTests, assert, dispatch } = require("./test-lib");
const { createApp } = require("./http");
const paths = require("./paths.cjs");
const utils = require("./utils");
const dataApiPlugin = require("../modules/core-data-api/plugin.js");
const staticRoutesPlugin = require("../modules/core-static-routes/plugin.js");

function createFakeDb() {
  const docs = new Map();
  const clone = (v) => JSON.parse(JSON.stringify(v));
  function makeCompat(name, initial) {
    let state = docs.has(name) ? clone(docs.get(name)) : clone(initial);
    const commit = () => { docs.set(name, clone(state)); };
    const compat = {
      getState: () => state,
      setState: (v) => { state = v; return compat; },
      write: () => { commit(); return compat; },
      set: (p, v) => {
        if (state == null || typeof state !== "object") state = {};
        state[p] = v;
        return compat;
      },
      has: (p) => ({ value: () => state != null && Object.prototype.hasOwnProperty.call(state, p) }),
      get: (p) => ({
        value: () => (state == null ? undefined : state[p]),
        set: (a, b) => {
          if (state[p] == null || typeof state[p] !== "object") state[p] = {};
          state[p][a] = b;
          return compat;
        },
      }),
    };
    return compat;
  }
  return {
    _docs: docs,
    get: (name) => makeCompat(name, {}),
    init: (name, def) => makeCompat(name, def === undefined ? {} : def),
    exists: (name) => docs.has(name),
  };
}

function post(port, url, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      host: "127.0.0.1", port, path: url, method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode, text, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}
function get(port, url) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: url }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode, text, headers: res.headers }));
    }).on("error", reject);
  });
}
async function withServer(app, fn) {
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0);
    s.once("listening", () => resolve(s));
    s.once("error", reject);
  });
  try { return await fn(server.address().port); } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function dataApiApp(db) {
  const app = createApp();
  app.use(bodyParser.json());
  dataApiPlugin.apply({
    server: { route: (cb) => cb(app, { db, serverLog: () => {} }) },
  });
  return app;
}

test("core-data-api：winners/winner/data/reset 端到端行为与旧 api-routes 一致", async () => {
  const db = createFakeDb();
  await withServer(dataApiApp(db), async (port) => {
    const save = await post(port, "/api/winners", { chapter1: { round1: "p1" } });
    assert.strictEqual(save.status, 200);
    assert.strictEqual(save.text, "保存成功");
    const winnerJson = await get(port, "/resource/json/winner.json");
    assert.strictEqual(winnerJson.status, 200);
    assert.deepStrictEqual(JSON.parse(winnerJson.text), { chapter1: { round1: "p1" } });

    const w = await post(port, "/api/winner", { chapter: 2, round: 3, winner: "pX" });
    assert.strictEqual(w.status, 200);
    assert.strictEqual(w.text, "Winner recorded successfully");
    const afterW = JSON.parse((await get(port, "/resource/json/winner.json")).text);
    assert.strictEqual(afterW.chapter2.round3, "pX");

    const created = await post(port, "/api/data/notes", { text: "hello" });
    assert.strictEqual(created.status, 200);
    const createdBody = JSON.parse(created.text);
    assert.strictEqual(createdBody.success, true);
    assert.ok(createdBody.data.id);
    const list = await get(port, "/api/data/notes");
    assert.strictEqual(JSON.parse(list.text)[createdBody.data.id].text, "hello");
    const single = await get(port, "/api/data/notes/" + createdBody.data.id);
    assert.strictEqual(JSON.parse(single.text).text, "hello");

    const noConfirm = await post(port, "/api/reset-winners", {});
    assert.strictEqual(noConfirm.status, 400);
    const reset = await post(port, "/api/reset-winners", { confirm: true });
    assert.strictEqual(reset.status, 200);
    assert.deepStrictEqual(JSON.parse((await get(port, "/resource/json/winner.json")).text), {});
  });
});

test("core-data-api：原型污染键拦截（/api/winners 非法键 400、/api/data 危险 id 段 400）", async () => {
  const db = createFakeDb();
  await withServer(dataApiApp(db), async (port) => {
    for (const key of ["__proto__", "constructor"]) {
      const r = await post(port, "/api/winners", JSON.parse(`{"${key}": {"polluted": 1}}`));
      assert.strictEqual(r.status, 400, key);
      assert.strictEqual(r.text, "非法键名");
    }
    assert.strictEqual({}.polluted, undefined, "不得污染 Object.prototype");

    const badId1 = await post(port, "/api/data/anything", { id: "__proto__.x", v: 1 });
    assert.strictEqual(badId1.status, 400);
    assert.deepStrictEqual(JSON.parse(badId1.text), { success: false, error: "id 含非法路径段" });
    const badId2 = await post(port, "/api/data/anything", { id: "a.constructor.b", v: 1 });
    assert.strictEqual(badId2.status, 400);
    assert.strictEqual({}.polluted, undefined);
  });
});

test("core-static-routes：/resource/json/:jsonfile 穿越拒绝 400、真实 JSON 文件 200", async () => {
  const app = createApp();
  const fakeCtx = {
    server: {
      route: (cb) => cb(app, { serverLog: () => {} }),
      sendFile: () => false,
      log: () => {},
    },
    db: { exists: () => false, get: () => ({ getState: () => ({}) }) },
    paths: {
      jsonDir: () => paths.jsonDir(),
      modulesDir: () => paths.modulesDir(),
      safeBasename: utils.safeBasename,
      safeJoin: utils.safeJoin,
    },
  };
  staticRoutesPlugin.apply(fakeCtx);
  const bad = dispatch(app, "GET", "/resource/json/..%2Fpackage.json");
  assert.strictEqual(bad.res.statusCode, 400);
  assert.strictEqual(bad.res.body(), "非法文件名");
  // 真实存在的数据文件（resource/json/musics_list_2.json）按 json 内容服务
  const ok = dispatch(app, "GET", "/resource/json/musics_list_2.json");
  assert.strictEqual(ok.res.statusCode, 200);
  assert.ok(Array.isArray(JSON.parse(ok.res.body())), "应返回 JSON 数组内容");
});

if (require.main === module) {
  runTests("server/core-plugins.test.js").then((code) => process.exit(code));
}
module.exports = { runTests };
