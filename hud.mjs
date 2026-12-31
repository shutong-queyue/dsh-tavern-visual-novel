/**
 * 变量展示区（HUD）：从 `stat_data` 里挑出「值得常驻在屏幕上的数字」。
 *
 * 为什么单开一层：`vars.mjs` 只认八个字段（地点/时间/NPC…），那是「驱动舞台」用的；
 * 玩家真正想随时看到的是另外一类东西 —— 自己的血条、钱、某人对自己的好感。
 * 这些字段每张卡写法都不一样（`生命` / `HP` / `血量`、`好感度` / `好感` / `affection`），
 * 而且大多埋在 `NPC.小艾.好感度` 这种位置，不可能让用户逐个指路径。
 *
 * 所以这一层的定位和 vars.mjs 一样：**猜 + 让人改**。
 *   1. 按词的规则表分类（命中即收，不猜「任意数字」—— 否则一张卡的几十个数字全上台）；
 *   2. 好感类自动从路径里拆出「这是谁的好感」；
 *   3. 收错了 / 不想看：面板里勾掉（`manifest.hud.hidden`），或者手动钉一条（`pinned`）。
 *
 * 只读不写。取到的值一律走 `readFixed`，面板上改过值的字段在 HUD 里也是改后的值。
 */

import { readFixed } from './vars.mjs'

/** 别钻进这些子树：MVU 元数据 + 模板残留，和 vars.mjs 保持同一份 */
const SKIP_KEYS = new Set(['$meta', '$schema', 'initvar', 'stat_data'])

/** 深度和条数上限：有的卡变量几百 KB，HUD 只要最上面这几层 */
const MAX_DEPTH = 4
/** 收上来的**行**上限（不是扫描的叶子数，见下面的 `collect`） */
const MAX_ROWS = 120
/** 扫描叶子数的硬上限：只是防着变量树畸形（上万片叶子）时卡死主线程 */
const SCAN_MAX = 4000

/**
 * 规则表。`group` 决定进哪一栏，`tone` 决定颜色。
 *
 * 关键词一律小写比较；中文词直接比，英文词要求「整词或包含」——
 * `hp` 这种两字母词如果只做包含，`shape` 也会中招，所以短英文词单独走整词匹配。
 */
const RULES = [
  { group: 'vital', tone: 'hp', words: ['生命值', '生命', '血量', '气血', '体力', '耐力', '精力', 'stamina', 'health', 'hp'] },
  { group: 'vital', tone: 'mp', words: ['法力', '魔力', '灵力', '精神力', '精神值', '理智', 'san值', 'sanity', 'mana', 'mp'] },
  // 心情/情绪：很多卡的主角容器里只有「精力 + 心情」两个数，不认它就等于主角面板空着
  { group: 'vital', tone: 'mood', words: ['心情', '情绪', '心境', 'mood', 'spirit'] },
  { group: 'vital', tone: 'coin', words: ['金钱', '金币', '银币', '铜币', '余额', '灵石', 'money', 'gold', 'coin'] },
  { group: 'attr', tone: 'attr', words: ['等级', '级别', '经验', '声望', '魅力', '力量', '敏捷', '智力', '幸运', '攻击', '防御', 'level', 'exp', 'charm', 'strength'] },
  { group: 'affinity', tone: 'like', words: ['好感度', '好感', '羁绊', '信任', '亲密', '爱意', 'affection', 'favor', 'favour', 'love'] },
]

/** 两三个字母的英文词太容易误伤（hp ⊂ shape），改成整词比对 */
const SHORT_WORD = /^[a-z]{1,4}$/
/** 好感这一栏的「主词」：一个人有多个好感字段时优先留它 */
const AFFINITY_MAIN = ['好感度', '好感', 'affection', 'favor', 'favour']

function lower(value) {
  return String(value === null || value === undefined ? '' : value).trim().toLowerCase()
}

