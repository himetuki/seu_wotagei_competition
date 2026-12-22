/**
 * core-module-gateway —— 模块清单与页面/资源网关（原 server/routes/module-routes.js 插件化）
 *
 * 纯后端功能插件（仅进 server/plugins.json）。端点：
 *   GET /api/modules        → ctx.modules.list()（单一元数据来源 = 插件 registerPage 投影）
 *   GET /m/:id              → 无尾斜杠 302 补斜杠；带尾斜杠服务 modules/<id>/index.html
 *   GET /m/:id/*            → 服务 modules/<id>/ 下子资源；component 类插件按 front.json 白名单放行
 *
 * 自包含：仅依赖 ctx.server / ctx.modules / ctx.paths / ctx.manifest + Node 内置 fs/path。
 * 安全：rest 段含 ".."（/ 或 \ 分隔，含 %2e%2e/%5c 解码后形态）403；resolve 后必须仍在模块目录内。
 */
const fs = require("fs");
const path = require("path");

module.exports = {
  name: "core-module-gateway",
  inject: ["server", "modules", "paths", "manifest"],
  apply(ctx) {
    /**
     * 组件类插件的资源目录解析：modules 表未命中时的回退。
     * 仅当 id 出现在前端装配清单且 kind:"component" 且 enabled !== false 时放行；
     * 「目录存在即服务」会重新暴露已禁用/未列出模块的静态资源，故必须查清单（每次请求现读）。
     */
    function resolveComponentDir(id) {
      if (typeof id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(id)) return null;
      let manifest;
      try {
        manifest = ctx.manifest.readFront();
      } catch (e) {
        return null; // 清单缺失/损坏 → fail closed
      }
      const plugins = manifest && Array.isArray(manifest.plugins) ? manifest.plugins : [];
      const allowed = plugins.some((entry) => {
        if (!entry || typeof entry === "string") return false;
        return (
          entry.target === `modules/${id}` &&
          entry.kind === "component" &&
          entry.enabled !== false
        );
      });
      if (!allowed) return null;
      try {
        if (fs.statSync(path.join(ctx.paths.modulesDir(), id)).isDirectory()) return id;
      } catch (e) { /* 目录不存在 → 回退失败 */ }
      return null;
    }

    ctx.server.route((app) => {
      // 模块清单接口（供导航页动态渲染）
      app.get("/api/modules", (req, res) => {
        res.json(ctx.modules.list());
      });

      // /m/<id> 模块页面入口
      app.get("/m/:id", (req, res) => {
        const mod = ctx.modules.get(req.params.id);
        if (!mod) {
          return res.status(404).send(`模块 ${req.params.id} 不存在`);
        }
        if (req.path.endsWith("/")) {
          const filePath = path.join(ctx.paths.modulesDir(), mod.id, "index.html");
          if (!ctx.server.sendFile(req, res, filePath)) {
            return res.status(404).send(`模块页面 ${mod.id} 不存在`);
          }
          return;
        }
        return res.redirect(302, `/m/${mod.id}/`);
      });

      // 服务模块资源（splat 为空 → index.html）
      app.get("/m/:id/*", (req, res, next) => {
        const mod = ctx.modules.get(req.params.id);
        const id = mod ? mod.id : resolveComponentDir(req.params.id);
        if (!id) return next();
        const rest = req.params[0] || "";
        // 路径穿越防护（第一道）：解码后含 ".." 点段一律拒绝
        if (rest.split(/[\\/]/).includes("..")) {
          return res.status(403).send("Forbidden");
        }
        // 路径穿越防护（第二道）：resolve 规范化后强制位于 modules/<id>/ 之内
        const moduleDir = path.join(ctx.paths.modulesDir(), id);
        const filePath = path.resolve(moduleDir, rest || "index.html");
        const relToModule = path.relative(moduleDir, filePath);
        if (relToModule === ".." || relToModule.startsWith(".." + path.sep) || path.isAbsolute(relToModule)) {
          return res.status(403).send("Forbidden");
        }
        if (!ctx.server.sendFile(req, res, filePath)) {
          res.status(404).send(`模块资源 ${rest || "index.html"} 不存在`);
        }
      });
    });

    ctx.server.log("模块路由已设置完成（/api/modules、/m/<id>/ 目录式 URL）");
  },
};
