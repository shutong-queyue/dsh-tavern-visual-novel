/**
 * 路人立绘标签（2.56.0）：这张图是什么人（身份 / 年龄 / 种族）、属于什么世界 / 地域。
 *
 * 为什么不用「名字哈希随机」：原文里写「白发苍苍的老人」，库里明明有老人图，
 * 以前只按性别 + 名字哈希抽一张，抽到学生 / 青年脸用户看到的就是「描述和立绘差太多」。
 *
 * 三处共用同一套词表：
 *   · 文件名自动拆标签：`中国_人类_学生_青年_01.webp`、老的 `人类学生01.webp` 都认；
 *   · 模型标注里的 `look`（可选，只给没专属立绘的临时路人填）：`小贩, 老年, 人类, 现实, 孟买`；
 *   · 场景地点 / 卡默认设定：`孟买街头` → 地域 印度；`新手村` → 世界 游戏世界。
 *
 * 规则（用户 2026-12-16 定稿）：
 *   · 年龄是硬门槛（锁死），不按分值：两边都写了又对不上 → 直接排除；
 *     图上没标年龄算「未定」，先找明确标对年龄的，一张都没有才轮到未定图；
 *   · 世界 / 地域 / 种族明确冲突 → 排除；身份只加分不排除；
 *   · 没标的类别 = 通用，不当错；
 *   · 同分按名字哈希固定一张；同一局第一次给了哪张就记住，换层 / 翻页不换脸。
 *
 * 这个文件只放后端那份（纯函数 + 存档）；前端 client.js 有同样的一份实现
 * （浏览器里 import 不了 .mjs），由 测试用例 逐条锁死。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
// 代码与数据分家：vn-look.json 跟 vn-outfit.json / vn-options.json 一样放数据根。
// 测试隔离：DSH_TAVERN_DATA_DIR 指到临时目录，别写真实数据。
const DATA_ROOT = String(process.env.DSH_TAVERN_DATA_DIR || '').trim() || join(HERE, '..', '..')
const STORE = process.env.DSH_VN_LOOK_FILE || join(DATA_ROOT, 'vn-look.json')

/** 年龄段从幼到老。只有「两边都写了又对不上」才排除，不跨段 */
export const LOOK_AGE_ORDER = ['儿童', '少年', '青年', '中年', '老年']

