import { randomBytes, sign, verify } from 'node:crypto'
import {
  chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Fault } from '../federation/contract.js'
import { decodeJson } from '../federation/json.js'
import { canonical, hash } from '../federation/wire.js'
import { eventHash } from './chain.js'
import { transaction } from './schema.js'

export const ARCHIVE_BUNDLE_FORMAT = 'library-custody-archive-bundle-v1'
export const ARCHIVE_MANIFEST_FORMAT = 'library-custody-archive-manifest-v1'
export const ARCHIVE_BUNDLE_DOMAIN = 'library-custody-archive-bundle-v1'
export const ARCHIVE_MANIFEST_DOMAIN = 'library-custody-archive-manifest-v1'
const RESPONSE_DOMAIN = 'library-custody-response-v1'

export function manifestDigest(manifest) {
  return hash(ARCHIVE_MANIFEST_DOMAIN, manifest)
}

export function signManifest(manifest, privateKey) {
  return sign(null, Buffer.from(ARCHIVE_MANIFEST_DOMAIN + '\n' + canonical(manifest)), privateKey)
    .toString('base64url')
}

export function verifyManifestSignature(manifest, signature, publicKey) {
  let bytes
  try {
    bytes = Buffer.from(signature, 'base64url')
  } catch {
    return false
  }
  if (bytes.length !== 64 || bytes.toString('base64url') !== signature) {
    return false
  }
  return verify(null,
    Buffer.from(ARCHIVE_MANIFEST_DOMAIN + '\n' + canonical(manifest)), publicKey, bytes)
}

export function defaultJournalPath(databasePath) {
  const resolved = resolve(databasePath)
  return join(dirname(resolved), basename(resolved) + '.archive-journal.json')
}

export function preservationView(row) {
  if (!row) {
    return null
  }
  return {
    transferId: row.transfer_id,
    requestedBy: row.requested_by,
    reason: row.reason,
    createdAt: row.created_at,
    status: row.status,
    archiveId: row.archive_id,
    releasedAt: row.released_at,
  }
}

export function archiveView(row) {
  return {
    id: row.id,
    audience: row.audience,
    createdAt: row.created_at,
    throughSequence: row.through_sequence,
    cutoffAt: row.cutoff_at,
    eventCount: row.event_count,
    transferCount: row.transfer_count,
    firstSequence: row.first_sequence,
    lastSequence: row.last_sequence,
    manifestDigest: row.manifest_digest,
    signaturePresent: Boolean(row.signature),
    package: row.package,
    manifest: JSON.parse(row.manifest),
  }
}

// 把全部事件按回执上的调书编号归组。一次调书的所有事件（含书况核验）属于同一组，
// 整理以“整笔调书”为最小单位，因此同一复本上的多笔调书互不牵连。
function loadGroups(sql) {
  const groups = new Map()
  for (const row of sql.allEvents.all()) {
    const payload = JSON.parse(row.payload)
    const transferId = payload.receipt?.transferId
    if (!transferId) {
      continue
    }
    let group = groups.get(transferId)
    if (!group) {
      group = { transferId, rows: [] }
      groups.set(transferId, group)
    }
    group.rows.push(row)
  }
  for (const group of groups.values()) {
    group.rows.sort((a, b) => a.sequence - b.sequence)
  }
  return groups
}

