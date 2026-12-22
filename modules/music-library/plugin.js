/**
 * music-library 后端功能件（音乐文件扫描、音乐列表维护、音乐上传/回收）
 *
 * 纯后端功能插件（无页面、不进导航），仅进后端装配清单 plugins.json。
 * 自包含形态（便携 bundle 下外置插件可用）：不 require 项目内服务文件或 app 依赖，
 * 统一经内核注入服务 ctx.server / ctx.db / ctx.paths；multer 及版本号取自 ctx.server。
 *
 * 时序：路由在 apply 同步窗口内注册（随本插件 fiber 回收）；启动扫描经 ctx.db.onReady
 * 在数据库就绪后执行（原 listening 回调职责迁此：确保回收目录存在 + 全量扫描五组曲目）。
 */
const { createMusicScanner } = require("./scanner");
const { registerMusicRoutes } = require("./routes");

module.exports = {
  name: "music-library",
  inject: ["server", "db", "paths"],
  apply(ctx) {
    const log = (msg, type) => ctx.server.log(msg, type);
    const scanner = createMusicScanner({ paths: ctx.paths, db: ctx.db, log });

    ctx.server.route((app) => {
      registerMusicRoutes(app, {
        scanner,
        log,
        paths: ctx.paths,
        multer: ctx.server.multer,
        multerVersion: ctx.server.multerVersion,
      });
    });

    ctx.db.onReady(() => scanner.initializeMusicScanner());
  },
};
