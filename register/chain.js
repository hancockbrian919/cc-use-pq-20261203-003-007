import { hash } from '../federation/wire.js'

// 事件链的起点摘要与逐事件摘要。整理删除旧事件后，锚点表仍保存这些摘要以维持链的可核验性。
export function genesis(audience) {
  return hash('library-custody-origin-v1', audience)
}

export function eventHash(audience, sequence, previousHash, payload) {
  return hash('library-custody-event-v1', { audience, sequence, previousHash, payload })
}
