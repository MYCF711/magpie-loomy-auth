// Loomy · 网络层
//
// 两条通道（实测 2026-10-26）：
//   业务/积分/目录  INTEGRATION_BASE   鉴权 = token 双头（session 即 token）
//   账号/短信       XFYUN_ACCOUNT_BASE 鉴权 = HMAC-SHA1 签名（客户端公开常量）
//
// 延迟实测（同账号各 3 次）：/points/balance 61~233ms，/points/records 50~78ms。
// ⇒ 热路径只用一次请求；quota 从凭据里取，不为它多发一次。

import { _pure } from "./pure.mjs"
import { secrets, traceId } from "./crypto.mjs"
import {
  APP_ID,
  AUTH_ERROR_CODES,
  CLIENT_DEVICE_ID,
  CLIENT_MODEL_ID,
  CLIENT_UA,
  CLIENT_VERSION,
  ERROR_CODES,
  INTEGRATION_BASE,
  LEDGER_MAX_PAGES,
  LEDGER_PAGE_SIZE,
  REQUEST_TIMEOUT_MS,
  XFYUN_ACCOUNT_BASE,
} from "./constants.mjs"

const {
  businessCode,
  dailyConsumedByCycle,
  ensureSuccess,
  isAuthErrorCode,
  looksLikeInsufficientPoints,
  normalizeCode,
  normalizePhone,
  parseModels,
  signedHeaders,
} = _pure

// ════════════════════════════════════════════════════════════════════
// 集成网关（token 双头）
// ════════════════════════════════════════════════════════════════════

function integrationHeaders(session) {
  // 实测：两个头都要，只给 Authorization 上游回鉴权失败
  // UA 恒为官方客户端 UA（CLIENT_UA 是全插件唯一常量）；不写就是 fetch 的默认 `node`，
  // 那是「第三方客户端」的信号头之一。
  return { token: session, Authorization: `Bearer ${session}`, "user-agent": CLIENT_UA }
}

/**
 * 一次业务请求。
 *
 * ⚠ 上游有部分错误是 **HTTP 200 + 信封 `{code:"100002"}`**，
 *   所以「状态码 ok」不等于「成功」—— 一律交给 ensureSuccess 判业务码。
 */
