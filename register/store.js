import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { Fault } from '../federation/contract.js'
import { commandDigest, hash } from '../federation/wire.js'
import { applyOperation, eventParticipants, initialCopy, operationReceipt } from '../exchange/custody.js'
import { activityPage, copyView } from '../exchange/visibility.js'
import { configure, statements, transaction } from './schema.js'
import { eventHash, genesis } from './chain.js'
import { verifyRegister } from './integrity.js'
import {
  archiveStatus, filePreservation, guardDatabaseAgainstJournal, verifyCredential,
} from './archiving.js'

function decodeCopy(row) {
  return row && { label: row.label, state: JSON.parse(row.state) }
}

function registerInventory(sql, inventory) {
  for (const copy of inventory) {
    const stored = sql.copy.get(copy.id)
    if (!stored) {
      sql.insertCopy.run(copy.id, copy.owner, copy.label, JSON.stringify(initialCopy(copy)))
    } else if (stored.owner !== copy.owner || stored.label !== copy.label) {
      throw new Error('已登记复本的归属或标签与馆站目录不一致：' + copy.id)
    }
  }
}

function setPolicy(sql, directory, policyHash) {
  const stored = sql.identity.get()
  if (!stored) {
    sql.insertIdentity.run(directory.audience, directory.revision, policyHash)
    return
  }
  if (stored.audience !== directory.audience) {
    throw new Error('台账与接力站接收范围不匹配')
  }
  if (stored.policy_revision > directory.revision
      || (stored.policy_revision === directory.revision && stored.policy_digest !== policyHash)) {
    throw new Error('馆站目录回退或同版内容变更')
  }
  if (stored.policy_revision < directory.revision) {
    sql.updatePolicy.run(directory.revision, policyHash)
  }
}

function ensureActivePolicy(sql, hash) {
  if (sql.identity.get().policy_digest !== hash) {
    throw new Fault(503, 'DIRECTORY_CHANGED', '接力站实例需重新读取馆站目录')
  }
}

function storedReceipt(entry) {
  const { receipt, request } = JSON.parse(entry.payload)
  return {
    ...receipt,
    intentDigest: request.intent,
    sequence: entry.sequence,
    eventDigest: entry.event_hash,
  }
}

function retrieveReceipt(entry, intent) {
  if (!entry) {
    return null
  }
  if (JSON.parse(entry.payload).request.intent !== intent) {
    throw new Fault(409, 'MESSAGE_ID_CONFLICT', '该馆已使用此通信编号提交不同办理内容')
  }
  return { receipt: storedReceipt(entry), repeated: true }
}

function saveOperation(sql, directory, actor, envelope, intent, previous, next, now) {
  const { action, keyId, messageId, body } = envelope
  if (action === 'dispatch' && (sql.transfer.get(body.transferId) || sql.archivedTransfer.get(body.transferId))) {
    throw new Fault(409, 'TRANSFER_ID_CONFLICT', '调书编号已被使用（含已整理收起的调书）')
  }
  if (action === 'inspect'
      && (sql.inspection.get(actor.id, body.inspectionId)
        || sql.archivedInspection.get(actor.id, body.inspectionId))) {
    throw new Fault(409, 'INSPECTION_ID_CONFLICT', '本馆书况单编号已有记录（含已整理记录）')
  }
  const tip = sql.chainState.get()
  const sequence = tip.next_sequence
  const previousHash = tip.head_hash ?? genesis(directory.audience)
  const receipt = operationReceipt(previous, next, envelope, now, directory.revision)
  const participants = eventParticipants(previous, next)
  const request = { sender: actor.id, keyId, messageId, action, intent, sentAt: envelope.sentAt }
  const payload = { next, receipt, participants, request }
  const eventDigest = eventHash(directory.audience, sequence, previousHash, payload)
  sql.insertEvent.run(sequence, next.id, next.revision, actor.id, messageId, previousHash,
    eventDigest, JSON.stringify(payload))
  for (const participant of participants) {
    sql.addAccess.run(participant, sequence)
  }
  if (action === 'dispatch') {
    sql.startTransfer.run(body.transferId, next.id, sequence)
  } else if (action === 'inspect') {
    sql.addInspection.run(actor.id, body.inspectionId, sequence)
  } else if (action === 'shelve') {
    if (sql.closeTransfer.run(sequence, body.transferId, next.id).changes !== 1) {
      throw new Error('无法关闭台账中对应的调书记录')
    }
  }
  if (sql.changeCopy.run(next.revision, JSON.stringify(next), next.id, previous.revision).changes !== 1) {
    throw new Error('复本版本更新失败')
  }
  sql.advanceChain.run(sequence + 1, eventDigest)
  return { receipt: { ...receipt, intentDigest: intent, sequence, eventDigest }, repeated: false }
}

