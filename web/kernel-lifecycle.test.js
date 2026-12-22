/**
 * 前端内核生命周期单测（Cordis Service 化 · task-1）
 *
 * 覆盖：
 *   - createFrontendRoot：ui/api/state 三个内置服务均为 Cordis Service 实例，插件可注入使用
 *   - assemblePage：PENDING fiber（inject 未提供，含 array / object 形态）记入 errors、
 *     不挂起、不被留在已装配集合（registry 无残留），后续插件照常装配渲染
 *   - assemblePage().dispose()：先 ui.dispose 卸载当前渲染，再逆序释放已挂 fiber；幂等；
 *     重复装配可用
 *   - 动态 provide：后挂 provider 经 ctx.provide 提供依赖后，先挂的 PENDING 依赖方被唤醒执行
 *   - state：插件 ctx 内 set 时广播经 root ctx 发出，root 监听可收到 { key, val }
 *
 * 全部使用真实 cordis Context / Service 与真实 assemblePage（仅 loadPlugin 注入假插件）。
 */
const { test, runTests, assert } = require("../server/test-lib");

const importKernel = () => import("./kernel.mjs");
const importUi = () => import("./ui.mjs");
const importApi = () => import("./api.mjs");
const importState = () => import("./state.mjs");
const importCordis = () => import("cordis");

/** 最小 fake container（ui.render 只依赖 innerHTML 属性，无需真实 DOM） */
function fakeContainer() {
  return { innerHTML: "" };
}

test("createFrontendRoot：ui/api/state 均为 Cordis Service，插件可注入并拿到正确实例", async () => {
  const { createFrontendRoot } = await importKernel();
  const { UiService } = await importUi();
  const { ApiService } = await importApi();
  const { StateService } = await importState();
  const { Service, FiberState } = await importCordis();

  const ctx = createFrontendRoot();
  assert.ok(ctx.ui instanceof UiService && ctx.ui instanceof Service, "ctx.ui 是 UiService/Service");
  assert.ok(ctx.api instanceof ApiService && ctx.api instanceof Service, "ctx.api 是 ApiService/Service");
  assert.ok(ctx.state instanceof StateService && ctx.state instanceof Service, "ctx.state 是 StateService/Service");

  let seen = null;
  const fiber = await ctx.plugin({
    name: "services-probe",
    inject: ["ui", "api", "state"],
    apply(pctx) {
      seen = {
        ui: pctx.ui instanceof UiService,
        api: pctx.api instanceof ApiService,
        state: pctx.state instanceof StateService,
        uid: pctx.fiber.uid,
      };
      assert.strictEqual(pctx.ui.name, "ui");
      assert.strictEqual(pctx.api.name, "api");
      assert.strictEqual(pctx.state.name, "state");
    },
  });
  assert.strictEqual(fiber.state, FiberState.ACTIVE);
  assert.deepStrictEqual(seen, { ui: true, api: true, state: true, uid: fiber.uid });
  assert.ok(fiber.uid >= 1, "插件 fiber uid 从 1 递增");
  await fiber.dispose();
});

