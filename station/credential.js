import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { identifier } from '../federation/contract.js'
import { decodeJson } from '../federation/json.js'
import { RelayReplyError, StationClient } from './client.js'

// 馆站办理保全、查询整理进度、用本馆保存的签名回执做事后凭证核验。
// 用法：
//   node station/credential.js preserve --settings s.json --key k.pem --transfer loan-1 [--reason ...] [--message-id ...]
//   node station/credential.js verify   --settings s.json --key k.pem --proof receipt-or-ack.json [--message-id ...]
//   node station/credential.js status   --settings s.json --key k.pem [--transfer loan-1] [--message-id ...]
async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      settings: { type: 'string' },
      key: { type: 'string' },
      ca: { type: 'string' },
      proof: { type: 'string' },
      transfer: { type: 'string' },
      reason: { type: 'string' },
      'message-id': { type: 'string' },
    },
  })
  const [command] = positionals
  if (!['preserve', 'verify', 'status'].includes(command) || !values.settings || !values.key) {
    throw new Error('请指定 preserve、verify 或 status，以及 --settings 和 --key')
  }
  if (values['message-id'] !== undefined) {
    identifier(values['message-id'], 'message-id')
  }
  const [settings, key, ca] = await Promise.all([
    readFile(values.settings).then(decodeJson),
    readFile(values.key),
    values.ca && readFile(values.ca),
  ])
  const client = new StationClient(settings, key, { ca })
  let action
  let body
  // 核验/保全请求自身的通信编号由客户端随机生成；--message-id 仅在需要补领关联时指定。
  const messageId = values['message-id']
  if (command === 'preserve') {
    if (!values.transfer) {
      throw new Error('preserve 需要 --transfer 调书编号')
    }
    identifier(values.transfer, 'transfer')
    action = 'preserve'
    body = { transferId: values.transfer }
    if (values.reason) {
      body.reason = values.reason
    }
  } else if (command === 'verify') {
    if (!values.proof) {
      throw new Error('verify 需要 --proof 指向馆站保存的签名回执（响应体或 outbox 回执文件）')
    }
    const proof = decodeJson(await readFile(values.proof))
    // outbox 的 *.receipt.json 形如 { intentDigest, receipt, acknowledgment }；
    // 直接保存的 submit 输出则是带签名的响应体。两种都接受。
    const credential = proof?.acknowledgment && typeof proof.acknowledgment === 'object'
      ? proof.acknowledgment
      : proof
    if (!credential || typeof credential !== 'object') {
      throw new Error('凭证文件应为接力站签名响应或待发目录回执文件')
    }
    action = 'credential'
    body = { credential }
  } else {
    action = 'archive'
    body = {}
    if (values.transfer) {
      identifier(values.transfer, 'transfer')
      body.transferId = values.transfer
    }
  }
  const response = await client.send(action, body, messageId)
  console.log(JSON.stringify(response.body, null, 2))
}

main().catch(error => {
  if (error instanceof RelayReplyError) {
    console.error(JSON.stringify({
      状态: error.authenticated ? '对端已确认拒绝' : '办理结果待确认',
      消息: error.message,
      代码: error.code,
      HTTP: error.status,
    }))
    process.exitCode = error.authenticated ? 2 : 3
  } else {
    console.error('凭证办理准备失败', error.message)
    process.exitCode = 1
  }
})
