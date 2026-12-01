// issue #22：含图请求的用途头必须是 `kb.vision`，不是 `chat.message`。
// 取证：官方 electron/utils/request-purpose.js 的 KB_VISION = 'kb.vision'，
// image-generation-service.js 的识图请求用的就是它。
import test from "node:test"
import assert from "node:assert/strict"

import { _pure } from "../src/pure.mjs"
import { chatFetch } from "../src/chat.mjs"

const IMG = "data:image/png;base64,iVBORw0KGgo="

const CHAT_URL = "https://loomyad.xunfei.cn/api/v1/chat/completions"

function stubFetch(t) {
  const seen = []
  t.mock.method(globalThis, "fetch", async (first, init = {}) => {
    // chatFetch 可能直接把 Request 交给 fetch —— 头和 url 都挂在它身上
    const asRequest = first instanceof Request ? first : null
    const raw = asRequest ? asRequest.headers : (init.headers ?? {})
    const headers = raw instanceof Headers ? Object.fromEntries(raw.entries()) : { ...raw }
    seen.push({ url: asRequest ? asRequest.url : String(first), headers })
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })
  })
  return seen
}

async function send(t, body) {
  const seen = stubFetch(t)
  const res = await chatFetch({
    input: CHAT_URL,
    init: { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) },
    credential: null,
    session: "ses-test",
    usageValue: undefined,
  })
  await res.text()
  return seen[0]?.headers ?? {}
}

test("纯文本请求仍然用 chat.message", async (t) => {
  const headers = await send(t, { model: "GLM-5.3-Flash", messages: [{ role: "user", content: "你好" }] })
  assert.equal(headers["x-loomy-request-purpose"], "chat.message")
})

test("messages 里带 image_url 时用途头变 kb.vision", async (t) => {
  const headers = await send(t, {
    model: "GLM-5.3-Flash",
    messages: [{ role: "user", content: [{ type: "text", text: "这是什么颜色" }, { type: "image_url", image_url: { url: IMG } }] }],
  })
  assert.equal(headers["x-loomy-request-purpose"], "kb.vision")
})

test("/v1/responses 形态的 input_image 也认", async (t) => {
  const headers = await send(t, {
    model: "GLM-5.3-Flash",
    input: [{ role: "user", content: [{ type: "input_image", image_url: IMG }] }],
  })
  assert.equal(headers["x-loomy-request-purpose"], "kb.vision")
})

test("检测函数：标记形态与空内容都不算原生图片", () => {
  assert.equal(_pure.hasNativeImageBlock({ messages: [{ role: "user", content: "<image_base64>AAAA</image_base64>" }] }), false)
  assert.equal(_pure.hasNativeImageBlock({ messages: [{ role: "user", content: [] }] }), false)
  assert.equal(_pure.hasNativeImageBlock({}), false)
  assert.equal(_pure.hasNativeImageBlock(null), false)
  assert.equal(_pure.hasNativeImageBlock({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: IMG } }] }] }), true)
})

test("非 JSON body 不炸，仍按 chat.message 透传", async (t) => {
  const headers = await send(t, "not-json")
  assert.equal(headers["x-loomy-request-purpose"], "chat.message")
})
