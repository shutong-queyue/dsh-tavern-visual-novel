/**
 * 变量映射 A：从 `stat_data` 里认出「地点 / 场景 / 时刻 / NPC / 主角」。
 *
 * 为什么要有这一层：插件一开始是写死路径读的（`stat.位置.地点`）。这只对一种卡有效 ——
 * 换一张变量结构不同的卡，四个字段就全空：背景不换、立绘不亮、配乐不挑，
 * 界面上还一个字都不说。用户的感受是「这插件在这张卡上坏了」。
 *
 * 这套是「猜 + 让人改」：
 *   1. 候选路径（每类十来条常见写法）—— 精确、稳，先试它；
 *   2. 键名扫描 —— 候选都没中时，在变量树里照名字找一个标量（`地点` / `place` / `Location`）；
 *   3. 手动指定 —— 面板上下拉选一条，存进这张卡的 `manifest.vars`，之后永远优先；
 *   4. 诊断 —— 每个字段「取到什么、走的哪条路、试过哪几条」都摆出来，取不到时截图就能定位。
 *
 * 猜错的代价被压到「看一眼、点两下」，而不是让每张新卡走一遍向导（这是规划里选 A 的理由）。
 */

/** 字段定义。顺序就是诊断区的显示顺序，也是「谁更需要人工指」的排序。 */
export const VAR_SPEC = [
  { key: 'place', label: '地点', hint: '挑背景图的主字段', want: 'text' },
  { key: 'scene', label: '场景', hint: '细分地点，如「三年级四班教室」', want: 'text' },
  // 2.56.4：细到房间 / 角落的那一格（「张家客厅」「出站口」）。
  // 不是每个卡都有，读不到当空 —— 标 optional：不报「没认出来」，绝大多卡没这一格。
  { key: 'spot', label: '具体位置', hint: '细到房间 / 角落，如「二楼走廊」「出站口」（可不写）', want: 'text', optional: true },
  { key: 'region', label: '区域', hint: '更粗的一层，如「王都」', want: 'text' },
  { key: 'date', label: '日期', hint: '872年3月14日 / 3月14日 都认；只给「夜晚」的是时刻，不是日期', want: 'text' },
  { key: 'clock', label: '时刻', hint: '11:30 / 中午 / 夜晚 都认', want: 'text' },
  { key: 'weather', label: '天气', hint: '变了就换背景', want: 'text' },
  { key: 'npc', label: 'NPC 容器', hint: '在场人物，键是名字、值里含性别/在场', want: 'object' },
  { key: 'playerName', label: '主角姓名', hint: '给主角上色、认主角立绘', want: 'text' },
  { key: 'playerGender', label: '主角性别', hint: '空着按男处理', want: 'text' },
]

/**
 * 候选路径，按优先级从高到低。
 * 中文 MVU 卡最常见的是 `位置.地点` / `时间.时刻`；英文卡是 `location.place` / `time`。
 * 只放「整名」路径 —— 模糊匹配交给下面的键名扫描，不然这张表会长到没法看。
 */
