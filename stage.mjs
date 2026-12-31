/**
 * 每句台上名单 —— 「这一层第几句有谁」的唯一实现。
 *
 * 为什么不放在 client.js 里：那份是浏览器半边，宿主用 `__ModuleLoader__` 加载，
 * 只能 `require('react')`，宿主的后端（index.mjs）和别的插件都拿不到。
 * 生图要按句子选人，就必须有一份后端能调的实现。
 *
 * 为什么不复用它处已有的 `aliases.mjs` 里的 `resolveName`：
 * 两者在「池里同时有 小艾 和 小艾·示例」时结果不同（一个先认完全一致，
 * 一个先认基名）。前端用的是 `canonicalName`，这里必须和前端逐位一致，
 * 否则同一层正文会出现「左边名单两个人、CG 画三个人」。
 * 所以下面这份 `canonicalName` 是从 client.js 原样搬过来的，改动要两边一起。
 *
 * 数据契约（写给别的插件看的部分）见 buildStageTable 返回值和 STAGE_SCHEMA。
 */
import { createHash } from 'node:crypto'
import { aliasTarget, isGhostName, isPlayerWord } from './aliases.mjs'

/** 契约版本。只加字段不改含义，读者遇到不认识的版本要退回自己算，不许报错。 */
export const STAGE_SCHEMA = 'dsh-cast-turns/1'

/** 算法版本。改了选人规则要往上带，方便排查「为什么这张图多了个人」。 */
export const STAGE_VERSION = 'stage-6'

/**
 * 说话人是从哪份标注来的。**这是这份名单唯一的可信度依据。**
 *
 * | 值 | 含义 | 可信度 |
 * |---|---|---|
 * | `voice` | 配音插件的逐句标注（模型正常提交） | 最高 |
 * | `self`  | 本插件自己让模型标的那份（`vn_cast_submit`） | 最高 |
 * | `host`  | 宿主官方标注（`props.lines`） | 高 |
 * | `guess` | **标注对不上正文，按引号和上下文猜的** | 低 —— 只该兜底，不该覆盖上面的 |
 * | `text`  | 后端只靠「正文里出现过的名字」算的 | 低 |
 *
 * 以前「猜的」和「配音标的」在落盘时长得一模一样（都是 `by: visual-novel/lines`），
 * 猜的那份覆盖掉精确的那份之后完全无法追查（2026-11-19 第 31 层）。
 */
export const STAGE_ANNOTATION = 'voice|self|host|guess|text'

/** 各来源的可信度，用来决定「这份名单能不能覆盖那一份」。 */
export const STAGE_RANK = { voice: 4, self: 4, host: 3, guess: 1, text: 1 }

/** 从 `by` 推出标注来源（老名单没有 `annotation` 字段时用它）。 */
export function annotationOf(by) {
  const value = String(by || '')
  if (value.endsWith('/lines')) return 'self'
  if (value.endsWith('/text')) return 'text'
  return ''
}

/** 这一份名单的可信度分数。读不懂的一律按最低算，宁可被覆盖也别压着好数据。 */
export function stageRank(table) {
  const key = String((table && table.annotation) || annotationOf(table && table.by) || '')
  const score = STAGE_RANK[key]
  return typeof score === 'number' ? score : 0
}

/**
 * 新的这份名单能不能覆盖同一层已有的那份。
 *
 * 规则只有一条：**同一版正文**时，低可信度的不许盖掉高可信度的。
 * 正文变了（指纹不同）就一律允许覆盖 —— 那时候旧名单本来就不该再用。
 *
 * 为什么要这条（2026-11-19 第 31 层）：配音插件 11-05 标的 15 句台词全部是艾米，
 * 11-19 前端重新算了一份「猜的」（标注和正文对不上，短引号全归了主角），
 * 两份的 `by` 都写着 `visual-novel/lines`，猜的那份把准确的顶掉了，事后无法追查。
 */
