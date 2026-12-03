import { canonical } from '../federation/wire.js'
import { isConsistentInspection } from '../exchange/inspection.js'
import { eventParticipants, initialCopy } from '../exchange/custody.js'
import { eventHash, genesis } from './chain.js'
import { manifestDigest } from './archiving.js'

function check(test, message) {
  if (!test) {
    throw new Error('台账校验失败：' + message)
  }
}

function equal(a, b) {
  return canonical(a) === canonical(b)
}

function checkCarry(previous, next, receipt, transfers, sequence) {
  const active = previous.transfer
  const transfer = next.transfer ?? active
  if (receipt.action === 'inspect') {
    check(isConsistentInspection(previous, next, receipt), '书况核验状态不一致')
    return
  }
  check(transfer?.id === receipt.transferId, '回执调书编号不吻合')
  switch (receipt.action) {
    case 'dispatch':
      check(previous.phase === 'available' && next.phase === 'dispatched'
        && next.transfer && !transfers.has(transfer.id), '调书开启状态不一致')
      transfers.set(transfer.id, { copy_id: next.id, opened_at: sequence, closed_at: null })
      break
    case 'receive':
      check(active?.id === next.transfer?.id && previous.phase === 'dispatched'
        && next.phase === 'loaned', '签收状态不一致')
      break
    case 'return':
      check(active?.id === next.transfer?.id && previous.phase === 'loaned'
        && next.phase === 'returning', '归还状态不一致')
      break
    case 'shelve': {
      const indexed = transfers.get(transfer.id)
      check(active && !next.transfer && previous.phase === 'returning'
        && next.phase === (active.condition === 'review' ? 'needs-review' : 'available')
        && indexed?.copy_id === next.id && indexed.closed_at === null, '入库状态不一致')
      indexed.closed_at = sequence
      break
    }
    default:
      check(false, '未知的台账动作')
  }
}

function inspectLegacyEvents(db, audience, states) {
  const transfers = new Map()
  const inspections = new Map()
  const access = db.prepare('SELECT member FROM event_access WHERE sequence = ? ORDER BY member')
  let sequence = 0
  let head = genesis(audience)
  for (const row of db.prepare('SELECT * FROM events ORDER BY sequence').iterate()) {
    sequence++
    const { next, receipt, participants, request } = JSON.parse(row.payload)
    const previous = states.get(row.copy_id)
    check(previous && next.id === previous.id && next.owner === previous.owner, '复本归属不一致')
    check(row.sequence === sequence && row.previous_hash === head, '事件顺序或前序摘要不一致')
    const expected = eventHash(audience, sequence, head, JSON.parse(row.payload))
    check(row.event_hash === expected, '事件摘要不一致')
    head = expected
    check(next.revision === previous.revision + 1 && next.revision === row.revision,
      '复本版本不连续')
    check(row.sender === request.sender && row.message_id === request.messageId
      && receipt.action === request.action && receipt.phase === next.phase
      && receipt.copyId === next.id && receipt.revision === next.revision, '回执与事件不一致')
    check(equal(participants, eventParticipants(previous, next)), '事件参与范围不一致')
    check(equal(access.all(sequence).map(entry => entry.member), participants), '事件访问范围不一致')
    checkCarry(previous, next, receipt, transfers, sequence)
    if (receipt.action === 'inspect') {
      const inspectionKey = next.owner + '/' + receipt.inspectionId
      check(!inspections.has(inspectionKey) && row.sender === next.owner, '书况单存在冲突')
      inspections.set(inspectionKey, sequence)
    }
    states.set(row.copy_id, next)
  }
  return { sequence, head, transfers, inspections }
}

