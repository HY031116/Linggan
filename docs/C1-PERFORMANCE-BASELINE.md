# C1 性能基线（2026-09-24）

## 环境与数据

测量运行：2026-09-24 13:26（Asia/Shanghai）。机器为 Windows 10.0.26200、Node v22.23.2、11th Gen Intel Core i5-11400H @ 2.70GHz、12 逻辑核心、16,147 MiB RAM。

由 `scripts/measure-c1-baseline.ts` 在系统临时目录生成数据，并在结束时删除。没有读取项目 `data/` 或用户文档；清空了 LLM/Tavily 凭据环境变量，没有模型调用或网络请求。每个文档项目有 1,000 / 10,000 条 DB 文档记录，备份样本额外含每项目 100 个 4 KiB 文件（共 200 个）；长对话含 1,000 条、每条 3,456 字节 UTF-8 的合成文本。文档列表与长对话读取各重复 12 次，取 p50/p95。

## 结果

| 项目                                   |                                  本机结果 |
| -------------------------------------- | ----------------------------------------: |
| SQL.js 空库初始化（含 schema v1 建表） |                                  68.31 ms |
| 文档列表，1,000 条                     |                p50 12.35 ms；p95 26.61 ms |
| 文档列表，10,000 条                    |              p50 111.80 ms；p95 151.18 ms |
| 长对话读取，1,000 条                   |                                  39.66 ms |
| 同步备份，8.04 MiB                     | 258.45 ms；事件循环延迟 p99/max 274.46 ms |
| Worker 备份，8.04 MiB                  |  683.61 ms；事件循环延迟 p99/max 21.25 ms |
| RSS / heapUsed（读取与备份前）         |                          112.1 / 12.6 MiB |
| RSS / heapUsed（读取与两种备份后）     |                          179.6 / 21.0 MiB |

基准脚本运行：`npx tsx scripts/measure-c1-baseline.ts`。
## Electron renderer 首次绘制（headless）

使用 `scripts/measure-electron-startup.mjs` 启动真实 Electron 43 开发主进程与项目 renderer；5 次启动均创建全新的 OS 临时数据目录，清空 LLM/Tavily 凭据，没有外部模型/API 请求。脚本通过本机 loopback DevTools Protocol 读取 renderer Paint Timing，并捕获 PNG 截图确认绘制非空；每轮退出后只删除本次带专属前缀且已校验位于 `%TEMP%` 下的目录。运行命令：`node scripts/measure-electron-startup.mjs`。

| 指标 | 5 轮结果 |
| --- | ---: |
| Electron 进程启动 → 脚本观测到 FCP（含 CDP 轮询与 IPC 观测开销） | p50 1,649.0 ms；p95 1,937.1 ms |
| renderer 导航开始 → `first-contentful-paint` | p50 660 ms；p95 828 ms |
| FCP 后截图 | 5/5 非空，PNG 约 29.1 KiB |

这是 headless Chromium 的 renderer 绘制基线，不代表可见窗口在 Windows 桌面合成器上的首次呈现，也不是安装包冷启动。每轮是新用户数据目录但共享 OS 文件缓存；没有真实项目数据或大规模 Markdown 文件。脚本 1 次诊断轮与最终 5 轮均完成，未保留临时目录。

## Electron renderer 首次绘制（可见打包应用）

使用 electron-builder 生成的 `dist-release/win-unpacked` 目录启动 Electron 43 打包应用，不是 NSIS 安装器。共 3 轮；每轮使用新的 `%TEMP%` 数据根，隔离 `APPDATA`、`LOCALAPPDATA`、`USERPROFILE`，并传入独立 `--user-data-dir`。清空 LLM/Tavily 凭据，没有模型/API 调用。脚本通过 loopback DevTools Protocol 读取 renderer Paint Timing，并捕获 PNG 确认非空；退出后按专属前缀校验并清理临时目录。命令：PowerShell 设置 `LINGGAN_C1_PACKAGED_EXE` 为解包目录中的 `灵感 Linggan.exe`，设置 `LINGGAN_C1_RUNS=3` 后运行 `node scripts/measure-electron-startup.mjs`。

