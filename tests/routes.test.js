// dsh-steer 路由测试：真实 handler（stub ctx / req / res），零依赖
// 覆盖：403 / 415 / 400(invalid json) / 400(missing content) / 400(mode-removed) / 409 / 413 / 501 / 400(附件被拒) / 200
// 运行：node --test tests/
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, bodyCapFor, resetStateForTests } from '../lib/index.js'

const LOOP = { remoteAddress: '127.0.0.1' }
const SID = 's1'
// 每个测试进程一个临时存储目录：绝不往真实的 ~/.dsh/storages 里写
process.env.DSH_STEER_STORE_DIR = mkdtempSync(join(tmpdir(), 'dsh-steer-routes-'))

function makeCtx({ attachments, sessionController, live = true } = {}) {
  resetStateForTests()          // 同一进程里多个 apply 共用模块级状态表：每个用例从干净状态开始
  process.env.DSH_STEER_STORE_DIR = mkdtempSync(join(tmpdir(), 'dsh-steer-routes-'))   // 每次用例一份新存储
  const registered = []
  const steered = []
  const listeners = new Map()
  const ctx = {
    get: (k) => (k === 'attachments' ? attachments : (k === 'sessionController' ? sessionController : undefined)),
    agents: { get: (id) => (live && id === SID ? { steer: (m) => steered.push(m) } : undefined) },
    on: (name, fn) => {
      const list = listeners.get(name) || []
      list.push(fn)
      listeners.set(name, list)
      return () => {}
    },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    webServer: { register: (r) => { registered.push(r); return () => {} } },
  }
  const dispose = apply(ctx, {})
  // 把宿主事件打到插件注册的监听器上
  const fire = (name, ...args) => { for (const fn of listeners.get(name) || []) fn(...args) }
  return { route: registered[0], steered, dispose, fire }
}

function makeReq({ method = 'POST', url = '/dsh-steer/steer', headers = { 'content-type': 'application/json' }, body = '', socket = LOOP } = {}) {
  return {
    method, url, headers, socket,
    async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(body) },
  }
}

function makeRes() {
  const out = { status: 0, headers: null, body: '' }
  return {
    writeHead(s, h) { out.status = s; out.headers = h },
    write(d) { out.body += d },
    end(d) { if (d) out.body += d },
    on() {},
    _out: out,
  }
}

async function post(route, payload, headers) {
  const res = makeRes()
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload)
  await route.handler(makeReq({ body, headers }), res)
  let json = null
  try { json = JSON.parse(res._out.body) } catch { /* 非 JSON 响应 */ }
  return { status: res._out.status, json }
}

/** 往插件状态里种一条「插件插话」的 user/message（真实宿主会发的那个事件）。 */
function seedGuidance(fire, { id = 'msg-1', time = Date.now(), text = '看这个', atts = [] } = {}) {
  fire('agent/status', { agent: { id: SID }, status: 'running' })   // 先让插件为这个会话建状态
  fire('session/event', { id: SID }, {
    type: 'user/message', time, seq: 1,
    data: {
      id, role: 'user',
      content: [{ type: 'text', text }].concat(atts.map((a) => ({ type: 'image', attachment: a }))),
      source: { kind: 'dsh-steer', form: 'guidance', plugin: 'dsh-steer' },
    },
  })
}

test('非 loopback 一律 403', async () => {
  const { route } = makeCtx()
  const res = makeRes()
  await route.handler(makeReq({ body: '{}', socket: { remoteAddress: '10.0.0.9' } }), res)
  assert.equal(res._out.status, 403)
})

test('content-type 非 JSON → 415', async () => {
  const { route } = makeCtx()
  const r = await post(route, { sessionId: SID, text: 'x' }, { 'content-type': 'text/plain' })
  assert.equal(r.status, 415)
})

test('invalid JSON → 400', async () => {
  const { route } = makeCtx()
  const r = await post(route, '{not json')
  assert.equal(r.status, 400)
  assert.equal(r.json.error, 'invalid json')
})

test('既无 text 又无 attachments → 400', async () => {
  const { route } = makeCtx()
  const r = await post(route, { sessionId: SID })
  assert.equal(r.status, 400)
  assert.equal(r.json.error, 'missing sessionId or content')
})

