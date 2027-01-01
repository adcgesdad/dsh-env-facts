# dsh-env-facts

只读的环境事实层。一个工具 `env_facts`，三个域，把「现在这套 DSH 装了什么、关键目录在哪、跑的是哪个版本」一次说清。

## 为什么

回答「我装了什么插件」「关键目录在哪」「刚才那次重载成功了吗」这类问题，如果每次都要翻目录、比对文件时间，就慢且容易记错。这个插件把那些动作固定下来，输出带 `refreshedAt` 和 `source`。

它不是第二份真相：权威数据都在磁盘上（profile 的 package.json、cordis.patch.yml、unlag 日志），这里只做发现、归一化、补语义。**不写任何文件。**

## 三个域

| domain | 读什么 | 给出什么 |
| --- | --- | --- |
| `plugins` | `<profile>/package.json`、`node_modules` | 每个依赖的声明、实际 version、是否软链及目标；`dsh.profile.bundles` 与 dependencies 的对账（不在 bundles 里、bundles 里不是依赖）；断链告警 |
| `paths` | 由 `DSH_HOME` 推导 | DSH_HOME、profile、plugin-src、integrations、unlag 日志、unlag 插件等路径的存在性、大小、mtime |
| `runtime` | `process` + `~/.dsh/unlag-reload.log`（state 可达时优先 HTTP） | 宿主 pid / 启动时间 / node 或 electron 版本 / profile / cwd；unlag 最近一次重载的计数；`stale`：启动或上次刷新之后改过、正在跑的可能是旧代码的 link 包 |

## 用法

```
env_facts { domain: "plugins" }
env_facts { domain: "paths", refresh: true, profile: "web" }
env_facts { domain: "runtime" }
```

缓存很短的（plugins 60s / paths 60s / runtime 15s），刚改过文件就传 `refresh: true`。

## 已知边界

- 宿主进程的 cwd 不一定是任务工作区，所以 `paths` 只用 `DSH_HOME` 推导，不猜工作区。`runtime.host.cwd` 是宿主进程的真实 cwd，读它而不是拿它当工作区。
- `runtime` 里的 `pid` 是**宿主进程**（插件跑在宿主里），不是子进程；`electron` 为 null 说明这一份是 node 运行时。
- 宿主进程的环境变量里**没有 `DSH_WEB_URL`**（那是给工具子进程的），所以 `/dsh-unlag/state` 通常读不到。这时 runtime 域退回去读 `~/.dsh/unlag-reload.log` 的最后一段，从「plugins reloaded (…=0 …=0)」那一行拿计数；state 能连上时才优先用 state。
- `stale` 只可能是「疑似」：它比的是入口文件 mtime 与「宿主启动 / 最近一次重载完成」里更晚的那个。改完文件还没刷新就会报，刷新后自动消失。
- `runtime.host.cwd` 是宿主进程的真实 cwd，不是任务工作区。
- 依赖清单来自 profile 的 `package.json`；宿主在安装其他插件时会按 dependencies 重算 bundles，手装的软链条目可能被丢掉 —— 这个域会把「不在 bundles 里」直接报出来。