export function shouldReplaceStage(previous, incoming) {
  if (!incoming) return false
  if (!previous) return true
  const sameText = Boolean(previous.sig && incoming.sig && previous.sig === incoming.sig)
  if (!sameText) return true
  return stageRank(incoming) >= stageRank(previous)
}

/** 某人最后一次露面后，再撑几句才淡出（和前端 FIGURE_KEEP 一致）。 */
export const STAGE_KEEP = 3

/** 同屏最多几个人（和前端 FIGURE_MAX 一致）。 */
export const STAGE_MAX = 4

const FIGURE_YOU = '你'
const FIGURE_PLAYER_CENTER = true

/** 正文里常写简称（林小雨），立绘/变量里是带姓的全名（林小雨）。 */
function aliasOf(name) {
  const value = String(name || '').trim()
  if (!value) return ''
  const cut = value.split('·')[0].trim()
  return cut && cut !== value && cut.length >= 2 ? cut : ''
}

function aliasTargetOf(table, name) {
  return aliasTarget(table || {}, name)
}

/** 照抄 client.js 的 canonicalName（参数顺序、匹配优先级都不能变）。 */
function canonicalName(pool, name, table) {
  const target = String(name || '').trim()
  if (!target) return ''
  const names = Array.isArray(pool) ? pool : []
  if (names.indexOf(target) >= 0) return target
  // 手填的别名表：用户说过「这两个是一个人」，就不用再猜了
  const manual = aliasTargetOf(table, target)
  if (manual) {
    const hit = names.find(entry => String(entry).toLowerCase() === manual.toLowerCase())
    return hit || manual
  }
  // 简称对全名最准，先扫一遍
  for (const entry of names) {
    if (entry && aliasOf(entry) === target) return entry
  }
  let best = ''
  for (const entry of names) {
    if (!entry) continue
    if (entry.startsWith(target) || target.startsWith(entry)) {
      if (entry.length > best.length) best = entry
    }
  }
  return best || target
}

// ---------- 合并说话人：「小刚和小红」不是一个人（2.56.8） ----------
//
// 模型遇到「异口同声」会把两个人标成一个组合名（「小刚和小红」「小强和小红」）。
// 这不是新角色：直接当名字用会在「在场」名单多出一格、台上多站一个空位。
// 拆开不算「猜」——名字是模型自己写在这格里的，只照着切成原来的两个人；
// 只有每一段都认得出是谁（名字池里、或这一层别处当过说话人）才拆，认不出原样保留。
// ⚠️ 这段和 client.js 里的同名段落逐字一致，改一边必须改另一边。
const SPEAKER_JOIN = /[\s和与及跟、,，/&]/

function speakerKnownOf(list, names) {
  const set = new Set()
  const add = (name) => {
    const value = String(name || '').trim().toLowerCase()
    if (!value) return
    set.add(value)
    const base = aliasOf(name)
    if (base) set.add(base.toLowerCase())
  }
  for (const name of (Array.isArray(names) ? names : [])) add(name)
  for (const item of (Array.isArray(list) ? list : [])) {
    if (!item || item.kind !== 'line') continue
    const who = String(item.speaker || '').trim()
    if (!who || isGhostName(who) || isPlayerWord(who) || SPEAKER_JOIN.test(who)) continue
    add(who)
  }
  return set
}

function splitSpeaker(raw, known) {
  const value = String(raw || '').trim()
  if (!value) return []
  const low = value.toLowerCase()
  if (known.has(low)) return [value]
  const out = []
  let at = 0
  while (at < low.length) {
    if (out.length) {
      const sep = low.slice(at).match(/^[\s和与及跟、,，/&]+/)
      if (!sep) return [value]
      at += sep[0].length
      if (at >= low.length) return [value]
    }
    let hit = ''
    for (const name of known) {
      if (name.length <= hit.length) continue
      if (low.startsWith(name, at)) hit = name
    }
    if (!hit) return [value]
    out.push(value.slice(at, at + hit.length))
    at += hit.length
  }
  return out.length >= 2 ? out : [value]
}