export const LOOK_VOCAB = {
  cats: {
    age: {
      儿童: ['儿童', '小孩', '孩童', '孩子', '小朋友', '娃娃', '幼童', '幼儿', '男童', '女童', '小童', '小男孩', '小女孩'],
      少年: ['少年', '少女', '青少年', '十几岁', '初中生', '高中生', '少男', '半大'],
      青年: ['青年', '年轻人', '年轻女子', '年轻男子', '小伙', '小伙子', '姑娘', '大姑娘', '年轻'],
      中年: ['中年', '中年人', '大叔', '阿姨', '大婶', '大伯', '中年女子', '中年男子'],
      老年: ['老年', '老人', '老头', '老汉', '老爷爷', '老奶奶', '老太', '老太婆', '老婆婆', '老婆子', '年迈',
        '白发苍苍', '白发', '拄拐', '拄着拐杖', '老爷子', '老太太', '老妇人', '老头子', '老家伙', '老者', '老翁', '老妪'],
    },
    race: {
      人类: ['人类'],
      精灵: ['精灵', '精灵族'],
      兽人: ['兽人', '兽族', '半兽人'],
      天使: ['天使'],
      恶魔: ['恶魔', '魔族'],
      矮人: ['矮人'],
      龙族: ['龙族', '龙人'],
      鱼人: ['鱼人', '人鱼', '鲛人'],
      猫娘: ['猫娘', '猫耳', '猫族'],
      狐娘: ['狐娘', '狐耳', '狐族'],
      兔娘: ['兔娘', '兔耳', '兔族'],
      不死族: ['不死族', '亡灵', '骷髅', '僵尸'],
      机械: ['机械', '机械人', '机器人', '改造人'],
    },
    world: {
      现实: ['现实', '现代', '当代', '现代都市', '都市', '近现代'],
      校园: ['校园', '学园', '学校'],
      古风: ['古风', '古代', '仙侠', '武侠', '修仙'],
      奇幻: ['奇幻', '魔幻', '魔法世界', '剑与魔法'],
      科幻: ['科幻', '未来', '赛博', '星际'],
      末世: ['末世', '末日', '废土'],
      游戏世界: ['游戏世界', '游戏内', '游戏里', '游戏', '网游', '电子游戏', '虚拟世界', 'VR游戏'],
    },
    region: {
      中国: ['中国', '中华', '内地', '北京', '上海', '广州', '深圳', '成都', '重庆', '杭州', '南京', '武汉', '西安', '香港', '澳门', '台湾'],
      印度: ['印度', '孟买', '德里', '新德里', '孟加拉', '加尔各答', '班加罗尔', '恒河'],
      东亚: ['东亚', '日本', '东京', '大阪', '京都', '韩国', '首尔'],
      欧美: ['欧美', '西方', '美国', '纽约', '洛杉矶', '伦敦', '英国', '法国', '巴黎', '欧洲', '德国', '意大利', '俄国', '俄罗斯'],
      中东: ['中东', '迪拜', '阿拉伯', '伊朗', '土耳其', '沙特'],
      非洲: ['非洲', '埃及', '南非'],
      架空: ['架空', '异世界', '异界'],
    },
  },
  // 身份 / 职业。不在这里的词也会被当成「自定义身份词」收着（比如「酒保」「老板娘」）
  kind: [
    '学生', '老师', '教师', '教授', '校长', '院长', '主任', '班长', '学姐', '学长', '学妹', '学弟', '同学', '室友', '队友',
    '服务员', '服务生', '店员', '掌柜', '老板娘', '老板', '摊主', '小贩', '商贩', '店主', '伙计', '小二', '招待',
    '研究员', '科学家', '图书管理员', '管理员', '路人', '行人', '乘客', '旅客', '客人', '顾客',
    '医生', '大夫', '护士', '警察', '警官', '保安', '门卫', '保镖', '士兵', '军官', '将军', '卫兵', '守卫', '侍卫', '骑士', '战士', '佣兵',
    '国王', '王后', '女王', '公主', '王子', '贵族', '仆人', '侍女', '女仆', '管家', '厨师', '酒保', '调酒师',
    '司机', '水手', '船长', '渔夫', '农夫', '农民', '矿工', '铁匠', '木匠', '猎人', '盗贼', '小偷', '刺客',
    '法师', '巫师', '魔法师', '牧师', '修女', '祭司', '海盗', '乞丐', '流浪汉', '记者', '作家', '画家', '歌手', '演员', '模特',
    '运动员', '教练', '工人', '上班族', '白领', '玩家', 'NPC', '摄影师', '舞女', '歌女', '苦力',
  ],
  // 题材编组：同一组的两个词不冲突（校园和现实是一组、古风和奇幻是一组）
  worldGroup: {
    现实: '现实', 校园: '现实', 古风: '奇幻', 奇幻: '奇幻', 科幻: '科幻', 末世: '末世', 游戏世界: '游戏世界',
  },
  // 非人种族只有世界观是这几组（或描写里明确点了这个种族）才允许出场
  nonHuman: ['精灵', '兽人', '天使', '恶魔', '矮人', '龙族', '鱼人', '猫娘', '狐娘', '兔娘', '不死族', '机械'],
  nonHumanWorlds: ['奇幻', '科幻', '游戏世界'],
  // 地点 / 场景里出现这些词，推断「这一层在什么世界」
  placeCues: {
    现实: ['街道', '街头', '街角', '马路', '广场', '商场', '车站', '地铁', '公交', '列车', '火车', '机场', '咖啡', '餐厅', '饭店', '酒吧', '酒店', '公寓', '办公', '公司', '医院', '超市', '便利店', '电影院', '手机'],
    校园: ['教室', '校园', '学校', '操场', '宿舍', '图书馆', '教学楼', '礼堂', '实验室', '食堂', '走廊', '体育馆'],
    古风: ['客栈', '酒楼', '府邸', '皇宫', '衙门', '书院', '集市', '王朝', '宫殿'],
    奇幻: ['城堡', '魔法', '王座', '神殿', '村庄', '巨龙', '迷宫', '地下城'],
    科幻: ['飞船', '太空', '星际', '机甲', '空间站', '实验舱', '殖民地'],
    末世: ['废土', '避难所', '丧尸', '废墟'],
    游戏世界: ['游戏', '服务器', '副本', '公屏', '公会', '新手村', '主城', '上线', '下线', '登录', '网游', 'NPC', '战局', '匹配'],
  },
}

const STOP_CHARS = new Set(['的', '了', '和', '与', '在', '是', '个', '位', '名', '群', '们', '着', '地', '得', '之', '及', '或', '等', '一', '些'])
const MAX_WORD = 16
const MAX_WORDS = 12

export function emptyLookTags() {
  return { kind: [], age: [], race: [], world: [], region: [] }
}

function pushTag(tags, cat, canon) {
  const text = String(canon || '').trim()
  if (!text) return
  if (cat === 'kind') {
    // 单字（「的」「甲」）、或整段都是「一名 / 一个 / 这位」这种虚词碎片的，不当身份词
    if (text.length < 2) return
    if ([...text].every(ch => STOP_CHARS.has(ch))) return
  }
  const row = tags[cat]
  if (row && row.indexOf(text) < 0) row.push(text)
}

