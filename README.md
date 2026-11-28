# dsh-song-id

DeepSeek Harness（DSH）听歌识曲插件：给一条视频链接，自动提取音频并识别其中的歌曲（主要针对 B 站场景调优，也支持 yt-dlp 可解析的其他站点）。

## 功能

- **多链接支持**：提供 `song_identify` 工具，支持 B 站链接、BV 号、av 号、`b23.tv` 短链、YouTube 及其他 yt-dlp 可解析的视频链接。
- **双引擎并行识曲**：同时调用 **Shazam**（原版曲库）与 **网易云音乐**（DJ / 翻唱 / 二创丰富），返回歌名、歌手、专辑、封面、命中时间点及视频信息；串烧或混剪会列出多个候选（最多 8 首）。
- **补扫与升调兼容**：原速未命中时自动补扫更多位置，并尝试升调（×1.06 / ×1.12）以适配降调、变速视频；自动模式下任一引擎异常会自动降级由另一引擎兜底并给出诊断。
- **即时切换引擎**：DSH 设置页提供「听歌识曲 → 选择引擎」（自动 / Shazam / 网易云），切换即生效，无需重启宿主。
- **并发与缓存优化**：本地切片与长视频区间下载均采用限流并发；结果本地缓存 7 天（最多 500 条），按视频（含 B 站分 P）、参数与引擎隔离，`b23.tv` 短链解析后与完整链接共享缓存，且不缓存降级或不完整结果。
- **超时与取消安全**：端到端共享总超时并响应宿主取消信号，超时或中断时自动清理子进程树与临时文件。

## 安装与依赖

### 1. 安装插件

在 DSH 中挂载插件目录：

```bash
plugin_manager install_bundle target="link:<插件目录>"
```

首次安装或跨版本升级后，**重启一次 DSH** 生效。

### 2. 安装外部依赖

插件无 npm 运行时依赖，需要本机准备以下工具：

- **yt-dlp**：解析视频链接与下载音频（建议保持最新）。
- **ffmpeg**：音频切片与转码。
- **Python 3.9+**：运行 Shazam 引擎。首次识曲时会自动将 `shazamio` 安装到插件自带的 `vendor/py` 目录，不污染全局 Python 环境。

> 若在设置页固定选择「仅网易云」，则不需要 Python 与 `shazamio`（网易云引擎使用内置 WASM 指纹器，无需登录）。

安装完成后运行自检确认环境正常：

```bash
npm run doctor
```

## 用法

在对话中直接发送视频链接或 BV 号即可，例如：

- 「这个视频的 BGM 是什么：https://www.bilibili.com/video/BVxxxxxxxxxx/」
- 「BVxxxxxxxxxx 第 75 秒那段是什么歌？」

### 工具参数

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `url` | 是 | 视频链接、BV 号、av 号或 `b23.tv` 短链。 |
| `at` | 否 | 起始秒数（非负有限数字，需小于视频时长）；非法或越界值会被拒绝。**超过 60 分钟的长视频必须指定此参数**；省略则自动均匀采样。 |
| `clips` | 否 | 采样段数，范围 `1–5`，默认 `3`。 |
| `clipSeconds` | 否 | 每段时长（秒），范围 `5–30`，默认 `12`。 |
| `cookies` | 否 | `cookies.txt` 文件路径，用于需要登录或会员的视频（也可通过 `DSH_VIDEO_COOKIES` 配置）。 |

### 设置页

在 DSH 设置中找到「**听歌识曲 → 选择引擎**」：

- **自动（默认）**：双引擎并行，兼顾原版准确率与 DJ / 变调命中率。
- **Shazam**：仅用 Shazam，更适合原版歌曲，省去网易云请求。
- **网易云**：仅用网易云，更适合 DJ、翻唱、变调版本，无需 Python 环境。

## 环境变量

所有路径类环境变量均优先于系统 `PATH` 或默认位置：

| 变量 | 用途 |
| --- | --- |
| `DSH_YTDLP_PATH` | 指定 `yt-dlp` 可执行文件路径 |
| `DSH_FFMPEG_PATH` | 指定 `ffmpeg` 可执行文件路径 |
| `DSH_PYTHON_PATH` | 指定 Python 3.9+ 解释器路径（Windows 请给 `.exe` 而非 `.cmd`） |
| `DSH_SONGID_VENDOR` | 覆盖 `shazamio` 的安装目录（默认为插件内 `vendor/py`） |
| `DSH_VIDEO_COOKIES` | 默认 `cookies.txt` 路径（登录/会员视频使用） |
| `DSH_HOME` | DSH 数据根目录（默认 `~/.dsh`），决定配置、缓存与临时文件位置 |
| `DSH_SONGID_DEBUG` | 设为非空值时，插件加载异常直接抛出以便排查 |

## 数据文件

- 引擎偏好：`$DSH_HOME/storages/song-id/settings.json`
- 识别缓存：`$DSH_HOME/storages/song-id/cache.json`（删除即清空缓存）
- 临时切片：`$DSH_HOME/storages/song-id/tmp/`（每次识别结束后自动清理）

## 常见问题

- **提示需要登录 / 大会员 / HTTP 403**：从浏览器导出对应站点的 `cookies.txt`，通过 `cookies` 参数或 `DSH_VIDEO_COOKIES` 传入。
- **串烧、混剪或人声较重的片段没认出来**：用 `at` 指向音乐最清晰的秒数，或把 `clipSeconds` 调大到 `20`；DJ / 二创视频可在设置页切到「网易云」单独尝试。
- **想强制重新识别（绕过 7 天缓存）**：删除 `cache.json`，或在命令行使用 `node scripts/smoke.mjs <链接> --fresh`。

## 开发与测试

需要 Node.js 20 及以上版本。

```bash
npm test                                            # 运行全部离线单元测试
npm run doctor                                      # 依赖与网络自检
node scripts/install-vendor.mjs                     # 预装 shazamio 到 vendor/py
node scripts/smoke.mjs <视频链接> [秒数] [--fresh]    # 端到端真实识曲冒烟测试
```

## 更新日志

完整版本记录见 [CHANGELOG.md](./CHANGELOG.md)。

## 许可证

MIT
