/**
 * web/ui.mjs 组件注册表单测 —— P11-B0/B1（§5.3 陷阱 7：内核改动必须有回归网）
 *
 * Cordis Service 化后全部用例使用真实 cordis Context + installUi(ctx)（不再用 fakeCtx）。
 * 覆盖：
 *   - installUi 返回 UiService（Service 子类，service 名 "ui"），ctx.ui 可正常取用
 *   - registerComponent 注册/覆盖、component(name) 取用、listComponents 快照、unregisterComponent
 *   - 两张表分离：页面 key 与组件名同名互不影响（页面表 register/unregister 不动组件表）
 *   - 所有权自动回收：插件 fiber 卸载 → 页面/组件自动注销；当前渲染页 cleanup + 清空容器；
 *     其他插件的登记不受影响
 *   - 覆盖注册保护：旧 owner 卸载不误删后注册者的页面/组件登记（含显式注销后重注册）
 *   - dispose()：卸载当前渲染（cleanup + current=null）、幂等、不清空注册表
 *   - 组件永不被 kernel 自动渲染：assemblePage 只渲染页面 key；组件仅在被显式取用后实例化
 *   - 既有 register/render/unregister 契约回归（占位、重复 render 先调旧 cleanup、cleanup 抛错不阻断）
 *
 * harness 跟随 server/test-lib；被测源为 .mjs，经动态 import() 加载；cordis 为真实依赖。
 */
const { test, runTests, assert } = require("../server/test-lib");

const importUi = () => import("./ui.mjs");
const importKernel = () => import("./kernel.mjs");
const importCordis = () => import("cordis");

/** 真实 cordis Context + installUi(ctx) */
async function makeUi() {
  const { Context } = await importCordis();
  const { installUi, UiService } = await importUi();
  const ctx = new Context();
  const ui = installUi(ctx);
  return { ctx, ui, UiService };
}

test("installUi：创建 UiService（Service 子类，service 名 ui）并挂到 ctx.ui", async () => {
  const { Service } = await importCordis();
  const { ctx, ui, UiService } = await makeUi();
  assert.ok(ui instanceof UiService, "installUi 返回 UiService 实例");
  assert.ok(ui instanceof Service, "UiService 继承 cordis Service");
  assert.strictEqual(ui.name, "ui", "service 名为 ui");
  assert.ok(ctx.ui instanceof UiService, "ctx.ui 经 Service 提供（traceable 代理）");
  assert.strictEqual(ctx.ui.name, "ui");
});

test("registerComponent/component：注册后可取用，未注册 → null", async () => {
  const { ctx, ui } = await makeUi();
  const factory = (host, props) => () => {};
  assert.strictEqual(ui.component("music-player"), null, "未注册 → null（页面据此优雅降级）");
  ui.registerComponent("music-player", factory);
  assert.strictEqual(ui.component("music-player"), factory, "取回的必须是注册时的函数本体");
  assert.strictEqual(ctx.ui.component("music-player"), factory, "经 ctx.ui 代理取用同一工厂");
  assert.strictEqual(ui.component("nope"), null);
  assert.strictEqual(ui.component(null), null, "非字符串名不抛错，返回 null");
  assert.strictEqual(ui.component(123), null);
});

test("registerComponent：同 name 后注册覆盖先注册（组件名自由，无 key 校验）", async () => {
  const { ui } = await makeUi();
  const first = () => "first";
  const second = () => "second";
  ui.registerComponent("draw-machine", first);
  ui.registerComponent("draw-machine", second);
  assert.strictEqual(ui.component("draw-machine"), second);
  assert.deepStrictEqual(ui.listComponents(), ["draw-machine"], "覆盖不新增条目");
});

test("registerComponent：非法参数直接抛错（fail fast，与 register 一致）", async () => {
  const { ui } = await makeUi();
  assert.throws(() => ui.registerComponent("", () => {}), /name/);
  assert.throws(() => ui.registerComponent("x", "not-a-function"), /factory/);
  assert.throws(() => ui.registerComponent(undefined, () => {}), /name/);
  assert.throws(() => ui.registerComponent("x", null), /factory/);
  assert.deepStrictEqual(ui.listComponents(), [], "非法调用不留残留");
});

test("listComponents：插入序 + 防御性拷贝（外部改动不回污染注册表）", async () => {
  const { ui } = await makeUi();
  ui.registerComponent("b", () => {});
  ui.registerComponent("a", () => {});
  const list = ui.listComponents();
  assert.deepStrictEqual(list, ["b", "a"], "返回插入序快照");
  list.push("ghost");
  list.length = 0;
  assert.deepStrictEqual(ui.listComponents(), ["b", "a"]);
});

