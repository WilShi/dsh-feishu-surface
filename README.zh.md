---
description: "将飞书或 Lark 作为完整的 DSH 对话客户端，支持流式卡片和常用管理操作。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-feishu-surface

[English](README.md) | 中文

## 概述

DSH 命令菜单对 `/feishu-status` 的标题和描述提供本地化展示，原宿主命令和状态查询行为保持不变。尚未配置时，命令使用当前已挂载插件解析出的语言返回可操作的设置提示。

本包把飞书或 Lark 机器人变成 DSH 客户端：通过卡片流式展示回答，处理审批和问题交互，收发图片与文件，并提供中文和英文的工作区、会话、模型、权限预设、计划模式及 Agent 预设操作。官方飞书 CLI 连接器继续负责飞书 OpenAPI 工具，本包只负责对话客户端。

## 目录

- [使用方式](#use-this-package)
- [实现方式](#understand-the-implementation)
- [Model Experience](#model-experience)
- [已知限制和后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="use-this-package"></a>
## 使用方式

Desktop 的 Web 组合会以内置但未配置的状态加载本插件。打开“设置 > 飞书”即可使用配置向导：扫描一次二维码可以创建新应用，也可以列出并完善已有应用；向导会处理机器人能力、权限、长连接事件、卡片回调、版本发布和 profile 凭据。手动配置会先验证已有 `appId` 与 `appSecret`，密钥留空时保留已经保存的值。两种方式都保留无关的 profile 配置行，在修改现有配置前创建备份，并通过 profile 重载使配置生效。`FEISHU_APP_ID` 和 `FEISHU_APP_SECRET` 环境变量仍然可用，原有 `$DSH_HOME/feishu` 会话映射和交互状态也会继续使用。

Desktop 升级时会自动替换已停用的 `@dsh-feishu/dsh-feishu` 配置行。启动迁移保留全部配置和注释，只从已启用 bundle 列表移除旧 bundle，保留旧依赖以便回退，并在更改任一 profile 文件前创建经过校验的备份。

在飞书中发送 `help` 或“帮助”即可打开中文操作面板。面板支持新建和切换工作区，默认列出 DSH 的全部会话（可按工作区或当前聊天筛选），可搜索、切换并打开「查看历史」翻页阅读会话记录；还支持选择模型与 Agent 预设、查看状态和日志等操作。普通文字、图片、文件、富文本和视频附件会进入当前 DSH 会话；回答先在一张实时卡片中更新，完成后再发送通知消息。

`/model` 会先通过官方会话控制器校验并切换当前会话，再保存默认模型。`/schedule` 直接读取官方 Host 定时任务服务，支持展示一次性、间隔、每天、每周和 Cron 提醒及其中文状态。`send_file` 与 `send_feishu_message` 工具在任意 DSH 会话中可用：默认发送到该会话绑定的飞书聊天，否则发送到最近活跃的飞书聊天，也可用 `chatId` 指定。

<a id="understand-the-implementation"></a>
## 实现方式

飞书诊断日志使用标准错误输出（stderr），包括尚未配置时的设置提示。启动器提供应用就绪信号时，这条提示只在启动成功后输出；帮助命令或启动失败导致插件树卸载时，待输出的提示会被取消。未提供就绪信号的宿主仍立即输出提示。应用标准输出（stdout）保留给 Web 启动地址和协议输出。文件日志、轮转策略和 `FEISHU_DEBUG` 过滤不受控制台输出流影响。

真实传输使用飞书长连接。持久化映射把每个聊天绑定到 DSH 会话和选中的工作区。桥接层直接使用 0.2.1 官方的 Agent、会话查询、定时任务、工作区、审批、提问、附件、模型选择、权限、计划模式和 Agent 预设服务。会话映射和可恢复队列状态通过串行原子写入保存，并对 Windows 临时替换冲突进行有限重试。内存传输用于无需真实凭据的 Loader 和端到端测试；如果轮询时 JSON 文件仍在写入，它会在有限宽限期内重试，持续无效的输入才会被丢弃。

<a id="model-experience"></a>
## Model Experience

### 飞书消息和文件发送

#### What the model sees

飞书文字及原生图片或文件引用会通过与 Web 客户端相同的已记录用户消息链路进入模型。任意 DSH 会话都可以使用 `send_file` 与 `send_feishu_message`；不指定 `chatId` 时默认用最近的飞书聊天。

#### Token effect

输入文字、附件说明和工具定义按数据量增加请求 token；卡片渲染和管理面板操作不会进入模型上下文。

#### KV Cache effect

只要 Agent 预设和工具集合不变，稳定的工具及提示词前缀可以继续复用。新消息只追加请求内容；切换预设或权限组合可能改变可复用前缀。

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- 真实机器人需要飞书应用凭据及开放平台权限；无密钥测试使用内存传输。
- 仍受飞书卡片和文件大小限制。过长的工具轨迹会摘要或导出为文件，超过平台限制的出站文件会被拒绝。
- 每个飞书聊天同一时间只指向一个当前会话；可切换到任意 DSH 会话（切换会迁移当前会话绑定）。会话列表默认显示全部会话。

<a id="dev-note"></a>
### 开发备注

无。