// 整理前的范围评估：只选择已经办完、没有待完成书况核验、未被保全且完整落在边界内的调书。
export function evaluateArchive(sql, filters = {}, now = Date.now()) {
  const through = filters.throughSequence ?? Number.MAX_SAFE_INTEGER
  const cutoffAt = filters.cutoffAt ?? null
  const groups = loadGroups(sql)
  const transferIndex = new Map(sql.allTransfers.all().map(row => [row.id, row]))
  const preservationIndex = new Map(sql.listPreservations.all().map(row => [row.transfer_id, row]))
  const pendingReview = new Map()
  for (const copy of sql.allCopies.all()) {
    const state = JSON.parse(copy.state)
    if (state.phase === 'needs-review' && state.review?.transferId) {
      pendingReview.set(state.review.transferId, copy.id)
    }
  }
  const chain = sql.chainState.get()
  const headSequence = (chain?.next_sequence ?? 1) - 1
  const items = []
  for (const group of groups.values()) {
    const sequences = group.rows.map(row => row.sequence)
    const firstSequence = Math.min(...sequences)
    const lastSequence = Math.max(...sequences)
    let maxAcceptedAt = 0
    for (const row of group.rows) {
      const receipt = JSON.parse(row.payload).receipt
      maxAcceptedAt = Math.max(maxAcceptedAt, receipt.acceptedAt ?? 0)
    }
    const index = transferIndex.get(group.transferId)
    const hold = preservationIndex.get(group.transferId)
    const blockers = []
    if (!index || index.closed_at == null) {
      blockers.push('OPEN_TRANSFER')
    }
    if (pendingReview.has(group.transferId)) {
      blockers.push('PENDING_INSPECTION')
    }
    if (hold?.status === 'held') {
      blockers.push('PRESERVED')
    }
    if (lastSequence > through) {
      blockers.push('AFTER_SEQUENCE_CUTOFF')
    }
    if (cutoffAt != null && maxAcceptedAt > cutoffAt) {
      blockers.push('AFTER_TIME_CUTOFF')
    }
    items.push({
      transferId: group.transferId,
      copyId: group.rows[0].copy_id,
      firstSequence,
      lastSequence,
      eventCount: group.rows.length,
      maxAcceptedAt,
      openedAt: index?.opened_at ?? null,
      closedAt: index?.closed_at ?? null,
      preservation: preservationView(hold),
      blockers,
      eligible: blockers.length === 0,
    })
  }
  for (const hold of preservationIndex.values()) {
    if (!groups.has(hold.transfer_id)) {
      items.push({
        transferId: hold.transfer_id, copyId: null, firstSequence: null, lastSequence: null,
        eventCount: 0, maxAcceptedAt: null, openedAt: null, closedAt: null,
        preservation: preservationView(hold), blockers: ['NO_EVENTS'], eligible: false,
      })
    }
  }
  const byFirst = (a, b) => (a.firstSequence ?? Number.MAX_SAFE_INTEGER) - (b.firstSequence ?? Number.MAX_SAFE_INTEGER)
  return {
    generatedAt: now,
    throughSequence: filters.throughSequence ?? null,
    cutoffAt,
    headSequence,
    eligible: items.filter(item => item.eligible).sort((a, b) => a.lastSequence - b.lastSequence),
    blocked: items.filter(item => !item.eligible).sort(byFirst),
    transfers: items.sort(byFirst),
  }
}

export function filePreservation(sql, { transferId, requestedBy, reason = '', now }) {
  const existing = sql.preservation.get(transferId)
  if (existing) {
    if (existing.status === 'held') {
      return { repeated: true, preservation: preservationView(existing) }
    }
    if (existing.status === 'released') {
      sql.reholdPreservation.run(requestedBy, reason, now, transferId)
      return { repeated: false, preservation: preservationView(sql.preservation.get(transferId)) }
    }
    return { repeated: true, preservation: { ...preservationView(existing), alreadyArchived: true } }
  }
  const liveTransfer = sql.transfer.get(transferId)
  const archivedTransfer = sql.archivedTransfer.get(transferId)
  if (!liveTransfer && !archivedTransfer) {
    throw new Fault(404, 'TRANSFER_UNKNOWN', '台账中没有该调书编号，无法办理保全')
  }
  sql.insertPreservation.run(transferId, requestedBy, reason || '', now)
  if (archivedTransfer) {
    sql.archivePreservation.run(archivedTransfer.archive_id, transferId)
    return {
      repeated: false,
      preservation: { ...preservationView(sql.preservation.get(transferId)), alreadyArchived: true },
    }
  }
  return { repeated: false, preservation: preservationView(sql.preservation.get(transferId)) }
}