const CANDIDATES = {
  place: [
    '位置.地点', '地点', '当前位置', '当前地点', '位置.位置',
    '世界.位置.地点', '场景.地点', '地图.地点',
    'location.place', 'location.name', 'location', 'place', 'Location.Place',
  ],
  scene: [
    '位置.场景', '场景', '当前场景', '位置.场景名',
    'location.scene', 'place.scene', 'Scene.Name',
  ],
  spot: [
    '地点.具体位置', '具体位置', '位置.具体位置', '位置.细节', '地点.细节',
    '地点.详细位置', '位置.详细位置', 'location.spot', 'location.detail', 'spot',
  ],
  region: [
    '位置.区域', '区域', '大区域', '位置.地区',
    'location.region', 'location.area', 'region', 'area',
  ],
  // 日期和时刻是两回事：卡里写 `时间.日期=872年3月14日`、`时间.时刻=夜晚` 的很多。
  // 以前只认时刻，HUD 上「日期 夜晚」就是这么来的。
  date: [
    '时间.日期', '日期', '当前日期', '日期.当前', '时间.今天', '世界.时间.日期',
    'date', 'Date', 'world.date', 'Time.Date',
  ],
  clock: [
    '时间.时刻', '时刻', '时间', '当前时间', '时间.当前',
    '世界.时间.时刻', '日期.时刻', '日期.时间',
    'time', 'clock', 'Time.Hour', 'Time.Clock', 'world.time',
  ],
  weather: [
    '时间.天气', '天气', '时间.气候',
    'weather', 'Weather', 'Time.Weather', 'world.weather',
  ],
  npc: [
    'NPC', 'npc', '人物', '角色', '在场人物', '登场人物',
    'NPCs', 'characters', 'Characters', 'cast',
  ],
  playerName: [
    '玩家.基础资料.姓名', '主角.基础资料.姓名', '玩家.基础资料.名字', '主角.基础资料.名字',
    '玩家.资料.姓名', '玩家.基本信息.姓名', '主角.基本信息.姓名',
    'player.profile.name', 'player.basic.name',
    '主角.姓名', '主角.名字', '主角.名称', '玩家.姓名', '玩家.名字',
    'player.name', 'Player.Name', '姓名', '主角',
  ],
  playerGender: [
    '玩家.基础资料.性别', '主角.基础资料.性别', 'player.profile.gender',
    '主角.性别', '玩家.性别', 'player.gender', 'Player.Gender', '性别',
  ],
}

/**
 * 键名扫描用的词。只在候选全落空时才用。
 * 不含「地点」和「位置」交叉的词 —— 否则 `place` 和 `scene` 会抢同一格。
 */
const KEYWORDS = {
  place: ['地点', '地方', '所在', 'place', 'location', 'spot'],
  scene: ['场景', '地点细分', 'scene', 'subplace', 'room'],
  spot: ['具体位置', '详细位置', '细分位置', '精确位置', 'spot', 'detail'],
  region: ['区域', '地区', 'region', 'area', 'zone'],
  date: ['日期', 'date'],
  clock: ['时刻', '时间', 'clock', 'time', 'hour'],
  weather: ['天气', '气候', 'weather', 'climate'],
  npc: ['npc', '人物', '角色', 'characters', 'people', 'cast'],
  playerName: ['主角', '玩家', 'player', 'protagonist'],
  playerGender: ['性别', 'gender', 'sex'],
}

/** 别钻进这些子树：`$meta` 是 MVU 的元数据，`initvar` 这类是模板残留 */
const SKIP_KEYS = new Set(['$meta', '$schema', 'initvar', 'stat_data'])

/**
 * 人物表的容器名。表里面每条的 `姓名` / `性别` 是**某个 NPC 的**，不是主角的。
 *
 * 主角的性别只有两种合法来源：`主角.性别` 这种明写的路径，或者作者真把它放在
 * 根上（`性别: 男`）。从人物表里捞出来的那个「女」是别人的 —— 曾经就这样：
 * 阿强那局 `主角` 容器里根本没写性别，扫描扫到 `角色.小婷.性别 = 女`，
 * 面板顶上就成了「主角：阿明·示例（女）」。
 */
const NPC_TABLE_KEYS = new Set([
  'npc', 'npcs', 'characters', 'character', 'cast', 'people', 'roster',
  '人物', '人物表', '人物列表', '角色', '角色表', '在场人物', '登场人物',
])

/** 主角的两个字段不许从人物表里猜 */
const PLAYER_FIELDS = new Set(['playerName', 'playerGender'])

