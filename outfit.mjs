/**
 * 本轮着装：模型在结算里交回来的「这一层谁穿了什么」。
 *
 * 为什么不用变量（`/NPC/某人/立绘状态`）：
 *   变量记的是**整轮结算之后**的状态，一个值表示不了「她前半段穿校服、后半段脱下」。
 *   跟「在场」那条规矩是同一件事 —— 问「这一句她穿什么」必须按句算。
 *   而且换张卡变量结构就变（有的卡根本没有这一栏），换装是**显示层**的决定，
 *   不该跟着卡走。所以跟台词标注、音乐计划一样：一局一份、一层一条，存在 data/ 下。
 *
 * 也不读正文里的换装动作：实测 5000 多份正文里「衬衫 / 内衣 / 睡衣」这类词
 * 一共只出现几十次，而且多半是描写不是动作（「她换上校服」几乎不写）。
 * 靠规则扫词只会既漏又误，所以只认模型交上来的。
 *
 * 形状：
 *   { on, games: { [gameId]: { [turn]: { changes: [{ at, person, outfit }], accepted, raw, savedAt } } } }
 *   · at 留空 = **这一层的开头就是这套**（跟 music 的 scene 同一个约定，不是漏写）
 *   · person 用正文里的叫法；前端靠 fxSamePerson 把「小艾 / 小艾·示例」认成同一人
 *   · outfit 是**套名**，逐字对应素材库里的文件夹名（立绘/女/校服/）
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { VN_DIR } from './userdata.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
// 代码与数据分家：插件目录只放代码，这份跟着 vn-figure-fx.json / vn-options.json 放数据根
// 测试隔离（同 index.mjs 的 DATA_DIR）：指到临时数据根，别写真实的 vn-outfit.json
const DATA_ROOT = String(process.env.DSH_TAVERN_DATA_DIR || '').trim() || join(HERE, '..', '..')
const STORE = process.env.DSH_VN_OUTFIT_FILE || join(DATA_ROOT, 'vn-outfit.json')

// 提示词预设（2.62.3）：跟配乐提示词同一套存法（data/tavern-visual-novel/prompts/outfit.json），
// 可以存好几套切着用。测试只设 DSH_VN_OUTFIT_FILE 时，预设文件跟它放同一个临时目录，别碰真机的。
const PROMPT_STORE = process.env.DSH_VN_OUTFIT_PROMPT_FILE
  || (process.env.DSH_VN_OUTFIT_FILE
    ? join(dirname(process.env.DSH_VN_OUTFIT_FILE), 'outfit-prompts.json')
    : join(VN_DIR, 'prompts', 'outfit.json'))

/** 一层里最多几条。四个人各换一次、再有人脱下外套，6 条够用；再多就不是「一层」了 */
export const MAX_OUTFIT_CHANGES = 6
/** 规则正文可存上限。跟配乐那段一个量级：几千字够写很细了 */
export const MAX_RULES = 8000
/** 每局只留最近这么多层，文件不该无限长 */
const KEEP_TURNS = 200
const MAX_AT = 60
const MAX_NAME = 24
const MAX_OUTFIT = 24

function str(value) {
  return value === null || value === undefined ? '' : String(value).trim()
}