/** key 命中某条规则没有 */
function hitRule(key, rule) {
  const k = lower(key)
  if (!k) return false
  for (const word of rule.words) {
    const w = lower(word)
    if (k === w) return true
    if (SHORT_WORD.test(w)) {
      // 短英文词不能裸做「包含」：`shape` 会命中 `hp`、`mood` 会命中 `mp`。
      // 但整词又太死 —— 中文卡里 `HP上限` / `MP值` 很常见，所以要求它前后不是字母。
      const at = k.indexOf(w)
      if (at < 0) continue
      const before = k.charAt(at - 1)
      const after = k.charAt(at + w.length)
      if (!/[a-z]/.test(before) && !/[a-z]/.test(after)) return true
      continue
    }
    if (k.includes(w)) return true
  }
  return false
}

function ruleOf(key) {
  for (const rule of RULES) if (hitRule(key, rule)) return rule
  return null
}

function isAffinityKey(key) {
  return hitRule(key, RULES.find(rule => rule.group === 'affinity'))
}

function isMainAffinity(key) {
  const k = lower(key)
  return AFFINITY_MAIN.some(word => k === lower(word))
}

/**
 * 把一个值读成「数字 / 满格」。
 * 认这三种写法：`86`、`86/100`、`"86 / 100"`。别的一律返回 null（文本型好感另算）。
 */
export function readAmount(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { num: value, max: 0 } : null
  }
  if (typeof value === 'string') {
    const text = value.trim()
    const at = /^(-?\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(text)
    if (at) return { num: Number(at[1]), max: Number(at[2]) }
    if (/^-?\d+(?:\.\d+)?$/.test(text)) return { num: Number(text), max: 0 }
  }
  return null
}

/** 值能不能进 HUD。数字/分数当然能；好感这一栏额外允许短文本（「亲密」「戒备」）。 */
function usableValue(rule, value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'object') return null
  const amount = readAmount(value)
  if (amount) {
    // 布尔值在 JS 里不是 number，但 true/false 转字符串后也进不来，这里只是明确一下
    return { amount, text: String(value).trim() }
  }
  if (rule && rule.group === 'affinity') {
    const text = String(value).trim()
    if (text && text.length <= 20) return { amount: null, text }
  }
  return null
}

/**
 * 好感这条是谁的。
 *
 * 三种常见写法都要认：
 *   `NPC.小艾.好感度`  → 值是最后一段，人名在上一段
 *   `小艾.好感`        → 人名是上一段
 *   `好感度.小艾`      → 人名是最后一段（容器在前）
 * 认不出来就返回空字符串，前端只显示字段名。
 */
export function personOf(path, key) {
  const segs = String(path || '').split('.').filter(Boolean)
  if (!segs.length) return ''
  const parent = segs.slice(0, -1)
  if (isAffinityKey(key)) {
    if (!parent.length) return ''
    const up = parent[parent.length - 1]
    return isAffinityKey(up) || SKIP_KEYS.has(up) ? '' : up
  }
  // key 不是好感词 → 它本身可能就是人名（容器写法）
  if (parent.length && isAffinityKey(parent[parent.length - 1])) return String(key)
  return ''
}

/**
 * 自选行的「上级标签」。
 *
 * 光写「外貌」「胸围」没人知道是谁的 —— 这类字段在卡里遍地都是，一个
 * `NPC.小艾.外貌.胸围` 和 `NPC.林小雨.外貌.胸围` 在屏幕上长得一模一样。
 * 所以把路径上**除了叶子之外的每一段**都带出来：`艾米 · 当前穿着 · 内层`。
 *
 * 纯容器名（`NPC` / `角色` / `世界`…）不算信息，去掉：
 * 「NPC · 小艾 · 外貌」里那个 NPC 只是卡的结构，不是这个人的名字。
 */
const CONTAINER_SEGS = new Set([
  'npc', 'npcs', 'characters', 'cast', '角色', '人物', '在场人物', '登场人物',
  '世界', 'world', 'stat_data', '变量', '数据',
])

export function ancestorLabels(path) {
  const segs = String(path || '').split('.').filter(Boolean)
  if (segs.length < 2) return []
  return segs.slice(0, -1).filter((seg) => {
    const text = String(seg).trim()
    if (!text || SKIP_KEYS.has(text)) return false
    return !CONTAINER_SEGS.has(text.toLowerCase())
  })
}

