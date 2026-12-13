# K音乐播放器（K Music Player）

一个从真实使用反馈里长出来的音乐播放器：电脑端（Electron）+ 安卓端（Capacitor 6）。

官网 / 意见反馈：<https://w-rtx1gfnk.24hw.cn/URtqMKLnUrZa>

## 功能

- 粘贴 B 站 / 抖音 / 快手 / 小红书 / 微博等视频链接，提取音频（FLAC / MP3 可选）或下载视频
- 音频可选 FLAC 无损 / MP3 通用格式（安卓端 ffmpeg 转码）
- 自动识别歌词，英文 / 日文歌自动配中文译文
- 歌词点句对齐、±0.5 秒微调，按歌记住偏移
- 手机线控：单击播放/暂停、双击下一首、三击上一首；支持蓝牙耳机与锁屏媒体键
- 固定下载目录 `Music/音乐播放器`，删除歌曲同时清理手机媒体库文件
- 应用内检查更新、直接下载安装
- 公开建议墙：所有人可提交、所有人可见

## 目录

- `desktop/src/`：Electron 电脑端源码
- `mobile/www/`：安卓端前端（HTML / CSS / JS）
- `mobile/android/`：Capacitor Android 工程
- `website/`：项目官网源码（含公开反馈板）

## 快速开始

### 电脑端

```bash
cd desktop/src
npm install
npm start
```

打包：`npm run dist`（使用 electron-builder）。

### 安卓端

```bash
cd mobile
npm install
# 改完 www/ 后必须同步到 Android assets
npx cap copy android
cd android
./gradlew assembleRelease
```

安卓端 ffmpeg 二进制未随仓库分发。请自行放置兼容 arm64-v8a 且带 `libmp3lame` 的 ffmpeg 到：

```
mobile/android/app/src/main/jniLibs/arm64-v8a/libffmpeg.so
```

> 注意：打包前请确认 ffmpeg 构建的许可证与你的发布方式兼容。

## 版本

- 安卓：3.11（versionCode 30）
- 电脑端：1.2.0

## 许可证

本项目自身代码采用 MIT 许可证，详见 `LICENSE`。第三方依赖（Electron、Capacitor、ffmpeg 等）遵循各自许可证。

## 参与

欢迎提 Issue、修 bug、加功能、改文案。请看 `CONTRIBUTING.md`。

## 网页版在线提取（免安装）

`web-extractor/` 是一个 Python Flask 单端口服务，浏览器打开即可按链接提取音频（MP3 / FLAC / M4A）或下载视频，无需安装 App。

```bash
cd web-extractor
pip install -r requirements.txt
python server.py          # 默认监听 3000，可用 PORT 环境变量覆盖
```

后端用 yt-dlp + imageio-ffmpeg 自带的 ffmpeg；文件临时生成，2 小时后自动清理。

> 说明：B 站对云端服务器 IP 有 HTTP 412 风控，网页版对 B 站链接会提示改用 App（App 走用户手机网络不受限）；其他主流视频网站可用。
