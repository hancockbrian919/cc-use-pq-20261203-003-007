# 跨校图书馆签收接力站

接力站在馆站之间核验纸质图书的发运、签收、归还和入库消息。每次办理提交后，馆站会得到接力站签发的回执。发生网络中断时，发送馆可补领回执或用相同通信编号重新提交同一办理意图。服务使用书号和馆站标识，协议不含读者身份。

## 启动

使用 Linux 和 Node.js **22.23.4**。服务只使用 Node.js 内置模块，SQLite 台账由 `node:sqlite` 提供。Node.js 22 会为该模块输出实验性提示。

```sh
npm test
npm run build
npm run acceptance
```

验收脚本监听本机临时端口，生成合成馆站及临时密钥，办理一次跨校借还，重启后补领回执并核对备份。语法检查涵盖仓库内 JavaScript 文件。

可用 `node tools/provision.js demo --output state` 生成一个独立演练目录。命令输出新目录和接力站签名键编号。演练密钥只在本地生成，馆站验证键有效期为一天。在项目根目录执行以下命令，先将 `DEMO_DIR` 设为上一条命令输出的目录。

```sh
npm start -- --directory "$DEMO_DIR/directory.json" --relay-key "$DEMO_DIR/relay.pem" --relay-key-id relay-demo
```

默认服务监听 `127.0.0.1:8080` 并使用 `state/custody.sqlite`。多个独立演练使用不同的 `--database`。绑定其他地址时提供 `--tls-key` 与 `--tls-cert`，TLS 最低版本为 1.2。外部馆站使用与证书相符的 HTTPS 地址。使用私有 CA 时通过馆站工具的 `--ca` 指定信任证书。

## 办理过程

| 馆站动作 | 适用条件与结果 |
| --- | --- |
| `dispatch` 发运 | 可外借复本的原馆确认调书单，借阅馆处于开放状态，目录中存在相应单向通道。原馆在借阅馆正式签收前仍承担台账责任。 |
| `receive` 签收 | 指定借阅馆确认在途复本，成为当前保管馆。 |
| `return` 归还 | 原馆、借阅馆或该笔调书约定的代收馆确认实际收到图书，操作馆成为当前保管馆。书况可登记为 `review`。 |
| `shelve` 入库 | 原馆确认已经收到归还复本，完好复本恢复可借，待核书况进入隔离。 |
| `inspect` 书况核验 | 原馆用原调书号登记隔离复本的书况单，`intact`、`repaired` 恢复可借，`unsafe` 停止借出。原馆内书况单号唯一。 |

一次调书使用全台账唯一的 `transferId`。变更操作同时提交 `copyId` 和 `expectedRevision`，发运还带 `borrower`。归还可提供 `condition`，默认为 `intact`。书况核验还带 `inspectionId` 和 `finding`。从 `status` 查询最新版本，版本从零开始，成功变更后递增一位。

例如把下列消息正文另存为 `state/dispatch.json`，然后由合成的河馆发运复本。

```json
{
  "copyId": "copy-river",
  "expectedRevision": 0,
  "transferId": "loan-river-one",
  "borrower": "garden-lib"
}
```

```sh
node station/submit.js dispatch --settings "$DEMO_DIR/river-lib.json" --key "$DEMO_DIR/river-lib.pem" --message-id msg-river-one --body state/dispatch.json
```

查询动作包括 `status`（`copyId`）、`receipt`（原通信 `messageId`）和 `activity`（`after`、`limit`、可选 `copyId`）。首次读活动时 `after` 从零开始，后续使用 `nextAfter`，直到 `hasMore` 变为假。取值上限为 100。全台账序号用于定位回执，馆站活动页按参与范围过滤，序号可能跳跃。仅符合代收范围的第三馆可以查看当笔待归还复本的最少信息。参与范围结束后，历史馆站只能查询历史活动或补领自身回执。

有需要时可先用 `node station/queue.js stage dispatch msg-river-one` 登记相同的配置、密钥和正文。此后以 `deliver msg-river-one` 发送，或以 `recover msg-river-one` 补领，`list` 查看待发及已确认记录。待发目录默认是 `state/outbox`。馆站地方文件只由受信任的本机操作员管理，默认只给当前用户读写。回复未核验时保存原通信编号，先补领再决定重试。收到已签名的业务拒绝时，例如复本版本已经变化，先依当前业务状态判断是否需要发起另一笔独立办理。馆站工具退出码 2 表示已核验的拒绝，3 表示未能确认，1 表示本地准备错误。

## 信任目录和台账

目录绑定 `audience`、递增的 `revision`、馆站、单向通道及复本登记。馆站模式为 `active`、`return-only` 或 `suspended`。仅归还模式可归还、入库、核验书况和查询。每把密钥具有独立有效期及动作范围。建立调书时记录代收范围，之后仍按当前馆站和密钥的状态核验来信。修改目录后以更高版本重启服务，台账拒绝同版本的内容变化或回退，旧服务实例也会停止接受该台账的业务请求。

