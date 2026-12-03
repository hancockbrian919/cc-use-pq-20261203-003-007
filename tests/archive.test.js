import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { backupDatabase, inspectDatabase } from '../register/maintenance.js'
import { configure, statements } from '../register/schema.js'
import { signResponse } from '../federation/wire.js'
import {
  appendJournal, checkRestorePointFile, defaultJournalPath, evaluateArchive,
  extractBundleReceipt, readArchiveBundle, runArchive, verifyArchiveBundle, verifyCredential,
} from '../register/archiving.js'
import { fault, setup } from './support.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const archiveCli = join(root, 'tools', 'archive.js')
const credentialCli = join(root, 'station', 'credential.js')
const execFileAsync = promisify(execFile)

function adminConnection(database) {
  const db = new DatabaseSync(database)
  configure(db)
  return { db, sql: statements(db) }
}

function relayKeyObject(bundle) {
  return { keyId: bundle.relayKeyId, privateKey: createPrivateKey(bundle.relay.pem) }
}

async function writeJson(path, value) {
  await writeFile(path, JSON.stringify(value), { mode: 0o600 })
}

test('期满整理按整笔调书收起完整明细，保全拦截范围内调书，同复本后续业务照常接续', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const river = live.station('river-lib')
  const garden = live.station('garden-lib')
  const hill = live.station('hill-lib')
  const lake = live.station('lake-lib')

  // 第一笔：copy-river 上完整完好借还（4 个事件），各馆保存自己的签名响应。
  const refA = { copyId: 'copy-river', transferId: 'loan-arch-a' }
  const ackA1 = await river.send('dispatch', { ...refA, expectedRevision: 0, borrower: 'garden-lib' }, 'a-dispatch')
  const ackA2 = await garden.send('receive', { ...refA, expectedRevision: 1 }, 'a-receive')
  const ackA3 = await hill.send('return', { ...refA, expectedRevision: 2 }, 'a-return')
  const ackA4 = await river.send('shelve', { ...refA, expectedRevision: 3 }, 'a-shelve')
  assert.equal(ackA4.body.result.receipt.phase, 'available')

  // 第二笔：copy-river-two 上归还登记 review 并完成书况核验（5 个事件）。
  const refB = { copyId: 'copy-river-two', transferId: 'loan-arch-b' }
  await river.send('dispatch', { ...refB, expectedRevision: 0, borrower: 'garden-lib' }, 'b-dispatch')
  await garden.send('receive', { ...refB, expectedRevision: 1 }, 'b-receive')
  await hill.send('return', { ...refB, expectedRevision: 2, condition: 'review' }, 'b-return')
  await river.send('shelve', { ...refB, expectedRevision: 3 }, 'b-shelve')
  const ackB5 = await river.send('inspect', {
    ...refB, expectedRevision: 4, inspectionId: 'care-b', finding: 'repaired',
  }, 'b-inspect')
  assert.equal(ackB5.body.result.receipt.decision, 'release')

  // 第三笔：copy-lake 上较早发运、仍在途中的调书（2 个事件），随后办理保全。
  const refC = { copyId: 'copy-lake', transferId: 'loan-held' }
  await lake.send('dispatch', { ...refC, expectedRevision: 0, borrower: 'hill-lib' }, 'held-dispatch')
  await hill.send('receive', { ...refC, expectedRevision: 1 }, 'held-receive')

  const admin = adminConnection(rig.database)
  t.after(() => admin.db.close())
  const plan = evaluateArchive(admin.sql, {}, rig.time.now)
  assert.deepEqual(plan.eligible.map(item => item.transferId).sort(), ['loan-arch-a', 'loan-arch-b'])
  const heldPlan = plan.blocked.find(item => item.transferId === 'loan-held')
  assert.ok(heldPlan.blockers.includes('OPEN_TRANSFER'))

  // 管理员刚看完计划，馆站的保全请求恰好到达。
  const preserved = await lake.send('preserve', {
    transferId: 'loan-held', reason: '较早发运仍在追查',
  }, 'preserve-held')
  assert.equal(preserved.status, 201)
  assert.equal(preserved.body.result.preservation.status, 'held')
  const preserveAgain = await lake.send('preserve', { transferId: 'loan-held' }, 'preserve-held-2')
  assert.equal(preserveAgain.status, 200)
  assert.equal(preserveAgain.body.result.repeated, true)
  await assert.rejects(
    river.send('preserve', { transferId: 'loan-unknown' }, 'preserve-unknown'),
    fault(404, 'TRANSFER_UNKNOWN'))

  // 整理前备份：此时完整流水仍在。
  const preBackup = join(rig.temporary, 'pre-archive.sqlite')
  const preReport = await backupDatabase(rig.database, preBackup)
  assert.equal(preReport.sequence, 11)

  const bundleDir = join(rig.temporary, 'archive-bundles')
  const bundlePath = join(bundleDir, 'batch-one.archive.json')
  const archived = runArchive(admin.db, admin.sql, {
    now: rig.time.now,
    relay: relayKeyObject(rig.bundle),
    bundlePath,
  })
  assert.equal(archived.archived, true)
  assert.equal(archived.eventCount, 9)
  assert.equal(archived.transferCount, 2)
  assert.equal(existsSync(bundlePath), true)
  const batchRow = admin.sql.archive.get(archived.archiveId)
  appendJournal(defaultJournalPath(rig.database), {
    id: archived.archiveId, audience: batchRow.audience, createdAt: batchRow.created_at,
    throughSequence: batchRow.through_sequence, cutoffAt: batchRow.cutoff_at,
    firstSequence: batchRow.first_sequence, lastSequence: batchRow.last_sequence,
    sequences: JSON.parse(batchRow.manifest).sequences,
    transferIds: JSON.parse(batchRow.manifest).transferIds,
    eventCount: archived.eventCount, transferCount: archived.transferCount,
    manifestDigest: archived.manifestDigest, bundle: archived.bundlePath,
    signaturePresent: true,
  })

  const report = live.instance.check()
  assert.equal(report.archives, 1)
  assert.equal(report.archivedEvents, 9)
  assert.equal(report.sequence, 11)

  // 普通历史查询不再把已收起内容带回旧参与馆；保全中的调书仍可见。
  const gardenHistory = (await garden.send('activity', { after: 0, limit: 50 }, 'g-act')).body.result
  assert.deepEqual(gardenHistory.events, [])
  const riverHistory = (await river.send('activity', { after: 0, limit: 50 }, 'r-act')).body.result
  assert.deepEqual(riverHistory.events, [])
  const hillHistory = (await hill.send('activity', { after: 0, limit: 50 }, 'h-act')).body.result
  assert.deepEqual(hillHistory.events.map(event => [event.action, event.transferId]), [
    ['dispatch', 'loan-held'], ['receive', 'loan-held'],
  ])
  const lakeHistory = (await lake.send('activity', { after: 0, limit: 50 }, 'l-act')).body.result
  assert.deepEqual(lakeHistory.events.map(event => event.transferId), ['loan-held', 'loan-held'])

  // 复本当前投影不受整理影响，同复本可以发起新调书。
  const riverCopy = (await river.send('status', { copyId: 'copy-river' }, 'r-status')).body.result
  assert.equal(riverCopy.phase, 'available')
  assert.equal(riverCopy.revision, 4)
  const riverTwoCopy = (await river.send('status', { copyId: 'copy-river-two' }, 'r-status-2')).body.result
  assert.equal(riverTwoCopy.phase, 'available')
  assert.equal(riverTwoCopy.revision, 5)
  const lakeCopy = (await hill.send('status', { copyId: 'copy-lake' }, 'h-status-lake')).body.result
  assert.equal(lakeCopy.role, 'borrower')
  assert.equal(lakeCopy.phase, 'loaned')

  // 不同馆各自用本馆保存的签名回执得到“此前确实确认过”的结果。
  const verifyOwn = async (station, proof, id) => {
    const reply = await station.send('credential', { credential: proof }, id)
    assert.equal(reply.status, 200)
    return reply.body.result
  }
  const vRiverDispatch = await verifyOwn(river, ackA1.body, 'v-a1')
  assert.equal(vRiverDispatch.verdict, 'confirmed')
  assert.equal(vRiverDispatch.source, 'archive')
  assert.equal(vRiverDispatch.signed, true)
  assert.equal(vRiverDispatch.sequence, 1)
  assert.equal(vRiverDispatch.evidence.archiveId, archived.archiveId)
  const vGardenReceive = await verifyOwn(garden, ackA2.body, 'v-a2')
  assert.equal(vGardenReceive.verdict, 'confirmed')
  assert.equal(vGardenReceive.sequence, 2)
  assert.equal(vGardenReceive.messageId, 'a-receive')
  const vHillReturn = await verifyOwn(hill, ackA3.body, 'v-a3')
  assert.equal(vHillReturn.verdict, 'confirmed')
  assert.equal(vHillReturn.sequence, 3)
  const vRiverInspect = await verifyOwn(river, ackB5.body, 'v-b5')
  assert.equal(vRiverInspect.verdict, 'confirmed')
  assert.equal(vRiverInspect.transferId, 'loan-arch-b')
  assert.equal(vRiverInspect.sequence, 9)

  // 整理后仍可用原通信编号补领锚点回执（馆站当时未领到的情形）。
  const recoveredReceipt = (await river.send('receipt', { messageId: 'a-dispatch' }, 'recover-a1')).body.result
  assert.equal(recoveredReceipt.sequence, 1)
  assert.equal(recoveredReceipt.eventDigest, ackA1.body.result.receipt.eventDigest)
  assert.equal(recoveredReceipt.archived.archiveId, archived.archiveId)
  await assert.rejects(garden.send('receipt', { messageId: 'a-dispatch' }, 'g-recover-a1'),
    fault(404, 'RECEIPT_UNAVAILABLE'))

  // 拿别馆凭证来核验不得到确认。
  const cross = await river.send('credential', { credential: ackA2.body }, 'v-cross')
  assert.notEqual(cross.body.result.verdict, 'confirmed')
  assert.equal(cross.body.result.reason, 'CREDENTIAL_RECIPIENT')

  // 无法查证的声称：伪造签名与无记录序号。
  const ghostReceipt = {
    action: 'dispatch', copyId: 'copy-river', transferId: 'loan-ghost', revision: 1,
    phase: 'dispatched', acceptedAt: rig.time.now, policyRevision: 1,
    intentDigest: 'a'.repeat(64), sequence: 9999, eventDigest: 'b'.repeat(64),
  }
  const forged = {
    version: 1, audience: rig.bundle.directory.audience, recipient: 'river-lib',
    messageId: 'ghost-msg', action: 'dispatch', issuedAt: rig.time.now,
    requestDigest: 'c'.repeat(64), status: 201, result: { receipt: ghostReceipt },
    relayKey: rig.bundle.relayKeyId, signature: Buffer.alloc(64, 7).toString('base64url'),
  }
  const forgedReply = await river.send('credential', { credential: forged }, 'v-forged')
  assert.equal(forgedReply.body.result.verdict, 'unverifiable')
  assert.equal(forgedReply.body.result.reason, 'SIGNATURE_INVALID')
  const bareClaim = { ...forged }
  delete bareClaim.signature
  const bareReply = await river.send('credential', { credential: bareClaim }, 'v-bare')
  assert.equal(bareReply.body.result.verdict, 'unverifiable')
  assert.equal(bareReply.body.result.reason, 'NO_RECORD')

  // 已清理正文的通信编号不能再产生新交接；旧调书编号也不能复用。
  await assert.rejects(
    river.send('dispatch', {
      copyId: 'copy-river', transferId: 'loan-reuse-old-number', expectedRevision: 4,
      borrower: 'garden-lib',
    }, 'a-dispatch'),
    fault(409, 'MESSAGE_ID_ARCHIVED'))
  await assert.rejects(
    river.send('dispatch', {
      copyId: 'copy-river', transferId: 'loan-arch-a', expectedRevision: 4,
      borrower: 'garden-lib',
    }, 'new-message-old-transfer'),
    fault(409, 'TRANSFER_ID_CONFLICT'))

  // 整理后接力站继续签收更新的图书，序号与摘要链连续。
  const afterDispatch = await river.send('dispatch', {
    copyId: 'copy-river', transferId: 'loan-after-archive', expectedRevision: 4,
    borrower: 'garden-lib',
  }, 'after-dispatch')
  assert.equal(afterDispatch.body.result.receipt.sequence, 12)
  assert.equal(afterDispatch.body.result.receipt.revision, 5)
  const afterReceive = await garden.send('receive', {
    copyId: 'copy-river', transferId: 'loan-after-archive', expectedRevision: 5,
  }, 'after-receive')
  assert.equal(afterReceive.body.result.receipt.sequence, 13)
  assert.equal(live.instance.check().sequence, 13)
  const riverAfter = (await river.send('activity', { after: 0, limit: 50 }, 'r-act-after')).body.result
  assert.deepEqual(riverAfter.events.map(event => [event.action, event.transferId]), [
    ['dispatch', 'loan-after-archive'], ['receive', 'loan-after-archive'],
  ])

  // 管理员/馆站可查询整理进度、仍在交接的范围与可用证据。
  const statusAll = (await river.send('archive', {}, 'archive-status')).body.result
  assert.equal(statusAll.archives.length, 1)
  assert.equal(statusAll.archiveTotals.archivedEvents, 9)
  const held = statusAll.preservations.find(item => item.transferId === 'loan-held')
  assert.equal(held.status, 'held')
  const openIds = statusAll.handover.openTransfers.map(item => item.transferId)
  assert.ok(openIds.includes('loan-held'))
  assert.ok(openIds.includes('loan-after-archive'))
  assert.deepEqual(statusAll.handover.pendingInspection, [])
  assert.ok(statusAll.evidence[0].verification.includes('credential'))
  const statusOne = (await river.send('archive', { transferId: 'loan-held' }, 'archive-one')).body.result
  assert.equal(statusOne.transfer.location, 'ledger')
  assert.equal(statusOne.transfer.preservation.status, 'held')
  assert.equal(statusOne.transfer.liveEventCount, 2)

  // 归档包自身可独立校验，且能提取未领到的回执。
  const bundleReport = verifyArchiveBundle(bundlePath, {
    relayPublicKey: createPublicKey(createPrivateKey(rig.bundle.relay.pem)),
  })
  assert.equal(bundleReport.ok, true)
  assert.equal(bundleReport.eventCount, 9)
  assert.equal(bundleReport.signatureValid, true)
  const loaded = readArchiveBundle(bundlePath)
  const extracted = extractBundleReceipt(loaded, 'river-lib', 'a-dispatch')
  assert.equal(extracted.sequence, 1)
  assert.equal(extracted.eventDigest, ackA1.body.result.receipt.eventDigest)

  // 整理前备份仍可完整核实历史（校验通过），但恢复点守卫拒绝接管。
  const preInspected = inspectDatabase(preBackup, { audience: rig.bundle.directory.audience })
  assert.equal(preInspected.sequence, 11)
  assert.equal(preInspected.archives, 0)
  assert.equal(preInspected.archivedEvents, 0)
  const journalPath = defaultJournalPath(rig.database)
  assert.throws(() => checkRestorePointFile(preBackup, journalPath), /已收起/)
})

