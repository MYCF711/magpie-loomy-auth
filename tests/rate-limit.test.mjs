// 上游 429 / 5xx 的分层处理 —— 锁住「忙」不落到「429 限流」这条。
//
// 现场（本机 `~/.config/magpie/limit-notices.json`，2026-11-29 08:22:10）：
//
//   "loomy@177****6242": { "why": "rate", "status": 429,
//                          "error": "讯飞 Loomy: 模型服务当前繁忙，请稍候" }
//
// 这条 429 说的是**某个模型的后端实例忙**，不是「这个号被限流」。插件以前原样
// 透传，于是 magpie 按 429 的通用语义把**整个账号**记成限流、从路由里摘出去，
// 界面上所有 loomy 模型一起变红 —— 用户看到的就是「一直 429 限流」。
//
// 这组用例锁四件事：
//   ① 忙 → 当场退避重试；重试成功就把上游的 200 原样交回去
//   ② 一直忙 → 503 `upstream_unavailable`（宿主退避/换号，不记限流）
//   ③ 认不出的 429 → 一个字都不动（那是真限流，交给宿主的退避表）
//   ④ 积分没了 → 429 `rate_limited` + `Retry-After`（到业务日重置）
//
// ⚠ 退避时长用环境变量压到毫秒级（`LOOMY_BUSY_DELAYS`），否则这组用例要跑十几秒。
process.env.LOOMY_BUSY_DELAYS = "5,5,5"
process.env.LOOMY_BUSY_BUDGET_MS = "2000"
process.env.LOOMY_BUSY_MAX_WAIT_MS = "2000"

const { chatFetch } = await import("../src/chat.mjs")
const { BUSY_ATTEMPTS, classifyUpstream, busyDelayMs, retryAfterMs, secondsUntilReset } = await import(
  "../src/resilience.mjs"
)
const { readUsage } = await import("../src/usage.mjs")

import test from "node:test"
import assert from "node:assert/strict"

const CHAT_URL = "https://loomyad.xunfei.cn/api/v1/chat/completions"
const BUSY_429 = {
  error: { message: "模型服务当前繁忙，请稍候", type: "server_error", code: "429" },
}
const OK_BODY = {
  id: "cht000d625a",
  object: "chat.completion",
  model: "GLM-5.3-Flash",
  choices: [{ index: 0, message: { role: "assistant", content: "收到" }, finish_reason: "stop" }],
}

const json = (status, payload, headers = {}) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })

/** 按脚本依次返回响应，并记下每次调用（用来数重试次数、看 header） */
function scripted(responses) {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url, init, headers: new Headers(init?.headers) })
    const next = responses[Math.min(calls.length - 1, responses.length - 1)]
    return typeof next === "function" ? next(calls.length) : next
  }
  return { fetcher, calls }
}

const call = (fetcher, { usageValue, body = { model: "GLM-5.3-Flash" } } = {}) =>
  chatFetch({
    input: CHAT_URL,
    init: { method: "POST", body: JSON.stringify(body) },
    credential: null,
    session: "session-under-test",
    usageValue,
    fetcher,
  })

// ── ① 忙 → 重试 → 成功 ────────────────────────────────────────────────

test("上游 429「模型服务当前繁忙」重试一次就成功：交回上游 200，不是 429", async () => {
  const { fetcher, calls } = scripted([json(429, BUSY_429), json(200, OK_BODY)])

  const res = await call(fetcher)
  const body = await res.json()

  assert.equal(res.status, 200, "重试成功就该是 200 —— 用户不该看见 429")
  assert.equal(body.choices[0].message.content, "收到", "上游 body 原样交回")
  assert.equal(calls.length, 2, "一次重试 = 两次上游请求")
  assert.equal(res.headers.get("x-loomy-busy-retries"), "1", "留个排障头")
})

test("每次尝试都换新的 traceparent / MsgId（同一条逻辑请求不是重复帧）", async () => {
  const { fetcher, calls } = scripted([json(429, BUSY_429), json(200, OK_BODY)])
  await call(fetcher)

  const [first, second] = calls
  assert.notEqual(
    first.headers.get("traceparent"),
    second.headers.get("traceparent"),
    "traceparent 必须每次新造",
  )
  assert.notEqual(first.headers.get("MsgId"), second.headers.get("MsgId"))
  assert.equal(first.headers.get("user-agent"), "Loomy|Desktop|Electron|macOS", "UA 不变（官方客户端 UA）")
  assert.equal(second.headers.get("token"), "session-under-test", "token 双头不变")
})

// ── ② 一直忙 → 503 ───────────────────────────────────────────────────

