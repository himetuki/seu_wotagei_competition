/**
 * 路由收尾模块（共享业务路由已全部插件化：core-data-api / core-test-api /
 * core-module-gateway / core-static-routes，均随 server/plugins.json 装配）
 *
 * 这里只登记 router 尾部层（404 / 错误兜底）：tailLayers 永远在主层（含运行期热挂的
 * 插件路由）之后分发，注册序 = 匹配优先序不再受插件启停/重挂影响。
 */
const { handle404, handleErrors, serverLog } = require("../utils");

function setupRoutes(app) {
  app.useTail(handle404);
  app.useTail(handleErrors);
  serverLog("路由兜底层设置完成（tailLayers: 404 / errors）");
}

module.exports = setupRoutes;