test("unregisterComponent：只移除组件表条目，不影响页面表与其他组件；未知名称安全", async () => {
  const { ctx } = await makeUi();
  const pageComp = (el) => {
    el.innerHTML = "same-name-page";
  };
  ctx.ui.register({ key: "same-name", component: pageComp });
  ctx.ui.registerComponent("same-name", () => ({}));
  ctx.ui.registerComponent("keep", () => ({}));

  ctx.ui.unregisterComponent("same-name");
  assert.strictEqual(ctx.ui.component("same-name"), null, "unregisterComponent 后取不到");
  assert.deepStrictEqual(ctx.ui.listComponents(), ["keep"], "其他组件保留");

  const container = { innerHTML: "" };
  ctx.ui.render("same-name", null, container);
  assert.strictEqual(container.innerHTML, "same-name-page", "同名页面 key 不受影响");

  ctx.ui.unregisterComponent("never-existed"); // no-op，不抛错
  assert.deepStrictEqual(ctx.ui.listComponents(), ["keep"]);
});

test("两张表分离：同名页面 key 与组件名互不影响", async () => {
  const { ctx, ui } = await makeUi();
  const container = { innerHTML: "" };

  const pageComponent = (el) => {
    el.innerHTML = "<b>page</b>";
    return () => {};
  };
  const componentFactory = () => {};
  ui.register({ key: "music-player", component: pageComponent });
  ui.registerComponent("music-player", componentFactory);

  // 页面表：key 命中页面组件；组件表：name 命中工厂 —— 互不覆盖
  ui.render("music-player", null, container);
  assert.ok(container.innerHTML.includes("page"));
  assert.strictEqual(ui.component("music-player"), componentFactory);

  // 注销页面 key 只影响页面表（容器清空），组件表原样保留
  ui.unregister("music-player");
  assert.strictEqual(container.innerHTML, "");
  assert.strictEqual(ui.component("music-player"), componentFactory, "unregister 不得动组件表");

  // 反向：注册组件名与页面 key 同名不覆盖页面
  ui.register({ key: "drag", component: (el) => (el.innerHTML = "drag-page") });
  ui.registerComponent("drag", () => {});
  ui.render("drag", null, container);
  assert.strictEqual(container.innerHTML, "drag-page");
});

test("所有权：插件 fiber 卸载自动回收页面/组件；当前渲染页 cleanup + 清空容器；其他插件不受影响", async () => {
  const { ctx } = await makeUi();
  const container = { innerHTML: "" };
  let cleanups = 0;

  const pluginA = {
    name: "page-a",
    inject: ["ui"],
    apply(pctx) {
      pctx.ui.register({
        key: "auto-page",
        component: (el) => {
          el.innerHTML = "<p>auto-page</p>";
          return () => {
            cleanups += 1;
          };
        },
      });
      pctx.ui.registerComponent("auto-widget", () => {});
    },
  };
  const pluginB = {
    name: "page-b",
    inject: ["ui"],
    apply(pctx) {
      pctx.ui.registerComponent("other-widget", () => {});
      pctx.ui.register({ key: "other-page", component: (el) => (el.innerHTML = "other") });
    },
  };

  const fiberA = await ctx.plugin(pluginA);
  const fiberB = await ctx.plugin(pluginB);
  assert.ok(ctx.ui.component("auto-widget") !== null, "插件挂载后组件可经 ctx.ui 取用");

  ctx.ui.render("auto-page", null, container);
  assert.strictEqual(container.innerHTML, "<p>auto-page</p>");

  await fiberA.dispose();
  assert.strictEqual(cleanups, 1, "当前渲染页随所属 fiber 卸载先调用 cleanup");
  assert.strictEqual(container.innerHTML, "", "当前渲染页被自动注销后清空容器");
  assert.strictEqual(ctx.ui.component("auto-widget"), null, "组件随 fiber 卸载自动注销");
  assert.deepStrictEqual(ctx.ui.listComponents(), ["other-widget"], "其他插件的组件登记保留");
  assert.ok(ctx.ui.component("other-widget") !== null);

  const otherContainer = { innerHTML: "" };
  ctx.ui.render("other-page", null, otherContainer);
  assert.strictEqual(otherContainer.innerHTML, "other", "其他插件的页面登记保留");

  ctx.ui.render("auto-page", null, container);
  assert.strictEqual(
    container.innerHTML,
    '<div class="plugin-placeholder">插件未启用或未提供界面</div>',
    "页面被自动注销后渲染占位"
  );

  await fiberB.dispose();
  assert.strictEqual(ctx.ui.component("other-widget"), null);
  assert.deepStrictEqual(ctx.ui.listComponents(), []);
});