| 指标 | 3 轮结果 |
| --- | ---: |
| 打包应用进程启动 → 脚本观测到 FCP（含 CDP 连接与轮询开销） | p50 1,896.8 ms；p95 2,312.3 ms |
| renderer 导航开始 → `first-contentful-paint` | p50 1,028 ms；p95 1,032 ms |
| FCP 后截图 | 3/3 非空，约 68,487 字节/张 |

这补充了可见窗口启动下的 renderer 绘制观测，但指标仍是 renderer 的 Paint Timing，并非 Windows 桌面合成器实际呈现时间。测量对象是解包应用目录，不包含安装器安装/卸载过程。三轮样本仅适合建立初步基线，且共享 OS 文件缓存；没有真实项目数据或大规模 Markdown 文件。脚本早期因隔离目录未传 `--user-data-dir` 弹出 `app.getPath('userData')` 错误，修正 harness 后的上述三轮均通过，产品代码未因此修改。

## 新 NSIS 构建同批解包应用的离线冒烟

2026-09-24 在 `dist-release/verification-20260924/` 独立构建 NSIS 安装器，保留原有发布目录产物。安装器 `灵感 Linggan Setup 0.9.0.exe` 为 251,856,098 字节，SHA256 为 `97F1E983AC472266342A02ED5BF24321FE0C06D5D14DD6BBF33D4D9C894A081A`。取这次构建的 `win-unpacked/灵感 Linggan.exe`，设置 `LINGGAN_C1_PACKAGED_EXE`、`LINGGAN_C1_OFFLINE=1`、`LINGGAN_C1_RUNS=1` 后运行 `node scripts/measure-electron-startup.mjs`。每轮仍用隔离用户目录，不读取现有项目数据或调用模型。

这一轮以 Chromium `--host-resolver-rules=MAP * ~NOTFOUND` 禁用 DNS，页面达到 `complete`；lucide、marked、highlight.js、DOMPurify 均可用，渲染了 88 个图标；DOM 远程 script/link 数和 Performance 远程资源条目数均为 0；截图非空（68,487 字节）。进程启动到脚本观测 FCP 为 2,015.3 ms，导航到 FCP 为 1,060 ms。**这是单次离线启动冒烟，不计入上方三轮性能基线，也不用于设置分位数或回归阈值。**同批解包应用再次执行 1 轮隔离离线启动检查，结果一致；设置 `LINGGAN_C1_SCREENSHOT_DIR` 为工作区内已存在的验证目录后，保存 [1200×800 空项目首屏截图](evidence/a3b-offline-packaged-start.png)；人工复核未见资源缺失或明显遮挡。此检查未执行安装器安装/卸载、完整网络请求拦截、Linux 离线运行或其他页面与尺寸的视觉复核。
以上 headless 5 轮与空项目可见应用 3 轮均使用修正后的同一计时脚本重测。旧版脚本把截图及后续检查时间混入“进程启动 → 观测 FCP”，旧数字已由本节结果取代；导航到 FCP 取浏览器 Paint Timing，本机进程到观测 FCP 包含脚本连接/轮询开销。

## Ubuntu Xvfb 离线开发入口冒烟

