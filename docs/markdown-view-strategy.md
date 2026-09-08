# Markdown 单一真源架构

## 不变量

1. `notes.content`、本地 `.md` 导入导出、CodeMirror 文档和 `Y.Text("markdown")` 表示同一份 UTF-8 Markdown；不存在 HTML 正文或富文本 JSON 正文。
2. 编辑器只修改 Markdown。阅读视图、目录、标题编号、搜索文本和便签标题都是可丢弃、可重建的投影。
3. 不通过 CSS 负高度、隐藏换行或正则替换 Markdown 语法来模拟富文本。CodeMirror 的行高模型必须与 DOM 布局一致。
4. 桌面端和 Web 端只组装平台能力；编辑器、解析、编号、目录、粘贴转换和协同绑定全部位于 `packages/ui`。

## 分层

### 文档层

- 唯一内容类型为 Markdown 字符串。
- 大文档按约 64 KiB 内容寻址块保存，普通编辑提交 UTF-16 文本补丁。
- 图片使用 `attachment://<id>` Markdown URL；平台层只负责保存和解析附件。
- HTML/Word 仅在粘贴边界转换为 Markdown，转换后不保留来源样式。

### 编辑层

- CodeMirror 6 负责源码编辑、撤销、选择、搜索、输入法和视口虚拟化。
- `@codemirror/lang-markdown` 提供语法树和高亮。源码模式显示真实 Markdown，不伪装成富文本。
- 标题索引增量维护；编号、目录和折叠消费该索引，但不写回自动编号。
- 折叠只使用 CodeMirror decoration 隐藏标题区间，不改变文档内容或行高估算。

### 渲染层

- 阅读模式使用 GFM Markdown 解析器和 HTML 白名单清洗器。
- Markdown 按块建立偏移索引；只把可见块解析为 DOM，避免大文档生成等量 DOM。
- 标题编号、可折叠区间和目录都复用编辑层标题索引。
- 阅读样式是一套独立的排版令牌，不覆盖 CodeMirror 内部 `.cm-line`。

### 协同与同步层

- 实时协同的 CRDT 根类型固定为 `Y.Text("markdown")`。
- Yjs update 是并发合并依据；Markdown 投影用于列表、搜索、历史、块存储和非实时设备同步。
- WebSocket 传 Yjs update、awareness 和带前后状态向量的 Markdown 小补丁；服务端只有在并发导致补丁基线失配时才请求一次完整 Markdown 投影。
- 浏览器离线 update 写入 IndexedDB；重连先合并服务端状态向量，再补发本地差量。
- 桌面端的常规多设备同步（包括 WebDAV）传输约 64 KiB 的内容寻址块、文档清单和因果元数据；Web 端的实时多人会话传输 Yjs update。两条传输链最终都落在同一 Markdown 字符序列和同一块存储接口，不使用 HTML 中间格式。
- WebDAV 是异步文件同步通道，不保存 Yjs snapshot。否则 45 MiB 正文会再产生一份同量级 CRDT 快照，并在每次普通编辑时重复上传。WebDAV 拉取后由 Markdown 块按需重建新的 `Y.Text("markdown")` 会话。
- WebDAV 首次同步上传全部去重块；普通编辑只上传哈希发生变化的块和小型清单。成功的 8 块并发批次立即记入按 `endpoint/workspace/epoch` 隔离的远端确认缓存，网络中断后从未确认批次继续。
- 同一便签不能同时由两套冲突算法静默覆盖：实时会话以 Yjs 合并结果生成 Markdown 投影；普通同步检测到并发分支时保留冲突副本。

## 模式边界

- **编辑**：稳定的 Markdown 源码模式。不会隐藏 `**`、`#` 等真实字符。
- **阅读**：完整渲染 Markdown、表格、图片、编号和折叠。
- 两种模式共享同一文档实例，不做 Markdown↔富文本往返转换。

这与 Obsidian 的核心思想一致：文件格式和编辑器实现解耦，Markdown 可被其他工具直接读取；应用增强能力都属于投影或索引，而不是私有正文格式。
