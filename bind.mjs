/**
 * 立绘绑定（2.54.0）：这张卡里，某个人不用自己的名字，改用另一人的立绘。
 *
 * 为什么单独一个数据文件、一个纯函数模块：
 *   ① 不复制图、不动素材库 —— 绑定只是「读图时的一次重定向」，解除就回来；
 *   ② 按**卡的 key** 存，不按局号：同一张卡开几个会话共用一个主角，换卡不串；
 *   ③ 目标存**槽名**（`/figures` 里那个键），不存文件路径 —— 目标以后加表情、
 *      加服装套，绑的人自动跟着有，不用重绑。
 *
 * 三条规则（测试用例 逐条锁死）：
 *   ① 绑定生效 = **整槽替换**：情绪表、套表整份抄目标的，不和原来的混。
 *      混起来的结果是「生气是新脸、开心是旧脸」，一张脸裂成两半 —— 2.54.0 前的
 *      草稿写的是「原有独有的表情保留」，被 NPC 场景当场证伪，改掉了。
 *   ② 目标找不到（图被删 / 改名 / 卡换过）→ 不造槽、不报错，退回原来的路人脸。
 *      宁可少一张脸，也不能因为一条坏记录让整张图鉴读不出来。
 *   ③ 没有卡 key（还没认领卡）→ 整份不生效。
 */
export const BIND_SCHEMA = 'dsh-figure-bind/1'

// 「你 / 我 / 玩家」这类称呼不是名字。宿主拿不到真名时会拿它兜底，
// 照着挂绑定就会造出一个假角色（详见 applyBinds 里那段注释）。
import { isPlayerWord } from './aliases.mjs'

/** 两种目标：`figure` = 某个角色的立绘槽；`pool` = 路人池里的一张具体图。 */
export function bindKindOf(value) {
  return value === 'pool' ? 'pool' : 'figure'
}

/**
 * 单条绑定：`{ to, kind, from? }`。
 *
 * `to` 存槽名或路人图路径（前者是 `figures` 的键，后者是能直接当地址用的 rel）；
 * `from` 只是**绑定当时的名字快照**，给界面显示和排查用，不参与取图 ——
 * 所以人改名以后绑定仍然有效（认的是槽，不是名字）。
 */
export function bindEntryOf(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const to = typeof raw.to === 'string' ? raw.to.trim() : ''
  if (!to) return null
  const entry = { to, kind: bindKindOf(raw.kind) }
  const from = typeof raw.from === 'string' ? raw.from.trim() : ''
  if (from && from !== to) entry.from = from
  return entry
}

/** 一份卡：`{ player?, people? }`。空了就不留壳 —— 文件里不出现空对象。 */
export function bindCardFrom(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const card = {}
  const player = bindEntryOf(raw.player)
  if (player) card.player = player
  const src = raw.people && typeof raw.people === 'object' && !Array.isArray(raw.people) ? raw.people : {}
  const people = {}
  for (const [name, value] of Object.entries(src)) {
    const clean = typeof name === 'string' ? name.trim() : ''
    if (!clean) continue
    const entry = bindEntryOf(value)
    if (entry) people[clean] = entry
  }
  if (Object.keys(people).length) card.people = people
  return Object.keys(card).length ? card : null
}

/** 把磁盘上那份整理成内存里的形状。读不懂的条目整条丢掉，不报错。 */
export function bindDocFrom(raw) {
  const doc = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const src = doc.cards && typeof doc.cards === 'object' && !Array.isArray(doc.cards) ? doc.cards : {}
  const cards = {}
  for (const [key, value] of Object.entries(src)) {
    const clean = typeof key === 'string' ? key.trim() : ''
    if (!clean) continue
    const card = bindCardFrom(value)
    if (card) cards[clean] = card
  }
  return { schema: BIND_SCHEMA, cards }
}

/** 这张卡的绑定（没有就返回 null）。 */
export function bindCardOf(doc, cardKey) {
  const key = String(cardKey || '').trim()
  if (!key || !doc || !doc.cards) return null
  const card = doc.cards[key]
  return card && typeof card === 'object' ? card : null
}

/**
 * 把一个人的绑定写进/删出一份文档，返回**新的**文档（不改入参，方便单测对比）。
 *
 * `patch` 传 `null` = 解除。解除时顺手把空的卡、空的 `people` 删掉 ——
 * 否则文件里会攒一堆 `{}`，用户打开看会以为有东西。
 */
export function bindPatch(doc, cardKey, slot, patch) {
  const next = bindDocFrom(doc)
  const key = String(cardKey || '').trim()
  const name = String(slot || '').trim()
  if (!key || !name) return next
  const card = next.cards[key] ? { ...next.cards[key] } : {}
  const entry = patch ? bindEntryOf(patch) : null

  if (name === 'player') {
    if (entry) card.player = entry
    else delete card.player
  } else {
    const people = { ...(card.people || {}) }
    if (entry) people[name] = entry
    else delete people[name]
    if (Object.keys(people).length) card.people = people
    else delete card.people
  }

  if (Object.keys(card).length) next.cards[key] = card
  else delete next.cards[key]
  return next
}