[GitHub Actions 运行 35988865895](https://github.com/HY031116/Linggan/actions/runs/35988865895) 在 Ubuntu runner 先用 Node 20 完成测试与构建，再用 Node 22 安装 Electron 43，于 Xvfb 虚拟显示器中启动开发 renderer。由于 runner 的 `chrome-sandbox` 没有 SUID 所需所有权/权限，仅此 CI 冒烟显式使用 `--no-sandbox`；Chromium DNS 禁用，空数据目录且无模型凭据。页面 complete，四个本地前端库可用，88 个图标、远程 DOM 元素 0、远程 Performance 资源 0，截图 23,991 字节。单轮进程至脚本观测 FCP 5,723.9 ms，导航至 FCP 1,056 ms。**此结果用于验证 Linux 开发入口离线资源加载，不作为 Linux 启动性能基线或生产沙箱/打包应用验收。**
## Ubuntu Xvfb Linux 解包应用离线冒烟

[GitHub Actions 运行 35991301715](https://github.com/HY031116/Linggan/actions/runs/35991301715) 在 Ubuntu runner 以 `electron-builder --linux dir --x64` 生成解包应用，再用 Xvfb、隔离用户目录、DNS 禁用和仅 CI 的 `--no-sandbox` 启动 `dist-release/linux-unpacked/linggan`。单轮页面 complete，lucide/marked/highlight.js/DOMPurify 均可用，88 个图标，远程 DOM 元素和 Performance 资源各 0，截图 23,991 字节。进程至脚本观测 FCP 1,598 ms，导航至 FCP 560 ms。**这证明 Linux 解包产物的离线 renderer 可以启动，不是 AppImage 安装验证或 Linux 冷启动性能分布。**
## Ubuntu Xvfb AppImage extract-and-run 重复启动样本

[GitHub Actions 运行 36061328107](https://github.com/HY031116/Linggan/actions/runs/36061328107) 在 Ubuntu 24.04.5 hosted runner 构建 Electron 43 AppImage，以 `APPIMAGE_EXTRACT_AND_RUN=1` 通过 AppImage 内置运行器启动实际 `.AppImage` 文件，不经过 FUSE 挂载。测量环境为 Xvfb 可见 renderer、仅 CI 使用 `--no-sandbox`、Chromium DNS 禁用、无模型凭据；5 次顺序启动各自使用新的隔离用户数据目录。运行器启动、renderer 离线资源检查和清理均成功，没有遗留 Electron 子进程。

| 指标 | 5 轮结果 |
| --- | ---: |
| 进程启动 → 脚本观测到 renderer FCP | p50 1,861.7 ms；p95 6,299 ms |
| renderer 导航开始 → `first-contentful-paint` | p50 504 ms；p95 560 ms |
| 原始进程到 FCP 样本 | 6,299、1,861.7、2,012.4、1,825.2、1,842.8 ms |
| 离线资源检查/截图 | 5/5 通过；每轮四个本地库可用、88 个图标、远程 DOM/Performance 资源各 0；截图 23,991 字节 |

首轮进程到观测 FCP 远慢于后续四轮，故保留原始值，不把它隐藏在平均数中。这个小样本描述 GitHub Ubuntu runner 上的 AppImage extract-and-run 路径及 Xvfb renderer，不是 FUSE 挂载、Linux 桌面合成器或用户机器的性能分布，不设置回归阈值。

## 当前项目规模的隔离数据快照（可见打包应用）

2026-09-24 从项目开发数据目录只读复制 `linggan.db` 与 `projects/` 到每轮新的 Electron `--user-data-dir`，不复制 `config.yaml`、索引、模型、日志或备份；清空 LLM/Tavily 环境凭据，并以 Chromium DNS 禁用模式启动新 NSIS 构建同批的 `win-unpacked` 应用。源数据为 17,932,288 字节数据库、3 个项目、13 个 Markdown 文件（共 229,762 字节）；没有解析或输出文档正文。命令：设置 `LINGGAN_C1_PACKAGED_EXE` 为该解包应用、`LINGGAN_C1_SOURCE_DATA_DIR` 为工作区 `data/`、`LINGGAN_C1_OFFLINE=1`、`LINGGAN_C1_RUNS=5`，然后运行 `node scripts/measure-electron-startup.mjs`。每轮退出后清理对应临时副本；源数据库在前一轮复制测量前后 SHA256 相同。

| 指标 | 5 轮结果 |
| --- | ---: |
| 进程启动 → 脚本观测到 renderer FCP | p50 2,595.4 ms；p95 2,693.5 ms |
| renderer 导航开始 → `first-contentful-paint` | p50 1,204 ms；p95 1,268 ms |
| 进程启动 → 项目列表就绪（3 个项目均加载） | p50 2,856.6 ms；p95 2,952.8 ms |
| 离线资源检查 | 5/5 通过；四个前端库可用，184 个图标，远程 DOM 元素/Performance 资源各 0 |

一次预跑误将副本写入隔离 `APPDATA` 下的预期目录，但 `--user-data-dir` 覆盖了应用实际数据目录，页面仍为空项目状态；该组数字已排除。正式五轮使用 Electron 实际的隔离 `user-data-dir`，且每轮要求项目列表出现，否则脚本失败。FCP 观测时刻与项目列表就绪时刻分别采集，避免把异步项目加载算入 FCP。结果反映当前本机数据规模，不代表 1 万篇独立文件或其他用户的数据分布；未复制原配置，因此不包括原模型配置、索引预热或网络耗时。五轮共享 OS 文件缓存，仍不是安装器安装后的冷启动分布。
## 解释与边界

Worker 备份在这份小数据上的端到端耗时更长，但主事件循环延迟明显更低；应用启动与定时备份当前使用 Worker 路径。同步备份用于对照，不代表产品常规启动路径。SQL.js 快照导出仍发生在主线程，所以 Worker 模式仍观察到约 21 ms 的事件循环延迟。

SQL.js 部分测到数据库初始化；Electron 部分覆盖开发 headless renderer 与可见解包应用的 FCP。除当前项目规模隔离副本外，现新增 GitHub hosted Windows runner 上 NSIS 安装后 5 轮隔离 profile 启动测量（见文末）；它描述同一 runner 的连续独立进程启动，不代表用户机器分布或 OS 冷启动。仍未测模型预热/调用、万级独立 Markdown 文件或原生 Linux 桌面/生产沙箱性能分布；Ubuntu AppImage extract-and-run 和 Windows NSIS 测量都只是 CI 诊断样本。空项目可见解包应用只有 3 轮、当前项目规模只有 5 轮，不能据此设回归阈值。RSS 只记录操作前后，没有强制 GC，因此不能当作稳态内存泄漏结论。当前数据基线不证明需要新增 Worker 或拆分服务。

## NSIS 安装版离线启动与卸载检查

2026-09-24 使用 SHA256 为 `97F1E983AC472266342A02ED5BF24321FE0C06D5D14DD6BBF33D4D9C894A081A` 的安装器，在工作区专用验证目录静默安装，安装器退出码为 0。安装后的 `灵感 Linggan.exe` 以一轮可见窗口启动，使用测量脚本创建的隔离 APPDATA/LOCALAPPDATA/USERPROFILE 与用户数据目录，并启用 Chromium DNS 禁用。页面达到 `complete`，lucide、marked、highlight.js、DOMPurify 均可用，88 个图标，远程 DOM 元素和 Performance 资源均为 0，截图 68,487 字节；进程启动至脚本观测 FCP 3,909.4 ms，导航至 FCP 1,256 ms。该单轮仅为安装后离线冒烟，不纳入性能分布。

静默卸载程序返回码为 0，但安装目录留下 `resources/app.asar`。查询未发现从该安装路径运行的 Electron 进程，但 Restart Manager 确认占用方为当前 Codex 桌面进程（ChatGPT.exe）；本次未结束宿主进程或强制删除。故安装启动路径已验证，完整卸载清理仍未通过；工作区临时目录需要在文件占用解除后清理。

## NSIS 安装版重复测量（2026-09-25）

为尝试补足安装器安装后的冷启动分布，在全新工作区隔离目录使用同一 SHA256（`97F1E983AC472266342A02ED5BF24321FE0C06D5D14DD6BBF33D4D9C894A081A`）安装；安装退出码为 0。运行一轮隔离离线启动时，Electron 已报告 renderer 调试目标，但在第一条 CDP 性能命令返回前连接关闭。stderr 显示 GPU 子进程多次以 `0xc0000135` 退出并报 GPU process 不可用；增加 `--disable-gpu` 的诊断重试仍复现，因此没有有效 FCP、离线资源检查或截图。本次失败不代表正常用户配置下的安装版启动失败，也不计入任何性能样本。

本机两次验证安装的静默卸载命令都返回 0，但检查时安装目录仍保留应用文件；未强制删除。现有证据无法确认本机残留原因，清理状态保持未验收。此前 2026-09-24 的单轮安装版离线冒烟仍是一次独立的成功冒烟，不构成性能分布。

2026-09-25 的 GitHub Actions Windows Server 2025 运行 [36069206504](https://github.com/HY031116/Linggan/actions/runs/36069206504) 使用 A3b 当前 NSIS 构建完成隔离静默安装、安装版离线启动和静默卸载；renderer complete，四个本地库可用、88 个图标、远程 DOM/Performance 资源各 0，截图 47,646 字节。单次进程至观测 FCP 2,082.8 ms、导航至 FCP 1,112 ms；卸载后安装目录无残留。该 hosted runner 单轮只用于证明该环境中的安装包运行路径，不计入冷启动性能分布，也不能证明本机 GPU 子进程失败已解决。

2026-09-25 对该失败做只读排查：Windows Secondary Logon（`seclogon`）当前为 Running、Manual（按需启动）；安装目录中的 Electron 主程序所带 `d3dcompiler_47.dll`、`dxcompiler.dll`、`dxil.dll`、`ffmpeg.dll`、`libEGL.dll`、`libGLESv2.dll`、`vk_swiftshader.dll`、`vulkan-1.dll` 与当前 `node_modules/electron/dist` 副本逐个 SHA256 一致；系统登记了 x64 Visual C++ Runtime `14.44.35211.00`，`vcruntime140.dll`、`vcruntime140_1.dll`、`msvcp140.dll`、`concrt140.dll` 均存在。用现有 PE 解析库检查 Electron dist 目录全部 9 个 EXE/DLL 的静态及延迟导入，所有非 Windows API Set 依赖均可在应用目录或 System32 找到；该检查不能覆盖运行时 `LoadLibrary` 及 GPU 驱动动态加载依赖。以上排除了 Secondary Logon 未启动、上述 Electron DLL 漏打包、VC++ Runtime 未安装或静态导入项缺失这几种直接解释，但仍不能确定 `0xc0000135` 的具体缺失模块。

同一时间窗口的 System 日志另有主程序 `0x80000003` 未处理异常弹窗记录；Application/WER 未找到对应的应用崩溃事件，无法证明它与 GPU 子进程退出相关，因此作为独立诊断线索保留。系统自带 `sxstrace.exe`，但在当前运行上下文启动跟踪返回 `StartTrace failed`、未生成 ETL；它本身也只用于 Side-by-Side 激活跟踪，不能替代 DLL 运行时加载跟踪。本机未找到 `dumpbin`、`sigcheck`、Dependencies、ProcDump 等工具，未安装新工具，也未结束 Codex 宿主进程或强制清理安装目录。下一步需要在可工作的 Windows loader/runtime trace 环境中捕获 GPU 子进程实际加载失败的 DLL 名称，再决定修复打包依赖还是本机图形驱动环境；在此之前不重跑相同条件的安装启动测量。

2026-09-25 又只读检查了系统 `wpr.exe`：未在录制；内置 GeneralProfile 与 GPU profile 都包含 Kernel Loader 关键词，但详细配置分别声明 968 与 1,634 个 1 MiB 环形缓冲区，且 profile 是广域性能采集，不保证报告失败的 `LoadLibrary` 模块名。没有启动 WPR、生成 ETL 或安装 WPA；因此没有新增运行时加载证据，也不将该探查当作 GPU 故障修复。
## GitHub Actions Windows NSIS 安装版五轮进程启动样本（2026-09-25）

A3b 的 Windows 安装版 smoke 扩为安装后连续启动 5 次。GitHub Actions run [36106108948](https://github.com/HY031116/Linggan/actions/runs/36106108948) 在 Windows 与 Ubuntu 均通过；Windows 使用 Electron 43.0.0、Node v22.23.2 和 windows-latest hosted runner，完成静默安装、5 轮可见启动及静默卸载。每轮使用新的 APPDATA/LOCALAPPDATA/USERPROFILE 与 Electron user-data-dir，清空模型凭据并禁用 Chromium DNS；因此未读取用户项目或调用模型/联网服务。

进程启动至脚本观测 FCP（ms）的原始值为 2576.1、1823.8、1648.5、1746、1648.1；p50 1746 ms、p95 2576.1 ms。导航至 FCP（ms）为 1432、784、756、812、724；p50 784 ms、p95 1432 ms。五轮均 readyState=complete，lucide/marked/highlight.js/DOMPurify 均加载，88 个图标，远程 DOM 元素与资源请求均为 0，截图为 47,644～47,649 字节；静默卸载通过且安装目录无残留。五轮连续运行共享 runner 的 OS 文件缓存，样本只反映该 hosted runner 的隔离 profile 启动路径，不代表 OS 冷启动、用户机器分布或性能回归阈值。

首次多轮尝试 [36105352770](https://github.com/HY031116/Linggan/actions/runs/36105352770) 在清理 Chromium profile 临时文件时遇到 Windows EBUSY。测量脚本现先终止 Electron/Chromium 进程树，并对隔离临时目录的 EBUSY/EPERM/ENOTEMPTY 清理做有界重试；重跑 [36106108948](https://github.com/HY031116/Linggan/actions/runs/36106108948) 全部通过。该 CI 结果与本机 NSIS GPU 子进程 0xc0000135 是不同环境的证据，不能据此声称本机根因已解决。
