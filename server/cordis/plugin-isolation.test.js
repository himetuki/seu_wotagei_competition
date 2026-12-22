/**
 * 插件自包含边界静态检查（便携 bundle 形态的硬约束）
 *
 * 便携目录里应用核心在 app/server.bundle.cjs（无 node_modules），插件位于可写的
 * plugins/modules/<id>/。外置插件代码只能：
 *   - require 同目录相对模块（./x）
 *   - require Node 内置模块（fs/path/...）
 *   - 通过 ctx 注入的服务（paths/db/server/manifest/assembly）使用项目能力
 * 不能 require 项目内 server/ 文件、不能跨目录 require、不能 require 第三方 npm 包
 * （如 multer 必须经 ctx.server.multer 注入）。
 *
 * 扫描范围：modules/ 下所有后端 JS 文件（排除 front/ 浏览器资产与 _template 历史模板）。
 */
const fs = require("fs");
const path = require("path");
const Module = require("module");
const { test, runTests, assert } = require("../test-lib");

const MODULES_DIR = path.join(__dirname, "..", "..", "modules");
const REQUIRE_RE = /require\(\s*["']([^"']+)["']\s*\)/g;

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "front" || entry.name === "node_modules") continue;
      walk(abs, out);
    } else if (/\.(c?js|mjs)$/.test(entry.name)) {
      out.push(abs);
    }
  }
  return out;
}

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

function scanViolations() {
  const violations = [];
  const files = walk(MODULES_DIR, []).filter((f) => {
    const rel = path.relative(MODULES_DIR, f).replace(/\\/g, "/");
    return !rel.startsWith("_template/");
  });
  for (const file of files) {
    const rel = path.relative(MODULES_DIR, file).replace(/\\/g, "/");
    const code = stripComments(fs.readFileSync(file, "utf8"));
    REQUIRE_RE.lastIndex = 0;
    let m;
    while ((m = REQUIRE_RE.exec(code))) {
      const spec = m[1];
      if (spec.startsWith("./")) continue; // 同目录相对模块允许
      if (spec.startsWith("../") || spec.startsWith("/") || /^[a-zA-Z]:/.test(spec)) {
        violations.push(`${rel}: require("${spec}") 越目录/项目相对路径（应改用 ctx 注入服务）`);
        continue;
      }
      if (spec.startsWith("node:") || Module.builtinModules.includes(spec)) continue;
      violations.push(`${rel}: require("${spec}") 第三方/未知包（便携 bundle 下不可解析，应经 ctx 注入）`);
    }
  }
  return { files, violations };
}

test("modules 后端代码自包含：无 server/ 相对 require、无跨目录 require、无第三方 npm require", () => {
  const { files, violations } = scanViolations();
  assert.ok(files.length >= 20, `扫描文件数异常偏少: ${files.length}`);
  assert.deepStrictEqual(violations, []);
});

test("已退役的 server 私有模块不再被后端插件 require（module-loader/module-registry/modules.json）", () => {
  const { files } = scanViolations();
  const hits = [];
  for (const file of files) {
    const rel = path.relative(MODULES_DIR, file).replace(/\\/g, "/");
    const src = fs.readFileSync(file, "utf8");
    if (/require\(\s*["'][^"']*(module-loader|module-registry|modules\.json)[^"']*["']\s*\)/.test(src)) {
      hits.push(rel);
    }
  }
  assert.deepStrictEqual(hits, []);
});

if (require.main === module) {
  runTests("server/cordis/plugin-isolation.test.js").then((code) => process.exit(code));
}
module.exports = { runTests };
