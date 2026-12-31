/* 素材库内核（M2）。
 *
 * 只做四件事，别的都不管：
 *   1. 目录：assets/library/{_shared,<卡key>, _inbox, _trash, _tmp}
 *   2. 扫盘：把文件名解析成「谁 / 什么情绪 / 哪个地点 / 哪个时段」
 *   3. 落盘：分片上传拼回一个文件、重命名、删除（进回收站）
 *   4. 体检：谁缺立绘、哪些文件没匹配上人、尺寸够不够
 *
 * 一条铁律：**文件名是唯一真相**。面板上改角色/表情 = 真实重命名文件，
 * manifest.json 只存文件名表达不了的东西（人工绑定、CG 归属、别名、见过的地点）。
 * 这样用户用资源管理器直接看目录，也能一眼认出哪张是谁。
 *
 * 老目录（assets/立绘、assets/背景、assets/bgm 平铺）不改不删，
 * 由 index.mjs 当作最后一级兜底读；想搬进来走 importLegacy()，复制不移动。
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { extname, join, parse } from 'node:path'


export const IMAGE_EXT = ['.png', '.jpg', '.jpeg', '.webp', '.avif', '.gif', '.bmp']
export const AUDIO_EXT = ['.mp3', '.ogg', '.oga', '.wav', '.m4a', '.flac', '.opus', '.aac', '.webm']

/** 分类目录名。改这里就改了整个库的布局 */
export const KINDS = {
  figure: '立绘',
  // 路人池：正文里冒出来、但认不出是谁的角色（教习、摊主、卫兵、路人学生…）从这里抽一张。
  // 单独一类而不是塞在立绘里，是因为语义完全不同：立绘按**角色名**匹配，这里的图谁都能用。
  pool: '路人',
  scene: '背景',
  cg: 'cg',
  bgm: 'bgm',
  env: 'env',
  sfx: 'sfx',
}
export const KIND_KEYS = Object.keys(KINDS)

/**
 * 立绘再分三档子目录：男 / 女 / 通用。
 *
 * 老目录（`assets/立绘/通用/男`、`通用/女`）本来就是这么分的，这里沿用同一个习惯，
 * 只是搬进了素材库：`library/<scope>/立绘/{男,女,通用}`。
 *
 * 只是**存放分类** —— 正文该站谁、用哪张表情，仍然只看角色名和情绪，跟放在哪一档无关；
 * 名字撞了也不会串（匹配靠文件名里的角色名）。根目录直放的图仍然认（老库不动），界面上算「未分类」。
 * 一档里同名的两张（男/小可、通用/小可）先扫到的赢，顺序是 根 → 男 → 女 → 通用。
 */
export const FIGURE_SUBS = ['男', '女', '通用']

/** 路人池也按性别分档，档位跟立绘一样（通用 = 不分性别，谁都能抽） */
export const POOL_SUBS = ['男', '女', '通用']

/**
 * 性别归一：变量、手填、卡的介绍里可能写「女 / 女性 / female / ♀ / 女生」。
 * 只回 `'男'` / `'女'` / `''` —— 空串是「不知道」，**不要猜**：宁可掉通用档，
 * 也别给一个女孩塞男脸。
 *
 * ⚠️ 这套口径跟 client.js 的 `genericFigure` / `speakerColor` 是同一份，
 * 前端没法 import 这个文件（它 import 了 node:fs），靠 测试用例 逐条比对锁死。
 * 改这里就两边一起改。
 */
export function normalizeGender(value) {
  const text = String(value === null || value === undefined ? '' : value).trim().toLowerCase()
  if (!text) return ''
  if (/^(女|女性|女的|女生|女人|姑娘|female|f|♀|girl|woman)$/.test(text)) return '女'
  if (/^(男|男性|男的|男生|男人|male|m|♂|boy|man)$/.test(text)) return '男'
  return ''
}

/**
 * 立绘还能再嵌一层「服装套」：`立绘/女/校服/小艾.png`、`立绘/校服/小艾.png`。
 *
 * 为什么用目录而不是往文件名里加一段：文件名格式一个字都不用改（仍然是 角色_情绪），
 * 换一套衣服 = 整个文件夹拷进来，用资源管理器点开目录就知道有哪几套。
 * 想改成文件名方案（小艾_校服_joy.png）的话，`parseFigureName` 那条「最后一个下划线」
 * 的规矩就得重写，带下划线的角色名会歧义 —— 那是另一个坑，不碰。
 *
 * **「默认」是保留字**：它特指「直接放在档位里、没进任何套」的那些图，
 * 所以不建这个文件夹、界面上也不让建。老库里的图天然就是默认套，一张都不用挪。
 */
export const OUTFIT_DEFAULT = '默认'

