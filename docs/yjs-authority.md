# Markdown / Yjs 权威模型

## 双重表示，不是双重真源

- 逻辑正文是 Markdown 字符序列。
- 单人和持久化接口使用 Markdown 内容块及文本补丁表示该字符序列。
- 协同会话使用 `Y.Text("markdown")` 表示同一字符序列；Yjs state 是并发历史，Markdown 是可读投影。
- HTML 永远不是正文，也不能覆盖 Markdown 或 Yjs。

## 初始化与迁移

1. 没有 Yjs state 的旧便签以规范化后的 `notes.content` 初始化 `Y.Text("markdown")`。
2. 服务端在首次协同连接时从内容块创建规范的 `Y.Text("markdown")`，再把一份 Yjs state 发给客户端，避免多个客户端重复播种大正文。
3. 已有 Yjs state 时先合并服务端与 IndexedDB 状态，再从 `Y.Text` 更新 CodeMirror；正文帧上限为 64 MiB，超过上限必须改走分块导入接口。
4. 旧 HTML 内容在边界处一次性转换为 Markdown；旧富文本 Yjs 根类型不复用，迁移后建立新的 Markdown Yjs state。

## 编辑与投影

- CodeMirror 本地 transaction 转成一个 Yjs transaction。
- 远端 Yjs delta 转成 CodeMirror changes，并用 origin 阻止回环。
- Markdown 投影默认提交 UTF-16 文本小补丁，并携带补丁前后的 Yjs state vector；服务端同时校验当前 CRDT 向量与当前块投影向量。只有并发基线失配或离线恢复时才提交一次完整 Markdown 投影。
- 标题、预览、搜索文本、历史版本和内容块都从 Markdown 投影生成。

## 恢复顺序

`服务端 Yjs state → IndexedDB 未发送 update → 本地补丁日志 → Markdown 投影校验`。

任一步骤都不能用较旧的投影覆盖较新的 CRDT 状态。无法确认因果关系时保留冲突副本，不静默丢弃内容。

## WebDAV 边界

- Yjs state 只属于实时云协同会话及其浏览器离线队列，不是 WebDAV 持久化格式。
- WebDAV v4 对正文只保存内容寻址 Markdown 块、块顺序清单和 causal version；旧 v4 对象中的 Yjs 字段在读取时忽略。
- 从 WebDAV 恢复的便签将 Yjs version 重置为 0。用户进入实时协同后，服务端从当前 Markdown 块创建新的 `Y.Text("markdown")`，不能把旧设备的 CRDT 快照合并到较新的 WebDAV 因果版本上。
- WebDAV 并发编辑由版本向量判断；无法排序的两条分支保留确定性冲突副本。实时会话内部的字符级合并仍由 Yjs 完成。
