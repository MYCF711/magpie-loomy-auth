// Loomy · 模型目录（静态兜底表 + 实测拉取）
//
// ⚠ 静态表里的数字**全部来自实测**（`GET /api/v1/models`，2026-10-26；
//   DeepSeek dated 条目复核于 2026-11-15；倍率与「哪些还在目录里」复核于 2026-11-20），
//   不是照抄文档，也不是「看起来差不多」：
//
//   ⚠ 2026-11-20 上游目录变化（实测）：Spark-X2.6 从「限时免费 x0.0」变成 **x2.5 收费**，
//     并且成了上游的默认模型（`is_default_model` / `is_default_small_model`）；
//     目录里不再列出 `spark-x` / `MiniMax-M3` / `Kimi-k2.6` / `qwen-3.8-max` / `mimo-v2.5`
//     —— 但它们**仍可调用**（同一天实测逐个 200），所以静态表继续保留，只在兜底时出现。
//     目录当前列出的对话模型只有 5 个：spark-x2.6 / DeepSeek 两条 / GLM-5.3-Flash /
//     qwen3.8-flash / auto（其中 DeepSeek 只保留 dated 一条，见下）。
//
//   id                      context  output   efforts                      reason   vision   tools
//   spark-x2.6              1048576  131072   none|low|medium|high|xhigh   ✓        ✗        ✓
//   spark-x                 1048576   65536   同上                         ✓        ✗        ✓
//   deepseek-v4-flash-1017  1048576  384000   同上                         ✓        ✓        ✓
//   MiniMax-M3              1048576  512000   同上                         ✓        ✓        ✓
//   Kimi-k2.6                262144   65536   同上                         ✓        ✓        ✓
//   qwen-3.8-max            1000000   65536   同上                         ✓        ✗        ✓
//   GLM-5.3-Flash           1048576  131072   同上                         ✓        ✓        ✓
//   qwen3.8-flash           1000000  131072   同上                         ✓        ✓        ✓
//   mimo-v2.5               1048576  131072   同上                         ✓        ✓        ✓
//   auto                          —       —   无 thinking_config           ✗        ✗        ✗
//
// ⚠ DeepSeek 的 id 是 **dated** 的 `deepseek-v4-flash-1017`，不是裸名。
//   2026-11-15 实测 `GET /api/v1/models` 同时下发两条 DeepSeek 对话条目（其余字段一致）：
//
//   id                       name                            created
//   DeepSeek-V4.1-Flash      DeepSeek V4.1 Flash(x2.0)       2026-09-14T09:49:05Z   ← 裸名/未固定 ID
//   deepseek-v4-flash-1017   DeepSeek V4.1 Flash 1017(x2.0)  2026-10-20T09:19:19Z   ← dated 固定版
//
//   两条的 context/output/视觉/工具/倍率完全一样（1,048,576 / 384,000 / ✓ / ✓ / x2.0），
//   差异在于 ID 是否带快照日期。**选 dated 的原因**：裸名不含快照日期，上游可以重新
//   指向其它快照，不适合用来承诺固定版本；dated ID 明确请求 1017，而本插件把 `api.id`
//   原样出站、不改写 `body.model`，因此静态与实时目录都只提供这一条 DeepSeek。
//
//   ⚠ **2026-12-01 上游变了**：`GET /api/v1/models` 不再下发 dated
//   `deepseek-v4-flash-1017`，只剩下裸名 `DeepSeek-V4.1-Flash`；此时再请求 dated，
//   上游**静默回退**到 `spark-x2.6`（实测 3 次，响应 `model` 全是 spark-x2.6）。
//   所以规则的适用条件收窄成「**两条都在**时才优先 dated」：
//   只剩裸名时就必须把裸名摆出来 —— 留着一个已经被上游移除、只会把请求送去星火的
//   入口，比「快照可能漂移」更糟。见 issue #25。
//
//   ⇒ 旧规则（两条都在时）：**未固定裸名可能落到旧快照，不作为选项**：静态表只留 dated，
//   `liveModels` 遍历实时目录时显式跳过裸名（实时目录仍在同时下发它，不挡掉菜单里
//   就会多出一个会漂移的选项）。`parseModels` 保持通用解析，不在此层过滤 ——
//   历史单测直接喂裸名行，仍按原样解析。
//
// ⚠ `context` 必须原样上报，不要「保守填小」：magpie 把它转给 agent 决定何时
//   压缩对话，而**路由组按组内最大算窗口** —— 一个填小的成员会把整组拉低。
//   本工作区踩过这个坑：插件声明 131072 而卡片里填 1M，同一模型两条路径报两个值。
//
// ⚠ 上游还下发 3 条 `type:"image"`（Hy-Image-3.5-preview / doubao-seedream-5-lite /
//   qwen-image-3.0-pro）。它们**不是对话模型**，列出来就是让用户选中一个必然
//   失败的东西 —— `parseModels` 按 `type === "chat"` 过滤掉了。
//
// 倍率从展示名尾部 `(x2.0)` / `（x0.8）` 拆出，作为 `rate` 上报。

