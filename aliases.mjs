/* 别名表：同一个人的不同写法，归到一个正式名上。
 *
 * 为什么需要手填：自动规则只认「·姓氏之前那截」——「小艾」能对上「小艾·示例」，
 * 但换语言（Amy）、缩写（小艾·V）、昵称（小雨）就完全对不上。
 * 对不上的后果不是「名字显示不对」，而是舞台上多站一个人：
 * 正文写「小艾」，立绘/变量写「小艾·示例」，两个槽同时点亮。
 *
 * 存法（manifest.aliases）：{ "小艾·示例": ["小艾", "Amy"] }
 * 为什么按正式名当键：正式名是立绘文件名、是变量里的键、是配音的角色名，
 * 它必须稳；别名只是它的另一种写法，写错了删掉就行，不影响任何文件。
 *
 * 这里只有纯函数，读写盘在 index.mjs / library.mjs 里。
 */

/** 名字的「基名」：「小艾·示例」→「小艾」。没有间隔号就是自己。 */
export function baseName(name) {
  const value = String(name || '').trim()
  if (!value) return ''
  const cut = value.split('·')[0].trim()
  return cut && cut !== value ? cut : value
}

function key(name) {
  return String(name || '').trim().toLowerCase()
}

/**
 * 不是「人」的说话人。
 *
 * 配音那边会把叙述、旁白、系统提示一律标成「旁白」——它有一个音色，但**没有实体**：
 * 不站台、没有立绘、也不该出现在人物名单里。以前把这些名字当成角色，结果：
 * 「旁白」占一格立绘位、在「人物」页跟 NPC 并排列着，用户根本不知道那是什么。
 */
const GHOST_WORDS = new Set([
  '旁白', '旁白君', '旁白声', '画外音', '叙述', '叙述者', '解说', '解说员', '心声', '内心独白',
  '系统', '系统提示', '系统消息', '未知', '不详', '无', '某人', '众', '众人',
  // 「还没填」不是人。卡里 `归属: { 玩家: "未定" }` 这种格子被误认成主角名以后，
  // 「未定」就以一个人的身份站上舞台了 —— 这里再兜一层，见到就当旁白（不站台、不进名单）
  '未定', '未确定', '待定', '未命名', '不明', '待补充', '待确认', '空', '暂无',
  'narrator', 'narration', 'narrating', 'system', 'sys', 'none', 'unknown', 'n/a', 'na', 'null', 'voiceover',
  'tbd', 'tba', 'undefined',
])

export function isGhostName(name) {
  const value = key(name)
  if (!value) return false
  if (GHOST_WORDS.has(value)) return true
  // 「旁白（男声）」「系统提示：」这类带说明/标点的也认
  const bare = value.replace(/[（(【\[].*?[)）】\]]/g, '').replace(/[：:·\s]+$/g, '').trim()
  return Boolean(bare) && GHOST_WORDS.has(bare)
}

/**
 * 指代主角自己的写法。
 *
 * 变量里的主角名常常就是「你」（第二人称卡），角色素材里也可能是「玩家」。
 * 主角不是 NPC：他不参与「多站一个人」这种合并，人物页也不该列他 ——
 * 但舞台上还得知道「他叫什么」，所以只是**不在名单里**，不删数据。
 */
const PLAYER_WORDS = new Set(['你', '您', '我', '玩家', '主角', '主人公', '本人', 'user', 'player', 'mc', 'pc'])

export function isPlayerWord(name) {
  return PLAYER_WORDS.has(key(name))
}

/**
 * 把盘上读到的表洗干净：只留非空字符串、去重、去掉「把自己当别名」和同一别名挂两个人。
 * 后写的赢（用户后改的那次是最后意图）。
 */
export function normalizeAliasTable(raw) {
  const table = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return table
  const owner = new Map()
  for (const name of Object.keys(raw)) {
    const canonical = String(name || '').trim()
    if (!canonical) continue
    // 「旁白」「系统提示」不是人，历史表面里若混进来一条，读的时候就清掉
    if (isGhostName(canonical)) continue
    const list = Array.isArray(raw[name]) ? raw[name] : []
    for (const item of list) {
      const alias = String(item === null || item === undefined ? '' : item).trim()
      if (!alias) continue
      if (isGhostName(alias)) continue
      if (key(alias) === key(canonical)) continue
      owner.set(key(alias), { alias, canonical })
    }
  }
  for (const { alias, canonical } of owner.values()) {
    if (!table[canonical]) table[canonical] = []
    if (!table[canonical].some(item => key(item) === key(alias))) table[canonical].push(alias)
  }
  return table
}

/** 这个写法属于谁？不在表里返回空串。 */
export function aliasTarget(table, name) {
  const want = key(name)
  if (!want || !table || typeof table !== 'object') return ''
  for (const canonical of Object.keys(table)) {
    const list = Array.isArray(table[canonical]) ? table[canonical] : []
    for (const alias of list) {
      if (key(alias) === want) return String(canonical).trim()
    }
  }
  return ''
}

