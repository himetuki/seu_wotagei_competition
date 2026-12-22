/**
 * 内置服务 ctx.modules —— /api/modules 与 /m/:id 的元数据源（Service 版）
 *
 * ctx.modules = {
 *   registerPage({ id, name, description, icon, nav, order }),
 *   unregister(id),
 *   list(),     // 按首见注册序输出，投影与既有 /api/modules 逐字段一致
 *   get(id),    // 按 id 查询单条（未注册返回 null）
 * }
 *
 * 去重：按 id 覆盖（后注册者优先）。
 * 所有权（解耦核心）：registerPage 通过调用方 ctx.effect 绑定到调用方插件 fiber，
 * 插件卸载时自动注销自己注册的页面（仅当当前登记仍属于该 fiber，防误删后注册者）。
 * 稳定顺序：首见 id 记入 order 墓碑表；禁用→启用（注销→重注册）后仍回到原位置，
 * 不再需要 loader 的 preserveProjectionOrder 补丁。
 */
const { Service } = require("cordis");

class ModulesService extends Service {
  constructor(ctx) {
    super(ctx, "modules");
    this._state = {
      pages: new Map(), // id -> 原始元数据（插入不决定输出顺序）
      order: [], // 首见 id 顺序（墓碑保留）
      owners: new Map(), // id -> 注册方 fiber
    };
  }

  registerPage(meta) {
    if (!meta || !meta.id) {
      throw new Error("ctx.modules.registerPage(meta) 需要 meta.id");
    }
    const state = this._state;
    const id = meta.id;
    if (!state.order.includes(id)) state.order.push(id);
    state.pages.set(id, { ...meta });

    const fiber = this.ctx && this.ctx.fiber;
    if (fiber && fiber.uid !== 0) {
      state.owners.set(id, fiber);
      this.ctx.effect(() => () => {
        if (state.owners.get(id) === fiber) {
          state.pages.delete(id);
          state.owners.delete(id);
        }
      }, "modules.registerPage");
    } else {
      state.owners.delete(id);
    }
  }

  unregister(id) {
    this._state.pages.delete(id);
    this._state.owners.delete(id);
  }

  get(id) {
    return this._state.pages.get(id) || null;
  }

  list() {
    const state = this._state;
    const out = [];
    for (const id of state.order) {
      const m = state.pages.get(id);
      if (!m) continue;
      out.push({
        id: m.id,
        name: m.name,
        description: m.description || "",
        icon: m.icon || "",
        nav: m.nav || [],
        order: m.order || 0,
        route: `/m/${m.id}/`,
      });
    }
    return out;
  }
}

function installModules(ctx) {
  return new ModulesService(ctx);
}

module.exports = { installModules, ModulesService };