test('凭证核验在模块层识别锚点内容不一致的旧编号另一笔办理', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const river = live.station('river-lib')
  const garden = live.station('garden-lib')
  const hill = live.station('hill-lib')
  const ref = { copyId: 'copy-river', transferId: 'loan-mismatch' }
  await river.send('dispatch', { ...ref, expectedRevision: 0, borrower: 'garden-lib' }, 'mismatch-dispatch')
  await garden.send('receive', { ...ref, expectedRevision: 1 }, 'mismatch-receive')
  await hill.send('return', { ...ref, expectedRevision: 2 }, 'mismatch-return')
  await river.send('shelve', { ...ref, expectedRevision: 3 }, 'mismatch-shelve')
  const admin = adminConnection(rig.database)
  t.after(() => admin.db.close())
  const relay = relayKeyObject(rig.bundle)
  const relayPublic = { keyId: rig.bundle.relayKeyId, publicKey: createPublicKey(relay.privateKey) }
  const archived = runArchive(admin.db, admin.sql, {
    now: rig.time.now, relay, bundlePath: join(rig.temporary, 'mismatch.bundle.json'),
  })
  assert.equal(archived.archived, true)
  const archiveRow = admin.sql.listArchives.all()[0]
  assert.ok(archiveRow)

  // 用接力站密钥签发一份“指向已整理序号 1、但摘要不同”的凭证，模拟沿用旧编号的另一笔声称。
  const tamperedReceipt = {
    action: 'dispatch', copyId: 'copy-river', transferId: 'loan-other-under-old-number',
    revision: 1, phase: 'dispatched', acceptedAt: rig.time.now, policyRevision: 1,
    intentDigest: 'd'.repeat(64), sequence: 1, eventDigest: 'e'.repeat(64),
  }
  const response = signResponse({
    version: 1, audience: rig.bundle.directory.audience, recipient: 'river-lib',
    messageId: 'mismatch-dispatch', action: 'dispatch', issuedAt: rig.time.now,
    requestDigest: 'f'.repeat(64), status: 201, result: { receipt: tamperedReceipt },
  }, relay)
  const verdict = verifyCredential(admin.sql, { id: 'river-lib' }, response, relayPublic, rig.time.now)
  assert.equal(verdict.verdict, 'mismatch')
  assert.equal(verdict.reason, 'RECEIPT_MISMATCH')
  assert.equal(verdict.anchor.archiveId, archiveRow.id)
})