/** 一行、去引号、截断。模型爱把 at 写成「“她把外套脱了”」 */
export function cleanOutfitAt(value) {
  return str(value)
    .replace(/^[「『“"'‘]+/, '')
    .replace(/[」』”"'’]+$/, '')
    .replace(/\s+/g, ' ')
    .slice(0, MAX_AT)
}

/**
 * 套名：只去空白和冒号。**不校验它在不在库里** ——
 * 用户常常先把套名填进规则、图过几天才补；这时候照抄套名是对的，
 * 前端取不到那一套自然会退回默认套（`pluginFigure` 第 ① 步落空就走第 ② 步）。
 * 唯一要挡的是冒号：后端的立绘键把套名拼成 `校服:joy`，套名里带冒号会把键拆错。
 */
export function cleanOutfitName(value) {
  return str(value).replace(/[:：]/g, '').replace(/\s+/g, ' ').slice(0, MAX_OUTFIT)
}

function name(value) {
  return str(value).replace(/\s+/g, ' ').slice(0, MAX_NAME)
}

function list(value) {
  return Array.isArray(value) ? value : []
}

/**
 * 模型的原始参数 → 能存、能用的形状。
 *
 * 只留认得的字段。`person` 和 `outfit` 缺一个这条就没意义（不知道谁、或者不知道穿什么），
 * 直接丢掉。`at` 允许为空 —— 那是「这一层开头就是这套」。
 * 一条都不剩就返回 null（= 这一层没有着装计划，客户端走原来按地点那套）。
 */
export function cleanOutfitPlan(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const changes = []
  const seen = new Set()
  for (const item of list(src.changes).slice(0, MAX_OUTFIT_CHANGES * 2)) {
    const person = name(item && item.person)
    const outfit = cleanOutfitName(item && item.outfit)
    if (!person || !outfit) continue
    // 同一个人在同一句上写了两次（模型偶尔会重复）只留第一条
    const key = person + '\u0000' + cleanOutfitAt(item && item.at)
    if (seen.has(key)) continue
    seen.add(key)
    changes.push({ at: cleanOutfitAt(item && item.at), person, outfit })
    if (changes.length >= MAX_OUTFIT_CHANGES) break
  }
  const keep = src.keep === true || /^(是|对|true|1|yes|y)$/i.test(str(src.keep))
  if (!changes.length) return keep ? { changes: [], keep: true, savedAt: Date.now() } : null
  return { changes, keep: false, savedAt: Date.now() }
}

function emptyDoc() {
  // rules 是**用户改过的那份规则正文**，空串 = 用内置 OUTFIT_RULES。
  // 不存「内置文本的副本」：那种存法一旦内置规则升级，用户那份就永远是旧的。
  return { on: false, rules: '', games: {} }
}

async function readDoc() {
  try {
    const parsed = JSON.parse(await readFile(STORE, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return emptyDoc()
    return {
      // 默认关：不打开就不注册工具、提示词里也不出现这一段，一层都不多花 token
      on: parsed.on === true,
      // 空串和「没这个字段」是同一种意思：用内置。文件坏了也退回内置，不让它抛
      rules: str(parsed.rules).slice(0, MAX_RULES),
      games: parsed.games && typeof parsed.games === 'object' ? parsed.games : {},
    }
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      console.warn('[dsh-tavern-visual-novel] 读着装计划失败:', error.message)
    }
    return emptyDoc()
  }
}

async function writeDoc(doc) {
  try {
    await mkdir(dirname(STORE), { recursive: true })
    const tmp = STORE + '.tmp'
    await writeFile(tmp, JSON.stringify(doc), 'utf8')
    await rename(tmp, STORE)
    return true
  } catch (error) {
    console.warn('[dsh-tavern-visual-novel] 写着装计划失败:', error.message)
    return false
  }
}

/** 串行：两个结算回调可能同时写，整读整写不加锁会互相覆盖 */
let chain = Promise.resolve()
function serial(job) {
  const next = chain.then(job, job)
  chain = next.then(() => undefined, () => undefined)
  return next
}

/** 在线开关（控制台人物页那个勾）。默认关 */
export async function isOutfitPlanOn() {
  return (await readDoc()).on === true
}

export async function setOutfitPlanOn(on) {
  return serial(async () => {
    const doc = await readDoc()
    doc.on = on === true
    await writeDoc(doc)
    return doc.on
  })
}

/** 内置那套的 id：不在预设文件里，永远存在、不能改、不能删 */
export const OUTFIT_BUILTIN_ID = 'builtin'
export const MAX_PROMPT_PRESETS = 30
const MAX_PROMPT_NAME = 40

function clampOutfitPreset(item) {
  if (!item || typeof item !== 'object') return null
  const id = str(item.id).replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 40)
  if (!id || id === OUTFIT_BUILTIN_ID) return null
  return {
    id,
    name: (str(item.name) || '未命名').slice(0, MAX_PROMPT_NAME),
    text: str(item.text).slice(0, MAX_RULES),
    savedAt: Number(item.savedAt) || 0,
  }
}

/**
 * 读换装提示词的预设文件。文件坏了 / 没写过 → 只有内置那套。
 * 旧版（2.62.2 及以前）把改过的规则存在 vn-outfit.json 的 `rules` 里：
 * 这里见到预设文件还没有、但旧字段非空时，把它当成一套预设搬过来（不写盘，下次保存才落文件），
 * 这样老用户的改动不会因为加了多套预设就消失。
 */
export async function readOutfitPromptStore() {
  try {
    let parsed
    try {
      parsed = JSON.parse(await readFile(PROMPT_STORE, 'utf8'))
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        const legacy = (await readDoc()).rules
        if (legacy) {
          return {
            activeId: 'p-legacy',
            presets: [{ id: 'p-legacy', name: '我改的那份（旧版）', text: legacy, savedAt: 0 }],
          }
        }
        return { activeId: OUTFIT_BUILTIN_ID, presets: [] }
      }
      throw error
    }
    const presets = (Array.isArray(parsed && parsed.presets) ? parsed.presets : [])
      .map(clampOutfitPreset)
      .filter(Boolean)
      .slice(0, MAX_PROMPT_PRESETS)
    const activeId = str(parsed && parsed.activeId)
    return {
      activeId: activeId === OUTFIT_BUILTIN_ID || presets.some(item => item.id === activeId)
        ? activeId
        : OUTFIT_BUILTIN_ID,
      presets,
    }
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      console.warn('[dsh-tavern-visual-novel] 读换装提示词预设失败:', error.message)
    }
    return { activeId: OUTFIT_BUILTIN_ID, presets: [] }
  }
}

async function writeOutfitPromptStore(store) {
  try {
    await mkdir(dirname(PROMPT_STORE), { recursive: true })
    const tmp = PROMPT_STORE + '.tmp'
    await writeFile(tmp, JSON.stringify({ activeId: store.activeId, presets: store.presets }, null, 2), 'utf8')
    await rename(tmp, PROMPT_STORE)
    return true
  } catch (error) {
    console.warn('[dsh-tavern-visual-novel] 写换装提示词预设失败:', error.message)
    return false
  }
}

/** 当前生效的规则正文：选中的那套，没选 / 被删了 / 空文本 → 内置 */
export async function activeOutfitRules() {
  const store = await readOutfitPromptStore()
  if (store.activeId === OUTFIT_BUILTIN_ID) return OUTFIT_RULES
  const hit = store.presets.find(item => item.id === store.activeId)
  return hit && hit.text.trim() ? hit.text : OUTFIT_RULES
}

/** 旧名字留着：跟配乐那边 `activeRules()` 一个意思，返回当前生效的规则正文 */
export async function readOutfitRules() {
  return activeOutfitRules()
}

/**
 * 存一套。带 id = 改那一条（不存在则新建），不带 id = 新建并自动切过去。
 * 返回整份 store，面板直接拿去重画，省一次读盘。
 */
export async function saveOutfitPreset({ id, name: label, text: body } = {}) {
  return serial(async () => {
    const store = await readOutfitPromptStore()
    const clean = str(body).slice(0, MAX_RULES)
    const wanted = str(id).replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 40)
    const named = (str(label) || '未命名').slice(0, MAX_PROMPT_NAME)
    const now = Date.now()
    const hit = wanted && wanted !== OUTFIT_BUILTIN_ID ? store.presets.find(item => item.id === wanted) : null
    if (hit) {
      hit.name = named
      hit.text = clean
      hit.savedAt = now
    } else {
      if (store.presets.length >= MAX_PROMPT_PRESETS) {
        return { ok: false, error: `最多存 ${MAX_PROMPT_PRESETS} 套，先删掉几套再存`, ...store }
      }
      store.presets.push({ id: 'p' + now.toString(36), name: named, text: clean, savedAt: now })
      // 刚存完就想看效果，不该还要再点一次「用这套」
      store.activeId = store.presets[store.presets.length - 1].id
    }
    if (!store.presets.some(item => item.id === store.activeId)) store.activeId = OUTFIT_BUILTIN_ID
    await writeOutfitPromptStore(store)
    return { ok: true, ...store }
  })
}

export async function deleteOutfitPreset(id) {
  return serial(async () => {
    const store = await readOutfitPromptStore()
    const wanted = str(id)
    store.presets = store.presets.filter(item => item.id !== wanted)
    if (!store.presets.some(item => item.id === store.activeId)) store.activeId = OUTFIT_BUILTIN_ID
    await writeOutfitPromptStore(store)
    return { ok: true, ...store }
  })
}

export async function useOutfitPreset(id) {
  return serial(async () => {
    const store = await readOutfitPromptStore()
    const wanted = str(id)
    store.activeId = wanted === OUTFIT_BUILTIN_ID || store.presets.some(item => item.id === wanted)
      ? wanted
      : OUTFIT_BUILTIN_ID
    await writeOutfitPromptStore(store)
    return { ok: true, ...store }
  })
}

/**
 * 控制台那块要的全部东西：内置那份、我存的几套、占位符说明、以及当前拼出来的成品。
 * 跟配乐的 `panelState` 是同一套字段（activeId / presets / builtin / activeText / section）。
 */
export async function outfitPromptState(brief) {
  const store = await readOutfitPromptStore()
  const active = store.presets.find(item => item.id === store.activeId)
  const activeText = active && active.text.trim() ? active.text : OUTFIT_RULES
  return {
    activeId: store.activeId,
    presets: store.presets,
    builtin: { id: OUTFIT_BUILTIN_ID, name: '默认（内置）', text: OUTFIT_RULES },
    activeText,
    // 界面靠这个显示「正在用：默认 / 你存的某套」
    customized: store.activeId !== OUTFIT_BUILTIN_ID,
    placeholders: OUTFIT_PLACEHOLDERS,
    limits: { maxRules: MAX_RULES, maxPresets: MAX_PROMPT_PRESETS },
    section: buildOutfitSection(brief, activeText),
  }
}

export async function readTurnOutfit(gameId, turn) {
  const gid = str(gameId)
  if (!gid || !turn) return null
  const doc = await readDoc()
  const row = doc.games[gid] && doc.games[gid][String(turn)]
  return row && typeof row === 'object' ? row : null
}

export async function latestOutfitTurn(gameId) {
  const gid = str(gameId)
  if (!gid) return 0
  const doc = await readDoc()
  const turns = Object.keys(doc.games[gid] || {})
    .filter(key => /^\d+$/.test(key))
    .map(Number)
    .sort((a, b) => b - a)
  return turns[0] || 0
}

export async function writeTurnOutfit(gameId, turn, plan) {
  const gid = str(gameId)
  if (!gid || !turn) return null
  return serial(async () => {
    const doc = await readDoc()
    const games = doc.games
    const table = games[gid] && typeof games[gid] === 'object' ? games[gid] : {}
    table[String(turn)] = plan
    const keys = Object.keys(table).filter(key => /^\d+$/.test(key)).map(Number).sort((a, b) => a - b)
    for (const key of keys.slice(0, Math.max(0, keys.length - KEEP_TURNS))) delete table[String(key)]
    games[gid] = table
    // 只留最近 12 局：localStorage 那套「上次穿的」也是这个数，两边别越差越多
    const gids = Object.keys(games)
    for (const key of gids.slice(0, Math.max(0, gids.length - 12))) delete games[key]
    await writeDoc(doc)
    return table
  })
}

/**
 * 这一层**之前**每个人最后穿的是哪一套。
 *
 * 为什么要它：模型只有「换了」才写 changes —— 没换的层它交的是 `keep: true, changes: []`，
 * 或者干脆只写换了的那个人。以前的代码把「这一层没写她」当成「她没有套」，
 * 于是一进新场景、或者模型只写了一个人，剩下的人全掉回默认套（2026-12-11 实测：
 * 小红第 2 层穿「外出」，第 3 层 keep、第 4 层只写「小红/小美 外出」，
 * 舞台上她两处都变成了常服）。
 *
 * 返回的是「带上来的」行：`carried: true` 标出来，诊断里能分辨这是模型这层真说的，
 * 还是沿用的上一次。
 */
export async function carryOutfits(gameId, turn, canon) {
  const gid = str(gameId)
  const upto = Number(turn) || 0
  if (!gid || !upto) return []
  // 2.57.1：canon = 别名归一（小明 → 王小明）。不归一的话，模型这一层写昵称、
  // 下一层写正式名，last 表里就成了两个人：沿用时两行并存、还互相打架。
  const norm = typeof canon === 'function' ? (value) => str(canon(value)) : str
  const doc = await readDoc()
  const table = doc.games[gid] || {}
  const keys = Object.keys(table)
    .filter(key => /^\d+$/.test(key) && Number(key) < upto)
    .map(Number)
    .sort((a, b) => a - b)
  const last = new Map()
  for (const key of keys) {
    const row = table[String(key)]
    if (!row || !Array.isArray(row.changes)) continue
    for (const one of row.changes) {
      const who = norm(one && one.person)
      const outfit = str(one && one.outfit)
      if (!who || !outfit) continue
      // 换过就往后排：最后那个才是「现在身上这套」
      last.delete(who)
      last.set(who, outfit)
    }
  }
  return Array.from(last, ([person, outfit]) => ({ person, outfit, at: '', carried: true }))
}

/**
 * 「这个人」和「那个名字」是不是同一个人。
 *
 * 跟前端 `fxSamePerson` 逐字同义（去空白 → 取 `·`/`・` 前那段 → 等值或前缀）。
 * 两边认法必须一样：后端按 A 合并、前端按 B 匹配，就会出现「合到一个人身上、
 * 却一条都取不到」—— 这类错查起来最费劲，所以宁可在两个文件里各写一遍。
 */
function sameWho(a, b) {
  const clean = (value) => str(value).replace(/[\s\u3000]/g, '')
  const left = clean(a)
  const right = clean(b)
  if (!left || !right) return false
  if (left === right) return true
  const base = (value) => {
    const cut = value.split(/[·・]/)[0]
    return cut.length >= 2 ? cut : value
  }
  const mine = base(left)
  const theirs = base(right)
  if (mine === theirs) return true
  return mine.length >= 2 && theirs.length >= 2
    && (mine.startsWith(theirs) || theirs.startsWith(mine))
}

/**
 * 「沿用的」+「这一层模型真说的」合成一份完整穿着表。
 *
 * 两条规矩，缺一条就会出错：
 *   ① 模型这层**点了名、且 at 留空**的人（= 它说的「开头就是这套」）要顶掉沿用值，
 *      否则同一拍会出现两条互相打架的记录；
 *   ② 模型这层**带 at 的换衣动作**不能顶掉沿用值 —— 那一层前半段她还穿着上一次那套，
 *      顶掉就变成「一出场就已经换好了」，用户在回看第 1 拍时会看到后一拍的图。
 *      前端 `outfitRowAt` 取「最后一个 beat ≤ 当前拍」的那条，两条并存正好是这个意思。
 *
 * `carried: true` 标出来，是为了诊断能分清「模型交的」和「沿用的」。
 */
export function mergeOutfitChanges(carried, spoken) {
  const said = list(spoken)
    .filter(row => row && str(row.person) && str(row.outfit))
    .map(row => ({ person: name(row.person), outfit: cleanOutfitName(row.outfit), at: cleanOutfitAt(row.at) }))
  const claimed = said.filter(row => !row.at).map(row => row.person)
  const out = []
  for (const row of list(carried)) {
    const who = name(row && row.person)
    const outfit = cleanOutfitName(row && row.outfit)
    if (!who || !outfit) continue
    if (claimed.some(one => sameWho(one, who))) continue
    out.push({ person: who, outfit, at: '', carried: true })
  }
  for (const row of said) out.push({ ...row, carried: false })
  return out.slice(0, MAX_OUTFIT_CHANGES * 4)
}

/** 套名的大类：`外出01` → `外出`。跟 library.mjs 的 outfitGroupOf 同一条规则（2.56.9） */
function kindGroupOf(value) {
  const text = str(value)
  if (!text) return ''
  const bare = text.replace(/[\s_-]*\d+$/, '').trim()
  return bare || text
}

/**
 * 给穿着行标上「第几次穿这一类」（occ，2.56.9）。
 *
 * 为什么要有它：前端挑「具体哪一套」原来靠全局状态 `last` / `byGroup` ——
 * 最新一层按地点换了类（比如从车站回到客厅，整层从 外出 翻到 居家），
 * 上一层的 `外出` 行在再渲染时就被轮成 `外出01`，同一个场合里前后两层换了一套。
 * 实测：第 8 层小芳 `外出`、第 9 层沿用同一行 → 显示成 外出01。
 *
 * 做法：模型给的套名多半只是**大类**（外出 / 居家）。这里按时间从头扫一遍这局每个人
 * 的大类变化，数出「这是他第几次进入这一类」（occ）：同一段连续同类不涨，换一次涨一格。
 * 前端拿 `variants[(occ-1) % variants.length]` 取套 —— 只跟这一行的 occ 有关，
 * 跟看不看最新层、别人换没换类都无关；回看旧层也稳定。
 *
 * history 是「这层之前每一层的 changes 数组」按时间排好；rows 是这一层合并后的行。
 * carried 行按历史里最后一次的大类走同一个 step：同类不涨 → 拿到跟上一段一样的 occ。
 */
export function assignOutfitOcc(history, rows, canon) {
  // 2.57.1：模型有时写昵称（小明）、有时写正式名（王小明）。带别名表归一（canon）时，
  // 两种写法算同一个人，occ 才不会因为换了写法从 1 重新数（套会轮错）。
  const norm = typeof canon === 'function' ? (value) => name(canon(value)) : name
  const state = new Map()
  const findState = (who) => {
    for (const [key, st] of state) if (sameWho(key, who)) return st
    return null
  }
  const step = (who, outfit) => {
    const group = kindGroupOf(outfit)
    if (!who || !group) return 0
    let st = findState(who)
    if (!st) {
      st = { group: '', occ: 0, counts: {} }
      state.set(who, st)
    }
    if (st.group === group) return st.occ
    const next = Number((st.counts && st.counts[group]) || 0) + 1
    if (!st.counts) st.counts = {}
    st.counts[group] = next
    st.group = group
    st.occ = next
    return next
  }
  for (const turnRows of Array.isArray(history) ? history : []) {
    for (const row of Array.isArray(turnRows) ? turnRows : []) {
      if (!row) continue
      step(norm(row.person), cleanOutfitName(row.outfit))
    }
  }
  const out = []
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue
    const who = norm(row.person)
    const group = kindGroupOf(cleanOutfitName(row.outfit))
    const occ = step(who, row.outfit)
    out.push(group ? { ...row, occ } : { ...row })
  }
  return out
}

