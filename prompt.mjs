/**
 * 【本轮音乐】那段提示词，以及它的「多版本」。
 *
 * 为什么要把提示词搬出来：
 *   原来的规则写死在 index.mjs 里，想调「模型该多重情绪、多重地点、什么时候算换场」
 *   只能改代码 —— 改一次要重启宿主、还改不回上一版。这段文字其实是**调参**，
 *   不是逻辑，应该像预设一样能存几套、切着用、对比效果。
 *
 * 什么能改、什么是死的：
 *   · 能改：规则正文（情绪/地点/主题怎么判、什么时候换、sfx 怎么点名…）
 *   · 死着：`at` 必须逐字抄正文 —— 这条是定位的根基（客户端靠它找第几拍），
 *     用户把它删掉，整套音效和换场就会全部落空，所以拼在最后、不放进可编辑区。
 *   · 素材库摘要由插件生成（用户改不了库，让模型看见真实的库才有意义），
 *     用 {{库}} 可以把它嵌到正文任意位置；不写就自动放在正文前面。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BGM_GROUPS, BGM_LABEL, MOMENTS } from './library.mjs'
import { HERE, VN_DIR } from './userdata.mjs'

// 测试可以指到临时文件，别把用户存的那几套覆盖掉
// 2.62.0：预设搬去 data/tavern-visual-novel/prompts/audio.json；旧位置只读兜底
const STORE = process.env.DSH_VN_PROMPT_STORE || join(VN_DIR, 'prompts', 'audio.json')
const LEGACY_STORE = join(HERE, 'prompts', 'audio.json')

/** 内置那套的 id。它不是文件里的一条，永远存在、不能删、不能改 */
export const BUILTIN_ID = 'builtin'
export const MAX_TEXT = 8000
export const MAX_PRESETS = 30
const MAX_NAME = 40

/** 固定尾段：定位的根基，任何预设都盖不掉 */
const TAIL = [
  '调用 vn_audio_submit 交回结构化结果，只交上面说过的字段；情绪组必须六个里选一个。',
  '所有 at 都要**从正文里逐字抄 8~20 个字**（那条动作 / 转折所在的那句话），不要改写、不要加引号。',
  '例外只有一个：scene 里那条「层首」的 at 要留空。',
]

/**
 * 默认规则。改了它，所有没选自定义预设的人都会跟着变 —— 所以动之前先想清楚，
 * 改坏了用户也没法退回上一版（他们手里只有当前这一份文本）。
 */
export const DEFAULT_RULES = [
  '这一块只管「声音和画面背景」，台词是谁说的、什么情绪由另一个任务负责，这里不要重复。',
  '只按正文里**已经发生**的事判断，不要因为「接下来可能会」就提前换曲。',
  '',
  '需要换的时候调用 vn_audio_submit 交一次：',
  '· bgm.mood —— 这一段的主情绪，六选一：{{情绪组}}',
  '· bgm.place —— 这一段主要发生在哪（用正文里的叫法）',
  '· bgm.theme —— 这一段的视角人物或情感中心，没有就留空；库里有他的主题曲时会优先放',
  '· bgm.adult —— 明确的成人 / 情爱场面写 true。它会压过别的情绪，这一项只由你判断',
  '· bgm.changes —— 一层里情绪明显转折时给，最多 3 条，每条 { at, mood }',
  '· env.place —— 环境声所在的地方（街上、酒馆、林子里），安静的地方也照写',
  '· sfx —— 正文里真实发生的动作声（摔杯、开门、脚步、雨），最多 3 条，每条 { at, kind }',
  '  kind 尽量用上面「按动作名」那行里出现过的叫法；库里没有的，会退回按情绪的那一个',
  '· scene —— 这一层画面换了地方或时段时给，最多 3 条，每条 { at, place, moment }',
  '  at 留空 = 这一层的开头就在这里（一层里走过去了才用）；中途换场才写 at（换场后第一句原文）',
  '  只换了时段（天黑了）也可以只写 moment，地点会沿用这一层的',
  '  整层都在同一个地方、也没换时段就不要交这一项',
  '  时段写法：{{时段}}',
  '',
  '平稳延续就不必调用；确实没变化又交了，就给 bgm.keep = true。',
  '和台词标注、变量一起交即可，不用等前面的结果。',
].join('\n')

export const PLACEHOLDERS = [
  { token: '{{库}}', hint: '素材库摘要（情绪组 / 地点 / 角色主题 / 环境音 / 音效）', alias: '{{brief}}' },
  { token: '{{情绪组}}', hint: 'happy(开心) / tense(紧张) / sad(悲伤) / angry(愤怒) / love(亲密) / calm(平静)' },
  { token: '{{时段}}', hint: '清晨 / 上午 / 中午 / 下午 / 傍晚 / 夜晚 / 深夜' },
]

function text(value) {
  return value === null || value === undefined ? '' : String(value)
}

function clampPreset(item) {
  if (!item || typeof item !== 'object') return null
  const id = text(item.id).replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 40)
  if (!id || id === BUILTIN_ID) return null
  return {
    id,
    name: (text(item.name).trim() || '未命名').slice(0, MAX_NAME),
    text: text(item.text).slice(0, MAX_TEXT),
    savedAt: Number(item.savedAt) || 0,
  }
}