// ---------- 「你」什么时候算主角在镜头里（2.55.10；2.55.30 起第一人称「我」也算） ----------
//
// **这段和 client.js 里的同名段落逐字一致，改一边必须改另一边。**
// 规则和理由写在 client.js 那段注释里；这里只重复结论：
//   ① 台词里的「你」不算（别人嘴里在说你）；
//   ② 旁白里的「你」就算（第二人称叙事里旁白就是镜头）；
//   ③ 「你们」是复数，不算；
//   ④ 第一人称旁白里的「我」一样算主角在场（2.55.30）；「我们」是复数，不算。
// 主角自己说台词走「说话人」那条规则，不经过这里。
const FIGURE_QUOTE_RE = /"[^"\r\n]+"|“[^”\r\n]+”|«[^»\r\n]+»|「[^」\r\n]+」|『[^』\r\n]+』|＂[^＂\r\n]+＂/g
const FIGURE_QUOTE_HEAD = /^["“«「『＂]/

/** 这一段里「引号之外」的文字（旁白）。台词段自带旁白才返回，纯台词返回空串 */
function figurePlainText(beat) {
  const body = String((beat && beat.text) || '')
  if (!beat || !body) return ''
  // 旁白段：整段都是镜头，只剥掉嵌在里面的台词
  if (beat.kind !== 'line') return body.replace(FIGURE_QUOTE_RE, ' ')
  // 台词段：不以引号开头 = 整段都是台词（引号已被上游剥掉），不能拿它判主角
  if (!FIGURE_QUOTE_HEAD.test(body)) return ''
  const out = body.replace(FIGURE_QUOTE_RE, ' ')
  return out === body ? '' : out
}

/** 这段旁白里有没有指主角的「你 / 我」（「你们 / 我们」是复数，不算） */
function figureYouHere(text) {
  const body = String(text || '')
  for (const word of [FIGURE_YOU, '我']) {
    for (let at = body.indexOf(word); at >= 0; at = body.indexOf(word, at + 1)) {
      if (body[at + 1] === '们') continue
      return true
    }
  }
  return false
}

/** 这一句里，主角该不该进画面 */
export function figurePlayerShows(beat) {
  const body = String((beat && beat.text) || '')
  if (!body || (body.indexOf(FIGURE_YOU) < 0 && body.indexOf('我') < 0)) return false
  return figureYouHere(figurePlainText(beat))
}

/**
 * 逐句算「这一刻谁在镜头里」。
 *
 * 台词按 speaker 登记，旁白按出现过的名字登记；主角只在 figurePlayerShows 说「该」时登记；
 * 只有最近 STAGE_KEEP 句内露过面的人才留在台上，当前说话人一定留。
 *
 * **不看变量里的「在场」**：那是整轮最终态，人会赖着不走，也会漏掉刚提到的人。
 */
export function stagePresent(beats, at, pool, player, table) {
  const list = Array.isArray(beats) ? beats : []
  const names = Array.isArray(pool) ? pool : []
  const keep = Number(STAGE_KEEP) || 3
  // 合并说话人（「小刚和小红」）要拆开认：能认的名字来自名字池 + 这一层别处的单独说话人
  const knownSpeakers = speakerKnownOf(list, names)
  const canon = (value) => {
    const text = String(value || '').trim()
    // 「你」是玩家本人，不是另一个人。台词标注常把它当说话人写下来，
    // 直接 canon 会在台上多出一个叫「你」的空位，和主角并排站着 ——
    // 用户看到的就是「同一个人变成两个」（2.55.3）。
    // 连主角名都还没有（第一层没结算）时返回空：宁可不站人，也不站一个「你」。
    if (isPlayerWord(text)) return player ? (canonicalName(names, player, table) || player) : ''
    return canonicalName(names, value, table)
  }
  // 第二道合并：同一个人的两种写法都不在名字池里时，按「·姓氏之前的基名」再合一次。
  const baseSlot = new Map()
  const unify = (name) => {
    const value = String(name || '').trim()
    if (!value) return ''
    const manual = aliasTargetOf(table, value)
    const base = (manual || aliasOf(value) || value).toLowerCase()
    if (!baseSlot.has(base)) baseSlot.set(base, manual || value)
    return baseSlot.get(base)
  }
  const firstSeen = new Map()
  const lastSeen = new Map()
  // 露过面的句号（升序）。「什么时候上场的」靠它算，见下面的 enterAt。
  const seenAt = new Map()
  const mark = (name, where) => {
    // 「旁白」这类没有实体的说话人不进槽：否则旁白那句会把一个空立绘位点亮
    if (!name || isGhostName(name)) return
    const slot = unify(name)
    if (!slot) return
    if (!firstSeen.has(slot)) firstSeen.set(slot, where)
    lastSeen.set(slot, where)
    const hits = seenAt.get(slot)
    if (!hits) seenAt.set(slot, [where])
    else if (hits[hits.length - 1] !== where) hits.push(where)
  }

  for (let i = 0; i <= at && i < list.length; i += 1) {
    const item = list[i]
    if (!item) continue
    if (item.kind === 'line') {
      // 「小刚和小红」拆成两个人各记一次；不是组合名就只有一个
      splitSpeaker(item.speaker, knownSpeakers).forEach((one) => mark(canon(one), i))
    }
    // 只扫旁白（引号外的叙述）：台词里提到的名字不算到场（「小芳来接我们」不算小芳在场）。
    const body = figurePlainText(item)
    if (body) {
      names.forEach((name) => {
        if (!name || isGhostName(name)) return
        const alias = aliasOf(name)
        if (body.indexOf(name) < 0 && !(alias && body.indexOf(alias) >= 0)) return
        mark(name, i)
      })
    }
    if (player && figurePlayerShows(item)) mark(canon(player), i)
  }

  // 「什么时候上场的」＝这个人这一次连续在场的第一句，不是整层第一次被提到（见 client.js 同名注释）。
  const enterCache = new Map()
  const enterAt = (name) => {
    if (enterCache.has(name)) return enterCache.get(name)
    const hits = seenAt.get(name) || []
    let start = hits.length ? hits[hits.length - 1] : 0
    for (let i = hits.length - 1; i > 0; i -= 1) {
      if (hits[i] - hits[i - 1] > keep) break
      start = hits[i - 1]
    }
    enterCache.set(name, start)
    return start
  }
  const byEnter = (a, b) => {
    const gap = enterAt(a) - enterAt(b)
    if (gap) return gap
    const first = (firstSeen.get(a) || 0) - (firstSeen.get(b) || 0)
    if (first) return first
    return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0
  }

  const live = []
  lastSeen.forEach((where, name) => {
    if (at - where <= keep) live.push(name)
  })
  // 按上场先后排：一直在场的人不动，新进来的加在最右边
  live.sort(byEnter)

  const current = list[at]
  // 合并说话人（「小刚和小红」）逐个人都要留：两个人都得站在台上。
  const speaking = current && current.kind === 'line' && !isGhostName(current.speaker)
    ? splitSpeaker(current.speaker, knownSpeakers).map((one) => unify(canon(one))).filter(Boolean)
    : []

  // 旁人按出场顺序站，主角固定插到中段那一格（第 2 格）。
  // 1 人时正中；3 人时正好是正中，4 人时是中央偏左。见 client.js 的同名注释。
  const pin = (arr) => {
    if (!player || !FIGURE_PLAYER_CENTER) return arr
    const spot = arr.indexOf(player)
    if (spot < 0) return arr
    const at = Math.min(arr.length >= 2 ? 1 : 0, arr.length - 1)
    if (at === spot) return arr
    const rest = arr.slice()
    rest.splice(spot, 1)
    rest.splice(at, 0, player)
    return rest
  }

  if (live.length > STAGE_MAX) {
    // 超员时按「谁最近露过面」留人，主角不算在竞争里（同 client.js）
    const ranked = live.slice().sort((a, b) => {
      const left = a === player ? Infinity : (lastSeen.get(a) || 0)
      const right = b === player ? Infinity : (lastSeen.get(b) || 0)
      return right - left
    })
    const keepSet = new Set(ranked.slice(0, STAGE_MAX))
    const trimmed = live.filter((name) => keepSet.has(name))
    for (const speaker of speaking) {
      if (trimmed.indexOf(speaker) >= 0) continue
      let victim = trimmed.length - 1
      while (victim >= 0 && (trimmed[victim] === player || speaking.indexOf(trimmed[victim]) >= 0)) victim -= 1
      if (victim < 0) victim = trimmed.length - 1
      trimmed[victim] = speaker
    }
    trimmed.sort(byEnter)
    return pin(trimmed)
  }
  for (const speaker of speaking) {
    if (speaker && live.indexOf(speaker) < 0) live.push(speaker)
  }
  return pin(live)
}

/**
 * 整层露面过的人（左侧名单口径）：整层算，不按句裁剪，主角和旁白不在里面。
 * 和 stagePresent 的分工：这个是「这一层有谁」，那个是「这一句谁在台上」。
 */
export function layerCastOf(beats, pool, player, table) {
  return layerCastAll(beats, pool, player, table)
    .filter(row => !row.isPlayer)
    .map(({ name, at }) => ({ name, at }))
}

/**
 * 整层露面过的人，**含主角**。
 *
 * 为什么单独要一份：`people` 的老语义是「不含主角」，生图那边拿它当「这一层有谁」
 * 就会漏掉独角戏（第 31 层只有主角一个人说话 → people 为空 → 被判成「这一层没人」）。
 * 新字段 `present` 用它，老字段 `people` 照旧，读的人各取所需。
 */
export function layerCastAll(beats, pool, player, table) {
  const list = Array.isArray(beats) ? beats : []
  const names = Array.isArray(pool) ? pool : []
  const playerKey = String(player || '').trim().toLowerCase()
  const slots = new Map()
  const order = []
  const push = (value) => {
    const name = String(value || '').trim()
    if (!name || isGhostName(name) || isPlayerWord(name)) return
    const manual = aliasTargetOf(table, name)
    const base = (manual || aliasOf(name) || name).toLowerCase()
    if (!slots.has(base)) {
      slots.set(base, manual || name)
      order.push(manual || name)
      return
    }
    // 已经在槽里了，但这次给的是池里认得的正式名 → 换成正式名
    const known = slots.get(base)
    if (known !== name && names.indexOf(name) >= 0 && names.indexOf(known) < 0) {
      slots.set(base, name)
      const at = order.indexOf(known)
      if (at >= 0) order[at] = name
    }
  }
  const canon = (value) => canonicalName(names, value, table)
  // 合并说话人（「小刚和小红」）拆开各记一个人，别多出「组合人」这一格
  const knownSpeakers = speakerKnownOf(list, names)

  for (const item of list) {
    if (!item) continue
    if (item.kind === 'line') {
      splitSpeaker(item.speaker, knownSpeakers).forEach((one) => push(canon(one)))
    }
    const body = figurePlainText(item)
    if (!body) continue
    names.forEach((name) => {
      if (!name || isGhostName(name)) return
      const alias = aliasOf(name)
      if (body.indexOf(name) < 0 && !(alias && body.indexOf(alias) >= 0)) return
      push(name)
    })
  }
  // 主角留在里面，但标出来：调用方要「不含主角」的自己过滤，不用再比一遍名字。
  return order
    .filter(Boolean)
    .map((name, at) => ({ name, at, isPlayer: Boolean(playerKey) && name.toLowerCase() === playerKey }))
}

/** 正文指纹：正文被重写/回退过，这份名单就作废，别拿旧名单去画新正文。 */
export function textSignature(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16)
}