test('旧 mode=queue → 400 mode-removed', async () => {
  const { route } = makeCtx()
  const r = await post(route, { sessionId: SID, text: 'x', mode: 'queue' })
  assert.equal(r.status, 400)
  assert.equal(r.json.error, 'mode-removed')
})

test('无 live agent → 409（不回退排队）', async () => {
  const { route } = makeCtx({ live: false })
  const r = await post(route, { sessionId: SID, text: 'x' })
  assert.equal(r.status, 409)
  assert.equal(r.json.error, 'no-live-agent')
})

test('请求体超过动态上限 → 413 且报出上限', async () => {
  const attachments = { imageLimits: { maxMessageImageBytes: 1000 } }
  const { route } = makeCtx({ attachments })
  const cap = bodyCapFor({ get: () => attachments })
  const r = await post(route, 'x'.repeat(cap + 100))
  assert.equal(r.status, 413)
  assert.equal(r.json.error, 'payload too large')
  assert.match(r.json.message, /上限 \d+ KB/)
})

test('带附件但宿主无 attachments 服务 → 501（不静默降级成纯文字）', async () => {
  const { route, steered } = makeCtx()
  const r = await post(route, {
    sessionId: SID, text: '看这个',
    attachments: [{ kind: 'image', mediaType: 'image/png', name: 'a.png', dataBase64: 'AA==' }],
  })
  assert.equal(r.status, 501)
  assert.equal(r.json.error, 'no-attachments')
  assert.equal(steered.length, 0, '被拒时绝不能投递')
})

test('带附件且宿主支持 → 200，图片进 content，文字在前', async () => {
  const calls = { images: 0 }
  const attachments = {
    imageLimits: { maxMessageImageBytes: 100000 },
    async saveImages(inputs) {
      calls.images += inputs.length
      return inputs.map((_, i) => ({ attachmentId: 'img' + i, mediaType: 'image/png', bytes: 3, width: 1, height: 1 }))
    },
    async admitEncodedFile(input) { return { attachmentId: 'f0', name: input.name, bytes: 3 } },
    isAttachmentError: () => false,
  }
  const { route, steered } = makeCtx({ attachments })
  const r = await post(route, {
    sessionId: SID, text: '看这个报错',
    attachments: [
      { kind: 'image', mediaType: 'image/png', name: 'a.png', dataBase64: Buffer.from('abc').toString('base64') },
      { kind: 'file', name: 'log.txt', dataBase64: Buffer.from('xyz').toString('base64') },
    ],
  })
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.mode, 'guide')
  assert.equal(r.json.attachments, 2)
  assert.equal(calls.images, 1)
  assert.equal(steered.length, 1)
  const msg = steered[0]
  assert.equal(msg.source.kind, 'dsh-steer')
  assert.equal(msg.content[0].type, 'text')
  assert.match(msg.content[0].text, /看这个报错/)
  assert.equal(msg.content[1].type, 'image')
  assert.equal(msg.content[1].attachment.attachmentId, 'img0')
  assert.equal(msg.content[2].type, 'file')
})

test('附件被宿主拒绝（AttachmentError）→ 400 且带宿主错误码', async () => {
  const attachments = {
    imageLimits: { maxMessageImageBytes: 100000 },
    async saveImages() {
      const e = new Error('image too large')
      e.__att = true
      e.code = 'image/too-large'
      throw e
    },
    async admitEncodedFile() { throw new Error('unused') },
    isAttachmentError: (e) => !!(e && e.__att),
  }
  const { route, steered } = makeCtx({ attachments })
  const r = await post(route, {
    sessionId: SID, text: 'x',
    attachments: [{ kind: 'image', mediaType: 'image/png', name: 'big.png', dataBase64: 'AA==' }],
  })
  assert.equal(r.status, 400)
  assert.equal(r.json.error, 'image/too-large')
  assert.equal(steered.length, 0)
})