test('整理后的备份校验与恢复保持全部保护，整理前备份只能核实历史且不能被错误接管', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const river = live.station('river-lib')
  const garden = live.station('garden-lib')
  const hill = live.station('hill-lib')
  const ref = { copyId: 'copy-river', transferId: 'loan-restore' }
  const ackDispatch = await river.send('dispatch', { ...ref, expectedRevision: 0, borrower: 'garden-lib' }, 'restore-dispatch')
  await garden.send('receive', { ...ref, expectedRevision: 1 }, 'restore-receive')
  await hill.send('return', { ...ref, expectedRevision: 2 }, 'restore-return')
  const ackShelve = await river.send('shelve', { ...ref, expectedRevision: 3 }, 'restore-shelve')
  assert.equal(ackShelve.body.result.receipt.phase, 'available')

  const journalPath = defaultJournalPath(rig.database)
  const preBackup = join(rig.temporary, 'restore-pre.sqlite')
  await backupDatabase(rig.database, preBackup)

  const admin = adminConnection(rig.database)
  t.after(() => admin.db.close())
  const bundlePath = join(rig.temporary, 'restore-bundle.json')
  const archived = runArchive(admin.db, admin.sql, {
    now: rig.time.now, relay: relayKeyObject(rig.bundle), bundlePath,
  })
  assert.equal(archived.eventCount, 4)
  const row = admin.sql.archive.get(archived.archiveId)
  appendJournal(journalPath, {
    id: archived.archiveId, audience: row.audience, createdAt: row.created_at,
    throughSequence: row.through_sequence, cutoffAt: row.cutoff_at,
    firstSequence: row.first_sequence, lastSequence: row.last_sequence,
    sequences: JSON.parse(row.manifest).sequences, transferIds: JSON.parse(row.manifest).transferIds,
    eventCount: 4, transferCount: 1, manifestDigest: archived.manifestDigest,
    bundle: bundlePath, signaturePresent: true,
  })

  const postBackup = join(rig.temporary, 'restore-post.sqlite')
  const postReport = await backupDatabase(rig.database, postBackup)
  assert.equal(postReport.archives, 1)
  assert.equal(postReport.archivedEvents, 4)
  const checkedPost = inspectDatabase(postBackup, {
    audience: rig.bundle.directory.audience, head: postReport.head,
  })
  assert.deepEqual(checkedPost, postReport)

  // 整理前备份可用于历史核实。
  const checkedPre = inspectDatabase(preBackup, { audience: rig.bundle.directory.audience })
  assert.equal(checkedPre.sequence, 4)
  assert.equal(checkedPre.archivedEvents, 0)

  // 恢复点守卫：整理前备份拒绝接管，整理后备份允许。
  assert.throws(() => checkRestorePointFile(preBackup, journalPath), /RESTORE_POINT_ARCHIVED|已收起/)
  assert.deepEqual(checkRestorePointFile(postBackup, journalPath), { allowed: true, overlaps: [], batches: [{ id: archived.archiveId }] })

  // 从整理后的备份启动恢复实例：锚点核验、编号墓碑、新业务全部同样生效。
  const restored = await rig.start({ db: postBackup, archiveJournal: journalPath })
  const restoredRiver = restored.station('river-lib')
  const proof = await restoredRiver.send('credential', {
    credential: ackDispatch.body,
  }, 'restore-verify')
  assert.equal(proof.body.result.verdict, 'confirmed')
  assert.equal(proof.body.result.source, 'archive')
  await assert.rejects(
    restoredRiver.send('dispatch', {
      copyId: 'copy-river', transferId: 'loan-restore-new', expectedRevision: 4, borrower: 'garden-lib',
    }, 'restore-dispatch'),
    fault(409, 'MESSAGE_ID_ARCHIVED'))
  const continued = await restoredRiver.send('dispatch', {
    copyId: 'copy-river', transferId: 'loan-restore-continue', expectedRevision: 4, borrower: 'garden-lib',
  }, 'restore-continue')
  assert.equal(continued.body.result.receipt.sequence, 5)
  assert.equal(restored.instance.check().sequence, 5)
  await restored.stop()

  // 把整理前备份配上整理日志启动服务必须被拒绝（选错恢复点不能重开日常访问）。
  await assert.rejects(rig.start({ db: preBackup, archiveJournal: journalPath }), /已收起|RESTORE_POINT_ARCHIVED/)

  // 没有日志时旧备份可以启动，但旧历史会重新可见——这正是恢复流程必须经过 adopt-check 的原因。
  const stale = await rig.start({ db: preBackup })
  const staleHill = stale.station('hill-lib')
  const staleHistory = (await staleHill.send('activity', { after: 0, limit: 10 }, 'stale-hill')).body.result
  assert.deepEqual(staleHistory.events.map(event => event.action), ['return', 'shelve'])
  await stale.stop()

  // CLI 的 adopt-check 对错误恢复点返回非零并给出原因，对整理后备份放行。
  const denied = spawnSync(process.execPath, [archiveCli, 'adopt-check', '--database', preBackup,
    '--journal', journalPath, '--audience', rig.bundle.directory.audience], { cwd: root, encoding: 'utf8' })
  assert.notEqual(denied.status, 0)
  assert.match(denied.stderr, /恢复点|已收起/)
  const allowedCli = execFileSync(process.execPath, [archiveCli, 'adopt-check', '--database', postBackup,
    '--journal', journalPath, '--audience', rig.bundle.directory.audience], { cwd: root, encoding: 'utf8' })
  assert.match(allowedCli, /可以作为恢复副本接管/)
})