/**
 * 「等于没写」的占位值。
 *
 * 有的剧本卡变量里有一格 `归属: { 玩家: "未定", 常: "未定" }` ——
 * 它说的是「这个人的住处还没定」，**键是人、值是状态**。旧的按名找只看叶子键叫不叫
 * 「玩家」，就把这一格当成了主角名字：舞台凭空多出一个叫「未定」的人（用户原话：
 * 「为什么识别成了一个新的人，主角的名字叫做未定」），而真正的主角 `罗通` 因为在
 * 变量里根本没出现（`玩家.基础资料.姓名` 是空的），只能算个路人站旁边。
 *
 * 所以这些词永远不是有效值 —— 宁可当「没读到」，让上一层（宿主角色素材 / 人工指定）
 * 去补，也不能拿它当人名或地名。
 */
const PLACEHOLDER_VALUES = new Set([
  '未定', '未确定', '待定', '未定名', '未命名', '未知', '不详', '不明', '待补充', '待确认', '待填写',
  '无', '暂无', '没有', '空', '空着', '—', '——', '–', '-', '－', '?', '？', '…', '...', '／', '/',
  'n/a', 'na', 'none', 'null', 'nil', 'undefined', 'tbd', 'tba', 'unknown', 'unknown name',
])

export function isPlaceholderValue(value) {
  const text = String(value === null || value === undefined ? '' : value).trim().toLowerCase()
  if (!text) return true
  return PLACEHOLDER_VALUES.has(text)
}

/** 真正写着「姓名」的那一格长什么样（`玩家.基础资料.姓名` 就是这种） */
const NAME_FIELD_KEYS = new Set(['姓名', '名字', '名称', '全名', '昵称', 'name', 'fullname', 'full_name', 'displayname', 'nickname'])

/**
 * 「主角 / 玩家」这类**人称**键。
 *
 * 它们可能是根上的一个标量（`主角: "常"`，真名字），也可能是某张表里的一行
 * （`归属.玩家`，那行的值是状态不是名字）。区别只看它在第几层：
 * 根上（没有人称父级）才当名字，埋在容器里就当它是「某个人的某一格」。
 */
const PLAYER_LABEL_KEYS = new Set(['主角', '玩家', '我方', '自己', '我', 'player', 'protagonist', 'mc', 'pc', 'me', 'main'])

/** 这条路径是不是落在某张人物表里面 */
function insideNpcTable(path) {
  const parts = String(path || '').split('.')
  // 最后一段是字段本身（姓名/性别），只看它前面有没有人物表
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (NPC_TABLE_KEYS.has(parts[i].toLowerCase())) return true
  }
  return false
}

/** 八个字段的键名。`varFixed` 里出现这几个键 = 改的是字段值，其余键 = 改的是树里的某条路径。 */
export const FIELD_KEYS = new Set(VAR_SPEC.map(spec => spec.key))

/** 这个键是字段名还是树路径 */
export function isFieldKey(key) {
  return FIELD_KEYS.has(String(key || ''))
}

/**
 * 值算不算「改成了一个有效值」。
 * 空字符串是「取消改值」，不是「改成空」—— 空值在旧逻辑里本来就是「没读到」，
 * 两者混在一起的话，用户清空输入框就等于把这一项永久钉成空。
 */
function hasFixedValue(value) {
  if (value === null || value === undefined) return false
  if (typeof value === 'object') return false
  return String(value).trim() !== ''
}

/** 按 `a.b.c` 取一个值。取不到返回 undefined（和「取到空字符串」要能区分开）。 */
export function readPath(root, path) {
  if (!root || !path) return undefined
  let node = root
  for (const key of String(path).split('.')) {
    if (!key) continue
    if (node === null || typeof node !== 'object') return undefined
    if (!(key in node)) return undefined
    node = node[key]
  }
  return node
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') return ''
  return String(value).trim()
}

/** 这个字段「算不算取到了」—— 文本要非空标量，npc 要对象 */
function acceptable(want, value) {
  if (want === 'object') return isPlainObject(value) && Object.keys(value).length > 0
  const text = textOf(value)
  // 「未定 / 未知 / 无」这类占位词不算取到：当成空，往下一档找
  return text !== '' && !isPlaceholderValue(text)
}

