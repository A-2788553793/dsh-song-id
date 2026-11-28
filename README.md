# dsh-song-id

DeepSeek Harness（DSH）听歌识曲插件：给一条视频链接，自动提取音频并识别其中的歌曲（目前主要测试了 B 站链接，也支持 yt-dlp 可解析的其他站点）。

## 功能

- 提供 `song_identify` 工具，支持 B 站链接、BV 号、av 号、b23.tv 短链及常见视频链接。
- 同时调用 **Shazam** 与 **网易云音乐** 两个识曲引擎，返回歌名、歌手、专辑、封面、命中时间点及视频信息；串烧或混剪会列出扫到的多个候选。
- 原速未命中时自动补扫更多位置，并尝试升调（×1.06 / ×1.12）以兼容降调、变速的 DJ / 二创视频。
- 自动模式下任一引擎异常会自动降级由另一引擎兜底，并提示异常；不会缓存降级或不完整的识别结果。
- 设置页提供「听歌识曲」选项，可随时切换引擎偏好（自动 / 仅 Shazam / 仅网易云），无需重启 DSH。
- 识别结果本地缓存 7 天（最多 500 条），同一视频重复询问无需重新下载。
- 端到端共享 300 秒总超时与取消控制，超时自动清理下载/切片子进程树与临时文件。

## 安装与依赖

### 1. 安装插件

在 DSH 中从本地目录挂载 bundle：

```bash
plugin_manager install_bundle target="link:<插件目录>"
```

安装完成后**重启一次 DSH** 生效。

### 2. 安装外部依赖

插件无 npm 运行时依赖，但需要本机安装以下工具：

- **yt-dlp**：解析链接与下载音频（建议保持最新，可用 `DSH_YTDLP_PATH` 指定路径）。
- **ffmpeg**：音频切片与转码（需在 `PATH` 中，或用 `DSH_FFMPEG_PATH` 指定路径）。
- **Python 3.9+**：运行 Shazam 引擎（可用 `DSH_PYTHON_PATH` 指定 `.exe` 路径）。首次识曲时会自动将 `shazamio` 安装到插件自带的 `vendor/py` 目录，不污染全局环境。

> 网易云引擎使用内置 WASM 指纹器，无需额外依赖或登录。

安装完成后运行自检确认环境正常：

```bash
node bin/doctor.mjs
```

## 用法

在对话中直接发送视频链接或 BV 号即可，例如：

- 「这个视频的 BGM 是什么：https://www.bilibili.com/video/BVxxxxxxxxxx/」
- 「BVxxxxxxxxxx 第 75 秒那段是什么歌？」

工具参数：

- `url`（必填）：视频链接或 BV / av 号。
- `at`（可选）：起始秒数（非负有限数字，需小于视频时长）；省略则自动均匀采样。
- `clips`（可选）：采样段数，1–5，默认 3。
- `clipSeconds`（可选）：每段时长（秒），5–30，默认 12。
- `cookies`（可选）：`cookies.txt` 路径，用于需要登录或会员的视频（也可通过 `DSH_VIDEO_COOKIES` 环境变量配置）。

## 数据与配置

- 引擎偏好：`$DSH_HOME/storages/song-id/settings.json`
- 识别缓存：`$DSH_HOME/storages/song-id/cache.json`（删除即清空）
- 临时切片：`$DSH_HOME/storages/song-id/tmp/`（每次识别结束后自动清理）

## 开发与测试

需要 Node.js 20 及以上版本。

```bash
npm test                                  # 运行全部离线单元测试
npm run doctor                            # 依赖与网络自检
node scripts/install-vendor.mjs           # 预装 shazamio 到 vendor/py
node scripts/smoke.mjs <视频链接> [秒数]    # 端到端真实识曲冒烟测试
```

## 许可证

MIT