test('纯文字请求体超过 3KB → 413（即使宿主附件上限是 200MB）—— 审查发现的回归', async () => {
  const attachments = { imageLimits: { maxMessageImageBytes: 209715200 } }   // 宿主实测值
  const { route } = makeCtx({ attachments })
  const r = await post(route, JSON.stringify({ sessionId: SID, text: 'x'.repeat(6000) }))
  assert.equal(r.status, 413, '纯文字不能被附件上限放大')
  assert.match(r.json.message, /纯文字/)
})

test('带 attachments 的请求体可以超过 3KB（不被纯文字上限误杀）', async () => {
  const attachments = {
    imageLimits: { maxMessageImageBytes: 209715200 },
    async saveImages(inputs) { return inputs.map((_, i) => ({ attachmentId: 'i' + i, mediaType: 'image/png', bytes: 1, width: 1, height: 1 })) },
    async admitEncodedFile() { return { attachmentId: 'f', name: 'x', bytes: 1 } },
    isAttachmentError: () => false,
  }
  const { route } = makeCtx({ attachments })
  const r = await post(route, {
    sessionId: SID, text: 'x'.repeat(3500),   // 3500 < STEER_TEXT_MAX(4000)，但 JSON 体 > MAX_BODY(3KB)
    attachments: [{ kind: 'image', mediaType: 'image/png', name: 'a.png', dataBase64: 'AA==' }],
  })
  assert.equal(r.status, 200, '带附件时不该被纯文字上限误杀')
})

test('reuseAtts：重发复用已有附件（不重传字节）→ 200，图片进 content，attIds 回给客户端', async () => {
  const ref = { attachmentId: 'sha256:abc', mediaType: 'image/webp', width: 8, height: 4, bytes: 3, name: 'a.png' }
  const seen = []
  const sc = {
    async attachment(req) {
      seen.push(req)
      // 宿主的真实契约：{ sessionId, attachment: ImageAttachmentRef }（不是 { attachmentId }）
      assert.equal(req.sessionId, SID)
      assert.equal(req.attachment && req.attachment.attachmentId, 'sha256:abc', '必须传完整 durable ref')
      assert.equal(req.attachment.mediaType, 'image/webp')
      assert.equal(req.attachment.width, 8)
      assert.equal(req.attachment.height, 4)
      assert.equal(req.attachment.bytes, 3)
      return { attachment: req.attachment, data: 'AA==' }
    },
  }
  const { route, steered, fire } = makeCtx({ sessionController: sc })
  seedGuidance(fire, { id: 'msg-reuse', atts: [ref] })   // ref 从本会话插话历史里拿（host 权威）
  const r = await post(route, { sessionId: SID, text: '重发这条', reuseAtts: ['sha256:abc'] })
  assert.equal(r.status, 200)
  assert.equal(r.json.attachments, 1)
  assert.deepEqual(r.json.attIds, ['sha256:abc'], 'attIds 必须回传，客户端才能再次复用')
  assert.equal(seen.length, 1)
  assert.equal(steered[0].content[1].type, 'image')
  assert.equal(steered[0].content[1].attachment.attachmentId, 'sha256:abc')
})

test('reuseAtts 读不回来 → 404 且点名是哪个 id（不静默丢附件）', async () => {
  const sc = { async attachment() { throw new Error('gone') } }
  const { route, steered } = makeCtx({ sessionController: sc })
  const r = await post(route, { sessionId: SID, text: 'x', reuseAtts: ['sha256:dead'] })
  assert.equal(r.status, 404)
  assert.equal(r.json.error, 'reuse-attachment-unreadable')
  assert.match(r.json.message, /sha256:dead/)
  assert.equal(steered.length, 0, '失败时绝不能投递半截消息')
})

test('reuseAtts 但宿主没有 sessionController → 501', async () => {
  const { route } = makeCtx()
  const r = await post(route, { sessionId: SID, text: 'x', reuseAtts: ['a'] })
  assert.equal(r.status, 501)
  assert.equal(r.json.error, 'no-attachment-api')
})

test('纯文字 → 200 且 attachments=0（附件支持不得影响原路径）', async () => {
  const { route, steered } = makeCtx()
  const r = await post(route, { sessionId: SID, text: '别改数据库' })
  assert.equal(r.status, 200)
  assert.equal(r.json.attachments, 0)
  assert.equal(steered[0].content.length, 1)
})