import { _pure } from "./pure.mjs"
import { PROVIDER_NAME, NPM, INTEGRATION_BASE } from "./constants.mjs"
import { fetchModels } from "./api.mjs"

const { splitRateSuffix, isFreeModel, modelShape, parseModels } = _pure

const API_URL = `${INTEGRATION_BASE}/api/v1`

/**
 * 上游 DeepSeek 的**裸名（未固定 ID）**：不固定快照，同一个 id 随时可能被上游指到
 * 其它 dated 快照。**未固定裸名可能落到旧快照，不作为选项** ——
 * 静态表只收录 dated（见 `DEEPSEEK_DATED_ID`），`liveModels` 遍历实时目录时跳过它。
 */
const DEEPSEEK_ALIAS_ID = "DeepSeek-V4.1-Flash"

/**
 * 上游 DeepSeek 的**带日期快照 id**。快照写在名字里，是唯一能承诺「固定版本」的形态。
 *
 * ⚠ 这个 id **换过**，所以做成清单而不是单值：
 *   - 2026-10-20 起：`deepseek-v4-flash-1017`   （v4）
 *   - 2026-12-03 起：`deepseek-v4.1-flash-1017` （v4.1，随 2.0.0 一起换的）
 * 判断「上游有没有 dated 可选」要认整张清单，不能死认某一个历史 id ——
 * 否则上游换一次 id，插件就会误判成「只有裸名」，把新的固定版入口藏起来。
 */
const DEEPSEEK_DATED_IDS = ["deepseek-v4.1-flash-1017", "deepseek-v4-flash-1017"]

/** 当前优先承诺的那一条（清单里最新的）。 */
const DEEPSEEK_DATED_ID = DEEPSEEK_DATED_IDS[0]

/** 这个 id 是不是带日期的 DeepSeek 快照。 */
function isDatedDeepSeek(id) {
  const value = String(id ?? "").trim().toLowerCase()
  return value !== "" && DEEPSEEK_DATED_IDS.some((x) => x.toLowerCase() === value)
}

/** 实测快照：[id, 展示名, context, output, 有无视觉, 有无工具]，efforts 统一为上游那 5 档 */
/**
 * 静态兜底表 —— **只放上游确认还在的条目**（2026-12-03 目录实测）。
 *
 * ⚠ 这里少放一条的代价 = 未登录时菜单少一项；多放一条已下架的代价 =
 *   用户选中后请求 200 但模型被静默换掉。所以宁可少放。
 *
 * 已移除（上游 2.0.0 目录里没有，请求仍 200 但会被换成 spark-x2.6）：
 *   MiniMax-M3 · Kimi-k2.6 · qwen-3.8-max · mimo-v2.5 · spark-x
 * 没放视频条目（seedance-*）：上游把它们的 `type` 标成 chat，但输出模态只有 video，
 *   实测一律 404「该模型暂未开放」。
 */
const SNAPSHOT = [
  ["spark-x2.6", "Spark X2.6", 1_048_576, 131_072, false, true],
  [DEEPSEEK_DATED_ID, "DeepSeek V4.1 Flash 1017", 1_048_576, 384_000, true, true],
  ["Hy4-Flash", "Hy4 Flash", 1_000_000, 64_000, true, true],
  ["GLM-5.3-Flash", "GLM 5.3 Flash", 1_048_576, 131_072, true, true],
  ["qwen3.8-flash", "qwen 3.8 flash", 1_000_000, 131_072, true, true],
]

const EFFORTS = ["none", "low", "medium", "high", "xhigh"]

/**
 * 实测倍率（取自上游展示名尾部；2026-10-26 首测，2026-11-20 复核）。
 *
 * ⚠ 这个表**只用于静态兜底**；活目录走 `parseModels`，倍率从上游直接解析。
 *
 * ⚠ **2026-11-20 起 Spark-X2.6 不再免费**：展示名从 `(限时免费)(x0.0)` 变成 `(x2.5)`，
 *   而且它成了上游的默认模型。这里必须跟着改 —— 静态表若还标 `free: true`，
 *   magpie 的 Free-first 路由会把它当成零成本优先派发，用户以为免费却在烧积分。
 *   现在只有 `spark-x` 仍是 `x0.0`。
 */