/** 主角容器可能叫什么。中文卡基本是「主角 / 玩家」，英文卡是 player / protagonist */
const PLAYER_ROOTS = ['主角', '玩家', '我方', '自己', 'player', 'protagonist', 'mc', 'me']

/**
 * 这一条是不是「主角自己的」。
 *
 * 用来把自选里挂在主角容器底下的路径（`主角.学籍`）并进左上角主角那一块 ——
 * 用户的原话是「主角的相关内容必须并到主角板块」：学籍写在「自选」里，
 * 看着像跟主角无关的杂项。
 *
 * `roots` 由调用方补：映射里 `playerName` 那条路径的第一段，以及变量里读到的主角名
 * （有的卡容器就叫 `阿明`，光靠词表认不出来）。
 *
 * 不只比第一段：主角有时被塞在人物表里（`角色.阿明·示例.学籍`），
 * 那种写法第一段是 `角色`，只看开头会漏。
 */
export function isPlayerPath(path, roots) {
  const segs = String(path || '').split('.').filter(Boolean)
  if (segs.length < 2) return false
  const extra = Array.isArray(roots) ? roots : []
  const names = PLAYER_ROOTS.concat(extra)
    .map(root => String(root || '').trim().toLowerCase())
    .filter(Boolean)
  if (!names.length) return false
  return segs.slice(0, -1).some(seg => names.indexOf(String(seg).trim().toLowerCase()) >= 0)
}

/**
 * 人物柜子（`NPC` / `角色` / `人物`…）底下的数值是**那个人自己的**，不是主角的。
 *
 * 左边「主角」块只该放主角的数。一张卡有几个人，就有一条同名的「等级」
 * （`NPC.小红.等级 = 33`、`NPC.小月.等级 = 32`…），全塞进去以后用户看到的
 * 是一列一模一样的「等级」，分不清哪条是自己的 —— 实测那张卡就是这么多出 6 条。
 *
 * 例外：这个人**就是主角本人**（`角色.阿明·示例.等级`），由 `isPlayerPath` 认。
 * 真想把某个 NPC 的属性摆上台，走面板「＋ 手动加一条」—— 自选行不受这里管。
 */
const CAST_SEGS = new Set([
  'npc', 'npcs', 'characters', 'character', 'cast', '角色', '人物',
  '在场人物', '登场人物', '配角', '路人',
])

function underCast(path, playerRoots) {
  const segs = String(path || '').split('.').filter(Boolean)
  if (segs.length < 2) return false
  const parents = segs.slice(0, -1).map(seg => String(seg).trim().toLowerCase())
  if (!parents.some(seg => CAST_SEGS.has(seg))) return false
  return !isPlayerPath(path, playerRoots)
}

/**
 * 面板里拖出来的顺序。`order` 是一串路径；不在表里的排后面、保持原来的相对顺序
 * （V8 的 sort 稳定，所以同分会原样留着）—— 新钉的一条第一次出现时自然落在末尾。
 */
function applyOrder(rows, order) {
  if (!order.length || rows.length < 2) return rows
  const pos = new Map()
  order.forEach((path, index) => { if (!pos.has(path)) pos.set(path, index) })
  return rows.slice().sort((a, b) => {
    const ai = pos.has(a.path) ? pos.get(a.path) : Number.MAX_SAFE_INTEGER
    const bi = pos.has(b.path) ? pos.get(b.path) : Number.MAX_SAFE_INTEGER
    return ai === bi ? 0 : (ai < bi ? -1 : 1)
  })
}

/** 有条就出条：有满格按满格；没有满格但值在 0..100 之间按 100 当满格 */
function ratioOf(amount) {
  if (!amount) return 0
  const num = Number(amount.num)
  const max = Number(amount.max)
  if (!Number.isFinite(num)) return 0
  if (max > 0) return Math.max(0, Math.min(1, num / max))
  if (num >= 0 && num <= 100) return num / 100
  return 0
}

