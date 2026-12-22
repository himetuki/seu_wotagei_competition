/**
 * core-static-routes —— 静态数据路由（原 server/routes/static-routes.js 插件化）
 *
 * 纯后端功能插件（仅进 server/plugins.json）。端点：
 *   GET /resource/json/:jsonfile → 先读 resource/json 下真实文件，不存在则回退同名 SQLite 文档
 *   GET /                 → modules/home/index.html（首页）
 *   GET /index            → 同上（兼容旧“模糊匹配”）
 *
 * 自包含：仅依赖 ctx.server / ctx.db / ctx.paths + Node 内置 fs/path。
 * 安全：jsonfile 仅接受纯文件名（safeBasename 拒绝目录成分），safeJoin 限定在 jsonDir 内。
 */
const fs = require("fs");
const path = require("path");

module.exports = {
  name: "core-static-routes",
  inject: ["server", "db", "paths"],
  apply(ctx) {
    ctx.server.route((app, { serverLog }) => {
      // 服务 JSON 文件的通用路由
      app.get("/resource/json/:jsonfile", (req, res) => {
        try {
          const jsonFile = req.params.jsonfile;
          // 只接受纯文件名：URL 段含目录成分（. / \ 等）一律拒绝，防逃逸出 json 数据目录
          const safeName = ctx.paths.safeBasename(jsonFile);
          if (!safeName) {
            return res.status(400).send("非法文件名");
          }
          const jsonDir = ctx.paths.jsonDir();
          const jsonPath = ctx.paths.safeJoin(jsonDir, safeName);

          // 首先尝试从文件系统获取
          if (fs.existsSync(jsonPath)) {
            const content = fs.readFileSync(jsonPath, "utf8");
            res.type("application/json").send(content);
          } else {
            // 如果文件不存在，尝试从数据库获取
            const dbName = safeName.replace(/\.json$/, "");
            if (ctx.db.exists(dbName)) {
              const data = ctx.db.get(dbName).getState();
              res.json(data);
            } else {
              res.status(404).send(`JSON file ${safeName} not found`);
            }
          }
        } catch (error) {
          serverLog(`读取JSON文件[${req.params.jsonfile}]出错: ${error.message}`, "error");
          res.status(500).send(`Error: ${error.message}`);
        }
      });

      // 首页（直接服务 home 模块，避免存根跳转）
      const serveHome = (req, res, next) => {
        const filePath = path.join(ctx.paths.modulesDir(), "home", "index.html");
        if (!ctx.server.sendFile(req, res, filePath)) {
          if (typeof next === "function") return next();
          res.status(404).send("首页不存在");
        }
      };
      app.get("/", (req, res) => {
        const filePath = path.join(ctx.paths.modulesDir(), "home", "index.html");
        if (!ctx.server.sendFile(req, res, filePath)) {
          res.status(404).send("首页不存在");
        }
      });
      app.get("/index", serveHome);

      serverLog("静态文件路由已设置完成");
    });
  },
};