// 整理后的台账：事件链由“现存事件 + 整理锚点”按全局序号拼接；
// 已删除正文的位置只保留锚点摘要与回执证据，整理包另行保存完整记录。
function inspectArchivedChain(db, audience, copies, copyRows, states) {
  const chainRow = db.prepare('SELECT next_sequence, head_hash FROM chain_state WHERE singleton = 1').get()
  check(chainRow, '缺少链状态记录')
  const liveRows = db.prepare('SELECT * FROM events ORDER BY sequence').all()
  const anchorRows = db.prepare('SELECT * FROM archived_events ORDER BY sequence').all()
  const liveBySequence = new Map(liveRows.map(row => [row.sequence, row]))
  const anchorBySequence = new Map(anchorRows.map(row => [row.sequence, row]))
  const total = chainRow.next_sequence - 1
  check(Number.isSafeInteger(total) && total >= 0, '链序号状态异常')

  const transfers = new Map()
  const inspections = new Map()
  const access = db.prepare('SELECT member FROM event_access WHERE sequence = ? ORDER BY member')
  const lastNodeKind = new Map()
  let head = genesis(audience)

  const stateFromAnchor = anchor => {
    const receipt = JSON.parse(anchor.receipt)
    const owner = copyRows.get(anchor.copy_id)?.owner ?? anchor.sender
    const state = {
      id: anchor.copy_id,
      owner,
      revision: anchor.revision,
      phase: receipt.phase,
      currentHolder: owner,
      transfer: receipt.transferId ? { id: receipt.transferId } : null,
    }
    if (receipt.action === 'shelve' && receipt.condition === 'review') {
      state.phase = 'needs-review'
      state.review = { transferId: receipt.transferId, condition: receipt.condition }
    }
    if (receipt.action === 'inspect') {
      state.phase = receipt.decision === 'withdraw' ? 'withdrawn' : 'available'
      if (receipt.decision === 'withdraw') {
        state.review = { inspectionId: receipt.inspectionId, finding: receipt.finding }
      }
    }
    return state
  }

  for (let sequence = 1; sequence <= total; sequence++) {
    const live = liveBySequence.get(sequence)
    const anchor = anchorBySequence.get(sequence)
    check(Boolean(live) !== Boolean(anchor), '链位置 ' + sequence + ' 的事件与整理锚点必须恰有其一')
    if (anchor) {
      check(anchor.previous_hash === head, '整理锚点 ' + sequence + ' 的前序摘要不衔接')
      check(/^[a-f0-9]{64}$/.test(anchor.event_hash), '整理锚点 ' + sequence + ' 的摘要格式异常')
      head = anchor.event_hash
      states.set(anchor.copy_id, stateFromAnchor(anchor))
      lastNodeKind.set(anchor.copy_id, 'anchor')
      continue
    }
    const row = live
    const payload = JSON.parse(row.payload)
    const { next, receipt, participants, request } = payload
    const previous = states.get(row.copy_id)
    check(previous && next.id === previous.id && next.owner === previous.owner, '复本归属不一致')
    check(row.previous_hash === head, '事件顺序或前序摘要不一致')
    const expected = eventHash(audience, sequence, head, payload)
    check(row.event_hash === expected, '事件摘要不一致')
    head = expected
    check(next.revision === previous.revision + 1 && next.revision === row.revision,
      '复本版本不连续')
    check(row.sender === request.sender && row.message_id === request.messageId
      && receipt.action === request.action && receipt.phase === next.phase
      && receipt.copyId === next.id && receipt.revision === next.revision, '回执与事件不一致')
    check(equal(participants, eventParticipants(previous, next)), '事件参与范围不一致')
    check(equal(access.all(sequence).map(entry => entry.member), participants), '事件访问范围不一致')
    checkCarry(previous, next, receipt, transfers, sequence)
    if (receipt.action === 'inspect') {
      const inspectionKey = next.owner + '/' + receipt.inspectionId
      check(!inspections.has(inspectionKey) && row.sender === next.owner, '书况单存在冲突')
      inspections.set(inspectionKey, sequence)
    }
    states.set(row.copy_id, next)
    lastNodeKind.set(row.copy_id, 'live')
  }

  check(chainRow.next_sequence === total + 1, '链序号推进状态与事件进度不一致')
  check(chainRow.head_hash === (total === 0 ? null : head), '链末端摘要与链状态不一致')
  for (const sequence of liveBySequence.keys()) {
    check(sequence <= total, '存在超出链状态的事件序号')
  }
  for (const sequence of anchorBySequence.keys()) {
    check(sequence <= total, '存在超出链状态的锚点序号')
  }

  // 复本材料化状态：末节点为现存事件时必须与完整投影一致；末节点在整理包时核对关键字段。
  for (const copy of copies) {
    const final = states.get(copy.id)
    const stored = JSON.parse(copy.state)
    if (lastNodeKind.get(copy.id) === 'live') {
      check(copy.revision === final.revision && equal(stored, final),
        '复本材料化状态与事件不一致')
    } else {
      check(copy.revision === final.revision && stored.revision === final.revision
        && stored.phase === final.phase, '复本材料化状态与整理锚点不一致')
      const lastAnchor = anchorRows.filter(row => row.copy_id === copy.id).at(-1)
      if (lastAnchor) {
        const receipt = JSON.parse(lastAnchor.receipt)
        if (receipt.action === 'inspect' && receipt.decision === 'release') {
          check(stored.phase === 'available' && !stored.review, '整理后的放行状态不一致')
        } else if (receipt.action === 'inspect' && receipt.decision === 'withdraw') {
          check(stored.phase === 'withdrawn' && stored.review?.inspectionId === receipt.inspectionId
            && stored.review?.finding === receipt.finding, '整理后的停借状态不一致')
        } else if (receipt.action === 'shelve' && receipt.condition === 'review') {
          check(stored.phase === 'needs-review'
            && stored.review?.transferId === receipt.transferId, '整理后的隔离状态不一致')
        }
      }
    }
  }

  let actualTransfers = 0
  for (const { id, ...row } of db.prepare('SELECT * FROM transfers').iterate()) {
    check(transfers.has(id) && equal(row, transfers.get(id)), '调书索引不一致')
    actualTransfers++
  }
  check(actualTransfers === transfers.size, '调书索引缺失记录')

  let actualInspections = 0
  for (const row of db.prepare('SELECT * FROM inspections').iterate()) {
    check(inspections.get(row.owner + '/' + row.inspection_id) === row.sequence, '书况单索引不一致')
    actualInspections++
  }
  check(actualInspections === inspections.size, '书况单索引缺少记录')

  // 整理调书索引与锚点归组互相核对。
  const archivedTransferRows = db.prepare('SELECT * FROM archived_transfers').all()
  const archivedTransferMap = new Map(archivedTransferRows.map(row => [row.id, row]))
  const anchorsByTransfer = new Map()
  for (const anchor of anchorRows) {
    const list = anchorsByTransfer.get(anchor.transfer_id) ?? []
    list.push(anchor)
    anchorsByTransfer.set(anchor.transfer_id, list)
  }
  for (const [transferId, anchors] of anchorsByTransfer) {
    const row = archivedTransferMap.get(transferId)
    check(row, '整理调书索引缺少 ' + transferId)
    const ordered = [...anchors].sort((a, b) => a.sequence - b.sequence)
    const dispatch = ordered.find(anchor => JSON.parse(anchor.receipt).action === 'dispatch')
    const shelve = ordered.find(anchor => JSON.parse(anchor.receipt).action === 'shelve')
    check(dispatch && shelve, '整理调书 ' + transferId + ' 缺少发运或入库锚点')
    check(row.copy_id === ordered[0].copy_id && row.opened_at === dispatch.sequence
      && row.closed_at === shelve.sequence && row.archive_id === ordered[0].archive_id,
      '整理调书索引与锚点不一致')
  }
  check(archivedTransferRows.length === anchorsByTransfer.size, '整理调书索引数量不符')

  // 整理书况单唯一性墓碑。
  const archivedInspectionRows = db.prepare('SELECT * FROM archived_inspections').all()
  const archivedInspectionMap = new Map()
  for (const anchor of anchorRows) {
    const receipt = JSON.parse(anchor.receipt)
    if (receipt.action === 'inspect') {
      archivedInspectionMap.set(anchor.sender + '/' + receipt.inspectionId, anchor.sequence)
    }
  }
  for (const row of archivedInspectionRows) {
    check(archivedInspectionMap.get(row.owner + '/' + row.inspection_id) === row.sequence,
      '整理书况单索引与锚点不一致')
  }
  check(archivedInspectionRows.length === archivedInspectionMap.size, '整理书况单索引数量不符')

  // 整理批次清单与锚点表、摘要互相一致。
  const archiveRows = db.prepare('SELECT * FROM archives ORDER BY created_at, id').all()
  for (const batch of archiveRows) {
    const manifest = JSON.parse(batch.manifest)
    check(batch.manifest_digest === manifestDigest(manifest), '整理清单摘要不一致')
    const batchAnchors = anchorRows.filter(row => row.archive_id === batch.id)
    check(batch.event_count === batchAnchors.length && batch.event_count === manifest.eventCount,
      '整理批次 ' + batch.id + ' 事件数量不符')
    check(batch.transfer_count === manifest.transferIds.length, '整理批次 ' + batch.id + ' 调书数量不符')
    check(canonical(batchAnchors.map(row => row.sequence).sort((a, b) => a - b))
      === canonical([...manifest.sequences].sort((a, b) => a - b)), '整理批次序号清单不符')
    check(batch.first_sequence === manifest.firstSequence && batch.last_sequence === manifest.lastSequence,
      '整理批次边界不符')
  }

  return {
    sequence: total,
    head: total === 0 ? genesis(audience) : head,
    copies: copies.length,
    transfers: actualTransfers,
    inspections: actualInspections,
    archives: archiveRows.length,
    archivedEvents: anchorRows.length,
  }
}