/**
 * 遍历变量树，把叶子摊平。
 *
 * 这里的上限只防畸形变量树，**不能**按「命中多少行」来卡：
 * 以前 `out.length >= 120` 就整个 return，而一张卡的 `NPC` 容器往往有六七个人、
 * 每人二十多个字段 —— 光 NPC 那一段就超过 120 片叶子，排在它后面的 `主角 / 资产`
 * 一片都没扫到。表现就是「好感度全有，主角面板一个数都没有」（实测那张卡就是这样）。
 * 所以扫描上限抬到 4000，真正的条数上限放到 `buildHud` 里按命中行数算。
 */
function collect(stat) {
  const out = []
  const walk = (node, prefix, depth) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return
    if (depth > MAX_DEPTH || out.length >= SCAN_MAX) return
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue
      if (out.length >= SCAN_MAX) return
      const value = node[key]
      const path = prefix ? prefix + '.' + key : key
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        walk(value, path, depth + 1)
        continue
      }
      if (Array.isArray(value)) continue
      out.push({ path, key, value })
    }
  }
  walk(stat, '', 0)
  return out
}

/** 被勾掉的条目在面板上要一行可读的说明（`text` 是「这行显示什么值」，别混用） */
function describeRow(row) {
  return (row.name ? row.name + ' · ' : '') + row.label + ' = ' + row.value
}

/**
 * 生成 HUD 数据。
 *
 * @param {object} stat       `stat_data` 那一层
 * @param {object} [options]
 * @param {object} [options.fixed]   面板上改过的值（`manifest.varFixed`）
 * @param {string[]} [options.hidden] 用户勾掉的路径
 * @param {Array} [options.pinned]   用户手动钉的 `[{ path, label, off }]`
 * @param {string[]} [options.order] 面板里拖出来的行顺序（路径数组）
 * @param {string[]} [options.playerRoots] 额外的「主角容器」候选名
 * @param {object|string[]} [options.touched] 这一层（及往前几层）mvu 回执里**真改过**的路径。
 *   对象写法 `{ '好感.小红': 3 }` = 最后一次写在第 3 层；数组写法 = 只表示「写过」。
 *   同一个人有多份好感时用它决定留哪条 —— 卡常把好感抄两份、模型只更新其中一份。
 * @returns {{ vital: object[], attr: object[], affinity: object[], pinned: object[],
 *             hidden: object[], count: number, hasAny: boolean, order: string[] }}
 */