const RATE_HINT = {
  "spark-x2.6": "(x2.5)",
  [DEEPSEEK_DATED_ID]: "(x2.0)",
  "GLM-5.3-Flash": "(x0.8)",
  "qwen3.8-flash": "(x0.8)",
}

/** 静态兜底表：未登录 / 目录拉取失败时用。**必须有内容**，否则卡片显示 "0 models"。 */
export function staticModels() {
  const out = {}
  for (const [id, name, context, output, vision, toolCall] of SNAPSHOT) {
    out[id] = modelShape(
      {
        id,
        name,
        context,
        output,
        reasoning: true,
        toolCall,
        images: vision,
        video: false,
        efforts: EFFORTS,
        defaultEffort: "low",
        // 上游把倍率写在展示名尾部，静态表里补回来 —— `free` 的判据要用它
        // （`x0.0` = 不扣分 = 免费；`auto` 没有倍率，因此不是免费）
        rate: splitRateSuffix(RATE_HINT[id] ?? "")[1],
        free: isFreeModel(name, splitRateSuffix(RATE_HINT[id] ?? "")[1]),
      },
      { api: { url: API_URL, npm: NPM } },
    )
  }
  // `auto` 上游没有 thinking_config（不声明 reasoning），上下文也不下发 —— 按 0 报，
  // 让 magpie 用组内默认；不猜一个数出来。
  out.auto = modelShape(
    { id: "auto", name: "自动 · 均衡", context: undefined, output: undefined, reasoning: false, toolCall: false, images: false, video: false, efforts: [] },
    { api: { url: API_URL, npm: NPM } },
  )
  return out
}

/**
 * 每账号拉一次真实目录；任何失败都**原样退回**传入的 provider.models
 * （不要标 `magpie.fellBack`：局部成功时标了 magpie 会整份丢弃）。
 */
export async function liveModels(session, fallback, fetcher = fetch) {
  const rows = await fetchModels(session, fetcher)
  if (!rows.length) return fallback
  // 两条 DeepSeek 条目**同时存在**时才优先 dated；只剩裸名时裸名就是唯一可用入口。
  // ⚠ 2026-12-03 起上游又下发了 dated，但 id 换成了 `deepseek-v4.1-flash-1017`
  //   （v4.1，不是旧的 v4）。所以这里按「有没有任一带日期的 DeepSeek」判断，
  //   而不是死认某一个历史 id —— 见 `DEEPSEEK_DATED_IDS`。
  const hasDated = rows.some((row) => isDatedDeepSeek(row?.id))
  const out = {}
  for (const row of rows) {
    // 两条都在：dated 固定快照，裸名可能漂移，跳过裸名。
    // 只剩裸名（2026-12-01 起的上游）：收下它，否则菜单里只剩下一个已被移除、
    // 选中就会被上游静默回退到 spark-x2.6 的 dated id。
    if (hasDated && row.id === DEEPSEEK_ALIAS_ID) continue
    const base = fallback[row.id]
    out[row.id] = modelShape(row, {
      api: { url: API_URL, npm: NPM },
      ...(base ? { limit: base.limit, capabilities: base.capabilities } : {}),
    })
  }
  // 活目录拉成功时**只**补 `auto` 这一条，其它静态条目一律以上游为准。
  //
  // 为什么不再全量补回（2026-12-03 实测）：上游 2.0.0 删掉了 MiniMax-M3 /
  // Kimi-k2.6 / qwen-3.8-max / mimo-v2.5 / spark-x，但请求这些 id 仍然 **200**，
  // 只是 `model` 被静默换成 `spark-x2.6` —— 也就是「菜单里有、能选、也在回话，
  // 但不是你要的那个模型」。把它补回菜单 = 主动提供一个假选项，比菜单偶尔少一项糟得多。
  //
  // `auto` 是唯一例外：它是语义别名而不是具体模型，上游偶发不下发，
  // 而补回它没有任何「选了 A 得到 B」的风险。
  const alwaysKeep = "auto"
  if (!out[alwaysKeep] && fallback[alwaysKeep]) out[alwaysKeep] = fallback[alwaysKeep]
  return out
}

export { parseModels, splitRateSuffix }
export const CATALOG_URL = API_URL
export const PROVIDER_LABEL = PROVIDER_NAME