/**
 * 把变量树摊平成「路径 → 值」。给诊断下拉和键名扫描用。
 * 深度封在 5 层、总量封在 4000 条 —— 有的卡变量能到几百 KB，不能无限走。
 */
export function flattenVars(stat, { maxDepth = 5, limit = 4000 } = {}) {
  const out = []
  const walk = (node, prefix, depth) => {
    if (!isPlainObject(node) || depth > maxDepth || out.length >= limit) return
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue
      if (out.length >= limit) return
      const value = node[key]
      const path = prefix ? prefix + '.' + key : key
      if (isPlainObject(value)) walk(value, path, depth + 1)
      else if (Array.isArray(value)) out.push({ path, key, value: '[数组 ' + value.length + ']', array: true })
      else out.push({ path, key, value })
    }
  }
  walk(stat, '', 0)
  return out
}

/** 路径上有几个字（点算一层），给「谁更浅谁更可能」用 */
function depthOf(path) {
  return String(path || '').split('.').length
}

/**
 * 键名扫描：在摊平的叶子里找一个名字对得上的标量。
 * 打分顺序：键名完全等于关键词 > 键名包含关键词；同一档里浅的优先。
 * 这样 `位置.地点`（完全等于「地点」）不会被 `当前地点描述`（包含）抢走。
 */
function scanByKey(leaves, spec, usedPaths) {
  const words = KEYWORDS[spec.key] || []
  if (!words.length) return null
  let best = null
  for (const leaf of leaves) {
    if (usedPaths.has(leaf.path)) continue
    // 主角的姓名/性别不从人物表里捞：`角色.小婷.性别` 是小婷的，不是主角的
    if (PLAYER_FIELDS.has(spec.key) && insideNpcTable(leaf.path)) continue
    const key = String(leaf.key || '').toLowerCase()
    if (!key) continue
    if (leaf.array) continue
    const value = textOf(leaf.value)
    if (!value) continue
    // 占位词从来不是有效值（`归属.玩家 = 未定`）
    if (isPlaceholderValue(value)) continue
    // 先看名字像不像。名字一点不像就不许参与 —— 否则「浅」本身就能得分，
    // 一个更浅的 `时间.时刻` 会被「区域」抢走（它只是层级少，跟区域没关系）。
    let base = scoreKey(key, words)
    if (PLAYER_FIELDS.has(spec.key)) {
      const parts = String(leaf.path).split('.')
      const above = parts.slice(0, -1).map(part => part.toLowerCase())
      // 人称键埋在别人底下 = 某张表里的一行（`归属.玩家`），那不是名字
      if (PLAYER_LABEL_KEYS.has(key) && above.length > 0) continue
      // 反过来：真正的「姓名」格可以埋在容器里（`玩家.基础资料.姓名`），祖上得有人称键
      if (spec.key === 'playerName' && NAME_FIELD_KEYS.has(key) && above.some(part => PLAYER_LABEL_KEYS.has(part))) {
        base = 320
      }
    }
    if (!base) continue
    const score = base + depthBonus(leaf.path) - (value.length > 16 ? 60 : 0)
    if (!best || score > best.score) best = { path: leaf.path, value: leaf.value, score }
  }
  return best
}

/** 键名和关键词有多像：完全等于 300，包含 200，反过来包含（短键）120 */
function scoreKey(key, words) {
  let score = 0
  for (const word of words) {
    const w = String(word).toLowerCase()
    if (key === w) score = Math.max(score, 300)
    else if (key.includes(w)) score = Math.max(score, 200)
    else if (w.includes(key) && key.length >= 2) score = Math.max(score, 120)
  }
  return score
}

/** 浅的加分：`地点` 比 `世界.地点` 更可能是主字段 */
function depthBonus(path) {
  return Math.max(0, 40 - depthOf(path) * 8)
}

