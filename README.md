# dsh-env-facts

只读的环境事实层。一个工具 `env_facts`，三个域，把「现在这套 DSH 装了什么、关键目录在哪、跑的是什么版本」一次说清。

## 安装

要求 DSH 版本满足 `package.json` 的 `engines.dsh`（0.2.1-rc.5 至 0.5.0 之前）。Git 安装方式有两种，任选其一：

**DSH 插件页**：打开 **插件 → 添加插件 → 安装第三方插件**，在「包名或地址」里填入

```
github:adcgesdad/dsh-env-facts
```

也可以填完整仓库地址 `https://github.com/adcgesdad/dsh-env-facts`。

**命令行**：

```sh
dsh plugin --profile desktop add github:adcgesdad/dsh-env-facts
```

把 `desktop` 换成目标 profile 名（如 `web`）。安装完成后组合包默认启用，重载或新开会话即可调用 `env_facts`。

**固定到某个提交**（可复现）：

```
github:adcgesdad/dsh-env-facts#<40 位完整 commit SHA>
```

Git 安装拿的是仓库当时的提交；要更新就在安装处填入带新提交号的地址重新安装。地址可以在 GitHub 仓库页的 **Code → Clone** 看到，提交号在 **Commits** 页复制。

## 为什么

回答「我装了什么插件」「关键目录在哪」「宿主跑的是什么版本」这类问题，如果每次都要翻目录、比对文件时间，就慢且容易记错。这个插件把那些动作固定下来，输出带 `refreshedAt` 和 `source`。

数据来自 profile 的 package.json、文件系统和宿主进程。**不写任何文件，不主动访问网络。**

## 三个域

| domain | 读什么 | 给出什么 |
| --- | --- | --- |
| `plugins` | `<profile>/package.json`、`node_modules` | 每个依赖的声明、实际 version、是否软链及目标；`dsh.profile.bundles` 与 dependencies 的对账（不在 bundles 里、bundles 里不是依赖）；断链告警 |
| `paths` | 由 `DSH_HOME` 推导 | DSH_HOME、profile、plugin-src、integrations 等路径的存在性、大小、mtime |
| `runtime` | `process` | 宿主 pid / 启动时间 / node 或 electron 版本 / profile / cwd / webUrl / sessionId |

## 用法

```
env_facts { domain: "plugins" }
env_facts { domain: "paths", refresh: true, profile: "web" }
env_facts { domain: "runtime" }
```

默认仅 `plugins` 缓存 60 秒。`paths` 和 `runtime` 默认每次读取。旧配置中显式指定的正整数 `pluginsTtlMs`、`pathsTtlMs` 和 `runtimeTtlMs` 仍生效。传 `refresh: true` 会先丢弃对应缓存，读取失败后也不会复用旧值。

## 已知边界

- 顶层 `profile` 是查询目标，仅接受单个目录名。`runtime.host.profile` 优先取宿主的 `profileContext.name`，再取 `DSH_PROFILE`，两者均未提供时为 `null`。
- `items[].exists` 为 `null` 表示无法确认。插件条目的存在性按目录项判断，断链时目录项仍存在，详情见 `note`。依赖、符号链接和 bundles 均不能证明插件已加载。

- `runtime` 里的 `pid` 是**宿主进程**（插件跑在宿主里），不是子进程；`electron` 为 null 说明这一份是 node 运行时。
- 宿主进程的 `cwd` 不一定是任务工作区；`paths` 只用 `DSH_HOME` 推导，不猜工作区。`runtime.host.cwd` 是宿主进程的真实 cwd，读它而不是拿它当工作区。
- `runtime.host.webUrl` / `sessionId` 来自宿主进程环境变量 `DSH_WEB_URL` / `DSH_SESSION_ID`，宿主里通常读不到 `DSH_WEB_URL`，为 null 是正常现象。
- 依赖清单来自 profile 的 `package.json`；宿主在安装其他插件时会按 dependencies 重算 bundles，手装的软链条目可能被丢掉 —— 这个域会把「不在 bundles 里」直接报出来。