test("覆盖注册：旧 owner 卸载不误删后注册者的页面/组件登记（含显式注销后重注册）", async () => {
  const { ctx } = await makeUi();
  const withPlugin = (tag) => ({
    name: `plugin-${tag}`,
    inject: ["ui"],
    apply(pctx) {
      pctx.ui.register({ key: "shared", component: (el) => (el.innerHTML = `page:${tag}`) });
      pctx.ui.registerComponent("shared-widget", () => `factory:${tag}`);
    },
  });

  const fiberOld = await ctx.plugin(withPlugin("old"));
  const fiberNew = await ctx.plugin(withPlugin("new"));
  await fiberOld.dispose(); // 后注册覆盖先注册：旧 owner 卸载不得删新登记
  assert.strictEqual(ctx.ui.component("shared-widget")(), "factory:new");
  let container = { innerHTML: "" };
  ctx.ui.render("shared", null, container);
  assert.strictEqual(container.innerHTML, "page:new");

  // 显式注销后由新插件重新登记：旧 owner 保留的自动回收 effect 仍不得误删
  await fiberNew.dispose();
  const fiberEarlier = await ctx.plugin(withPlugin("earlier"));
  ctx.ui.unregister("shared");
  ctx.ui.unregisterComponent("shared-widget");
  const fiberLater = await ctx.plugin(withPlugin("later"));
  await fiberEarlier.dispose();
  assert.strictEqual(ctx.ui.component("shared-widget")(), "factory:later");
  container = { innerHTML: "" };
  ctx.ui.render("shared", null, container);
  assert.strictEqual(container.innerHTML, "page:later");

  await fiberLater.dispose();
  assert.strictEqual(ctx.ui.component("shared-widget"), null);
  assert.deepStrictEqual(ctx.ui.listComponents(), []);
  container = { innerHTML: "" };
  ctx.ui.render("shared", null, container);
  assert.ok(container.innerHTML.includes("插件未启用或未提供界面"));
});

test("dispose()：卸载当前渲染（cleanup + current=null）、幂等，且不清空页面/组件注册表", async () => {
  const { ctx, ui } = await makeUi();
  let cleanups = 0;
  let renders = 0;
  ctx.ui.register({
    key: "p",
    component: (el) => {
      renders += 1;
      el.innerHTML = `render-${renders}`;
      return () => {
        cleanups += 1;
      };
    },
  });
  ctx.ui.registerComponent("w", () => "w");

  const container = { innerHTML: "" };
  ctx.ui.render("p", null, container);
  assert.strictEqual(container.innerHTML, "render-1");

  ui.dispose();
  assert.strictEqual(cleanups, 1, "dispose 调用当前渲染 cleanup");
  ui.dispose();
  assert.strictEqual(cleanups, 1, "重复 dispose 幂等");

  ctx.ui.render("p", null, container);
  assert.strictEqual(renders, 2, "注册表未清空，可再次 render");
  assert.strictEqual(container.innerHTML, "render-2");
  assert.strictEqual(ctx.ui.component("w")(), "w", "组件表未清空");
  ui.dispose();
  assert.strictEqual(cleanups, 2);

  const fresh = await makeUi();
  fresh.ui.dispose(); // 无当前渲染也安全
  assert.deepStrictEqual(fresh.ui.listComponents(), []);
});

test("页面契约回归：重复 render 先调旧 cleanup；未注册 key 渲染占位；cleanup 抛错上报不阻断", async () => {
  const { ctx, ui } = await makeUi();
  const container = { innerHTML: "" };
  let cleanups = 0;
  ui.register({
    key: "a",
    component: (el) => {
      el.innerHTML = "A";
      return () => {
        cleanups += 1;
      };
    },
  });
  ui.register({ key: "b", component: (el) => (el.innerHTML = "B") });
  ui.render("a", null, container);
  ui.render("b", null, container);
  assert.strictEqual(cleanups, 1, "切 key 先调旧 cleanup");
  assert.strictEqual(container.innerHTML, "B");
  ui.render("ghost", null, container);
  assert.strictEqual(container.innerHTML, '<div class="plugin-placeholder">插件未启用或未提供界面</div>');
  assert.throws(() => ui.register({ component: () => {} }), /key/);
  assert.throws(() => ui.register({ key: "x", component: "bad" }), /key/);
  assert.throws(() => ui.register(), /key/);

  // 当前渲染被显式 unregister：先 cleanup 再清空容器
  ui.register({ key: "c", component: (el) => {
    el.innerHTML = "C";
    return () => {
      cleanups += 1;
    };
  } });
  ui.render("c", null, container);
  ui.unregister("c");
  assert.strictEqual(cleanups, 2);
  assert.strictEqual(container.innerHTML, "");

  // cleanup 抛错：console.error 上报但不阻断新渲染
  ctx.ui.register({
    key: "bad",
    component: (el) => {
      el.innerHTML = "bad";
      return () => {
        throw new Error("cleanup-boom");
      };
    },
  });
  ctx.ui.render("bad", null, container);
  const origError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    ctx.ui.render("b", null, container);
  } finally {
    console.error = origError;
  }
  assert.strictEqual(container.innerHTML, "B", "cleanup 抛错不阻断新渲染");
  assert.ok(logged.length >= 1, "cleanup 异常经 console.error 上报");
  assert.ok(/cleanup 失败/.test(String(logged[0][0])));
  assert.ok(logged[0][1] instanceof Error && /cleanup-boom/.test(logged[0][1].message));
});