export function verifyRegister(db, audience) {
  const physical = db.prepare('PRAGMA quick_check').all()
  check(physical.length === 1 && physical[0].quick_check === 'ok', '数据库存储检查异常')
  check(!db.prepare('PRAGMA foreign_key_check').get(), '存在无关联的记录')
  const copies = db.prepare('SELECT * FROM copies').all()
  const copyRows = new Map(copies.map(copy => [copy.id, copy]))
  const states = new Map(copies.map(copy => [copy.id, initialCopy(copy)]))
  const hasArchives = Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'archives'").get())
  if (!hasArchives) {
    const report = inspectLegacyEvents(db, audience, states)
    for (const copy of copies) {
      const final = states.get(copy.id)
      check(copy.revision === final.revision && equal(JSON.parse(copy.state), final),
        '复本材料化状态与事件不一致')
    }
    let actualTransfers = 0
    for (const row of db.prepare('SELECT * FROM transfers').iterate()) {
      check(report.transfers.has(row.id) && equal(row, report.transfers.get(row.id)), '调书索引不一致')
      actualTransfers++
    }
    check(actualTransfers === report.transfers.size, '调书索引缺失记录')
    let actualInspections = 0
    for (const row of db.prepare('SELECT * FROM inspections').iterate()) {
      check(report.inspections.get(row.owner + '/' + row.inspection_id) === row.sequence, '书况单索引不一致')
      actualInspections++
    }
    check(actualInspections === report.inspections.size, '书况单索引缺少记录')
    return {
      sequence: report.sequence, head: report.head, copies: copies.length,
      transfers: actualTransfers, inspections: actualInspections, archives: 0, archivedEvents: 0,
    }
  }
  return inspectArchivedChain(db, audience, copies, copyRows, states)
}
