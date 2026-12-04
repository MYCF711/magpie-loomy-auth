# 更新记录

> 每个版本一节，**一条一行**，说用户能感知的变化。
> 格式与发布流程见 [magpie-plugin-scaffold](https://github.com/MYCF711/magpie-plugin-scaffold) 的 [UPDATING.md](https://github.com/MYCF711/magpie-plugin-scaffold/blob/main/UPDATING.md)。

## 0.1.40 — 2026-12-04

修 issue #31：今日池零消耗时上限永远推不出来，额度行没有 `resetsAt`、不进临期表。

- **`resetsAt` 改为无条件给**（`src/pure.mjs` 的 `windowsOf`）：重置时刻是北京次日 00:05，
  与「上限知不知道」无关。以前只在 `quota.cycleDate` 存在时才给，而上限推不出来时它是
  `undefined`，于是三条分支里有两条整行没有 `resetsAt` —— 临期页把它归进「无到期」。
- **首页零消耗提前收尾**（`src/api.mjs` 的 `fetchDailyLedger`）：收尾判据要求「见过今天的
  daily 行 + 见过更早的」，可今天没用过的号永远等不到今天的行，判据永不成立 → 翻满 6 页
  → `partial` → 上限未知。现在首页里最新一条 daily 扣分早于本业务日 ⇒ `consumed=0`。
- **标记 `emptyDay` / `derived-empty`**（`src/api.mjs` / `src/pure.mjs` / `src/usage.mjs`）：
  这个上限靠的是「首页快照」，所以**不写回凭据**（`quotaToRemember` 跳过）。推低了只影响
  一次读数（而且方向保守：用实时 `pools.daily` 算，号显得更空而不是更满），不会固化一整天。
- 顺带：零消耗的号从「翻满 6 页」变成「1 页」，少 5 次请求。

真机验证（三个今日未使用的号）：`limit=5000`、`used=0`、`resetsAt=2026-12-04T16:05:00Z`
全部出现，修复前这三项都没有。

## 0.1.39 — 2026-12-04

- **签到不再静默失败**：上游 2026-12-04 起对发积分的端点加了极验人机验证
  （`rewardProtection.rewardVerification` / `FREE_REWARD_VERIFICATION_REQUIRED`）。
  以前插件会把它当普通响应吃掉，返回「已刷新」但实际没发额度；现在识别出来并
  映射成契约里的 `captcha`，提示到官方客户端完成一次签到。
- 不绕过验证：`pass_token` 是极验私钥签的、`verificationId` 一次性，
  伪造不了；能做到的只有打码平台/人工，收益（每天几分）不抵账号风险。

## 0.1.38 — 2026-12-03

跟随 Loomy 2.0.0（2026-12-03 发布）的目录变化：

- **视频模型不再混进对话目录**：上游把 `seedance-*` 的 `type` 标成了 `chat`，但输出模态只有
  `["video"]`，实测一律 `404 该模型暂未开放`。改为按 `capabilities.output_modalities` 判断
  （`type` 是上游自己标错过的字段）。
- **已下架模型不再被补回菜单**：上游删掉 MiniMax-M3 / Kimi-k2.6 / qwen-3.8-max / mimo-v2.5 /
  spark-x 时不报错 —— 请求这些 id 仍 200，但 `model` 被静默换成 `spark-x2.6`。活目录拉成功时
  只补 `auto` 一条，其余以上游当轮下发为准。
- **dated 判定改成清单**：上游把 DeepSeek 的 dated id 从 `deepseek-v4-flash-1017` 换成了
  `deepseek-v4.1-flash-1017`，死认旧 id 会误判成「只有裸名」而藏掉固定版入口。
- 静态兜底表按当前上游实况重写（新增 `Hy4-Flash`，移除 5 个已下架模型与 3 个视频模型）。

## 0.1.37 — 2026-12-01

- 粘贴 session 的登录补上 OAuth 回调（宿主不再报 `sign-in gave nothing to finish it with`）—— 感谢 @zqr10159 的 #23。
- 发图时用途头改发 `kb.vision`（官方客户端识图走的就是它），纯文本请求仍 `chat.message`（#22）。
- 上游 2026-12-01 移除了 dated `deepseek-v4-flash-1017`：规则改为「两条都在时优先 dated，只剩裸名就展示裸名」，不再从静态表补回已被移除的 id（#25）。

## 0.1.36 — 2026-11-23

**并入「脱离客户端」这条线的能力：安全加固 + 提示词剥离 + 会话亲和**

- 登录只剩两条**纯网络**路径（短信 / 粘贴 session）：删除 `src/desktop.mjs`，不再读本机其它应用的文件，也不再扫本机登录态做邀请候选。
- 新增 `src/hardening.mjs`：凭据脱敏（session / Bearer / JWT / 手机号）、上游主机白名单（`loomyad.xunfei.cn` / `account.xfinfr.com`，仅 https 且拒绝重定向）。
- 新增 `src/prompt.mjs`：本插件不注入任何 system；若请求里出现官方那整段灵魂提示词，发送前剥掉（快路径只多一次子串查找）。
- 新增 `src/invite-store.mjs`：自动邀请改用插件自己的码库（只存邀请码 + 状态 + 归属指纹，不存 session），并内置兜底码；`LOOMY_INVITE_CODE` 可覆盖。
- 追踪头补上官方 opencode 路径必带的 `x-session-affinity`（会话稳定，影响后端粘滞与前缀缓存）。
- `docs/internals.md` 增补：Loomy 客户端内核是 opencode 1.14.22（抓包取证）、两条聊天路径的头差异、以及「慢在首字排队、不在吐字」的实测口径更正。

## 0.1.35 — 2026-11-23

- 首次读取到团队身份时只记录、不再下发切换：此前宿主还没声明这个开关时读到的「关」会被当成用户意图，把本来在团队里的账号静默切到个人。

## 0.1.34 — 2026-11-23

- 切回个人时明确更新账号身份徽标，避免保留此前的团队名称。

## 0.1.33 — 2026-11-23

- 将个人 / 团队选择移到账号卡片内，与账号信息显示在一起。

## 0.1.32 — 2026-11-23

- 积分账户直接选择「个人 / 团队」，在支持即时选项的 Magpie 中点选即切换并刷新额度，无须保存。
- 按已加入团队的成员资格显示选项，个人模式仍可切回团队；未加入团队不显示设置。移除恢复文件依赖。

## 0.1.31 — 2026-11-23

- 增加供应商卡顶部的个人与团队身份选择，切到哪个身份就显示哪个钱包，无需重新登录。
- 在开关触发的目录刷新入口切换服务端身份并验证结果，额度查询始终只读；按稳定账号分别保存恢复目标，不复制登录令牌，重启后仍可恢复。
- 在切换成功后清除旧额度缓存；切换失败不报成功，网络中断也保留原团队用于重试和恢复。

## 0.1.30 — 2026-11-23

- 显示 Loomy 当前团队名称、团队共享剩余积分和当前成员每日剩余 / 上限；未选团队时保留个人钱包显示。
- 按团队共享池和成员每日额度判断耗尽，不再用个人钱包误拦团队请求，也不把每日限额重置误报为团队充值。
- 保持团队额度查询只读、按账号缓存；缺字段 / 团队切换中的读数报未知或错误，跨业务日不沿用昨日已耗尽的缓存。

## 0.1.29 — 2026-11-20

**跟上 2026-11-20 的上游变化：Spark-X2.6 不再免费；补齐「转云端 agent」的排障判据**

- `Spark-X2.6` 从「限时免费 x0.0」变成 **x2.5 收费**，并且成了上游默认模型
  （`is_default_model` / `is_default_small_model`）。静态兜底表原本把它标成
  `free: true`，会让 magpie 的 Free-first 路由把它当零成本优先派发 —— 用户以为免费却在烧积分。
  现在只有 `spark-x` 还是 `x0.0`。
- 目录里不再列出 `spark-x` / `MiniMax-M3` / `Kimi-k2.6` / `qwen-3.8-max` / `mimo-v2.5`，
  但它们**仍可调用**（同一天逐个实测 200），静态表继续保留，只在兜底时出现。
- 文档补了这次「转云端 agent」的实测结论（`docs/internals.md`「2026-11-20 上游变化」+
  `AGENTS.md` 坑表第 20 条）：**没有新客户端**（`latest.yml` 仍 0.9.39）、**没有新端点**
  （`/api/v1/agent/*` 全 404）；随机 503 的 body 是
  `{"error":{"type":"no_provider_error","metadata":{"provider_name":"venus"}}}`，
  是上游可调度实例为 0，不是鉴权；工具调用照常可用（`finish_reason: tool_calls`），
  基础模型也没有 Loomy 人设（它自称讯飞星火），所以没有官方提示词需要剥离。

## 0.1.28 — 2026-11-18

**聊天请求补齐官方客户端的追踪头（挂起 / 首字极慢 / 504 延迟未开始）**

- 逆向官方客户端 0.9.39（`app.asar` 的 `electron/utils/request-headers.js` 与 `electron/llm/llm-completion.js`）：`/chat/completions` **必带** `traceparent`，官方源码注释原文是「缺 traceparent 时会挂死直到超时」
- 现在按官方取值补齐 `traceparent` / `ChatId` / `MsgId` / `TurnId` / `InvokeOrigin` / `X-Loomy-Request-Purpose` / `loomy-version`；`ChatId` 由 magpie 会话 id 派生，同一会话跨轮稳定
- 本插件自己造的 `x-loomy-session` 不再发往上游（官方客户端没有这个头），只用来推导 `ChatId`
- ⚠ 这是**协议对齐**，不会让上游拥塞变快：2026-11-18 同时段实测 `deepseek-v4-flash-1017` 首字 12~144 秒（历史中位数 4~5 秒），而 GLM-5.3-Flash 26 秒、MiniMax-M3 15 秒 —— 503「该模型服务暂时不可用」的直接来源仍是 Loomy 侧 1017 后端容量

## 0.1.27 — 2026-11-15

**今日额度恢复成「N / M 积分」；DeepSeek 菜单只留固定快照**

- **DeepSeek 只给 dated 的 `deepseek-v4-flash-1017`**：静态兜底表与实时目录都不再提供未固定的裸名 `DeepSeek-V4.1-Flash` —— 裸名不写快照日期，不能用来承诺固定版本；现在菜单里的 DeepSeek 只请求 dated 1017，不再把未固定裸名当作 1017 选项
- **流水几千条的长账也能推出今日上限**：翻流水改成每页 50 条（100 条时上游回的是一份不含当天记录的旧快照，插件永远看不到今天的扣分），并且翻到「早于本业务日的 daily 扣分」就提前收尾，不必翻完 80 多页；卡片与账号列表从「今日上限未知」回到可读的「N / M 积分」占比
- **提前收尾不误判**：只有「已看到本业务日的 daily 扣分」和「本页出现早于本业务日的 daily 扣分」同时成立才认定完整 —— credit 行、永久池、缺日期行、未来日期行都不参与停页判据，避免把昨天的旧快照当成「今日消耗 0」（上限被当成余额、金额归零，还会被写回一整天），也避免少算今天的花费
- **翻满 6 页仍拿不全就如实标 partial**：继续显示「今日上限未知」，不编一个数出来 —— 宁缺毋谎

## 0.1.26 — 2026-11-08

**带图请求不再整轮 400 失败**

- 实测 8 个对话模型 × 两种图片投递形态：`image_url` data URI 只要落到讯飞自研后端（spark / dashscope）就**整条 400**（`请求有误，请重试；若多次出现请更新应用版本` / `暂不支持该图片格式`），而 `<image_base64>` 文本标记在**全部 8 个模型**上都 200
- 预改写判据从「只有 deepseek 系」改为**只认实测吃不下的那一批**：minimax / qwen-3.8-max / qwen3.8-flash / kimi / spark- / auto（大小写不敏感，`group/` 前缀也算）；**deepseek 移出清单**（实测它接受 `image_url`，同图 `prompt_tokens` 219 对标记形态的 102，且把图文本化正是把 token 放大到撞爆上下文的原因），GLM 与 mimo 同样保留原生视觉
- **兜底**：模型名没命中判据、却仍因图片格式回 400 时，把同一个 body 转成标记形态**本地重发一次**（只一次，重发也失败就返回第二次的结果）；重发后的响应带排障头 `x-loomy-image-retry: 1`
- 重发判据**锚定上游错误信封的 `error.message` 开头**，并拒绝「body 里本来就含这句文案」（用户贴报错截图/日志时会出现这种回声）与「已经含 `<image_base64>`」两种情形 —— 否则一个无关的 400 就会把大请求重发一遍、白烧一次额度
- 超大请求上那条**通用** `请求有误，请重试` 400（请求体 > 200 万字符时）也接进 too-long 通道，改写成 magpie 认得的「上下文超出长度限制」，让 agent 压缩上下文而不是整轮失败
- 长对话里开了图片的那一轮不再因为后端漂移就整个失败，用户直接看到回答

## 0.1.25 — 2026-11-05

**图标换成 Loomy 官方 logo（插件卡片 + 供应商两处都换）**

- 来源：Loomy 官网 `https://loomy.xunfei.cn/` 的 `<link rel="icon" href="/icon.png" sizes="1024x1024">`，1024×1024 原图。
- 之前用的是讯飞开放平台的 `ex` 字标（`magpie.icon`）和客户端 `app.ico` 的 256 档（`src/icon.mjs`），两个都不是 Loomy 自己的形象。
- 按原图的薄荷绿 `#72E3AD` 把透明四角填成方形，加 28% 圆角（对齐 magpie `.pm-logo` 的 10/36），缩到 256（供应商）/ 128（卡片）。
- `index.mjs` 的 `auth.icon` 与 `package.json` 的 `magpie.icon` 现在指向同一张官方图。

## 0.1.24 — 2026-11-05

**图标提亮，深色主题下不再发黑**

讯飞官方 favicon 是 `(13,53,82)` 的深蓝，放在 magpie 深色主题的 `--pill` 灰底上几乎看不见（0.1.23 截图里只剩一个影子）。现在把深蓝提到 `#60a5fa`（同色相、提亮），裁掉透明边后等比撑满 96×96，其余不变。
## 0.1.23 — 2026-11-05

**卡片图标内嵌官方图；`magpie.summary` 补上（按语言的对象）**

- 图标原来是指向 `raw.githubusercontent.com` 的 URL，大陆网络下拉不到、卡片经常空着；
  现改官方 60×60 图等比放到 128×128 透明画布内嵌为 data URI（3.7 KB），不依赖网络。
- `magpie.summary` 新增 `{"zh": …, "en": …}`（151 B / 153 B，上限 300）。yetone/magpie#394
  的 `ownSummary` 读 `map[string]string`，之前没有这个字段，卡片上没有任何一句话。


## 0.1.22 — 2026-11-04

**出站 UA 全部换成官方客户端 UA（同步脚手架 0.3.10 的坑表第 38 条）**

- 上游网关按 `<product>/<version>` 形态识别「第三方客户端」，命中即回
  `403 {"error_code":"TM.00000001","error_msg":"网络繁忙，请稍后重试"}`；而 magpie 给插件宿主
  的 UA 固定是 `magpie/<version>`，插件不显式覆盖就原样透传，同样命中
- 本仓库所有打上游的出站点改为显式带**官方客户端** UA；不再出现 `<包名>/<版本号>`、
  `node`、`Bun/…` 或截断的 Mozilla
- 新增 `scripts/check-ua.mjs`（`npm run check:ua`，0 = 合规）、`AGENTS.md` 坑表第 17 条、
  `CHECKLIST.md` 的 UA 勾选项

**错误出口对齐 ERROR-CODES.md（CI「供应商插件规定」判的两条 R2 / R8）**

- 本地额度闸那记 429 的 `code` 从自造的 `insufficient_points` 改成词表里的
  `rate_limited`（429 · 可退避 · 换号有救），错误体补 `status: 429`。词表外的码宿主不认识，
  等于既不退避也不换号
- 请求**没拿到响应**时不再一律 502：20 秒超时 → `504 upstream_timeout`，断连/拒连/DNS →
  `503 upstream_unavailable`。502 表示「上游给了明确的错误体（业务错误）」，落在这里
  宿主会既不退避也不换号，把一个「重试就好」的错误直接摔给用户
- 词表收敛到 `src/constants.mjs` 的 `ERROR_CODES`，新增 `tests/error-codes.test.mjs`
  锁住 R2 / R8 / R9（76 条测试全过）

## 0.1.21 — 2026-10-31

- **显示名迁移到 `magpie.name`**：`package.json` 的 `name` 改回 ASCII slug `magpie-plugin-loomy-auth`（bun 依赖键，避免 `plugin update` 报 `unrecognised dependency format`）；卡片标题由 `magpie.name: "讯飞 Loomy"` 提供（magpie 0.1.2404 的 `magpie.name` 修复）
- provider 名保持 `讯飞 Loomy`；`registry-entry.json` 的 `name` 同步，`package` 仍是 npm 包名
## 0.1.20 — 2026-10-31

- **卡片显示名改为「讯飞 Loomy」**：按新约定写成 `<中文> <English>`，英文部分照厂商官方写法 `Loomy`；provider 的 `name` 同步改，市场条目的 `name` 也同步。官方站点（https://loomy.xunfei.cn/）的标题与 description 只写「Loomy」，中文部分是厂商名「讯飞」，没有独立中文产品名
- **npm 包名仍是 `magpie-plugin-loomy-auth`**：`publish:npm` 在发布瞬间注入，仓库里的 `name` 只负责显示

## 0.1.19 — 2026-10-30

- **「内容太长了」不再整轮失败**：上游回 `400 内容太长了，请精简输入或开启新对话`，而 magpie 的 `tooLongRe` 中文只认 `上下文(长度)?(超|过长)` 与 `超(过|出)…上下文` —— 一个「上下文」都没有，于是被当普通错误冻结账号、组里其它成员一次没被问、整轮会话直接失败。现在在 `chatFetch` 里把这句话改写成 `上下文超出长度限制`，其余字段与状态码原样，magpie 据此判定「该压缩上下文」而不是失败
- **`npm test` 在 Node 24 上跑不起来**：`node --test tests/` 会把目录当模块路径解析 ⇒ `MODULE_NOT_FOUND`。改成 `node --test tests/*.test.mjs`（68 条全过）

## 0.1.18 — 2026-10-28

- **修正文档里的错误说法**：AGENTS 与 CHECKLIST 都写着「本仓库没有 .github/workflows ⇒ Release 手工建」，实际本仓库**有** `release.yml` —— 推 tag 后 workflow 自动建 Release。上一版发布时 `release.mjs` 打出「交给 release.yml」才暴露出来

## 0.1.17 — 2026-10-28

- **AGENTS 新增「零、magpie 升级时：只看稳定版」** —— magpie 有「更新渠道：每个版本 / 稳定版」，用户默认跑稳定版。两渠道实测差 **400 多个版本**（每版本 0.1.1763 / 稳定版 0.1.1327），但插件相关的契约字段**一条不差** ⇒ 追每版本几乎全是白跑。判断依据只有一条：**稳定版版本号变了**才需要重新同步

## 0.1.16 — 2026-10-28

- **新增 `AGENTS.md`** —— 给 AI 执行者的入口：按「你在哪一步」给阅读顺序，外加本仓库 15 条会静默出错的坑（症状 → 判据 → 出处）。核心那条就是本插件存在的理由：`usage` 不上报 `used` 会让**被用空的号以「满额」排队首**
- **新增 `CHECKLIST.md`** —— A 表 13 项代码交付前（含 usage 三态、签到 outcome 六值、热路径端点、刷新节流），B 表发版前七步
- [README](./README.md) —— 顶部加指路三行；发布是七步，`git push` 只是第 4 步
- [CHANGELOG](./CHANGELOG.md) 与 `publish-npm.mjs` 里的脚手架链接从旧名 `magpie-plugin-template` 改为 `magpie-plugin-scaffold`
- `package.json` 的 `files` 补上这两份，否则 npm 包里没有它们

## 0.1.15 — 2026-10-27

- **插件不再写 magpie 自己的缓存** —— 删掉 `src/self-register.mjs` 与 index 里的调用：`~/.cache/magpie/plugin-market.json` 属于 magpie，每次加载都去改它等于把 registry 条目盖掉
- **卡片标题与文案改由 registry 条目承担** —— 提交到 `magpie-community/plugins` 的条目是唯一受支持的做法
- 其余行为（登录、模型、积分、签到）**一行未动**，凭据形状不变，不用重新登录

## 0.1.14 — 2026-10-26

首次留档。0.1.5–0.1.13 是同一天的连续迭代，没有分开记 —— 下面这些是这个插件**现在**
给用户的东西：

- **两种积分池分开上报** —— 今日池参与路由，永久池只显示不参与；空号不会再以「满额」的姿态排在队首
- **签到一次做完三件事** —— 刷新今日额度、领 10,000 新手任务积分、兑换邀请码，全部幂等
- **免费模型按厂商口径判定** —— 不靠「倍率是 0」猜
- **邀请码只判断「这个号是否已被邀请过」** —— 不做多余判断
- **256px 图标** —— 卡片上不再是糊的
- **README 重写** —— 开头给数字、功能一条一行、安装放最后、参考源逐条列出
- **新增 `CHANGELOG.md`**，并让推 tag 自动生成 GitHub Release
- **仓库里的 `name` 改成 `Loomy`** —— 卡片标题就是包名（`plugins/package.json` 的依赖键由包内 `name` 决定），改这里才永久生效：`add` / `update` 不会再把它重置回 `magpie-plugin-loomy-auth`
- **新增 `publish-npm.mjs`** —— npm 上的包名仍是 `magpie-plugin-loomy-auth`（registry 不接受含大写的新包名）；发布改用 `npm run publish:npm`，别再裸跑 `npm publish`

## 更早

未留档 —— `git log --oneline` 是唯一的记录。