/**
 * 对象容器扫描（NPC 用）。叶子扫描帮不上忙 —— 容器不是叶子。
 * 列一遍树里的对象节点，按名字和大小挑一个最像「人物表」的。
 */
function scanObjectByKey(stat, spec, usedPaths) {
  const words = KEYWORDS[spec.key] || []
  if (!words.length) return null
  let best = null
  const walk = (node, prefix, depth) => {
    if (!isPlainObject(node) || depth > 4) return
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue
      const value = node[key]
      if (!isPlainObject(value)) continue
      const path = prefix ? prefix + '.' + key : key
      const size = Object.keys(value).length
      if (size && !usedPaths.has(path)) {
        // 同样：名字先得像（`人物表` / `characters`），浅和多键只是加分项
        const base = scoreKey(String(key).toLowerCase(), words)
        if (!base) {
          walk(value, path, depth + 1)
          continue
        }
        const score = base + depthBonus(path) + Math.min(size, 6) * 5
        if (!best || score > best.score) best = { path, value, score }
      }
      walk(value, path, depth + 1)
    }
  }
  walk(stat, '', 0)
  return best
}

/**
 * 认一遍。返回统一形状，调用方不再关心这张卡是怎么写的。
 *
 * @param {object} stat  `stat_data` 那一层
 * @param {object} override  这张卡手动指定的映射 `{ place: '位置.地点', ... }`
 * @returns {{ place, scene, region, clock, weather, npc, playerName, playerGender,
 *             used, missing, ok }}
 *   `used[字段] = { path, how, manualMiss? }`，`how` 是「手动 / 候选 / 按名找」——
 *   诊断区要显示它，用户才知道「这个值是猜来的，还是自己指的」。
 *   **有 `path` 才算命中**；没命中但用户指过路时也会留一条 `{ path: '', manualMiss }`。
 */
export function resolveVars(stat, override, fixed) {
  const leaves = flattenVars(stat)
  const usedPaths = new Set()
  const used = {}
  const missing = []
  const values = {}
  const fixedMap = fixed && typeof fixed === 'object' ? fixed : {}

  for (const spec of VAR_SPEC) {
    let hit = null
    let manualMiss = ''

    // 1. 手动指定：优先试它。但「这一层这个字段是空的」很常见（场景不是每层都有），
    // 所以读不到时不直接判空 —— 退回自动认，并在 used 上记一笔 manualMiss，
    // 诊断里能说清「你指的路径这层没内容，现在临时用的是候选」。
    const manual = override && typeof override[spec.key] === 'string' ? override[spec.key] : ''
    if (manual) {
      const value = readPath(stat, manual)
      if (acceptable(spec.want, value)) hit = { path: manual, value, how: '手动' }
      else manualMiss = manual
    }

    // 2. 候选路径
    if (!hit) {
      for (const path of CANDIDATES[spec.key] || []) {
        const value = readPath(stat, path)
        if (acceptable(spec.want, value)) { hit = { path, value, how: '候选' }; break }
      }
    }

    // 3. 按名字在树里找
    if (!hit) {
      const found = spec.want === 'object'
        ? scanObjectByKey(stat, spec, usedPaths)
        : scanByKey(leaves, spec, usedPaths)
      if (found) hit = { path: found.path, value: found.value, how: '按名找' }
    }

    // 4. 路径级改值：变量树里任意一条被用户改过，读到的那一格就用改后的值。
    //    放在字段级之前 —— 字段级（比如「主角性别」）比路径更明确，谁更具体谁赢。
    if (hit && hasFixedValue(fixedMap[hit.path])) {
      hit = { path: hit.path, value: fixedMap[hit.path], how: '改值' }
    }

    // 5. 字段级改值：面板上直接改「主角性别 = 女」。这条比换源更强 ——
    //    换源是「从哪读」，改值是「就是它」。对象类字段（NPC 容器）不给改，那是整张人表。
    if (spec.want !== 'object' && hasFixedValue(fixedMap[spec.key])) {
      hit = { path: hit ? hit.path : '', value: fixedMap[spec.key], how: '改值' }
    }

    if (hit) {
      values[spec.key] = hit.value
      used[spec.key] = { path: hit.path, how: hit.how }
      if (manualMiss) used[spec.key].manualMiss = manualMiss
      usedPaths.add(hit.path)
    } else {
      values[spec.key] = spec.want === 'object' ? null : ''
      // optional 的字段（「具体位置」）本来就常常没有，不算「没认出来」
      if (!spec.optional) missing.push(spec.key)
      if (manualMiss) used[spec.key] = { path: '', how: '', manualMiss }
    }
  }

  // 有的卡压根没有「地点」，只有「场景」（实测那张卡就是：`位置.场景 = 三年级四班教室`）。
  // 这时场景本身就是地点 —— 空着不管的话，挑背景只能靠 scene 一个字段、
  // 体检也记不到「这局在过哪」，而用户看到的就是「传了图但不换」。
  // 只在 place 完全没认出来时才顶，且标成「场景代地点」，诊断里一眼能看出这是推断。
  if (!values.place && values.scene && typeof values.scene === 'string') {
    values.place = values.scene
    used.place = { path: used.scene.path, how: '场景代地点' }
    const at = missing.indexOf('place')
    if (at >= 0) missing.splice(at, 1)
  }

  return {
    ...values,
    used,
    missing,
    // 一个字段都没认出来 —— 要么这局还没有变量（MVU 卡要跑完一轮结算），
    // 要么这张卡的变量结构完全陌生。两种情况在诊断区要分开说。
    ok: VAR_SPEC.some(spec => used[spec.key]),
  }
}

