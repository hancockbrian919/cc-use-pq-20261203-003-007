import assert from 'node:assert/strict'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRelay } from '../http/server.js'
import { backupDatabase, inspectDatabase } from '../register/maintenance.js'
import { configure, statements } from '../register/schema.js'
import {
  appendJournal, checkRestorePointFile, defaultJournalPath, runArchive,
  verifyArchiveBundle,
} from '../register/archiving.js'
import { StationClient, RelayReplyError } from '../station/client.js'
import { Outbox } from '../station/outbox.js'
import { demoBundle, demoSettings } from './provision.js'

const temporary = await mkdtemp(join(tmpdir(), 'library-service-'))
const database = join(temporary, 'relay.sqlite')
const bundle = demoBundle()
const options = {
  config: bundle.directory,
  relayPrivateKey: bundle.relay.pem,
  relayKeyId: bundle.relayKeyId,
  database,
}
let service
try {
  async function start() {
    service = createRelay(options)
    const { port } = await service.listen()
    const url = 'http://127.0.0.1:' + port
    return sender => new StationClient(demoSettings(bundle, sender, url), bundle.stations[sender].pem)
  }

  let station = await start()
  const ref = { copyId: 'copy-river', transferId: 'loan-main' }
  const owner = station('river-lib')
  const queuePath = join(temporary, 'outbox')
  const queue = new Outbox(queuePath, owner)
  await queue.stage('dispatch', { ...ref, expectedRevision: 0, borrower: 'garden-lib' }, 'send-main')
  const { body } = await owner.send('dispatch', { ...ref, expectedRevision: 0, borrower: 'garden-lib' }, 'send-main')
  assert.equal(body.result.receipt.phase, 'dispatched')
  const borrower = station('garden-lib')
  const received = await borrower.send('receive', { ...ref, expectedRevision: 1 }, 'read-main')
  assert.equal(received.body.result.receipt.phase, 'loaned')
  const hub = station('hill-lib')
  const returned = await hub.send('return', { ...ref, expectedRevision: 2, condition: 'review' }, 'give-main')
  assert.equal(returned.body.result.receipt.phase, 'returning')
  await service.close()
  station = await start()
  const after = station('river-lib')
  const recovered = await new Outbox(queuePath, after).recover('send-main')
  assert.deepEqual(recovered.receipt, body.result.receipt)
  const shelved = await after.send('shelve', { ...ref, expectedRevision: 3 }, 'shelve-main')
  assert.equal(shelved.body.result.receipt.phase, 'needs-review')
  const history = await station('hill-lib').send('activity', { after: 0, limit: 10 })
  assert.deepEqual(history.body.result.events.map(event => event.action), ['return', 'shelve'])
  const backup = join(temporary, 'copy.sqlite')
  const report = await backupDatabase(database, backup)
  assert.deepEqual(inspectDatabase(backup, { audience: bundle.directory.audience, head: report.head }), report)
  assert.equal(report.sequence, 4)

  // —— 期满整理与事后凭证核验验收 ——
  // 第二笔调书在 copy-river-two 上完整办完（含书况核验），作为整理对象。
  const current = station('river-lib')
  const secondRef = { copyId: 'copy-river-two', transferId: 'loan-archive-demo' }
  const archDispatch = await current.send('dispatch', {
    ...secondRef, expectedRevision: 0, borrower: 'garden-lib',
  }, 'arch-dispatch')
  await station('garden-lib').send('receive', { ...secondRef, expectedRevision: 1 }, 'arch-receive')
  await station('hill-lib').send('return', {
    ...secondRef, expectedRevision: 2, condition: 'review',
  }, 'arch-return')
  await current.send('shelve', { ...secondRef, expectedRevision: 3 }, 'arch-shelve')
  await current.send('inspect', {
    ...secondRef, expectedRevision: 4, inspectionId: 'care-archive', finding: 'intact',
  }, 'arch-inspect')

  // 第三笔调书发往 lake→hill 通道且仍在途中，馆站先办理保全；整理不得收起它。
  const heldRef = { copyId: 'copy-lake', transferId: 'loan-held-demo' }
  await station('lake-lib').send('dispatch', {
    ...heldRef, expectedRevision: 0, borrower: 'hill-lib',
  }, 'held-dispatch')
  await station('hill-lib').send('receive', { ...heldRef, expectedRevision: 1 }, 'held-receive')
  const preservation = await station('lake-lib').send('preserve', {
    transferId: 'loan-held-demo', reason: '发运较早仍在追查',
  }, 'preserve-held-demo')
  assert.equal(preservation.body.result.preservation.status, 'held')

  // 管理员对台账执行一次短事务整理（带接力站签名清单与独立日志）。
  const preArchiveBackup = join(temporary, 'pre-archive.sqlite')
  await backupDatabase(database, preArchiveBackup)
  const adminDb = new DatabaseSync(database)
  configure(adminDb)
  const adminSql = statements(adminDb)
  const bundlePath = join(temporary, 'archives', 'archive-demo.json')
  const archived = runArchive(adminDb, adminSql, {
    now: Date.now(),
    relay: { keyId: bundle.relayKeyId, privateKey: createPrivateKey(bundle.relay.pem) },
    bundlePath,
  })
  assert.equal(archived.archived, true)
  assert.equal(archived.eventCount, 5)
  assert.equal(archived.transferCount, 1)
  assert.ok(archived.skipped.some(item => item.transferId === 'loan-held-demo'))
  const batchRow = adminSql.archive.get(archived.archiveId)
  const journalPath = defaultJournalPath(database)
  appendJournal(journalPath, {
    id: archived.archiveId, audience: batchRow.audience, createdAt: batchRow.created_at,
    throughSequence: batchRow.through_sequence, cutoffAt: batchRow.cutoff_at,
    firstSequence: batchRow.first_sequence, lastSequence: batchRow.last_sequence,
    sequences: JSON.parse(batchRow.manifest).sequences,
    transferIds: JSON.parse(batchRow.manifest).transferIds,
    eventCount: archived.eventCount, transferCount: archived.transferCount,
    manifestDigest: archived.manifestDigest, bundle: archived.bundlePath, signaturePresent: true,
  })
  adminDb.close()
  assert.equal(service.check().archives, 1)

  // 归档包可独立校验；各馆用本馆签名回执得到确认结果，不恢复完整流水。
  const bundleCheck = verifyArchiveBundle(bundlePath, {
    relayPublicKey: createPublicKey(createPrivateKey(bundle.relay.pem)),
  })
  assert.equal(bundleCheck.ok, true)
  assert.equal(bundleCheck.signatureValid, true)
  const proof = await current.send('credential', { credential: archDispatch.body }, 'verify-arch')
  assert.equal(proof.body.result.verdict, 'confirmed')
  assert.equal(proof.body.result.source, 'archive')
  const hillAfterArchive = await station('hill-lib').send('activity', { after: 0, limit: 20 }, 'hill-after')
  const hillVisibleTransfers = hillAfterArchive.body.result.events.map(event => event.transferId)
  // 已整理的 loan-archive-demo 不再出现；待书况核验的 loan-main 与保全中的 loan-held-demo 仍可查。
  assert.deepEqual(hillVisibleTransfers, [
    'loan-main', 'loan-main', 'loan-held-demo', 'loan-held-demo',
  ])
  assert.ok(!hillVisibleTransfers.includes('loan-archive-demo'))

  // 已清理正文的通信编号不能再产生新交接（已签名的业务拒绝，客户端退出码语义由工具层处理）。
  await assert.rejects(current.send('dispatch', {
    ...secondRef, expectedRevision: 5, borrower: 'garden-lib',
  }, 'arch-dispatch'), error => error instanceof RelayReplyError
    && error.code === 'MESSAGE_ID_ARCHIVED' && error.authenticated === true)

  // 整理后接力站继续签收新图书；整理后备份保持同样保护，整理前备份受恢复点守卫拦截。
  const postBackup = join(temporary, 'post-archive.sqlite')
  const postReport = await backupDatabase(database, postBackup)
  assert.equal(postReport.archivedEvents, 5)
  inspectDatabase(postBackup, { audience: bundle.directory.audience, head: postReport.head })
  const preBackup = preArchiveBackup
  assert.throws(() => checkRestorePointFile(preBackup, journalPath), /已收起|RESTORE_POINT_ARCHIVED/)
  assert.deepEqual(checkRestorePointFile(postBackup, journalPath), {
    allowed: true, overlaps: [], batches: [{ id: archived.archiveId }],
  })
  const continued = await current.send('dispatch', {
    copyId: 'copy-river-two', transferId: 'loan-after-archive', expectedRevision: 5,
    borrower: 'garden-lib',
  }, 'after-archive-dispatch')
  assert.equal(continued.body.result.receipt.phase, 'dispatched')

  console.log(JSON.stringify({
    回执: recovered.receipt.sequence,
    归还后的原馆状态: shelved.body.result.receipt.phase,
    代收馆可见动作: history.body.result.events.map(event => event.action),
    备份事件数: report.sequence,
    摘要一致: true,
    整理批次: archived.archiveId,
    整理事件数: archived.eventCount,
    保全调书: preservation.body.result.preservation.transferId,
    凭证核验: proof.body.result.verdict,
    归档后代收馆可见调书: hillVisibleTransfers,
    旧编号复用被拒: 'MESSAGE_ID_ARCHIVED',
    整理后备份锚点: postReport.archivedEvents,
    恢复点守卫: '整理前备份拒绝接管，整理后备份放行',
    整理后新办理序号: continued.body.result.receipt.sequence,
  }))
} finally {
  if (service) {
    await service.close()
  }
  await rm(temporary, { recursive: true, force: true })
}