export function buildHud(stat, options = {}) {
  const fixed = options.fixed && typeof options.fixed === 'object' ? options.fixed : {}
  const hiddenSet = new Set(Array.isArray(options.hidden) ? options.hidden.map(String) : [])
  const pinnedList = Array.isArray(options.pinned) ? options.pinned : []
  const orderList = Array.isArray(options.order)
    ? options.order.map(item => String(item || '').trim()).filter(Boolean)
    : []
  const playerRoots = Array.isArray(options.playerRoots) ? options.playerRoots : []

  const vital = []
  const attr = []
  const affinityRaw = []
  const hidden = []

  if (stat && typeof stat === 'object') {
    const affinityRule = RULES.find(rule => rule.group === 'affinity')
    for (const leaf of collect(stat)) {
      // 真正的条数上限在这里：收满 120 行就停。扫描阶段不再提前收工，
      // 否则排在前面的 `NPC` 一多，后面的 `主角 / 资产` 永远轮不到。
      if (vital.length + attr.length + affinityRaw.length >= MAX_ROWS) break
      // 只认名字像的：不猜「任意数字」
      let rule = ruleOf(leaf.key)
      if (!rule) {
        // 容器写法：`好感度.小艾 = 30` —— 值是数字，键是人名，像不像由**上一层**决定。
        // 不看上一层的话，这种卡（把好感度单独放一个容器、键是人名）一条都收不上来。
        const parent = String(leaf.path).split('.').slice(0, -1).pop() || ''
        if (parent && isAffinityKey(parent)) rule = affinityRule
      }
      if (!rule) continue
      // 人物柜子底下的「等级 / 魅力 / 生命」是那个人的，不是主角的 —— 不进主角块。
      // 不挡的话：有几个人就冒出几条同名的「等级」，用户看到一列 33 / 32 / 27 / 27…
      if ((rule.group === 'vital' || rule.group === 'attr') && underCast(leaf.path, playerRoots)) continue
      // 读值走 readFixed —— 面板改了值，HUD 必须显示改后的
      const raw = readFixed(stat, leaf.path, fixed)
      const got = usableValue(rule, raw)
      if (!got) continue

      const amount = got.amount
      const row = {
        group: rule.group,
        tone: rule.tone,
        path: leaf.path,
        key: leaf.key,
        // 容器写法 `好感.小红 = 14/100`：键是人名，`leaf.key` 也是人名 ——
        // 直接拿它当字段名，面板上就成「小红 · 小红」（实测「甲 · 甲」同款）。
        // 这种行改拿**上一段**当字段名（`好感` / `羁绊`），容器名本来就是字段名。
        label: String(
          rule.group === 'affinity' && !isAffinityKey(leaf.key)
            ? (String(leaf.path).split('.').slice(0, -1).pop() || leaf.key)
            : leaf.key,
        ).slice(0, 20),
        name: rule.group === 'affinity' ? personOf(leaf.path, leaf.key) : '',
        value: got.text.length > 24 ? got.text.slice(0, 24) : got.text,
        text: amount ? '' : got.text,
        num: amount ? amount.num : null,
        max: amount ? amount.max : 0,
        ratio: ratioOf(amount),
        // 改过值的标一笔：面板里一眼能看出「这不是卡里原来的数」
        fixed: Object.prototype.hasOwnProperty.call(fixed, leaf.path) || Object.prototype.hasOwnProperty.call(fixed, leaf.key),
        main: rule.group === 'affinity' ? isMainAffinity(leaf.key) : false,
      }

      if (hiddenSet.has(leaf.path)) { hidden.push({ ...row, note: describeRow(row) }); continue }
      if (rule.group === 'vital') vital.push(row)
      else if (rule.group === 'attr') attr.push(row)
      else affinityRaw.push(row)
    }
  }

  // 一个人只留一条：**最近被写过的那条**优先，其次「好感度」这种主词，再次值有数字的。
  // 不合并的话，一张卡里有 `好感度` + `好感阶段` 两个字段，同一个人会在 HUD 上出现两行。
  //
  // 为什么「最近写过的」排最前：同一张卡常把好感抄两份（有的剧本卡就是
  // `NPC.小红.好感度 = 10/25` 加 `好感.小红 = 12/25`），而模型结算时**只改其中一份** ——
  // 回执里明写着 `set /stat_data/好感/小红: 11/25 → 12/25`，NPC 里那份一个字没动。
  // 以前按「词更正」挑，挑中的永远是那份不更新的旧快照，屏幕上就是「变量都 12 了，
  // 左边还是 10」。现在按回执里「最后一次写在第几层」挑，谁新就显示谁；
  // `touched` 为空（老宿主 / 读不到回执）时退回原来的规则，一个字都不变。
  const touchedAt = (() => {
    const raw = options.touched
    if (!raw || typeof raw !== 'object') return new Map()
    // 数组 = 只有「写过 / 没写过」，一律按第 1 层算（老调用方式）
    if (Array.isArray(raw)) return new Map(raw.map(path => [String(path || '').trim(), 1]).filter(pair => pair[0]))
    return new Map(Object.keys(raw).map(path => [path, Number(raw[path]) || 0]))
  })()
  const byPerson = new Map()
  const unnamed = []
  for (const row of affinityRaw) {
    if (!row.name) { unnamed.push(row); continue }
    const before = byPerson.get(row.name)
    if (!before) { byPerson.set(row.name, row); continue }
    const better = (a, b) => {
      const at = touchedAt.get(a.path) || 0
      const bt = touchedAt.get(b.path) || 0
      if (at !== bt) return bt - at
      if (a.main !== b.main) return a.main ? -1 : 1
      const an = typeof a.num === 'number' ? 1 : 0
      const bn = typeof b.num === 'number' ? 1 : 0
      return bn - an
    }
    if (better(row, before) < 0) byPerson.set(row.name, row)
  }
  const affinity = Array.from(byPerson.values()).concat(unnamed)

  // 手动钉的：路径可以不在规则表里（用户就想看某个奇怪字段）。
  //
  // 2.30.0 起**一律保留**，哪怕这一层读不到值、或者面板上刚被取消了勾选：
  // 面板要把它们画成「置灰 + 删除」，而不是让它们凭空消失。以前取消勾选 = 直接从
  // `pinned` 里删掉，用户看到的是「这条没了，想勾回来得重新搜一遍那条路径」；
  // 读不到的行以前也直接跳过，于是路径失效之后连删都删不掉。
  const pinned = []
  for (const item of pinnedList) {
    const path = String(item && item.path ? item.path : '').trim()
    if (!path) continue
    const raw = readFixed(stat || {}, path, fixed)
    const readable = raw !== null && raw !== undefined && typeof raw !== 'object'
    const text = readable ? String(raw).trim() : ''
    const leaf = path.split('.').pop() || path
    pinned.push({
      group: 'pinned',
      tone: 'pin',
      path,
      key: leaf,
      label: String((item && item.label) || leaf).slice(0, 20),
      // `艾米 · 当前穿着 · 内层`：上级标签由前端拼到名字前面，这里只给分段
      parents: ancestorLabels(path),
      // 挂在本局主角容器底下 → 前端并进左上角「主角」那一块，不另起「自选」
      player: isPlayerPath(path, playerRoots),
      name: '',
      value: text.length > 24 ? text.slice(0, 24) : text,
      text,
      num: null,
      max: 0,
      ratio: 0,
      fixed: false,
      main: false,
      // 面板上取消勾选过：值还在，只是暂时不上台
      off: Boolean(item && item.off),
      // 这一层读不到（路径改了 / 还没结算）：面板上仍要看得到、删得掉
      missing: !text,
    })
  }

  const shownPinned = pinned.filter(row => !row.off && !row.missing)
  const count = vital.length + attr.length + affinity.length + shownPinned.length
  return {
    vital: applyOrder(vital, orderList),
    attr: applyOrder(attr, orderList),
    affinity: applyOrder(affinity, orderList),
    pinned: applyOrder(pinned, orderList),
    hidden: applyOrder(hidden, orderList),
    count,
    hasAny: count > 0,
    // 把生效的顺序回给前端：主角块里「数值行 + 主角的自选行」要按同一份顺序混排
    order: orderList,
  }
}

