/**
 * 「关于与更新」页的原料（2.62.0）：固定资料、更新日志、检查更新。
 *
 * 为什么集中在一个小文件里：
 *   · 版本号不写死 —— 页面显示的是 package.json 里的真实版本，这里只有「每个版本改了什么」；
 *   · 更新日志跟着包走（离线也能看），GitHub Release 正文复制同一段，两处文字一致；
 *   · 检查更新只查 GitHub 公共发布接口（只读、免密钥），5 秒超时，失败只报原因不抛错。
 * 单测可以直接 import 这里的纯函数（compareVersions / checkLatestRelease），不碰网络。
 */

export const REPO = 'https://github.com/shutong-queyue/dsh-tavern-visual-novel'
export const REPO_SLUG = 'shutong-queyue/dsh-tavern-visual-novel'

/** 同一系列的另外两个插件：本页底部「系列」卡片用，互相链接 */
export const SERIES = [
  {
    id: 'dsh-tavern-voice',
    name: '酒馆配音',
    layer: '声音层',
    tagline: '每个角色一个声音，台词逐句朗读；不装视觉小说也能单独用。',
    repo: 'https://github.com/shutong-queyue/dsh-tavern-voice',
  },
  {
    id: 'dsh-tavern-visual-image',
    name: '视觉生图',
    layer: '画面层',
    tagline: '读正文、挑镜头、写提示词，调你的出图渠道把插图插回剧情里。',
    repo: 'https://github.com/shutong-queyue/dsh-tavern-visual-image',
  },
]

/** 数据目录说明：数据都在 data/ 下，更新插件只换代码不动它们 */
export const DATA_RULE = [
  '数据放在 data\\tavern-visual-novel\\ 里，不在插件文件夹内；「更新插件」只换代码，不会碰它。',
  '素材库（assets）也搬到了这里，插件文件夹里的 assets 是指向它的目录链接 —— 宿主的图片地址照常能用。',
  '第一次启动会把旧位置（插件目录）里的配置、标注、配乐记录、预设复制过来，旧文件原样保留。',
]

/** 更新日志：从首个公开版本 2.62.0 开始记。字段：version / date / groups[{ title: '新增'|'修复'|'优化'|'注意', items:[] }] */
export const CHANGELOG = [
  {
    version: '2.62.4',
    date: '2026-12-31',
    groups: [
      {
        title: '优化',
        items: [
          '出错时被悄悄忽略的地方（几十处），现在会在浏览器控制台留一条记录，排查问题不用再靠猜。',
          '补上宿主版本兼容声明：宿主版本不匹配时，安装前就能提示，不会装上去才发现用不了。',
          '清掉了界面脚本里一段重复的旧代码，功能和外观没有变化。',
        ],
      },
      { title: '注意', items: ['本版有更新：装完托盘退出 DSH 重开，再按 Ctrl+F5 刷新界面。'] },
    ],
  },
  {
    version: '2.62.3',
    date: '2026-12-24',
    groups: [
      {
        title: '新增',
        items: [
          '「按正文换装」给模型的提示词现在可以存好几套、切着用（和配乐的提示词一样）：比如一套写校园卡、一套写游戏世界（进游戏服务器换战斗装）。可点「用这套」切换、可「另存为新的一套」、可删除、可「恢复默认」回到内置。',
        ],
      },
      { title: '注意', items: ['本版有更新：装完托盘退出 DSH 重开，再按 Ctrl+F5 刷新界面。'] },
    ],
  },
  {
    version: '2.62.2',
    date: '2026-12-23',
    groups: [
      {
        title: '修复',
        items: [
          '全屏阅读器（⛶ 全屏）里，正文末尾的选项不显示的问题。',
        ],
      },
      { title: '注意', items: ['本版有更新：装完托盘退出 DSH 重开，再按 Ctrl+F5 刷新界面。'] },
    ],
  },
  {
    version: '2.62.1',
    date: '2026-12-23',
    groups: [
      {
        title: '修复',
        items: [
          '新版酒馆（3.7）里，配图在视觉小说页面不显示、也看不到「配图中」进度的问题。',
        ],
      },
      { title: '注意', items: ['本版有更新：装完托盘退出 DSH 重开，再按 Ctrl+F5 刷新界面。'] },
    ],
  },
  {
    version: '2.62.0',
    date: '2026-12-22',
    groups: [
      {
        title: '新增',
        items: [
          '把 DSH Tavern 的正文区换成视觉小说舞台：背景、立绘站位与表情、一层里换场、地点 / 时间 / 天气条、逐句翻页、全屏阅读。',
          '变量上台：默认左上主角状态、左侧在场人物、右上日期 / 地点 / 天气；「要显示哪些」可勾可拖可删，「＋ 手动加一条」也能把任意变量钉上去。',
          '自定义模块：把一整块变量（装备栏、背包、任务、声望…）归成一颗圆钮钉在舞台右侧，可搜索整块添加、按住 ⠿ 排序，最多 8 个。',
          '换装：同一角色多套立绘，素材页给每套写「出现在哪些地点」；正文写这一层穿哪套就换，没写穿默认套，没图的套自动跳过。',
          '立绘动效：呼吸起伏，说话时胸口轻轻上抬 + 微颤（只对女性角色生效，位置可按人调）；多人同台时说话的人亮、其他压暗。',
          '素材库能直接编：立绘分男 / 女 / 通用三档、按角色分组、改一张图的存放档位 / 放进哪一套 / 角色 / 表情（整个表情组一张图顶一整类）；路人按标签分档。',
          '上传与整理：拖文件或整个文件夹上传、按文件名自动归类、「待归档」接生图插件出的新图、体检列出认不出是谁的图、删除进 _trash\\日期\\ 可捞回、一键把背景配给这一层（自动填别名）。',
          '新出场的人固定立绘：按标签与名字挑一张脸，同一局一直用；可绑专属立绘，也能「换一张」（先看大图再决定）。',
          '配乐与环境音：背景音乐开关、背景音乐 / 环境音 / 音效 / 台词四档音量、按地点与情绪自动挑（角色主题曲优先）、可「指定这一层」、可关掉模型配乐手动挑；配乐规则与提示词可改可存预设、「本轮音乐」能看这一层放了什么。',
          '显示细节：台词标注（每句谁在说、什么情绪由模型标好）、正文末尾选项变可点按钮并支持补充选项预设、立绘宽度、背景压暗；关掉显示就退回宿主内置正文。',
          '控制台六个页签（素材 / 变量 / 人物 / 显示 / 配乐 / 关于与更新），侧栏底部 🎬 视觉小说与「设置 → 视觉小说」两个入口；「关于与更新」页有版本、检查更新、更新日志、数据在哪、上手清单。',
          '数据搬到 data\\tavern-visual-novel\\（设置、每局台词标注、配乐记录、配乐预设、素材库），更新只换代码；旧位置原样保留、首次只复制不删。',
        ],
      },
      {
        title: '注意',
        items: ['本版有更新：装完托盘退出 DSH 重开，再按 Ctrl+F5 刷新页面。'],
      },
    ],
  },
]