/** 写法 → 正式名（不在表里就原样返回，只做 trim）。 */
export function canonicalIn(table, name) {
  const value = String(name || '').trim()
  if (!value) return ''
  return aliasTarget(table, value) || value
}

/**
 * 在「已知名字池」里认人：先看手动表，再看「·」规则，最后才放宽到前缀。
 * 手填的优先 —— 用户明确说过「这两个是同一个人」，比任何猜测都硬。
 */
export function resolveName(table, pool, name) {
  const target = String(name || '').trim()
  if (!target) return ''
  const list = (Array.isArray(pool) ? pool : []).map(item => String(item || '').trim()).filter(Boolean)
  const byKey = new Map(list.map(item => [key(item), item]))

  // ① 手填的表最硬：用户说过「这两个是一个人」，比任何猜测都优先
  const manual = aliasTarget(table, target)
  if (manual) {
    // 正式名不在池里（没立绘、变量里也没有）也认它：
    // 舞台用这个名字去取图会落空，但仍然只算一个人，不会多站一个。
    return byKey.get(key(manual)) || manual
  }

  // ② 「小艾」对「小艾·示例」：池里谁把 target 当基名，就认那个全名。
  //    这一条要压过「完全一致」—— 池里同时有「小艾」和「小艾·示例」时，
  //    `小艾` 那张图只是同一个人的另一种存法，报出去的名字应该是全名，
  //    否则变量里写简称、立绘存全名时，两处对不上号（性别表、见过谁都会岔成两份）。
  let best = ''
  for (const entry of list) {
    if (baseName(entry).toLowerCase() === key(target) && entry.length > best.length) best = entry
  }
  if (best) return best

  const exact = byKey.get(key(target))
  if (exact) return exact

  // ③ 前缀：正文写「小雨」，文件是「林小雨」
  for (const entry of list) {
    const lower = key(entry)
    if (lower.startsWith(key(target)) || key(target).startsWith(lower)) {
      if (entry.length > best.length) best = entry
    }
  }
  return best || target
}

/**
 * 名字池去重：同一个人的几种写法只留一个槽。
 *
 * 只往「池里真的有的名字」上收 —— 表里写着 `小艾 → 小艾·示例`，但这局的立绘
 * 只有 `小艾` 一张，那就仍叫「小艾」。反过来会取不到图，舞台上空一个人。
 */
export function collapseNames(table, names) {
  const list = []
  for (const name of (Array.isArray(names) ? names : [])) {
    const value = String(name || '').trim()
    // 旁白/系统提示不是人，不该在「这一局有几个人」里占一个
    if (!value || isGhostName(value)) continue
    if (!list.some(item => key(item) === key(value))) list.push(value)
  }
  if (list.length < 2) return list

  const taken = new Map(list.map(item => [key(item), item]))
  const picked = new Map() // canonical → 显示用的那个写法

  for (const name of list) {
    const manual = aliasTarget(table, name)
    let target = manual && taken.get(key(manual)) ? taken.get(key(manual)) : ''
    if (!target) {
      // 「·」规则：池里更长的名字把短名当基名 → 短的让位
      const longer = list.find(other => other.length > name.length
        && baseName(other).toLowerCase() === key(name))
      if (longer) target = longer
    }
    const slot = target || name
    const prev = picked.get(key(slot))
    // 两个写法都收到同一个槽时，显示长的那一个（全名更像正式名）
    if (!prev || slot.length > prev.length) picked.set(key(slot), slot)
  }

  // 保序：按它们在池里第一次出现的位置
  const out = []
  const seen = new Set()
  for (const name of list) {
    const manual = aliasTarget(table, name)
    let target = manual && taken.get(key(manual)) ? taken.get(key(manual)) : ''
    if (!target) {
      const longer = list.find(other => other.length > name.length
        && baseName(other).toLowerCase() === key(name))
      if (longer) target = longer
    }
    const slot = picked.get(key(target || name)) || target || name
    if (seen.has(key(slot))) continue
    seen.add(key(slot))
    out.push(slot)
  }
  return out
}

/**
 * 面板「人物」页需要的分组：谁是谁的别名、谁还有哪些写法没归进来。
 * pool 是这一局里出现过的所有名字（立绘名 + 变量里的 NPC 名 + 角色素材名）。
 */
export function groupPeople(table, pool) {
  const list = []
  for (const name of (Array.isArray(pool) ? pool : [])) {
    const value = String(name || '').trim()
    if (value && !list.some(item => key(item) === key(value))) list.push(value)
  }
  const claimed = new Set()
  const rows = []

  for (const canonical of Object.keys(table || {})) {
    const aliases = (table[canonical] || []).map(item => String(item || '').trim()).filter(Boolean)
    if (!canonical || isGhostName(canonical)) continue
    claimed.add(key(canonical))
    aliases.forEach(alias => claimed.add(key(alias)))
    rows.push({ name: canonical, aliases, inPool: list.some(item => key(item) === key(canonical)) })
  }

  // 池里没被任何一条表覆盖的名字：可能是一个还没归认的人，也可能是某人的另一种写法
  const loose = list.filter(name => !claimed.has(key(name)) && !isGhostName(name))
  return { rows, loose }
}