/**
 * 一层的完整名单。
 *
 * 返回结构就是落盘格式（`data/cast-turns/<gameId>.json` 里 per-turn 那一份）：
 *
 *   {
 *     schema: 'dsh-cast-turns/1',   // 契约版本，读者不认识就退回自己算
 *     version: 'stage-6',           // 算法版本
 *     by: 'visual-novel/lines',     // 谁算的
 *     annotation: 'voice',          // 说话人是从哪份标注来的（见 STAGE_ANNOTATION）
 *     turn: 17,
 *     sig: 'ab12…',                 // 正文指纹（由 textSignature 算，同一层正文不变就不变）
 *     player: '阿强',             // 这一局的主角
 *     people: ['小艾', …],          // 整层露过面（不含主角、不含旁白）
 *     present: ['阿强', '小艾'],  // 整层露过面（含主角）—— 判断「这一层到底有没有人」用它
 *     lines: [ ['小艾'], ['小艾','阿明'], … ]   // 下标 = segments 的下标
 *   }
 *
 * `lines[i]` 是「第 i+1 句那一刻台上的人」。生图拿到 anchor 落回第几句，
 * 就取哪一格，不再用整轮的「在场」。
 *
 * **只加字段，不改不删**：`people` 永远是「不含主角」的老语义，
 * 新读者要「含主角」请读 `present`。老读者不认识新字段也不受影响。
 */