馆站可用 `node tools/provision.js key --output state/member.pem` 生成签名键，交付登记的材料是输出的公钥。接力站签名键独立保存。可用 `node tools/provision.js check --directory state/directory.json` 验证目录，或用 `enroll --directory state/directory.json --packet state/entry.json --output state/next.json` 把新密钥加入已登记馆站，生成下一版目录。登记来件包含 `member`、`keyId`、`publicKey`、`starts`、`expires`、`actions`。时间均为 UTC Unix 毫秒。实际投用由联盟管理员经可信渠道核实馆站公钥及发放接力站公钥，私钥保留在持有人本机。

```sh
node tools/register.js backup --database state/custody.sqlite --output state/custody-backup.sqlite
node tools/register.js check --database state/custody-backup.sqlite
```

备份通过 SQLite 在线备份取得一致文件。恢复时用 `check --audience` 核对接收范围，如已将末端摘要保存在独立可信位置，可加 `--head` 对照备份对应的摘要和事件进度。数据库内部的连锁摘要用于核对记录与投影的一致性，独立保存的摘要有助确认使用的是指定备份。完成校验后以匹配的目录在另一路径打开恢复副本，避免覆盖仍在使用的主台账；一套台账使用本地文件系统上的 SQLite，异地恢复副本由管理员择一接管。

## 历史整理、保全与凭证核验

借还流水逐年增长。联盟约定保留期限后，管理员可以把**已经办完的整笔调书**的完整通信与活动明细收起为归档包，日常台账只保留链锚点、编号墓碑和核验证据。整理以 `transferId` 为最小单位：一笔调书从发运到入库（含书况核验）的全部事件同进同出；即使几笔调书用过同一个复本，范围也只涉及被选中的调书，互不牵连。

**可整理条件**（`plan` 与 `run` 在写入事务内各评估一次）：调书已有入库关闭记录；复本不在 `needs-review`（即书况核验已完成）；没有处于 `held` 的保全记录；该笔调书的全部事件序号不晚于 `--through-sequence`、最晚受理时间不晚于 `--cutoff-at`。任一条件不满足都会出现在计划的 `blocked` 与 `blockers` 中（`OPEN_TRANSFER`、`PENDING_INSPECTION`、`PRESERVED`、`AFTER_SEQUENCE_CUTOFF`、`AFTER_TIME_CUTOFF`）。

整理在一个短事务内完成：删除所选事件的正文、事件与参与范围访问行、活调书与书况单索引；在 `archived_events` 写入每个事件的序号、摘要链、原通信编号唯一墓碑和回执证据，在 `archives`/`archived_transfers`/`archived_inspections` 写入批次与唯一性墓碑；完整记录（事件负载、访问范围、索引）导出为 0600 的签名归档包 `<archiveId>.archive.json`，清单摘要与接力站签名一并保存。全局链序号由 `chain_state` 单调推进，删除旧段后新事件接续最后一个链节点（可能是锚点）的摘要，序号永不复用。整理不停服、不加全联盟锁，馆站在整理前后都能正常办理；写入事务只在删除/插入的短暂窗口内串行。

### 办理保全

仍在追查或尚未完成书况核验的调书可先保全，保全后即使其早期发运距今很久也不会被任何整理批次收起。馆站用签名协议办理（密钥需含 `preserve` 动作；仅归还模式馆站同样可用）：

```sh
node station/credential.js preserve --settings "$DEMO_DIR/river-lib.json" --key "$DEMO_DIR/river-lib.pem" \
  --transfer loan-river-one --reason "对方仍在追查发运环节"
```

管理员也可直接操作台账：`node tools/archive.js preserve --database state/custody.sqlite --transfer loan-river-one --by alliance-admin --reason 追查中`，用 `release --transfer ...` 解除。同一调书重复保全是幂等的；对已整理的调书补办保全会把保全记录标记为 `archived` 并指向批次。管理员先 `plan` 再收到保全的竞态由 `run` 在 `BEGIN IMMEDIATE` 事务内重新评估解决：保全先提交，该笔即从本次批次剔除，其余调书照常整理，结果的 `skipped` 列出原因。

### 期满整理与进度查询

```sh
node tools/archive.js plan --database state/custody.sqlite                 # 只评估，不写入
node tools/archive.js run  --database state/custody.sqlite \
  --bundle-dir state/archives \
  --relay-key "$DEMO_DIR/relay.pem" --relay-key-id relay-demo             # 执行整理
node tools/archive.js status --database state/custody.sqlite              # 整理到哪里、谁在交接、有何证据
node tools/archive.js status --database state/custody.sqlite --transfer loan-river-one
```

`status` 输出每个整理批次（边界序号、事件/调书计数、清单摘要、归档包路径、签名情况）、全部保全记录、仍在交接的调书（在途 `openTransfers` 与待书况核验 `pendingInspection`），以及每个批次可借助的核验证据。馆站也可用签名动作 `archive`（请求体可带 `transferId`）查询同一进度。`run` 还会把批次摘要写入台账旁的独立进度日志 `state/custody.sqlite.archive-journal.json`（可用 `--journal` 改位置）。