test('整理与凭证 CLI 端到端可用，馆站凭证工具接受签名响应和 outbox 回执文件', async t => {
  const rig = await setup(t)
  // 子进程里的馆站 CLI 使用真实时钟：让测试台账时钟随真实时间推进，
  // 并把合成馆站密钥的有效期对齐到当前真实时间，避免跨日运行时密钥过期。
  const realNow = Date.now()
  Object.defineProperty(rig.time, 'now', { get: () => Date.now() })
  for (const member of rig.bundle.directory.members) {
    for (const key of member.keys) {
      key.notBefore = realNow - 60_000
      key.expiresAt = realNow + 3_600_000
    }
  }
  const live = await rig.start()
  const river = live.station('river-lib')
  const garden = live.station('garden-lib')
  const hill = live.station('hill-lib')

  // 一笔只发运的调书，用管理员 CLI 保全。
  await river.send('dispatch', {
    copyId: 'copy-river', transferId: 'loan-cli-open', expectedRevision: 0, borrower: 'garden-lib',
  }, 'cli-open-dispatch')
  // 一笔完整办完的调书，其发运回执留作凭证文件。
  const doneRef = { copyId: 'copy-river-two', transferId: 'loan-cli-done' }
  const doneAck = await river.send('dispatch', {
    ...doneRef, expectedRevision: 0, borrower: 'garden-lib',
  }, 'cli-done-dispatch')
  await garden.send('receive', { ...doneRef, expectedRevision: 1 }, 'cli-done-receive')
  await hill.send('return', { ...doneRef, expectedRevision: 2 }, 'cli-done-return')
  await river.send('shelve', { ...doneRef, expectedRevision: 3 }, 'cli-done-shelve')

  const relayPem = join(rig.temporary, 'relay.pem')
  await writeFile(relayPem, rig.bundle.relay.pem, { mode: 0o600 })
  const riverPem = join(rig.temporary, 'river.pem')
  await writeFile(riverPem, rig.bundle.stations['river-lib'].pem, { mode: 0o600 })
  const settingsPath = join(rig.temporary, 'river-settings.json')
  await writeJson(settingsPath, {
    audience: rig.bundle.directory.audience,
    sender: 'river-lib',
    keyId: 'key-river-lib',
    endpoint: live.endpoint,
    relayKeyId: rig.bundle.relayKeyId,
    relayPublicKey: rig.bundle.relay.publicKey,
  })
  const bundleDir = join(rig.temporary, 'cli-bundles')

  const planOut = execFileSync(process.execPath, [archiveCli, 'plan', '--database', rig.database],
    { cwd: root, encoding: 'utf8' })
  const plan = JSON.parse(planOut)
  assert.ok(plan.transfers.some(item => item.transferId === 'loan-cli-done' && item.eligible))

  const preserveOut = execFileSync(process.execPath, [archiveCli, 'preserve', '--database', rig.database,
    '--transfer', 'loan-cli-open', '--by', 'cli-librarian', '--reason', '追查中'],
  { cwd: root, encoding: 'utf8' })
  assert.equal(JSON.parse(preserveOut).preservation.status, 'held')

  const statusOne = JSON.parse(execFileSync(process.execPath, [archiveCli, 'status', '--database',
    rig.database, '--transfer', 'loan-cli-open'], { cwd: root, encoding: 'utf8' }))
  assert.equal(statusOne.transfer.preservation.requestedBy, 'cli-librarian')

  const runOut = JSON.parse(execFileSync(process.execPath, [archiveCli, 'run', '--database', rig.database,
    '--bundle-dir', bundleDir, '--relay-key', relayPem, '--relay-key-id', rig.bundle.relayKeyId],
  { cwd: root, encoding: 'utf8' }))
  assert.equal(runOut.archived, true)
  assert.equal(runOut.transferCount, 1)
  assert.equal(runOut.eventCount, 4)
  assert.ok(runOut.skipped.some(item => item.transferId === 'loan-cli-open'))
  const bundlePath = runOut.bundlePath

  const verifyBundleOut = JSON.parse(execFileSync(process.execPath, [archiveCli, 'verify-bundle',
    '--bundle', bundlePath, '--relay-key', relayPem], { cwd: root, encoding: 'utf8' }))
  assert.equal(verifyBundleOut.ok, true)
  assert.equal(verifyBundleOut.signatureValid, true)

  const receiptOut = JSON.parse(execFileSync(process.execPath, [archiveCli, 'receipt', '--bundle',
    bundlePath, '--sender', 'river-lib', '--message-id', 'cli-done-dispatch'],
  { cwd: root, encoding: 'utf8' }))
  assert.equal(receiptOut.sequence, doneAck.body.result.receipt.sequence)

  const statusAll = JSON.parse(execFileSync(process.execPath, [archiveCli, 'status', '--database', rig.database],
    { cwd: root, encoding: 'utf8' }))
  assert.equal(statusAll.archives.length, 1)
  assert.equal(statusAll.preservations[0].status, 'held')

  const releaseOut = JSON.parse(execFileSync(process.execPath, [archiveCli, 'release', '--database',
    rig.database, '--transfer', 'loan-cli-open'], { cwd: root, encoding: 'utf8' }))
  assert.equal(releaseOut.status, 'released')

  // 馆站凭证工具：直接提交 submit 风格的签名响应文件。
  // 这些子进程会回调本进程内的接力站，必须用异步 execFile，不能用阻塞事件循环的 execFileSync。
  const proofPath = join(rig.temporary, 'cli-proof.json')
  await writeJson(proofPath, doneAck.body)
  const cliVerifyRun = await execFileAsync(process.execPath, [credentialCli, 'verify',
    '--settings', settingsPath, '--key', riverPem, '--proof', proofPath],
  { cwd: root, encoding: 'utf8' })
  const cliVerify = JSON.parse(cliVerifyRun.stdout)
  assert.equal(cliVerify.result.verdict, 'confirmed')
  assert.equal(cliVerify.result.source, 'archive')

  // 同样接受 outbox 的 *.receipt.json 包装。
  const outboxProof = join(rig.temporary, 'cli-outbox-receipt.json')
  await writeJson(outboxProof, {
    intentDigest: doneAck.body.result.receipt.intentDigest,
    receipt: doneAck.body.result.receipt,
    acknowledgment: doneAck.body,
  })
  const cliVerify2Run = await execFileAsync(process.execPath, [credentialCli, 'verify',
    '--settings', settingsPath, '--key', riverPem, '--proof', outboxProof],
  { cwd: root, encoding: 'utf8' })
  const cliVerify2 = JSON.parse(cliVerify2Run.stdout)
  assert.equal(cliVerify2.result.verdict, 'confirmed')

  // 馆站凭证工具的 status 子命令读取整理进度。
  const cliStatusRun = await execFileAsync(process.execPath, [credentialCli, 'status',
    '--settings', settingsPath, '--key', riverPem], { cwd: root, encoding: 'utf8' })
  const cliStatus = JSON.parse(cliStatusRun.stdout)
  assert.equal(cliStatus.result.archives.length, 1)

  // 馆站凭证工具办理保全（管理员 CLI 刚解除，馆站可重新保全）。
  const cliPreserveRun = await execFileAsync(process.execPath, [credentialCli, 'preserve',
    '--settings', settingsPath, '--key', riverPem, '--transfer', 'loan-cli-open'],
  { cwd: root, encoding: 'utf8' })
  const cliPreserve = JSON.parse(cliPreserveRun.stdout)
  assert.equal(cliPreserve.result.preservation.status, 'held')
  assert.equal(cliPreserve.result.repeated, false)
})
