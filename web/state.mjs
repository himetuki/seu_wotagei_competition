/**
 * 内置服务 ctx.state —— 跨插件内存键值（P3a / Cordis Service 化）
 *
 * StateService extends Service（service 名 "state"），由 installState(ctx) 创建。
 * ctx.state = { get(key), set(key, val) }
 * set 时经安装期 root ctx 广播 "state:changed" 事件（payload { key, val }），插件用 ctx.on 订阅。
 * 注意 Service 方法内 this.ctx 是调用方 ctx，广播必须走构造时保存的 rootCtx，root 上监听才能收到。
 * 仅内存态，页面刷新即清空；持久化走 ctx.api 落后端（AGENTS §3.2 模式）。
 */
import { Service } from "cordis";

export class StateService extends Service {
  constructor(ctx) {
    super(ctx, "state");
    this.rootCtx = ctx;
    this.store = new Map();
  }

  get(key) {
    return this.store.get(key);
  }

  set(key, val) {
    this.store.set(key, val);
    this.rootCtx.emit("state:changed", { key, val });
  }
}

export function installState(ctx) {
  return new StateService(ctx);
}