/** 套名合法性：不能叫「默认」、不能跟 男/女/通用 撞、不能带路径分隔符和空白 */
export function isOutfitName(name) {
  const text = String(name || '').trim()
  if (!text || text === OUTFIT_DEFAULT) return false
  if (text === '.' || text === '..') return false
  if (text.toLowerCase() === 'default') return false
  if (FIGURE_SUBS.includes(text)) return false
  if (/[\\/:*?"<>|\s]/.test(text)) return false
  return true
}

/**
 * 套的「大类」：`外出01` / `外出02` 都是**外出**那一类的第几件。
 *
 * 用户的原话：「外出01 和外出 其实都是外出的状态……他的大类应该都是属于外出」。
 * 尾号（`01` / `2` / `_3`）只表示同类的第几套，不是一个新场合 ——
 * 当成不同场合的话，套名带个 01 就会被当成「另一类」，永远换不过去。
 *
 * 只有结尾的数字会掉；掉了变成空（套名就是一串数字）就原样返回，
 * 免得「01」这种名字被当成空串。带「·」说明套表里有、库里还没图，不影响。
 */
export function outfitGroupOf(name) {
  const text = String(name || '').trim()
  if (!text) return ''
  const bare = text.replace(/[\s_-]*\d+$/, '').trim()
  return bare || text
}

/**
 * 第一版**固定的服装类别**（不可新增，2.55.0）。
 *
 * 为什么要固定：用户不知道能传哪几种衣服 —— 界面上「有哪些类」原本完全由他的文件夹名反推，
 * 空类一个字都不显示，等于让他猜目录该叫什么。定死一份清单，界面上 9 个格子永远在（0 张也显示），
 * 他只需要「选进哪一类」；类里第几套（外出 / 外出01 / 外出02）由插件起名。
 *
 * `places` 是**预置地点词**：不填也能按地点自动穿 —— 这才是「他怎么知道该填什么」的答案。
 * 名字必须能被 outfitGroupOf 原样保留（结尾不能带数字），否则类名会被自己吃掉。
 *
 * ⚠️ 客户端有逐字副本（`t-outfit-parity.mjs` 锁）。改这里要同步改 `client.js`。
 */
export const OUTFIT_KINDS = [
  { name: '外出', places: ['街道', '车站', '商场', '酒馆'] },
  { name: '居家', places: ['宿舍', '房间', '客厅'] },
  { name: '校服', places: ['学府', '教室', '操场'] },
  { name: '泳衣', places: ['泳池', '海滩', '温泉'] },
  { name: '内衣', places: ['卧室', '床上'] },
  { name: '战斗', places: ['战场', '训练场', '副本'] },
  { name: 'COSPLAY', places: ['漫展', '活动'] },
  { name: '正装', places: ['宴会', '舞会', '典礼'] },
  { name: '睡衣', places: ['就寝', '卧室'] },
]

/** 这 9 类的名字，按顺序 */
export function outfitKindNames() {
  return OUTFIT_KINDS.map(kind => kind.name)
}

/**
 * 这一类里的**下一套**叫什么。
 *
 * 用户自己的命名是 `外出`（第 1 套）+ `外出01`（第 2 套）—— 裸名**不占编号**，
 * 所以 `外出`+`外出01` 的下一套是 `外出02`；只有裸名 `正装` 时下一套是 `正装01`。
 * 不这么定的话，新类会从 `正装02` 起步，中间凭空缺一个 01，看着像丢了一套。
 *
 * 只在「＋ 加一套」时用；不建目录，等用户拖图进这个落点，上传会自己建。
 */
export function nextOutfitName(group, existing = []) {
  const base = outfitGroupOf(group)
  let max = 0
  for (const name of existing || []) {
    if (outfitGroupOf(name) !== base) continue
    const hit = /(\d+)\s*$/.exec(String(name))
    if (hit) max = Math.max(max, Number(hit[1]))
  }
  return base + String(max + 1).padStart(2, '0')
}

/**
 * 套表（套名 → 地点词）按大类合并：组里**任意一套**写了地点词，整组都认那些词。
 *
 * 为什么并起来：地点词是「这个场合该穿这一类」的说明，不是「该穿这一件」的说明。
 * 分成 `外出: [街]` / `外出01: [商场]` 两行只会让「在商场」永远只能穿 01 ——
 * 而用户要的是「这一类里有好几套，挑一套」。
 */
export function groupOutfitTable(table = {}) {
  const out = {}
  for (const [name, words] of Object.entries(table && typeof table === 'object' ? table : {})) {
    if (!Array.isArray(words) || !words.length) continue
    const group = outfitGroupOf(name)
    const row = out[group] || (out[group] = [])
    for (const word of words) {
      const text = String(word || '').trim()
      if (text && !row.includes(text)) row.push(text)
    }
  }
  return out
}

/** sub 串里的套名：女/校服 → 校服；校服 → 校服；女 → ''（档位不是套） */
export function outfitOfSub(sub) {
  const parts = String(sub || '').split('/').filter(Boolean)
  if (parts.length === 2) return parts[1]
  if (parts.length === 1 && isOutfitName(parts[0])) return parts[0]
  return ''
}

/**
 * 这一层该穿哪套。
 *
 * 只用一条规矩：**地点词被这一层的地点包住就算命中**，命中的词越长越优先
 * （「三年级四班教室」压得住只写「教室」的）。刻意不做背景那边的四档模糊 ——
 * 套的地点词是用户亲手填的短词，天然是地名的一段，多一层推理只会更难解释。
 *
 * 认不出就返回空串，调用方据此「沿用上一次」——「从学校回家路上」穿校服靠的就是这条：
 * 过渡地点（街、走廊、楼梯）故意别填进任何套。
 *
 * @param {{place?: string, scene?: string, region?: string}} here 这一层在哪
 * @param {Record<string, string[]>} table 套名 → 地点词
 */
export function outfitForTurn(here = {}, table = {}) {
  const haystack = normSceneKey([here.place, here.scene, here.region].filter(Boolean).join(' '))
  if (!haystack) return ''
  let best = ''
  let bestLen = 0
  for (const [name, words] of Object.entries(table && typeof table === 'object' ? table : {})) {
    for (const word of Array.isArray(words) ? words : []) {
      const key = normSceneKey(word)
      // 单字词太容易到处命中（「家」会撞上「国家」），一律不认
      if (key.length < 2) continue
      if (!haystack.includes(key)) continue
      if (key.length > bestLen) { bestLen = key.length; best = String(name) }
    }
  }
  return best
}

/** 这两类都要第三级子目录；其余分类是平铺一层 */
export const SUBBED_KINDS = ['figure', 'pool']

/**
 * 三类音频：BGM（循环、看地点+情绪）、环境音（循环、只看地点）、音效（一次性、看情绪组）。
 * 它们共用 parseBgmName 那套文件名解析，但挑法完全不同 —— 见 bgmMatch / pickEnv / pickSfx。
 * 判断「是不是音频」一律走这个函数，别再散写 kind === 'bgm'：加一类就漏一处。
 */
export const AUDIO_KINDS = ['bgm', 'env', 'sfx']
export const isAudioKind = kind => AUDIO_KINDS.includes(kind)

/** 28 个 emotion → 7 个表情组。配音插件给的是 28 个，立绘最少 1 张就能用 */
export const MOOD_GROUPS = {
  joy: ['joy', 'amusement', 'excitement', 'approval', 'admiration', 'pride', 'optimism', 'gratitude'],
  sad: ['sadness', 'grief', 'disappointment', 'remorse', 'disapproval'],
  angry: ['anger', 'annoyance', 'disgust'],
  surprise: ['surprise', 'realization', 'confusion'],
  fear: ['fear', 'nervousness'],
  love: ['love', 'caring', 'desire', 'embarrassment'],
  calm: ['neutral', 'relief', 'curiosity'],
}
export const MOOD_LABEL = {
  joy: '开心', sad: '难过', angry: '生气', surprise: '惊讶',
  fear: '害怕', love: '亲密', calm: '平静',
}
export const MOOD_KEYS = Object.keys(MOOD_GROUPS)

/** 28 个情绪的中文名。与配音插件的 EMOTION_LABEL 逐字一致，面板上显示的就是这套 */
export const EMOTION_LABEL = {
  admiration: '钦佩', amusement: '逗乐', anger: '生气', annoyance: '烦躁', approval: '赞同',
  caring: '关心', confusion: '困惑', curiosity: '好奇', desire: '渴望', disappointment: '失望',
  disapproval: '不满', disgust: '嫌弃', embarrassment: '害羞', excitement: '兴奋', fear: '害怕',
  gratitude: '感激', grief: '悲痛', joy: '开心', love: '爱慕', nervousness: '紧张',
  neutral: '平静', optimism: '期待', pride: '得意', realization: '恍然', relief: '释然',
  remorse: '懊悔', sadness: '难过', surprise: '惊讶',
}
export const EMOTION_KEYS = Object.keys(EMOTION_LABEL)

/** emotion → 组。由 MOOD_GROUPS 反推，别手写第二份 */
export const EMOTION_GROUP = (() => {
  const map = {}
  for (const group of MOOD_KEYS) for (const emotion of MOOD_GROUPS[group]) map[emotion] = group
  return map
})()

/** 文件名里也认「兜底」这一个表情位 */
export const MOOD_ALIAS = { 默认: '默认', default: '默认', 无: '默认' }

/**
 * 面板上下拉用的完整清单：7 个组 + 28 个细分情绪 + 兜底。
 * 组 = 「这个角色所有开心场合都用这张」；细分 = 「只有 joy 这一种才换」。
 * 细分比组优先：同一张卡里 小艾_joy.png 和 小艾_amusement.png 同时存在时，逗乐那句用后者。
 */
export const MOOD_CHOICES = [
  { key: '默认', label: '兜底（任何情绪都用这张）', kind: 'fallback', group: '' },
  ...MOOD_KEYS.map(group => ({ key: group, label: MOOD_LABEL[group], kind: 'group', group })),
  ...EMOTION_KEYS.map(emotion => ({
    key: emotion,
    label: EMOTION_LABEL[emotion],
    kind: 'emotion',
    group: EMOTION_GROUP[emotion] || '',
    hint: MOOD_LABEL[EMOTION_GROUP[emotion]] || '',
  })),
]

/** 时段：与 index.mjs 的 momentOf() 一一对应 */
export const MOMENTS = ['清晨', '上午', '中午', '下午', '傍晚', '夜晚', '深夜']

/* ---------- BGM：地点 × 情绪（M3） ---------- */

/**
 * BGM 只分 6 组，跟立绘那 7 组**不一样**：立绘要单独分出「惊讶」这张脸，
 * 配乐不用 —— 惊讶 / 困惑 / 恍然 用的都是同一类提起来的曲子，多一组只会让人多传一遍。
 * 组名沿用规划 3.4 那张表；另外接住旧代码里的 warm / dark 两种写法，不逼老用户改名。
 */
export const BGM_GROUPS = ['happy', 'tense', 'sad', 'angry', 'love', 'calm']
export const BGM_LABEL = {
  happy: '开心', tense: '忧虑', sad: '悲伤', angry: '愤怒', love: '亲密', calm: '平静',
}
export const BGM_ALIAS = {
  happy: 'happy', 开心: 'happy', 欢快: 'happy', 轻松: 'happy', 愉快: 'happy', 喜悦: 'happy', 欢乐: 'happy',
  tense: 'tense', 忧虑: 'tense', 紧张: 'tense', 悬疑: 'tense', 恐怖: 'tense', 压迫: 'tense',
  dark: 'tense', 黑暗: 'tense', 阴暗: 'tense',
  sad: 'sad', 悲伤: 'sad', 难过: 'sad', 忧伤: 'sad', 凄凉: 'sad', 哀伤: 'sad',
  忧郁: 'tense', 郁闷: 'tense', 压抑: 'tense',
  angry: 'angry', 愤怒: 'angry', 生气: 'angry', 战斗: 'angry', 激烈: 'angry', 怒气: 'angry',
  love: 'love', 亲密: 'love', 温暖: 'love', warm: 'love', 浪漫: 'love', 暧昧: 'love', 缠绵: 'love',
  calm: 'calm', 平静: 'calm', 安静: 'calm', 舒缓: 'calm', 治愈: 'calm', 日常: 'calm', quiet: 'calm',
}

/**
 * 28 个 emotion → 6 个 BGM 组。
 * 与 client.js 的 BGM_MOOD_BY_EMOTION 是同一份，改一处要改两处（客户端跑在浏览器里，读不到这个文件）。
 */
export const EMOTION_BGM = {
  joy: 'happy', amusement: 'happy', excitement: 'happy', approval: 'happy', admiration: 'happy',
  pride: 'happy', optimism: 'happy', gratitude: 'happy',
  fear: 'tense', nervousness: 'tense', confusion: 'tense', curiosity: 'tense',
  surprise: 'tense', realization: 'tense',
  sadness: 'sad', grief: 'sad', disappointment: 'sad', remorse: 'sad',
  anger: 'angry', annoyance: 'angry', disgust: 'angry', disapproval: 'angry',
  love: 'love', caring: 'love', desire: 'love', embarrassment: 'love',
  neutral: 'calm', relief: 'calm',
}

/** 任何写法（组名 / 中文 / 28 情绪 / 旧组名）→ 6 组之一。认不出返回空串 */
export function bgmGroupOf(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  const key = raw.toLowerCase()
  if (BGM_GROUPS.includes(key)) return key
  if (BGM_ALIAS[key]) return BGM_ALIAS[key]
  if (BGM_ALIAS[raw]) return BGM_ALIAS[raw]
  if (EMOTION_BGM[key]) return EMOTION_BGM[key]
  for (const emotion of EMOTION_KEYS) {
    if (EMOTION_LABEL[emotion] === raw) return EMOTION_BGM[emotion] || ''
  }
  return ''
}

/**
 * 叫这些名字的曲子当「万能兜底」：哪儿都能放。
 * 同样对不上地点时，「主题.ogg」比「酒馆.ogg」更该上 —— 后者是给那个地方专门留的。
 */
export const BGM_DEFAULT_NAMES = ['默认', '通用', '主题', 'bgm', 'main', 'theme', 'default', 'background']

/**
 * 「特殊场景」判词。命中了就把亲密组提到最前面 —— 但只在真的存在亲密组曲子时才生效
 * （没有的话自然退回常规挑选，所以误判的代价只是没变化）。
 */
export const SPECIAL_WORDS = [
  '缠绵', '交合', '欢爱', '情事', '云雨', '床笫', '肌肤相亲', '肌肤相连',
  '亲吻', '接吻', '喘息', '温存', '爱抚', '纠缠不休',
]
export function hasSpecialScene(text) {
  const body = String(text || '')
  if (!body) return false
  for (const word of SPECIAL_WORDS) {
    if (body.includes(word)) return true
  }
  return false
}

/**
 * 「成人曲」的标记词。名字里带其中任何一个，就算成人曲 —— 它只在 bgm.adult=true 的那一段放。
 *
 * 为什么要单独标一类，而不是靠「亲密组」认：
 *   亲密组（love）是**情爱气氛**（相拥、接吻、脸红），普通剧情里也要用；
 *   成人曲是**床上那段**的配乐，混在普通场景里放会很尴尬。
 *   只靠组名分不开，所以加一个独立的标记。
 *
 * 写法：`成人1.ogg`（通用）、`主题_小艾_成人.ogg`（她的专属成人版）。标记词可以出现在任意一段。
 */
export const ADULT_WORDS = ['成人', '成人向', 'sex', 'sexy', 'lewd', 'r18', 'nsfw', 'ero']

const isAdultWord = (part) => ADULT_WORDS.includes(String(part || '').trim().toLowerCase())

/**
 * BGM 文件名解析。文件名是唯一真相，跟立绘 / 背景一个规矩：
 *
 *   酒馆_开心1.ogg   → 地点「酒馆」+ 开心组，第 1 首
 *   酒馆_tense.ogg   → 地点「酒馆」+ 忧虑组（英文组名也认）
 *   酒馆.ogg         → 只有地点：这个地点的任何情绪都用它
 *   开心2.ogg        → 只有情绪：任何地点，开心时放它
 *   主题.ogg         → 都认不出 → 兜底（什么时候都可能放）
 *   主题_小艾.ogg    → 小艾的角色主题曲（模型点名她时才放）
 *   主题_小艾_成人.ogg → 小艾的成人主题曲（只在她那一段成人场景里放）
 *   成人1.ogg        → 通用成人曲（成人场景、又没点名谁时放）
 *
 * 结尾数字是「同一组的第几首」，不影响归属 —— 想给开心配 5 首就 happy1…happy5。
 */
export function parseBgmName(base) {
  const text = String(base || '').trim()
  if (!text) return { place: '', mood: '', group: '', theme: '', adult: false, variant: 0, ok: false }
  // 结尾数字：酒馆_开心2 → 酒馆_开心 + 2。前面得有东西，别把「1999」整段吃掉
  const numbered = /^(.*[^\d\s])\s*[-_]?\s*(\d{1,2})$/.exec(text)
  const stem = (numbered ? numbered[1] : text).trim()
  const variant = numbered ? Number(numbered[2]) : 0
  const parts = stem.split(/[_\-·・\s]+/).filter(Boolean)
  if (!parts.length) return { place: '', mood: '', group: '', theme: '', adult: false, variant, ok: false }

  // 成人标记先摘出来：它在名字里放哪都行，剩下的部分照老规矩解析。
  // 摘掉之后可能什么都不剩（就叫「成人1」），那种情况按「通用成人曲」算。
  const adult = parts.some(isAdultWord)
  const body = parts.filter(part => !isAdultWord(part))

  // 角色主题曲：主题_小艾 / 小艾_主题 / 主题-小艾。名字在哪一边都认，但两边都得有东西 ——
  // 光叫「主题.ogg」是万能兜底，不是谁的主题曲（否则每一层都会抢成主题曲）。
  const themeAt = body.findIndex(part => part === '主题' || part.toLowerCase() === 'theme')
  if (themeAt >= 0) {
    const beside = body[themeAt + 1] || body[themeAt - 1] || ''
    if (beside && beside !== '主题' && beside.toLowerCase() !== 'theme') {
      // 按位置剔除，别按值剔除：地名跟角色同名（「主题_酒馆」）时值过滤会多删一段
      const drop = themeAt + 1 < body.length && body[themeAt + 1] === beside ? themeAt + 1 : themeAt - 1
      const rest = body.filter((part, index) => index !== themeAt && index !== drop)
      // 「主题_小艾_亲密」这种带情绪的写法也认：情绪组照样算，地点留空
      let group = ''
      let mood = ''
      const placeParts = []
      for (const part of rest) {
        const got = bgmGroupOf(part)
        if (got && !group) { group = got; mood = part; continue }
        placeParts.push(part)
      }
      return { place: placeParts.join('_').trim(), mood, group, theme: beside, adult, variant, ok: true }
    }
  }

  // 从右往左找情绪词：「酒馆_夜晚_开心」这种也能认
  let at = -1
  let group = ''
  for (let i = body.length - 1; i >= 0; i -= 1) {
    const got = bgmGroupOf(body[i])
    if (got) { at = i; group = got; break }
  }
  if (at < 0) {
    const place = body.join('_').trim()
    // 只有成人标记也算数 —— 否则「成人1.ogg」会被体检标成「没匹配上」
    return { place, mood: '', group: '', theme: '', adult, variant, ok: Boolean(place) || adult }
  }
  const place = body.slice(0, at).join('_').trim()
  const mood = body[at]
  return { place, mood, group, theme: '', adult, variant, ok: Boolean(place || group) || adult }
}

/**
 * 一首 BGM 跟「这一层（地点 + 情绪）」能对上几分。
 *
 * 成人场景（bgm.adult = true）单独一套档位，因为那一段该「先是她，再是气氛」：
 *   成人 · 角色主题（9800+） 她有自己的成人版（主题_小艾_成人）
 *   角色主题（9700+）       她有普通主题曲，没做成人版
 *   成人（9500+）           通用成人曲（成人1、成人2…）—— 她没主题曲时才轮到
 *   特殊场景（9000+）       普通亲密组（亲密1），最不济也不会静音
 *
 * 其余场景照旧，命中即定档：
 *   特殊场景（9000+） 这一轮命中亲密判词，且这首是亲密组
 *   角色主题（8500+） 主题_小艾 —— 模型点名她时才放
 *   地点+情绪（8000+）酒馆_开心 —— 最精确
 *   地点（6000+）     酒馆 —— 只写了地点，不挑情绪
 *   情绪组（5000）    开心 —— 任何地点都行
 *   兜底（800）       主题 —— 什么都对不上时才用它
 *
 * 成人曲（名字带「成人 / sex / lewd」）**只在成人场景出现**，普通场景直接判不可用 ——
 * 否则「亲密」一起，床上那段配乐就会跑到饭桌上。
 *
 * 写了情绪但跟这一层不是同一组、也不沾地点 → 直接判不可用（那是给别的场景准备的）。
 * 地点用 sceneMatch 那套宽松匹配，所以「学府教室」这种简称照样能命中「第二皇家基础学府」。
 */
export function bgmMatch(entry, want = {}) {
  if (!entry) return null
  const group = String(entry.group || '')
  const wanted = String(want.group || '')
  const groupHit = Boolean(group) && group === wanted
  const specialHit = Boolean(want.special) && group === 'love'
  const placeScore = entry.placeNorm ? ((sceneMatch(entry, want) || { score: 0 }).score || 0) : 0
  const placeHit = placeScore > 0

  // 角色主题曲：只在模型点名的那个角色是这一段的情感中心时才放。
  // 没点名就当它不存在 —— 否则主角的主题曲会盖掉所有场景曲，每层都是同一首。
  const themeWanted = normSceneKey(want.theme)
  const themeOwn = normSceneKey(entry.theme)
  const themeHit = Boolean(themeWanted && themeOwn
    && (themeOwn === themeWanted || themeOwn.includes(themeWanted) || themeWanted.includes(themeOwn)))
  if (entry.theme && !themeHit) return null

  // 成人曲只在成人场景出现。
  // 反过来说：普通场景里哪怕情绪是「亲密」，也不该把床上那段配乐搬到饭桌上。
  const adultOwn = Boolean(entry.adult)
  if (adultOwn && !want.special) return null

  // 带地点的主题曲（「主题_小艾_酒馆」这种写法）也要地点对得上才算
  const placeOk = !entry.placeNorm || placeHit

  if (want.special) {
    // 成人场景四档，命中即定档，全都压在常规档位之上：
    //   她的成人版（9800）→ 她的普通主题曲（9700）→ 通用成人曲（9500）→ 亲密组（9000，走下面）
    // 顺序就是「先找她，找不到才放通用的」—— 所以主题曲要压过通用成人曲。
    if (adultOwn && themeHit && placeOk) {
      return { score: 9800 + placeScore, how: placeHit ? '成人 · 角色主题 · 地点' : '成人 · 角色主题', placeScore }
    }
    if (themeHit && placeOk) {
      return { score: 9700 + placeScore, how: '角色主题（成人场景）', placeScore }
    }
    if (adultOwn && placeOk) {
      return { score: 9500 + placeScore, how: placeHit ? '成人 · 地点' : '成人', placeScore }
    }
  }

  // 写清了情绪、也写清了地点的曲子：这是给那一个地方准备的，别拿去顶别处。
  // 想「这个地点不分情绪」就别写情绪：酒馆.ogg；想「哪都能用」就别写地点：开心2.ogg
  if (group && entry.placeNorm && !placeHit && !specialHit) return null
  // 写清了情绪、却不是这一组 → 也不是这首
  if (group && !groupHit && !specialHit) return null

  let score = 0
  let how = ''
  if (specialHit) {
    score = 9000 + placeScore
    how = placeHit ? '特殊场景 · 地点' : '特殊场景'
  } else if (themeHit) {
    // 角色主题曲压过「地点+情绪」，但压不过成人场景：那一段该放的是气氛，不是人物
    score = 8500 + placeScore
    how = '角色主题'
  } else if (groupHit && placeHit) {
    score = 8000 + placeScore
    how = '地点+情绪'
  } else if (!group && placeHit) {
    score = 6000 + placeScore
    how = '地点'
  } else if (groupHit) {
    score = 5000
    how = '情绪组'
  } else {
    // 都没写。叫「主题 / 默认」的是真兜底（800），比「写了别处的地点」（400）更该上
    const label = String(entry.place || (entry.parsed && entry.parsed.place) || '')
    const generic = BGM_DEFAULT_NAMES.includes(normSceneKey(label))
    score = generic ? 800 : (entry.placeNorm ? 400 : 800)
    how = '兜底'
  }
  return { score, how, placeScore }
}

/**
 * 从一堆 BGM 里挑一首这一层该放的。
 * options.exclude = 上一首的 rel（同分好几首时避开它，别切了个寂寞）
 */
export function pickBgm(list, want = {}, options = {}) {
  const rows = []
  for (const entry of Array.isArray(list) ? list : []) {
    const got = bgmMatch(entry, want)
    if (got) rows.push({ entry, ...got })
  }
  if (!rows.length) return null
  let top = rows[0].score
  for (const row of rows) if (row.score > top) top = row.score
  let pool = rows.filter(row => row.score === top)
  // 同分时按来源优先级（entry.order 越小越先：本卡 → 通用 → 老目录），
  // 再在同来源里随机 —— 本卡那首永远压得住通用目录里的同名曲
  if (pool.length > 1) {
    const orderOf = (row) => (typeof row.entry.order === 'number' ? row.entry.order : 0)
    const bestOrder = Math.min(...pool.map(orderOf))
    const near = pool.filter(row => orderOf(row) === bestOrder)
    if (near.length) pool = near
  }
  if (pool.length > 1 && options.exclude) {
    const rest = pool.filter(row => row.entry.rel !== options.exclude)
    if (rest.length) pool = rest
  }
  const chosen = pool[Math.floor(Math.random() * pool.length)]
  return { item: chosen.entry, how: chosen.how, score: chosen.score, candidates: rows.length, tied: pool.length }
}

/**
 * 环境音：只跟地点走，不看情绪。
 *
 * 跟 BGM 的区别在「什么时候该静音」：
 *   BGM 挑不到还有「主题」兜底，静音会显得这片子没配乐；
 *   环境音挑不到就该安静 —— 街上放酒馆的嘈杂声比没有环境音更错。
 * 所以这里没有 400 分那档「写了别处的地点」，对不上就只有「默认 / 通用」能顶。
 */
export function pickEnv(list, want = {}, options = {}) {
  const rows = []
  for (const entry of Array.isArray(list) ? list : []) {
    if (!entry) continue
    const placeScore = entry.placeNorm ? ((sceneMatch(entry, want) || { score: 0 }).score || 0) : 0
    if (placeScore > 0) {
      rows.push({ entry, score: 6000 + placeScore, how: '地点' })
      continue
    }
    const label = String(entry.place || '')
    if (BGM_DEFAULT_NAMES.includes(normSceneKey(label))) rows.push({ entry, score: 800, how: '兜底' })
  }
  if (!rows.length) return null
  let top = rows[0].score
  for (const row of rows) if (row.score > top) top = row.score
  let pool = rows.filter(row => row.score === top)
  if (pool.length > 1) {
    const orderOf = (row) => (typeof row.entry.order === 'number' ? row.entry.order : 0)
    const bestOrder = Math.min(...pool.map(orderOf))
    const near = pool.filter(row => orderOf(row) === bestOrder)
    if (near.length) pool = near
  }
  // 同一个地点连着待着时别老换：同分就避开上一次那首
  if (pool.length > 1 && options.exclude) {
    const rest = pool.filter(row => row.entry.rel !== options.exclude)
    if (rest.length) pool = rest
  }
  const chosen = pool[Math.floor(Math.random() * pool.length)]
  return { item: chosen.entry, how: chosen.how, score: chosen.score, candidates: rows.length, tied: pool.length }
}

/**
 * 音效：一次性短音，按情绪组挑，不看地点。
 *
 * 组名对上就用（同组几首随机挑，同一个情绪不至于每次都同一个音）；
 * 没有就退到「默认 / 通用」；再没有就返回 null —— 静音，不报错。
 */
export function pickSfx(list, want = {}) {
  const group = String(want.group || '')
  const exact = []
  const fallback = []
  for (const entry of Array.isArray(list) ? list : []) {
    if (!entry) continue
    const own = String(entry.group || '')
    if (own) {
      if (group && own === group) exact.push(entry)
      continue
    }
    const label = String(entry.place || '')
    if (BGM_DEFAULT_NAMES.includes(normSceneKey(label))) fallback.push(entry)
  }
  const pool = exact.length ? exact : fallback
  if (!pool.length) return null
  const chosen = pool[Math.floor(Math.random() * pool.length)]
  return { item: chosen, how: exact.length ? '情绪组' : '兜底', candidates: pool.length }
}

/** 单文件上限 12 MB —— 再大就不是立绘了，是扫描件 */
export const MAX_FILE_BYTES = 12 * 1024 * 1024
/** 一次上传最多几个文件 */
export const MAX_FILES = 20

/** 中文/英文 → 组名。认不出返回空串 */
export function moodGroupOf(emotion) {
  const key = String(emotion || '').trim().toLowerCase()
  if (!key) return ''
  if (MOOD_GROUPS[key]) return key
  if (EMOTION_GROUP[key]) return EMOTION_GROUP[key]
  for (const group of MOOD_KEYS) {
    if (MOOD_LABEL[group] === key) return group
  }
  for (const emotion of EMOTION_KEYS) {
    if (EMOTION_LABEL[emotion].toLowerCase() === key) return EMOTION_GROUP[emotion]
  }
  return MOOD_ALIAS[key] === '默认' ? '默认' : ''
}

/**
 * 文件名里的表情位统一成英文键。
 *
 *   组名     angry / 生气       → { mood:'angry',  group:'angry', kind:'group' }
 *   细分情绪 annoyance / 烦躁   → { mood:'annoyance', group:'angry', kind:'emotion' }
 *   兜底     默认 / default     → { mood:'默认', group:'', kind:'fallback' }
 *   认不出   ''（调用方自己决定怎么办）
 *
 * 为什么要分「组」和「细分」：一个角色 7 张图就够用，但有人愿意给 28 种各配一张。
 * 文件名里写哪个，就按哪个精度生效，细分压过组。
 */
export function moodTokenOf(value) {
  const raw = String(value || '').trim()
  if (!raw) return { mood: '', group: '', kind: '' }
  const key = raw.toLowerCase()
  if (MOOD_ALIAS[key] || MOOD_ALIAS[raw]) return { mood: '默认', group: '', kind: 'fallback' }
  if (MOOD_GROUPS[key]) return { mood: key, group: key, kind: 'group' }
  if (EMOTION_GROUP[key]) return { mood: key, group: EMOTION_GROUP[key], kind: 'emotion' }
  // 中文：先认 7 个组名，再认 28 个情绪名（「生气」两边都有，按组算）
  for (const group of MOOD_KEYS) {
    if (MOOD_LABEL[group] === raw) return { mood: group, group, kind: 'group' }
  }
  for (const emotion of EMOTION_KEYS) {
    if (EMOTION_LABEL[emotion] === raw) return { mood: emotion, group: EMOTION_GROUP[emotion], kind: 'emotion' }
  }
  return { mood: '', group: '', kind: '' }
}

/** 表情键 → 界面上显示的中文（细分显示「烦躁 · 生气组」） */
export function moodNameOf(mood) {
  const token = String(mood || '').trim()
  if (!token || token === '默认') return '兜底'
  if (MOOD_LABEL[token]) return MOOD_LABEL[token]
  if (EMOTION_LABEL[token]) {
    const group = EMOTION_GROUP[token]
    return group ? `${EMOTION_LABEL[token]} · ${MOOD_LABEL[group]}组` : EMOTION_LABEL[token]
  }
  return token
}

/** 组名 → 中文，给界面用 */
export function moodLabelOf(group) {
  return MOOD_LABEL[group] || group || ''
}

/** 卡 id（是卡文件路径）→ 库里的目录名。人看得懂 + 稳定短哈希，重名也不会撞 */
export function cardKeyOf(cardId, cardName) {
  const raw = String(cardName || '').trim() || '未命名卡'
  const slug = raw.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 24) || 'card'
  const hash = createHash('sha1').update(String(cardId || raw)).digest('hex').slice(0, 8)
  return slug + '-' + hash
}

/** 文件名解析：小艾_joy.png → 小艾 + joy；小艾_烦躁.png → 小艾 + annoyance；小艾.png → 小艾 + 默认 */
export function parseFigureName(base) {
  const text = String(base || '').trim()
  if (!text) return { character: '', mood: '', moodLabel: '', group: '' }
  const cut = text.lastIndexOf('_')
  const who = (cut > 0 ? text.slice(0, cut) : text).trim()
  const tail = (cut > 0 ? text.slice(cut + 1) : '').trim()
  const token = tail ? moodTokenOf(tail) : { mood: '', group: '', kind: '' }
  // 尾巴认不出（比如 小艾_ver2）：整个当名字，不硬拆
  if (tail && !token.mood) return { character: text, mood: '默认', moodLabel: '兜底', group: '' }
  const mood = token.mood || '默认'
  return { character: who, mood, moodLabel: moodNameOf(mood), group: token.group || '' }
}

/** 背景文件名解析：酒馆_夜晚.jpg → 酒馆 + 夜晚；酒馆.jpg → 酒馆 */
export function parseSceneName(base) {
  const text = String(base || '').trim()
  if (!text) return { place: '', moment: '' }
  for (const moment of MOMENTS) {
    for (const sep of ['_', '-', '·', ' ']) {
      const suffix = sep + moment
      if (text.length > suffix.length && text.endsWith(suffix)) {
        return { place: text.slice(0, text.length - suffix.length).trim() || text, moment }
      }
    }
  }
  return { place: text, moment: '' }
}

/** 场景名归一化：小写 + 去掉所有标点、空格、下划线、分隔符。两端都过一遍才好比 */
export function normSceneKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s·・\-_—~～:：,，.。、/\\()[\]{}"'`!！?？*#+]+/g, '')
}