// ---------- 自定义模块：用户自己指的那几条路径 ----------

/** 一个模块最多列这么多行：`背包` 里可能上百件，一屏放不下也不该全塞给 DOM */
const MODULE_MAX_ROWS = 60

/** 把任意值压成一行字。对象用「键:值 · 键:值」，数组用顿号连。 */
function flatText(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') {
    if (Array.isArray(value)) return value.map(flatText).filter(Boolean).join('、')
    return Object.keys(value)
      .filter(key => !SKIP_KEYS.has(key))
      .map(key => key + ':' + flatText(value[key]))
      .filter(item => !item.endsWith(':'))
      .join(' · ')
  }
  return String(value).trim()
}

/**
 * 一条路径的当前内容 → 弹层里能直接画的东西。
 *
 * 三种形状分开，因为画法不一样：
 *   `scalar` 一个大字（`装备栏.状态 = 完好`）；
 *   `object` 一行一个字段（`装备栏.容量 = 3/9`）；
 *   `list`   一行一个条目（`背包 = [回魂丹, 符纸]`）。
 * 对象只下探一层：再深就该用「变量」页去看树了，弹层里层层缩进反而看不清。
 */
function moduleRows(raw) {
  const rows = []
  const push = (key, value) => {
    if (rows.length >= MODULE_MAX_ROWS) return
    const text = flatText(value)
    if (!text) return
    rows.push({
      key: String(key).slice(0, 16),
      value: text.length > 80 ? text.slice(0, 80) + '…' : text,
    })
  }
  if (Array.isArray(raw)) {
    raw.slice(0, MODULE_MAX_ROWS).forEach((item, index) => push(index + 1, item))
    return { kind: 'list', rows, count: raw.length }
  }
  if (raw && typeof raw === 'object') {
    for (const key of Object.keys(raw)) {
      if (SKIP_KEYS.has(key)) continue
      const value = raw[key]
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const sub of Object.keys(value)) {
          if (SKIP_KEYS.has(sub)) continue
          push(key + '.' + sub, value[sub])
        }
        continue
      }
      push(key, value)
    }
    return { kind: 'object', rows, count: Object.keys(raw).length }
  }
  const text = flatText(raw)
  return { kind: 'scalar', value: text, rows: [], count: text ? 1 : 0 }
}

