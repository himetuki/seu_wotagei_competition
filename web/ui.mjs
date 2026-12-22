/**
 * 内置服务 ctx.ui —— 页面注册表 + 组件注册表（P3a / P11-B1 / Cordis Service 化）
 *
 * UiService extends Service（service 名 "ui"），由 installUi(ctx) 创建并挂到传入 ctx。
 * 通过 ctx.ui.method(...) 调用时，Cordis traceable proxy 会把 this.ctx 绑定为调用方 ctx，
 * 因此：
 *   - this.ctx.fiber 即调用方插件 fiber（root 直接调用时为 root fiber，uid=0）；
 *   - this.ctx.effect(() => () => 回收) 挂到调用方 fiber，fiber 卸载时自动执行。
 *
 * ctx.ui 公开 API：
 *   // ---- 页面表（kernel 按 URL 自动渲染，key 必须 = 模块 id）----
 *   register({ key, component }),  // component: (el, meta, ctx) => cleanup|void；同 key 后载覆盖先载
 *   unregister(key),
 *   render(key, meta, container),  // 未注册 → 占位提示；重复 render 先调旧 cleanup
 *
 *   // ---- 组件表（页面显式取用，永不被 kernel 自动渲染）----
 *   registerComponent(name, factory), // name: string；同 name 后注册覆盖先注册
 *   unregisterComponent(name),
 *   component(name),                  // -> factory | null
 *   listComponents(),                 // -> string[]（插入序快照）
 *
 *   // ---- 生命周期 ----
 *   dispose(),                        // 卸载当前渲染（cleanup + current=null），幂等；不清空注册表
 *
 * 所有权与自动回收：每次 register/registerComponent 记录调用方 fiber 作为 owner，并登记
 * 一个 effect。fiber 卸载时仅当表中当前登记仍属该 owner 才移除（后注册覆盖先注册时，
 * 先插件卸载不会误删后插件的登记）。页面被自动注销且正是当前渲染时：先调 cleanup、再清空容器。
 * root 上下文直接注册（uid=0）随 root fiber 存续，保留到下一次 render 或显式 unregister。
 *
 * ★ 两张表分离（P11 §3 问 2）：页面表 key = 模块 id，组件表 name 自由命名，**互不覆盖**。
 *   组件类插件在 apply 阶段只做 registerComponent，实例化一律由页面 component 显式完成：
 *   const f = ctx.ui.component("music-player") → f(host, props, ctx)。
 *   组件工厂抛错时的降级由调用方负责（页面按 `if (!factory) return` 优雅跳过缺失组件）。
 *   render 契约：同一 container 只保留一份活动组件，新 render 前先调用上一个 component
 *   返回的 cleanup（异常吞掉并上报，不阻断新渲染）；第三参沿用安装期 ctx（与既有行为一致）。
 */
import { Service } from "cordis";

export class UiService extends Service {
  constructor(ctx, deps = {}) {
    super(ctx, "ui");
    this.installCtx = ctx; // render 第三参（与旧实现捕获的 ctx 一致）
    this.deps = deps || {};
    this.pages = new Map(); // key -> { component, owner }
    this.components = new Map(); // name -> { factory, owner }
    this.current = null; // { key, cleanup, container }
  }

  /** 卸载当前渲染：调用 cleanup 置 current=null（cleanup 异常上报但不阻断） */
  cleanupCurrent() {
    if (!this.current) return;
    const { cleanup } = this.current;
    this.current = null;
    if (typeof cleanup === "function") {
      try {
        cleanup();
      } catch (e) {
        console.error("[web/ui] 组件 cleanup 失败:", e);
      }
    }
  }

  /** 注销页面；owner 给定时仅当当前登记仍属该 owner；若为当前渲染则 cleanup + 清空容器 */
  _dropPage(key, owner) {
    const entry = this.pages.get(key);
    if (!entry) return false;
    if (owner !== undefined && entry.owner !== owner) return false;
    this.pages.delete(key);
    if (this.current && this.current.key === key) {
      const { container } = this.current;
      this.cleanupCurrent();
      if (container) container.innerHTML = ""; // 组件已注销，不同步清空会残留失效 DOM
    }
    return true;
  }

  // ---------- 页面表 ----------
  register({ key, component } = {}) {
    if (!key || typeof component !== "function") {
      throw new Error("ctx.ui.register({ key, component }) 需要 key 与 component 函数");
    }
    const owner = this.ctx.fiber;
    this.pages.set(key, { component, owner });
    this.ctx.effect(() => () => {
      this._dropPage(key, owner);
    });
  }

  unregister(key) {
    this._dropPage(key);
  }

  render(key, meta, container) {
    if (!container) return;
    this.cleanupCurrent();
    const entry = key != null ? this.pages.get(key) : null;
    const component = entry ? entry.component : null;
    if (!component) {
      container.innerHTML = '<div class="plugin-placeholder">插件未启用或未提供界面</div>';
      return;
    }
    const cleanup = component(container, meta, this.installCtx);
    this.current = { key, cleanup: typeof cleanup === "function" ? cleanup : null, container };
  }

  // ---------- 组件表（读写分离，读接口返回快照/工厂本体） ----------
  registerComponent(name, factory) {
    if (typeof name !== "string" || !name || typeof factory !== "function") {
      throw new Error("ctx.ui.registerComponent(name, factory) 需要 name 字符串与 factory 函数");
    }
    const owner = this.ctx.fiber;
    this.components.set(name, { factory, owner });
    this.ctx.effect(() => () => {
      const entry = this.components.get(name);
      if (!entry || entry.owner !== owner) return;
      this.components.delete(name);
    });
  }

  unregisterComponent(name) {
    this.components.delete(name);
  }

  /** 取组件工厂：未注册/非字符串名 → null（调用方据此优雅降级，不抛错） */
  component(name) {
    const entry = typeof name === "string" ? this.components.get(name) : undefined;
    return entry && typeof entry.factory === "function" ? entry.factory : null;
  }

  /** 已注册组件名快照（插入序，防御性拷贝：调用方改动不回污染注册表） */
  listComponents() {
    return [...this.components.keys()];
  }

  /** 卸载当前渲染（幂等）；不触碰注册表（注册随各自 fiber 卸载回收） */
  dispose() {
    this.cleanupCurrent();
  }
}

export function installUi(ctx, deps = {}) {
  return new UiService(ctx, deps);
}