export class Register {
  constructor(path, directory, config, options = {}) {
    this.db = new DatabaseSync(path)
    this.directory = directory
    this.policyHash = hash('library-directory-v1', config)
    this.relay = options.relay ?? null
    this.clock = options.clock ?? Date.now
    try {
      configure(this.db)
      this.sql = statements(this.db)
      transaction(this.db, true, () => {
        setPolicy(this.sql, directory, this.policyHash)
        registerInventory(this.sql, directory.inventory)
        verifyRegister(this.db, directory.audience)
        if (options.archiveJournal && existsSync(options.archiveJournal)) {
          guardDatabaseAgainstJournal(this.db, options.archiveJournal)
        }
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  commit(actor, envelope, now) {
    const { sql, db, directory } = this
    return transaction(db, true, () => {
      ensureActivePolicy(sql, this.policyHash)
      const intent = commandDigest(envelope)
      const prior = retrieveReceipt(sql.message.get(actor.id, envelope.messageId), intent)
      if (prior) {
        return prior
      }
      // 正文已随整理删除的通信编号是永久墓碑：不得再用它产生任何新的交接。
      const tombstone = sql.archivedMessage.get(actor.id, envelope.messageId)
      if (tombstone) {
        throw new Fault(409, 'MESSAGE_ID_ARCHIVED',
          '该通信编号的正文已随期满整理收起，不能再用于新的交接；请使用新通信编号发起办理，或提交本馆保存的签名回执核验',
          { archiveId: tombstone.archive_id, archivedSequence: tombstone.sequence })
      }
      const previous = decodeCopy(sql.copy.get(envelope.body.copyId))?.state
      const next = applyOperation(previous, actor, envelope, directory, now)
      return saveOperation(sql, directory, actor, envelope, intent, previous, next, now)
    })
  }

  preserve(actor, envelope, now) {
    const { sql, db } = this
    const { transferId, reason } = envelope.body
    return transaction(db, true, () => {
      ensureActivePolicy(sql, this.policyHash)
      return filePreservation(sql, {
        transferId,
        requestedBy: actor.id,
        reason: reason ?? '',
        now,
      })
    })
  }

  query(actor, envelope, now = this.clock()) {
    const { sql, db } = this
    const { body, action } = envelope
    return transaction(db, false, () => {
      ensureActivePolicy(sql, this.policyHash)
      if (action === 'receipt') {
        const entry = sql.message.get(actor.id, body.messageId)
        if (entry) {
          return storedReceipt(entry)
        }
        // 整理后完整事件正文已收起：用锚点中保存的回执证据回答原通信补领。
        const archived = sql.archivedMessage.get(actor.id, body.messageId)
        if (archived) {
          return {
            ...JSON.parse(archived.receipt),
            archived: { archiveId: archived.archive_id, sequence: archived.sequence },
          }
        }
        throw new Fault(404, 'RECEIPT_UNAVAILABLE', '该馆没有这笔通信的成功回执')
      }
      if (action === 'credential') {
        return verifyCredential(sql, actor, body.credential, this.relay, now)
      }
      if (action === 'archive') {
        return archiveStatus(sql, { transferId: body.transferId ?? null, now })
      }
      if (action === 'status') {
        const row = decodeCopy(sql.copy.get(body.copyId))
        const historical = row && !!sql.hasHistory.get(actor.id, body.copyId)
        return copyView(row, actor, { historical })
      }
      const rows = body.copyId
        ? sql.copyActivity.all(actor.id, body.after, body.copyId, body.limit + 1)
        : sql.activity.all(actor.id, body.after, body.limit + 1)
      const events = rows.map(row => {
        const { receipt, request } = JSON.parse(row.payload)
        return { ...receipt, sequence: row.sequence, sender: request.sender, occurredAt: receipt.acceptedAt }
      })
      return activityPage(events, body, actor)
    })
  }

  check() {
    return transaction(this.db, false, () => verifyRegister(this.db, this.directory.audience))
  }

  close() {
    this.db.close()
  }
}