/** 比较两个版本号（去掉前缀 v，按数字逐段比）。返回 1 / 0 / -1 */
export function compareVersions(a, b) {
  const parse = (value) => String(value || '').replace(/^v/i, '').split('.').map(part => parseInt(part, 10) || 0)
  const left = parse(a), right = parse(b)
  for (let i = 0; i < 3; i++) {
    const diff = (left[i] || 0) - (right[i] || 0)
    if (diff) return diff > 0 ? 1 : -1
  }
  return 0
}

/**
 * 查 GitHub 最新 Release 并和当前版本比较。只读、免密钥。
 * 返回 { current, latest, hasUpdate, noRelease, publishedAt, notes, url, error, checkedAt }
 */
export async function checkLatestRelease({ slug = REPO_SLUG, current = '', fetchImpl = globalThis.fetch, timeoutMs = 6000, now = Date.now } = {}) {
  const out = {
    current: String(current || ''), latest: '', hasUpdate: false, noRelease: false,
    publishedAt: '', notes: '', url: '', error: '', checkedAt: now(),
  }
  if (typeof fetchImpl !== 'function') {
    out.error = '当前环境不能联网检查更新'
    return out
  }
  const controller = new AbortController()
  const timer = setTimeout(() => { try { controller.abort() } catch { /* ignore */ } }, timeoutMs)
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${slug}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'dsh-tavern-visual-novel' },
      signal: controller.signal,
    })
    if (response.status === 404) { out.noRelease = true; return out }
    if (!response.ok) {
      out.error = 'GitHub 返回 HTTP ' + response.status + '（访问太频繁时等一会再试）'
      return out
    }
    const data = await response.json()
    const tag = String(data?.tag_name || '').replace(/^v/i, '')
    out.latest = tag
    out.publishedAt = String(data?.published_at || '')
    out.notes = String(data?.body || '').slice(0, 4000)
    out.url = String(data?.html_url || '')
    if (tag) out.hasUpdate = compareVersions(tag, out.current) > 0
    return out
  } catch (error) {
    out.error = error?.name === 'AbortError'
      ? '连 GitHub 超时了，稍后再试'
      : '连不上 GitHub（' + String(error?.message || error) + '）'
    return out
  } finally {
    clearTimeout(timer)
  }
}