/** 读这局在这一层之前各层存下来的 changes 数组，再去 assignOutfitOcc（读盘失败原样返回） */
export async function attachOutfitOcc(gameId, turn, rows, canon) {
  const gid = str(gameId)
  const upto = Number(turn) || 0
  if (!gid || !upto) return rows
  try {
    const doc = await readDoc()
    const table = doc.games[gid] || {}
    const keys = Object.keys(table)
      .filter(key => /^\d+$/.test(key) && Number(key) < upto)
      .map(Number)
      .sort((a, b) => a - b)
    const history = keys.map((key) => {
      const plan = table[String(key)]
      if (!plan || plan.accepted === false) return []
      return Array.isArray(plan.changes) ? plan.changes : []
    })
    return assignOutfitOcc(history, rows, canon)
  } catch { return rows }
}

/** 面板「清空这一局」/ 换卡后清干净用 */
export async function clearGameOutfit(gameId) {
  const gid = str(gameId)
  return serial(async () => {
    const doc = await readDoc()
    if (doc.games[gid]) delete doc.games[gid]
    await writeDoc(doc)
    return true
  })
}

/**
 * 【本轮着装】那段提示词。规则正文跟音乐一样是**调参**，所以控制台里可以直接看、改、存。
 *
 * 什么能改、什么是死的：
 *   · 能改：判断规则（场合怎么认、什么时候该交、要不要每层都交一条 at 空的）
 *   · 死着（拼在最后、不放进可编辑区）：
 *       - 工具名
 *       - at 必须逐字抄正文 —— 客户端靠它定位到第几拍，抄错还能模糊对，改写就全落空
 *       - 套名必须逐字照抄清单 —— 自造的名字前端取不到图，整层退回默认套
 *   · 套清单由插件按素材库真实内容生成（用户改不了库，让模型看见真实的库才有意义），
 *     用 {{套}} 可以把它嵌到正文任意位置；不写就自动放在正文前面。
 */
