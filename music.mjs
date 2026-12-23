/**
 * 本轮音乐：模型在结算里交回来的那份计划。
 *
 * 为什么单独一个文件、不写进 MVU 的变量：
 *   · 变量（stat_data）的结构是角色卡定的，往里塞一块「音乐」要改卡，换张卡就得再改一次；
 *   · 音乐是**显示层**的决定，不是剧情状态，回退 / 切版本时不该跟着变量一起回滚。
 * 所以跟台词标注（lines/）放一起，一局一份、一层一条。
 *
 * 存的东西刻意「不落地」：模型只给语义（情绪组、地点、角色、动作），
 * 具体哪首歌由 index.mjs 用文件名规则挑。这样模型不用知道库里有啥，
 * 也不会因为编了一个不存在的文件名把整层搞成静音。
 *
 * 形状：
 *   { [turn]: { bgm, env, sfx[], scene[], savedAt } }
 *   bgm:   { mood, place, theme, adult, keep, changes: [{ at, mood }] }
 *   env:   { place }
 *   sfx:   [{ at, kind }]
 *   scene: [{ at, place, moment }]
 *   at 都是「正文里的原文片段」，客户端用它定位到第几拍（跟 CG 的 anchor 同一套）。
 *   scene 的 at 允许留空 —— 那是「这一层的开头就在这里」，不是漏写。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bgmGroupOf } from './library.mjs'
import { HERE, VN_DIR } from './userdata.mjs'

// 2.62.0：配乐记录搬去 data/tavern-visual-novel/music；旧位置只读兜底
const MUSIC_DIR = join(VN_DIR, 'music')
const LEGACY_MUSIC_DIR = join(HERE, 'music')
// 配乐设置（2.57.0）：模型配乐开关 + 「指定这一层放哪首」。跟 vn-outfit.json / vn-options.json
// 一样放数据根（插件目录只放代码）；测试用 DSH_TAVERN_DATA_DIR / DSH_VN_MUSIC_FILE 指到临时目录。
const DATA_ROOT = String(process.env.DSH_TAVERN_DATA_DIR || '').trim() || join(HERE, '..', '..')
const SETTINGS_FILE = String(process.env.DSH_VN_MUSIC_FILE || '').trim() || join(DATA_ROOT, 'vn-music.json')

/** 一层里最多几条转折 / 音效 / 换场。再多就不是「一层」了，是手写的剧本 */
export const MAX_CHANGES = 3
export const MAX_SFX = 3
export const MAX_SCENE = 3

/** at 只留一行短的：模型偶尔会把整段贴进来，截断比整段丢给客户端好 */
const MAX_AT = 60
const MAX_NAME = 24

function str(value) {
  return value === null || value === undefined ? '' : String(value).trim()
}

