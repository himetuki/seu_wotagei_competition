/**
 * core-test-api —— 测试 API（原 server/routes/test-routes.js 插件化）
 *
 * 纯后端功能插件（仅进 server/plugins.json）。端点：
 *   GET /api/test/read · POST /api/test/write · DELETE /api/test/delete/:id
 *   POST /api/test/reset · GET /api/test/status
 *
 * 自包含：仅依赖注入服务 ctx.server / ctx.db（env.db、env.serverLog）。
 */
module.exports = {
  name: "core-test-api",
  inject: ["server", "db"],
  apply(ctx) {
    ctx.server.route((app, { db: dbService, serverLog }) => {
      // 测试数据库名称，避免影响正式数据
      const TEST_DB_NAME = "test_database";

      // 测试读取功能
      app.get("/api/test/read", (req, res) => {
        try {
          const db = dbService.init(TEST_DB_NAME, {
            timestamp: new Date().toISOString(),
            message: "这是一个测试数据库",
            items: [],
          });

          const data = db.getState();

          serverLog(`测试读取成功: ${TEST_DB_NAME}`);
          res.status(200).json({
            success: true,
            operation: "read",
            data: data,
          });
        } catch (error) {
          serverLog(`测试读取失败: ${error.message}`, "error");
          res.status(500).json({
            success: false,
            operation: "read",
            error: error.message,
          });
        }
      });

      // 测试写入功能
      app.post("/api/test/write", (req, res) => {
        try {
          const db = dbService.get(TEST_DB_NAME);
          const testItem = {
            id: Date.now().toString(),
            timestamp: new Date().toISOString(),
            content:
              req.body.content ||
              "测试数据" + Math.random().toString(36).substring(2, 8),
          };

          db.get("items").push(testItem).write();

          serverLog(`测试写入成功: ${JSON.stringify(testItem)}`);
          res.status(200).json({
            success: true,
            operation: "write",
            item: testItem,
            data: db.getState(),
          });
        } catch (error) {
          serverLog(`测试写入失败: ${error.message}`, "error");
          res.status(500).json({
            success: false,
            operation: "write",
            error: error.message,
          });
        }
      });

      // 测试删除功能
      app.delete("/api/test/delete/:id", (req, res) => {
        try {
          const db = dbService.get(TEST_DB_NAME);
          const id = req.params.id;

          const items = db.get("items").value();
          const itemExists = items.some((item) => item.id === id);

          if (!itemExists) {
            return res.status(404).json({
              success: false,
              operation: "delete",
              error: `ID为${id}的项目不存在`,
            });
          }

          db.get("items").remove({ id: id }).write();

          serverLog(`测试删除成功: 项目ID ${id}`);
          res.status(200).json({
            success: true,
            operation: "delete",
            deletedId: id,
            data: db.getState(),
          });
        } catch (error) {
          serverLog(`测试删除失败: ${error.message}`, "error");
          res.status(500).json({
            success: false,
            operation: "delete",
            error: error.message,
          });
        }
      });

      // 清空测试数据库
      app.post("/api/test/reset", (req, res) => {
        try {
          const db = dbService.get(TEST_DB_NAME);

          db.setState({
            timestamp: new Date().toISOString(),
            message: "测试数据库已重置",
            items: [],
          }).write();

          serverLog(`测试数据库已重置: ${TEST_DB_NAME}`);
          res.status(200).json({
            success: true,
            operation: "reset",
            data: db.getState(),
          });
        } catch (error) {
          serverLog(`重置测试数据库失败: ${error.message}`, "error");
          res.status(500).json({
            success: false,
            operation: "reset",
            error: error.message,
          });
        }
      });

      // 测试数据库状态
      app.get("/api/test/status", (req, res) => {
        try {
          const criticalDbs = [
            "battle-group2-2-process",
            "winners",
            "battle-group1-2-process",
            "battle-group1-process",
            "battle-group1-pre-process",
            "player1",
            "player2",
            "tricks",
            "tricks_for_group2",
            "award",
          ];

          const status = {};
          criticalDbs.forEach((dbName) => {
            status[dbName] = dbService.exists(dbName);
          });

          status[TEST_DB_NAME] = dbService.exists(TEST_DB_NAME);

          res.status(200).json({
            success: true,
            operation: "status",
            databases: status,
          });
        } catch (error) {
          serverLog(`获取测试状态失败: ${error.message}`, "error");
          res.status(500).json({
            success: false,
            operation: "status",
            error: error.message,
          });
        }
      });

      serverLog("测试API路由已设置完成");
    });
  },
};
