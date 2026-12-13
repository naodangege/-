# 参与开发

感谢你愿意一起完善这个项目。这里没有复杂的门槛，能提问题就是贡献。

## 最受欢迎的贡献

1. **报 bug**：写清机型、系统版本、App 版本、复现步骤、期望结果。
2. **提需求**：在官网意见反馈里写清楚你为什么需要它。
3. **改代码**：从小问题开始，改完发 Pull Request。
4. **改文案 / 排版**：也很有价值。

## 开发流程

1. Fork 仓库，建一个分支，比如 `fix/lyric-offset` 或 `feature/queue-view`。
2. 按 README 跑起来，确认问题能复现。
3. 改动尽量小、单一目的；不要顺手重构无关代码。
4. 提交前检查：
   - 安卓端改了 `www/` 后必须 `npx cap copy android`
   - 发版前版本号要同步：`www/index.html`、`android/app/build.gradle`、`web-update/version.js`
   - APK 打包后解包验证 `assets/public/index.html` 里的版本号
5. 发 PR，说明改了什么、怎么验证、有没有副作用。

## 代码约定

- 前端 vanilla JS，不引入新框架，除非先 discuss。
- 中文注释可以，变量名用英文。
- 不要在仓库里提交：签名 keystore、`local.properties`、`node_modules`、APK、ffmpeg 二进制。

## 反馈板

公开建议墙：<https://w-rtx1gfnk.24hw.cn/URtqMKLnUrZa>

作者会逐条看，做过的会在反馈板上标「已处理」。
