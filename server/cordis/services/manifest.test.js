/**
 * server/cordis/services/manifest.js — ctx.manifest 单元测试
 *
 * 隔离：在 <workspace>/.tmp 下建临时清单目录，经 fake pathsService 注入路径；
 * 覆盖：read/entries/entryIdOf/metaByTarget(label/group)、mutateBackend（只改目标条目、
 * 保留未知字段与其它条目、字符串条目升级、2 空格+尾换行、无 .tmp 残留）、missing 错误、
 * mutateFront 错误文案、损坏后端清单退回内存快照兜底、backendManifestPath 改道覆盖。
 */
const fs = require("fs");
const path = require("path");
const { test, runTests, assert } = require("../../test-lib");
const { Context } = require("cordis");
const { installManifest } = require("./manifest");

const TMP_ROOT = path.join(__dirname, "..", "..", "..", ".tmp");
fs.mkdirSync(TMP_ROOT, { recursive: true });

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "manifest-"));
  const backendPath = path.join(dir, "plugins.json");
  const frontPath = path.join(dir, "front.json");
  fs.writeFileSync(backendPath, JSON.stringify({
    provider: { server: "y-router", db: "sqlite" },
    custom: "keep-me",
    plugins: [
      { target: "modules/a", enabled: true, config: { x: 1 }, extra: "keep" },
      "modules/b",
      { target: "modules/c", enabled: false, label: "C 插件", group: { name: "主题C", members: ["c2"] } },
    ],
  }, null, 2) + "\n");
  fs.writeFileSync(frontPath, JSON.stringify({
    provider: { ui: "dom" },
    plugins: [
      { target: "modules/comp", enabled: true, kind: "component", pages: ["a"], label: "组件", group: { name: "主题组" } },
      { target: "modules/a", enabled: true },
    ],
  }, null, 2) + "\n");
  const pathsService = {
    backendManifestPath: () => backendPath,
    frontManifestPath: () => frontPath,
  };
  const ctx = new Context();
  installManifest(ctx, { pathsService });
  return { dir, backendPath, frontPath, ctx, pathsService };
}

