import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { parseArgs } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { configure, statements } from '../register/schema.js'
import { inspectDatabase } from '../register/maintenance.js'
import {
  appendJournal, archiveStatus, checkRestorePointFile, defaultJournalPath,
  evaluateArchive, extractBundleReceipt, filePreservation, readArchiveBundle,
  releasePreservation, runArchive, verifyArchiveBundle,
} from '../register/archiving.js'

function integerOption(value, name) {
  if (value === undefined) {
    return null
  }
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new Error('--' + name + ' 应为非负整数')
  }
  return number
}

function openLedger(database) {
  const db = new DatabaseSync(resolve(database))
  try {
    configure(db)
    return { db, sql: statements(db) }
  } catch (error) {
    db.close()
    throw error
  }
}

async function relaySigner(values) {
  if (!values['relay-key']) {
    return null
  }
  const pem = await readFile(values['relay-key'])
  const privateKey = createPrivateKey(pem)
  return { keyId: values['relay-key-id'] ?? 'relay', privateKey }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      database: { type: 'string' },
      'bundle-dir': { type: 'string' },
      bundle: { type: 'string' },
      journal: { type: 'string' },
      'through-sequence': { type: 'string' },
      'cutoff-at': { type: 'string' },
      id: { type: 'string' },
      'relay-key': { type: 'string' },
      'relay-key-id': { type: 'string' },
      transfer: { type: 'string' },
      reason: { type: 'string', default: '' },
      by: { type: 'string', default: 'alliance-admin' },
      sender: { type: 'string' },
      'message-id': { type: 'string' },
      audience: { type: 'string' },
    },
  })
  const [command] = positionals
  if (!command) {
    throw new Error('可用命令：plan、run、status、preserve、release、verify-bundle、receipt、adopt-check')
  }

  if (command === 'verify-bundle') {
    if (!values.bundle) {
      throw new Error('verify-bundle 需要 --bundle 归档包文件')
    }
    let relayPublicKey = null
    if (values['relay-key']) {
      relayPublicKey = createPublicKey(createPrivateKey(await readFile(values['relay-key'])))
    }
    console.log(JSON.stringify(verifyArchiveBundle(values.bundle, { relayPublicKey }), null, 2))
    return
  }

  if (command === 'receipt') {
    if (!values.bundle || !values.sender || !values['message-id']) {
      throw new Error('receipt 需要 --bundle、--sender 和 --message-id')
    }
    const bundle = readArchiveBundle(values.bundle)
    const receipt = extractBundleReceipt(bundle, values.sender, values['message-id'])
    if (!receipt) {
      throw new Error('归档包中找不到该馆站的这条通信回执')
    }
    console.log(JSON.stringify(receipt, null, 2))
    return
  }

  if (command === 'adopt-check') {
    if (!values.database) {
      throw new Error('adopt-check 需要 --database 候选恢复备份')
    }
    const journalPath = values.journal ?? defaultJournalPath(values.database)
    const inspected = inspectDatabase(values.database, { audience: values.audience })
    const adoption = checkRestorePointFile(values.database, journalPath)
    console.log(JSON.stringify({
      台账校验: {
        sequence: inspected.sequence, head: inspected.head,
        archives: inspected.archives ?? 0, archivedEvents: inspected.archivedEvents ?? 0,
      },
      恢复点核对: adoption,
      journal: resolve(journalPath),
      结论: '可以作为恢复副本接管',
    }, null, 2))
    return
  }

  if (!values.database) {
    throw new Error('命令 ' + command + ' 需要 --database 台账路径')
  }
  const { db, sql } = openLedger(values.database)
  try {
    if (command === 'plan') {
      const plan = evaluateArchive(sql, {
        throughSequence: integerOption(values['through-sequence'], 'through-sequence'),
        cutoffAt: integerOption(values['cutoff-at'], 'cutoff-at'),
      }, Date.now())
      console.log(JSON.stringify(plan, null, 2))
      return
    }

    if (command === 'status') {
      console.log(JSON.stringify(archiveStatus(sql, {
        transferId: values.transfer ?? null,
        now: Date.now(),
      }), null, 2))
      return
    }

    if (command === 'preserve') {
      if (!values.transfer) {
        throw new Error('preserve 需要 --transfer 调书编号')
      }
      const result = filePreservation(sql, {
        transferId: values.transfer,
        requestedBy: values.by,
        reason: values.reason,
        now: Date.now(),
      })
      console.log(JSON.stringify(result, null, 2))
      return
    }

    if (command === 'release') {
      if (!values.transfer) {
        throw new Error('release 需要 --transfer 调书编号')
      }
      console.log(JSON.stringify(releasePreservation(sql, values.transfer, Date.now()), null, 2))
      return
    }

    if (command === 'run') {
      if (!values['bundle-dir']) {
        throw new Error('run 需要 --bundle-dir 归档包目录')
      }
      const bundleDir = resolve(values['bundle-dir'])
      await mkdir(bundleDir, { recursive: true, mode: 0o700 })
      const archiveId = values.id ?? 'arch-' + randomBytes(6).toString('hex')
      const bundlePath = join(bundleDir, archiveId + '.archive.json')
      const relay = await relaySigner(values)
      const result = runArchive(db, sql, {
        throughSequence: integerOption(values['through-sequence'], 'through-sequence'),
        cutoffAt: integerOption(values['cutoff-at'], 'cutoff-at'),
        archiveId,
        now: Date.now(),
        relay,
        bundlePath,
      })
      if (!result.archived) {
        console.log(JSON.stringify(result, null, 2))
        return
      }
      const row = sql.archive.get(result.archiveId)
      const manifest = JSON.parse(row.manifest)
      const journalPath = values.journal ? resolve(values.journal) : defaultJournalPath(values.database)
      const journal = appendJournal(journalPath, {
        id: result.archiveId,
        audience: row.audience,
        createdAt: row.created_at,
        throughSequence: row.through_sequence,
        cutoffAt: row.cutoff_at,
        firstSequence: row.first_sequence,
        lastSequence: row.last_sequence,
        sequences: manifest.sequences,
        transferIds: manifest.transferIds,
        eventCount: result.eventCount,
        transferCount: result.transferCount,
        manifestDigest: result.manifestDigest,
        bundle: result.bundlePath,
        signaturePresent: result.signaturePresent,
      })
      console.log(JSON.stringify({
        ...result,
        journal: resolve(journalPath),
        journalBatches: journal.archives.length,
      }, null, 2))
      return
    }

    throw new Error('未知命令 ' + command)
  } finally {
    db.close()
  }
}

main().catch(error => {
  console.error(error.code ? error.code + '：' + error.message : error.message)
  process.exitCode = 1
})