/**
 * 一张背景图跟「这一轮在哪」能对上几分。
 *
 * 为什么要这一层：变量里的地名是「第二皇家基础学府」，场景是「三年级四班教室」，
 * 而人手一张图只会存成「学府教室.jpg」。以前只比整名，于是图上明明有、画面却不变，
 * 看着像插件坏了。现在按可信度排：
 *
 *   同名（1000+）  图名和 地点/场景/区域 一模一样
 *   是其中一段（620+）图名是地名里的一段，比如「学府」⊂「第二皇家基础学府」
 *   包含整段（610+）  图名比地名长，但把地名整个包住了，比如「第二皇家基础学府外景」
 *   关键词（600+）   图名的字按顺序在「地点+场景+区域」里都找得到（学府教室 → 学府|教室）
 *
 * 四档基础分挨得很近，谁赢主要看**用上了多少个字**（每个字 20 分）：
 * 「学府教室」4 个字跨了地点和场景，压得住只写了 2 个字、只沾场景的「教室」。
 * 图名自己写了时段又跟现在对不上 → 直接判不可用（那是另一张图，不该拿来顶）。
 *
 * @param {{placeNorm: string, moment: string}} entry 一张背景图（placeNorm 已归一化且去掉时段）
 * @param {{place?: string, scene?: string, region?: string, moment?: string}} want 这一轮在哪
 */