// —— v0.7.0：附件「点开查看」走宿主真实契约（{sessionId, attachment: 完整 ref}）——

test('attachment 路由：用完整 durable ref 调 session.attachment，raw=1 回字节（v0.7.0 修的 bug）', async () => {
  const ref = { attachmentId: 'sha256:abc', mediaType: 'image/webp', width: 8, height: 4, bytes: 3, name: 'a.png' }
  const seen = []
  const sc = {
    async attachment(req) {
      seen.push(req)
      return { attachment: req.attachment, data: Buffer.from('abc').toString('base64') }
    },
  }
  const { route, fire } = makeCtx({ sessionController: sc })
  seedGuidance(fire, { id: 'msg-att', atts: [ref] })
  const res = makeRes()
  await route.handler(makeReq({ method: 'GET', url: '/dsh-steer/attachment?session=' + SID + '&id=' + encodeURIComponent('sha256:abc') + '&raw=1' }), res)
  assert.equal(res._out.status, 200)
  assert.equal(res._out.headers['content-type'], 'image/webp')
  assert.equal(String(res._out.body), 'abc')
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0].attachment, ref, '宿主只认完整 ref（缺 width/height/bytes 就判 ATTACHMENT_CORRUPT）')
})

test('attachment 路由：历史里没有这个 id → 404 attachment-unknown，不去打扰宿主', async () => {
  let calls = 0
  const sc = { async attachment() { calls += 1; return { attachment: {}, data: '' } } }
  const { route } = makeCtx({ sessionController: sc })
  const res = makeRes()
  await route.handler(makeReq({ method: 'GET', url: '/dsh-steer/attachment?session=' + SID + '&id=sha256%3Anope' }), res)
  assert.equal(res._out.status, 404)
  assert.equal(JSON.parse(res._out.body).error, 'attachment-unknown')
  assert.equal(calls, 0)
})

test('attachment 路由：文件附件（type=file）→ 415 attachment-not-image（宿主图片接口读不了文件）', async () => {
  const ref = { attachmentId: 'sha256:file1', mediaType: null, name: 'log.txt', bytes: 3 }
  const { route, fire } = makeCtx({ sessionController: { async attachment() { return { attachment: ref, data: '' } } } })
  fire('agent/status', { agent: { id: SID }, status: 'running' })
  fire('session/event', { id: SID }, {
    type: 'user/message', time: Date.now(), seq: 1,
    data: {
      id: 'msg-file', role: 'user',
      content: [{ type: 'text', text: 'x' }, { type: 'file', attachment: ref }],
      source: { kind: 'dsh-steer', form: 'guidance', plugin: 'dsh-steer' },
    },
  })
  const res = makeRes()
  await route.handler(makeReq({ method: 'GET', url: '/dsh-steer/attachment?session=' + SID + '&id=' + encodeURIComponent('sha256:file1') }), res)
  assert.equal(res._out.status, 415)
  assert.equal(JSON.parse(res._out.body).error, 'attachment-not-image')
})

// —— v0.7.0：读取状态落盘 —— 换窗口 / 重启后不能把「已读取」说成「未读取」——

test('落盘：claimed 后状态回收再重建 → 仍是 claimed（不再回退成未读取）', async () => {
  const { route, steered, fire } = makeCtx({})
  const sent = await post(route, { sessionId: SID, text: '从 25 年 9 月开始读。' })
  assert.equal(sent.status, 200)
  const msg = steered[0]
  fire('session/event', { id: SID }, {
    type: 'user/message', time: Date.now(), seq: 2,
    data: { id: msg.id, role: 'user', content: msg.content, source: msg.source },
  })
  fire('agent/inbox/claimed', { agent: { id: SID }, message: msg, turn: 3 })
  // 模拟「换窗口 / 重启」：宿主内存里的会话状态被回收（旧实现到这里就全丢了）
  fire('agent/disposed', { agent: { id: SID } })
  // 再订阅一次（SSE 首帧）：freshState 应该把盘上的记录（含读取状态）读回来
  const res = makeRes()
  await route.handler(makeReq({ method: 'GET', url: '/dsh-steer/state?session=' + SID }), res)
  const first = res._out.body.split('\n\n').filter(Boolean)[0]
  const snap = JSON.parse(first.replace(/^data: /, ''))
  assert.equal(snap.history.length, 1)
  assert.equal(snap.history[0].text, '从 25 年 9 月开始读。', '历史原文（不带 system-reminder 框架）')
  assert.equal(snap.steer.length, 1)
  assert.equal(snap.steer[0].status, 'claimed')
  assert.equal(snap.steer[0].claimedTurn, 3)
})