export function releasePreservation(sql, transferId, now) {
  const row = sql.preservation.get(transferId)
  if (!row) {
    throw new Fault(404, 'PRESERVATION_UNAVAILABLE', '该调书没有保全记录')
  }
  if (row.status !== 'held') {
    throw new Fault(409, 'PRESERVATION_STATE', '只有保全中的调书可以解除保全', { status: row.status })
  }
  const changes = sql.releasePreservation.run(now, transferId).changes
  if (changes !== 1) {
    throw new Error('保全状态更新失败')
  }
  return preservationView(sql.preservation.get(transferId))
}

function transferDetail(sql, transferId, now) {
  const preservation = sql.preservation.get(transferId)
  const live = sql.transfer.get(transferId)
  const archived = sql.archivedTransfer.get(transferId)
  let eventCount = 0
  let sequences = []
  for (const row of sql.allEvents.all()) {
    if (JSON.parse(row.payload).receipt?.transferId === transferId) {
      eventCount++
      sequences.push(row.sequence)
    }
  }
  const anchors = sql.listArchivedEvents.all().filter(row => row.transfer_id === transferId)
  return {
    transferId,
    generatedAt: now,
    location: live ? 'ledger' : archived ? 'archive' : 'unknown',
    preservation: preservationView(preservation),
    live: live ? { copyId: live.copy_id, openedAt: live.opened_at, closedAt: live.closed_at } : null,
    archive: archived ? {
      archiveId: archived.archive_id,
      copyId: archived.copy_id,
      openedAt: archived.opened_at,
      closedAt: archived.closed_at,
    } : null,
    liveEventCount: eventCount,
    archivedEventCount: anchors.length,
    evidence: [
      '馆站可用本馆保存的签名回执调用 credential 动作核验',
      '馆站可用 receipt 动作按原通信编号补领锚点回执',
      archived ? '完整通信与活动明细保存在对应整理包中，可由 tools/archive.js receipt 提取' : null,
    ].filter(Boolean),
  }
}

export function archiveStatus(sql, { transferId = null, now = Date.now() } = {}) {
  const identity = sql.identity.get()
  const chain = sql.chainState.get()
  const archives = sql.listArchives.all().map(archiveView)
  const preservations = sql.listPreservations.all().map(preservationView)
  const openTransfers = sql.openTransfers.all().map(row => {
    const state = JSON.parse(row.state)
    return {
      transferId: row.id,
      copyId: row.copy_id,
      owner: row.owner,
      openedAt: row.opened_at,
      phase: state.phase,
      currentHolder: state.currentHolder,
      borrower: state.transfer?.borrower ?? null,
      returnHub: state.transfer?.returnHub ?? null,
    }
  })
  const pendingInspection = sql.allCopies.all()
    .map(copy => ({ copy, state: JSON.parse(copy.state) }))
    .filter(({ state }) => state.phase === 'needs-review' && state.review?.transferId)
    .map(({ copy, state }) => ({
      copyId: copy.id,
      owner: copy.owner,
      transferId: state.review.transferId,
      quarantinedAt: state.review.quarantinedAt,
      inspectionId: state.review.inspectionId,
    }))
  const archivedEvents = sql.listArchivedEvents.all()
  const body = {
    generatedAt: now,
    audience: identity?.audience ?? null,
    chain: {
      nextSequence: chain?.next_sequence ?? 1,
      headHash: chain?.head_hash ?? null,
      confirmedThrough: (chain?.next_sequence ?? 1) - 1,
    },
    archives,
    archiveTotals: {
      batches: archives.length,
      archivedEvents: archivedEvents.length,
      archivedTransfers: sql.listArchivedTransfers.all().length,
      archivedInspections: sql.listArchivedInspections.all().length,
    },
    preservations,
    handover: { openTransfers, pendingInspection },
    evidence: archives.map(batch => ({
      archiveId: batch.id,
      archivedAt: batch.createdAt,
      eventCount: batch.eventCount,
      transferCount: batch.transferCount,
      package: batch.package,
      verification: '各馆用本馆签名回执经 credential 动作核验；也可用 receipt 按原通信编号取得锚点回执；完整明细在整理包内',
    })),
  }
  if (transferId) {
    body.transfer = transferDetail(sql, transferId, now)
  }
  return body
}