export function sceneMatch(entry, want = {}) {
  const filePlace = String((entry && entry.placeNorm) || '')
  if (!filePlace) return null
  const fields = []
  const add = (name, value) => {
    const norm = normSceneKey(value)
    if (norm) fields.push({ name, norm })
  }
  add('地点', want.place)
  add('场景', want.scene)
  add('区域', want.region)
  if (!fields.length) return null

  let best = null
  const take = (score, how, on) => {
    if (!best || score > best.score) best = { score, how, on }
  }
  const CHAR = 20 // 每用上一个字值 20 分：名字越长越具体
  const order = ['地点', '场景', '区域']
  for (const field of fields) {
    const priority = (order.length - Math.max(0, order.indexOf(field.name))) * 10
    if (filePlace === field.norm) take(1000 + priority + field.norm.length * CHAR, '同名', field.norm)
    else if (field.norm.indexOf(filePlace) >= 0) take(620 + priority + filePlace.length * CHAR, '是其中一段', field.name)
    else if (filePlace.indexOf(field.norm) >= 0) take(610 + priority + field.norm.length * CHAR, '包含整段', field.name)
  }

  // 逐字：图名里的字按顺序在「地点 + 场景 + 区域」里冒出来就算沾边
  const chars = []
  const marks = []
  for (const field of fields) {
    for (const char of field.norm) {
      chars.push(char)
      marks.push(field.name)
    }
  }
  let cursor = 0
  let hitCount = 0
  const touched = new Set()
  for (const char of filePlace) {
    let at = -1
    for (let i = cursor; i < chars.length; i += 1) {
      if (chars[i] === char) { at = i; break }
    }
    if (at < 0) continue
    hitCount += 1
    touched.add(marks[at])
    cursor = at + 1
  }
  const cover = hitCount / filePlace.length
  const spanBonus = touched.size >= 2 ? 60 : 0
  const where = fields.map(field => field.name).join('+')
  if (filePlace.length >= 2 && cover >= 1) take(600 + filePlace.length * CHAR + spanBonus, '关键词', where)
  else if (filePlace.length >= 3 && cover >= 0.8) take(520 + filePlace.length * CHAR + spanBonus, '关键词', where)
  if (!best) return null
  // 图上自己标了时段，而且跟现在这一刻对得上 —— 比没标的更可信
  if (entry && entry.moment && want.moment && entry.moment === want.moment) best.score += 40
  return best
}

/**
 * 背景别名：一张图除了文件名，还能「顶哪些地点词」（2.56.4）。
 *
 * 为什么：卡里的地点变量和手里的图名常常不是一套叫法 —— 有的剧本卡变量写
 * 「张家 / 克雷登街角 / 站台」，图却叫「小芳家 / 街道 / 车站」。以前只能改名或复制，
 * 同一张图要顶好几个名字时没法办。别名存在素材清单 `binds[rel].alias` 里（地点词数组），
 * **图名不动**，匹配时跟换装的地点词同一条规矩：这一层的地名里包含别名词就算
 * （「张家客厅」包含「张家」）。词至少 2 个字，免得单字乱撞。
 *
 * 同一张图挂了多个词、或好几张图都挂了：取**命中的词最长**的那张（越具体越优先）；
 * 一样长按字段顺序 具体位置 > 地点 > 场景 > 区域；整串相等再加 5 分。
 *
 * @param {{alias?: string[]}} entry 一张背景图（alias 是手填的地点词，原始文字）
 * @param {{place?: string, scene?: string, spot?: string, region?: string}} want 这一层在哪
 * @returns {{score: number, on: string, field: string}|null}
 */
export function sceneAliasMatch(entry, want = {}) {
  const words = entry && Array.isArray(entry.alias) ? entry.alias : []
  if (!words.length) return null
  const fields = []
  for (const [field, value] of [
    ['具体位置', want && want.spot], ['地点', want && want.place],
    ['场景', want && want.scene], ['区域', want && want.region],
  ]) {
    const norm = normSceneKey(value)
    if (norm) fields.push({ field, norm, rank: 4 - fields.length })
  }
  if (!fields.length) return null
  let best = null
  for (const raw of words) {
    const key = normSceneKey(raw)
    if (key.length < 2) continue
    for (const item of fields) {
      if (!item.norm.includes(key)) continue
      const score = key.length * 100 + item.rank * 10 + (item.norm === key ? 5 : 0)
      if (!best || score > best.score) best = { score, on: String(raw || '').trim(), field: item.field }
    }
  }
  return best
}

/**
 * 别名冲突：这张图是「大地点下另一个具体房间」（2.56.9）。
 *
 * 现场：小芳家卧室挂了两个别名 `张家二楼小明的房间`、`张家`；
 * 这一层具体位置是 `张家（餐桌）`（或 `张家门外` / `张家二楼小红房间`）——
 * 只靠大地点那个词 `张家` 就命中了卧室，比客厅更早被选出来，客厅的别名 `张家客厅`
 * 又对不上「餐桌」，于是餐桌 / 客厅都显示成小明的房间。
 *
 * 判据：别名里有一短一长、长的以短的打头（张家 → 张家二楼小明的房间），
 * 当前具体位置包含短的、却不包含长的 → 人在同一个大地点下的**另一个**位置 → 这张图是别的房间，别用。
 */
export function sceneAliasBlocked(entry, want = {}) {
  const words = (entry && Array.isArray(entry.alias) ? entry.alias : [])
    .map(raw => ({ key: normSceneKey(raw) }))
    .filter(item => item.key.length >= 2)
  if (!words.length) return false
  const spot = normSceneKey(want && want.spot)
  if (!spot) return false
  for (const word of words) {
    if (!spot.includes(word.key)) continue
    const finer = words.filter(item => item.key.length > word.key.length && item.key.startsWith(word.key))
    if (!finer.length) continue
    if (!finer.some(item => spot.includes(item.key))) return true
  }
  return false
}

/**
 * 别名的「反向」匹配（2.56.9，只在正向一个都没命中时兜底）：
 * 当前字段被包在别名词里面 —— 例如现在只写到「张家」，图的别名是「张家客厅」。
 * 只认 具体位置 / 地点 / 场景（区域太粗，不参与反向）。
 * 分数口径跟 sceneAliasMatch 一样（词越长越具体），但由调用方排在正向命中之后。
 */
export function sceneAliasGuess(entry, want = {}) {
  const words = (entry && Array.isArray(entry.alias) ? entry.alias : [])
    .map(raw => ({ raw, key: normSceneKey(raw) }))
    .filter(item => item.key.length >= 2)
  if (!words.length) return null
  const fields = []
  for (const [name, value] of [
    ['具体位置', want && want.spot], ['地点', want && want.place], ['场景', want && want.scene],
  ]) {
    const norm = normSceneKey(value)
    if (norm.length >= 2) fields.push({ name, norm, rank: 3 - fields.length })
  }
  if (!fields.length) return null
  let best = null
  for (const word of words) {
    for (const item of fields) {
      if (!word.key.includes(item.norm)) continue
      if (word.key === item.norm) continue
      const score = word.key.length * 100 + item.rank * 10
      if (!best || score > best.score) best = { score, on: String(word.raw || '').trim(), field: item.name }
    }
  }
  return best
}