const TAIL = [
  '调用 vn_outfit_submit 交回，只交上面说过的字段。',
  '所有 at 都要**从正文里逐字抄 8~20 个字**（她换好衣服的那一句），不要改写、不要加引号。',
  '例外只有一个：写「这一层开头就是这套」那一条，at 留空。',
  'outfit 必须从上面清单里逐字照抄一个名字，不要自己编、不要加书名号或括号。',
]

export const OUTFIT_RULES = [
  '这一块只管「这一层谁穿着什么」。谁在说话、什么心情、放什么音乐由别的任务负责，这里不要重复。',
  '只写正文里**已经发生**的更换，不要因为「接下来要出门」就提前换。',
  '',
  '需要的时候调用 vn_outfit_submit 交一次：',
  '· changes —— 最多 6 条，每条 { person, outfit, at }',
  '  · person 用正文里的叫法，和台词标注的说话人写法保持一致',
  '  · outfit 从清单的 9 个**类别**里挑一个，逐字照抄；要指定某一身就写类里的具体套名（外出02）',
  '    · 写类别名（外出）= 插件在这一类里替你挑一套：同一次场合不换，下次出门换另一套',
  '      —— 想让这一场就穿某一身（比如泳池只穿泳衣），写具体那个套名',
  '    · 清单里标「这一类还没有图」的（正装 / 睡衣），写了会退回默认套；剧情到了这种场合照写，别换别的类',
  '  · at 照抄「她换好之后」的那一句原文；**这一层开头就是这套时 at 留空**',
  '',
  '什么时候要交：',
  '· 每层开头都给在场的人交一条 at 空的当前着装 —— 上一层的衣服在这一层多半已经不对了',
  '  （在家是居家服，下一层直接到学府，只给这条也能立刻换过来）',
  '· 正文里出现换衣服的动作：换上、脱下、披上、裹着、只剩、套上 → 交一条，at 写那一句',
  '· 进了要换装的场合（泳池、浴室、床上、就寝）→ 交一条',
  '· 一个人可以在同一层里交多条：早上校服、回家居家服，各钉在各句上',
  '',
  '平稳延续、整层没换也没进新场合，就不必调用；交了但一个人都没换，给 keep = true。',
  '和台词标注、变量一起交即可（结算的第 1 批），不要等到变量提交之后 —— 那之后本轮就封盘了。',
].join('\n')

