# 🐦 MagpieBoard for Android

面向 [Magpie](https://github.com/yetone/magpie) 网关的轻量开源 Android 看板。支持 Android 7.0+（建议更新系统 WebView），不依赖第三方运行库。手机直接连接你的局域网网关或 HTTPS 反向代理。

## 2.0 有什么变化

- **刷新更可靠**：路由页每次刷新都拉取近期请求。界面区分成功、部分数据不可用、鉴权失败和网络错误；失败时保留当前网关上次成功的结果并标出更新时间。应用进入后台会暂停自动刷新。
- **网关切换不串数据**：切换立即清除旧网关的显示，迟到的响应不会覆盖当前网关。用量周期分别缓存，关闭自动刷新在重启后仍然有效。
- **路由只显示网关实际返回的数据**：近期转发记录可回看；延时条按网关定义的时间点拆分，上下文占用标为估算。没有指标则显示 `—`。同供应商的额度快照不是历史候选名单。
- **异步网络及更小的 WebView 权限**：原生侧并行请求，页面只从应用内载入；不加载外链、不自动跟随网关重定向，也不把密钥写入 WebView 存储。

### 看板功能

| 页面 | 内容 |
| --- | --- |
| 额度 | 账号和窗口配额、重置时间、供应商读数状态、钱包余额（可识别的币种分开统计，共享钱包不重复计入） |
| 用量 | 今日／近 7 天／近 30 天，费用、请求、Token、缓存命中率、趋势和排行榜 |
| 路由 | 近期经网关转发的记录、拓扑、可用的延时和上下文数据，以及可搜索的模型目录 |
| 明细 | 最近一批请求及错误筛选，区分失败与取消 |

以下为 **1.x 历史截图**（个人信息已遮盖），2.0 的状态提示和路由细节有所变化：

| 账号额度 | 实时路由 | Cloudflare 配置 |
| :---: | :---: | :---: |
| <img src="screenshots/demo_quotas.png" alt="账号额度" width="260"> | <img src="screenshots/demo_routing.png" alt="实时路由" width="260"> | <img src="screenshots/demo_cloudflare.jpg" alt="Cloudflare Tunnel 配置示例" width="260"> |

## 安装

- 正式包见 [GitHub Releases](https://github.com/Jiao77/magpie-board-android/releases)。仓库内的 [`v1.0.0` APK](release/MagpieBoard-v1.0.0.apk) 仅为历史归档，不包含 2.0 的修复。
- 从当前源码构建的 2.0 测试包使用独立应用 ID，可与旧版并存，配置不共用。正式包覆盖安装时必须使用和旧版相同的签名证书；不要为了装测试包卸载旧版。

## 连接 Magpie 网关

1. 在网关开启局域网共享，例如运行 `magpie web --lan`，或按当前 Magpie 版本的「网络与共享」设置启用。记下网关地址和拥有所需看板权限的密钥。
2. 在手机端添加网关配置。局域网填写网关主机的局域网 IP，例如 `http://192.168.1.10:3425`（不能填手机的 `localhost`）。远程访问可将 Cloudflare Tunnel 的 HTTPS 域名指向网关，例如 `https://magpie.example.com`。
3. 点击「测试网关连通性」验证实际接口，再保存。权限受限的密钥可能能读请求明细，但不能读额度或用量；请以页面的接口提示为准。

HTTP 不加密，只应在可信局域网使用。远程连接请填写最终 HTTPS 地址，并使用 Android 系统信任的有效证书，不要使用需要再跳转的链接。地址可包含反代路径前缀，但不能包含用户名、密码、查询参数或片段。

## 从源码构建

需要 Python 3、JDK 17 或 21、Android SDK Platform 35（或以上）和 Build-Tools 35。将 `ANDROID_HOME` 指向 SDK 目录：

```sh
python3 build_apk.py
adb install -r app/build/standalone/MagpieBoard-v2.0.0-debug.apk
```

脚本默认产出调试签名包，不会改写 `release/` 中的历史 APK。`--unsigned` 生成未签名包。正式包使用 `--release`，通过环境变量提供**已有**签名密钥：`MAGPIE_SIGNING_KEYSTORE`、`MAGPIE_SIGNING_ALIAS`、`MAGPIE_SIGNING_STORE_PASS`；如密钥密码不同，再设置 `MAGPIE_SIGNING_KEY_PASS`。脚本不会自动生成发布密钥。

也可使用 Android Studio 打开仓库，或用 Gradle 8.9+（推荐 8.10.2，非 9.x）运行 `gradle :app:assembleDebug`。本项目不附带 Gradle Wrapper。

### 回归测试

```sh
node --test tests/*.test.cjs
# 用真实 Chromium 界面和模拟 Android 桥接跑端到端用例（Node.js 22+）：
CHROME_BIN=/path/to/chrome node --test tests/*.test.cjs
```

覆盖异步响应匹配、鉴权失败、缓存隔离、延时拆分与移动布局等；浏览器用例不替代 Android 真机和真实网关联调。

## 隐私与权限

- 应用没有第三方中转或遥测。它只向配置的网关请求看板数据，不发送模型调用。
- Android 上的网关地址和密钥保存在应用私有的 `SharedPreferences`，不复制到 WebView 存储，且应用关闭备份；不额外做应用级加密。从 1.x 覆盖升级时，清理旧 WebView 存储并保留原生配置。账号脱敏只影响看板显示，不改变网关返回的数据。

## 许可证与鸣谢

本项目使用 [MIT 许可证](LICENSE)。感谢 [LINUX DO](https://linux.do/) 社区和 Magpie 上游项目。
