/**
 * 数据库管理模块（SQLite / sql.js 引擎版）
 *
 * 负责底层引擎创建、文档物化（INSERT OR IGNORE + lowdb v1 兼容对象）与一次性 JSON→SQLite 迁移；
 * 上层的定义注册表/生命周期由 cordis 内置服务 ctx.db（server/cordis/services/db.js）持有，
 * 本模块不再维护全局 moduleDatabases 数组。
 *
 * 导出：
 *   dbManager                 进程内默认管理器（server.js 注入 ctx.db 并用于 --test）
 *   databases                 内置库定义（10 个）
 *   openDatabase(manager,defs) 创建引擎 + 物化全部定义 + 一次性迁移（由 ctx.db.initialize 调用）
 *   materializeDefinition(manager, def) 单库物化（热登记/引擎就绪后 define 调用）
 */
const fs = require("fs");
const {
  dataDir,
  sqliteFile,
  serverLog,
  joinPath,
} = require("./utils");
const { createEngine, makeLowdbCompat } = require("./sqlite-store");

// 内置数据库定义（模块自定义定义由插件经 ctx.db.define 登记）
const databases = [
  { name: "winners", defaultValue: {} },
  {
    name: "settings",
    defaultValue: {
      debugMode: false,
      enableAnimations: true,
      language: "zh-CN",
      configFiles: {
        player1: { path: "resource/json/player1.json", lastModified: null },
        player2: { path: "resource/json/player2.json", lastModified: null },
        tricks: { path: "resource/json/tricks.json", lastModified: null },
        musics_list: {
          path: "resource/json/musics_list.json",
          lastModified: null,
        },
        musics_list_ex: {
          path: "resource/json/musics_list_ex.json",
          lastModified: null,
        },
      },
      configBackups: {
        player1: { data: null, lastModified: null },
        player2: { data: null, lastModified: null },
        tricks: { data: null, lastModified: null },
        musics_list: { data: null, lastModified: null },
        musics_list_ex: { data: null, lastModified: null },
      },
    },
  },
  { name: "statistics", defaultValue: { games: 0, battles: 0 } },
  { name: "player1", defaultValue: [] },
  { name: "player2", defaultValue: [] },
  { name: "tricks", defaultValue: [] },
  { name: "tricks_for_group2", defaultValue: [] },
  { name: "musics_list", defaultValue: [] },
  { name: "musics_list_ex", defaultValue: [] },
  {
    // F2：数组形态（元素字段 = 设置页奖项编辑器与 ranking 消费的 rank/name/description）。
    // 存量旧对象档由 /api/award 出口收敛（modules/setting/plugin.js）
    name: "award",
    defaultValue: [
      { rank: 1, name: "冠军奖品", description: "" },
      { rank: 2, name: "亚军奖品", description: "" },
      { rank: 3, name: "季军奖品", description: "" },
    ],
  },
];

/** 创建一个数据库管理器（底层为单个 sqlite 引擎；引擎由 openDatabase 注入） */
function createDbManager() {
  return {
    dbs: {},
    engine: null, // 初始化后指向 createEngine 返回的引擎

    /** 透传底层的任意 SQL（SELECT 系列返回对象数组，其余返回 { changes }） */
    sql(query, params = []) {
      if (!this.engine) {
        throw new Error("数据库引擎尚未初始化");
      }
      return this.engine.sql(query, params);
    },

    /** 初始化指定名称的数据库。已存在直接返回；否则创建含默认值的文档 */
    init(dbName, defaultValue = {}) {
      if (!this.dbs[dbName]) {
        this.dbs[dbName] = makeLowdbCompat(
          this.engine,
          dbName,
          defaultValue || {}
        );
      }
      return this.dbs[dbName];
    },

    /** 获取指定数据库实例（无则自动创建，默认 {}） */
    get(dbName) {
      if (!this.dbs[dbName]) {
        return this.init(dbName);
      }
      return this.dbs[dbName];
    },

    /** 检查数据库是否已在本进程初始化 */
    exists(dbName) {
      return !!this.dbs[dbName];
    },
  };
}

const dbManager = createDbManager();

/**
 * 物化单个库定义：docs 行不存在则写默认值，并建立/复用 lowdb 兼容对象。
 * 引擎未就绪时安全跳过（由 openDatabase 在引擎创建后统一物化）。
 */
function materializeDefinition(manager, def) {
  if (!manager || !manager.engine || !def || !def.name) return;
  const defaultValue = def.defaultValue === undefined ? {} : def.defaultValue;
  manager.engine.sql(
    "INSERT OR IGNORE INTO docs (name, doc) VALUES (?, ?)",
    [def.name, JSON.stringify(defaultValue)]
  );
  manager.init(def.name, defaultValue);
}

/**
 * 一次性数据迁移：把 db 管理的 resource/json/<name>.json 导入 SQLite 并删除文件。
 * 仅在首次切换（__meta__.dataSource !== "v2"）时执行，迁移后以 meta 标记防止重复。
 */
function migrateFromJson(manager, defs) {
  let migrated = 0;
  let deleted = 0;

  for (const d of defs) {
    const jp = joinPath(dataDir, `${d.name}.json`);
    if (!fs.existsSync(jp)) continue;

    let content;
    try {
      content = JSON.parse(fs.readFileSync(jp, "utf8"));
    } catch (error) {
      serverLog(
        `迁移跳过 ${d.name}：解析 ${jp} 失败（${error.message}），文件保留`,
        "warn"
      );
      continue;
    }

    // 写入引擎（saveDoc 自带 persist），并重建内存兼容对象
    manager.engine.saveDoc(d.name, content);
    manager.dbs[d.name] = makeLowdbCompat(manager.engine, d.name, content);
    fs.unlinkSync(jp);
    migrated += 1;
    deleted += 1;
    serverLog(`已迁移数据库 ${d.name} 并删除 JSON 文件`);
  }

  serverLog(
    `JSON → SQLite 迁移完成：迁移 ${migrated} 个库，删除 ${deleted} 个 json 文件`
  );
}

/**
 * 打开数据库：创建 SQLite 引擎 → 物化全部定义 → 首次 JSON 迁移。
 * 幂等性由调用方（ctx.db.initialize）保证；重复调用会重建引擎，请勿直接重复调用。
 */
async function openDatabase(manager, defs) {
  try {
    if (!fs.existsSync(dataDir)) {
      serverLog(`创建数据目录: ${dataDir}`);
      fs.mkdirSync(dataDir, { recursive: true });
    }

    manager.engine = await createEngine(sqliteFile);
    serverLog(`SQLite 引擎已创建: ${sqliteFile}`);

    for (const def of defs) materializeDefinition(manager, def);

    if (manager.engine.getMeta("dataSource") !== "v2") {
      migrateFromJson(manager, defs);
      manager.engine.setMeta("dataSource", "v2");
      manager.engine.persist(); // setMeta 不自动落盘，必须显式 persist
    } else {
      serverLog("已迁移过（dataSource=v2），跳过 JSON 迁移");
    }

    serverLog("SQLite 数据库初始化完成");
    return true;
  } catch (error) {
    serverLog(`初始化数据库错误: ${error.message}`, "error");
    throw error;
  }
}

// 如果直接运行此脚本，则执行初始化（仅内置库）
if (require.main === module) {
  openDatabase(dbManager, databases).then(() => {
    console.log("SQLite 初始化完成");
  });
}

module.exports = {
  dbManager,
  databases,
  createDbManager,
  materializeDefinition,
  openDatabase,
};