归档包可用接力站公钥独立校验清单签名、记录摘要、事件摘要链与访问范围：`node tools/archive.js verify-bundle --bundle state/archives/arch-xxxx.archive.json --relay-key "$DEMO_DIR/relay.pem"`。若某馆当时未领到较早完成的回执，管理员可从归档包提取：`node tools/archive.js receipt --bundle ... --sender river-lib --message-id msg-river-one`。

### 事后凭证核验

整理后普通 `activity`/`status` 查询不再返回已收起的事件（参与范围行随事件删除），旧参与馆不会被重新带回历史；但各馆自己保存的**签名回执**仍可得到结论，无需恢复完整活动流水。馆站把 `station/submit.js` 保存的签名响应体，或 `station/queue.js` 生成的 `*.receipt.json`（自动解包 `acknowledgment`）交给凭证工具：

```sh
node station/credential.js verify --settings "$DEMO_DIR/river-lib.json" \
  --key "$DEMO_DIR/river-lib.pem" --proof state/msg-river-one.receipt.json
```

接力站先核验回执上的接力站签名与接收归属，再按回执序号/摘要比对整理锚点或现存事件，返回签名结果中的 `verdict`：

- `confirmed`：此前确实确认过的办理，`source` 为 `archive`（附 `archiveId`、`manifestDigest`、`archivedAt`）或 `live`；
- `mismatch`：凭证内容与该通信编号的锚点不一致，即沿用旧通信编号提交的另一笔办理；
- `unverifiable`：签名无效（`SIGNATURE_INVALID`）、接收方不符、范围不符或台账中查无记录（`NO_RECORD`），即无法查证的声称。

馆站也仍可用 `receipt` 查询原通信编号；正文已收起时由锚点中保存的回执证据应答，结果带 `archived.archiveId`。已经清理正文的通信编号若被用于新的写操作，接力站一律返回已签名的 `409 MESSAGE_ID_ARCHIVED`，不能再产生新的交接；已整理的 `transferId` 与馆内 `inspectionId` 同样保留唯一性墓碑，复用分别得到 `TRANSFER_ID_CONFLICT`、`INSPECTION_ID_CONFLICT`。

### 整理后备份与恢复点保护

整理后的 SQLite 备份经 `tools/register.js check`（或 `inspectDatabase`）时按“现存事件 + 整理锚点”重接全局链、核对批次清单、锚点墓碑与复本/调书/书况投影；从整理后备份在另一路径启动恢复实例，墓碑拦截、凭证核验和新办理接续与主台账完全一致（验收脚本覆盖此流程）。

值班员拿到**整理前备份**时仍可用 `node tools/register.js check --database <备份>` 核实历史（旧备份内部链完整），但不能凭选错恢复点把已收起的历史重新开放日常访问。接管前执行：

```sh
node tools/archive.js adopt-check --database state/custody-backup-pre.sqlite \
  --journal state/custody.sqlite.archive-journal.json --audience demo-federation
```

若候选备份仍含有进度日志中已整理序号的活事件，命令以 `RESTORE_POINT_ARCHIVED` 拒绝并列出重叠批次；整理后备份放行。服务启动时 `http/main.js` 的 `--archive-journal`（默认台账同名 `.archive-journal.json`）也会在打开台账时执行同一核对，错误恢复点无法作为日常台账启动；不带日志的旧备份不会被自动拦截，因此恢复接管必须先走 `adopt-check`。

## 通信格式与职责

`POST /v1/messages` 接受最多 8 KiB 的 UTF-8 JSON，拒绝重复字段、非整数字面量和未约定字段。传入信封含 `version`（1）、`audience`、`sender`、`keyId`、`sentAt`、`messageId`、`action`、`body` 与 `signature`。签名为 64 字节 Ed25519 签名的无填充 Base64URL。签名输入是 ASCII 前缀 `library-custody-message-v1`、换行、信封移除签名后的规范 JSON（递归按字段名的 UTF-16 顺序排序，UTF-8 编码，无多余空白）。默认接受过去 120 秒、未来最多 5 秒的请求。通信编号在发送馆内唯一，原样重发的业务语义与发送时间、密钥编号无关，且每次重发必须使用当时有效的密钥。

通过身份核验后的业务结果或拒绝均签名，响应签名域为 `library-custody-response-v1`。签章覆盖返回状态、接收方、请求摘要与业务结果。首次变更返回 201，同意图重发和查询返回 200。输入、身份或服务本身未能完成签发时，调用方会收到未签名的响应或连接错误。协议和配置约束位于 `federation/`（动作集合含五个办理动作与 `status`、`receipt`、`activity` 及整理相关的 `preserve`、`archive`、`credential`），业务责任转换和查询可见性位于 `exchange/`，事务写入、链核对、整理批次与凭证核验位于 `register/`（`schema.js` 表结构与迁移、`chain.js` 摘要链、`integrity.js` 归档感知校验、`archiving.js` 整理/保全/核验/恢复守卫、`store.js` 事务入口），馆站工具位于 `station/`（`submit.js`、`queue.js`/`outbox.js` 与 `credential.js`），管理员整理工具为 `tools/archive.js`，备份与目录工具位于 `tools/`，`http/` 提供服务入口。