/** 一行、去引号、截断。模型爱把 at 写成「“他把杯子摔了”」 */
export function cleanAt(value) {
  const text = str(value)
    .replace(/^[「『“"'‘]+/, '')
    .replace(/[」』”"'’]+$/, '')
    .replace(/\s+/g, ' ')
  return text.slice(0, MAX_AT)
}

function name(value) {
  return str(value).replace(/\s+/g, ' ').slice(0, MAX_NAME)
}

/**
 * 情绪一律落到六个组名上。
 *
 * 模型偶尔会自造词（「excited」「nostalgic」）或写中文（「忧虑」）。前者认不出，
 * 挑曲时等同于没写，但留着会让整块看着「合格」—— 面板显示有计划、实际挑不到，
 * 排查时最费劲。所以认不出就丢掉，让这一层老实退回按地点 / 情绪投票的老路。
 */
function group(value) {
  return bgmGroupOf(name(value)) || ''
}

function list(value) {
  return Array.isArray(value) ? value : []
}

function truthy(value) {
  if (value === true) return true
  return /^(是|对|true|1|yes|y)$/i.test(str(value))
}

/**
 * 模型的原始参数 → 能存、能用的形状。
 * 只保留认得的字段，多余的全丢：模型偶尔会自由发挥，多出来的键留着只会以后让人误读。
 * 整块都是空的返回 null（= 这一层没有计划，调用方走原来的算法）。
 */
export function cleanPlan(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}

  const bgmSrc = src.bgm && typeof src.bgm === 'object' ? src.bgm : null
  let bgm = null
  if (bgmSrc) {
    const changes = list(bgmSrc.changes)
      .slice(0, MAX_CHANGES)
      .map(item => ({ at: cleanAt(item && item.at), mood: group(item && item.mood) }))
      .filter(item => item.mood)
    const value = {
      mood: group(bgmSrc.mood),
      place: name(bgmSrc.place),
      theme: name(bgmSrc.theme),
      adult: truthy(bgmSrc.adult),
      keep: truthy(bgmSrc.keep),
      changes,
    }
    if (value.mood || value.place || value.theme || value.adult || value.keep || changes.length) bgm = value
  }

  const envSrc = src.env && typeof src.env === 'object' ? src.env : null
  const env = envSrc && name(envSrc.place) ? { place: name(envSrc.place) } : null

  const sfx = list(src.sfx)
    .slice(0, MAX_SFX)
    .map(item => ({ at: cleanAt(item && item.at), kind: name(item && item.kind) }))
    .filter(item => item.at)

  const scene = list(src.scene)
    .slice(0, MAX_SCENE)
    .map(item => ({ at: cleanAt(item && item.at), place: name(item && item.place), moment: name(item && item.moment) }))
    // at 留空 = 层首，不是漏写。
    //
    // 以前这里要求 must be `at` 且带地点，于是「这一层开头在街上」这种行会被当废行丢掉，
    // 层首只能用变量里那个地点 —— 而变量记的是**结算之后**的状态，一层里从酒馆走到街上时，
    // 开头那张图会直接是街景，等于提前剧透。所以放行 at 为空，只要求说了地点或时段。
    .filter(item => item.place || item.moment)

  if (!bgm && !env && !sfx.length && !scene.length) return null
  return { bgm, env, sfx, scene, savedAt: Date.now() }
}

/** 只认 ASCII 安全的名字，跟 script.mjs 的 safeId 一致 */
function safeId(value) {
  return String(value || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'unknown'
}

function fileOf(gameId) {
  return join(MUSIC_DIR, safeId(gameId) + '.json')
}

async function readJson(file, fallback, legacyFile = '') {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch (error) {
    if (error && error.code === 'ENOENT' && legacyFile) {
      try {
        const parsed = JSON.parse(await readFile(legacyFile, 'utf8'))
        return parsed && typeof parsed === 'object' ? parsed : fallback
      } catch { /* 旧位置也没有：走 fallback */ }
    }
    if (error && error.code !== 'ENOENT') {
      console.warn('[dsh-tavern-visual-novel] 读音乐计划失败:', error.message)
    }
    return fallback
  }
}

async function writeJson(file, data) {
  try {
    await mkdir(MUSIC_DIR, { recursive: true })
    await writeFile(file, JSON.stringify(data), 'utf8')
    return true
  } catch (error) {
    console.warn('[dsh-tavern-visual-novel] 写音乐计划失败:', error.message)
    return false
  }
}

export function readMusic(gameId) {
  const file = fileOf(gameId)
  return readJson(file, {}, join(LEGACY_MUSIC_DIR, file.split(/[\\/]/).pop() || ''))
}

export async function readTurnMusic(gameId, turn) {
  if (!gameId || !turn) return null
  const all = await readMusic(gameId)
  const plan = all[String(turn)]
  return plan && typeof plan === 'object' ? plan : null
}

/**
 * 最近一次真交过计划的层号。
 *
 * 为什么需要：面板默认看「最新一层」，但模型可以不调用工具（平稳延续）。
 * 那时候这一层什么都没有，面板只会写一句「这一层没有音乐计划」——
 * 而人想看的是「上一次它到底交了什么、为什么挑成那样」。
 * 只在面板请求里回退，正文那条路继续老实返回 has:false（否则会拿旧计划重播）。
 */
export async function latestPlanTurn(gameId) {
  if (!gameId) return 0
  const all = await readMusic(gameId)
  const turns = Object.keys(all)
    .filter(key => /^\d+$/.test(key) && all[key] && typeof all[key] === 'object')
    .map(Number)
    .sort((a, b) => b - a)
  return turns[0] || 0
}

export async function writeTurnMusic(gameId, turn, plan) {
  const all = await readMusic(gameId)
  all[String(turn)] = plan
  // 只留最近 200 层：一局几百层的对话，文件也不该无限长
  const keys = Object.keys(all).filter(key => /^\d+$/.test(key)).map(Number).sort((a, b) => a - b)
  for (const key of keys.slice(0, Math.max(0, keys.length - 200))) delete all[String(key)]
  await writeJson(fileOf(gameId), all)
  return all
}

/** 这一局有没有任何一层留下过计划（面板 / 体检用） */
export async function hasAnyMusic(gameId) {
  const all = await readMusic(gameId)
  return Object.keys(all).length > 0
}

/* ---------- 配乐设置（2.57.0）：模型配乐开关 + 指定这一层放哪首 ----------
 *
 * 形状（data/vn-music.json）：
 *   { on: true | false | null, manual: { [gameId]: { [turn]: { file, at } } } }
 *   · on 是 boolean 时优先于 config.json 的 musicPlan；null / 缺省 = 跟 config.json 走（默认开）。
 *   · file 是 BGM 的相对路径（跟计划里 bgm[].file 同一个写法，能直接交给 assetUrl）。
 * 为什么要单独一份：config.json 只在启动时读一次，改完得退托盘重开；配乐页上的开关
 * 和「指定」必须点了立刻生效（跟 vn-outfit.json 的 on 同理）。
 */
function emptySettings() {
  return { on: null, manual: {} }
}

let settingsChain = Promise.resolve()
function serialSettings(job) {
  const next = settingsChain.then(job, job)
  settingsChain = next.then(() => undefined, () => undefined)
  return next
}

async function readSettings() {
  try {
    const parsed = JSON.parse(await readFile(SETTINGS_FILE, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return emptySettings()
    return {
      on: typeof parsed.on === 'boolean' ? parsed.on : null,
      manual: parsed.manual && typeof parsed.manual === 'object' ? parsed.manual : {},
    }
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      console.warn('[dsh-tavern-visual-novel] 读配乐设置失败:', error.message)
    }
    return emptySettings()
  }
}

async function writeSettings(doc) {
  try {
    await mkdir(dirname(SETTINGS_FILE), { recursive: true })
    const tmp = SETTINGS_FILE + '.tmp'
    await writeFile(tmp, JSON.stringify(doc), 'utf8')
    await rename(tmp, SETTINGS_FILE)
    return true
  } catch (error) {
    console.warn('[dsh-tavern-visual-novel] 写配乐设置失败:', error.message)
    return false
  }
}

/** 读「模型配乐」开关：true / false / null（没设过 → 跟 config.json 的 musicPlan 走） */
export async function readMusicOn() {
  return (await readSettings()).on
}

/** 存「模型配乐」开关。传 true 开 / false 关 */
export async function setMusicOn(on) {
  return serialSettings(async () => {
    const doc = await readSettings()
    doc.on = on === true
    await writeSettings(doc)
    return doc.on
  })
}

/** 这一层手动指定了哪首 BGM（没指定 → null） */
export async function readMusicPick(gameId, turn) {
  const gid = str(gameId)
  const no = Number(turn) || 0
  if (!gid || !no) return null
  const doc = await readSettings()
  const row = doc.manual[gid] && doc.manual[gid][String(no)]
  const file = row && typeof row === 'object' ? str(row.file) : ''
  return file ? { file } : null
}

/** 指定这一层的 BGM（file 传空串 = 取消指定）。返回存下的路径（空串 = 已取消） */
export async function setMusicPick(gameId, turn, file) {
  const gid = str(gameId)
  const no = Number(turn) || 0
  if (!gid || !no) return ''
  return serialSettings(async () => {
    const doc = await readSettings()
    if (!doc.manual[gid] || typeof doc.manual[gid] !== 'object') doc.manual[gid] = {}
    const rows = doc.manual[gid]
    const clean = str(file)
    if (!clean) delete rows[String(no)]
    else rows[String(no)] = { file: clean, at: Date.now() }
    // 跟计划一样每局只留最近 200 层
    const keys = Object.keys(rows).filter(key => /^\d+$/.test(key)).map(Number).sort((a, b) => a - b)
    for (const key of keys.slice(0, Math.max(0, keys.length - 200))) delete rows[String(key)]
    if (!Object.keys(rows).length) delete doc.manual[gid]
    await writeSettings(doc)
    return clean
  })
}