/** 能在自己那份规则里写的占位符。没写 {{套}} 就自动把清单放在正文前面 */
export const OUTFIT_PLACEHOLDERS = [
  { token: '{{套}}', hint: '这一局素材库里真实的服装套清单（插件按素材库生成，改不了）', alias: '{{brief}}' },
]

/** 占位符替换。{{套}} 被用掉之后就不再单独插一段清单 */
export function fillOutfitRules(rules, brief) {
  const body = str(rules) || OUTFIT_RULES
  const usedBrief = /\{\{\s*(套|brief)\s*\}\}/i.test(body)
  const filled = body.replace(/\{\{\s*(套|brief)\s*\}\}/gi, brief || '（读不到素材库，这一块跳过）')
  return { filled, usedBrief }
}

/**
 * 真正发给模型的那段文字。
 * @param {string} brief 套清单（插件按素材库真实内容生成，用户改不了库所以不给他改）
 * @param {string} [rules] 用户存的那份规则；不传 / 空串 = 内置
 */
export function buildOutfitSection(brief, rules) {
  const { filled, usedBrief } = fillOutfitRules(rules, brief)
  const lines = ['【本轮着装】']
  if (!usedBrief) lines.push(brief || '（读不到素材库，这一块跳过）', '')
  lines.push(filled, '', ...TAIL)
  return lines.join('\n')
}

/** 控制台那块要的全部东西：内置那份、自己那份、占位符说明、以及当前拼出来的成品 */