export function buildStageTable({ segments, pool, player, aliases, turn, text, by, annotation }) {
  const list = Array.isArray(segments) ? segments : []
  const names = Array.isArray(pool) ? pool : []
  const table = aliases && typeof aliases === 'object' ? aliases : {}

  // 说话人也是名字：正文里出现台词但立绘/变量里没有这个人时，
  // 只靠 pool 会漏掉他 —— 而舞台上明明给他摆了路人图。
  // 合并说话人（「小刚和小红」）拆开再进池：别把组合名本身当成一个人加进 extra
  const baseKnown = speakerKnownOf(list, names)
  const extra = []
  for (const item of list) {
    if (!item || item.kind !== 'line') continue
    for (const raw of splitSpeaker(item.speaker, baseKnown)) {
      const who = String(raw || '').trim()
      if (!who || isGhostName(who) || isPlayerWord(who)) continue
      if (names.indexOf(who) < 0 && extra.indexOf(who) < 0) extra.push(who)
    }
  }
  const allPool = names.concat(extra)

  const lines = []
  for (let i = 0; i < list.length; i += 1) {
    lines.push(stagePresent(list, i, allPool, player, table))
  }
  const cast = layerCastAll(list, allPool, player, table)

  return {
    schema: STAGE_SCHEMA,
    version: STAGE_VERSION,
    // 谁算的。`visual-novel/lines` 有逐句说话人（前端算），`visual-novel/text` 只靠
    // 正文里出现的名字（后端兜底）。读者可以按它决定信到哪一步。
    by: String(by || 'visual-novel/text'),
    // 说话人是拿哪份标注算出来的 —— 决定这份名单能信到什么程度。
    // 为什么必须记：以前 `by` 两种完全不同的情况都写成 `visual-novel/lines`，
    // 一份「猜的」名单把精确标注覆盖掉之后，事后谁也看不出来（2026-11-19 踩过）。
    annotation: String(annotation || annotationOf(by) || '').slice(0, 24),
    turn: Number(turn) || 0,
    sig: textSignature(text),
    player: String(player || '').trim().slice(0, 60),
    people: cast.filter(row => !row.isPlayer).map(row => row.name),
    present: cast.map(row => row.name),
    lines,
  }
}
