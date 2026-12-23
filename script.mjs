/**
 * 台词解析内核。
 *
 * 这份代码**复制自配音插件** `dsh-tavern-voice/cast-lines.mjs`（同步版本 2.3.5），
 * 不是引用、也不通过 callHost 调它 —— 目的就是「别人没装配音插件，视觉小说也要有同样的标注质量」。
 *
 * 为什么复制而不是引用：
 *   · 两套拆句规则必须一模一样，否则同一层正文在两个插件里切出来的句子数不同，
 *     配音按 A 切、视觉小说按 B 切，翻页就会「念到一半换页」。
 *   · 引用等于硬依赖，没装就废；复制之后两边各自能活。
 *
 * 代价（必须知道）：配音插件以后改切段规则 / 扩充情绪表，这里**不会自动跟着变**。
 * 改的时候两边一起改，改完把 SYNC_VERSION 往上带一位。
 *
 * 分工（重要）：
 *   · 结算标注（settlementSection + settlementTool）两个插件**只能有一个在跑**，
 *     否则模型会被要求标两次。谁跑由 index.mjs 里的 probeVoicePlugin() 决定。
 *   · 不管谁标的，产出的文件格式是一致的：{ [turn]: [{ index, quote, speaker, emotion }] }。
 */
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HERE, VN_DIR } from './userdata.mjs'

export const SYNC_VERSION = 'voice-2.3.5'

// 2.62.0：标注搬去 data/tavern-visual-novel/lines（更新插件不会丢）；旧位置只读兜底
const LINES_DIR = join(VN_DIR, 'lines')
const LEGACY_LINES_DIR = join(HERE, 'lines')

/** 与 Tavern 官方 findTavernQuoteRanges 完全一致的引号配对 */
const QUOTE_RE = /"[^"\r\n]+"|“[^”\r\n]+”|«[^»\r\n]+»|「[^」\r\n]+」|『[^』\r\n]+』|＂[^＂\r\n]+＂/g

const MAX_LINES = 60

/** 官方台词情绪表，标注只能从这里挑 */
export const EMOTIONS = ['admiration', 'amusement', 'anger', 'annoyance', 'approval', 'caring',
  'confusion', 'curiosity', 'desire', 'disappointment', 'disapproval', 'disgust',
  'embarrassment', 'excitement', 'fear', 'gratitude', 'grief', 'joy',
  'love', 'nervousness', 'neutral', 'optimism', 'pride', 'realization',
  'relief', 'remorse', 'sadness', 'surprise']

/** 按正文顺序抽出每句台词（不含引号） */
export function extractQuotes(text) {
  const out = []
  if (typeof text !== 'string' || !text) return out
  for (const match of text.matchAll(QUOTE_RE)) {
    const inner = match[0].slice(1, -1).trim()
    if (!inner) continue
    out.push(inner)
    if (out.length >= MAX_LINES) break
  }
  return out
}