test("一直忙：落到 503 / upstream_unavailable（不是 429，宿主据此退避+换号）", async () => {
  const { fetcher, calls } = scripted([json(429, BUSY_429)])

  const res = await call(fetcher)
  const body = await res.json()

  assert.equal(res.status, 503, "忙 = 上游暂时不可用，不许记成账号限流")
  assert.equal(body.error.code, "upstream_unavailable")
  assert.equal(body.error.status, 503)
  assert.match(body.error.message, /模型服务当前繁忙/, "上游原文必须保留（R7）")
  assert.match(body.error.message, /已重试 2 次/, "要说清试了几次（R7）")
  assert.equal(res.headers.get("x-loomy-vendor-status"), "429", "排障头记下上游原本是 429")
  assert.equal(calls.length, BUSY_ATTEMPTS, `总尝试次数 = ${BUSY_ATTEMPTS}`)
})

test("503 no_provider_error 同样当场重试", async () => {
  const noProvider = {
    error: { message: "The service is busy right now.", type: "no_provider_error", metadata: { provider_name: "venus" } },
  }
  const { fetcher, calls } = scripted([json(503, noProvider), json(200, OK_BODY)])

  const res = await call(fetcher)
  assert.equal(res.status, 200)
  assert.equal(calls.length, 2)
})

test("普通 5xx（上游明确报错）不重试：交给宿主的退避/换号，别把撞击放大", async () => {
  const { fetcher, calls } = scripted([json(502, { error: { message: "openresty bad gateway" } })])
  const res = await call(fetcher)
  assert.equal(res.status, 502, "5xx 已经是宿主的可重试档，别再编一个")
  assert.equal(calls.length, 1, "插件重试 × 宿主重试 = 撞击放大（marvis 上实测过 14 次）")
  assert.equal(res.headers.get("x-loomy-busy-retries"), null)
})

// ── ③ 认不出的 429：原样透传 ──────────────────────────────────────────

test("认不出文案的 429 原样透传，一次都不重试", async () => {
  const plain = { error: { message: "Too many requests, slow down", type: "rate_limit_error" } }
  const { fetcher, calls } = scripted([json(429, plain, { "retry-after": "30" })])

  const res = await call(fetcher)

  assert.equal(res.status, 429, "真限流交给宿主，它有自己的退避表")
  assert.equal(calls.length, 1, "不许自作主张重试（可能把上游打得更狠）")
  assert.match(await res.text(), /Too many requests/, "body 原样") 
})

// ── ④ 积分不足 → 429 + Retry-After ────────────────────────────────────

test("「积分余额不足」的 400 → 429 rate_limited + Retry-After（账号级，今天不会自愈）", async () => {
  const out = { error: { message: "积分余额不足，请获取积分后再试", type: "invalid_request_error" } }
  const { fetcher, calls } = scripted([json(400, out)])

  const res = await call(fetcher)
  const body = await res.json()

  assert.equal(res.status, 429, "钱没了 = 账号级限流：宿主该换号/冷却，而不是让 agent 改 prompt")
  assert.equal(body.error.code, "rate_limited")
  assert.match(body.error.message, /积分余额不足/, "上游原文必须保留（R7）")
  const wait = Number(res.headers.get("retry-after"))
  assert.ok(Number.isFinite(wait) && wait >= 60, "必须给到业务日重置点的 Retry-After")
  assert.equal(calls.length, 1, "钱没了重试没有意义")
})

test("上游用 429 说没钱时也归「没钱」这一档（不重试）", async () => {
  const { fetcher, calls } = scripted([json(429, { error: { message: "积分不足" } })])
  const res = await call(fetcher)
  assert.equal(res.status, 429)
  assert.match(await res.text(), /积分不足/)
  assert.equal(calls.length, 1)
})

// ── 本地额度闸 ────────────────────────────────────────────────────────

test("本地闸的 429 带 Retry-After 与排障头（不然宿主会每分钟重新派活）", async () => {
  const res = await call(async () => json(200, OK_BODY), { usageValue: { windows: [{}], balance: 0 } })
  const body = await res.json()

  assert.equal(res.status, 429)
  assert.equal(body.error.code, "rate_limited")
  assert.ok(Number(res.headers.get("retry-after")) >= 60)
  assert.equal(res.headers.get("x-loomy-gate"), "exhausted")
})

// ── 热路径不再发请求（以前每次聊天都可能翻最多 6 页流水）────────────────

test("热路径读数只读缓存：没有缓存就不发请求（放行）", async () => {
  let network = 0
  const fetcher = async () => {
    network += 1
    return json(200, { code: "000000", data: { balance: 15000, dailyBalance: 5000, availableBalance: 20000 } })
  }
  const value = await readUsage({ session: "cold-session", dailyQuota: 5000 }, { fetcher, fast: true })
  assert.equal(value, undefined, "没有近期读数 ⇒ 放行，不因为读不到数就挡住好好的号")
  assert.equal(network, 0, "热路径一个请求都不许发")
})