/** 图的长宽：只读文件头，不解码。认不出返回 null（不是错，只是没法体检尺寸） */
export function imageSize(buffer) {
  const b = buffer
  if (!b || b.length < 24) return null
  try {
    // PNG
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
      return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
    }
    // GIF
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
      return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) }
    }
    // WebP
    if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
      const kind = b.toString('ascii', 12, 16)
      if (kind === 'VP8X') return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 }
      if (kind === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff }
      if (kind === 'VP8L') {
        const bits = b.readUInt32LE(21)
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
      }
      return null
    }
    // JPEG：扫 SOF 段
    if (b[0] === 0xff && b[1] === 0xd8) {
      let at = 2
      while (at + 9 < b.length) {
        if (b[at] !== 0xff) { at += 1; continue }
        const marker = b[at + 1]
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue }
        const length = b.readUInt16BE(at + 2)
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) }
        }
        at += 2 + length
      }
    }
  } catch { return null }
  return null
}

const isImage = name => IMAGE_EXT.includes(extname(name).toLowerCase())
const isAudio = name => AUDIO_EXT.includes(extname(name).toLowerCase())

/** 同名冲突时找一个不撞的名字：小艾_joy.png → 小艾_joy_2.png */
function uniqueName(taken, name) {
  if (!taken.has(name.toLowerCase())) return name
  const { name: base, ext } = parse(name)
  for (let i = 2; i < 500; i += 1) {
    const next = `${base}_${i}${ext}`
    if (!taken.has(next.toLowerCase())) return next
  }
  return `${base}_${Date.now()}${ext}`
}