/** 念出来的文本里不该有这些：markdown 记号、HTML 标签、引用的括号 */
function plainText(text) {
  return String(text || '')
    .replace(/<[^>]{1,200}>/g, ' ')
    .replace(/`{1,3}([^`\n]*)`{1,3}/g, '$1')
    .replace(/\*\*([^*\n]*)\*\*/g, '$1')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1$2')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 旁白段太长就按句切开：先按句末标点，凑到约 120 字一段 */
const NARRATION_MAX = 120
function splitNarration(text) {
  const clean = plainText(text)
  if (!clean) return []
  const rough = clean.split(/(?<=[。！？!?…；;])\s*/).filter(Boolean)
  const out = []
  let buffer = ''
  for (const piece of rough) {
    if (!piece.trim()) continue
    if (buffer && (buffer + piece).length > NARRATION_MAX) {
      out.push(buffer)
      buffer = piece
    } else {
      buffer += piece
    }
  }
  if (buffer) out.push(buffer)
  return out
}

/**
 * 按正文顺序把整层切成台词段与旁白段。台词段还没填 speaker/emotion，等标注回来再补。
 * 与配音插件同名同行为 —— 两边切出来的段数必须一致。
 */
export function splitSegments(text) {
  const out = []
  if (typeof text !== 'string' || !text) return out
  let at = 0
  let index = 0
  for (const match of text.matchAll(QUOTE_RE)) {
    if (index >= MAX_LINES) break
    const start = match.index || 0
    for (const piece of splitNarration(text.slice(at, start))) {
      out.push({ kind: 'narration', text: piece, speaker: '', emotion: 'neutral' })
    }
    const inner = match[0].slice(1, -1).trim()
    if (inner) {
      index += 1
      out.push({ kind: 'line', index, text: inner, speaker: '', emotion: 'neutral' })
    }
    at = start + match[0].length
  }
  for (const piece of splitNarration(text.slice(at))) {
    out.push({ kind: 'narration', text: piece, speaker: '', emotion: 'neutral' })
  }
  return out
}

/* ---------------- 存盘：一局一份，跟配音插件同样的格式 ---------------- */

function safeId(value) {
  return String(value || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'unknown'
}

function linesFile(gameId) {
  return join(LINES_DIR, safeId(gameId) + '.json')
}

function segmentsFile(gameId) {
  return join(LINES_DIR, safeId(gameId) + '-segments.json')
}

function looksFile(gameId) {
  return join(LINES_DIR, safeId(gameId) + '-looks.json')
}

async function readJson(file, fallback, legacyFile = '') {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch (error) {
    if (error && error.code === 'ENOENT' && legacyFile && legacyFile !== file) {
      try {
        const parsed = JSON.parse(await readFile(legacyFile, 'utf8'))
        return parsed && typeof parsed === 'object' ? parsed : fallback
      } catch { /* 旧位置也没有：走 fallback */ }
    }
    if (error && error.code !== 'ENOENT') {
      console.warn('[dsh-tavern-visual-novel] 读标注失败:', error.message)
    }
    return fallback
  }
}

function legacyOf(file) {
  return join(LEGACY_LINES_DIR, basename(file))
}

async function writeJson(file, data) {
  try {
    await mkdir(LINES_DIR, { recursive: true })
    await writeFile(file, JSON.stringify(data), 'utf8')
    return true
  } catch (error) {
    console.warn('[dsh-tavern-visual-novel] 写标注失败:', error.message)
    return false
  }
}

/** { [turn]: [{ index, quote, speaker, emotion }] } */
export function readLines(gameId) {
  return readJson(linesFile(gameId), {}, legacyOf(linesFile(gameId)))
}

export function readSegments(gameId) {
  return readJson(segmentsFile(gameId), {}, legacyOf(segmentsFile(gameId)))
}

export async function writeTurnLines(gameId, turn, lines) {
  const all = await readLines(gameId)
  all[String(turn)] = Array.isArray(lines) ? lines : []
  await writeJson(linesFile(gameId), all)
  return all
}

export async function writeTurnSegments(gameId, turn, segments) {
  const all = await readSegments(gameId)
  all[String(turn)] = Array.isArray(segments) ? segments : []
  await writeJson(segmentsFile(gameId), all)
  return all
}

/**
 * 临时路人的外观线索（2.56.0）：{ [turn]: [{ name, look }] }。
 * 跟标注同一次 `vn_cast_submit` 交回来，单独存一份，不动原来的 lines 形状。
 */
export function readLooks(gameId) {
  return readJson(looksFile(gameId), {}, legacyOf(looksFile(gameId)))
}

export async function writeTurnLooks(gameId, turn, looks) {
  const all = await readLooks(gameId)
  all[String(turn)] = Array.isArray(looks) ? looks : []
  await writeJson(looksFile(gameId), all)
  return all
}

/** 这一局有没有标过任何一层 */
export async function hasAnyLines(gameId) {
  const all = await readLines(gameId)
  return Object.keys(all).length > 0
}

/* ---------------- 校验：标注还对得上这一版正文吗 ---------------- */

/**
 * 一层正文可能被重写 / 回退 / 切版本，而标注还停在旧版本上。
 * 不对就整层作废（宁可当没标过，也不要张冠李戴）。
 *
 * 做法：把标注里的台词按顺序在正文里找（子串，允许中间有别的字），
 * 命中率 ≥ 80% 才采信。命中率低就返回 ok:false，让上层退回「按正文自己猜」。
 */
export function verifyLines(lines, text) {
  const rows = Array.isArray(lines) ? lines : []
  if (!rows.length) return { ok: false, hit: 0, total: 0, rate: 0, why: '这一层没有标注' }
  const source = String(text || '')
  if (!source.trim()) return { ok: false, hit: 0, total: rows.length, rate: 0, why: '正文是空的' }
  let cursor = 0
  let hit = 0
  for (const row of rows) {
    const quote = String((row && (row.quote || row.text)) || '').trim()
    if (!quote) continue
    const at = source.indexOf(quote, cursor)
    if (at >= 0) {
      hit += 1
      cursor = at + quote.length
    }
  }
  const rate = hit / rows.length
  return {
    ok: rate >= 0.8,
    hit,
    total: rows.length,
    rate: Math.round(rate * 100) / 100,
    why: rate >= 0.8 ? '对得上' : `标注与正文不符（${hit}/${rows.length}）`,
  }
}

/** 标注 → 客户端画页面要的形状。与 vnBeats 里「有标注」那条分支的入参一致 */
export function rowsFromSegments(segments) {
  return (Array.isArray(segments) ? segments : [])
    .filter(item => item && item.kind === 'line' && item.text)
    .map(item => ({
      quote: String(item.text),
      speaker: String(item.speaker || ''),
      emotion: String(item.emotion || 'neutral'),
    }))
}

/** 目录里有没有任何一局的标注（体检用） */
export async function linesCatalog() {
  const seen = new Map()
  for (const dir of [LINES_DIR, LEGACY_LINES_DIR]) {
    try {
      const names = (await readdir(dir)).filter(n => n.endsWith('.json')
        && !n.endsWith('-segments.json') && !n.endsWith('-looks.json') && !n.startsWith('_'))
      for (const n of names) {
        const gameId = n.replace(/\.json$/, '')
        if (seen.has(gameId)) continue
        const info = await stat(join(dir, n)).catch(() => null)
        seen.set(gameId, { gameId, at: info ? info.mtimeMs : 0 })
      }
    } catch { /* 这个目录还没有，跳过 */ }
  }
  return [...seen.values()]
}