test("热路径读数：卡片路径拉过一次之后，热路径零请求直接复用", async () => {
  let network = 0
  const fetcher = async (url) => {
    network += 1
    if (String(url).includes("/points/balance")) {
      return json(200, { code: "000000", data: { balance: 15000, dailyBalance: 5000, availableBalance: 20000 } })
    }
    return json(200, { code: "000000", data: { list: [], total: 0 } })
  }
  const session = "warm-session"
  await readUsage({ session, dailyQuota: 5000, dailyCycleDate: new Date().toISOString().slice(0, 10) }, { fetcher })
  const before = network
  const hot = await readUsage({ session, dailyQuota: 5000 }, { fetcher, fast: true })
  assert.equal(network, before, "热路径不许再发请求")
  assert.ok(hot && hot.windows.length > 0, "复用的是卡片那份读数")
})

// ── 拿不到响应：503 / 504（R8：不许落 502）────────────────────────────

test("连接层失败（fetch failed）→ 503 upstream_unavailable，不是 502", async () => {
  const fetcher = async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } })
  }
  const res = await call(fetcher)
  const body = await res.json()
  assert.equal(res.status, 503, "网络抖动是可重试的，宿主该退避/换号")
  assert.equal(body.error.code, "upstream_unavailable")
  assert.match(body.error.message, /ECONNRESET/, "带上 cause，排障才有据可依")
})

test("插件自己的超时 → 504 upstream_timeout", async () => {
  const fetcher = async () => {
    throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })
  }
  const res = await call(fetcher)
  assert.equal(res.status, 504)
  assert.equal((await res.json()).error.code, "upstream_timeout")
})

// ── 纯函数：分类与时间 ────────────────────────────────────────────────

test("classifyUpstream 的四档（钱 > 忙 > 裸 429 > 无）", () => {
  assert.equal(classifyUpstream(429, "模型服务当前繁忙，请稍候"), "busy")
  assert.equal(classifyUpstream(503, "The service is busy right now."), "busy")
  assert.equal(classifyUpstream(503, '{"error":{"type":"no_provider_error"}}'), "busy")
  assert.equal(classifyUpstream(400, "积分余额不足，请获取积分后再试"), "money")
  assert.equal(classifyUpstream(429, "Too many requests"), "rate")
  assert.equal(classifyUpstream(200, ""), "none")
  assert.equal(classifyUpstream(400, "内容太长了，请精简输入或开启新对话"), "none", "长度问题不归这四档")
})

test("busyDelayMs 不递减，且抖动上限 250ms", () => {
  // ⚠ 本文件把退避表压成了 5ms（见顶部），所以只断言「不递减」与抖动；
  //   默认表 700/1600/3200 的递增在真实配置下由 `resilience.mjs` 的常量保证。
  const a = busyDelayMs(0, { jitter: 0 })
  const b = busyDelayMs(1, { jitter: 0 })
  const c = busyDelayMs(2, { jitter: 0 })
  assert.ok(a > 0, "退避必须是正数")
  assert.ok(a <= b && b <= c, `退避不许递减：${a}/${b}/${c}`)
  assert.equal(busyDelayMs(0, { jitter: 1 }) - a, 250)
})

test("retryAfterMs 认秒数与 HTTP-date，认不出返回 undefined", () => {
  const withHeader = (value) => new Response(null, { headers: value === null ? {} : { "retry-after": value } })
  assert.equal(retryAfterMs(withHeader("12")), 12_000)
  assert.equal(retryAfterMs(withHeader(null)), undefined)
  assert.equal(retryAfterMs(withHeader("not-a-date")), undefined)
  const now = Date.parse("2026-12-01T00:00:00Z")
  assert.equal(retryAfterMs(withHeader("Tue, 01 Dec 2026 00:00:10 GMT"), now), 10_000)
})

test("secondsUntilReset 落在 60..25h 之间（到下一个东八区 00:05）", () => {
  const seconds = secondsUntilReset(Date.parse("2026-12-01T00:00:00+08:00"))
  assert.ok(seconds >= 60, "至少要给 1 分钟")
  assert.ok(seconds <= 25 * 3600, `不可能超过一天：${seconds}`)
  const nearMidnight = secondsUntilReset(Date.parse("2026-12-01T23:59:00+08:00"))
  assert.ok(nearMidnight >= 60 && nearMidnight <= 400, `临近重置时应当很短：${nearMidnight}`)
})
