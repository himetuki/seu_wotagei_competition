/**
 * 音乐文件路由模块（music-library 后端功能件）
 * 处理音乐文件的上传、扫描和管理。
 * 自包含改造：scanner / log / paths / multer / multerVersion 全部经第二参注入，
 * 本文件仅 require Node 内置模块（path / fs）。
 * 形态：平铺 registerMusicRoutes(app, deps)，各端点路径带 /api 前缀
 * （端点路径/方法/状态码/响应体/错误文案与迁移前逐字节一致）。
 */
const path = require("path");
const fs = require("fs");

/**
 * 注册全部音乐路由
 * @param {object} app y-router app（(req,res,next) 风格与 Express 一致）
 * @param {object} deps 注入依赖
 * @param {object} deps.scanner 音乐扫描器（createMusicScanner 返回值）
 * @param {Function} deps.log 日志函数 (msg, type?)
 * @param {object} deps.paths 路径/安全工具（safeJoin / safeBasename）
 * @param {Function} deps.multer 由 app 注入的 multer
 * @param {string} deps.multerVersion 由 app 注入的 multer 版本号
 */
function registerMusicRoutes(app, { scanner, log, paths, multer, multerVersion }) {
// 获取音乐文件数量
app.get("/api/music_count", (req, res) => {
  try {
    const group = req.query.group;
    if (!group) {
      return res.status(400).json({
        success: false,
        error: "缺少group参数",
      });
    }

    const result = scanner.getMusicCount(group);
    res.json({ count: result.count, success: result.success });
  } catch (error) {
    log(`获取音乐数量失败: ${error.message}`, "error");
    res.status(500).json({
      success: false,
      error: `服务器错误: ${error.message}`,
    });
  }
});

// 检查音乐文件是否存在
app.post("/api/check_music_files", (req, res) => {
  try {
    const { group, files } = req.body;

    if (!group || !files || !Array.isArray(files)) {
      return res.status(400).json({
        success: false,
        error: "参数错误",
      });
    }

    const config = scanner.findConfigByGroup(group);

    if (!config) {
      return res.status(400).json({
        success: false,
        error: `未找到组别: ${group}`,
      });
    }

    const dir = scanner.resolveMusicDir(config.dir);
    const existingFiles = [];

    for (const file of files) {
      // file.name 来自请求体：先验类型，再只接受纯文件名并经 safeJoin 锚定
      // （与 move_to_recycle 同款防护），防其探测音乐目录之外的任意路径存在性
      if (!file || typeof file !== "object" || typeof file.name !== "string") {
        return res.status(400).json({
          success: false,
          error: "参数错误：files 数组的每项须为含 name 字符串的对象",
        });
      }
      const safeName = paths.safeBasename(file.name);
      if (!safeName) {
        return res.status(400).json({
          success: false,
          error: "非法文件名",
        });
      }
      if (fs.existsSync(paths.safeJoin(dir, safeName))) {
        existingFiles.push(file.name);
      }
    }

    res.json({
      success: true,
      existingFiles,
    });
  } catch (error) {
    log(`检查音乐文件失败: ${error.message}`, "error");
    res.status(500).json({
      success: false,
      error: `服务器错误: ${error.message}`,
    });
  }
});

// 上传音乐文件
app.post("/api/upload_music", (req, res) => {
  try {
    // 添加详细日志用于调试
    log(
      `接收到上传请求，headers: ${JSON.stringify(req.headers)}`,
      "info"
    );

    // 从URL查询参数获取组别
    const group = req.query.group;

    if (!group) {
      log("URL参数中无组别参数", "error");
      return res.status(400).json({
        success: false,
        error: "请在URL查询参数中提供group参数",
      });
    }

    log(`从URL参数获取组别: ${group}`, "info");

    // 修改multer配置中的目标目录设置方式
    const uploadHandler = multer({
      storage: multer.diskStorage({
        destination: function (req, file, cb) {
          try {
            // 使用查询参数中的组别
            const uploadGroup = req.query.group;

            if (!uploadGroup) {
              return cb(new Error("无法确定上传目标组别"));
            }

            // 根据组别选择对应的目录
            const config = scanner.findConfigByGroup(uploadGroup);

            if (!config) {
              return cb(new Error(`未找到组别: ${uploadGroup}`));
            }

            const uploadDir = scanner.resolveMusicDir(config.dir);

            // 确保目录存在
            if (!fs.existsSync(uploadDir)) {
              fs.mkdirSync(uploadDir, { recursive: true });
              log(`已创建上传目录: ${uploadDir}`, "info");
            }

            cb(null, uploadDir);
          } catch (error) {
            cb(error);
          }
        },
        filename: function (req, file, cb) {
          // F1：multer 1.4.5-lts 的 busboy 未传 defParamCharset:"utf8"，非 ASCII 文件名
          // 按 latin1 码元解码成乱码（「测试音乐.mp3」→「æµ‹è¯•éŸ³ä¹.mp3」）。这里做
          // latin1→utf8 还原，并以往返校验自证：仅当 restored 重新编码回 latin1 与
          // 原名逐字节一致时才采用（已是正确 utf8 的名字往返不闭合，保持原文不动）。
          // 回写 file.originalname 使响应 file 字段与扩展名校验同样拿到还原后的名字
          // （multer 的 req.file 即本 file 对象的浅拷贝，回调内改动会传导）。
          try {
            let name = file.originalname;
            const restored = Buffer.from(name, "latin1").toString("utf8");
            if (Buffer.from(restored, "utf8").toString("latin1") === name) {
              name = restored;
              file.originalname = name;
            }
            // 保留原始文件名，但拒绝 Windows 危险名：busboy 已剥离目录成分，此处再
            // 拒保留设备名（CON.mp3 等命中设备语义）与冒号（x.mp3:ads 产生 NTFS ADS
            // 隐藏数据流）；结尾点/空格名由后续扩展名白名单兜住
            const base = paths.safeBasename(name);
            if (!base || base.includes(":") ||
                /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(base)) {
              return cb(new Error(`不支持的文件名: ${file.originalname}`));
            }
            cb(null, base);
          } catch (e) {
            cb(e);
          }
        },
      }),
      limits: { fileSize: 50 * 1024 * 1024 }, // 50MB
      fileFilter: function (req, file, cb) {
        // 完全放行所有文件，我们将在接收后再验证
        log(
          `接收文件上传请求: ${file.originalname}, mimetype: ${file.mimetype}`,
          "info"
        );
        return cb(null, true);
      },
    }).single("file");

    // 使用临时配置的multer处理请求
    uploadHandler(req, res, function (err) {
      if (err) {
        // 记录详细的multer错误信息
        const errorMessage = err.message || "未知错误";
        log(`Multer错误: ${errorMessage}`, "error");

        if (err.code === "LIMIT_FILE_SIZE") {
          return res.status(400).json({
            success: false,
            error: "文件大小超过限制(50MB)",
          });
        } else if (err.code === "LIMIT_UNEXPECTED_FILE") {
          return res.status(400).json({
            success: false,
            error: "意外的文件字段名称，请使用'file'作为字段名",
          });
        } else {
          return res.status(400).json({
            success: false,
            error: `上传失败: ${errorMessage}`,
          });
        }
      }

      // 检查是否收到文件
      if (!req.file) {
        log("没有收到文件数据", "error");
        return res.status(400).json({
          success: false,
          error: "没有收到文件，请确保表单中包含file字段",
        });
      }

      // 手动检查文件类型
      const filename = req.file.originalname;
      const filepath = req.file.path;
      const mimetype = req.file.mimetype;

      log(
        `接收到文件: ${filename}, 类型: ${mimetype}, 路径: ${filepath}`,
        "info"
      );

      // 用更宽松的方式检查扩展名
      const ext = path.extname(filename).toLowerCase();
      const validExts = [".mp3", ".wav", ".flac", ".ogg"];
      const isValidExt = validExts.some((validExt) => ext.endsWith(validExt));

      // 用更宽松的方式检查MIME类型
      const validMimePattern = /audio\/(mpeg|mp3|wav|wave|flac|ogg|x-flac)/i;
      const isValidMime = validMimePattern.test(mimetype);

      log(
        `文件类型检测: 扩展名=${isValidExt}, MIME=${isValidMime}, ext=${ext}`,
        "info"
      );

      // 扩展名白名单为硬性门槛（MIME 客户端可伪造，仅作日志参考）：
      // 曾为「两者任一通过即收」，伪造 audio/* MIME 可把任意内容以 .html 等扩展名
      // 写入 resource/musics/，经静态层按扩展名以 text/html 服务 → 存储型 XSS
      if (!isValidExt) {
        // 删除已上传的文件
        try {
          fs.unlinkSync(filepath);
          log(`已删除无效文件: ${filepath}`, "info");
        } catch (unlinkErr) {
          log(`删除无效文件失败: ${unlinkErr.message}`, "error");
        }

        return res.status(400).json({
          success: false,
          error: `不支持的文件格式: ${ext}, MIME: ${mimetype}，只支持mp3、wav、flac、ogg格式`,
        });
      }

      try {
        log(
          `文件上传成功: ${req.file.originalname}, 组别: ${group}`,
          "info"
        );

        // 上传成功后，重新扫描该目录，更新JSON
        const scanResult = scanner.scanMusicDir(group);

        res.json({
          success: true,
          file: req.file.originalname,
          message: "文件上传成功",
          scanResult,
        });
      } catch (scanError) {
        log(`扫描目录失败: ${scanError.message}`, "error");
        res.status(500).json({
          success: false,
          error: `文件已上传，但扫描失败: ${scanError.message}`,
        });
      }
    });
  } catch (error) {
    log(`上传处理器错误: ${error.message}`, "error");
    res.status(500).json({
      success: false,
      error: `上传处理失败: ${error.message}`,
    });
  }
});

// 测试上传参数与表单解析的调试端点（test_upload_params / test_form_data /
// test_audio_upload）已移除：会回显任意请求头/请求体并向磁盘写临时文件，
// 属迁移前遗留的调试面；正常上传链路由 upload_music / check_music_files 承担。

// 检查上传组件状态
app.get("/api/upload_status", (req, res) => {
  try {
    // 检查multer是否可用
    const multerAvailable = typeof multer === "function";

    res.json({
      success: true,
      uploaderReady: multerAvailable,
      version: multerAvailable ? multerVersion : "not installed",
    });
  } catch (error) {
    log(`检查上传状态失败: ${error.message}`, "error");
    res.json({
      success: false,
      uploaderReady: false,
      error: error.message,
    });
  }
});

// 更新音乐列表JSON
app.post("/api/update_music_list", (req, res) => {
  try {
    const { group } = req.body;

    if (!group) {
      return res.status(400).json({
        success: false,
        error: "缺少group参数",
      });
    }

    const result = scanner.scanMusicDir(group);
    res.json({
      success: result.success,
      count: result.count,
      message: result.success ? "音乐列表已更新" : "更新失败",
      ...result,
    });
  } catch (error) {
    log(`更新音乐列表失败: ${error.message}`, "error");
    res.status(500).json({
      success: false,
      error: `更新失败: ${error.message}`,
    });
  }
});

// 扫描所有音乐目录
app.post("/api/scan_all_music", (req, res) => {
  try {
    const results = scanner.scanAllMusicDirs();
    res.json({
      success: true,
      results,
    });
  } catch (error) {
    log(`扫描所有音乐目录失败: ${error.message}`, "error");
    res.status(500).json({
      success: false,
      error: `扫描失败: ${error.message}`,
    });
  }
});

// 获取指定组别的所有音乐文件
app.get("/api/music_files", (req, res) => {
  try {
    const group = req.query.group;
    if (!group) {
      return res.status(400).json({
        success: false,
        error: "缺少group参数",
      });
    }

    const config = scanner.findConfigByGroup(group);

    if (!config) {
      return res.status(400).json({
        success: false,
        error: `未找到组别: ${group}`,
      });
    }

    const dir = scanner.resolveMusicDir(config.dir);
    let files = [];

    // 确保目录存在
    if (fs.existsSync(dir)) {
      files = fs
        .readdirSync(dir)
        .filter((file) => {
          const ext = path.extname(file).toLowerCase();
          return [".mp3", ".wav", ".flac", ".ogg"].includes(ext);
        })
        .map((file) => ({
          name: file,
          path: path.join(config.dir, file),
        }));
    }

    res.json({
      success: true,
      files,
      count: files.length,
    });
  } catch (error) {
    log(`获取音乐文件列表失败: ${error.message}`, "error");
    res.status(500).json({
      success: false,
      error: `服务器错误: ${error.message}`,
    });
  }
});

// 移动音乐文件到回收文件夹
app.post("/api/move_to_recycle", (req, res) => {
  try {
    const { group, filename } = req.body;

    if (!group || !filename) {
      return res.status(400).json({
        success: false,
        error: "缺少必要参数",
      });
    }

    // 只接受纯文件名：filename 来自请求体，含目录成分（../ 等）一律拒绝，
    // 防其逃逸出音乐目录读写任意文件
    const safeName = paths.safeBasename(filename);
    if (!safeName) {
      return res.status(400).json({
        success: false,
        error: "非法文件名",
      });
    }

    const config = scanner.findConfigByGroup(group);

    if (!config) {
      return res.status(400).json({
        success: false,
        error: `未找到组别: ${group}`,
      });
    }

    // 源文件路径（safeName 已剥离目录成分，paths.safeJoin 再断言未越出该音乐目录）
    const musicDir = scanner.resolveMusicDir(config.dir);
    const sourcePath = paths.safeJoin(musicDir, safeName);

    // 检查源文件是否存在
    if (!fs.existsSync(sourcePath)) {
      return res.status(404).json({
        success: false,
        error: `文件不存在: ${safeName}`,
      });
    }

    // 确保回收文件夹存在
    const recycleDir = paths.safeJoin(
      scanner.resolveMusicDir(path.join("resource", "musics", "musics_free"))
    );
    if (!fs.existsSync(recycleDir)) {
      fs.mkdirSync(recycleDir, { recursive: true });
    }

    // 目标文件路径 (添加时间戳避免重名)。musics_free 为全部组别共享的回收目录：
    // 同毫秒并发回收同名文件（不同组各持一份同名曲）会让 copyFileSync 相互覆盖、
    // 少一份副本且源已删除——先以 wx 独占创建预留目标名（被占用即换序号重试）再复制，
    // 复制失败删除预留位后上抛（不残留空文件）。
    const timestamp = new Date().getTime();
    let targetPath = null;
    try {
      for (let seq = 0; targetPath === null; seq += 1) {
        const candidate = paths.safeJoin(
          recycleDir,
          seq === 0 ? `${timestamp}_${safeName}` : `${timestamp}_${seq}_${safeName}`
        );
        try {
          fs.writeFileSync(candidate, "", { flag: "wx" });
          targetPath = candidate;
        } catch (e) {
          if (!e || e.code !== "EEXIST") throw e;
        }
      }
      fs.copyFileSync(sourcePath, targetPath);
    } catch (copyErr) {
      if (targetPath) {
        try {
          fs.unlinkSync(targetPath);
        } catch (_) { /* 预留位清理失败不影响错误上抛 */ }
      }
      throw copyErr;
    }

    // 移动文件 (先复制后删除；F8：unlink 失败——如 Windows 句柄占用——时补偿删除
    // 刚复制出的目标副本再上抛 500，避免回收站残留孤儿副本、客户端重试再叠加)
    try {
      fs.unlinkSync(sourcePath);
    } catch (unlinkErr) {
      try {
        fs.unlinkSync(targetPath);
      } catch (cleanupErr) {
        console.error(
          `回收站副本补偿删除失败（孤儿文件保留）: ${targetPath}: ${cleanupErr.message}`
        );
      }
      throw unlinkErr;
    }

    // 更新JSON文件
    const result = scanner.scanMusicDir(group);
    res.json({
      success: true,
      message: `文件 ${filename} 已移动到回收文件夹`,
      scanResult: result,
    });
  } catch (error) {
    log(`移动音乐文件失败: ${error.message}`, "error");
    res.status(500).json({
      success: false,
      error: `服务器错误: ${error.message}`,
    });
  }
});
}

module.exports = { registerMusicRoutes };
