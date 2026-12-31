/**
 * 两个运行时总闸（2.58.0）：显示状态 + 台词标注开关。
 *
 * 为什么单独一个文件（跟 vn-outfit.json / vn-music.json 同一个理由）：
 *   · 显示状态以前只存在浏览器 localStorage（正文样式偏好），服务端完全看不见。
 *     结果是「关掉视觉小说显示」只换了前台样式，后端照样把提示词段落、结算工具
 *     塞进模型请求（每轮正文 + 正文后的后台结算）。这里让前端把真实状态推给后端，
 *     后端据此决定发不发 —— 关掉显示就什么都不发，这是**默认行为**，不用另开开关。
 *   · 台词标注（谁在说话、什么情绪）也要能单独关：关掉后标注段落与标注工具
 *     都不发（省掉结算里第 1 批那次模型往返）。
 *
 * 形状：
 *   data/vn-display.json   { on: true | false }        ← 没这个文件 / 读不懂 = true（默认显示着）
 *   data/vn-annotate.json  { on: true | false }        ← 没这个文件 / 读不懂 = true（默认标注）
 *   data/vn-assets.json    { onlyCard: true | false }  ← 没这个文件 / 读不懂 = false（默认本卡 + 通用一起用）
 *     onlyCard 只影响「正文 / 面板取素材」：只认这张卡目录里的图与曲，不再查通用 _shared 与老目录。
 *
 * 测试隔离：DSH_TAVERN_DATA_DIR 指到临时目录，或单独用
 * DSH_VN_DISPLAY_FILE / DSH_VN_ANNOTATE_FILE / DSH_VN_ASSET_FILE 指到临时文件。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DATA_ROOT = String(process.env.DSH_TAVERN_DATA_DIR || '').trim() || join(HERE, '..', '..')
const DISPLAY_FILE = String(process.env.DSH_VN_DISPLAY_FILE || '').trim() || join(DATA_ROOT, 'vn-display.json')
const ANNOTATE_FILE = String(process.env.DSH_VN_ANNOTATE_FILE || '').trim() || join(DATA_ROOT, 'vn-annotate.json')
const ASSET_FILE = String(process.env.DSH_VN_ASSET_FILE || '').trim() || join(DATA_ROOT, 'vn-assets.json')

const LABEL = { display: '显示', annotate: '台词标注', assets: '素材来源' }

function fileOf(kind) {
  if (kind === 'annotate') return ANNOTATE_FILE
  if (kind === 'assets') return ASSET_FILE
  return DISPLAY_FILE
}

/** 同一个文件上的写排队，避免两次连点互相覆盖（跟 music.mjs 的 serialSettings 同一个套路） */
const chains = new Map()
function serial(file, job) {
  const prev = chains.get(file) || Promise.resolve()
  const next = prev.then(job, job)
  chains.set(file, next.then(() => undefined, () => undefined))
  return next
}

async function readOn(kind) {
  const file = fileOf(kind)
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return true
    return parsed.on !== false
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      console.warn('[dsh-tavern-visual-novel] 读' + (LABEL[kind] || kind) + '开关失败:', error.message)
    }
    return true
  }
}

async function writeOn(kind, on) {
  const file = fileOf(kind)
  try {
    await mkdir(dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    await writeFile(tmp, JSON.stringify({ on }), 'utf8')
    await rename(tmp, file)
    return true
  } catch (error) {
    console.warn('[dsh-tavern-visual-novel] 写' + (LABEL[kind] || kind) + '开关失败:', error.message)
    return false
  }
}

/** 视觉小说显示着没有：true 显示 / false 已关（关掉时后端不发任何段落 / 工具） */
export async function readDisplayOn() {
  return readOn('display')
}

/** 存显示状态。前端页面加载时、切换样式时推过来 */
export async function setDisplayOn(on) {
  const value = on === true
  return serial(fileOf('display'), async () => {
    await writeOn('display', value)
    return value
  })
}

/** 台词标注开着没有：true 开 / false 关（关掉时标注段落与标注工具都不发） */
export async function readAnnotateOn() {
  return readOn('annotate')
}

/** 存台词标注开关（控制台 →「显示」页那个勾） */
export async function setAnnotateOn(on) {
  const value = on === true
  return serial(fileOf('annotate'), async () => {
    await writeOn('annotate', value)
    return value
  })
}

/**
 * 素材只认本卡没有：true = 只用这张卡目录里的素材（不查通用 _shared 与老目录）；
 * false = 本卡 + 通用一起用（默认）。没文件 / 读不懂 / 不是对象 → false。
 */
export async function readOnlyCard() {
  try {
    const parsed = JSON.parse(await readFile(ASSET_FILE, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return false
    return parsed.onlyCard === true
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      console.warn('[dsh-tavern-visual-novel] 读' + LABEL.assets + '开关失败:', error.message)
    }
    return false
  }
}

/** 存素材来源（控制台 →「素材」页顶部）：true = 仅本卡，false = 本卡 + 通用 */
export async function setOnlyCard(onlyCard) {
  const value = onlyCard === true
  return serial(ASSET_FILE, async () => {
    try {
      await mkdir(dirname(ASSET_FILE), { recursive: true })
      const tmp = ASSET_FILE + '.tmp'
      await writeFile(tmp, JSON.stringify({ onlyCard: value }), 'utf8')
      await rename(tmp, ASSET_FILE)
    } catch (error) {
      console.warn('[dsh-tavern-visual-novel] 写' + LABEL.assets + '开关失败:', error.message)
    }
    return value
  })
}