export function createLibrary({ root, legacy = {}, logger = console }) {
  const sharedDir = join(root, '_shared')
  const inboxDir = join(root, '_inbox')
  const trashDir = join(root, '_trash')
  const tmpDir = join(root, '_tmp')

  const kindDir = (base, kind) => join(base, KINDS[kind] || kind)
  const manifestPath = base => join(base, 'manifest.json')
  const today = () => new Date().toISOString().slice(0, 10)

  /** 各分类目录（立绘与路人池再把 男/女/通用 建出来，打开资源管理器就能直接往里拖） */
  async function ensureKinds(base) {
    for (const kind of KIND_KEYS) {
      await mkdir(kindDir(base, kind), { recursive: true }).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:998）：', __err) })
      for (const sub of subsOfKind(kind)) {
        await mkdir(join(kindDir(base, kind), sub), { recursive: true }).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1000）：', __err) })
      }
    }
  }

  async function ensure() {
    for (const dir of [root, sharedDir, inboxDir, trashDir, tmpDir]) {
      await mkdir(dir, { recursive: true }).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1007）：', __err) })
    }
    await ensureKinds(sharedDir)
  }

  async function ensureCard(key, cardInfo) {
    await ensure()
    const dir = join(root, key)
    await ensureKinds(dir)
    const file = join(dir, 'card.json')
    if (!existsSync(file)) {
      await writeFile(file, JSON.stringify({
        cardId: cardInfo && cardInfo.id || '',
        name: cardInfo && cardInfo.name || key,
        createdAt: Date.now(),
      }, null, 2), 'utf8').catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1022）：', __err) })
    }
    return dir
  }

  async function readJson(file, fallback) {
    try {
      const raw = await readFile(file, 'utf8')
      const value = JSON.parse(raw)
      return value && typeof value === 'object' ? value : fallback
    } catch { return fallback }
  }

  /**
   * 原子写：先写 `xxx.tmp`，再 rename 覆盖。
   *
   * 为什么不能直接 writeFile：它是「清空 → 再写」，中间那一瞬文件是 0 字节。
   * 别的读方这时读到空串，`readJson` 的 catch 会把它当成「没有 manifest」返回 `{}`；
   * 接着 `updateManifest` 基于空表改一个字段再写回去 —— 别名表、映射、改值、角标设置
   * 全被这一下清空。真机上表现为「偶尔丢设置」，进程被强杀时也能撞上。
   *
   * （`updateManifest` 的队列只保证「写不互相盖」，管不了「读看到半份」。）
   */
  async function writeJson(file, value) {
    const text = JSON.stringify(value, null, 2)
    const tmp = file + '.tmp'
    try {
      await writeFile(tmp, text, 'utf8')
      await rename(tmp, file)
      return
    } catch (error) {
      // Windows 上目标被别的程序按住时 rename 会失败。先试着把目标删掉再 rename
      // （这一下会短暂没有 manifest，但比「直接写」的 0 字节窗口短得多，而且不会被当成空表读）；
      // 还是不行就退回直接写 —— 至少这次改动别丢。
      try {
        await unlink(file).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1057）：', __err) })
        await rename(tmp, file)
        return
      } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1060）：', __err) }
      try {
        await writeFile(file, text, 'utf8')
      } catch {
        throw error
      }
      await unlink(tmp).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1066）：', __err) })
    }
  }

  async function manifestOf(base) {
    const raw = await readJson(manifestPath(base), {})
    return {
      binds: raw.binds && typeof raw.binds === 'object' ? raw.binds : {},
      cg: raw.cg && typeof raw.cg === 'object' ? raw.cg : {},
      bgm: raw.bgm && typeof raw.bgm === 'object' ? raw.bgm : {},
      vars: raw.vars && typeof raw.vars === 'object' ? raw.vars : {},
      // 面板上手动改过的值（`vars-fixed-set` 写的）。不在白名单里的字段会被
      // saveManifest 整个抹掉 —— 这也是「改了值下次打开又变回去」的经典死法。
      varFixed: raw.varFixed && typeof raw.varFixed === 'object' ? raw.varFixed : {},
      // 面板上手填的别名表（`alias-set` 写的）：{ 正式名: [别名…] }。
      // 同样必须在白名单里 —— 漏一个字段的代价是「改了，重开又没了」。
      aliases: raw.aliases && typeof raw.aliases === 'object' && !Array.isArray(raw.aliases) ? raw.aliases : {},
      // 人物介绍手填：`{ 名字: '一段话' }`（`npc-set` 写的）。变量里那段是自动找的，
      // 这段是人补的 —— 变量改不了的时候，至少还能自己写一句。
      intros: raw.intros && typeof raw.intros === 'object' && !Array.isArray(raw.intros)
        ? Object.fromEntries(
            Object.entries(raw.intros)
              .filter(([key, value]) => key && typeof value === 'string' && value.trim())
              .map(([key, value]) => [key, value.slice(0, 1000)])
              .slice(0, 60),
          )
        : {},
      // 状态角标（HUD）的设置：`{ show, hidden, pinned }`（`hud-set` 写的）。
      // 又一次同一个坑：白名单漏一个键，下一次 `recordSeen` 落盘就把它抹掉，
      // 表现是「勾掉的那一项，翻两页又回来了」。
      hud: raw.hud && typeof raw.hud === 'object' && !Array.isArray(raw.hud)
        ? {
            show: raw.hud.show !== false,
            hidden: Array.isArray(raw.hud.hidden) ? raw.hud.hidden : [],
            pinned: Array.isArray(raw.hud.pinned) ? raw.hud.pinned : [],
            // 右侧圆钮：用户自己挑的变量路径（`hud-set` 写的）。白名单漏一个键，
            // 下一次 recordSeen 落盘就把它抹掉 —— 这个坑已经踩过三次了。
            modules: Array.isArray(raw.hud.modules)
              ? raw.hud.modules
                .filter(item => item && typeof item === 'object' && String(item.path || '').trim())
                .map(item => {
                  // 打包的多路径（`NPC.*.胸围` 这种同名合并），白名单里也得活着
                  const paths = Array.isArray(item.paths)
                    ? Array.from(new Set(item.paths.map(path => String(path || '').trim()).filter(Boolean))).slice(0, 40)
                    : []
                  const out = {
                    path: String(item.path).trim(),
                    label: String(item.label || '').slice(0, 14),
                    icon: String(item.icon || '').slice(0, 2),
                  }
                  if (paths.length > 1) out.paths = paths
                  return out
                })
                .slice(0, 8)
              : [],
          }
        : { show: true, hidden: [], pinned: [], modules: [] },
      seen: raw.seen && typeof raw.seen === 'object' ? raw.seen : { places: {}, people: {} },
      cgLibrary: Array.isArray(raw.cgLibrary) ? raw.cgLibrary : [],
      // 服装套：{ 套名: [地点词…] }（`outfit-set` 写的）。
      // 第六次同一个坑 —— 白名单漏一个字段，下一次 recordSeen 落盘就把它抹干净，
      // 表现是「表填好了，玩一层回来又空了」。整理过：以后往 manifest 加字段，
      // 三处必须一起动 —— 这里的默认值、saveManifest 前的 mutate、界面读的地方。
      outfits: raw.outfits && typeof raw.outfits === 'object' && !Array.isArray(raw.outfits)
        ? raw.outfits
        : {},
      // 手填的性别（`gender-set` 写的）：{ 人名: '男' | '女' }。
      //
      // 为什么需要它：变量里那份性别只有「NPC 写成带字段的对象」的卡才有。
      // 像有的剧本卡这种 `在场: ["小红","小刚",…]` 纯名字数组的卡，整张表的性别是空的，
      // 舞台只能给每个没立绘的人发「通用档」的路人图 —— 王小明的卡里明明写着「大女儿」，
      // 却和男路人一个待遇。这里存的是**用户亲自点的**，所以优先级最高。
      //
      // 按卡存而不是按局存：性别是这个人的属性，换一局玩还是同一个人。
      // 又是「加字段必须三处一起动」那个坑 —— 默认值、saveManifest 前的 mutate、界面读。
      genders: raw.genders && typeof raw.genders === 'object' && !Array.isArray(raw.genders)
        ? Object.fromEntries(
            Object.entries(raw.genders)
              .map(([key, value]) => [String(key || '').trim(), normalizeGender(value)])
              .filter(([key, value]) => key && value),
          )
        : {},
    }
  }

  async function saveManifest(base, manifest) {
    await writeJson(manifestPath(base), manifest)
  }

  /**
   * 改 manifest 的唯一路口：读-改-写串在一条队列上（按 base 排队）。
   *
   * 为什么必须串行：整份 manifest 是一个 json，每个写方都是「读快照 → 只改自己那一块
   * → 整份写回」。两条同时在飞时，后落盘的那条会用自己更早读到的快照盖掉对方刚写的字段。
   * 实测撞出来的那一对：面板改天气（`vars-fixed-set`）与 `/scene` 顺手记一笔
   * 「这局在过哪」（`recordSeen`）。后者频率高得多，所以改的值十有八九被盖回旧值 ——
   * 用户看到的就是「改完还是原来的、切走切回来又变回去」。
   */
  const manifestQueues = new Map()
  function updateManifest(base, mutate) {
    const key = String(base || '')
    const prev = manifestQueues.get(key) || Promise.resolve()
    const run = prev
      .catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1169）：', __err) })
      .then(async () => {
        const manifest = await manifestOf(base)
        const result = await mutate(manifest)
        await saveManifest(base, manifest)
        return result
      })
    // 队列只记「上一棒什么时候结束」。前一次失败不能毒到后面的人。
    manifestQueues.set(key, run.then(() => {}, () => {}))
    return run
  }

  /** 这一轮见过谁、在过哪 —— 体检靠它才说得清「缺哪张背景」 */
  async function recordSeen(base, { place, moment, scene, people } = {}) {
    if (!base) return
    await mkdir(base, { recursive: true }).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1184）：', __err) })
    // 走队列：这一笔写得极频繁（每次 /scene 都来），最容易盖掉用户刚改的值
    await updateManifest(base, (manifest) => {
      const seen = manifest.seen
      seen.places = seen.places || {}
      seen.people = seen.people || {}
      if (place) {
        const key = moment ? `${place}_${moment}` : place
        seen.places[key] = (Number(seen.places[key]) || 0) + 1
        if (moment) seen.places[place] = (Number(seen.places[place]) || 0) + 1
        // 这个地点最近一次的场景（三年级四班教室）。体检判断「图对不对得上」要用 ——
        // 只拿地点比的话，「学府教室.jpg」这种跨地点和场景的名字永远算缺。
        if (scene) {
          seen.placeScene = seen.placeScene || {}
          seen.placeScene[place] = scene
        }
      }
      for (const who of Array.isArray(people) ? people : []) {
        if (!who) continue
        seen.people[who] = (Number(seen.people[who]) || 0) + 1
      }
    }).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1205）：', __err) })
  }

  /**
   * 扫一个 scope 目录。
   * base = 卡目录或 _shared；scopeName 只用来回给界面（'card' / 'shared'）
   */
  async function scan(base, scopeName) {
    const manifest = await manifestOf(base)
    const out = { figures: [], pool: [], scenes: [], cg: [], bgm: [], env: [], sfx: [], scope: scopeName }
    for (const kind of KIND_KEYS) {
      // 立绘多一层子目录（男/女/通用），其余分类仍是平铺。
      // 先把要扫的文件摊平成一个列表，后面的解析逻辑就不用为「有没有子目录」写两套。
      const flat = []
      const collect = async (dir, sub) => {
        let entries = []
        try {
          entries = await readdir(dir, { withFileTypes: true })
        } catch { entries = [] }
        for (const entry of entries) {
          if (entry.isFile()) flat.push({ entry, dir, sub })
        }
      }
      // 顺序：根 → 三档 → 各档下的套 → 根下不分档的套。
      // 「默认套」（根和三档）先扫，占住同名同情绪的位置；套里的是独立格子，不跟它抢。
      const topDir = kindDir(base, kind)
      await collect(topDir, '')
      for (const sub of subsOfKind(kind)) {
        const at = join(topDir, sub)
        await collect(at, sub)
        if (kind === 'figure') {
          for (const outfit of await outfitDirsOf(at)) await collect(join(at, outfit), `${sub}/${outfit}`)
        }
      }
      if (kind === 'figure') {
        // 不分档的套：立绘/校服/小艾.png（有些人懒得管男女档，直接一套一个文件夹）
        for (const outfit of await outfitDirsOf(topDir)) await collect(join(topDir, outfit), outfit)
      }
      for (const { entry, dir: fileDir, sub } of flat) {
        const ok = isAudioKind(kind) ? isAudio(entry.name) : isImage(entry.name)
        if (!ok) continue
        let info = { size: 0, mtime: 0 }
        try {
          const st = await stat(join(fileDir, entry.name))
          info = { size: st.size, mtime: st.mtimeMs }
        } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1250）：', __err) }
        const rid = sub ? `${KINDS[kind]}/${sub}/${entry.name}` : `${KINDS[kind]}/${entry.name}`
        const item = {
          name: entry.name,
          kind,
          scope: scopeName,
          rel: rid,
          sub: sub || '',
          // 服装套：'' = 默认套（老库全在这档，行为不变）。界面按它分组
          outfit: kind === 'figure' ? outfitOfSub(sub) : '',
          size: info.size,
          mtime: Math.round(info.mtime),
          bind: manifest.binds[rid] || null,
        }
        if (kind === 'figure') {
          const parsed = parseFigureName(parse(entry.name).name)
          item.parsed = parsed
          item.ok = Boolean(parsed.character)
        } else if (kind === 'pool') {
          // 路人池不看名字：文件名只当标签用，抽图是按哈希从整档里取
          item.parsed = null
          item.ok = true
        } else if (kind === 'scene') {
          const parsed = parseSceneName(parse(entry.name).name)
          item.parsed = parsed
          item.ok = Boolean(parsed.place)
        } else if (isAudioKind(kind)) {
          const parsed = parseBgmName(parse(entry.name).name)
          item.parsed = parsed
          // placeNorm 给匹配用：地点也用宽松匹配，不用写全名
          item.placeNorm = normSceneKey(parsed.place)
          // 三类各有各的「算数」：
          //   bgm 地点或情绪写一个就够（只写情绪 = 哪都能用）；角色主题曲两边都空，靠 theme 算数
          //   env 必须写地点，因为环境音就是「这个地方的声音」
          //   sfx 两种都算：叫情绪组的（开心）按情绪退，叫动作名的（玻璃破碎）配同名的动作。
          //       只认情绪组是 2.4 那会儿的规矩 —— 那时库里还没有动作音，
          //       拿老规矩判会把几十个正常的动作音全标成「没匹配上」
          item.ok = kind === 'env'
            ? Boolean(parsed.place)
            : kind === 'sfx'
              ? Boolean(parsed.group || (parsed.place && parsed.place.length >= 2))
              : Boolean(parsed.place || parsed.group || parsed.theme || parsed.adult)
        } else {
          item.ok = true
        }
        if (!isAudioKind(kind)) {
          // 只读文件头 4 KB 判尺寸 —— 立绘动辄十兆，整个读进来只为读 24 个字不值
          try {
            const handle = await open(join(fileDir, entry.name), 'r')
            try {
              const buffer = Buffer.alloc(4096)
              const { bytesRead } = await handle.read(buffer, 0, 4096, 0)
              const size = imageSize(buffer.subarray(0, bytesRead))
              if (size) { item.width = size.width; item.height = size.height }
            } finally { await handle.close() }
          } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1305）：', __err) }
        }
        out[`${kind === 'figure' ? 'figures' : kind === 'scene' ? 'scenes' : kind}`].push(item)
      }
    }
    for (const list of [out.figures, out.scenes, out.cg, out.bgm, out.env, out.sfx]) {
      list.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
    }
    return out
  }

  /** 拿一个 scope 的绝对目录。scope='shared' 或卡 key */
  function dirOf(scope) {
    return scope === 'shared' || scope === '_shared' ? sharedDir : join(root, scope)
  }

  /** 子档只认 男/女/通用，别的值当没写 —— 免得界面传个 ../.. 进来（立绘与路人池共用） */
  function subsOfKind(kind) {
    if (kind === 'figure') return FIGURE_SUBS
    if (kind === 'pool') return POOL_SUBS
    return []
  }

  /**
   * 子目录串校验。立绘认三种写法：`女`（档）、`校服`（套）、`女/校服`（档 + 套）。
   * 别的值一律当没写 —— 免得界面传个 ../.. 进来（立绘与路人池共用这一段）。
   */
  function subOf(kind, sub) {
    const value = String(sub || '').trim()
    const allowed = subsOfKind(kind)
    if (!allowed.length || !value) return ''
    if (kind !== 'figure') return allowed.includes(value) ? value : ''
    const parts = value.split('/').map(part => part.trim()).filter(Boolean)
    if (parts.length === 1) {
      const one = parts[0]
      if (allowed.includes(one)) return one
      return isOutfitName(one) ? one : ''
    }
    if (parts.length === 2) {
      const [top, outfit] = parts
      if (!allowed.includes(top) || !isOutfitName(outfit)) return ''
      return `${top}/${outfit}`
    }
    return ''
  }

  /**
   * rel 拆成「子目录 + 文件名」。立绘可能是下面四种，别的分类只有前两种：
   *   立绘/小艾.png           → sub ''       + 小艾.png
   *   立绘/女/小艾.png        → sub '女'     + 小艾.png
   *   立绘/校服/小艾.png      → sub '校服'   + 小艾.png
   *   立绘/女/校服/小艾.png   → sub '女/校服' + 小艾.png
   *
   * 规矩：最后一段永远是文件名；前面的段能通过 subOf 校验才算子目录，
   * 通不过就整串当相对路径 —— 和 2.10 那会儿一样，别因为多了一层就让老路径全部失效。
   */
  function splitRel(kind, rel) {
    const rest = String(rel || '').split('/').slice(1)
    if (rest.length <= 1) return { sub: '', name: rest.join('/') }
    const name = rest[rest.length - 1]
    const sub = subOf(kind, rest.slice(0, -1).join('/'))
    return { sub, name: sub ? name : rest.join('/') }
  }

  /** 一个目录下面哪些子目录是服装套（男/女/通用 是档位，不算套） */
  async function outfitDirsOf(dir) {
    let entries = []
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return [] }
    return entries
      .filter(entry => entry.isDirectory() && isOutfitName(entry.name))
      .map(entry => entry.name)
      .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
  }

  /** 服装套表：套名 → 地点词数组。存在 manifest.outfits，只存文件名表达不了的东西 */
  function normalOutfits(raw) {
    const out = {}
    if (!raw || typeof raw !== 'object') return out
    for (const [name, value] of Object.entries(raw)) {
      if (!isOutfitName(name)) continue
      const words = Array.isArray(value) ? value : (value && Array.isArray(value.places) ? value.places : [])
      out[name] = words.map(word => String(word || '').trim()).filter(Boolean)
    }
    return out
  }

  /**
   * 读套表：本卡与通用库合并。
   * 本卡写了的套听本卡的；本卡没写这个词、但通用库写了，用通用库的（世界观是同一个人写的，别逼每张卡重填一遍）。
   *
   * options.mergeShared === false（2.59.0「素材只用本卡」）：不读通用库那份，只回本卡自己的；
   * scope 为空串时同样按「没有本卡」算（只剩预置类别）。面板管理套表不传这个参数，照旧合并。
   */
  async function outfitsOf(scope, options = {}) {
    const mergeShared = options.mergeShared !== false
    const key = String(scope || '').trim()
    const base = key ? dirOf(key) : ''
    const own = base ? normalOutfits((await manifestOf(base)).outfits) : {}
    if (base && base === sharedDir) return fillKindPresets(own)
    const out = mergeShared && base !== sharedDir ? { ...normalOutfits((await manifestOf(sharedDir)).outfits) } : {}
    for (const [name, words] of Object.entries(own)) {
      out[name] = words.length ? words : (out[name] || [])
    }
    return fillKindPresets(out)
  }

  /**
   * 给固定类别补预置地点词（只在**读**的时候补，不写盘）。
   *
   * 三种情况分得很清：
   *   · 表里连这个组的键都没有 → 补预置词（用户从没填过，按出厂值走）；
   *   · 表里有键、值是空数组 → **不补**（他故意清空，就是要这一类不自动穿）；
   *   · 表里有键有词 → 用他的。
   */
  function fillKindPresets(table) {
    const out = { ...table }
    const groups = new Set(Object.keys(out).map(name => outfitGroupOf(name)))
    for (const kind of OUTFIT_KINDS) {
      if (groups.has(kind.name)) continue
      out[kind.name] = kind.places.slice()
    }
    return out
  }

  /** 存套表。整份替换 —— 界面每次提交的就是完整的表 */
  async function saveOutfits(scope, table) {
    const clean = normalOutfits(table)
    /* 界面提交的是「读完补过预置词」的那张表，直接落盘会把出厂值也写进用户数据。
     * 那有两个坏处：manifest 里多 9 条他根本没填过的键；以后改预置词只对没保存过的人生效。
     * 所以**等于出厂值、且他原先没这个键**的，落盘时剔掉 —— 读的时候照样补回来，行为一模一样。 */
    let prev = {}
    try { prev = normalOutfits((await manifestOf(dirOf(scope))).outfits) } catch { prev = {} }
    for (const kind of OUTFIT_KINDS) {
      const words = clean[kind.name]
      if (!words || prev[kind.name]) continue
      if (JSON.stringify(words) === JSON.stringify(kind.places)) delete clean[kind.name]
    }
    await updateManifest(dirOf(scope), (manifest) => { manifest.outfits = clean })
    return clean
  }

  /** 某个分类（含立绘子档）的绝对目录 */
  function subDir(base, kind, sub) {
    const top = kindDir(base, kind)
    const value = subOf(kind, sub)
    return value ? join(top, value) : top
  }

  /** 落盘：把临时文件改名进库。重名不覆盖，加 _2 */
  async function place({ scope, kind, name, tmpPath, sub }) {
    const base = dirOf(scope)
    const value = subOf(kind, sub)
    const dir = subDir(base, kind, value)
    await mkdir(dir, { recursive: true })
    let taken = new Set()
    try {
      taken = new Set((await readdir(dir)).map(item => item.toLowerCase()))
    } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1462）：', __err) }
    const finalName = uniqueName(taken, String(name || 'file').replace(/[\\/:*?"<>|]/g, '_'))
    await rename(tmpPath, join(dir, finalName))
    const rel = value ? `${KINDS[kind]}/${value}/${finalName}` : `${KINDS[kind]}/${finalName}`
    return { name: finalName, sub: value, rel }
  }

  /** 改名 / 改绑定。改角色或表情 = 真的重命名文件 */
  async function bind({ scope, kind, rel, patch = {} }) {
    const base = dirOf(scope)
    // rel 可能带立绘子档和服装套（立绘/女/校服/阿明.webp）。子目录不参与改名，只决定在哪个目录里改名。
    const { sub, name: oldName } = splitRel(kind, rel)
    const { name: stem, ext } = parse(oldName)
    let nextName = oldName
    if (kind === 'figure') {
      const before = parseFigureName(stem)
      const character = String(patch.character ?? before.character).trim()
      // 中文情绪（烦躁/生气）在这里翻译成英文文件名，文件系统里不会有编码问题
      const token = moodTokenOf(String(patch.mood ?? before.mood).trim())
      const mood = token.mood || '默认'
      if (!character) throw new Error('角色名不能为空')
      nextName = mood === '默认' ? `${character}${ext}` : `${character}_${mood}${ext}`
    } else if (kind === 'scene') {
      const before = parseSceneName(stem)
      const place = String(patch.place ?? before.place).trim()
      const moment = String(patch.moment ?? before.moment).trim()
      if (!place) throw new Error('地点名不能为空')
      nextName = moment ? `${place}_${moment}${ext}` : `${place}${ext}`
    } else if (kind === 'env') {
      // 环境音的名字就是地点：酒馆.ogg。「雨_城市」这种带下划线的也当整串地点
      const before = parseBgmName(stem)
      const place = String(patch.place ?? patch.name ?? before.place).trim()
      const variant = patch.variant === undefined ? before.variant : (Number(patch.variant) || 0)
      if (!place) throw new Error('环境音要写地点名，比如 酒馆.ogg')
      nextName = `${place}${variant ? variant : ''}${ext}`
    } else if (kind === 'sfx') {
      // 音效的名字是情绪组（开心.ogg）；写「默认」就是任何情绪都能用
      const before = parseBgmName(stem)
      const group = bgmGroupOf(String(patch.mood ?? before.group).trim()) || before.group
      const plain = String(patch.place ?? before.place).trim()
      const variant = patch.variant === undefined ? before.variant : (Number(patch.variant) || 0)
      const label = group ? (BGM_LABEL[group] || group) : plain
      if (!label) throw new Error('音效要写情绪组名（开心.ogg），或者写 默认')
      nextName = `${label}${variant ? variant : ''}${ext}`
    } else if (kind === 'bgm') {
      const before = parseBgmName(stem)
      const place = String(patch.place ?? before.place).trim()
      const group = bgmGroupOf(String(patch.mood ?? before.group).trim()) || before.group
      const variant = patch.variant === undefined ? before.variant : (Number(patch.variant) || 0)
      if (!place && !group) throw new Error('地点和情绪至少写一个')
      // 文件名里用中文组名（酒馆_开心1）：直接翻目录也看得懂是哪一类
      const moodText = group ? (BGM_LABEL[group] || group) : ''
      nextName = `${[place, moodText].filter(Boolean).join('_')}${variant ? variant : ''}${ext}`
    } else if (patch.name) {
      nextName = String(patch.name).trim() + ext
    }
    let renamed = false
    if (nextName !== oldName) {
      const dir = subDir(base, kind, sub)
      await mkdir(dir, { recursive: true })
      let taken = new Set()
      try { taken = new Set((await readdir(dir)).map(item => item.toLowerCase())) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1523）：', __err) }
      taken.delete(oldName.toLowerCase())
      nextName = uniqueName(taken, nextName)
      await rename(join(dir, oldName), join(dir, nextName))
      renamed = true
    }
    const newRel = sub ? `${KINDS[kind]}/${sub}/${nextName}` : `${KINDS[kind]}/${nextName}`
    const extra = {}
    for (const key of ['character', 'mood', 'place', 'moment', 'title', 'alias']) {
      if (patch[key] !== undefined && patch[key] !== '') extra[key] = patch[key]
    }
    await updateManifest(base, (manifest) => {
      // 改名时把旧 rel 下的绑定（别名等）一起搬走 —— 只删不搬的话，
      // 改一次地点名就把手配的别名悄悄丢了
      const before = manifest.binds[rel] || null
      if (renamed) delete manifest.binds[rel]
      const merged = { ...(renamed && before ? before : {}), ...(manifest.binds[newRel] || {}), ...extra }
      if (Object.keys(merged).length) manifest.binds[newRel] = merged
      else delete manifest.binds[newRel]
    })
    return { rel: newRel, name: nextName }
  }

  /**
   * 换档：把一张已经在库里的图挪到另一个子档（男 / 女 / 通用 / 根目录）。
   *
   * 为什么要它：分档是 2.10.2 才有的，之前传进来的图全在 `立绘/` 根目录（界面上叫「未分类」）；
   * 光靠「重新传一遍」才能进档位，29 张图就得重传 29 次。这里直接改目录。
   *
   * 只对立绘有效 —— CG 不分档。sub 传空 = 退回根目录（未分类），不是「不处理」。
   */
  async function moveTo({ scope, kind, rel, sub }) {
    if (!SUBBED_KINDS.includes(kind)) throw new Error('只有立绘和路人池分档')
    const base = dirOf(scope)
    const { sub: from, name } = splitRel(kind, rel)
    if (!name) throw new Error('要先说清是哪一张')
    const to = subOf(kind, String(sub || '').trim())
    if (to === from) return { rel, sub: to, moved: false }
    const src = join(subDir(base, kind, from), name)
    if (!existsSync(src)) throw new Error('这张图已经不在原来的位置了，刷新一下再看')
    const dir = subDir(base, kind, to)
    await mkdir(dir, { recursive: true })
    let taken = new Set()
    try { taken = new Set((await readdir(dir)).map(item => item.toLowerCase())) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1566）：', __err) }
    const finalName = uniqueName(taken, name)
    await rename(src, join(dir, finalName))
    // 归属（第几轮 / anchor / 标题 / 角色）是按 rel 存的，换档要跟着搬，否则记的东西就丢了
    const nextRel = to ? `${KINDS[kind]}/${to}/${finalName}` : `${KINDS[kind]}/${finalName}`
    await updateManifest(base, (manifest) => {
      if (manifest.binds[rel]) {
        manifest.binds[nextRel] = manifest.binds[rel]
        delete manifest.binds[rel]
      }
    })
    return { rel: nextRel, sub: to, name: finalName, moved: true }
  }

  /** 删除 = 挪进 _trash/<日期>/，不真删。手滑能救 */
  async function remove({ scope, kind, rel }) {
    const base = dirOf(scope)
    const { sub, name } = splitRel(kind, rel)
    // 回收站是平铺的：子档不跟着搬，只留文件名，重名靠 uniqueName 加 _2
    const flatName = name.split('/').pop()
    const src = join(subDir(base, kind, sub), name)
    const targetDir = join(trashDir, today())
    await mkdir(targetDir, { recursive: true })
    let taken = new Set()
    try { taken = new Set((await readdir(targetDir)).map(item => item.toLowerCase())) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1590）：', __err) }
    const finalName = uniqueName(taken, flatName)
    await rename(src, join(targetDir, finalName))
    await updateManifest(base, (manifest) => { delete manifest.binds[rel] })
    return { moved: `_trash/${today()}/${finalName}` }
  }

  /** 待归档：_inbox 里的图 + 同名 json 侧车（生图插件可以往里丢，不丢也能人工归） */
  async function inbox() {
    let entries = []
    try { entries = await readdir(inboxDir, { withFileTypes: true }) } catch { return { items: [] } }
    const names = entries.filter(entry => entry.isFile()).map(entry => entry.name)
    const fileSet = new Set(names.map(name => name.toLowerCase()))
    const items = []
    for (const name of names) {
      if (!isImage(name)) continue
      const stem = parse(name).name
      const sidecarName = names.find(other => other.toLowerCase() === (stem + '.json').toLowerCase())
      let sidecar = null
      if (sidecarName && fileSet.has(sidecarName.toLowerCase())) {
        sidecar = await readJson(join(inboxDir, sidecarName), null)
      }
      let size = 0
      try { size = (await stat(join(inboxDir, name))).size } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1613）：', __err) }
      items.push({ name, size, sidecar })
    }
    items.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
    return { items, dir: '_inbox' }
  }

  /** 归档一张待归档的图：进本卡的某一类 + 写归属 */
  async function adopt({ scope, name, kind, patch = {} }) {
    const base = dirOf(scope)
    const src = join(inboxDir, name)
    if (!existsSync(src)) throw new Error('这张图已经不在待归档里了')
    const { ext } = parse(name)
    let finalName = name
    // 立绘落哪一档：界面上选了就听它的，没选按「通用」—— 从待归档收图时多半还没想好性别，
    // 硬塞进男/女更容易放错。CG 不分档，仍然落在 cg/ 根目录。
    const sub = SUBBED_KINDS.includes(kind) ? (subOf(kind, patch.sub) || '通用') : ''
    if (kind === 'pool') {
      // 路人池不看名字，收进来就用原名；想改在详情里改
      const wanted = String(patch.name || '').trim()
      finalName = wanted ? wanted + ext : name
    } else if (kind === 'figure') {
      const character = String(patch.character || '').trim()
      if (!character) throw new Error('设成立绘要先说是哪个角色')
      const token = moodTokenOf(String(patch.mood || '默认'))
      const mood = token.mood || '默认'
      finalName = mood === '默认' ? `${character}${ext}` : `${character}_${mood}${ext}`
    } else if (kind === 'scene') {
      const place = String(patch.place || '').trim()
      if (!place) throw new Error('设成背景要先说是哪个地点')
      finalName = patch.moment ? `${place}_${patch.moment}${ext}` : `${place}${ext}`
    } else if (kind === 'cg') {
      const turn = Number(patch.turn) || 0
      finalName = turn ? `t${String(turn).padStart(3, '0')}_${Date.now().toString(36)}${ext}` : `cg_${Date.now().toString(36)}${ext}`
    }
    const dir = subDir(base, kind, sub)
    await mkdir(dir, { recursive: true })
    let taken = new Set()
    try { taken = new Set((await readdir(dir)).map(item => item.toLowerCase())) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1651）：', __err) }
    finalName = uniqueName(taken, finalName)
    await rename(src, join(dir, finalName))
    const rel = sub ? `${KINDS[kind]}/${sub}/${finalName}` : `${KINDS[kind]}/${finalName}`
    if (kind === 'cg' && patch.turn) {
      await updateManifest(base, (manifest) => {
        manifest.cgLibrary = manifest.cgLibrary.concat([{
          file: rel,
          turn: Number(patch.turn) || 0,
          anchor: String(patch.anchor || ''),
          caption: String(patch.caption || ''),
          addedAt: Date.now(),
        }])
      })
    }
    // 侧车一起删掉，别在 inbox 里留垃圾
    const sidecar = parse(name).name + '.json'
    if (existsSync(join(inboxDir, sidecar))) await unlink(join(inboxDir, sidecar)).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1668）：', __err) })
    return { rel, name: finalName }
  }

  /**
   * 体检。三类输入：库里有的文件、这局见过的人/地点、当前角色表。
   * 只报问题，不自动改任何东西 —— 每条问题后面界面给按钮。
   */
  async function doctor({ base, known = [], seen = null } = {}) {
    const issues = []
    // 没有 base（还没认到哪张卡）时也得能体检通用库 —— 这份占位要跟 scan 返回的
    // 字段对齐，少一个 env/sfx 就会在读 .concat 的地方炸掉
    const cardScan = base ? await scan(base, 'card') : { figures: [], scenes: [], cg: [], bgm: [], env: [], sfx: [] }
    const sharedScan = await scan(sharedDir, 'shared')
    const state = seen || (base ? (await manifestOf(base)).seen : { places: {}, people: {} })

    const figureIndex = new Map()
    for (const item of sharedScan.figures.concat(cardScan.figures)) {
      const who = (item.parsed && item.parsed.character) || ''
      if (!who) continue
      const key = who.toLowerCase()
      if (!figureIndex.has(key)) figureIndex.set(key, { name: who, moods: new Set(), shared: [] })
      const slot = figureIndex.get(key)
      // 记组名（细分情绪也算它那个组），体检才说得清「还缺哪一类」
      slot.moods.add(item.parsed.group || item.parsed.mood || '默认')
      if (item.scope === 'shared' && item.kind === 'figure') slot.shared.push(item.name)
    }

    const knownNames = Array.from(new Set((known || []).filter(Boolean)))
    const knownLower = new Set(knownNames.map(name => name.toLowerCase()))
    const seenPeople = Object.keys(state.people || {}).sort((a, b) => (state.people[b] || 0) - (state.people[a] || 0))

    // 1. 这局露过面、也出现在角色表里的人，一张立绘都没有
    for (const who of knownNames) {
      const slot = figureIndex.get(who.toLowerCase())
      if (slot) continue
      issues.push({
        code: 'figure-missing',
        level: 'warn',
        who,
        text: `${who} 没有任何立绘`,
        actions: ['upload', 'pick-shared'],
      })
    }

    // 2. 有图但缺表情组
    for (const [key, slot] of figureIndex) {
      if (knownLower.size && !knownLower.has(key)) continue
      const missing = MOOD_KEYS.filter(group => !slot.moods.has(group) && !slot.moods.has('默认'))
      if (!slot.moods.size) continue
      if (!missing.length) continue
      issues.push({
        code: 'figure-moods',
        level: 'info',
        who: slot.name,
        missing,
        text: `${slot.name} 缺 ${missing.map(moodLabelOf).join(' / ')}`,
        actions: ['upload'],
      })
    }

    // 3. 文件没匹配上任何人（最常见的「我放了图怎么没生效」）
    //    只看本卡：_shared 是「谁都能用的通用图」，名字对不上本局的人是正常的，报出来全是噪音
    for (const item of cardScan.figures) {
      const who = (item.parsed && item.parsed.character) || ''
      if (!who) continue
      if (knownLower.size && !knownLower.has(who.toLowerCase())) {
        const nameHint = knownNames.find(name => name.toLowerCase().startsWith(who.toLowerCase().slice(0, 2)))
        issues.push({
          code: 'figure-unmatched',
          level: 'warn',
          rel: item.rel,
          scope: item.scope,
          name: item.name,
          suspect: nameHint || '',
          text: `${item.name} 没匹配上任何角色` + (nameHint ? `（是不是 ${nameHint}？）` : ''),
          actions: ['rename', 'bind', 'delete'],
        })
      }
    }

    // 4. 尺寸
    for (const item of cardScan.figures.concat(sharedScan.figures)) {
      if (!item.height) continue
      if (item.height < 1000) {
        issues.push({
          code: 'figure-small', level: 'info', rel: item.rel, scope: item.scope, name: item.name,
          text: `${item.name} 只有 ${item.width}×${item.height}，立绘建议高 1200 以上`,
          actions: ['ignore', 'delete'],
        })
      }
    }
    for (const item of cardScan.scenes.concat(sharedScan.scenes)) {
      if (!item.width) continue
      if (item.width < 1280) {
        issues.push({
          code: 'scene-small', level: 'info', rel: item.rel, scope: item.scope, name: item.name,
          text: `${item.name} 只有 ${item.width}×${item.height}，背景建议 1920×1080 起`,
          actions: ['ignore', 'delete'],
        })
      }
    }

    // 5. 见过的地点没有背景
    // 判定跟正文取图用的是同一套规则（sceneMatch），否则会出现「图上明明有、体检还说缺」。
    const sceneEntries = cardScan.scenes.concat(sharedScan.scenes).map((item) => ({
      norm: normSceneKey(item.name ? String(item.name).replace(/\.[^.]+$/, '') : ''),
      placeNorm: normSceneKey(item.parsed && item.parsed.place),
      moment: (item.parsed && item.parsed.moment) || '',
      // 别名（2.56.4）：给图挂了「张家」，正文在张家时就算有图
      alias: item.bind && Array.isArray(item.bind.alias) ? item.bind.alias : [],
    }))
    const placeScene = state.placeScene || {}
    const hasScene = (wantPlace, wantMoment, genericOnly) => {
      if (!wantPlace) return true
      // 场景也要一起比：正文取图时是「地点 + 场景」一起比的，体检单独比地点会误报
      const want = { place: wantPlace, scene: placeScene[wantPlace] || '', region: '', moment: wantMoment }
      for (const entry of sceneEntries) {
        // 整名（地点_时段）对上
        if (wantMoment && entry.norm && entry.norm === normSceneKey(wantPlace + wantMoment)) return true
        if (entry.norm && entry.norm === normSceneKey(wantPlace)) return true
        // 别名对上也算有这张图（跟正文取图同一套规矩）
        if (sceneAliasMatch(entry, want)) return true
        // 标了别处时段的图不算数 —— 正文取图也是这条规矩
        if (entry.moment && (genericOnly || (wantMoment && entry.moment !== wantMoment))) continue
        if (sceneMatch(entry, want)) return true
      }
      return false
    }
    const places = Object.entries(state.places || {}).sort((a, b) => b[1] - a[1]).slice(0, 40)
    for (const [place, count] of places) {
      if (!place.includes('_')) continue
      const splitAt = place.indexOf('_')
      const basePlace = place.slice(0, splitAt)
      const wantMoment = place.slice(splitAt + 1)
      if (hasScene(basePlace, wantMoment)) continue
      // 没标时段的那张图，任何时段都能顶上
      if (hasScene(basePlace, '', true)) continue
      issues.push({
        code: 'scene-missing',
        level: 'info',
        place,
        count,
        suggest: basePlace + '_' + wantMoment,
        text: `背景缺「${place}」（这局出现过 ${count} 次）—— 存成 ${basePlace}_${wantMoment}.jpg 就对得上；只写地名、或者只挑几个关键字（学府教室）也能命中；图名不一样就在背景页选中图点「配给这一层」挂个别名`,
        actions: ['upload'],
      })
    }

    // BGM：全都没写情绪组 → 哪个场景都放同一批，用户会以为「换地方了歌怎么还这首」
    const bgmAll = cardScan.bgm.concat(sharedScan.bgm)
    if (bgmAll.length) {
      const grouped = bgmAll.filter(item => item.parsed && item.parsed.group)
      if (!grouped.length) {
        issues.push({
          code: 'bgm-plain',
          level: 'info',
          count: bgmAll.length,
          text: `有 ${bgmAll.length} 首音乐，但都没写情绪组 —— 现在每个场景都会放其中一首。`
            + '想按场面换曲就存成 酒馆_开心1.ogg（地点_情绪），只写 开心2.ogg 也对',
          actions: ['upload'],
        })
      }
    }

    // 6. 环境音与音效：没传不算错，但传了质感差很多，值得提醒一次
    const envAll = cardScan.env.concat(sharedScan.env)
    const sfxAll = cardScan.sfx.concat(sharedScan.sfx)
    if (!envAll.length) {
      issues.push({
        code: 'env-empty',
        level: 'info',
        count: 0,
        text: '还没有环境音。传一首雨声、风声或酒馆嘈杂，循环着垫在音乐底下，同一个地方不会只剩一段旋律。'
          + '存成 酒馆.ogg（文件名就是地点）',
        actions: ['upload'],
      })
    }
    if (!sfxAll.length) {
      issues.push({
        code: 'sfx-empty',
        level: 'info',
        count: 0,
        text: '还没有音效。CG 弹出来那一刻是静音的 —— 传 6 个短音（开心 / 忧虑 / 悲伤 / 愤怒 / 亲密 / 平静），'
          + '每张图出现时按当时的情绪放一次',
        actions: ['upload'],
      })
    }

    // 7. 服装套：填了表但一张图都没有 —— 到了那个地点只能退回默认套。
    // 这一条是「半自动补货」的入口：以后「画一张」按钮就挂在这条后面。
    const outfitTable = normalOutfits(base ? (await manifestOf(base)).outfits : {})
    const outfitNames = Object.keys(outfitTable)
    if (outfitNames.length) {
      const have = new Set()
      for (const item of sharedScan.figures.concat(cardScan.figures)) {
        if (item.outfit) have.add(item.outfit)
      }
      for (const name of outfitNames) {
        if (have.has(name)) continue
        issues.push({
          code: 'outfit-empty',
          level: 'info',
          outfit: name,
          text: `「${name}」这套还没有任何图（表里写了 ${outfitTable[name].join('、') || '但没填地点'}）`
            + ` —— 正文到那儿会退回默认套。要补就建 立绘/女/${name}/ 把图放进去`,
          actions: ['upload'],
        })
      }
    }

    return {
      issues,
      counts: {
        figures: cardScan.figures.length + sharedScan.figures.length,
        scenes: cardScan.scenes.length + sharedScan.scenes.length,
        cg: cardScan.cg.length,
        bgm: cardScan.bgm.length + sharedScan.bgm.length,
        env: cardScan.env.length + sharedScan.env.length,
        sfx: cardScan.sfx.length + sharedScan.sfx.length,
      },
      people: seenPeople.slice(0, 30),
    }
  }

  /** 老目录 → 本卡：复制不移动，老目录保持原样 */
  async function importLegacy({ base, legacyDirs }) {
    const moved = []
    for (const kind of ['figure', 'scene', 'bgm']) {
      const dir = legacyDirs && legacyDirs[kind]
      if (!dir || !existsSync(dir)) continue
      let entries = []
      try { entries = await readdir(dir, { withFileTypes: true }) } catch { continue }
      for (const entry of entries) {
        if (!entry.isFile()) continue
        const ok = kind === 'bgm' ? isAudio(entry.name) : isImage(entry.name)
        if (!ok) continue
        const target = kindDir(base, kind)
        await mkdir(target, { recursive: true })
        let taken = new Set()
        try { taken = new Set((await readdir(target)).map(item => item.toLowerCase())) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1908）：', __err) }
        if (taken.has(entry.name.toLowerCase())) continue
        await copyFile(join(dir, entry.name), join(target, entry.name)).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（library.mjs:1910）：', __err) })
        moved.push(`${kind}/${entry.name}`)
      }
    }
    return { imported: moved }
  }

  /** 老目录里有多少可直接导入的东西 */
  async function legacyCount(legacyDirs) {
    const out = { figure: 0, scene: 0, bgm: 0, dirs: {} }
    for (const kind of ['figure', 'scene', 'bgm']) {
      const dir = legacyDirs && legacyDirs[kind]
      if (!dir) continue
      out.dirs[kind] = dir
      let entries = []
      try { entries = await readdir(dir, { withFileTypes: true }) } catch { continue }
      out[kind] = entries.filter(entry => entry.isFile() && (kind === 'bgm' ? isAudio(entry.name) : isImage(entry.name))).length
    }
    return out
  }

  return {
    root, sharedDir, inboxDir, trashDir, tmpDir,
    ensure, ensureCard, dirOf, kindDir, manifestOf, saveManifest, updateManifest,
    scan, recordSeen, place, bind, moveTo, remove, inbox, adopt, doctor,
    outfitsOf, saveOutfits, outfitDirsOf, splitRel,
    importLegacy, legacyCount,
  }
}