/**
 * 一条路径的内容 → 一棵能逐层点开的树。
 *
 * 打包之后一个钮下面常常躺着好几层（`背包 › 药品 › 回复药 › 10`）。以前
 * `moduleRows` 只往下拆一层，再深就把整块压成一段 `{"上装":"白裙",…}` ——
 * 这正是「打包穿搭」最难看的形态。留成树，前端一层一屏地往下点。
 *
 * 节点上限不按「层数」算，按**总节点数**：一棵 5 层但只有 12 个叶子的树，比
 * 一棵 2 层 300 个叶子的树好读得多。超了就截断并标 `cut`，让前端明说而不是装作全给了。
 */
const MODULE_TREE_MAX = 400

function moduleTree(raw) {
  const box = { used: 0, cut: false }
  const build = (value) => {
    const pairs = Array.isArray(value)
      ? value.map((item, index) => [String(index + 1), item])
      : (value && typeof value === 'object'
        ? Object.keys(value).filter(key => !SKIP_KEYS.has(key)).map(key => [key, value[key]])
        : null)
    if (!pairs) {
      const text = flatText(value)
      if (!text) return null
      box.used += 1
      return { key: '', value: text.length > 120 ? text.slice(0, 120) + '…' : text, count: 0, children: [], cut: false }
    }
    const children = []
    for (const [key, sub] of pairs) {
      if (box.used >= MODULE_TREE_MAX) { box.cut = true; break }
      const child = build(sub)
      if (!child) continue
      child.key = key
      children.push(child)
    }
    return { key: '', value: '', count: pairs.length, children, cut: false }
  }
  const root = build(raw)
  if (!root) return null
  return { ...root, cut: box.cut }
}

/** 一组路径的公共前缀（按 `.` 分段）。没有公共段就返回空串。 */
function commonPrefix(paths) {
  if (!Array.isArray(paths) || paths.length < 2) return ''
  const split = paths.map(path => String(path).split('.'))
  const first = split[0]
  let size = 0
  while (size < first.length && split.every(segs => segs[size] === first[size])) size++
  // 全都一样长时不要吃掉最后一段：那是「值本身」，不是前缀
  if (size === first.length) size -= 1
  return size > 0 ? first.slice(0, size).join('.') : ''
}

/**
 * 生成右侧圆钮要显示的内容。
 *
 * `configs` 来自 `manifest.hud.modules`（用户在面板里挑的路径 + 自己起的名）。
 * 读不到就跳过 —— 换一张卡、或者这一层还没结算时，不该冒出一个空钮。
 *
 * 2.23.0 起一条配置可以是**一组路径**（`paths`）：用户在搜索里把同名的那几个
 * （`NPC.小艾.胸围` / `NPC.林小雨.胸围` …）打包成一个钮。弹层里一行一个，
 * 键名取「公共前缀之后剩下的那截」——`小艾.胸围` 比 `NPC.小艾.胸围` 好读。
 */