/**
 * 诊断区要的那一份：每字段「值 / 走的哪条路 / 候选里哪几条能读到 / 树里还有哪些像它的」。
 * 取不到时 `shortlist` 就是给用户点的下拉（按像的程度排过序）。
 */
export function describeVars(stat, override, fixed) {
  const resolved = resolveVars(stat, override, fixed)
  const leaves = flattenVars(stat)
  const fixedMap = fixed && typeof fixed === 'object' ? fixed : {}
  // NPC 容器的路径：候选里凡是挂在这底下的（`NPC.老阿明.性别`），都是「别人的字段」。
  // 用户就是这么被坑的 —— 想改主角性别，候选里第一排全是别人的性别，点一条就成了「参照老阿明」。
  const npcPath = resolved.used.npc && resolved.used.npc.path ? resolved.used.npc.path + '.' : ''

  const fields = VAR_SPEC.map((spec) => {
    const hit = resolved.used[spec.key] || null
    const value = resolved[spec.key]
    // 候选路径里「现在能读到内容」的那几条 —— 用户改映射时最该先看这个
    const live = (CANDIDATES[spec.key] || [])
      .filter(path => acceptable(spec.want, readPath(stat, path)))
      .slice(0, 6)
    // 树里所有像这个字段的叶子（含对象的直接子键），给下拉用
    const shortlist = leaves
      .filter(leaf => {
        if (leaf.array) return false
        if (spec.want === 'object') return false
        const text = textOf(leaf.value)
        // 占位词不进候选下拉：`归属.玩家 = 未定` 摆在那儿只会骗人点
        return text !== '' && !isPlaceholderValue(text)
      })
      .map(leaf => ({ path: leaf.path, value: textOf(leaf.value).slice(0, 40), key: leaf.key }))
      .filter(item => {
        const key = String(item.key || '').toLowerCase()
        const words = KEYWORDS[spec.key] || []
        return words.some(word => {
          const w = String(word).toLowerCase()
          return key.includes(w) || w.includes(key)
        })
      })
      .map(item => ({ ...item, otherPerson: Boolean(npcPath) && item.path.startsWith(npcPath) }))
      // 别人的字段排到后面（Array.sort 是稳定的，同组内还是原来的像的程度）
      .sort((a, b) => (a.otherPerson ? 1 : 0) - (b.otherPerson ? 1 : 0))
      .slice(0, 40)

    return {
      key: spec.key,
      label: spec.label,
      hint: spec.hint,
      want: spec.want,
      value: spec.want === 'object'
        ? (value && typeof value === 'object' ? Object.keys(value).join('、') : '')
        : textOf(value),
      path: hit ? hit.path : '',
      how: hit ? hit.how : '',
      manual: (override && override[spec.key]) || '',
      // 用户指了一条路，但这层读不到：得在界面上说清楚「现在临时用的是别处」，
      // 否则他会以为自己的映射没生效。
      manualMiss: (hit && hit.manualMiss) || '',
      // 改值：字段级（`主角性别 = 女`）和路径级（树里某一条）分开报，
      // 界面上要能「恢复自动」。对象字段不给字段级改值。
      fixedValue: spec.want === 'object' ? '' : (hasFixedValue(fixedMap[spec.key]) ? String(fixedMap[spec.key]) : ''),
      fixedByPath: hit && hasFixedValue(fixedMap[hit.path]) ? String(fixedMap[hit.path]) : '',
      live,
      shortlist,
    }
  })

  return {
    fields,
    missing: resolved.missing,
    hasVars: leaves.length > 0,
    leafCount: leaves.length,
    fixedCount: Object.keys(fixedMap).filter(key => hasFixedValue(fixedMap[key])).length,
  }
}