/** 把词表摊平成「按长度从长到短」的表面词表，最长优先匹配（`游戏世界` 先于 `游戏`） */
export function lookIndex(vocab = LOOK_VOCAB) {
  const index = []
  const cats = (vocab && vocab.cats) || {}
  for (const cat of ['age', 'race', 'world', 'region']) {
    const table = cats[cat] || {}
    for (const [canon, surfaces] of Object.entries(table)) {
      for (const surface of [canon].concat(Array.isArray(surfaces) ? surfaces : [])) {
        const key = String(surface || '').toLowerCase()
        if (key) index.push({ key, cat, canon })
      }
    }
  }
  const seenKind = new Set()
  for (const word of (vocab && vocab.kind) || []) {
    const text = String(word || '')
    const key = text.toLowerCase()
    if (!key || seenKind.has(key)) continue
    seenKind.add(key)
    index.push({ key, cat: 'kind', canon: text })
  }
  index.sort((a, b) => b.key.length - a.key.length || a.key.localeCompare(b.key))
  return index
}

/**
 * 把一串连着写的字按词表切开。`人类学生` → 人类(race) + 学生(kind)；
 * 认不出的连续片段算「自定义身份词」（单字不要，避免「的」「甲」这种噪声）。
 */
export function lookScan(chunk, index) {
  const raw = String(chunk || '')
  const text = raw.toLowerCase()
  const out = []
  let rest = ''
  let i = 0
  while (i < text.length) {
    let hit = null
    for (let k = 0; k < index.length; k += 1) {
      const item = index[k]
      if (text.startsWith(item.key, i)) { hit = item; break }
    }
    if (hit) {
      if (rest) { out.push({ cat: 'kind', canon: rest }); rest = '' }
      out.push({ cat: hit.cat, canon: hit.canon })
      i += hit.key.length
    } else {
      rest += raw.slice(i, i + 1)
      i += 1
    }
  }
  if (rest) out.push({ cat: 'kind', canon: rest })
  return out
}

/** 一段文字（逗号 / 空格 / 顿号分开的短词）→ 标签。用于模型 `look` 与手动填的标签 */
export function lookParse(text, vocab = LOOK_VOCAB) {
  const index = lookIndex(vocab)
  const tags = emptyLookTags()
  const chunks = String(text || '').split(/[\s,，、;；:：|/\\]+/)
  for (const chunk0 of chunks) {
    const chunk = chunk0.trim().replace(/[0-9０-９]+$/g, '')
    if (!chunk) continue
    for (const hit of lookScan(chunk, index)) pushTag(tags, hit.cat, hit.canon)
  }
  return tags
}

/** 文件名（或素材库路径）→ 标签。分隔符 `_ - 空格 · .` 都认，末尾数字是编号不参与 */
export function lookFileName(file, vocab = LOOK_VOCAB) {
  const index = lookIndex(vocab)
  const tags = emptyLookTags()
  const base = String(file || '').split(/[\\/]/).pop().replace(/\.[^.]+$/, '')
  const chunks = base.split(/[\s_\-·・.，,、;；|/\\]+/)
  for (const chunk0 of chunks) {
    const chunk = chunk0.trim().replace(/[0-9０-９]+$/g, '')
    if (!chunk) continue
    for (const hit of lookScan(chunk, index)) pushTag(tags, hit.cat, hit.canon)
  }
  return tags
}

/**
 * 这一层在哪 / 什么世界：地点、场景、区域变量拼起来扫一遍。
 * 只回「题材世界 + 地域」，不认年龄 / 身份（那不是地点能给的）。
 */
export function lookPlace(text, vocab = LOOK_VOCAB) {
  const index = lookIndex(vocab)
  const tags = emptyLookTags()
  const raw = String(text || '')
  for (const hit of lookScan(raw, index)) {
    if (hit.cat === 'world' || hit.cat === 'region') pushTag(tags, hit.cat, hit.canon)
  }
  const low = raw.toLowerCase()
  const cues = (vocab && vocab.placeCues) || {}
  for (const [world, words] of Object.entries(cues)) {
    for (const word of Array.isArray(words) ? words : []) {
      if (word && low.includes(String(word).toLowerCase())) {
        pushTag(tags, 'world', world)
        break
      }
    }
  }
  return { world: tags.world, region: tags.region }
}

/**
 * 模型交上来的 `looks`：`[{ name, look }]` → 能存的小列表。
 * 只认这两个字段；旁白不是人、空名字 / 空 look / 重复名字都丢掉（同名只留第一条）。
 */