test("assemblePage：PENDING fiber 记错不挂起、dispose 无残留；后续插件照常装配渲染", async () => {
  const { assemblePage } = await importKernel();
  const { FiberState } = await importCordis();
  const container = fakeContainer();
  const events = [];

  const pendingArray = {
    name: "pending-array",
    inject: ["ui", "ghostA"],
    apply() {
      events.push("pending-array:applied");
    },
  };
  const pendingObject = {
    name: "pending-object",
    inject: { ghostB: null },
    apply() {
      events.push("pending-object:applied");
    },
  };
  const okPlugin = {
    name: "ok-front",
    inject: ["ui"],
    apply(pctx) {
      events.push("ok:applied");
      pctx.ui.register({
        key: "drag",
        component: (el) => {
          el.innerHTML = "<div data-ok='1'>ok-page</div>";
          events.push("ok:rendered");
        },
      });
    },
  };

  const plugins = {
    "pending-array": pendingArray,
    "pending-object": pendingObject,
    ok: okPlugin,
  };
  const manifest = {
    plugins: [
      { target: "modules/pending-array", pages: ["drag"] },
      { target: "modules/pending-object", pages: ["drag"] },
      { target: "modules/ok", pages: ["drag"] },
    ],
  };
  const logs = [];
  const { ctx, errors, dispose } = await assemblePage({
    moduleId: "drag",
    manifest,
    container,
    log: (m) => logs.push(m),
    loadPlugin: async (id) => plugins[id],
  });

  assert.strictEqual(typeof dispose, "function", "返回 dispose()");
  assert.strictEqual(errors.length, 2, "两个 PENDING 各记一条 error，不挂起");
  const messages = errors.map((e) => e.message);
  const unmetOf = (msg) => {
    const m = /依赖未提供: ([^（]*)/.exec(msg);
    return m ? m[1] : null;
  };
  assert.ok(messages[0].includes("pending-array"), "array 形态 error 含插件 id");
  assert.strictEqual(unmetOf(messages[0]), "ghostA", "array 形态未满足名单只列 ghostA（已提供的 ui 不列入）");
  assert.ok(messages[1].includes("pending-object"), "object 形态 error 含插件 id");
  assert.strictEqual(unmetOf(messages[1]), "ghostB", "object 形态未满足名单 ghostB");
  assert.ok(logs.length >= 2, "失败均经 log 上报");

  assert.deepStrictEqual(events, ["ok:applied", "ok:rendered"], "PENDING 插件未执行 apply；后续插件正常装配渲染");
  assert.ok(container.innerHTML.includes("ok-page"));
  assert.strictEqual(ctx.registry.has(pendingArray), false, "PENDING fiber 已 dispose：array 无 registry 残留");
  assert.strictEqual(ctx.registry.has(pendingObject), false, "PENDING fiber 已 dispose：object 无 registry 残留");
  assert.strictEqual(ctx.registry.has(okPlugin), true, "成功挂载的插件保留");

  assert.ok(errors.every((e) => e instanceof Error && e.message.length > 0), "errors 全部为 Error 实例");

  await dispose();
  assert.strictEqual(ctx.registry.has(okPlugin), false, "dispose 释放成功挂载的 fiber");
  assert.strictEqual(ctx.registry.size, 0, "registry 清空");
  // 插件 fiber 卸载 → 页面登记自动回收 → 重新 render 占位
  const after = fakeContainer();
  ctx.ui.render("drag", null, after);
  assert.strictEqual(after.innerHTML, '<div class="plugin-placeholder">插件未启用或未提供界面</div>');
  assert.strictEqual(FiberState.PENDING, 0);
});

test("assemblePage().dispose()：先卸载当前渲染，再逆序释放已挂 fiber；幂等且可重复装配", async () => {
  const { assemblePage } = await importKernel();
  const order = [];

  const pluginA = {
    name: "stage-a",
    inject: ["ui"],
    apply(pctx) {
      order.push("mount:a");
      pctx.effect(() => () => order.push("unmount:a"));
    },
  };
  const pluginB = {
    name: "stage-b",
    inject: ["ui"],
    apply(pctx) {
      order.push("mount:b");
      pctx.ui.register({
        key: "drag",
        component: (el) => {
          el.innerHTML = "<p data-page='b'>page-b</p>";
          order.push("render:b");
          return () => order.push("cleanup:page");
        },
      });
      pctx.effect(() => () => order.push("unmount:b"));
    },
  };
  const plugins = { a: pluginA, b: pluginB };
  const manifest = {
    plugins: [
      { target: "modules/a", pages: ["drag"] },
      { target: "modules/b", pages: ["drag"] },
    ],
  };

  const container = fakeContainer();
  const first = await assemblePage({ moduleId: "drag", manifest, container, loadPlugin: async (id) => plugins[id] });
  assert.strictEqual(first.errors.length, 0);
  assert.deepStrictEqual(order, ["mount:a", "mount:b", "render:b"]);
  assert.ok(container.innerHTML.includes("page-b"));

  await first.dispose();
  assert.deepStrictEqual(
    order,
    ["mount:a", "mount:b", "render:b", "cleanup:page", "unmount:b", "unmount:a"],
    "dispose 顺序：ui 当前渲染 cleanup → b 卸载 → a 卸载（逆序）"
  );
  const afterFirstDispose = [...order];
  await first.dispose();
  assert.deepStrictEqual(order, afterFirstDispose, "重复 dispose 幂等（无重复释放）");
  assert.strictEqual(first.ctx.registry.size, 0, "全部已挂 fiber 已释放");

  // 内核可重复装配（同一批插件对象再次装配）
  const container2 = fakeContainer();
  const second = await assemblePage({ moduleId: "drag", manifest, container: container2, loadPlugin: async (id) => plugins[id] });
  assert.strictEqual(second.errors.length, 0);
  assert.ok(container2.innerHTML.includes("page-b"), "重复装配正常渲染");
  assert.deepStrictEqual(
    order.slice(afterFirstDispose.length),
    ["mount:a", "mount:b", "render:b"],
    "重复装配重新挂载并渲染"
  );
  const beforeSecondDispose = [...order];
  await second.dispose();
  assert.deepStrictEqual(
    order.slice(beforeSecondDispose.length),
    ["cleanup:page", "unmount:b", "unmount:a"],
    "第二次装配的 dispose 同样按序释放"
  );
});