function writeBundleAtomically(bundlePath, bundle) {
  const directory = dirname(bundlePath)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = join(directory, '.' + basename(bundlePath) + '-' + randomBytes(4).toString('hex') + '.tmp')
  writeFileSync(temporary, JSON.stringify(bundle, null, 2) + '\n', { mode: 0o600 })
  chmodSync(temporary, 0o600)
  try {
    linkSync(temporary, bundlePath)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
  rmSync(temporary, { force: true })
}

// 执行一次期满整理。整个选择、锚点写入与正文删除在一个短事务内完成；
// 不停止服务、不加全联盟维护锁，普通读写事务仍按 SQLite 锁串行提交。
export function runArchive(db, sql, options = {}) {
  const {
    throughSequence = null,
    cutoffAt = null,
    archiveId = null,
    now = Date.now(),
    relay = null,
    bundlePath,
  } = options
  if (!bundlePath) {
    throw new Error('整理需要指定归档包输出路径 --bundle')
  }
  const destination = resolve(bundlePath)
  return transaction(db, true, () => {
    const plan = evaluateArchive(sql, { throughSequence, cutoffAt }, now)
    const chosen = plan.eligible
    if (chosen.length === 0) {
      return { archived: false, reason: 'NO_ELIGIBLE_TRANSFERS', plan }
    }
    const id = archiveId ?? 'arch-' + randomBytes(6).toString('hex')
    const audience = sql.identity.get().audience
    const groups = loadGroups(sql)
    const chosenIds = new Set(chosen.map(item => item.transferId))
    const eventRows = []
    for (const transferId of chosenIds) {
      eventRows.push(...groups.get(transferId).rows)
    }
    eventRows.sort((a, b) => a.sequence - b.sequence)
    const sequences = eventRows.map(row => row.sequence)
    const sequenceSet = new Set(sequences)
    const firstSequence = sequences[0]
    const lastSequence = sequences.at(-1)

    const accessRows = []
    for (const sequence of sequences) {
      for (const member of sql.accessForSequence.all(sequence)) {
        accessRows.push({ member: member.member, sequence })
      }
    }
    const transferRows = sql.allTransfers.all().filter(row => chosenIds.has(row.id))
    const inspectionRows = sql.listInspections.all().filter(row => sequenceSet.has(row.sequence))

    const records = {
      events: eventRows.map(row => ({
        sequence: row.sequence,
        copyId: row.copy_id,
        revision: row.revision,
        sender: row.sender,
        messageId: row.message_id,
        previousHash: row.previous_hash,
        eventHash: row.event_hash,
        payload: JSON.parse(row.payload),
      })),
      access: accessRows,
      transfers: transferRows.map(row => ({
        id: row.id, copyId: row.copy_id, openedAt: row.opened_at, closedAt: row.closed_at,
      })),
      inspections: inspectionRows.map(row => ({
        owner: row.owner, inspectionId: row.inspection_id, sequence: row.sequence,
      })),
    }
    const manifest = {
      format: ARCHIVE_MANIFEST_FORMAT,
      archiveId: id,
      audience,
      createdAt: now,
      throughSequence: throughSequence ?? lastSequence,
      cutoffAt,
      firstSequence,
      lastSequence,
      sequences,
      transferIds: [...chosenIds].sort(),
      eventCount: sequences.length,
      transferCount: chosen.length,
      bundleDigest: hash(ARCHIVE_BUNDLE_DOMAIN, records),
    }
    const digest = manifestDigest(manifest)
    const signature = relay?.privateKey ? signManifest(manifest, relay.privateKey) : null
    const bundle = {
      format: ARCHIVE_BUNDLE_FORMAT,
      version: 1,
      relayKeyId: relay?.keyId ?? null,
      manifest,
      manifestSignature: signature,
      records,
    }
    writeBundleAtomically(destination, bundle)

    sql.insertArchive.run(id, audience, now, manifest.throughSequence, cutoffAt,
      sequences.length, chosen.length, firstSequence, lastSequence, digest,
      JSON.stringify(manifest), signature, destination)

    for (const row of eventRows) {
      const payload = JSON.parse(row.payload)
      const storedReceipt = {
        ...payload.receipt,
        intentDigest: payload.request.intent,
        sequence: row.sequence,
        eventDigest: row.event_hash,
      }
      sql.insertArchivedEvent.run(row.sequence, id, row.copy_id, payload.receipt.transferId,
        row.sender, row.message_id, payload.receipt.action, row.revision, row.event_hash,
        row.previous_hash, payload.request.intent, JSON.stringify(storedReceipt),
        payload.receipt.acceptedAt)
    }
    for (const row of transferRows) {
      sql.insertArchivedTransfer.run(row.id, row.copy_id, row.opened_at, row.closed_at, id)
    }
    for (const row of inspectionRows) {
      sql.insertArchivedInspection.run(row.owner, row.inspection_id, row.sequence, id)
    }

    // 先解除外键引用，再删除正文与访问范围；锚点与归档包保留全部核验证据。
    for (const row of inspectionRows) {
      sql.deleteInspection.run(row.owner, row.inspection_id)
    }
    for (const row of transferRows) {
      sql.deleteTransfer.run(row.id)
    }
    for (const sequence of sequences) {
      sql.deleteAccessForSequence.run(sequence)
      sql.deleteEventSequence.run(sequence)
    }

    return {
      archived: true,
      archiveId: id,
      manifestDigest: digest,
      signaturePresent: Boolean(signature),
      eventCount: sequences.length,
      transferCount: chosen.length,
      firstSequence,
      lastSequence,
      bundlePath: destination,
      skipped: plan.blocked.map(item => ({ transferId: item.transferId, blockers: item.blockers })),
      plan,
    }
  })
}

export function readArchiveBundle(filePath) {
  return decodeJson(readFileSync(resolve(filePath)))
}

export function verifyArchiveBundle(filePath, { relayPublicKey = null } = {}) {
  const bundle = readArchiveBundle(filePath)
  const notes = []
  const check = (test, message) => {
    if (!test) {
      throw new Error('归档包校验失败：' + message)
    }
    notes.push(message)
  }
  check(bundle?.format === ARCHIVE_BUNDLE_FORMAT, '归档包格式标识不符')
  const manifest = bundle.manifest
  const records = bundle.records
  check(manifest && manifest.format === ARCHIVE_MANIFEST_FORMAT, '整理清单格式不符')
  check(Array.isArray(manifest.sequences) && Array.isArray(manifest.transferIds), '整理清单缺少序号或调书范围')
  check(hash(ARCHIVE_BUNDLE_DOMAIN, records) === manifest.bundleDigest, '归档记录摘要与清单不符')
  const events = records.events ?? []
  check(events.length === manifest.eventCount, '归档事件数量与清单不符')
  check(events.map(event => event.sequence).sort((a, b) => a - b).join(',') === manifest.sequences.join(','),
    '归档事件序号与清单不符')
  check((records.transfers ?? []).length === manifest.transferCount, '归档调书数量与清单不符')

  const participantsBySequence = new Map()
  for (const event of events) {
    const expected = eventHash(manifest.audience, event.sequence, event.previousHash, event.payload)
    check(event.eventHash === expected, '事件 ' + event.sequence + ' 的摘要无法重算')
    const { receipt, next, participants } = event.payload
    check(receipt?.phase === next?.phase && receipt?.copyId === next?.id
      && receipt?.revision === next?.revision, '事件 ' + event.sequence + ' 回执与状态不一致')
    check(Array.isArray(participants), '事件 ' + event.sequence + ' 缺少参与范围')
    participantsBySequence.set(event.sequence, participants)
  }
  const ordered = [...events].sort((a, b) => a.sequence - b.sequence)
  for (let index = 1; index < ordered.length; index++) {
    const previous = ordered[index - 1]
    const current = ordered[index]
    if (current.sequence === previous.sequence + 1) {
      check(current.previousHash === previous.eventHash,
        '连续归档事件 ' + current.sequence + ' 的前序摘要不衔接')
    }
  }
  for (const access of records.access ?? []) {
    const participants = participantsBySequence.get(access.sequence)
    check(participants?.includes(access.member), '访问记录 ' + access.member + ' 不属于事件 ' + access.sequence + ' 参与范围')
  }
  for (const sequence of manifest.sequences) {
    const members = (records.access ?? []).filter(access => access.sequence === sequence)
      .map(access => access.member).sort()
    const participants = [...(participantsBySequence.get(sequence) ?? [])].sort()
    check(canonical(members) === canonical(participants), '事件 ' + sequence + ' 的访问范围与参与范围不一致')
  }
  let signatureValid = null
  if (bundle.manifestSignature) {
    if (!relayPublicKey) {
      signatureValid = false
    } else {
      signatureValid = verifyManifestSignature(manifest, bundle.manifestSignature, relayPublicKey)
      check(signatureValid, '整理清单的接力站签名无法核验')
    }
  }
  return {
    ok: true,
    archiveId: manifest.archiveId,
    audience: manifest.audience,
    eventCount: events.length,
    transferCount: manifest.transferCount,
    manifestDigest: manifestDigest(manifest),
    signaturePresent: Boolean(bundle.manifestSignature),
    signatureValid,
    checks: notes.length,
  }
}

export function extractBundleReceipt(bundle, sender, messageId) {
  const event = (bundle.records?.events ?? []).find(item => item.sender === sender && item.messageId === messageId)
  if (!event) {
    return null
  }
  const { receipt, request } = event.payload
  return {
    ...receipt,
    intentDigest: request.intent,
    sequence: event.sequence,
    eventDigest: event.eventHash,
  }
}

export function readJournal(path) {
  if (!path || !existsSync(path)) {
    return { audience: null, archives: [] }
  }
  const journal = decodeJson(readFileSync(resolve(path)))
  if (!journal || !Array.isArray(journal.archives)) {
    throw new Error('整理进度日志格式无效')
  }
  return journal
}

export function appendJournal(path, entry) {
  const resolved = resolve(path)
  const journal = readJournal(resolved)
  journal.archives = journal.archives.filter(item => item.id !== entry.id)
  journal.archives.push(entry)
  journal.archives.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  journal.updatedAt = Date.now()
  const temporary = join(dirname(resolved), '.' + basename(resolved) + '-' + randomBytes(4).toString('hex') + '.tmp')
  writeFileSync(temporary, JSON.stringify(journal, null, 2) + '\n', { mode: 0o600 })
  chmodSync(temporary, 0o600)
  try {
    renameSync(temporary, resolved)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
  return journal
}

// 恢复点保护：若候选台账仍含有进度日志中已整理序号的活事件，说明它是整理前的错误恢复点。
export function guardDatabaseAgainstJournal(db, journalPath) {
  const journal = readJournal(journalPath)
  const overlaps = []
  for (const entry of journal.archives) {
    const sequences = Array.isArray(entry.sequences) ? entry.sequences : []
    if (sequences.length === 0) {
      continue
    }
    const placeholders = sequences.map(() => '?').join(',')
    const rows = db.prepare(`SELECT sequence FROM events WHERE sequence IN (${placeholders})`).all(...sequences)
    if (rows.length > 0) {
      overlaps.push({ archiveId: entry.id, sequences: rows.map(row => row.sequence), count: rows.length })
    }
  }
  if (overlaps.length > 0) {
    const error = new Error('恢复点仍包含已收起的事件（整理批次：'
      + overlaps.map(item => item.archiveId).join(', ')
      + '）。整理前备份可用于历史核实，但不能作为日常台账接管；请选择整理后的备份，或先运行 adopt-check 核对。')
    error.code = 'RESTORE_POINT_ARCHIVED'
    error.details = { overlaps }
    throw error
  }
  return { allowed: true, overlaps: [], batches: journal.archives.map(entry => ({ id: entry.id })) }
}

export function checkRestorePointFile(databasePath, journalPath) {
  const db = new DatabaseSync(resolve(databasePath), { readOnly: true, allowExtension: false })
  try {
    return guardDatabaseAgainstJournal(db, journalPath)
  } finally {
    db.close()
  }
}

function storedReceiptFromEntry(entry) {
  const { receipt, request } = JSON.parse(entry.payload)
  return {
    ...receipt,
    intentDigest: request.intent,
    sequence: entry.sequence,
    eventDigest: entry.event_hash,
  }
}

function extractCredentialReceipt(credential) {
  const candidate = credential?.acknowledgment && typeof credential.acknowledgment === 'object'
    ? credential.acknowledgment
    : credential
  const result = candidate?.result
  if (!result || typeof result !== 'object') {
    return null
  }
  if (result.receipt && typeof result.receipt === 'object') {
    return result.receipt
  }
  if (Number.isSafeInteger(result.sequence) && typeof result.eventDigest === 'string') {
    return result
  }
  return null
}

function mismatchResult(base, reason, extra = {}) {
  return { ...base, verdict: 'mismatch', reason, ...extra }
}

// 事后凭证核验：不恢复完整活动流水，只凭馆站提交的签名回执与整理锚点/现存事件比对。
export function verifyCredential(sql, actor, credential, relay, now) {
  const audience = sql.identity.get()?.audience ?? null
  const base = { checkedAt: now, recipient: actor.id, verdict: 'unverifiable' }
  if (!credential || typeof credential !== 'object' || Array.isArray(credential)
      || (Object.getPrototypeOf(credential) !== Object.prototype
        && Object.getPrototypeOf(credential) !== null)) {
    return { ...base, reason: 'CREDENTIAL_SHAPE', signed: false, signatureChecked: false }
  }
  const signedCredential = credential.acknowledgment && typeof credential.acknowledgment === 'object'
    ? credential.acknowledgment
    : credential

  let signatureChecked = false
  let signed = false
  if (typeof signedCredential.signature === 'string' && relay?.publicKey) {
    signatureChecked = true
    try {
      const signature = Buffer.from(signedCredential.signature, 'base64url')
      const { signature: _removed, ...signedFields } = signedCredential
      signed = signature.length === 64
        && signature.toString('base64url') === signedCredential.signature
        && verify(null, Buffer.from(RESPONSE_DOMAIN + '\n' + canonical(signedFields)),
          relay.publicKey, signature)
    } catch {
      signed = false
    }
  }

  if (typeof signedCredential.audience === 'string' && audience && signedCredential.audience !== audience) {
    return { ...base, reason: 'WRONG_AUDIENCE', signatureChecked, signed }
  }
  if (signedCredential.relayKey && relay?.keyId && signedCredential.relayKey !== relay.keyId) {
    return { ...base, reason: 'UNKNOWN_RELAY_KEY', signatureChecked, signed }
  }
  if (signedCredential.recipient && signedCredential.recipient !== actor.id) {
    return { ...base, reason: 'CREDENTIAL_RECIPIENT', signatureChecked, signed }
  }

  const receipt = extractCredentialReceipt(credential)
  if (!receipt || !Number.isSafeInteger(receipt.sequence) || typeof receipt.eventDigest !== 'string') {
    return {
      ...base, reason: 'CREDENTIAL_CONTENT', signatureChecked, signed,
      messageId: signedCredential.messageId ?? null,
    }
  }
  if (signatureChecked && !signed) {
    return {
      ...base, reason: 'SIGNATURE_INVALID', signatureChecked, signed: false,
      sequence: receipt.sequence, transferId: receipt.transferId ?? null,
      action: receipt.action ?? null, messageId: signedCredential.messageId ?? null,
    }
  }

  const anchor = sql.archivedSequence.get(receipt.sequence)
  if (anchor) {
    const stored = JSON.parse(anchor.receipt)
    if (anchor.sender === actor.id
        && anchor.event_hash === receipt.eventDigest
        && anchor.intent_digest === receipt.intentDigest
        && canonical(stored) === canonical(receipt)) {
      const batch = sql.archive.get(anchor.archive_id)
      return {
        ...base,
        verdict: 'confirmed',
        reason: null,
        signed,
        signatureChecked,
        source: 'archive',
        action: receipt.action,
        transferId: receipt.transferId ?? null,
        messageId: anchor.message_id,
        sequence: receipt.sequence,
        evidence: {
          sequence: receipt.sequence,
          eventDigest: receipt.eventDigest,
          archiveId: anchor.archive_id,
          manifestDigest: batch?.manifest_digest ?? null,
          archivedAt: batch?.created_at ?? null,
        },
      }
    }
    return mismatchResult(base, 'RECEIPT_MISMATCH', {
      signatureChecked, signed, source: 'archive', sequence: receipt.sequence,
      claimedTransferId: receipt.transferId ?? null,
      anchor: {
        archiveId: anchor.archive_id, messageId: anchor.message_id,
        transferId: anchor.transfer_id, eventDigest: anchor.event_hash,
      },
    })
  }

  const live = sql.eventSequence.get(receipt.sequence)
  if (live) {
    const stored = storedReceiptFromEntry(live)
    if (live.event_hash === receipt.eventDigest && canonical(stored) === canonical(receipt)) {
      return {
        ...base,
        verdict: 'confirmed',
        reason: null,
        signed,
        signatureChecked,
        source: 'live',
        action: receipt.action,
        transferId: receipt.transferId ?? null,
        messageId: signedCredential.messageId ?? null,
        sequence: receipt.sequence,
        evidence: { sequence: receipt.sequence, eventDigest: receipt.event_hash },
      }
    }
    return mismatchResult(base, 'RECEIPT_MISMATCH', {
      signatureChecked, signed, source: 'live', sequence: receipt.sequence,
    })
  }

  if (signedCredential.messageId) {
    const tombstone = sql.archivedMessage.get(actor.id, signedCredential.messageId)
    if (tombstone) {
      return mismatchResult(base, 'MESSAGE_ID_ARCHIVED', {
        signatureChecked, signed, source: 'archive', messageId: signedCredential.messageId,
        archiveId: tombstone.archive_id, anchorSequence: tombstone.sequence,
      })
    }
    if (sql.message.get(actor.id, signedCredential.messageId)) {
      return mismatchResult(base, 'CREDENTIAL_MISMATCH', {
        signatureChecked, signed, messageId: signedCredential.messageId,
      })
    }
  }

  return {
    ...base,
    reason: 'NO_RECORD',
    signatureChecked,
    signed,
    sequence: receipt.sequence,
    action: receipt.action ?? null,
    transferId: receipt.transferId ?? null,
    messageId: signedCredential.messageId ?? null,
  }
}