test("组件永不被 kernel 自动渲染：未被取用 → 工厂零调用；被取用 → 由页面实例化", async () => {
  const { assemblePage } = await importKernel();
  const calls = { factory: 0, cleanup: 0, gotProps: null, gotHost: null, gotCtx: null };
  const hostEl = { id: "slot-music" };
  const container = {
    innerHTML: "",
    querySelector: (sel) => (sel === "[data-slot=music]" ? hostEl : null),
  };
  let registeredFactory = null;
  let pageAppliedCtx = null;

  // 组件库条目：pages 命中 drag 页，kind 为可选元数据（loader 忽略未知字段）
  const componentPlugin = {
    name: "component-music-player-front",
    inject: ["ui"],
    apply(ctx) {
      const factory = (host, props, innerCtx) => {
        calls.factory += 1;
        calls.gotHost = host;
        calls.gotProps = props;
        calls.gotCtx = innerCtx;
        return () => {
          calls.cleanup += 1;
        };
      };
      registeredFactory = factory;
      ctx.ui.registerComponent("music-player", factory);
    },
  };
  // 页面插件：显式取用组件（这是唯一的实例化途径）
  const pagePlugin = {
    name: "drag-front",
    inject: ["ui"],
    apply(ctx) {
      pageAppliedCtx = ctx;
      ctx.ui.register({
        key: "drag",
        component(el, meta) {
          const factory = ctx.ui.component("music-player");
          const cleanups = [];
          if (factory) cleanups.push(factory(el.querySelector("[data-slot=music]"), meta, ctx));
          return () => {
            while (cleanups.length) cleanups.pop()();
          };
        },
      });
    },
  };

  const { ctx, errors, dispose } = await assemblePage({
    moduleId: "drag",
    manifest: {
      plugins: [
        { target: "modules/component-music-player", kind: "component", pages: ["drag"], config: { rollTicks: 40 } },
        { target: "modules/drag", config: { players: ["p1", "p2"] } },
      ],
    },
    container,
    loadPlugin: async (id) => (id === "drag" ? pagePlugin : componentPlugin),
  });

  assert.strictEqual(errors.length, 0);
  assert.strictEqual(calls.factory, 1, "页面取用后恰好实例化一次");
  assert.strictEqual(calls.gotHost, hostEl, "host 由页面决定（组件只操作其内部）");
  assert.deepStrictEqual(calls.gotProps, { players: ["p1", "p2"] }, "props 由页面传入（meta = 本模块条目 config）");
  // 第三参 = 页面插件 ctx（真实 cordis ctx）；经该 ctx 的 ui 服务仍取到同一工厂（同一服务实例）
  assert.strictEqual(calls.gotCtx, pageAppliedCtx, "第三参 = 页面组件所在插件 ctx");
  assert.strictEqual(calls.gotCtx.fiber.uid >= 1, true, "该 ctx 属于真实插件 fiber");
  assert.strictEqual(calls.gotCtx.ui.component("music-player"), registeredFactory, "可继续用同一 ui 服务");

  // 页面重渲染 → 页面 cleanup 链式调用组件 cleanup（组件不会自己消失）
  ctx.ui.render("drag", null, container);
  assert.strictEqual(calls.cleanup, 1, "重渲染必须先回收组件实例");
  assert.strictEqual(calls.factory, 2);

  // 组件未被任何页面取用的场景：只装组件库条目 → 页面渲染占位、工厂零调用
  const container2 = { innerHTML: "" };
  const before = calls.factory;
  const second = await assemblePage({
    moduleId: "drag",
    manifest: { plugins: [{ target: "modules/component-music-player", kind: "component", pages: ["drag"] }] },
    container: container2,
    loadPlugin: async () => componentPlugin,
  });
  assert.strictEqual(calls.factory, before, "kernel 不自动实例化组件（页面未取用 = 零调用）");
  assert.ok(container2.innerHTML.includes("插件未启用或未提供界面"), "仅组件条目的页面按占位降级");

  await dispose();
  await second.dispose();
});

if (require.main === module) {
  runTests("web/ui.test.js").then((code) => process.exit(code));
}
module.exports = { runTests };