export async function tokenRequest(method, pathAndQuery, session, body, what, fetcher = fetch) {
  const headers = { ...integrationHeaders(assertSession(session)), Accept: "application/json" }
  let payload
  if (body !== undefined) headers["Content-Type"] = "application/json"
  if (body !== undefined) payload = JSON.stringify(body)

  let res
  try {
    res = await fetcher(`${INTEGRATION_BASE}${pathAndQuery}`, {
      method,
      headers,
      ...(payload === undefined ? {} : { body: payload }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw networkError(what, error)
  }

  const json = await readJson(res)
  if (!res.ok) {
    const message = json === null ? "" : businessMessage(json)
    if (json !== null && isAuthErrorCode(businessCode(json))) throw signInExpired(message || `${what}：登录已失效`)
    throw httpError(res.status, `${what}返回 HTTP ${res.status}${message ? `：${message}` : ""}`)
  }
  if (json === null) throw httpError(502, `${what}失败：响应不是 JSON`)
  ensureSuccess(json, what)
  return unwrap(json)
}

/** 信封形状在两版接口里出现过两种：`data` 与 `data.data`。都认。 */
function unwrap(json) {
  return json?.data?.data ?? json?.data ?? {}
}

function businessMessage(json) {
  const t = json?.desc ?? json?.message ?? json?.msg
  return typeof t === "string" ? t.trim() : ""
}

function assertSession(session) {
  const s = typeof session === "string" ? session.trim() : ""
  if (!s) throw signInExpired("Loomy 账号缺少 session，请重新登录")
  return s
}

function signInExpired(message) {
  return Object.assign(new Error(message), { signIn: "expired", status: 401 })
}

function httpError(status, message, code) {
  const error = Object.assign(new Error(message), { status })
  if (code) error.code = code
  return error
}

/**
 * 请求**没拿到响应**时的状态码（ERROR-CODES.md §2 的判据）。
 *
 * ⚠ 这两种都不许落 502：502 表示「上游给了明确的错误体（业务错误）」，宿主读到它
 *   就既不退避也不换号，直接把这个错误摔给用户 —— 而连接层失败是「上游那边的事，
 *   重试有意义」。判据（R8）：超时一律 503/504。
 *
 *   超时（AbortSignal.timeout / 20 秒没响应）→ 504 `upstream_timeout`：宿主退避或换号；
 *   其它（断连 / 拒连 / DNS）        → 503 `upstream_unavailable`：暂时不可用，同样可重试。
 */
function networkError(what, error) {
  const detail = String(error?.message ?? error)
  const timedOut =
    error?.name === "TimeoutError" || error?.name === "AbortError" || error?.code === "ABORT_ERR"
  return timedOut
    ? httpError(
        504,
        `${what}超时：${REQUEST_TIMEOUT_MS / 1000} 秒内没有响应（${detail}）`,
        ERROR_CODES.upstreamTimeout,
      )
    : httpError(503, `${what}连不上上游（${detail}）`, ERROR_CODES.upstreamUnavailable)
}

async function readJson(res) {
  try {
    return await res.json()
  } catch {
    return null
  }
}

// ════════════════════════════════════════════════════════════════════
// 余额与额度
// ════════════════════════════════════════════════════════════════════

/**
 * 只读余额（**首选端点**）。
 *
 * `/api/v1/points/balance` 实测只回三个数字，载荷最小 —— 市场现有三家都在用
 * 带 `list` 的 `/points/records`，白拉一页流水。
 *
 * 注意它**不回 dailyQuota**（实测），所以占比还得靠凭据里的 quota 或流水推导。
 */
export async function fetchBalances(session, fetcher = fetch) {
  const data = await tokenRequest("GET", "/api/v1/points/balance", session, undefined, "积分查询", fetcher)
  const permanent = readNum(data.balance)
  // balance 是核心字段：读不到说明形状变了，**不编造成 0**
  if (permanent === undefined) return null
  const daily = readNum(data.dailyBalance) ?? 0
  const total = readNum(data.availableBalance) ?? permanent + daily
  return { permanent, daily, total }
}

/** 当前团队由服务端的账号上下文决定，不能从个人钱包或 isInternal 猜。 */
export async function fetchTeamIdentity(session, fetcher = fetch) {
  const data = await fetchTeamContext(session, fetcher)
  const id = typeof data.currentTeamId === "string" ? data.currentTeamId.trim() : ""
  if (!id) return null
  const team = Array.isArray(data.teams) ? data.teams.find((row) => row?.teamId === id) : undefined
  return { id, name: typeof team?.name === "string" ? team.name.trim() : "" }
}

/** 成员资格与当前身份分开读取；个人模式下仍可有已加入的团队。 */
export async function fetchTeamContext(session, fetcher = fetch) {
  return tokenRequest("GET", "/api/v1/user/identity", session, undefined, "团队身份查询", fetcher)
}

/** 团队共享余额与当前成员的每日额度；只读，不切换团队。 */
export async function fetchTeamBalances(session, fetcher = fetch) {
  return tokenRequest("GET", "/api/v1/team-points/balance", session, undefined, "团队积分查询", fetcher)
}

/** 只用于用户选择身份时；空 teamId 切个人，非空选择已加入的团队。 */
export async function setCurrentTeam(session, teamId, fetcher = fetch) {
  return tokenRequest("POST", "/api/v1/user/current-team", session, teamId ? { teamId } : {}, "切换积分身份", fetcher)
}

/**
 * 从流水推今天的 daily 消耗（降级路径，只在凭据里没有当天 quota 时用）。
 *
 * 翻页而非取一页：耗尽的号可能一天就烧掉几十上百条，只看第一页会把
 * 消耗**算少**，于是把已空的号误报成「还剩很多」—— 那是往反方向错。
 * 上限 LEDGER_MAX_PAGES 页；翻不满就如实标 partial 并放弃推导（宁缺毋谎）。
 */
export async function fetchDailyLedger(session, cycleDate, fetcher = fetch) {
  const dateOf = (r) => (typeof r?.dailyCycleDate === "string" ? r.dailyCycleDate.trim() : "")
  // 只有 debit + daily 的扣分行才算「今天的消耗」，credit / permanent 行不参与停页判据。
  const isDailyDebit = (r) => r?.direction === "debit" && r?.consumeSource === "daily"
  let rows = []
  let total = 0
  let complete = false
  for (let page = 1; page <= LEDGER_MAX_PAGES; page++) {
    const data = await tokenRequest(
      "GET",
      `/api/v1/points/records?pageNo=${page}&pageSize=${LEDGER_PAGE_SIZE}&recordType=all`,
      session,
      undefined,
      "积分流水查询",
      fetcher,
    )
    const list = Array.isArray(data?.list) ? data.list : []
    rows = rows.concat(list)
    total = readNum(data?.total) ?? rows.length
    if (rows.length >= total || list.length === 0) {
      complete = true
      break
    }
    // 流水按时间倒序返回，所以「本页出现早于本业务日的 daily 扣分」就等于今天的分已经收全。
    // 不加这一条，4387 条流水的账号要翻 88 页才 complete，而这里最多 6 页 —— 永远 partial，
    // 推导永远不发生，卡片就永远写「今日上限未知」（上限因此既不给占比、也让 cap 闸门拒号）。
    //
    // ⚠ 但「本页没有今天的行」≠「今天没花分」：旧快照、或跨日时厂商还没滚业务日时，
    //   首页可能整页都是昨天的行。那种情况直接收尾就会把「未知」写成「今日消耗 0」，
    //   上限于是被当成当前余额、amount 归零，还会被写回凭据固化一整天。
    //   所以日期规则收尾必须两边同时成立：
    //     (a) 已累积的 rows 里真的出现过本业务日的 daily 扣分（证明确实看到了今天）；
    //     (b) 本页确实出现了早于本业务日的 daily 扣分（倒序证据，证明今天已收全）。
    //   credit / permanent 行不参与这两个判据 —— 它们既不算今日消耗，也不能替今天作证。
    const sawToday = rows.some((r) => isDailyDebit(r) && dateOf(r) === cycleDate)
    const sawOlder = list.some((r) => isDailyDebit(r) && dateOf(r) !== "" && dateOf(r) < cycleDate)
    if (sawToday && sawOlder) {
      complete = true
      break
    }
    // ── 「今天一分都没花」的提前收尾（issue #31）────────────────────────
    //
    // 上面的收尾判据要求「见过今天的 daily 扣分 + 见过更早的 daily 扣分」。
    // 可一个**今天还没被用过**的号永远不会有今天的行 → sawToday 恒为 false →
    // 判据永不成立 → 只能翻到 LEDGER_MAX_PAGES。流水多的号（实测 13442 条，
    // 6 页只覆盖 300 条）翻不完 → partial → 上限未知 → 额度行没有 limit/占比
    // → 临期页把它归进「无到期」。
    //
    // 于是闭环：不用就推不出上限 → 不进临期表 → 更不会去用。业务日一滚，
    // 所有还没被用过的号（也就是每天早上的全部号）都沉底。
    //
    // 只在**首页**下这个结论：流水按时间倒序，首页里最新的一条 daily 扣分
    // 早于本业务日 ⇒ 今天确实还没有任何 daily 扣分 ⇒ consumed = 0。
    //
    // 三条自我限制，缺一不可：
    //   (a) 只认 page 1 —— 后续页是更早的历史，从它下结论没有「最新」的依据；
    //   (b) 首页必须**存在** daily 扣分行 —— 全是 credit / permanent 时不下结论
    //       （那些行不能证明「今天没花过分」），照旧翻页；
    //   (c) 结论打 `emptyDay` 标记，调用方据此标 `derived-empty` 并**不写回凭据**
    //       —— 首页万一是不含今天的旧快照，这个上限可能偏低（那时 pools.daily
    //       已经是实时余额，推出来偏保守：号显得更空，不会显得更满），
    //       错也只错这一次读数，不会在凭据里固化一整天。
    if (page === 1 && !sawToday) {
      const newestDaily = list.find((r) => isDailyDebit(r) && dateOf(r) !== "")
      if (newestDaily && dateOf(newestDaily) < cycleDate) {
        return {
          partial: false,
          consumed: 0,
          latestCycle: dateOf(newestDaily),
          today: false,
          emptyDay: true,
        }
      }
    }
  }
  if (!complete) return { partial: true, consumed: 0, latestCycle: undefined }

  const consumed = dailyConsumedByCycle(rows, cycleDate)
  // 本业务日一条 daily 都没有：可能今天还没用过（消耗 0），也可能厂商改了字段。
  // 用「流水里出现过的最新业务日」区分这两件事。
  const cycles = new Set()
  for (const r of rows) {
    if (r?.consumeSource === "daily" && typeof r.dailyCycleDate === "string" && r.dailyCycleDate.trim()) {
      cycles.add(r.dailyCycleDate.trim())
    }
  }
  const latestCycle = cycles.size ? [...cycles].sort().at(-1) : undefined
  return { partial: false, consumed, latestCycle, today: latestCycle === cycleDate }
}

// ════════════════════════════════════════════════════════════════════
// 签到（写端点，幂等）
// ════════════════════════════════════════════════════════════════════

/**
 * 触发每日额度刷新。
 *
 * ⚠ `dailyQuota` / `dailyConsumed` / `dailyCycleDate` **只有这个响应里有**，
 *   而它是写端点 —— 所以「打开面板」绝不能调它（会悄悄签到），
 *   只有 magpie 的 checkin 钩子与登录成功后的那一次可以。
 * ⚠ 幂等判据是 `alreadyProcessed`，重复调用同样回 HTTP 200。
 */
export async function claimDailyQuota(session, options = {}) {
  const { fetcher = fetch, inviteCode, deviceId } = options
  // ⚠ 首次登录初始化接受 `{inviteCode, deviceId}`：新账号在这一刻就能把邀请码
  //   带上去（客户端 completeFirstLogin 同款）。老账号传了也无害 —— 服务端
  //   只在首次初始化记录，重复调用不覆盖。
  const body = {}
  if (inviteCode) body.inviteCode = String(inviteCode).trim()
  if (body.inviteCode && deviceId) body.deviceId = String(deviceId)
  try {
    const data = await tokenRequest("POST", "/api/v1/points/first-login", session, body, "每日签到", fetcher)
    // ⚠ 2026-12-04 起上游可能回「要求人机验证」而不是直接发额度。
    //   官方 2.0.0 的形状（`src/adapters/protection/reward-protection.js`）：
    //     { rewardProtection: { rewardGranted, rewardVerification: { verificationId, captchaId, expiresAt } } }
    //   也可能是 HTTP 200 + 同名字段，或 FREE_REWARD_VERIFICATION_REQUIRED 错误码。
    //
    //   以前这里会把它当成普通响应吃掉 —— `alreadyProcessed` 为假、`dailyQuota` 缺失，
    //   于是返回 ok:true 却什么都没发，用户以为签到了其实没有（静默失败）。
    //   现在如实上报，交给 `checkinOutcome` 映射成契约里的 `captcha`。
    const verification =
      data?.rewardProtection?.rewardVerification ??
      data?.rewardVerification ??
      (data?.code === "FREE_REWARD_VERIFICATION_REQUIRED" ? data : undefined)
    if (verification) {
      // 不伪造、不代答：只把「需要人完成验证」这件事说清楚。
      return {
        ok: true,
        needsVerification: true,
        alreadyProcessed: data?.alreadyProcessed === true,
        dailyQuota: readNum(data?.dailyQuota),
        dailyBalance: readNum(data?.dailyBalance),
        dailyCycleDate: typeof data?.dailyCycleDate === "string" ? data.dailyCycleDate.trim() : undefined,
      }
    }
    return {
      ok: true,
      alreadyProcessed: data?.alreadyProcessed === true,
      dailyQuota: readNum(data?.dailyQuota),
      dailyBalance: readNum(data?.dailyBalance),
      dailyConsumed: readNum(data?.dailyConsumed),
      dailyCycleDate: typeof data?.dailyCycleDate === "string" ? data.dailyCycleDate.trim() : undefined,
    }
  } catch (error) {
    // 有的实现把验证要求做成错误码而不是 200 响应体
    const code = String(error?.code ?? error?.body?.code ?? "")
    if (code === "FREE_REWARD_VERIFICATION_REQUIRED") {
      return { ok: true, needsVerification: true, alreadyProcessed: false }
    }
    return { ok: false, message: String(error?.message ?? error).slice(0, 300) }
  }
}

// ════════════════════════════════════════════════════════════════════
// 模型目录
// ════════════════════════════════════════════════════════════════════

export async function fetchModels(session, fetcher = fetch) {
  const json = await rawGet(`${INTEGRATION_BASE}/api/v1/models`, integrationHeaders(assertSession(session)), fetcher)
  if (json === null || !json.ok) throw httpError(502, `模型目录查询失败${json?.message ? `：${json.message}` : ""}`)
  const models = parseModels(json.body)
  if (!models.length) throw httpError(502, "Loomy 模型目录为空或格式不认识")
  return models
}

function readNum(value) {
  const n = typeof value === "string" ? Number(value.trim()) : Number(value)
  return Number.isFinite(n) ? n : undefined
}

function readNum2(value, fallback) {
  const n = readNum(value)
  return n === undefined ? fallback : n
}

// ════════════════════════════════════════════════════════════════════
// 账号接口（签名 POST）
// ════════════════════════════════════════════════════════════════════

function clientBase() {
  return {
    appid: APP_ID,
    modelid: CLIENT_MODEL_ID,
    version: CLIENT_VERSION,
    devid: CLIENT_DEVICE_ID,
    ua: CLIENT_UA,
    traceid: traceId(),
  }
}

export async function signedPost(path, param, what, fetcher = fetch) {
  const body = JSON.stringify({ base: clientBase(), param })
  const headers = {
    ...signedHeaders("POST", path, body, secrets),
    "Content-Type": "application/json",
    // 签名只覆盖 method/path/digest/content-type/date/nonce，UA 不在签名内；
    // 但出站请求仍必须带官方客户端 UA（见 constants.mjs 的 CLIENT_UA）。
    "user-agent": CLIENT_UA,
  }
  let res
  try {
    res = await fetcher(`${XFYUN_ACCOUNT_BASE}${path}`, { method: "POST", headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  } catch (error) {
    throw networkError(what, error)
  }
  const json = await readJson(res)
  if (!res.ok) throw httpError(res.status, `${what}返回 HTTP ${res.status}`)
  ensureSuccess(json ?? {}, what)
  return json ?? {}
}

/** 发送短信验证码。回 msgid 供 checkCode 用。 */
export async function sendSmsCode(phone, fetcher = fetch) {
  const payload = await signedPost("/login/phone/sendMsgCode", { ccode: "86", phone: normalizePhone(phone), expire: 300 }, "发送验证码", fetcher)
  const msgid = pickMsgid(payload)
  if (!msgid) throw httpError(502, "验证码已发出但上游没有返回 msgid")
  return msgid
}

/** 验证码换 session。Loomy **没有续期接口**，这个 session 就是 14 天的全部。 */
export async function loginBySmsCode(phone, code, msgid, fetcher = fetch) {
  const payload = await signedPost(
    "/login/phone/checkCode",
    { ccode: "86", phone: normalizePhone(phone), mcode: normalizeCode(code), msgid, expire: 14 * 24 * 3600 },
    "登录",
    fetcher,
  )
  const data = payload?.data ?? {}
  const session = typeof data.session === "string" ? data.session.trim() : ""
  const userid = typeof data.userid === "string" ? data.userid.trim() : ""
  if (!session) throw httpError(502, "登录成功但上游没有返回 session")
  return { session, userid }
}

function pickMsgid(payload) {
  for (const v of [payload?.data?.msgid, payload?.data?.msgId, payload?.data?.data?.msgid, payload?.data?.data?.msgId]) {
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return ""
}

async function rawGet(url, headers, fetcher) {
  try {
    const res = await fetcher(url, { method: "GET", headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    const body = await res.json().catch(() => null)
    return { ok: res.ok, status: res.status, body }
  } catch {
    return null
  }
}

export { looksLikeInsufficientPoints, AUTH_ERROR_CODES, readNum2 as readNumOr }

// ════════════════════════════════════════════════════════════════════
// 新手任务（onboarding）
// ════════════════════════════════════════════════════════════════════

/**
 * 读新手任务状态（**只读**）。
 *
 * `GET /api/v1/onboarding/tasks` 实测回 `{tasks:{key:bool}, earned, total}`。
 * ⚠ 不要在 usage 的热路径上调它（另一个端点 + 会频繁刷新）。
 */
export async function fetchOnboarding(session, fetcher = fetch) {
  const data = await tokenRequest("GET", "/api/v1/onboarding/tasks", session, undefined, "新手任务查询", fetcher)
  return {
    tasks: _pure.normalizeTasks(data?.tasks),
    earned: readNum(data?.earned) ?? _pure.earnedPoints(_pure.normalizeTasks(data?.tasks)),
    total: readNum(data?.total),
  }
}

/**
 * 领取一个任务（**幂等写**）。
 *
 * 判据是响应体的 `alreadyCompleted`（重复领取同样回 200）。
 * 返回 `{ ok, alreadyCompleted, balance }`，不抛错 —— 批量领取不该因一项失败中断。
 */
export async function completeTask(session, key, fetcher = fetch) {
  try {
    const data = await tokenRequest(
      "POST",
      "/api/v1/onboarding/tasks/complete",
      session,
      { key },
      "新手任务领取",
      fetcher,
    )
    return {
      ok: true,
      alreadyCompleted: data?.alreadyCompleted === true,
      balance: readNum(data?.balance),
    }
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error).slice(0, 200) }
  }
}

/**
 * 一次性领完所有未完成的任务。
 *
 * ⚠ 按**分值从高到低**领：万一中途失败，领到的是大的那几项。
 * ⚠ 每项之间不并发：上游对同一账号的并发不友好（对话通道实测会 403），
 *   串行虽然慢一点，但不会把号打成风控。
 */
export async function claimAllTasks(session, tasks, fetcher = fetch) {
  const pending = _pure.pendingTasks(tasks ?? {})
  const claimed = []
  const failed = []
  for (const item of pending) {
    const r = await completeTask(session, item.key, fetcher)
    if (r.ok) claimed.push({ ...item, alreadyCompleted: r.alreadyCompleted })
    else failed.push({ ...item, message: r.message })
  }
  return { claimed, failed }
}

// ════════════════════════════════════════════════════════════════════
// 邀请码（referral）
// ════════════════════════════════════════════════════════════════════
//
// 实测（2026-10-26，两个真实账号）：
//   GET  /api/v1/invitation-codes   → {list:[{inviteCode,usedCount,maxUses,status}]}
//     138****8000 → E4DPT6（上限 1000，已用 0）
//     138****8000 → FDW3CU（上限 1000，已用 0）
//   GET  /api/v1/points/activation  → {activated:false}
//   POST /api/v1/points/activation  → 绑定别人的邀请码（**每个账号只能一次**）
//
// 客户端自己的文案（asar 里 `gde()` 的常量 `nb = 5e3`）：
//   「分享有礼 — 邀请好友双方各获取 5000 积分」
//   ⚠ 是 **5000**，别和「新手任务里 share_soul 的 2000」搞混 —— 两个不同的奖励。
//
// 还有一个更省事的路子：`POST /api/v1/points/first-login` **本身接受
// `{inviteCode, deviceId}`**（见客户端 `completeFirstLogin`）。也就是说新账号
// 在**首次登录初始化**那一刻就能把邀请码带上去，不用事后再绑定一次。
// 我们的 `claimDailyQuota` 调的正是这个端点，所以给它加一个可选参数即可。

/** 查自己的邀请码（只读）。多个码时优先 `status === "active"`。 */
export async function fetchInviteCodes(session, fetcher = fetch) {
  const data = await tokenRequest("GET", "/api/v1/invitation-codes", session, undefined, "邀请码查询", fetcher)
  const list = Array.isArray(data?.list) ? data.list : []
  return list
    .map((x) => ({
      code: typeof x?.inviteCode === "string" ? x.inviteCode.trim() : "",
      usedCount: readNum(x?.usedCount) ?? 0,
      maxUses: readNum(x?.maxUses) ?? 0,
      status: typeof x?.status === "string" ? x.status.trim() : "",
    }))
    .filter((x) => x.code)
}

/** 本账号是否已经用过邀请码（只读）。**用过就不能再用**（客户端文案：兑换一次）。 */
export async function fetchActivation(session, fetcher = fetch) {
  const data = await tokenRequest("GET", "/api/v1/points/activation", session, undefined, "邀请状态查询", fetcher)
  return { activated: data?.activated === true }
}

/**
 * 绑定别人的邀请码（**一次性写**）。
 *
 * 返回 `{ ok, activated, alreadyActivated, message }`，不抛错 ——
 * 失败不该让调用方（登录流程）整个挂掉。
 */
export async function bindInviteCode(session, inviteCode, deviceId, fetcher = fetch) {
  const code = String(inviteCode ?? "").trim()
  if (!code) return { ok: false, message: "缺少邀请码" }
  const body = { inviteCode: code }
  if (deviceId) body.deviceId = String(deviceId)
  try {
    const data = await tokenRequest("POST", "/api/v1/points/activation", session, body, "邀请码绑定", fetcher)
    return {
      ok: true,
      activated: data?.activated === true,
      alreadyActivated: data?.alreadyActivated === true,
    }
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error).slice(0, 200) }
  }
}
