/**
 * server/cordis/services/modules.js — ctx.modules 单元测试（真实 cordis Context / Service 版）
 *
 * 覆盖：registerPage/unregister/list/get；按 id 去重（后注册者优先）；7 字段投影一致性；
 * 缺省值与假值字段归一；副本隔离；注册序不自动排序；以及服务化新增的：
 *   - 所有权：插件经 ctx.modules 注册的页面随 fiber.dispose 自动注销（接口直接调用不绑）
 *   - 覆盖保护：后者覆盖后，先注册方卸载不误删后注册方的条目
 *   - 首见序墓碑：注销后重注册回到原位置
 */
const { test, runTests, assert } = require("../../test-lib");
const { Context } = require("cordis");
const { installModules } = require("./modules");

function makeCtx() {
  const ctx = new Context();
  const service = installModules(ctx);
  return { ctx, service };
}

test("installModules 向真实 cordis Context provide 服务（ctx.modules 可调用全套 API）", () => {
  const { ctx, service } = makeCtx();
  assert.ok(ctx.modules);
  for (const k of ["registerPage", "unregister", "list", "get"]) {
    assert.strictEqual(typeof ctx.modules[k], "function");
    assert.strictEqual(typeof service[k], "function");
  }
});

test("list() 输出 7 字段投影且键序与 module-routes 投影一致", () => {
  const { service } = makeCtx();
  service.registerPage({ id: "drag", name: "拖拽" });
  const [item] = service.list();
  assert.deepStrictEqual(Object.keys(item), [
    "id", "name", "description", "icon", "nav", "order", "route",
  ]);
  assert.deepStrictEqual(item, {
    id: "drag", name: "拖拽", description: "", icon: "", nav: [], order: 0,
    route: "/m/drag/",
  });
});

test("完整字段原样投影；route 恒按 /m/<id>/ 生成", () => {
  const { service } = makeCtx();
  service.registerPage({
    id: "gb", name: "团体赛", description: "desc", icon: "puzzle",
    nav: ["select"], order: 5,
  });
  assert.deepStrictEqual(service.list(), [{
    id: "gb", name: "团体赛", description: "desc", icon: "puzzle",
    nav: ["select"], order: 5, route: "/m/gb/",
  }]);
});

test("get() 返回原始元数据（无投影缺省值），未知 id 返回 null", () => {
  const { service } = makeCtx();
  service.registerPage({ id: "raw", name: "R" });
  const raw = service.get("raw");
  assert.strictEqual(raw.route, undefined);
  assert.strictEqual(raw.description, undefined);
  assert.strictEqual(service.get("nope"), null);
});

test("按 id 去重：后注册者覆盖且保持原插入位", () => {
  const { service } = makeCtx();
  service.registerPage({ id: "a", name: "A" });
  service.registerPage({ id: "m", name: "桥接条目", nav: ["select"] });
  service.registerPage({ id: "b", name: "B" });
  service.registerPage({ id: "m", name: "插件注册" });
  const list = service.list();
  assert.strictEqual(list.length, 3);
  assert.deepStrictEqual(list.map((m) => m.id), ["a", "m", "b"]);
  assert.strictEqual(list[1].name, "插件注册");
  assert.deepStrictEqual(list[1].nav, []); // 整条覆盖，不残留旧字段
});

test("registerPage 缺 meta 或缺 id 抛错", () => {
  const { service } = makeCtx();
  assert.throws(() => service.registerPage(null), /meta\.id/);
  assert.throws(() => service.registerPage({ name: "no-id" }), /meta\.id/);
});

test("unregister 移除条目：list 清空、get 回落 null、重复 unregister 为 no-op", () => {
  const { service } = makeCtx();
  service.registerPage({ id: "x", name: "X" });
  service.unregister("x");
  assert.deepStrictEqual(service.list(), []);
  assert.strictEqual(service.get("x"), null);
  service.unregister("x");
  assert.deepStrictEqual(service.list(), []);
});

test("registerPage 存副本：外部改写原 meta 对象不影响清单输出", () => {
  const { service } = makeCtx();
  const meta = { id: "copy", name: "before" };
  service.registerPage(meta);
  meta.name = "after";
  assert.strictEqual(service.list()[0].name, "before");
});

test("假值字段归一：nav:null→[]、order:null→0、description:null→''（list 层，get 层保持原值）", () => {
  const { service } = makeCtx();
  service.registerPage({ id: "falsy", name: "F", nav: null, order: null, description: null, icon: null });
  assert.deepStrictEqual(service.list()[0], {
    id: "falsy", name: "F", description: "", icon: "", nav: [], order: 0,
    route: "/m/falsy/",
  });
  assert.strictEqual(service.get("falsy").nav, null);
});

test("order 参与输出但不自动排序：list 保持注册序（导航排序由消费方负责）", () => {
  const { service } = makeCtx();
  service.registerPage({ id: "late", name: "L", order: 1 });
  service.registerPage({ id: "early", name: "E", order: 100 });
  assert.deepStrictEqual(service.list().map((m) => m.id), ["late", "early"]);
});

test("所有权：经 ctx.modules.registerPage 注册的页面随调用方 fiber.dispose 自动注销", async () => {
  const { ctx } = makeCtx();
  const fiber = await ctx.plugin({
    name: "page-owner",
    inject: ["modules"],
    apply(c) {
      c.modules.registerPage({ id: "owned", name: "Owned" });
    },
  });
  assert.strictEqual(ctx.modules.get("owned").name, "Owned");
  await fiber.dispose();
  assert.strictEqual(ctx.modules.get("owned"), null);
  assert.deepStrictEqual(ctx.modules.list(), []);
});

test("覆盖保护：后者覆盖注册后，先注册方卸载不得误删后注册方条目", async () => {
  const { ctx } = makeCtx();
  const first = await ctx.plugin({
    name: "first", inject: ["modules"],
    apply(c) { c.modules.registerPage({ id: "same", name: "First" }); },
  });
  const second = await ctx.plugin({
    name: "second", inject: ["modules"],
    apply(c) { c.modules.registerPage({ id: "same", name: "Second" }); },
  });
  await first.dispose();
  assert.strictEqual(ctx.modules.get("same").name, "Second");
  await second.dispose();
  assert.strictEqual(ctx.modules.get("same"), null);
});

test("首见序墓碑：注销后重注册回到原位置（禁用→启用不改变 /api/modules 序）", async () => {
  const { ctx } = makeCtx();
  const a = await ctx.plugin({ name: "pa", inject: ["modules"], apply(c) { c.modules.registerPage({ id: "a", name: "A" }); } });
  const b = await ctx.plugin({ name: "pb", inject: ["modules"], apply(c) { c.modules.registerPage({ id: "b", name: "B" }); } });
  await ctx.plugin({ name: "pc", inject: ["modules"], apply(c) { c.modules.registerPage({ id: "c", name: "C" }); } });
  await a.dispose();
  assert.deepStrictEqual(ctx.modules.list().map((m) => m.id), ["b", "c"]);
  await ctx.plugin({ name: "pa2", inject: ["modules"], apply(c) { c.modules.registerPage({ id: "a", name: "A2" }); } });
  assert.deepStrictEqual(ctx.modules.list().map((m) => m.id), ["a", "b", "c"]);
  await b.dispose();
});

if (require.main === module) {
  runTests("server/cordis/services/modules.test.js").then((code) => process.exit(code));
}
module.exports = { runTests };