export function cleanLookRows(value) {
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(value) ? value : []) {
    const name = String((item && item.name) || '').trim().slice(0, 40)
    const look = String((item && item.look) || '').replace(/\s+/g, ' ').trim().slice(0, 120)
    if (!name || !look) continue
    const low = name.toLowerCase()
    if (low === '旁白' || low === '叙述' || low === 'narrator') continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ name, look })
    if (out.length >= MAX_WORDS) break
  }
  return out
}

/** 把标签排成界面上显示的一串词（身份 → 年龄 → 种族 → 世界 → 地域） */
export function lookTagWords(tags) {
  const out = []
  const src = tags || {}
  for (const cat of ['kind', 'age', 'race', 'world', 'region']) {
    for (const word of Array.isArray(src[cat]) ? src[cat] : []) {
      if (word && out.indexOf(word) < 0) out.push(String(word))
    }
  }
  return out
}

/** 手动填的标签里允许存的原词（清掉空白和重复，限长限量）；空 = 清掉覆盖回到自动识别 */
export function cleanLookWords(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(/[\s,，、;；|]+/)
  const out = []
  for (const item of list) {
    const word = String(item || '').trim().replace(/[0-9０-９]+$/g, '').slice(0, MAX_WORD)
    if (!word || word.length < 2) continue
    if (out.indexOf(word) < 0) out.push(word)
    if (out.length >= MAX_WORDS) break
  }
  return out
}

/* ---------------- 存档：data/vn-look.json ----------------
 * {
 *   tags:  { "library/<卡或_shared>/路人/女/xxx.webp": ["小贩","老年","人类"] },   // 手动覆盖（原词）
 *   cards: { "<卡目录键>": { world: "校园", region: "中国" } }                   // 卡默认设定（规范名）
 * }
 */

function emptyDoc() {
  return { tags: {}, cards: {} }
}

async function readDoc() {
  try {
    const parsed = JSON.parse(await readFile(STORE, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return emptyDoc()
    const tags = {}
    if (parsed.tags && typeof parsed.tags === 'object') {
      for (const [url, words] of Object.entries(parsed.tags)) {
        const clean = cleanLookWords(words)
        if (url && clean.length) tags[String(url)] = clean
      }
    }
    const cards = {}
    if (parsed.cards && typeof parsed.cards === 'object') {
      for (const [key, row] of Object.entries(parsed.cards)) {
        if (!key || !row || typeof row !== 'object') continue
        const world = String(row.world || '')
        const region = String(row.region || '')
        if (!LOOK_VOCAB.cats.world[world] && !LOOK_VOCAB.cats.region[region]) continue
        cards[String(key)] = {
          world: LOOK_VOCAB.cats.world[world] ? world : '',
          region: LOOK_VOCAB.cats.region[region] ? region : '',
        }
      }
    }
    return { tags, cards }
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      console.warn('[dsh-tavern-visual-novel] 读路人标签失败:', error.message)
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
    console.warn('[dsh-tavern-visual-novel] 写路人标签失败:', error.message)
    return false
  }
}

let chain = Promise.resolve()
function serial(job) {
  const next = chain.then(job, job)
  chain = next.then(() => undefined, () => undefined)
  return next
}

export async function readLookDoc() {
  return readDoc()
}

/** 存一张图的标签覆盖。words 为空 = 删掉覆盖（回到文件名自动识别） */
export async function saveLookTags(url, words) {
  const key = String(url || '').trim()
  const clean = cleanLookWords(words)
  return serial(async () => {
    if (!key) return { ok: false, error: '缺少图片地址' }
    const doc = await readDoc()
    if (clean.length) doc.tags[key] = clean
    else delete doc.tags[key]
    await writeDoc(doc)
    return { ok: true, words: clean }
  })
}

/** 存卡默认题材 / 地域（传空 = 不设，回到「未知，不参与冲突」） */
export async function saveLookCard(cardKey, patch = {}) {
  const key = String(cardKey || '').trim()
  return serial(async () => {
    if (!key) return { ok: false, error: '认不出这是哪张卡' }
    const doc = await readDoc()
    const world = LOOK_VOCAB.cats.world[String(patch.world || '')] ? String(patch.world || '') : ''
    const region = LOOK_VOCAB.cats.region[String(patch.region || '')] ? String(patch.region || '') : ''
    if (!world && !region) delete doc.cards[key]
    else doc.cards[key] = { world, region }
    await writeDoc(doc)
    return { ok: true, card: { world, region } }
  })
}

/**
 * 一张图最终用哪份标签：手动覆盖（按原词再分类）优先，否则从文件名拆。
 * 返回统一形状 { kind, age, race, world, region }。
 */
export function lookTagsOfUrl(url, doc, vocab = LOOK_VOCAB) {
  const key = String(url || '')
  const override = doc && doc.tags && Array.isArray(doc.tags[key]) ? doc.tags[key] : null
  if (override && override.length) return lookParse(override.join(','), vocab)
  return lookFileName(key, vocab)
}