test("动态 provide：后挂 provider 提供依赖后，先挂的 PENDING 依赖方被唤醒", async () => {
  const { createFrontendRoot } = await importKernel();
  const { FiberState } = await importCordis();
  const ctx = createFrontendRoot();
  const events = [];

  const consumer = {
    name: "late-consumer",
    inject: ["lateService"],
    apply(pctx) {
      events.push(`consumer:${pctx.lateService.value}`);
    },
  };
  const consumerFiber = await ctx.plugin(consumer);
  assert.strictEqual(consumerFiber.state, FiberState.PENDING, "依赖未提供时 await 立即返回且保持 PENDING");
  assert.deepStrictEqual(events, [], "依赖方尚未 execute");

  const provider = {
    name: "late-provider",
    apply(pctx) {
      pctx.provide("lateService", { value: 42 });
      events.push("provider:applied");
    },
  };
  const providerFiber = await ctx.plugin(provider);
  assert.strictEqual(providerFiber.state, FiberState.ACTIVE);
  await consumerFiber.await();
  assert.strictEqual(consumerFiber.state, FiberState.ACTIVE, "provider 激活后依赖方被唤醒到 ACTIVE");
  assert.deepStrictEqual(events, ["provider:applied", "consumer:42"]);

  await consumerFiber.dispose();
  await providerFiber.dispose();
});

test("state：插件 ctx 内 set 时由 root ctx 广播 state:changed，root 监听可收到", async () => {
  const { createFrontendRoot } = await importKernel();
  const ctx = createFrontendRoot();
  const rootSeen = [];
  const pluginSeen = [];
  ctx.on("state:changed", (p) => rootSeen.push(p));

  const fiber = await ctx.plugin({
    name: "state-writer",
    inject: ["state"],
    apply(pctx) {
      pctx.on("state:changed", (p) => pluginSeen.push(p));
      pctx.state.set("phase", "ready");
      assert.strictEqual(pctx.state.get("phase"), "ready");
    },
  });

  assert.deepStrictEqual(rootSeen, [{ key: "phase", val: "ready" }], "插件内 set 广播到达 root 监听");
  assert.deepStrictEqual(pluginSeen, [{ key: "phase", val: "ready" }], "插件自身监听同样收到");

  ctx.state.set("phase", "done");
  assert.deepStrictEqual(rootSeen, [
    { key: "phase", val: "ready" },
    { key: "phase", val: "done" },
  ]);
  assert.strictEqual(ctx.state.get("phase"), "done");
  await fiber.dispose();
});

if (require.main === module) {
  runTests("web/kernel-lifecycle.test.js").then((code) => process.exit(code));
}
module.exports = { runTests };