/**
 * 面板上「这一局变量长什么样」的原始树，也是「全部变量」可改区，
 * 同时还是「添加模块」里那棵能逐级点开的树。
 *
 * `fixed` 传进来时，每条带上「被改过没有」，改过的排前面才好找。
 *
 * 深度和条数都别卡太死：复杂卡（背包 › 药品 › 回复药 › 数量）五层很常见，
 * 以前 `maxDepth 4 / limit 800` 会让第五层往后的字段在「添加模块」里**根本搜不到** ——
 * 用户不会知道是被截了，只会以为自己的变量没读到。
 */
export function varsOutline(stat, { maxDepth = 6, limit = 1500 } = {}, fixed) {
  const out = []
  const fixedMap = fixed && typeof fixed === 'object' ? fixed : {}
  const walk = (node, prefix, depth) => {
    if (!isPlainObject(node) || depth > maxDepth || out.length >= limit) return
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue
      if (out.length >= limit) return
      const value = node[key]
      const path = prefix ? prefix + '.' + key : key
      if (isPlainObject(value)) {
        out.push({ path, key, kind: 'object', size: Object.keys(value).length })
        walk(value, path, depth + 1)
      } else {
        const raw = Array.isArray(value) ? value.length : value
        out.push({
          path,
          key,
          kind: Array.isArray(value) ? 'array' : 'value',
          value: Array.isArray(value) ? '[数组 ' + value.length + ']' : String(value).slice(0, 60),
          // 数组和对象不给改（改一个元素要另一套界面，先不做）
          type: Array.isArray(value)
            ? 'array'
            : (typeof raw === 'number' ? 'number' : (typeof raw === 'boolean' ? 'bool' : 'text')),
          fixed: hasFixedValue(fixedMap[path]),
        })
      }
    }
  }
  walk(stat, '', 0)
  // 改过的置顶：几百条里自己改过的那几条必须一眼看到
  out.sort((a, b) => (b.fixed ? 1 : 0) - (a.fixed ? 1 : 0))
  return out
}

/** 按路径读一个值，先看用户改过没有。HUD 这类「按路径取值」的地方走它。 */
export function readFixed(stat, path, fixed) {
  const fixedMap = fixed && typeof fixed === 'object' ? fixed : {}
  if (hasFixedValue(fixedMap[path])) return fixedMap[path]
  return readPath(stat, path)
}