/** 一份卡里所有绑定：`[{ slot, entry }]`，主角那条 `slot === 'player'` 排最前。 */
export function bindListOf(card) {
  if (!card || typeof card !== 'object') return []
  const list = []
  if (card.player) list.push({ slot: 'player', entry: card.player })
  for (const [name, entry] of Object.entries(card.people || {})) {
    if (entry) list.push({ slot: name, entry })
  }
  return list
}

function cloneSlot(slot, name) {
  const moods = new Map(slot && slot.moods instanceof Map ? slot.moods : [])
  const outfits = new Map()
  if (slot && slot.outfits instanceof Map) {
    for (const [outfit, table] of slot.outfits) outfits.set(outfit, new Map(table))
  }
  return {
    name,
    moods,
    outfits,
    // 绑定是用户显式选的「这张脸归她」→ 算本卡自己的。原目标是不是通用库的不重要：
    // 绑定以后这个人就有一张确定的图，不该被「通用库不算这一局有谁」那条规则淹掉。
    own: true,
    // 来源槽名，只给 `/figures` 回报和界面显示「← 王小明」用
    bound: slot && slot.name ? slot.name : '',
  }
}

/**
 * 把绑定应用到一份立绘图谱上（原地改，`figureMap` 每次重算都是新 Map）。
 *
 * `options`：
 *   · `cardKey` —— 这张卡的 key
 *   · `player`  —— 现在的主角名（读不到就空串，主角那条绑不动）
 *   · `cardOnly` —— 2.59.0 素材只用本卡：路人绑定指向通用库 / 别的卡目录的图不算数（记进 missing）
 *
 * 返回 `{ applied, missing }`：
 *   · `applied` —— 真生效的 `[{ slot, to, kind }]`
 *   · `missing` —— 找不到目标的 `[{ slot, to, kind }]`，界面据此说「绑的图不在了」
 */
export function applyBinds(map, doc, options) {
  const opts = options || {}
  const cardKey = String(opts.cardKey || '').trim()
  const player = String(opts.player || '').trim()
  const result = { applied: [], missing: [] }
  if (!(map instanceof Map) || !cardKey) return result

  const card = bindCardOf(doc, cardKey)
  if (!card) return result

  // 目标槽一律**精确**认（忽略大小写）：选择器列出来的就是槽名，存的就是那个值。
  // 不做简称/前缀模糊匹配 —— 那会让「小艾」绑到「小艾·示例」，明明是两个不同的人。
  const slotByExact = (name) => {
    const want = String(name || '').trim().toLowerCase()
    if (!want) return null
    if (map.has(want)) return map.get(want)
    for (const slot of map.values()) {
      if (slot && String(slot.name || '').toLowerCase() === want) return slot
    }
    return null
  }

  const place = (slot, entry) => {
    const name = String(slot || '').trim()
    if (!name) return
    if (entry.kind === 'pool') {
      // 2.59.0：素材只用本卡时，绑的路人图必须就在这张卡自己的库里；指向通用 _shared
      // （或别的卡）的图不算数 —— 跟「那张图不参与本轮选图」保持一致，记成 missing。
      if (opts.cardOnly === true && cardKey) {
        const ownPrefix = 'library/' + cardKey + '/'
        if (!String(entry.to || '').startsWith(ownPrefix)) {
          result.missing.push({ slot: name, to: entry.to, kind: 'pool' })
          return
        }
      }
      // 路人图只有一张，没有角色名也没有情绪名 —— 造一个「默认」槽。
      map.set(name.toLowerCase(), {
        name,
        moods: new Map([['默认', entry.to]]),
        outfits: new Map(),
        own: true,
        bound: '',
      })
      result.applied.push({ slot: name, to: entry.to, kind: 'pool' })
      return
    }
    const target = slotByExact(entry.to)
    // 目标不在 → 不造槽。故意让这个人保持原样（路人脸 / 自己的图），
    // 把「缺什么」交给界面说清楚，而不是塞一张错的脸进去。
    if (!target) {
      result.missing.push({ slot: name, to: entry.to, kind: entry.kind })
      return
    }
    map.set(name.toLowerCase(), cloneSlot(target, name))
    result.applied.push({ slot: name, to: target.name, kind: 'figure' })
  }

  for (const { slot, entry } of bindListOf(card)) {
    if (slot === 'player') {
      // 主角名读不到（还没跑过一轮）＝ 没有键可挂。这时候不合并，也不记 missing ——
      // 那不是「绑错了」，只是「还不知道他叫什么」。
      //
      // 「你 / 我 / 玩家」也算读不到：那是称呼，不是名字。拿它当槽名，图谱里就多一个
      // 叫「你」的角色，舞台上它站着、真主角没图 —— 屏幕上看着像两个人（2.55.3）。
      if (player && !isPlayerWord(player)) place(player, entry)
      continue
    }
    place(slot, entry)
  }
  return result
}