export function buildModules(stat, configs, options = {}) {
  const fixed = options.fixed && typeof options.fixed === 'object' ? options.fixed : {}
  const list = Array.isArray(configs) ? configs : []
  const out = []
  for (const cfg of list) {
    const single = String(cfg && cfg.path ? cfg.path : '').trim()
    const many = Array.isArray(cfg && cfg.paths)
      ? cfg.paths.map(item => String(item || '').trim()).filter(Boolean)
      : []
    const paths = Array.from(new Set(many.length ? many : (single ? [single] : []))).slice(0, 40)
    if (!paths.length) continue
    const label = String((cfg && cfg.label) || paths[0].split('.').pop() || paths[0]).slice(0, 14)
    const icon = String((cfg && cfg.icon) || '').slice(0, 2) || '◆'

    if (paths.length === 1) {
      const raw = readFixed(stat || {}, paths[0], fixed)
      if (raw === null || raw === undefined) continue
      out.push({ path: paths[0], label, icon, ...moduleRows(raw), tree: moduleTree(raw) })
      continue
    }

    // 打包：一条路径一行。读不到的跳过（某个 NPC 这层没这个字段是常事）
    const head = commonPrefix(paths)
    const rows = []
    const shorts = []
    for (const path of paths) {
      shorts.push(head && path.startsWith(head + '.') ? path.slice(head.length + 1) : path)
    }
    // 弹层里那列只有 60 多像素宽，`小艾.好感度` 会被截成「小艾.好感…」。
    // 于是只取「公共前缀之后的第一段」——那就是人名；同一段撞了才退回全名。
    const firsts = shorts.map(item => item.split('.')[0])
    const seen = new Map()
    for (const first of firsts) seen.set(first, (seen.get(first) || 0) + 1)
    // 打包的树：第一层是「哪一条」（人名 / 部位），再往下才是内容。
    // 这样「打包 5 个人的穿搭」点进去先认人，再点一次才看那个人的上装下装。
    const tree = { key: '', value: '', count: paths.length, children: [], cut: false }
    for (let index = 0; index < paths.length; index += 1) {
      const path = paths[index]
      const raw = readFixed(stat || {}, path, fixed)
      if (raw === null || raw === undefined) continue
      const text = flatText(raw)
      if (!text) continue
      // 没有公共前缀（跨父级打包）时不能取第一段 —— `NPC` / `主角` 这种大区名没有信息量，
      // 那种情况保留全路径。
      const key = !head ? path : (seen.get(firsts[index]) > 1 ? shorts[index] : firsts[index])
      // rows 是给老数据 / 降级用的平铺形态，树才是弹层真正画的东西。
      // rows 满了不 break —— 树还得继续建，否则明明能点开的层级会被截掉。
      if (rows.length < MODULE_MAX_ROWS) {
        rows.push({
          key: key.slice(0, 16),
          value: text.length > 80 ? text.slice(0, 80) + '…' : text,
        })
      }
      const node = moduleTree(raw)
      if (node) {
        node.key = key.slice(0, 16)
        tree.children.push(node)
      }
    }
    if (!rows.length && !tree.children.length) continue
    out.push({
      path: paths[0], paths, label, icon, kind: 'object', rows, count: rows.length,
      tree: tree.children.length ? { ...tree, cut: tree.children.some(node => node.cut) } : null,
    })
  }
  return out
}

/**
 * 这一层变量读不到时，往哪一层借。
 *
 * 宿主的 `getTurn()` 只在消息上绑过变量快照时才给 `variables`
 * （`plugin-turns.js` 的 `readVariables`：`row.variables[swipeId]`，取不到就 null）。
 * 重开 / 复制出来的局，正文在、快照可能不在 —— 这一层的 `stat` 就是 null。
 *
 * 地点那边早就有兜底（`carried`「借第 N 层」），HUD 没有，于是同一个画面上出现过
 * 「日期地点都在、好感 / 属性 / 右侧圆钮全空」。这里补上同一条退路。
 *
 * `readAt(层号)` 由调用方给（异步读盘）。抽成这个形状是为了能测：
 * 决策逻辑和 IO 分开，测试喂一个桩就能把每条边界跑一遍。
 *
 * @returns {{ stat: object|null, from: number }} `from` 0 = 用本层；N = 借的第 N 层
 */
export async function statForHud(turn, own, readAt) {
  const usable = value => value && typeof value === 'object' && Object.keys(value).length > 0
  const self = usable(own) ? own : null
  if (self || !turn || turn <= 1) return { stat: self, from: 0 }
  for (let back = 1; back <= 3; back += 1) {
    const at = Number(turn) - back
    if (at < 1) break
    const prev = await readAt(at)
    if (usable(prev)) return { stat: prev, from: at }
  }
  // 三层都没有：宁可空着，也不拿更旧的数冒充这一层
  return { stat: null, from: 0 }
}