/** 读 `prompts/audio.json`。文件坏了 / 没写过都当「只有内置那套」 */
export async function readStore() {
  try {
    let parsed
    try {
      parsed = JSON.parse(await readFile(STORE, 'utf8'))
    } catch (error) {
      if (error && error.code === 'ENOENT' && STORE !== LEGACY_STORE) parsed = JSON.parse(await readFile(LEGACY_STORE, 'utf8'))
      else throw error
    }
    const presets = (Array.isArray(parsed && parsed.presets) ? parsed.presets : [])
      .map(clampPreset)
      .filter(Boolean)
      .slice(0, MAX_PRESETS)
    const activeId = text(parsed && parsed.activeId)
    return {
      activeId: activeId === BUILTIN_ID || presets.some(item => item.id === activeId) ? activeId : BUILTIN_ID,
      presets,
    }
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      console.warn('[dsh-tavern-visual-novel] 读提示词预设失败:', error.message)
    }
    return { activeId: BUILTIN_ID, presets: [] }
  }
}

async function writeStore(store) {
  try {
    await mkdir(dirname(STORE), { recursive: true })
    await writeFile(STORE, JSON.stringify({ activeId: store.activeId, presets: store.presets }, null, 2), 'utf8')
    return true
  } catch (error) {
    console.warn('[dsh-tavern-visual-novel] 写提示词预设失败:', error.message)
    return false
  }
}

/** 当前生效的规则正文；预设被删 / 文件丢了都退回内置 */
export async function activeRules() {
  const store = await readStore()
  if (store.activeId === BUILTIN_ID) return DEFAULT_RULES
  const hit = store.presets.find(item => item.id === store.activeId)
  return hit && hit.text.trim() ? hit.text : DEFAULT_RULES
}

/**
 * 存一套。带 id 就是改那一条（不存在则新建），不带 id 就是新建。
 * 返回整份 store，面板直接拿去重画，省一次读盘。
 */
export async function savePreset({ id, name, text: body } = {}) {
  const store = await readStore()
  const clean = text(body).slice(0, MAX_TEXT)
  const wanted = text(id).replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 40)
  const label = (text(name).trim() || '未命名').slice(0, MAX_NAME)
  const now = Date.now()
  const hit = wanted && wanted !== BUILTIN_ID ? store.presets.find(item => item.id === wanted) : null
  if (hit) {
    hit.name = label
    hit.text = clean
    hit.savedAt = now
  } else {
    if (store.presets.length >= MAX_PRESETS) {
      return { ok: false, error: `最多存 ${MAX_PRESETS} 套，先删掉几套再存`, ...store }
    }
    store.presets.push({ id: 'p' + now.toString(36), name: label, text: clean, savedAt: now })
    // 新建的自动切过去：刚存完就想看效果，不该还要再点一次「用这套」
    store.activeId = store.presets[store.presets.length - 1].id
  }
  if (!store.presets.some(item => item.id === store.activeId)) store.activeId = BUILTIN_ID
  await writeStore(store)
  return { ok: true, ...store }
}

export async function deletePreset(id) {
  const store = await readStore()
  const wanted = text(id)
  store.presets = store.presets.filter(item => item.id !== wanted)
  if (!store.presets.some(item => item.id === store.activeId)) store.activeId = BUILTIN_ID
  await writeStore(store)
  return { ok: true, ...store }
}

export async function usePreset(id) {
  const store = await readStore()
  const wanted = text(id)
  store.activeId = wanted === BUILTIN_ID || store.presets.some(item => item.id === wanted) ? wanted : BUILTIN_ID
  await writeStore(store)
  return { ok: true, ...store }
}

/** 占位符替换。{{库}} 被用掉之后就不再单独插一段素材库 */
export function fillRules(rules, brief) {
  const body = text(rules).trim() || DEFAULT_RULES
  const groupText = BGM_GROUPS.map(group => `${group}(${BGM_LABEL[group] || group})`).join(' / ')
  const usedBrief = /\{\{\s*(库|brief)\s*\}\}/i.test(body)
  const filled = body
    .replace(/\{\{\s*(库|brief)\s*\}\}/gi, brief || '（读不到）')
    .replace(/\{\{\s*情绪组\s*\}\}/g, groupText)
    .replace(/\{\{\s*时段\s*\}\}/g, MOMENTS.join(' / '))
  return { filled, usedBrief }
}

/** 真正发给模型的那段文字 */
export function buildSection(brief, rules) {
  const { filled, usedBrief } = fillRules(rules, brief)
  const lines = ['【本轮音乐】']
  if (!usedBrief) lines.push('素材库里现在有：', brief || '（读不到）', '')
  lines.push(filled, '', ...TAIL)
  return lines.join('\n')
}

/** 面板要的全部东西：两份候选、占位符说明、以及当前这套拼出来的成品 */
export async function panelState(brief) {
  const store = await readStore()
  const active = store.presets.find(item => item.id === store.activeId)
  const activeText = active && active.text.trim() ? active.text : DEFAULT_RULES
  return {
    activeId: store.activeId,
    presets: store.presets,
    builtin: { id: BUILTIN_ID, name: '默认（内置）', text: DEFAULT_RULES },
    placeholders: PLACEHOLDERS,
    limits: { maxText: MAX_TEXT, maxPresets: MAX_PRESETS },
    activeText,
    section: buildSection(brief, activeText),
  }
}