test("readBackend/readFront/entriesOf/entryIdOf/metaByTarget：读取与投影", () => {
  const f = makeFixture();
  try {
    const backend = f.ctx.manifest.readBackend();
    assert.strictEqual(backend.provider.server, "y-router");
    assert.strictEqual(f.ctx.manifest.entriesOf(backend).length, 3);
    assert.strictEqual(f.ctx.manifest.entryIdOf("modules/b"), "b");
    assert.strictEqual(f.ctx.manifest.entryIdOf({ target: "modules/a" }), "a");
    assert.strictEqual(f.ctx.manifest.entryIdOf(null), null);
    assert.deepStrictEqual(f.ctx.manifest.metaByTarget(backend), {
      c: { label: "C 插件", group: { name: "主题C", members: ["c2"] } },
    });
    const front = f.ctx.manifest.readFront();
    assert.deepStrictEqual(f.ctx.manifest.metaByTarget(front), {
      comp: { label: "组件", group: { name: "主题组" } },
    });
    assert.deepStrictEqual(f.ctx.manifest.entriesOf(null), []);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("mutateBackend：只改目标条目、保留其它字段/条目/字符串条目并升级、原子写无 .tmp 残留", () => {
  const f = makeFixture();
  try {
    const r = f.ctx.manifest.mutateBackend("b", (entry) => { entry.enabled = false; entry.config = { n: 2 }; });
    assert.deepStrictEqual(r, { ok: true, persisted: true });
    const raw = fs.readFileSync(f.backendPath, "utf8");
    assert.ok(raw.endsWith("\n"), "应保留尾换行");
    assert.ok(raw.includes('\n  "custom": "keep-me"'), "顶层未知字段应保留");
    const parsed = JSON.parse(raw);
    assert.deepStrictEqual(parsed.plugins[0], { target: "modules/a", enabled: true, config: { x: 1 }, extra: "keep" });
    assert.deepStrictEqual(parsed.plugins[1], { target: "modules/b", enabled: false, config: { n: 2 } });
    assert.deepStrictEqual(parsed.plugins[2].label, "C 插件");
    assert.strictEqual(fs.existsSync(f.backendPath + ".tmp"), false, "不得残留临时文件");
    // 重新读盘（非内存快照）修改 a
    const r2 = f.ctx.manifest.mutateBackend("a", (entry) => { entry.enabled = false; });
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(JSON.parse(fs.readFileSync(f.backendPath, "utf8")).plugins[0].enabled, false);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("mutateBackend：条目不存在 → 明确错误；前端清单缺失/坏文件 → 错误文案", () => {
  const f = makeFixture();
  try {
    const miss = f.ctx.manifest.mutateBackend("nope", () => {});
    assert.strictEqual(miss.ok, false);
    assert.strictEqual(miss.error, "清单中不存在插件 nope");
    const fmiss = f.ctx.manifest.mutateFront("nope", () => {});
    assert.strictEqual(fmiss.ok, false);
    assert.strictEqual(fmiss.error, "前端清单中不存在 nope");
    fs.writeFileSync(f.frontPath, "{bad json", "utf8");
    const bad = f.ctx.manifest.mutateFront("a", () => {});
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.error, "front.json 读取失败");
    assert.strictEqual(f.ctx.manifest.readFront(), null);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("mutateFront：只改目标条目的 enabled 并整包写回（label/group/pages 保留）", () => {
  const f = makeFixture();
  try {
    const r = f.ctx.manifest.mutateFront("comp", (entry) => { entry.enabled = false; });
    assert.deepStrictEqual(r, { ok: true, persisted: true });
    const front = JSON.parse(fs.readFileSync(f.frontPath, "utf8"));
    assert.strictEqual(front.plugins[0].enabled, false);
    assert.strictEqual(front.plugins[0].label, "组件");
    assert.deepStrictEqual(front.plugins[0].pages, ["a"]);
    assert.strictEqual(front.plugins[1].target, "modules/a");
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("损坏的后端清单：mutate 退回最近一次成功读取的内存快照整包写回（不丢操作）", () => {
  const f = makeFixture();
  const origError = console.error;
  console.error = () => {};
  try {
    assert.ok(f.ctx.manifest.readBackend(), "先成功读取建立快照");
    fs.writeFileSync(f.backendPath, "{corrupt", "utf8");
    assert.strictEqual(f.ctx.manifest.readBackend(), null);
    const r = f.ctx.manifest.mutateBackend("a", (entry) => { entry.enabled = false; });
    assert.strictEqual(r.ok, true);
    const parsed = JSON.parse(fs.readFileSync(f.backendPath, "utf8"));
    assert.strictEqual(parsed.plugins[0].enabled, false);
    assert.strictEqual(parsed.custom, "keep-me");
  } finally {
    console.error = origError;
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("backendManifestPath 改道：deps.backendManifestPath 优先于 pathsService（selfcheck 临时副本语义）", () => {
  const f = makeFixture();
  try {
    const copy = path.join(f.dir, "copy-plugins.json");
    fs.copyFileSync(f.backendPath, copy);
    const ctx = new Context();
    const pathsService = { backendManifestPath: () => f.backendPath, frontManifestPath: () => f.frontPath };
    installManifest(ctx, { pathsService, backendManifestPath: copy });
    assert.strictEqual(ctx.manifest.backendPath(), copy);
    const r = ctx.manifest.mutateBackend("a", (entry) => { entry.enabled = false; });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(JSON.parse(fs.readFileSync(copy, "utf8")).plugins[0].enabled, false);
    assert.strictEqual(JSON.parse(fs.readFileSync(f.backendPath, "utf8")).plugins[0].enabled, true, "原清单不得被改");
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

if (require.main === module) {
  runTests("server/cordis/services/manifest.test.js").then((code) => process.exit(code));
}
module.exports = { runTests };
