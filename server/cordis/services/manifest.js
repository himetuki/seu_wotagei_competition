/**
 * 内置服务 ctx.manifest —— 装配清单读写服务（Service 版）
 *
 * 清单所有权从 loader 私有函数收口到这里：插件（如 plugin-manager）不再直接读盘/自己
 * 解析 Y_STAGE_PLUGINS_DIR；清单路径、原子写、读-改-写、label/group 富化全部经本服务。
 *
 * ctx.manifest = {
 *   backendPath(), frontPath(),
 *   readBackend(), readFront(),                 // 解析失败 → null
 *   entriesOf(manifest), entryIdOf(entry), metaByTarget(manifest),
 *   mutateBackend(id, mutateEntry),             // 重读磁盘 → 只改目标条目 → 原子整包写回
 *   mutateFront(id, mutateEntry), persistFront(data),
 * }
 *
 * 原子写：先写 `<file>.tmp` 再 rename 覆盖；rename 失败退回直写并清理 tmp（与既有实现一致）。
 * 清单是外部输入（便携形态 plugins/ 可写），loader 仍负责 id slug 校验后再拼路径/require。
 */
const fs = require("fs");
const path = require("path");
const { Service } = require("cordis");

function entryIdOf(entry) {
  const target = typeof entry === "string" ? entry : entry && entry.target;
  return typeof target === "string" ? target.replace(/^modules\//, "") : null;
}

function readJsonFile(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    return null;
  }
}

function persistJson(file, data) {
  const payload = JSON.stringify(data, null, 2) + "\n";
  try {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, payload, "utf8");
    try {
      fs.renameSync(tmp, file);
    } catch (e) {
      fs.writeFileSync(file, payload, "utf8");
      try { fs.unlinkSync(tmp); } catch (_) { /* 清理失败不影响结果 */ }
    }
    return true;
  } catch (e) {
    return false;
  }
}

class ManifestService extends Service {
  constructor(ctx, deps) {
    super(ctx, "manifest");
    this._deps = deps || {};
    this._state = {
      backendOverride: (deps && deps.backendManifestPath) || null,
      lastBackend: null, // 磁盘读取失败时的内存兜底（与旧 runtime.manifest 语义一致）
    };
  }

  backendPath() {
    return this._state.backendOverride || this._deps.pathsService.backendManifestPath();
  }

  frontPath() {
    return this._deps.pathsService.frontManifestPath();
  }

  readBackend() {
    const data = readJsonFile(this.backendPath());
    if (data && Array.isArray(data.plugins)) this._state.lastBackend = data;
    return data;
  }

  readFront() {
    return readJsonFile(this.frontPath());
  }

  entriesOf(manifest) {
    return manifest && Array.isArray(manifest.plugins) ? manifest.plugins : [];
  }

  entryIdOf(entry) {
    return entryIdOf(entry);
  }

  /** 清单条目按 target 建 id → {label, group} 映射（无声明条目不产生键） */
  metaByTarget(manifest) {
    const map = {};
    for (const p of this.entriesOf(manifest)) {
      if (!p || typeof p.target !== "string") continue;
      const id = p.target.replace(/^modules\//, "");
      const meta = {};
      if (typeof p.label === "string" && p.label) meta.label = p.label;
      if (p.group && typeof p.group === "object" && !Array.isArray(p.group)) meta.group = p.group;
      if (Object.keys(meta).length) map[id] = meta;
    }
    return map;
  }

  _mutate(file, id, mutateEntry, fallback) {
    let manifest = readJsonFile(file);
    if (!manifest || !Array.isArray(manifest.plugins)) {
      if (!fallback) return { ok: false, error: "装配清单不可用（读取失败）", manifest: null };
      console.error("[cordis] 后端清单磁盘重读失败，退回内存快照整包写（手改可能被覆盖）");
      manifest = fallback;
    }
    if (!manifest || !Array.isArray(manifest.plugins)) {
      return { ok: false, error: "装配清单不可用（读取失败且无内存快照）", manifest: null };
    }
    const idx = manifest.plugins.findIndex((e) => entryIdOf(e) === id);
    if (idx < 0) return { ok: false, error: `清单中不存在插件 ${id}`, manifest: null };
    if (typeof manifest.plugins[idx] === "string") {
      manifest.plugins[idx] = { target: `modules/${id}` };
    }
    mutateEntry(manifest.plugins[idx]);
    const persisted = persistJson(file, manifest);
    return { ok: true, persisted, manifest };
  }

  mutateBackend(id, mutateEntry) {
    const r = this._mutate(this.backendPath(), id, mutateEntry, this._state.lastBackend);
    if (r.ok) {
      this._state.lastBackend = r.manifest;
      return { ok: true, persisted: r.persisted };
    }
    return { ok: false, error: r.error };
  }

  mutateFront(id, mutateEntry) {
    const r = this._mutate(this.frontPath(), id, mutateEntry, null);
    if (r.ok) return { ok: true, persisted: r.persisted };
    // 前端清单无“装配快照兜底”语义：保持与旧 toggleFront 一致的错误文案
    if (r.error && r.error.indexOf("清单中不存在") >= 0) {
      return { ok: false, error: `前端清单中不存在 ${id}` };
    }
    return { ok: false, error: "front.json 读取失败" };
  }

  persistFront(data) {
    return persistJson(this.frontPath(), data);
  }
}

function installManifest(ctx, deps) {
  return new ManifestService(ctx, deps);
}

module.exports = { installManifest, ManifestService, readJsonFile, persistJson, entryIdOf };
