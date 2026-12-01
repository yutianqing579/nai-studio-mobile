<p align="center"><img src="docs/icon.png" width="96" alt=""></p>

<h1 align="center">NAI 工作台（安卓版）</h1>

<p align="center">在安卓手机上独立运行的 NovelAI 生图工作台：写提示词、生成、管理图库、局部重绘，不需要电脑。</p>

> **原版说明**
> 本项目是 **[NovelAI Prompt Studio](https://github.com/LBEILC/NovelAIPromptStudio)**（PC 桌面版，作者 **[LBEILC](https://github.com/LBEILC)**）的安卓移植版。
> 功能设计、NovelAI 接口的请求格式、质量词与负面预设模板、Anlas 估算公式、局部重绘的区域与合成规则都参考自原版，并为手机重新编写。
> 想在电脑上使用请前往原项目：<https://github.com/LBEILC/NovelAIPromptStudio>。
> 本项目不是原作者发布的官方版本，问题请在本仓库反馈，不要打扰原作者。

## 截图

| 工作台 | 中文写提示词 | 图库 | 图片详情 | 局部重绘 | 中文词典 |
| --- | --- | --- | --- | --- | --- |
| <img src="docs/screenshots/workbench.png" width="140"> | <img src="docs/screenshots/assistant.png" width="140"> | <img src="docs/screenshots/library.png" width="140"> | <img src="docs/screenshots/detail.png" width="140"> | <img src="docs/screenshots/inpaint.png" width="140"> | <img src="docs/screenshots/dictionary.png" width="140"> |

截图中的图片来自测试用的模拟接口。

## 功能

- **工作台**：V5 / V4.5 / V4 全部 6 个模型（含 V5 Full Medium）；Tag 卡片编辑（中文译文、权重，长按拖动排序；可多选后一起拖动、移到最前/最后、复制或删除），每个框可单独切换成纯文本；输入中文或英文联想 Tag；Tag 按分类着色，可点分类只看这一类；标出重复的 Tag 并一键去重（可撤销）；认出 V5 控制词（复杂度、透明背景、年代感、视觉小说素材），可按组点选添加。
- **中文写提示词**：用中文描述画面，一键转成 tag。离线可用（内置常用说法表 + 词典拆词）；接入任意 OpenAI 兼容的大模型后，能听懂口语和复杂描述，并用词典核对每个 tag、修正模型编造的 tag，多人画面自动分到各自的角色框。
- **多角色**：每个角色单独的正面/负面提示词，5×5 网格定位或交给 AI 定位。
- **参数**：尺寸预设与自定义、质量词、负面预设、步数、CFG、Rescale、采样器、噪声计划、Seed 固定。
- **参考图**：底图（图生图）、Vibe（V4.5，自动编码并缓存）、精确参考（V4.5 和 V5；V5 支持服装参考、保持原服装、强度 0–5）。
- **Vibe 库**：导入 NovelAI 的 `.naiv4vibe` / bundle 文件或图片，已编码的再用不扣编码费；读图时图里带的 Vibe 一起载入；可导出 `.naiv4vibe`。
- **生成**：按官方客户端公式估算 Anlas，自动识别 Opus 免费范围；随机池 `__池名__` 每张各抽一次。
- **生成队列**：按「份」管理，可调张数、上下排序、暂缓、移除（可撤销）；整个队列可暂停/继续；长按「生成」可「加入队列，先不开始」，先排好几份再一起生成；重启后没跑完的还在（暂停状态）；令牌失效或 Anlas 不足时自动暂停。
- **局部重绘**：手指涂出要重画的地方（画笔/橡皮/撤销，双指缩放移动），改提示词、调重绘强度；大图只重画涂抹附近并羽化贴回；结果另存新图。
- **图库**：自动入库、瀑布流、按提示词或中文译文搜索、收藏、收藏集、回收站；长按图片进入多选；可开启「模糊敏感图片」（只模糊 NSFW 或全部模糊，敏感词可改，判断错了可单张改，顶部眼睛按钮暂时全部显示）。
- **读图**：读取 NovelAI 原图里的提示词和参数（包括藏在透明通道里的副本，PNG 和 WebP 都能读），一键送回工作台；也能从相册等 App「分享」到本应用。
- **修图**：放大、增强（5 档幅度、1×/1.5×/2× 放大、V5 Max、可调步数）、扩图（拖四条边或选比例，一次画完或按边分块，接缝羽化），以及导演工具（去背景、线稿、草图、上色、换表情、去杂物）。每样都先写出尺寸和价格。
- **词典**：内置 52,475 条中文 Tag，可自己改译文、加词条。
- **素材**：常用片段、角色素材、随机池，以及「组合」：把正面、负面、角色（可选参数）勾选打包成一份，一键用回工作台；已有的片段和角色可以长按拖进组合。
- **存储空间**：旧图自动压缩成高质量 WebP（约省 80–90%，生成信息保留，导出时还原成带信息的 PNG，收藏可保留原图）；回收站定期清空；没用的参考图和 Vibe 缓存自动清理；设置里可看用量明细。
- **主题**：11 套配色、强调色、自定义背景颜色和背景图片（可调遮罩和模糊）。
- **其他**：保存到相册、分享、ZIP 备份与恢复、NovelAI 官方或中转站连接；参数滑块只响应横向拖动，上下滑动页面不会误改。

所有图片和数据只存在手机上（AI 助手是可选的第三方服务，启用后你写的描述会发给你自己配置的服务商）；卸载应用会一起删除，换机或卸载前请先在「设置」里导出备份。

## 安装与使用

1. 在 [Releases](../../releases) 下载 APK 安装（需允许「安装未知来源应用」）。要求 Android 7.0 及以上。
2. 设置 → 连接 → 填入 NovelAI 持久令牌（novelai.net → 用户设置 → 账户 → 获取持久 API 令牌），点「测试连接」。
3. 回到工作台写提示词，点「生成」。

## 构建

不依赖 Android Studio 和 Gradle，只需要 JDK 11+、curl、unzip、zip：

```bash
./tools/fetch-tools.sh          # 下载 aapt2、android.jar、dx、apk 签名工具
./build.sh                      # 用调试密钥签名，输出 build/NAI-Studio-Mobile.apk
KEYSTORE=my.keystore KS_ALIAS=xxx KS_PASS=xxx ./build.sh   # 用自己的密钥签名
```

覆盖安装要求新旧 APK 使用同一个签名密钥。签名密钥不在仓库里，请自行妥善保管。

## 目录

- `android/`：原生外壳（WebView、网络请求、保存到相册、分享、文件选择）
- `www/`：界面和全部逻辑（原生 JavaScript 模块，无框架）
- `test/`：用模拟的 NovelAI 接口在浏览器里跑完整流程（Python + Playwright，`CHROME_PATH` 可指定浏览器）
- `tools/fetch-tools.sh`：下载构建工具

## 致谢与许可

- 原版 **NovelAI Prompt Studio**，作者 [LBEILC](https://github.com/LBEILC)，GPL-3.0：<https://github.com/LBEILC/NovelAIPromptStudio>
- 内置中文 Tag 词典派生自 [DanbooruSearchOnline](https://github.com/SuzumiyaAkizuki/DanbooruSearchOnline)（SuzumiyaAkizuki，GPL-3.0）
- 图标 [RemixIcon](https://github.com/Remix-Design/RemixIcon)（Apache-2.0），压缩库 [fflate](https://github.com/101arrowz/fflate)（MIT）
- 本项目由 [yutianqing579](https://github.com/yutianqing579) 与 Anthropic 的 AI 助手 **Claude** 共同完成

本项目按 [GNU GPLv3](./LICENSE) 发布。与 NovelAI 官方无关；使用时请遵守 NovelAI 的服务条款。

## 更新记录

- **1.6.0**：修图新增增强和扩图；提示词标出重复 Tag 并可一键去重、认出 V5 控制词并可按组添加、Tag 按分类着色；生成队列可暂停、排序、改张数、暂缓、移除，可先排好再生成，重启后保留；读取 WebP 里的生成信息；Vibe 库（导入/导出 .naiv4vibe，复用编码，载入图里自带的 Vibe）；可开关的敏感图片模糊；备份里带上参考图。
- **1.5.0**：Tag 多选：长按 Tag 原地松手（或「⋮ → 选择多个 Tag」）进入多选，点 Tag 勾选；选中的可以一起拖到新位置、移到最前/最后、复制、删除（删除可撤销）；工作台、角色框和局部重绘里都能用。
- **1.4.1**：修复图库长按进不了多选（安卓 WebView 自己的长按会抢先取消触摸）；提示词 Tag 可以长按直接拖到新位置（靠近上下边缘会自动滚动，返回键取消）；长按时用系统震动反馈。
- **1.4.0**：V5 开放精确参考（服装参考、保持原服装、强度 0–5、V5 比例尺寸，有精确参考时自动用 High）；存储空间治理：旧图自动压缩、回收站自动清空、清理无用数据、用量明细。
- **1.3.0**：每个提示词框单独切换文本/Tag；图库按行排列并可选排序；新增提示词组合与拖动存入；防误触滑块（另有 −/+ 和直接输入）；主题配色与背景图片。
- **1.2.1**：修复图库多选时底部工具栏显示成一串文字、无法删除的问题。
- **1.2.0**：新增「中文写提示词」（离线拆词 + 可选的 AI 助手）；中文搜索优先常用说法；V4.5 / V4 提示词含中文时生成前提醒。
- **1.1.0**：新增局部重绘；读图支持透明通道里的隐藏信息；TaleAPI 中转站的重绘适配。
- **1.0.0**：首个版本。