test('落盘 + 恢复：带图的插话重启后仍取得到完整附件 ref（缩略图不再 404）', async () => {
  const imgRef = { attachmentId: 'sha256:img', mediaType: 'image/png', width: 4, height: 4, bytes: 3, name: 'a.png' }
  const attachments = {
    imageLimits: { maxMessageImageBytes: 100000 },
    async saveImages() { return [imgRef] },
    isAttachmentError: () => false,
  }
  const sc = { async attachment(req) { return { attachment: req.attachment, data: Buffer.from('abc').toString('base64') } } }
  const { route, steered, fire } = makeCtx({ attachments, sessionController: sc })
  const sent = await post(route, {
    sessionId: SID, text: '看这个',
    attachments: [{ kind: 'image', mediaType: 'image/png', name: 'a.png', dataBase64: Buffer.from('abc').toString('base64') }],
  })
  assert.equal(sent.status, 200)
  assert.equal(sent.json.atts.length, 1)
  assert.equal(sent.json.atts[0].width, 4, '回给客户端的 atts 也要带完整字段')
  const msg = steered[0]
  fire('session/event', { id: SID }, {
    type: 'user/message', time: Date.now(), seq: 1,
    data: { id: msg.id, role: 'user', content: msg.content, source: msg.source },
  })
  await new Promise((r) => setTimeout(r, 200))     // 等防抖写盘落地
  fire('agent/disposed', { agent: { id: SID } })
  const res = makeRes()
  await route.handler(makeReq({ method: 'GET', url: '/dsh-steer/state?session=' + SID }), res)
  const snap = JSON.parse(res._out.body.split('\n\n')[0].replace(/^data: /, ''))
  assert.equal(snap.history.length, 1)
  assert.equal(snap.history[0].atts.length, 1)
  assert.equal(snap.history[0].atts[0].width, 4)
  assert.equal(snap.history[0].atts[0].bytes, 3)
  // 恢复后点缩略图照样能出图：
  const img = makeRes()
  await route.handler(makeReq({ method: 'GET', url: '/dsh-steer/attachment?session=' + SID + '&id=' + encodeURIComponent('sha256:img') + '&raw=1' }), img)
  assert.equal(img._out.status, 200)
  assert.equal(String(img._out.body), 'abc')
})

test('回填：会话日志里的指导消息 = 当时已读过（claim 才写日志），并带上所在轮/步', async () => {
  const records = [
    { type: 'event', event: { type: 'step/start', seq: 10, time: 1000, data: { turn: 5, step: 10 } } },
    {
      type: 'event',
      event: {
        type: 'user/message', seq: 11, time: 2000,
        data: { id: 'msg-old', role: 'user', content: [{ type: 'text', text: '升级前的旧插话' }], source: { kind: 'dsh-steer', form: 'guidance', plugin: 'dsh-steer' } },
      },
    },
  ]
  const sc = { follow: async function* () { yield { type: 'snapshot', records } } }
  const { route } = makeCtx({ sessionController: sc })
  const res = makeRes()
  await route.handler(makeReq({ method: 'GET', url: '/dsh-steer/state?session=' + SID }), res)
  await new Promise((r) => setTimeout(r, 30))          // 等 SSE 路由里异步的 backfill 推完
  const frames = res._out.body.split('\n\n').filter((x) => x.startsWith('data: '))
  const snap = JSON.parse(frames[frames.length - 1].replace(/^data: /, ''))
  assert.equal(snap.history.length, 1)
  assert.equal(snap.history[0].status, 'claimed', '旧条目不该一直挂在「未读取」')
  assert.equal(snap.history[0].claimedTurn, 5)
  assert.equal(snap.history[0].claimedStep, 10)
})
