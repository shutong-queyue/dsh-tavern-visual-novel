import { existsSync, readFileSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, extname, join, parse, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  EMOTIONS, SYNC_VERSION, extractQuotes, readLines, readLooks, readSegments,
  splitSegments, verifyLines, writeTurnLines, writeTurnLooks, writeTurnSegments,
} from './script.mjs'
// 路人立绘标签（2.56.0）：词表 / 文件名自动拆 / 手动覆盖 + 卡默认设定
import {
  LOOK_VOCAB, cleanLookRows, cleanLookWords, lookParse, lookTagWords, lookTagsOfUrl,
  readLookDoc, saveLookCard, saveLookTags,
} from './look.mjs'
// 「这一层第几句有谁」—— 公共数据，生图也读。单独一个模块是因为前端拿不到 ESM，
// 后端要能自己算一份兜底（详见 stage.mjs 顶部注释）。
import { STAGE_SCHEMA, STAGE_VERSION, buildStageTable, shouldReplaceStage, stageRank, textSignature } from './stage.mjs'
import {
  MAX_SCENE, cleanPlan, latestPlanTurn, readMusicOn, readMusicPick, readTurnMusic,
  setMusicOn, setMusicPick, writeTurnMusic,
} from './music.mjs'
import {
  MAX_OUTFIT_CHANGES, activeOutfitRules, attachOutfitOcc, buildOutfitSection, carryOutfits, cleanOutfitPlan, clearGameOutfit, deleteOutfitPreset,
  isOutfitPlanOn, latestOutfitTurn, mergeOutfitChanges, outfitPromptState, readTurnOutfit, saveOutfitPreset,
  setOutfitPlanOn, useOutfitPreset, writeTurnOutfit,
} from './outfit.mjs'
import { readAnnotateOn, readDisplayOn, readOnlyCard, setAnnotateOn, setDisplayOn, setOnlyCard } from './switches.mjs'
import { VAR_SPEC, describeVars, isFieldKey, isPlaceholderValue, readPath, resolveVars, varsOutline } from './vars.mjs'
// 立绘绑定（2.54.0）：这张卡里谁用谁的立绘。纯函数，单测直接 import 跑。
import { applyBinds, bindCardOf, bindDocFrom, bindListOf, bindPatch } from './bind.mjs'
import { buildHud, buildModules, statForHud } from './hud.mjs'
import {
  canonicalIn, collapseNames, groupPeople, isGhostName, isPlayerWord, normalizeAliasTable, resolveName,
} from './aliases.mjs'
import {
  DEFAULT_RULES, activeRules, buildSection as buildPromptSection,
  deletePreset, panelState, savePreset, usePreset,
} from './prompt.mjs'
import {
  BGM_DEFAULT_NAMES, BGM_GROUPS, BGM_LABEL, EMOTION_GROUP, EMOTION_KEYS, EMOTION_LABEL, FIGURE_SUBS, KINDS, MOOD_CHOICES, POOL_SUBS, SUBBED_KINDS,
  MOOD_GROUPS, MOOD_KEYS, MOOD_LABEL, MOMENTS, MAX_FILE_BYTES, AUDIO_KINDS, bgmGroupOf, cardKeyOf,
  createLibrary, hasSpecialScene, moodGroupOf, moodNameOf, moodTokenOf, normSceneKey,
  parseBgmName, parseFigureName, parseSceneName, pickBgm, pickEnv, pickSfx, sceneAliasBlocked, sceneAliasGuess, sceneAliasMatch, sceneMatch,
  isOutfitName, outfitGroupOf, outfitOfSub, OUTFIT_DEFAULT, OUTFIT_KINDS, normalizeGender,
} from './library.mjs'
// 用户数据搬家（2.62.0）：配置 / 标注 / 配乐记录 / 预设 / 素材库搬到 data/tavern-visual-novel/
import { VN_DIR, dataInfo, ensureUserData } from './userdata.mjs'
// 「关于与更新」页的固定资料、更新日志、检查更新（2.62.0）
import { CHANGELOG, DATA_RULE, REPO, REPO_SLUG, SERIES, checkLatestRelease } from './about.mjs'


export const name = 'dsh-tavern-visual-novel'
export const inject = ['tavern']

const HERE = dirname(fileURLToPath(import.meta.url))

// 只做显示：背景图、立绘、地点条、背景音乐。一句配音代码都没有。
// 预热走框架的 synthesizeSpeech —— 那就是朗读本身用的函数，写同一份语音缓存。

const BGM_DIR = 'assets/bgm'
const BGM_REL = 'bgm'
const AUDIO_EXT = ['.mp3', '.ogg', '.oga', '.wav', '.m4a', '.flac', '.opus', '.aac', '.webm']

/** 正文场景背景：按变量里的「位置」挑图，文件名 = 地点 / 地点_时段 / 场景 / 区域 / 默认 */
const SCENE_REL = '背景'
const SCENE_DIR = `assets/${SCENE_REL}`
const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.webp', '.avif']
/** 同名文件有多个扩展名时的优先顺序 */
const IMAGE_PREFER = ['.jpg', '.jpeg', '.png', '.webp', '.avif']
/** 兜底文件名 */
const DEFAULT_SCENE_NAMES = ['默认', 'default', '通用']
/** 同一轮反复渲染（往上滚历史）时不要每次都读盘 */
const SCENE_CACHE_MS = 30000

const FIGURE_REL = '立绘'
const FIGURE_DIR = `assets/${FIGURE_REL}`

/**
 * 临时角色立绘库：正文里冒出来、还没进变量的路人（教习、摊主、卫兵…）
 * 没有专属立绘时从这里按名字取一张，替掉那个「一个字」的圆圈。
 * 同一张脸永远分给同一个名字（按名字算哈希），不会翻页就换人。
 * 可选子目录 男/ 女/：知道性别时优先在对应目录里取，不知道就用根目录那堆。
 */
const GENERIC_REL = `${FIGURE_REL}/通用`
const GENERIC_DIR = `assets/${GENERIC_REL}`

/** 素材库根：assets 下的 library/。放在 assets 里是因为 assetUrl() 能直接给图，不用另起 HTTP */
const LIB_REL = 'library'
const LIB_DIR = `assets/${LIB_REL}`
// 测试可以用环境变量指到临时目录（临时目录 下的用例都这么干）——
// 不这么留口子的话，凡是要跑 apply() 的测试都得往真素材库里写文件，很危险。
const LIB_ROOT = process.env.DSH_VN_LIB_DIR || join(HERE, LIB_DIR)

/**
 * 老目录（平铺）—— 升级后继续当最后一级兜底读，只读不写。
 * 用户已有的图不会因为换成库结构就消失；想搬进来在素材页点「导入」。
 */
const LEGACY_DIRS = {
  figure: join(HERE, FIGURE_DIR),
  scene: join(HERE, SCENE_DIR),
  bgm: join(HERE, BGM_DIR),
}

/**
 * Tavern 数据根：插件目录在上两级。宿主自己的媒体表（生图挂的图）就在 data/plugin-media/。
 * 测试可以用 `DSH_TAVERN_DATA_DIR` 指到临时目录 —— 不这么留口子的话，凡是调 apply() 的用例
 * 都会把假局号（g-test 之类）写进真实的 vn-debug.json / cast-turns，把真机的排障记录顶掉
 * （2026-12-15 审核：真实 vn-debug.json 里混进 6 条 g-test）。生产环境不设这个变量。
 */
const DATA_DIR = (() => {
  const override = String(process.env.DSH_TAVERN_DATA_DIR || '').trim()
  return override ? resolve(override) : join(HERE, '..', '..')
})()

/**
 * 「让模型每轮给选项」的规则文本 —— 全项目唯一一份，只在这里。
 *
 * 2.42.0 之前这段活在前端，做法是「复制 → 自己粘进世界书」，因为当时查遍接口
 * 都找不到往提示词里插一段的入口。宿主的 turnSection（position: 'last'）其实一直
 * 都在，是我们漏看了：它能在拼提示词时把这段排到**全段最后**（
 * 宿主机 lib/domain/turn-orchestration.js 321~324 行），比预设 middle、脚本提示、
 * 账本都晚被读到，也不会污染世界书。
 *
 * 所以现在前端只留一个开关，文案由后端直接注入。前端不留副本：两处各改一半，
 * 玩家看到「开关写着 A、模型收到 B」才是最难查的那类问题。
 *
 * 格式特意选 `> ①` 而不是 `<options>` 标签：
 *   · 视觉小说这边两种都认（见 vnOptionsOf）；
 *   · 但没开视觉小说、或者在酒馆原生正文里看的时候，`> ①` 会显示成一段引用，读起来正常；
 *     而 `<options>` 会原样显示成尖括号标签，像坏掉的代码。
 */
const OPTION_RULE = [
  '【每轮末尾给出选项】',
  '每次回复的正文写完后，另起一个空行，给出 2~3 个「我接下来能做什么」的选项。',
  '一行一个，以「> 」开头，后面跟带圈序号，例如：',
  '',
  '> ① 报上名字，问她几点回来',
  '> ② 说没事，只是认认路',
  '> ③ 问她听没听过「卡吕普索」',
  '',
  '规则：',
  '1. 每条 6~20 字，写成一个动作或一句台词，不要加引号，不要加「选项一」这种前缀。',
  '2. 几个选项要指向不同方向（例如进 / 退 / 打探），不要几条都在做同一件事。',
  '3. 选项后面不要再写别的，不要解释，不要把正文重复一遍。',
  '4. 这是给玩家选的，不要替玩家做决定，也不要替玩家说话。',
  '5. 选项放在整条回复的最末尾。如果这张卡要求输出状态栏、变量更新或 think 块，放在那些之后。',
].join('\n')

/**
 * 自定义规则的长度上限（字符）。
 *
 * 这段是直接拼进提示词最末尾的，不是给我看的注释 —— 没有上限的话，
 * 一次粘贴几万字就把上下文挤掉了，模型反而会丢正文。4000 字足够写得很细。
 */
const OPTION_RULE_MAX = 4000

/**
 * 选项预设的存法：data/vn-options.json =
 *   {"games": {"<局号>": {"optionRule": true, "optionRuleText": "我改过的规则"}}}
 *
 * 为什么按键存、而不是一个全局开关：很多卡（剧本卡、自带「1. 2. 3.」的卡）自己就会给
 * 选项，再注入一套两套规则会打架，模型可能一次给两份。所以必须「这张卡需要才开」。
 * 局号是唯一键：认不出局号就不注入，绝不拿上一局的开关套到这一局。
 *
 * optionRuleText 是玩家自己改过的规则（2.43.0）。没写过就用内置那份，
 * 所以「恢复默认」= 把这个键删掉，而不是往文件里存一份跟内置一样的副本
 *（副本会过期：以后内置文本改了，存过副本的局就永远停在旧版本上）。
 */
const OPTION_FILE = join(DATA_DIR, 'vn-options.json')
let optionDocCache = null
let optionChain = Promise.resolve()

async function optionDocLoad() {
  if (optionDocCache) return optionDocCache
  try {
    const doc = JSON.parse(await readFile(OPTION_FILE, 'utf8'))
    optionDocCache = doc && typeof doc === 'object' && doc.games && typeof doc.games === 'object'
      ? { games: doc.games }
      : { games: {} }
  } catch {
    // 没这个文件就是「一个都没开」，不是错误
    optionDocCache = { games: {} }
  }
  return optionDocCache
}

function optionRuleOnOf(doc, gameId) {
  const key = String(gameId || '')
  if (!key) return false
  const row = doc && doc.games ? doc.games[key] : null
  return Boolean(row && row.optionRule === true)
}

/** 这一局实际要发出去的规则文本：改过就用改过的，没改就用内置那份。 */
function optionRuleTextOf(doc, gameId) {
  const key = String(gameId || '')
  if (!key) return OPTION_RULE
  const row = doc && doc.games ? doc.games[key] : null
  const custom = row && typeof row.optionRuleText === 'string' ? row.optionRuleText.trim() : ''
  return custom || OPTION_RULE
}

/**
 * 立绘「胸口微动」的参数（2.47.0；2.49.3 起亮着就动；2.53.0 拆成上抬 + 微颤两组；
 * 2.53.1 起实现从「裁切一块图」换成「整张图走位移场」）。
 *
 * 存法：data/vn-figure-fx.json =
 *   {
 *     "on": false,                 // 总开关。默认关：没标定过的角色一律用固定位置，
 *                                  // 位置偏了只是"胀"，但配错了会变成"说话时脸在放大"，
 *                                  // 所以不许在用户没看过的情况下先动起来。
 *     "lift": 2.8,                 // 上抬高度（占图高的百分比）—— 慢、大，管「起伏」
 *     "liftDur": 2.6,              // 一次「抬起到落回」多少秒
 *     "jitter": 0.4,               // 微颤幅度（占图高的百分比）—— 快、小，管「肉的质感」
 *     "jitterDur": 0.4,            // 一下微颤多少秒（0.3~2；2.53.3 起上限从 0.8 放宽）
 *     "people": { "<角色名>": { "<键>": { "cy": 32, "cx": 50, "rx": 17 } } },
 *     "off": { "<角色名>": true },  // 这个角色不动（抱臂、侧身、披风挡半边那类立绘）
 *     "still": { "<角色名>": { "@校服:joy": true } }
 *                                   // 2.56.3：只这一张图「不动」（背面 / 侧面这种某个姿势动起来难看）
 *                                   // —— 同一个人别的表情照常动，不是整个人关掉（那是 off）
 *   }
 *
 * 为什么拆成两组、却**只有一份位置**（用户 2026-11-26 的明确要求）：
 *   两个动作作用在同一个胸口上（2.53.1 起连蒙版都没有了，就是同一张图上的同一块椭圆范围），
 *   所以位置只标一次。
 *   拆出来的只是「动的幅度和节奏」：上抬负责看得见的起伏，微颤负责贴上去的那层小抖。
 *   两组都可以给 0（= 关掉这一半），用户可以只开一个，也可以两个都开。
 *
 * ⚠️ 2.53.0 之前只有 `amp` / `dur`（那时是「整块放大 + 一抖多长」）。读到老文件时
 * 按「原来的放大 = 现在的上抬」接过来（见 fxDocFrom），不要求用户重调一遍。
 * 放大读起来像「胸更满」，不像「挺起来」—— 这是 2.53.0 开始改成位移的原因。
 *
 * ⚠️ 2.53.1 的实现方式与 2.47~2.53.0 完全不同，改这块之前先读这一条：
 *   2.47~2.53.0 都是「复制一块图盖在原图上面，再平移 / 放大」，靠蒙版羽化藏缝。
 *   这条路本身就走不通：一块内容整体动、紧挨着的地方不动，交界处必然留两层轮廓
 *   （蒙版边界本身就是一道硬线，羽化再厚也盖不住大幅位移）。
 *   用户 2026-11-27 报的「上抬下落错位比较明显」就是它 —— 缝在衬衫下摆与裙腰交界。
 *   2.53.1 改成**一张图 + 位移场**：整张立绘走一遍 `feDisplacementMap`，
 *   中心按 `lift` 抬起、向四周平滑衰减到 0（贴图由前端 canvas 生成）。
 *   没有第二层、没有蒙版、没有交界线，所以原理上不可能错位。
 *   `lift` 仍然是「图高的百分比」，前端按「图高 × 百分比」换成像素喂给滤镜。
 *
 * `people[角色]` 的键有两种，取用顺序就是下面的书写顺序（见前端 `fxSpotFind`）：
 *   · `"@校服:joy"` —— **这一张图**（`@` + 立绘索引里那个键）。同一个套里的两张图
 *     胸线也可能差一大截（一个抱臂、一个侧身），所以真正的依据是图，不是套。
 *   · `"校服"` / `""` —— 这一套 / 默认套的**兜底**。老版本只有这一种（那时按套存），
 *     留着不删：没逐张标过的图还能用它，用户以前标的也不会白标。
 *
 * 为什么**不带局号**：这组数字描述的是「这张立绘长什么样」（取景范围、胸线高度），
 * 不是「这一局发生了什么」。同一个小艾换一局还是那张图，标一次就该一直用 ——
 * 带局号反而要每开一局重标一遍。反过来，凡是跟这一局有关的运行时状态都不许往这里放。
 *
 * 套名是服装套的目录名，空串表示默认套。
 *
 * ⚠️ 2.52.3 起**主依据是图**（`@校服:joy`），套只是兜底：用户原话「立绘有不同的衣服和动作，
 * 所以胸部的位置不是每个人都固定的，需要根据立绘图片固定位置」。同一套里的不同动作
 * （抱臂、侧身、特写）胸线能差十来个点，按套存必然有一半是歪的。
 */
const FIGURE_FX_FILE = join(DATA_DIR, 'vn-figure-fx.json')

/**
 * 立绘绑定：这张卡的主角 / 某个 NPC，改用谁的立绘。
 *
 * 三个决定（都是被场景逼出来的，不是随手选）：
 *   · **不复制图**：复制一份改名的做法在「11 个服装套」上要复制 11 份，卡一更新又全废；
 *   · **按卡的 key 存**（不按局号）：「阿明」这张卡开几个会话是同一个主角，换卡不串；
 *   · **目标存槽名**（`/figures` 里那个键，不是文件路径）：目标以后加表情、加套自动跟上。
 */
const FIGURE_BIND_FILE = process.env.DSH_VN_BIND_FILE || join(DATA_DIR, 'vn-figure-bind.json')

/**
 * 各项的取值范围，写入口就夹住。
 *
 * 越界不是「效果差一点」：上下位置给到 80% 是腰腹、给到 5% 是额头 ——
 * 而蒙版作用的是一块被放大的贴片，位置错了表现就是「说话时那个部位在缩胀」。
 * 这在脸和手上一眼就能看出来，所以宁可夹到边界也不原样存。
 */
// 上限 60 是 2.49.3 按真机反馈放宽的：原来写 30，用户拖到头正好卡在「堪堪够用」
// —— 一件厚衣服被人挡住半边时，30% 的横向半径罩不住。下限仍是 8：再小就成了
// 「胸口有个点在跳」，那时候该调的是幅度，不是范围。
//
// 2.53.0 的四组（上抬 / 微颤）都可以给 0 = 关掉这一半：
//   · lift 上限 6：图高 600px 时 = 36px，比参考视频（17px）还大一倍，留够了余量；
//     下限给 0 是为了「只开微颤」这种组合。
//   · jitter 上限 0.9：上抬 1/6 的常识值（2.8 ÷ 6 ≈ 0.47），给到 0.9 是让人可以
//     故意做「果冻感」，但默认只用 0.4 —— 再大就不是肉，是震。
//   · jitterDur 上限 2.53.3 从 0.8 放宽到 2：用户 2026-11-27 说「震动的时间应该可以
//     再久一点」。0.8 秒时那下抖动快得像电击，拖到 1.5~2 秒才是「肉慢慢晃一下」；
//     下限仍是 0.3，再快就成抽搐了。
const FX_RANGE = {
  cy: [15, 65], cx: [30, 70], rx: [8, 60],
  lift: [0, 6], liftDur: [1.2, 4], jitter: [0, 0.9], jitterDur: [0.3, 2],
}

/**
 * 没标定过的角色用这个位置。
 *
 * 为什么是固定 32% 而不是自动估算：实测 9 张真实立绘，两版自动算法各自只能罩准
 * 3~4 张，且覆盖的不是同一批 —— 根因是取景范围不统一（半身到胸 / 到膝 / 到脚），
 * 任何按身高比例推的做法都会在某一类上崩。固定值只会"偏"几个点（仍在胸口附近），
 * 自动值会"崩"到脸上或大腿。偏能看，崩不能看。
 */
const FX_SPOT_DEFAULT = { cy: 32, cx: 50, rx: 17 }
/**
 * 全局默认值（2.53.0 拆成两组）。
 *
 * 上抬 2.8% / 2.6 秒 = 参考视频里量出来的数：图高 600px 时抬 17px，一个来回 2.6 秒。
 * 微颤 0.4% / 0.4 秒 = **上下各** 2.4px、一秒两下半（峰峰值约 4.8px）。
 * 为什么是 0.4 而不是更大：上抬 2.8 配微颤单边 0.4，峰峰 0.8 刚好是上抬的 1/3 以内，
 * 再大就成了「抖」而不是「肉」。两个周期 2.6 ÷ 0.4 = 6.5（不是整数），相位会慢慢错开，
 * 不会每次都落在同一个点抖，看起来才不像机器。
 */
const FX_LIFT_DEFAULT = 2.8
const FX_LIFT_DUR_DEFAULT = 2.6
const FX_JITTER_DEFAULT = 0.4
const FX_JITTER_DUR_DEFAULT = 0.4

let fxDocCache = null
let fxChain = Promise.resolve()

/**
 * 把磁盘上那份（可能是老的）整理成内存里的形状。
 *
 * ⚠️ 老文件只有 `amp` / `dur`（2.53.0 之前是「整块放大 + 一抖多长」）。这里把它们
 * 接到「上抬」上：`amp → lift`、`dur → liftDur`。用户升级后不会看到参数被清零，
 * 也不会突然从「放大」变回原样。
 */
function fxDocFrom(raw) {
  const doc = raw && typeof raw === 'object' ? raw : {}
  // 老文件里没有 lift 这一项 → 整份按旧口径读（amp / dur）。
  const legacy = doc.lift === undefined
  return {
    on: doc.on === true,
    lift: fxNumber(legacy ? doc.amp : doc.lift, 'lift', FX_LIFT_DEFAULT),
    liftDur: fxNumber(legacy ? doc.dur : doc.liftDur, 'liftDur', FX_LIFT_DUR_DEFAULT),
    jitter: fxNumber(doc.jitter, 'jitter', FX_JITTER_DEFAULT),
    jitterDur: fxNumber(doc.jitterDur, 'jitterDur', FX_JITTER_DUR_DEFAULT),
    people: doc.people && typeof doc.people === 'object' ? doc.people : {},
    off: doc.off && typeof doc.off === 'object' ? doc.off : {},
    still: doc.still && typeof doc.still === 'object' ? doc.still : {},
  }
}

async function fxDocLoad() {
  if (fxDocCache) return fxDocCache
  try {
    fxDocCache = fxDocFrom(JSON.parse(await readFile(FIGURE_FX_FILE, 'utf8')))
  } catch {
    // 没这个文件就是「一项都没设过」，不是错误
    fxDocCache = fxDocFrom(null)
  }
  return fxDocCache
}

/** 把一个数字夹进它的范围。非数字回落到默认值。 */
function fxNumber(value, key, fallback) {
  // 先挡掉 null / 空串 / 布尔：Number(null) 是 0，会被夹到下限 15% —— 那是额头。
  // 「传了个空值」应该退回默认的中段位置，不能变成「比不传更糟」。
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const range = FX_RANGE[key]
  if (!range) return n
  return Math.min(range[1], Math.max(range[0], Math.round(n * 10) / 10))
}

/**
 * 两个人名是不是「同一个人」。
 *
 * 为什么这份设置需要它：标定是按**人名**存的，可同一个人在三个地方有三种写法 ——
 * 人物页上叫「小艾」（正文里的简称）、立绘目录叫「小艾·示例」、变量里又可能是「小艾·V」。
 * 一刀切按字面量对，就会出现「在人物页标好了，舞台上那个人照样不动」，用户完全看不出为什么。
 *
 * 规则只认两种，宁窄不宽：
 *   ① 去掉 `·` / `・` 之后相同（「小艾·示例」与「小艾」）；
 *   ② 一方是另一方的前缀，且都有两个字以上（「小艾」与「小艾·V」）。
 * 不认中间子串：「维尔」不该被算成「小艾·示例」（那是另一个人）。
 *
 * ⚠️ 前端 `client.js` 有一份同规则的副本（`fxSamePerson`），靠 测试用例
 * 逐条比对锁死。改这里必须同时改那边。
 */
function fxSamePerson(a, b) {
  const clean = (value) => String(value || '').replace(/[\s\u3000]/g, '')
  const left = clean(a)
  const right = clean(b)
  if (!left || !right) return false
  if (left === right) return true
  const base = (value) => {
    const cut = value.split(/[·・]/)[0]
    return cut.length >= 2 ? cut : value
  }
  const mine = base(left)
  const theirs = base(right)
  if (mine === theirs) return true
  return mine.length >= 2 && theirs.length >= 2
    && (mine.startsWith(theirs) || theirs.startsWith(mine))
}

/**
 * 把「同一个人的旧写法」并到这次要写的名字上。
 *
 * 以前标了「小艾·示例」，现在人物页上叫「小艾」—— 直接按新名字存，就会变成两条：
 * 一条跟着舞台（旧写法），一条是刚点的（新写法），改哪个都不生效一半。
 * 所以每次写入前先把同人的键收过来，只留一条。
 */
function fxFoldSame(next, person) {
  Object.keys(next.people).forEach((key) => {
    if (key === person || !fxSamePerson(key, person)) return
    const mine = { ...(next.people[person] || {}) }
    const theirs = next.people[key] || {}
    Object.keys(theirs).forEach((outfit) => {
      if (mine[outfit] === undefined) mine[outfit] = theirs[outfit]
    })
    if (Object.keys(mine).length) next.people[person] = mine
    delete next.people[key]
  })
  Object.keys(next.off).forEach((key) => {
    if (key === person || !fxSamePerson(key, person)) return
    if (next.off[person] === undefined) next.off[person] = next.off[key]
    delete next.off[key]
  })
  // 2.56.3：「哪张图不动」也是按人名存的，同一个人的旧写法一样要收过来
  if (next.still && typeof next.still === 'object') {
    Object.keys(next.still).forEach((key) => {
      if (key === person || !fxSamePerson(key, person)) return
      const mine = { ...(next.still[person] || {}) }
      const theirs = next.still[key] || {}
      Object.keys(theirs).forEach((slot) => {
        if (mine[slot] === undefined) mine[slot] = theirs[slot]
      })
      if (Object.keys(mine).length) next.still[person] = mine
      delete next.still[key]
    })
  }
}

/** 一组位置三个数都夹一遍；缺哪个补默认，绝不留半个空壳。 */
function fxSpotOf(raw) {
  const spot = raw && typeof raw === 'object' ? raw : {}
  return {
    cy: fxNumber(spot.cy, 'cy', FX_SPOT_DEFAULT.cy),
    cx: fxNumber(spot.cx, 'cx', FX_SPOT_DEFAULT.cx),
    rx: fxNumber(spot.rx, 'rx', FX_SPOT_DEFAULT.rx),
  }
}

/**
 * 这次要写的位置存在哪个键上。
 *
 * 给了图键（立绘索引里的 `校服:joy` / `joy`）就按图存，前缀 `@`；没给图键就按套存
 * （空串 = 默认套，老版本就这一种）。`@` 不会和套名撞：套名是目录名，这套素材里
 * 用的是「校服 / 家居 / 礼服」这种，没有以 `@` 开头的。
 *
 * ⚠️ 前端 `client.js` 有一份同规则的副本（`fxSpotKey`），测试用例 逐条锁死。
 */
function fxSpotKey(image, outfit) {
  const pic = String(image || '').trim()
  if (pic) return '@' + pic
  return String(outfit || '').trim()
}

/** 图键最长能有多长：索引里的键是「套名:情绪」，正常十几个字，给到 80 足够。 */
const FX_IMAGE_KEY_MAX = 80

async function fxDocSave(next) {
  const tmp = FIGURE_FX_FILE + '.tmp'
  await writeFile(tmp, JSON.stringify(next, null, 1), 'utf8')
  await rename(tmp, FIGURE_FX_FILE)
  fxDocCache = next
  return next
}

/* ---------- 立绘绑定：读写 ---------- */

let bindDocCache = null
let bindChain = Promise.resolve()
/**
 * 绑定变了就 +1，让立绘图谱的 3 秒缓存当场作废。
 *
 * 为什么不复用 `assetStamp`：素材库没动，动的只是「谁用谁的脸」。共用计数器会让
 * 素材页的每一次刷新也把绑定重算一遍 —— 结果一样但多读一次盘，且出问题时分不清是谁触发的。
 */
let bindStamp = 0

async function bindDocLoad() {
  if (bindDocCache) return bindDocCache
  try {
    bindDocCache = bindDocFrom(JSON.parse(await readFile(FIGURE_BIND_FILE, 'utf8')))
  } catch {
    // 没这个文件 = 一个人都没绑过，不是错误
    bindDocCache = bindDocFrom(null)
  }
  return bindDocCache
}

/** 临时文件 + 改名：写到一半断电也不会留下半份 JSON（照标定那套）。 */
async function bindDocSave(next) {
  const tmp = FIGURE_BIND_FILE + '.tmp'
  await writeFile(tmp, JSON.stringify(next, null, 1), 'utf8')
  await rename(tmp, FIGURE_BIND_FILE)
  bindDocCache = next
  bindStamp += 1
  return next
}

/** 下发给前端的完整快照。默认值和取值范围都由后端定，前端只照着画。 */
function fxSnapshot(doc) {
  return {
    on: doc.on,
    lift: doc.lift,
    liftDur: doc.liftDur,
    jitter: doc.jitter,
    jitterDur: doc.jitterDur,
    people: doc.people,
    off: doc.off,
    still: doc.still || {},
    defaults: {
      cy: FX_SPOT_DEFAULT.cy,
      cx: FX_SPOT_DEFAULT.cx,
      rx: FX_SPOT_DEFAULT.rx,
      lift: FX_LIFT_DEFAULT,
      liftDur: FX_LIFT_DUR_DEFAULT,
      jitter: FX_JITTER_DEFAULT,
      jitterDur: FX_JITTER_DUR_DEFAULT,
    },
    ranges: FX_RANGE,
  }
}

const library = createLibrary({
  root: LIB_ROOT,
  legacy: LEGACY_DIRS,
  logger: console,
})

export function apply(ctx) {
  if (ctx.tavern.apiVersion < 3) {
    console.warn('[dsh-tavern-visual-novel] 需要插件接口第 3 版，当前是', ctx.tavern.apiVersion)
    return
  }

  // 2.62.0：用户数据搬出插件目录（旧位置只复制不删；素材库用目录链接接回插件目录）。
  // 幂等：已经搬过就直接返回；失败也不拦插件加载（数据不会丢，只是继续留在旧位置）。
  ensureUserData()

  const handlers = new Map()
  const handle = (key, fn) => {
    handlers.set(key, fn)
    ctx.tavern.handle(key, fn)
  }

  // 结算回调里要记「最近一局」，角色表变了要丢「按局的性别缓存」。
  // 这两个以前从头到尾没声明过 —— ESM 是严格模式，回调第一行就 ReferenceError，
  // 被 try/catch 吞掉之后表现是「场景缓存永不清、台词标注后从不预热」。
  let lastGameId = ''
  const genderCache = new Map()
  /**
   * 素材变了（传/删/改名/导入）就 +1，让立绘和背景的 3 秒缓存立刻作废。
   * 否则在面板里把「生气」改成「暴躁」，正文那边最多要等 3 秒才换脸 —— 看着就像没生效。
   */
  let assetStamp = 0
  const bumpAssets = () => { assetStamp += 1 }

  /**
   * 2.56.1：告诉页面「这一层的台词 / 着装 / 配乐又落了一笔」。
   *
   * 以前页面全靠 1.2~3 秒的轮询去撞这三个接口，落盘后平均还要多等 1~3 秒；
   * 现在后端在提交工具落盘时、以及结算完成时推一条极小的状态（publishState），
   * 页面用 tavernUi.watchState 收到就立刻重问。老宿主没有 publishState 时静默跳过，
   * 轮询照旧兜底 —— 推不出去不影响任何功能。
   */
  const FEED_STATE_NAME = 'turn-feed'
  async function pushTurnFeed(gameId, turn, what) {
    try {
      if (typeof ctx.tavern.publishState !== 'function') return
      const gid = String(gameId || '') || lastGameId
      const num = Number(turn) || 0
      if (!gid || !num) return
      await ctx.tavern.publishState({
        gameId: gid,
        name: FEED_STATE_NAME,
        data: { turn: num, what: String(what || ''), at: Date.now() },
      })
    } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:589）：', __err) }
  }

  // ---------- 两个运行时总闸（2.58.0）：显示状态 + 台词标注 ----------
  //
  // 以前「关闭视觉小说显示」只改浏览器 localStorage 里的正文样式，后端看不见，
  // 段落和结算工具照样塞进模型请求。现在前端页面一加载（两种样式都会）就把显示状态
  // 推过来并存到 data/vn-display.json：
  //   · 显示关着（内置正文）→ 本插件注册的提示词段落、结算段落、结算工具全部不发，
  //     连配音插件那条台词标注也由前端同步关掉（见 annotate-gate）。
  //   · 显示开着 → 台词标注还要再过 data/vn-annotate.json 的开关（控制台「显示」页）。
  // 默认都开着：页面还没同步过来（刚装 / 后端先起）时插件照老样子工作，不会一启动就全哑。
  let displayOnCache = { at: 0, on: true }
  async function displayOn() {
    const now = Date.now()
    if (now - displayOnCache.at < 1500) return displayOnCache.on
    let on = true
    try { on = await readDisplayOn() } catch { on = true }
    displayOnCache = { at: now, on }
    return on
  }
  let annotateOnCache = { at: 0, on: true }
  async function annotateOn() {
    const now = Date.now()
    if (now - annotateOnCache.at < 1500) return annotateOnCache.on
    let on = true
    try { on = await readAnnotateOn() } catch { on = true }
    annotateOnCache = { at: now, on }
    return on
  }

  /**
   * 前端推「视觉小说现在还显示着没有」。回两个闸门的当前值，
   * 前端顺手拿 annotateOn 去同步配音插件的标注闸门。
   */
  handle(`${name}/display-set`, async (args = {}) => {
    if (args.on !== undefined) {
      const on = await setDisplayOn(args.on === true)
      displayOnCache = { at: Date.now(), on }
    }
    return { ok: true, on: await displayOn(), annotateOn: await annotateOn() }
  })

  /**
   * 台词标注开关（控制台 →「显示」页）。
   * 不带 on 只读；回的是存下的实际值。关掉后标注段落 / 标注工具都不发。
   */
  handle(`${name}/annotate-set`, async (args = {}) => {
    if (args.on !== undefined) {
      const on = await setAnnotateOn(args.on === true)
      annotateOnCache = { at: Date.now(), on }
    }
    return { ok: true, on: await annotateOn(), displayOn: await displayOn() }
  })

  // 素材来源（2.59.0）：默认「本卡 + 通用」一起用；打开 onlyCard 后只用这张卡目录里的素材。
  // 缓存 1.5 秒跟上面两个闸门同一个套路，asset-source 写完立刻刷。
  let onlyCardCache = { at: 0, onlyCard: false }
  async function assetsOnlyCard() {
    const now = Date.now()
    if (now - onlyCardCache.at < 1500) return onlyCardCache.onlyCard
    let onlyCard = false
    try { onlyCard = await readOnlyCard() } catch { onlyCard = false }
    onlyCardCache = { at: now, onlyCard }
    return onlyCard
  }
  /**
   * 控制台 →「素材」页顶部那个选择。不带 onlyCard 只读；
   * 只影响「取素材」的读取路，素材库文件本身不搬不删。
   */
  handle(`${name}/asset-source`, async (args = {}) => {
    if (args.onlyCard !== undefined) {
      const onlyCard = await setOnlyCard(args.onlyCard === true)
      onlyCardCache = { at: Date.now(), onlyCard }
    }
    return { ok: true, onlyCard: await assetsOnlyCard() }
  })

  /**
   * 选项预设：本轮要不要让模型在末尾给选项。
   *
   * 挂在每轮拼提示词的时候算，`position: 'last'` 让它排到全段最后 —— 比预设 middle、
   * 脚本提示、账本都晚被读到，否则会被那些后置规则块整段盖过（宿主源码的注释原话）。
   * 返回空串 = 这一段不出现（宿主机 lib/plugin-api.js 517 行会过滤掉空文本），
   * 所以「关着」就是真的不占一个字符，不是注入一段空话。
   */
  const registerOptionRule = () => {
    if (typeof ctx.tavern.turnSection !== 'function') return
    try {
      ctx.tavern.turnSection({
        name: 'option-rule',
        position: 'last',
        text: async (context = {}) => {
          // 只认这一轮宿主给过来的局号。拿不到就不注入 —— 不许拿 lastGameId 顶替，
          // 那是「用历史值当现在」，会把 A 局的开关用到 B 局上。
          const gameId = String((context && context.gameId) || '')
          if (!gameId) return ''
          // 显示关着（内置正文）→ 整段不发；单局关着 → 也返回空串
          if (!(await displayOn())) return ''
          const doc = await optionDocLoad()
          // 开着发的是「这一局那一份」—— 玩家改过就用改过的
          return optionRuleOnOf(doc, gameId) ? optionRuleTextOf(doc, gameId) : ''
        },
      })
    } catch (error) {
      // 重复注册（插件热重载）会抛「已注册」，这不影响游戏，报一声就够
      console.warn('[dsh-tavern-visual-novel] 注册选项预设失败：', (error && error.message) || error)
    }
  }
  registerOptionRule()

  /**
   * 读 / 写「这一局的选项预设」。
   *
   * 三种调用：
   *   · 只带 gameId            → 只读，回开关、实际要发的文本、内置文本、有没有改过；
   *   · 带 on                  → 存开关；
   *   · 带 ruleText（字符串）  → 存自定义规则，空串 = 恢复默认（把键删掉）。
   *
   * 为什么把默认文本也一起回给界面：前端要能「恢复默认」和「对比改没改」，
   * 但它不许自己留一份副本（副本会跟后端漂成两个版本）。
   */
  handle(`${name}/option-rule`, async (args = {}) => {
    const gameId = String(args.gameId || '')
    const saveText = typeof args.ruleText === 'string'
    if (args.on === undefined && !saveText) {
      const doc = await optionDocLoad()
      const row = gameId && doc.games ? doc.games[gameId] : null
      return {
        ok: true,
        on: optionRuleOnOf(doc, gameId),
        rule: optionRuleTextOf(doc, gameId),
        defaultRule: OPTION_RULE,
        custom: row && typeof row.optionRuleText === 'string' ? row.optionRuleText : '',
      }
    }
    if (!gameId) return { ok: false, error: '没有局号，不知道该记到哪一局' }

    // 校验放在写之前：超长的直接拒，不悄悄截断（截断会把最后几条规则切掉，
    // 玩家看到「保存成功了」，发出去的却是半句话）
    const text = saveText ? String(args.ruleText).replace(/\r\n?/g, '\n').trim() : ''
    if (saveText && text.length > OPTION_RULE_MAX) {
      return {
        ok: false,
        error: '规则太长（' + text.length + ' 字），最多 ' + OPTION_RULE_MAX + ' 字。'
          + '这段会整段进提示词，太长会把正文挤掉。',
      }
    }

    // 串行写：两次「读-改-写」并发时，后写的那份会把前一份盖掉
    const job = optionChain.then(async () => {
      const doc = await optionDocLoad()
      const games = { ...doc.games }
      const row = { ...(games[gameId] || {}) }
      if (saveText) {
        if (text) row.optionRuleText = text
        else delete row.optionRuleText
      }
      if (!saveText) {
        if (args.on) row.optionRule = true
        else delete row.optionRule
      }
      // 这一局没有别的设置了就把整条清掉，别留一堆空壳
      if (Object.keys(row).length) games[gameId] = row
      else delete games[gameId]
      const next = { games }
      const tmp = OPTION_FILE + '.tmp'
      await writeFile(tmp, JSON.stringify(next, null, 1), 'utf8')
      await rename(tmp, OPTION_FILE)
      optionDocCache = next
      // 写完回的是「文件里现在的状态」，不是「你刚才传了什么」。存文本那次没传 on，
      // 要是照着入参回 on:false，界面就会把开关自己拨灭（显示和实际相反）。
      return {
        ok: true,
        on: optionRuleOnOf(next, gameId),
        rule: optionRuleTextOf(next, gameId),
        defaultRule: OPTION_RULE,
        custom: typeof row.optionRuleText === 'string' ? row.optionRuleText : '',
      }
    })
    optionChain = job.then(() => undefined, () => undefined)
    try {
      return await job
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) }
    }
  })

  /**
   * 读 / 写立绘「胸口微动」的设置。
   *
   * 五种调用，**都回「文件里现在是什么」**，不回「你刚才传了什么」——
   * 照入参回的话，界面会把没传的那几项显示成 0 或 false，看着就像设置没保存上。
   *
   *   · 不带参数                        → 只读
   *   · { on / lift / liftDur / jitter / jitterDur } → 存全局（2.53.0 起四组，
   *                                       上抬和微颤各一套幅度 + 节奏，都给 0 = 关掉那一半）
   *   · { person, image, outfit, spot } → 存某角色**某一张图**的位置（image 是立绘索引里的键，
   *                                       `校服:joy` / `joy`）；不传 image 就存这一套 / 默认套的兜底。
   *                                       spot 传 null = 清掉这个键，回到下一级。
   *   · { person, disable }             → 关掉 / 打开某个角色
   *   · { person, image, outfit, still } → 2.56.3：只让**这一张图**不动（still: true）或恢复动
   *                                       （still: false）；同一个人别的表情图不受影响。
   *                                       image 必填（按套关不动的就是上一条 disable，不走这里）。
   *
   * ranges 也一起下发：滑块上下限只有一份（就在这里），前端不许自己留副本，
   * 副本迟早跟这里对不上，表现是「界面拖到头了但存进去的是另一个数」。
   */
  handle(`${name}/figure-fx`, async (args = {}) => {
    const job = (async () => {
      const doc = await fxDocLoad()
      const person = typeof args.person === 'string' ? args.person.trim() : ''
      const GLOBAL_KEYS = ['on', 'lift', 'liftDur', 'jitter', 'jitterDur']
      const writeGlobal = GLOBAL_KEYS.some((key) => args[key] !== undefined)
      const writeSpot = Boolean(person) && args.spot !== undefined
      const writeOff = Boolean(person) && args.disable !== undefined
      const writeStill = Boolean(person) && args.still !== undefined

      if (!writeGlobal && !writeSpot && !writeOff && !writeStill) {
        return { ok: true, ...fxSnapshot(doc) }
      }

      // 只写这四个字段：老文件里的 amp / dur 迁移完就不再落盘（下一次写盘自动清掉），
      // 否则会出现「lift 和 amp 各存一份、改了一个另一个还是旧值」的分裂。
      const next = {
        on: doc.on,
        lift: doc.lift,
        liftDur: doc.liftDur,
        jitter: doc.jitter,
        jitterDur: doc.jitterDur,
        people: { ...doc.people },
        off: { ...doc.off },
        still: { ...(doc.still || {}) },
      }
      if (args.on !== undefined) next.on = args.on === true
      if (args.lift !== undefined) next.lift = fxNumber(args.lift, 'lift', FX_LIFT_DEFAULT)
      if (args.liftDur !== undefined) next.liftDur = fxNumber(args.liftDur, 'liftDur', FX_LIFT_DUR_DEFAULT)
      if (args.jitter !== undefined) next.jitter = fxNumber(args.jitter, 'jitter', FX_JITTER_DEFAULT)
      if (args.jitterDur !== undefined) next.jitterDur = fxNumber(args.jitterDur, 'jitterDur', FX_JITTER_DUR_DEFAULT)

      if (writeSpot || writeOff || writeStill) {
        // 先并掉「同一个人的其它写法」，再写 —— 不然标定会分裂成两条互不相干的记录
        // （人物页存「小艾」，舞台上认「小艾·示例」，怎么点都不生效）。
        fxFoldSame(next, person)
      }

      if (writeSpot) {
        const image = typeof args.image === 'string' ? args.image.trim() : ''
        if (image.length > FX_IMAGE_KEY_MAX) {
          return { ok: false, error: '图键太长（' + image.length + ' 字），最多 ' + FX_IMAGE_KEY_MAX + ' 字' }
        }
        const slot = fxSpotKey(image, args.outfit)
        const table = { ...(next.people[person] || {}) }
        if (args.spot === null) delete table[slot]
        else table[slot] = fxSpotOf(args.spot)
        // 一件都不剩就把这个人整个删掉，别留 `{"小艾": {}}` 这种空壳 ——
        // 前端判「标过没有」看的就是「这个人在不在表里」。
        if (Object.keys(table).length) next.people[person] = table
        else delete next.people[person]
      }

      if (writeOff) {
        if (args.disable === true) next.off[person] = true
        else delete next.off[person]
      }

      // 2.56.3：只让某一张图不动（背面、侧面、抱臂这种姿势，动起来难看）。
      // 必须带 image：不指明哪一张就没法只跳过一张 —— 整个人的开关是上面的 disable。
      if (writeStill) {
        const image = typeof args.image === 'string' ? args.image.trim() : ''
        if (!image) return { ok: false, error: '要指明是哪一张图（image）—— 整个人不动走「这个人不动」' }
        if (image.length > FX_IMAGE_KEY_MAX) {
          return { ok: false, error: '图键太长（' + image.length + ' 字），最多 ' + FX_IMAGE_KEY_MAX + ' 字' }
        }
        const slot = fxSpotKey(image, args.outfit)
        const table = { ...(next.still[person] || {}) }
        if (args.still === true) table[slot] = true
        else delete table[slot]
        // 空壳不留（跟 people 那条一样，前端判「有没有」看的是键在不在）
        if (Object.keys(table).length) next.still[person] = table
        else delete next.still[person]
      }

      await fxDocSave(next)
      return { ok: true, ...fxSnapshot(next) }
    })()
    fxChain = job.then(() => undefined, () => undefined)
    try {
      return await job
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) }
    }
  })

  /**
   * 背景音乐（M3：地点 × 情绪）。
   *
   * 老版本只会数文件名结尾的数字：「happy1.ogg → happy 组」，而且只读老目录 assets/bgm。
   * 现在跟背景一样走素材库三层（本卡 → 通用 → 老目录），文件名表达「在哪 + 什么情绪」：
   *
   *   酒馆_开心1.ogg   这个地点的开心曲（最精确）
   *   酒馆.ogg         只写地点：这个地点任何时候都用它
   *   开心2.ogg        只写情绪：任何地点，开心时放它
   *   主题.ogg         兜底
   *
   * 挑不到就静音（返回 file:null），不报错 —— 没有 BGM 是正常状态。
   */
  handle(`${name}/bgm`, async (args = {}) => {
    const gameId = String(args.gameId || '') || lastGameId
    const mood = String(args.mood || '')
    const place = String(args.place || '')
    const scene = String(args.scene || '')
    const region = String(args.region || '')
    // 特殊场景由服务端判：词表只在 library.mjs 里一份，客户端不用跟着抄
    const special = args.special === undefined
      ? hasSpecialScene(args.text)
      : Boolean(args.special)

    const list = await audioFileList(gameId, 'bgm')
    const picked = list.length
      ? pickBgm(list, {
          place,
          scene,
          region,
          moment: momentOf(args.clock),
          group: bgmGroupOf(mood),
          special,
        }, { exclude: String(args.exclude || '') })
      : null

    // 环境音：另一条轨，只跟地点走。挑不到就 null —— 街上放酒馆的嘈杂比没有更错。
    const envList = await audioFileList(gameId, 'env')
    const envPicked = envList.length
      ? pickEnv(envList, { place, scene, region, moment: momentOf(args.clock) }, { exclude: String(args.envExclude || '') })
      : null

    const groups = {}
    const places = {}
    for (const item of list) {
      if (item.group) groups[item.group] = (groups[item.group] || 0) + 1
      if (item.place) places[item.place] = (places[item.place] || 0) + 1
    }
    const want = bgmGroupOf(mood)
    return {
      // file 是相对 assets 的路径，客户端直接交给 assetUrl()
      file: picked ? picked.item.rel : null,
      title: picked ? picked.item.base : '',
      how: picked ? picked.how : 'none',
      mood,
      group: want,
      groupLabel: BGM_LABEL[want] || '',
      place: picked ? picked.item.place : '',
      special,
      total: list.length,
      groups,
      places,
      // 这一层最省事的命名，界面上「按它命名」直接用
      wantName: [place, BGM_LABEL[want] || ''].filter(Boolean).join('_'),
      missing: list.length === 0,
      // 环境音第二条轨
      env: envPicked ? envPicked.item.rel : null,
      envTitle: envPicked ? envPicked.item.base : '',
      envHow: envPicked ? envPicked.how : 'none',
      envPlace: envPicked ? envPicked.item.place : '',
      envTotal: envList.length,
    }
  })

  /**
   * 音效：CG 弹出来那一刻的短音，按当时的情绪组挑。
   * 单独一个接口而不是塞进 /bgm，是因为它只在出图时用得上，
   * 而且必须用「那一刻」的组 —— 一层里翻页翻到后半段，主导情绪可能已经变了。
   */
  handle(`${name}/sfx`, async (args = {}) => {
    const gameId = String(args.gameId || '') || lastGameId
    const group = bgmGroupOf(String(args.mood || '')) || String(args.group || '')
    const list = await audioFileList(gameId, 'sfx')
    const picked = list.length ? pickSfx(list, { group }) : null
    return {
      file: picked ? picked.item.rel : null,
      title: picked ? picked.item.base : '',
      how: picked ? picked.how : 'none',
      group,
      groupLabel: BGM_LABEL[group] || '',
      total: list.length,
    }
  })

  /**
   * 动作名的同义词表。
   *
   * 模型不知道我们库里叫「玻璃破碎」，它照着正文只会写「摔碎杯子」「把杯子砸了」。
   * 这里把常见说法折回库里用过的词，命中率从「碰巧」变成「基本能中」。
   *
   * 只在**原词一个都没对上**时才查这张表 —— 原词能中就绝不走这里，
   * 所以表写歪了最多是「没帮上忙」，不会把已经对的那条顶掉。
   */
  const SFX_KIND_ALIAS = {
    玻璃破碎: ['摔碎', '打碎', '砸碎', '碎裂', '摔杯', '碎掉', '砸了', '砸', '摔了杯子', '碎了一地', '破碎', '酒瓶碎', '玻璃碎'],
    瓷器碎裂: ['碗碎', '盘子碎', '茶杯碎', '瓷器碎', '瓷杯'],
    开门: ['推门', '推开门', '门开', '拉门', '开门声', '门被推开'],
    关门: ['摔门', '甩门', '门关', '关门声', '拉上门'],
    木板吱呀: ['吱呀', '吱嘎', '木门响', '地板响'],
    脚步: ['走路', '脚步声', '步伐', '奔', '跑动', '走过来', '逼近', '踏上'],
    翻书: ['翻页', '书页', '掀页', '翻了一页'],
    合书: ['合上', '把书合'],
    开书: ['翻开', '摊开'],
    拔刀: ['出鞘', '拔剑', '抽刀', '抽剑', '拔匕首', '亮出刀'],
    挥刀: ['挥剑', '劈', '斩', '挥砍', '挥'],
    砍击: ['砍柴', '剁', '劈柴', '砍'],
    金属重击: ['重击', '铁锤', '锤'],
    金属轻碰: ['碰杯', '杯碰', '轻碰'],
    金属碰撞: ['金属', '铁器', '锅', '铁盆', '撞在一起'],
    拳击: ['耳光', '巴掌', '一拳', '挥拳', '揍', '扇了'],
    闷响: ['倒地', '摔倒', '撞倒', '闷声', '扑倒'],
    木头撞击: ['木头', '撞上', '木箱'],
    木板: ['木板', '地板'],
    钟声: ['钟响', '敲钟', '钟楼', '钟鸣', '大钟'],
    金币: ['付钱', '铜板', '银币', '硬币', '数钱', '掏钱', '打赏', '金币声'],
    钱袋: ['钱包', '布袋', '皮袋', '钱袋'],
    衣物摩擦: ['衣料', '布料', '衣服蹭', '脱衣', '解衣', '床单'],
    腰带: ['系腰带', '皮扣', '解带', '扣子', '束腰'],
    镐击: ['挖', '挖掘', '凿', '铲'],
    铁罐: ['罐子', '铁罐'],
    轻响: ['轻响', '细响', '碰了一下'],
  }

  /** 一个动作名 → 先试库里的正规叫法，再试它命中的那些原词 */
  function sfxKindWords(kind) {
    const out = []
    for (const [canon, words] of Object.entries(SFX_KIND_ALIAS)) {
      const hit = (words || []).filter(word => kind.includes(normSceneKey(word)))
      if (!hit.length) continue
      out.push(normSceneKey(canon))
      for (const word of hit) out.push(normSceneKey(word))
    }
    return [...new Set(out)]
  }

  /**
   * 音效按「动作名」优先挑，挑不到再按情绪组退。
   *
   * 库里叫「玻璃破碎.mp3」的，就该在真的摔碎东西那一下响；
   * 按情绪组退（love/tense…）是为了没准备事件音时也有个声，而不是静音。
   */
  function pickSfxFor(list, want = {}) {
    const kind = normSceneKey(want.kind)
    if (kind) {
      const hits = []
      for (const item of Array.isArray(list) ? list : []) {
        const own = normSceneKey(item && (item.place || item.base))
        // 太短的（一个字）容易误命中：「雨」会撞上「雨天」「雷雨」以外的任何词
        if (!own || own.length < 2) continue
        if (own.includes(kind) || kind.includes(own)) hits.push(item)
      }
      if (hits.length) {
        const chosen = hits[Math.floor(Math.random() * hits.length)]
        return { item: chosen, how: '动作名', score: 7000 }
      }
      // 原词一个都没对上，再拿同义词试一遍：「摔碎杯子」找不到文件，但「玻璃破碎」有
      for (const word of sfxKindWords(kind)) {
        const near = []
        for (const item of Array.isArray(list) ? list : []) {
          const own = normSceneKey(item && (item.place || item.base))
          if (!own || own.length < 2) continue
          if (own.includes(word) || word.includes(own)) near.push(item)
        }
        if (near.length) {
          const chosen = near[Math.floor(Math.random() * near.length)]
          return { item: chosen, how: `动作名·${word}`, score: 6800 }
        }
      }
    }
    return pickSfx(list, { group: bgmGroupOf(want.group) || String(want.group || '') })
  }

  /**
   * 模型这次的原始参数，留着给面板对照。
   *
   * 只封顶不剪字段：看着乱总比看着空好。整块超过 4KB 说明模型把正文抄进来了，
   * 那就退成一段文本存，免得一局几百层把文件撑到几十兆。
   */
  function trimRaw(value, limit = 4000) {
    if (!value || typeof value !== 'object') return null
    try {
      const text = JSON.stringify(value)
      if (!text) return null
      if (text.length <= limit) return value
      return { truncated: text.slice(0, limit) }
    } catch {
      return null
    }
  }

  /**
   * 这一层的配乐计划：模型说了什么 + 本地挑到了哪首。
   *
   * 契约：has=false 表示「没有计划，客户端走原来那套」；
   *      has=true 但某个数组是空的，是**明确的意思**（这一层不放环境音 / 没音效），
   *      客户端不要拿老的算法去填。
   */
  async function audioPlanOf(args = {}) {
    const gameId = String(args.gameId || '') || lastGameId
    let turn = Number(args.turn) || 0
    if (!turn) turn = await latestTurn(gameId)
    const askedTurn = turn
    const base = {
      has: false, source: 'none', turn, askedTurn, latest: 0, stale: false,
      bgm: [], env: [], sfx: [], scene: [], diag: '', raw: null,
    }
    const musicOn = await musicPlanOn()
    // 手动指定（2.57.0）：这一层放哪首可以人直接定。不依赖模型开关 ——
    // 把模型关了、逐层手挑也是正当用法；所以「关着但有指定」照样有结果。
    const pick = gameId && askedTurn ? await readMusicPick(gameId, askedTurn).catch(() => null) : null
    if (!musicOn && !pick) {
      // off:true 让正文那边别再每 3 秒问 5 分钟 —— 关着就是关着，直接走老算法
      return { ...base, off: true, diag: '模型配乐已关（在配乐页打开了「模型配乐」，或在配置文件里开了模型配乐）' }
    }
    if (!gameId || !turn) return { ...base, diag: '没有局号或层号' }
    let plan = await readTurnMusic(gameId, turn)
    // 这一层有计划的常见情况不该多读一次盘：正文那边每层都在轮这个接口
    let latest = plan ? turn : 0
    // 面板要的是「模型最近一次到底交了什么」。模型在平稳楼层可以不调用工具，
    // 那时候这一层是空的 —— 但人不该因此看不到东西，所以回退到最近一次真交过的层。
    // 只在 args.latest（面板）时回退：正文那条路回退就会拿旧计划重播。
    // 这一层手动指定过就只认本层：指定是「这一层放这首」，回退到别层会让指定失效。
    let stale = false
    if (!plan && !pick) {
      latest = await latestPlanTurn(gameId).catch(() => 0)
      if (args.latest && latest && latest !== turn) {
        const older = await readTurnMusic(gameId, latest)
        if (older) {
          plan = older
          turn = latest
          stale = true
        }
      }
    }
    if (!plan && !pick) {
      return {
        ...base,
        latest,
        diag: latest
          ? `这一层没有音乐计划（模型判断不用换）；最近一次是第 ${latest} 层`
          : '这一层没有音乐计划',
      }
    }
    const head = { turn, askedTurn, latest, stale }
    // 模型调了工具，但每个字段都不合格（情绪组拼错、没写地点）：这跟「没调」不是一回事，
    // 面板要能分辨 —— 前者是提示词 / 模型的问题，后者是它判断不需要换曲。
    if (plan && plan.accepted === false && !pick) {
      return {
        ...base,
        ...head,
        source: 'model-empty',
        raw: plan.raw || null,
        diag: (stale ? `第 ${askedTurn} 层没交，下面是第 ${turn} 层：` : '')
          + '模型给了配乐计划，但内容不合格（情绪组要六选一、地点不能空）',
      }
    }
    // accepted===false 的计划里没有可用字段：配乐那边交给手动指定、其余当没有
    const modelPlan = plan && plan.accepted !== false ? plan : null

    const [bgmList, envList, sfxList] = await Promise.all([
      audioFileList(gameId, 'bgm').catch(() => []),
      audioFileList(gameId, 'env').catch(() => []),
      audioFileList(gameId, 'sfx').catch(() => []),
    ])
    // 手动指定的那首先在曲库里对一遍：库里没有（删了 / 改名了）就忽略它，
    // 不能拿一个不存在的路径让前端空放。
    let pickItem = null
    let pickMiss = ''
    if (pick) {
      pickItem = bgmList.find(item => item.rel === pick.file) || null
      if (!pickItem) pickMiss = `手动指定的「${pick.file}」不在曲库里，已忽略`
    }
    if (!modelPlan && !pickItem) {
      const why = plan && plan.accepted === false
        ? '模型给了配乐计划，但内容不合格（情绪组要六选一、地点不能空）'
        : '这一层没有音乐计划'
      return {
        ...base, ...head,
        source: plan && plan.accepted === false ? 'model-empty' : 'none',
        raw: (plan && plan.raw) || null,
        diag: [why, pickMiss].filter(Boolean).join('；'),
      }
    }
    // 上一首：keep 时客户端希望「真的别换」，那就把它原样还回去
    const prev = String(args.prev || '')
    const themeWanted = modelPlan && modelPlan.bgm ? String(modelPlan.bgm.theme || '') : ''
    const adult = Boolean(modelPlan && modelPlan.bgm && modelPlan.bgm.adult)
    const place0 = modelPlan && modelPlan.bgm ? String(modelPlan.bgm.place || '') : ''
    const mood0 = modelPlan && modelPlan.bgm ? bgmGroupOf(modelPlan.bgm.mood) : ''

    const wantOf = (place, mood) => {
      const group = (mood ? bgmGroupOf(mood) : '') || mood0
      return {
        place: place || place0,
        scene: '',
        region: '',
        group,
        // 成人档只给「亲密」那一拍（没写情绪时也照给）。
        // 事后那条模型会写 calm —— 那一条要落回平静曲，否则一整段床戏从头到尾同一首，
        // bgm.changes 等于白给。
        special: adult && (!group || group === 'love'),
        theme: themeWanted,
      }
    }
    // 同一条链上尽量别连着两拍同一首：换了拍子还是同一首歌，听起来像没换
    let lastFile = ''
    const bgmRow = (at, place, mood) => {
      const want = wantOf(place, mood)
      const picked = bgmList.length ? pickBgm(bgmList, want, { exclude: lastFile }) : null
      if (picked) lastFile = picked.item.rel
      return {
        at: at || '',
        file: picked ? picked.item.rel : null,
        title: picked ? picked.item.base : '',
        how: picked ? picked.how : 'none',
        mood: want.group,
        group: want.group,
        groupLabel: BGM_LABEL[want.group] || '',
        place: picked ? picked.item.place : '',
        theme: picked ? String(picked.item.theme || '') : '',
        adult: picked ? Boolean(picked.item.adult) : false,
        total: bgmList.length,
      }
    }

    const bgm = []
    if (pickItem) {
      // 人手指定的这一层只放这一首：模型写的转折也不插进来（它不懂用户为什么点这首）。
      bgm.push({
        at: '', file: pickItem.rel, title: pickItem.base, how: '手动指定', manual: true,
        mood: pickItem.mood || '', group: pickItem.group || '',
        groupLabel: BGM_LABEL[pickItem.group] || '',
        place: pickItem.place || '', theme: String(pickItem.theme || ''),
        adult: Boolean(pickItem.adult), total: bgmList.length,
      })
    } else if (modelPlan && modelPlan.bgm) {
      const keepItem = modelPlan.bgm.keep && prev ? bgmList.find(item => item.rel === prev) : null
      if (keepItem) {
        bgm.push({
          at: '', file: keepItem.rel, title: keepItem.base, how: '延续上一层',
          mood: mood0, group: mood0, groupLabel: BGM_LABEL[mood0] || '',
          place: keepItem.place, theme: String(keepItem.theme || ''), total: bgmList.length, keep: true,
        })
      } else {
        bgm.push(bgmRow('', place0, ''))
      }
      for (const change of modelPlan.bgm.changes || []) bgm.push(bgmRow(change.at, place0, change.mood))
    }

    const env = []
    if (modelPlan && modelPlan.env) {
      const picked = envList.length
        ? pickEnv(envList, { place: modelPlan.env.place, scene: '', region: '', moment: momentOf(args.clock) })
        : null
      env.push({
        at: '',
        file: picked ? picked.item.rel : null,
        title: picked ? picked.item.base : '',
        how: picked ? picked.how : 'none',
        place: picked ? picked.item.place : '',
        total: envList.length,
      })
    }

    const sfx = []
    for (const item of (modelPlan && modelPlan.sfx) || []) {
      const picked = pickSfxFor(sfxList, { kind: item.kind, group: mood0 })
      if (!picked || !picked.item) continue
      sfx.push({
        at: item.at,
        kind: item.kind,
        file: picked.item.rel,
        title: picked.item.base,
        how: picked.how,
      })
    }

    // 换场点：模型只说「换到哪」，挑图在这一侧做 —— 它不该知道库里有哪张图。
    //
    // 层首要单独补一张。变量里记的是**这一层结算之后**的地点，一层里从酒馆走到街上时，
    // 直接用变量就会让开头那张图变成街景（提前剧透）。所以模型没写层首、而上一层的
    // 地点又和这一层不同，就按上一层的变量补一条 at 为空的行，客户端会把它落在第 0 拍。
    let scene = []
    if (modelPlan && (modelPlan.scene || []).length) {
      const vars = await varsOf(gameId, turn).catch(() => null)
      const layerPlace = textOf(vars && vars.place)
      const layerMoment = momentOf(textOf(vars && vars.clock))
      const rows = (modelPlan.scene || []).map(item => ({ at: item.at, place: item.place, moment: item.moment }))
      if (!rows.some(row => !row.at) && turn > 1) {
        const before = await varsOf(gameId, turn - 1).catch(() => null)
        const beforePlace = textOf(before && before.place)
        if (beforePlace && beforePlace !== layerPlace) {
          rows.unshift({
            at: '',
            place: beforePlace,
            moment: momentOf(textOf(before && before.clock)),
            auto: true,
          })
        }
      }
      for (const row of rows.slice(0, MAX_SCENE)) {
        const place = row.place || layerPlace
        // 只说了时段（天黑了）没说地点：按这一层的地点找，一样能命中「酒馆_夜晚」
        const moment = row.moment || layerMoment
        const picked = place || moment
          ? await pickSceneFile({ place, scene: '', region: '', moment, gameId }).catch(() => null)
          : null
        scene.push({
          at: row.at || '',
          start: !row.at,
          auto: Boolean(row.auto),
          place,
          moment,
          bg: picked ? picked.rel : null,
          file: picked ? picked.file : '',
          how: picked ? picked.how : 'none',
          on: picked ? picked.on : '',
          want: sceneFileName({ place, moment }),
        })
      }
    }

    const emptyBgm = bgm.filter(row => !row.file && !row.keep).length
    const sceneMiss = scene.filter(row => !row.bg).length
    const diag = [
      stale ? `第 ${askedTurn} 层没交，下面是第 ${turn} 层那一次` : '',
      pickMiss,
      pickItem ? `bgm 手动指定（${pickItem.base}）`
        : (modelPlan && modelPlan.bgm ? `bgm ${modelPlan.bgm.mood || '未指定'}${modelPlan.bgm.adult ? '（成人）' : ''}${modelPlan.bgm.theme ? '／主题 ' + modelPlan.bgm.theme : ''}` : 'bgm 未给'),
      emptyBgm ? `有 ${emptyBgm} 段没挑到曲子` : '',
      modelPlan && modelPlan.env ? (env[0] && env[0].file ? '环境音已配' : '环境音没挑到') : '',
      scene.length ? `换场 ${scene.filter(row => !row.start).length} 处` : '',
      sceneMiss ? `有 ${sceneMiss} 处换场没挑到图` : '',
    ].filter(Boolean).join(' · ')

    const result = {
      ...head, has: true, source: pickItem ? 'manual' : 'model', turn, bgm, env, sfx, scene, diag,
      savedAt: (modelPlan && modelPlan.savedAt) || 0,
      raw: (modelPlan && modelPlan.raw) || null,
      accepted: true,
    }
    return result
  }

  handle(`${name}/audio-plan`, async (args = {}) => {
    const result = await audioPlanOf(args)
    if (!args.debug) return result
    // 面板（debug）才要这一段：哪怕这一层没有计划，也要能看见「这次发给模型的是什么」。
    // 「没计划」最常见的原因是提示词没让模型动，看不到那句话就查不下去。
    // 正文侧的轮询不带 debug —— 那 3KB 每次重试都重算一遍曲库摘要，纯属白等。
    const gameId = String(args.gameId || '') || lastGameId
    const brief = await audioBrief(gameId).catch(() => '')
    return {
      ...result,
      musicOn: await musicPlanOn(),
      brief,
      section: await buildMusicSection(brief),
    }
  })

  /**
   * 配乐设置（2.57.0）：模型配乐开关 + 指定某一层放哪首。
   *
   * args: { gameId, turn, on?: boolean, file?: string }
   *   · on 传了 → 存开关（data/vn-music.json 的 on），立刻刷缓存，不用重启
   *   · file 传了 → 指定这一层（空串 = 取消指定），file 得是曲库里真有的那首
   * 回的是「现在实际是什么」，不是「你传了什么」——跟 outfit-set 同理。
   */
  handle(`${name}/music-set`, async (args = {}) => {
    if (args.on !== undefined) {
      const on = await setMusicOn(args.on === true)
      musicOnCache = { at: Date.now(), on }
    }
    const out = { ok: true, on: await musicPlanOn() }
    if (args.file !== undefined) {
      const gameId = String(args.gameId || '') || lastGameId
      let turn = Number(args.turn) || 0
      if (!turn && gameId) turn = await latestTurn(gameId)
      if (!gameId || !turn) return { ...out, ok: false, error: '没有局号或层号，指定不了' }
      const want = String(args.file || '').trim()
      if (want) {
        const list = await audioFileList(gameId, 'bgm').catch(() => [])
        if (!list.some(item => item.rel === want)) {
          return { ...out, ok: false, error: '曲库里没有这首：' + want }
        }
      }
      const file = await setMusicPick(gameId, turn, want)
      out.turn = turn
      out.file = file
      // 这一层正在正文里显示：推一下让前端立刻重问 /audio-plan，不用等下一轮
      await pushTurnFeed(gameId, turn, 'audio').catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:1383）：', __err) })
    }
    return out
  })

  /** 配乐页用的选曲清单 + 这一层现在的指定（一次拿全，省得前端拼两个接口） */
  handle(`${name}/music-choices`, async (args = {}) => {
    const gameId = String(args.gameId || '') || lastGameId
    let turn = Number(args.turn) || 0
    if (!turn && gameId) turn = await latestTurn(gameId)
    const pick = gameId && turn ? await readMusicPick(gameId, turn).catch(() => null) : null
    let bgm = []
    try {
      const list = await audioFileList(gameId, 'bgm')
      bgm = list.map(item => ({
        file: item.rel,
        title: item.base,
        from: item.from || '',
        group: item.group || '',
        groupLabel: BGM_LABEL[item.group] || '',
        place: item.place || '',
        theme: String(item.theme || ''),
        adult: Boolean(item.adult),
      }))
    } catch { bgm = [] }
    const pickFile = pick && bgm.some(item => item.file === pick.file) ? pick.file : ''
    return {
      ok: true,
      gameId,
      turn,
      on: await musicPlanOn(),
      pick: pickFile,
      pickMissing: Boolean(pick && !pickFile),
      bgm,
    }
  })

  /**
   * 这一层的着装计划。
   *
   * 跟 audio-plan 一样给 `has / source / diag`：排查时首先要分清
   * 「模型没交」和「交了但不合格」，这两种情况的修法完全不同。
   *
   * `changes` 原样下发（at 是正文片段，没定位到第几拍）—— 定位在前端做，
   * 因为只有前端手里有这一层的 `beats`（拆句结果），后端算不了。
   */
  handle(`${name}/outfit-plan`, async (args = {}) => {
    const gameId = String(args.gameId || '') || lastGameId
    let turn = Number(args.turn) || 0
    if (!turn) turn = await latestTurn(gameId)
    const askedTurn = turn
    const on = await outfitPlanOn().catch(() => false)
    const base = {
      has: false, on, source: 'none', turn, askedTurn, latest: 0, stale: false,
      changes: [], diag: '', raw: null,
    }
    if (!on) return { ...base, diag: '按正文换装没开（控制台 → 人物 → 「按正文换装」）' }
    if (!gameId || !turn) return { ...base, diag: '没有局号或层号' }
    let plan = await readTurnOutfit(gameId, turn)
    let latest = plan ? turn : 0
    let stale = false
    if (!plan) {
      latest = await latestOutfitTurn(gameId).catch(() => 0)
      // 面板要「最近一次它到底交了什么」；正文那条路不许回退，否则会拿旧计划重播
      if (args.latest && latest && latest !== turn) {
        const older = await readTurnOutfit(gameId, latest)
        if (older) { plan = older; turn = latest; stale = true }
      }
    }
    if (!plan) {
      return {
        ...base,
        latest,
        diag: latest
          ? `这一层没有着装计划（模型没交）；最近一次是第 ${latest} 层`
          : '这一层没有着装计划（模型还没交过）',
      }
    }
    const head = { turn, askedTurn, latest, stale }
    /**
     * 沿用上次穿的（2.55.11）。
     *
     * 文件里只记「变化」，所以「这一层她穿什么」= 历史累积 + 本层覆盖。
     * 少了这一步，模型交 `keep:true` 或只写换了的那一个人时，剩下的人就没行可查，
     * 前端 `outfitOf` 掉到 `outfitAuto`（按地点挑）→ 用户看到「衣服自己换回常服」。
     */
    // 2.57.1：别名归一（小明 → 王小明）。同一个人的两种写法不归一，carryOutfits /
    // mergeOutfitChanges 会当成两个人：上一层的「小明=居家」沿用时和本层「王小明=外出」
    // 并存，occ 也从 1 重新数。前端按别名表能认出来，但盘里会多出一条打架的旧行。
    const aliasesForOutfit = await aliasesOf(gameId).catch(() => ({}))
    const canonOutfitWho = (person) => resolveName(aliasesForOutfit, [], person)
    const fixOutfitRow = (row) => (row && row.person ? { ...row, person: canonOutfitWho(row.person) } : row)
    const carried = await carryOutfits(gameId, turn, canonOutfitWho).catch(() => [])
    const said = (plan.accepted === false ? [] : (Array.isArray(plan.changes) ? plan.changes : [])).map(fixOutfitRow)
    // 2.56.9：给每行标「这是第几次穿这一类」（occ），前端据此取那一套，
    // 不再让全局状态把上一层的同类行轮成另一套（详 outfit.mjs assignOutfitOcc）
    const merged = mergeOutfitChanges(carried, said)
    const changes = await attachOutfitOcc(gameId, turn, merged, canonOutfitWho).catch(() => merged)
    const keptCount = changes.filter(row => row.carried).length
    const carriedDiag = keptCount ? ` · 沿用上次 ${keptCount} 人` : ''
    if (plan.accepted === false && !changes.length) {
      return {
        ...base, ...head, source: 'model-empty', raw: plan.raw || null,
        diag: (stale ? `第 ${askedTurn} 层没交，下面是第 ${turn} 层：` : '')
          + '模型给了换装计划，但没有一条合格（人物和套名都得填）',
      }
    }
    return {
      ...base, ...head, has: changes.length > 0,
      source: plan.accepted === false ? 'model-empty' : 'model',
      changes,
      savedAt: plan.savedAt || 0,
      raw: plan.raw || null,
      diag: (stale ? `第 ${askedTurn} 层没交，下面是第 ${turn} 层：` : '')
        + (plan.accepted === false
          ? '模型给了这一层的换装，但没有一条合格（人物和套名都得填）'
          : `模型给了 ${said.length} 条`)
        + carriedDiag,
    }
  })

  /**
   * 开关 + 清空。
   *
   * 回的是「文件里现在是什么」，不是「你传了什么」—— 照入参回的话，
   * 只传清空的那次会把开关显示成关闭（跟 figure-fx 同一个理由）。
   */
  handle(`${name}/outfit-set`, async (args = {}) => {
    if (args.clear) {
      const gameId = String(args.gameId || '') || lastGameId
      if (gameId) await clearGameOutfit(gameId)
    }
    if (args.on !== undefined) {
      const on = await setOutfitPlanOn(args.on === true)
      // 立刻刷新缓存，否则点完要等 1.5 秒才生效，看着像没点上
      outfitOnCache = { at: Date.now(), on }
    }
    const out = { ok: true, on: await outfitPlanOn().catch(() => false) }
    // 只读那一次（开关面板打开时）顺带把套清单带回去 ——
    // 用户得先知道「套名要叫什么」，不然提示词里那句「照抄清单」就没有清单可抄。
    if (args.brief) {
      // 一次算、两样回：`brief` 是给模型的那份原文（排查时看），`summary` 是给人看的一行。
      // 分开算会把素材库读两遍，还可能两次之前刚好有图落进来 —— 界面和模型说的就不是一回事。
      try {
        const stats = await outfitStats(String(args.gameId || '') || lastGameId)
        out.brief = briefText(stats)
        out.summary = wearSummary(stats)
      } catch { out.brief = '' }
    }
    return out
  })

  /**
   * 提示词：看 / 改 / 存成多套 / 切换 / 删除 / 恢复默认（2.62.3）。
   *
   * 跟配乐的 `audio-prompt` 同一套做法：内置一份不能改，自己存的几套按名字列出来、
   * 选中哪套哪套生效（存进 data/tavern-visual-novel/prompts/outfit.json）。
   * 为什么给多套：换装判断里「什么场合该换」是按每张卡、每种玩法写的 ——
   * 一套写校园卡、一套写游戏世界，切着用比每次重写一整段省事。
   */
  /**
   * 控制台那块要的一整份。三个口子（读 / 存 / 恢复默认）回的东西必须一模一样，
   * 否则「保存完界面少了一块」这种问题要挨个查。
   *
   * `section` 是**真发出去的那份**（含提交顺序说明），不是再拼一次的近似值。
   */
  async function outfitPromptPayload(gameId) {
    let brief = ''
    try { brief = await outfitBrief(gameId) } catch { brief = '' }
    const state = await outfitPromptState(brief)
    const on = await outfitPlanOn().catch(() => false)
    // 关着的时候这一段**整段不发**（空串被宿主丢掉），所以这里没有「关着时模型收到的那份」。
    // 界面也不再解释这件事 —— 默认就是关着，只需要「打开后会发什么」给改规则的人对着看。
    return {
      ok: true, on, brief, ...state,
      section: await outfitSectionOn(gameId),
    }
  }

  handle(`${name}/outfit-prompt`, async (args = {}) => {
    return outfitPromptPayload(String(args.gameId || '') || lastGameId)
  })

  handle(`${name}/outfit-prompt-save`, async (args = {}) => {
    const saved = await saveOutfitPreset({ id: args.id, name: args.name, text: args.text })
    const gameId = String(args.gameId || '') || lastGameId
    const payload = await outfitPromptPayload(gameId)
    if (saved && saved.ok === false) {
      return { ...payload, ok: false, error: String(saved.error || '没存上') }
    }
    return payload
  })

  handle(`${name}/outfit-prompt-delete`, async (args = {}) => {
    await deleteOutfitPreset(args.id)
    return outfitPromptPayload(String(args.gameId || '') || lastGameId)
  })

  handle(`${name}/outfit-prompt-use`, async (args = {}) => {
    await useOutfitPreset(args.id)
    return outfitPromptPayload(String(args.gameId || '') || lastGameId)
  })

  handle(`${name}/outfit-prompt-reset`, async (args = {}) => {
    await useOutfitPreset('builtin')
    return outfitPromptPayload(String(args.gameId || '') || lastGameId)
  })

  // ---------- 提示词预设 ----------
  //
  // 这段文字是**调参**：模型多重情绪、多重地点、什么时候算换场，改一行 prompt
  // 比改一次代码快得多，而且能存几套对比着用。所以给增删改查四个口子，
  // 而不是继续写死在 index.mjs 里（那样每次调都要重启宿主）。
  handle(`${name}/audio-prompt`, async (args = {}) => {
    const gameId = String(args.gameId || '') || lastGameId
    const brief = await audioBrief(gameId).catch(() => '')
    return panelState(brief)
  })

  handle(`${name}/audio-prompt-save`, async (args = {}) => {
    const saved = await savePreset({ id: args.id, name: args.name, text: args.text })
    if (saved.ok === false) return saved
    const gameId = String(args.gameId || '') || lastGameId
    const brief = await audioBrief(gameId).catch(() => '')
    return { ...saved, preview: await panelState(brief) }
  })

  handle(`${name}/audio-prompt-delete`, async (args = {}) => {
    const result = await deletePreset(args.id)
    const gameId = String(args.gameId || '') || lastGameId
    const brief = await audioBrief(gameId).catch(() => '')
    return { ...result, preview: await panelState(brief) }
  })

  handle(`${name}/audio-prompt-use`, async (args = {}) => {
    const result = await usePreset(args.id)
    const gameId = String(args.gameId || '') || lastGameId
    const brief = await audioBrief(gameId).catch(() => '')
    return { ...result, preview: await panelState(brief) }
  })

  // ---------- 正文场景背景 ----------
  /** 把 "11:05" 归到时段；认不出返回空串，只少一层匹配，不影响其它层 */
  function momentOf(clock) {
    const matched = /^(\d{1,2})\s*[:：]\s*(\d{1,2})/.exec(String(clock || ''))
    if (!matched) return ''
    const hour = Number(matched[1])
    if (!Number.isFinite(hour) || hour < 0 || hour > 23) return ''
    if (hour <= 4) return '深夜'
    if (hour <= 7) return '清晨'
    if (hour <= 10) return '上午'
    if (hour <= 13) return '中午'
    if (hour <= 17) return '下午'
    if (hour <= 19) return '傍晚'
    return '夜晚'
  }

  /**
   * 背景目录里的图片，按优先级排好：本卡 → 通用 _shared → 老目录（平铺）。
   * 老目录放最后是为了「升级后图还在」，但它永远盖不过库里的同名文件。
   *
   * 每条带四个名字，匹配时各管一段：
   *   norm   整名归一化（含时段），比「地点_时段」用
   *   placeNorm 去掉时段后的地名归一化，比 地点/场景/区域 和模糊命中用
   *   moment 图上自己写的时段；写了就只服务那一个时段
   */
  let sceneFiles = { at: 0, list: [], key: '', stamp: -1, onlyCard: null }
  // gameId 由调用方给：正文问的是哪一局，就去哪一卡的目录找。
  // 以前这里写死用 lastGameId（结算回调记的那一局），开着两个对话时背景会去别的卡的目录找。
  async function sceneFileList(gameId) {
    const card = await cardInfoOf(gameId || lastGameId).catch(() => null)
    const cardKey = card ? card.key : ''
    const now = Date.now()
    // 2.59.0：素材只用本卡时，通用 _shared 与老目录一律不扫（缓存键带上它，切完立刻重算）
    const onlyCard = await assetsOnlyCard()
    if (now - sceneFiles.at < 3000 && sceneFiles.list.length && sceneFiles.key === cardKey && sceneFiles.stamp === assetStamp && sceneFiles.onlyCard === onlyCard) return sceneFiles.list

    const sources = []
    if (cardKey) sources.push({ from: 'card', dir: join(library.root, cardKey, KINDS.scene), rel: `${LIB_REL}/${cardKey}/${KINDS.scene}` })
    if (!onlyCard) {
      sources.push({ from: 'shared', dir: join(library.sharedDir, KINDS.scene), rel: `${LIB_REL}/_shared/${KINDS.scene}` })
      sources.push({ from: 'legacy', dir: join(HERE, SCENE_DIR), rel: SCENE_REL })
    }

    const kept = new Map() // 归一化整名 → 条目，用来去重（先来的赢）
    const list = []
    for (const source of sources) {
      let entries = []
      try { entries = await readdir(source.dir) } catch { entries = [] }
      // 别名挂在清单 `binds[<rel>].alias` 里（2.56.4）。本卡 / 通用各读各的清单；
      // 老目录没有清单，只认文件名。
      let binds = {}
      if (source.from !== 'legacy') {
        try {
          const base = source.from === 'card' ? join(library.root, cardKey) : library.sharedDir
          binds = (await library.manifestOf(base)).binds || {}
        } catch { binds = {} }
      }
      const images = entries
        .filter(entry => IMAGE_EXT.includes(extname(entry).toLowerCase()))
        .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
      for (const entry of images) {
        const base = parse(entry).name.trim()
        if (!base) continue
        const norm = normSceneKey(base)
        if (!norm) continue
        const parsed = parseSceneName(base)
        const rel = `${source.rel}/${entry}`
        const previous = kept.get(norm)
        if (previous) {
          // 同一级里同名不同扩展名：按 IMAGE_PREFER 挑一个稳定的。
          // 跨级不换 —— 本卡那张永远优先，哪怕它是 png、老目录那张是 jpg。
          if (!previous.rel.startsWith(source.rel)) continue
          const rankNew = IMAGE_PREFER.indexOf(extname(entry).toLowerCase())
          const rankOld = IMAGE_PREFER.indexOf(extname(previous.rel).toLowerCase())
          if (!(rankNew >= 0 && (rankOld < 0 || rankNew < rankOld))) continue
          previous.rel = rel
          previous.ext = extname(entry).toLowerCase()
          continue
        }
        const bind = binds[`${KINDS.scene}/${entry}`] || null
        const alias = bind && Array.isArray(bind.alias)
          ? bind.alias.map(word => String(word || '').trim()).filter(Boolean)
          : []
        const item = {
          rel,
          base,
          file: entry,
          norm,
          from: source.from,
          place: parsed.place,
          placeNorm: normSceneKey(parsed.place),
          moment: parsed.moment,
          alias,
          ext: extname(entry).toLowerCase(),
        }
        kept.set(norm, item)
        list.push(item)
      }
    }
    sceneFiles = { at: now, list, key: cardKey, stamp: assetStamp, onlyCard }
    return list
  }

  /**
   * 在一层来源里挑背景，从准到宽：
   *   ① 「地点_时段」整名（第二皇家基础学府_中午.jpg）
   *   ② 地点 / 场景 / 具体位置 / 区域 整名
   *   ③ 别名（2.56.4）：清单里给这张图挂了「它顶哪些地点词」（张家 → 小芳家.webp）。
   *      手填的总比自动猜的可信，所以排在模糊前面
   *   ④ 模糊：图名是地名的一段、包住地名、或者字按顺序都对得上（学府教室.jpg）
   *   ⑤ 默认.jpg —— 放在最后，免得一张通用默认图把本卡里刚传的图全顶掉
   *
   * 图上写了时段却不是现在这个时段 → ① 之外的轮次直接跳过：那是另一张图，不该拿来顶。
   */
  function matchSceneIn(items, want) {
    const moment = want.moment
    const same = (key) => {
      const norm = normSceneKey(key)
      if (!norm) return null
      return items.find(item => item.norm === norm) || null
    }
    if (want.place && moment) {
      for (const key of [`${want.place}_${moment}`, `${want.place}-${moment}`, `${want.place}${moment}`]) {
        const hit = same(key)
        if (hit) return { rel: hit.rel, how: '地点+时段', on: key, file: hit.file, from: hit.from }
      }
    }
    for (const key of [want.place, want.scene, want.spot, want.region]) {
      const hit = same(key)
      if (hit) return { rel: hit.rel, how: '同名', on: key, file: hit.file, from: hit.from }
    }

    // 别名：图名对不上、但清单里给它挂了「顶哪些地点词」。词更长 = 更具体
    // 2.56.9：
    //   ① 先剔掉「大地点下另一个房间」的图（sceneAliasBlocked）——「张家（餐桌）」
    //      不能因为卧室挂着「张家」就选中小明的房间
    //   ② 正向：当前字段包含别名词（具体位置 / 地点 / 场景 / 区域）
    //   ③ 正向一个都没命中才反向：别名词包含当前字段（「张家客厅」顶「张家」）
    const aliasPick = (matcher) => {
      let best = null
      for (const item of items) {
        if (item.moment && moment && item.moment !== moment) continue
        if (sceneAliasBlocked(item, want)) continue
        const got = matcher(item, want)
        if (!got) continue
        if (!best || got.score > best.score) {
          best = { ...got, rel: item.rel, file: item.file, from: item.from }
        }
      }
      return best
    }
    const aliasBest = aliasPick(sceneAliasMatch) || aliasPick(sceneAliasGuess)
    if (aliasBest) {
      return { rel: aliasBest.rel, how: '别名', on: aliasBest.on, file: aliasBest.file, from: aliasBest.from }
    }

    let best = null
    for (const item of items) {
      if (item.moment && moment && item.moment !== moment) continue
      const got = sceneMatch(item, want)
      if (!got) continue
      if (!best || got.score > best.score) best = { ...got, rel: item.rel, file: item.file, from: item.from }
    }
    if (best) return { rel: best.rel, how: best.how, on: best.on, file: best.file, from: best.from }

    for (const key of DEFAULT_SCENE_NAMES) {
      const hit = same(key)
      if (hit) return { rel: hit.rel, how: '默认兜底', on: key, file: hit.file, from: hit.from }
    }
    return null
  }

  /**
   * 这一轮该用哪张背景。
   *
   * **按来源分层**：本卡 → 通用 _shared → 老目录，上一层有得用就不看下一层。
   * 以前是把所有来源混在一起按「准不准」排，结果通用目录里的 默认.jpg 永远压住
   * 本卡里刚传的 学府教室.jpg —— 表现就是「图传上来了、画面一动不动」。
   *
   * spot = 变量里的「具体位置」（2.56.4，可空）；只有别名拿它当关键词，原名匹配不用它。
   */
  async function pickSceneFile({ place, scene, region, spot, moment, gameId }) {
    const list = await sceneFileList(gameId)
    if (!list.length) return null
    const want = { place, scene, region, spot, moment }
    for (const from of ['card', 'shared', 'legacy']) {
      const items = list.filter(item => item.from === from)
      if (!items.length) continue
      const hit = matchSceneIn(items, want)
      if (hit) return hit
    }
    return null
  }

  /** 这一轮最省事的命名：地点_时段。给界面上「按它命名」和体检建议用 */
  function sceneFileName({ place, moment }) {
    if (!place) return ''
    return moment ? `${place}_${moment}` : place
  }

  /* ---------- 背景音乐：地点 × 情绪 ---------- */

  /**
   * 音频表：本卡 → 通用 → 老目录，order 越小越优先（同分时本卡赢）。
   * 缓存跟背景一样带 assetStamp：面板里传了新曲，正文那边不用等 3 秒。
   *
   * bgm / env / sfx 三类共用这一套扫描，只是目录不同。老目录只有 BGM 有
   * （2.2 之前所有曲子都堆在 assets/bgm），环境音和音效是这一版才有的分类。
   */
  const audioCache = new Map()
  async function audioFileList(gameId, kind = 'bgm') {
    const safeKind = AUDIO_KINDS.includes(kind) ? kind : 'bgm'
    const card = await cardInfoOf(gameId || lastGameId).catch(() => null)
    const cardKey = card ? card.key : ''
    const now = Date.now()
    const onlyCard = await assetsOnlyCard()
    const cached = audioCache.get(safeKind)
    if (cached && now - cached.at < 3000 && cached.list.length && cached.key === cardKey && cached.stamp === assetStamp && cached.onlyCard === onlyCard) return cached.list

    const sources = []
    if (cardKey) sources.push({ from: 'card', order: 0, dir: join(library.root, cardKey, KINDS[safeKind]), rel: `${LIB_REL}/${cardKey}/${KINDS[safeKind]}` })
    if (!onlyCard) {
      sources.push({ from: 'shared', order: 1, dir: join(library.sharedDir, KINDS[safeKind]), rel: `${LIB_REL}/_shared/${KINDS[safeKind]}` })
      if (safeKind === 'bgm') sources.push({ from: 'legacy', order: 2, dir: join(HERE, BGM_DIR), rel: BGM_REL })
    }

    const kept = new Map()
    const list = []
    for (const source of sources) {
      let entries = []
      try { entries = await readdir(source.dir) } catch { entries = [] }
      const audios = entries
        .filter(entry => AUDIO_EXT.includes(extname(entry).toLowerCase()))
        .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
      for (const entry of audios) {
        const base = parse(entry).name.trim()
        if (!base) continue
        const parsed = parseBgmName(base)
        const placeNorm = normSceneKey(parsed.place)
        // 同一层里「酒馆_开心1.mp3 / .ogg」当同一首，只留一个。
        // 主题曲那几个字段一起进键：主题_小艾 和 小艾_主题 是同一个人，不该各留一份。
        // adult 必须进键 —— 否则 主题_小艾 会和它的成人版 主题_小艾_成人 撞成同一条，成人版被吃掉
        const key = `${placeNorm}|${parsed.group}|${parsed.variant}|${normSceneKey(parsed.theme)}|${parsed.adult ? 1 : 0}`
        if (kept.has(key)) continue
        const item = {
          rel: `${source.rel}/${entry}`,
          file: entry,
          base,
          from: source.from,
          order: source.order,
          place: parsed.place,
          placeNorm,
          mood: parsed.mood,
          group: parsed.group,
          theme: parsed.theme || '',
          adult: Boolean(parsed.adult),
          variant: parsed.variant,
        }
        kept.set(key, item)
        list.push(item)
      }
    }
    audioCache.set(safeKind, { at: now, list, key: cardKey, stamp: assetStamp, onlyCard })
    return list
  }

  /**
   * 这一局走到第几层了。
   * 侧栏开的面板拿不到 turn（宿主只给 gameId），所以没明说层数时自己去问。
   */
  async function latestTurn(gameId) {
    if (!gameId || typeof ctx.tavern.getTurnState !== 'function') return 0
    try {
      const state = await ctx.tavern.getTurnState({ gameId })
      return Number(state && state.turn) || 0
    } catch {
      return 0
    }
  }

  /** 读某一轮结算后的变量；读不到返回 null */
  async function statOf(gameId, turn) {
    if (!gameId || !turn) return null
    if (typeof ctx.tavern.getTurn !== 'function') return null
    try {
      const record = await ctx.tavern.getTurn({ gameId, turn })
      return record?.variables?.stat_data || null
    } catch {
      return null
    }
  }

  /**
   * 每个变量路径**最后一次**被 mvu 写进哪一层（`{ '好感.小红': 3 }`）。
   *
   * 为什么要问这个：很多卡把同一个数抄两份 —— 有的剧本卡既有 `NPC.小红.好感度 = 10/25`
   * （人物卡里的副本），又有 `好感.小红 = 12/25`（汇总表）。模型结算时只改其中一份，
   * 回执里写得明明白白 `set /stat_data/好感/小红: 11/25 → 12/25`，另一份一个字没动。
   * HUD 以前按「词更正」挑，挑中的永远是那份不动的副本，屏幕上就成了「变量都 12 了，
   * 左边还写着 10」。现在拿回执当判据（不是猜「哪份更大」），谁新就显示谁。
   *
   * 为什么要往前看几层：好感不是每层都变。第 4 层只改了两个「状态」字段，
   * 只看本层回执的话会以为「两份都没写」，又退回旧的挑法。所以往回看 `TOUCH_LOOKBACK`
   * 层，每层结果单独缓存；同一个局的历史再攒进 `touchedMemo`，翻得越久越准。
   */
  const TOUCH_LOOKBACK = 3
  const touchedOnce = new Map()
  const touchedMemo = new Map()

  /**
   * 把变量树摊平成 `路径 → 值串`。只用来比「这一层哪些路径动了」，不用于显示。
   *
   * 路径的写法必须和 `buildHud` 里 `collect()` 产出的 `leaf.path` 一致（都不带 `stat_data.`
   * 前缀）—— 两处不一致的话，`touched` 就永远匹配不上任何一行，等于没传。
   */
  function flattenVars(node, prefix = '', out = new Map()) {
    if (Array.isArray(node)) {
      if (!node.length) { out.set(prefix, '[]'); return out }
      node.forEach((item, at) => flattenVars(item, prefix ? prefix + '.' + at : String(at), out))
      return out
    }
    if (node && typeof node === 'object') {
      const keys = Object.keys(node)
      if (!keys.length) { out.set(prefix, '{}'); return out }
      for (const k of keys) flattenVars(node[k], prefix ? prefix + '.' + k : k, out)
      return out
    }
    out.set(prefix, JSON.stringify(node))
    return out
  }

  /**
   * 拿不到回执时的替代判据：**相邻两层的变量，值变了的路径就是这一层写过的**。
   *
   * 为什么需要这条兜底（2.55.15）：宿主的 `getTurn()` 返回
   * `{ gameId, turn, textVersion, text, rawText, card, variables }` —— 里面**没有 `mvu`**。
   * 插件原来读 `record.mvu.receipt.changes`，在真机上永远是 `undefined`，于是 `touched`
   * 恒为空、HUD 退回「按词更正挑」，屏幕上就是「变量都 12 了，左边还是 10」。
   * 以前只在假宿主里喂过 `mvu`，所以测试一直是绿的 —— 传感器在，线没接。
   *
   * 回执能分辨「写了但值没变」，对比分不出来。那种情况显示哪一份都一样，不影响挑选。
   */
  /**
   * 对比专用的变量快照，带 3 秒缓存。
   *
   * 为什么单独一份、不给 `statOf` 本身加缓存：`/scene` 主路径也走 `statOf`，
   * 那份必须读到最新结算，不能在「刚出这一层」时骗人。而对比只是在挑「哪份好感更新」，
   * 3 秒内同一层读两次结果不会变 —— 一次 `/scene` 里要对比好几层，不缓存就是重复读盘。
   */
  const diffStatOnce = new Map()
  async function statForDiff(gameId, turn) {
    const key = String(gameId) + ':' + turn
    const hit = diffStatOnce.get(key)
    if (hit && Date.now() - hit.at < 3000) return hit.value
    const value = await statOf(gameId, turn)
    diffStatOnce.set(key, { at: Date.now(), value })
    if (diffStatOnce.size > 200) diffStatOnce.clear()
    return value
  }

  async function touchedByDiff(gameId, turn) {
    if (Number(turn) <= 1) return []
    const [now, before] = await Promise.all([
      statForDiff(gameId, turn),
      statForDiff(gameId, Number(turn) - 1),
    ])
    if (!now || !before) return []
    const a = flattenVars(before)
    const b = flattenVars(now)
    const out = []
    for (const [path, val] of b) if (a.get(path) !== val) out.push(path)
    for (const path of a.keys()) if (!b.has(path)) out.push(path)
    return out
  }

  async function touchedPathsOfOne(gameId, turn) {
    const key = String(gameId) + ':' + turn
    const hit = touchedOnce.get(key)
    if (hit && Date.now() - hit.at < 5000) return hit.value
    let value = []
    try {
      const record = await ctx.tavern.getTurn({ gameId, turn })
      const mvu = record && record.mvu ? record.mvu : null
      // ① 结算完成了：`receipt.changes`；② 还在落盘：`delivery.pendingSubmission.operations`。
      // 两种都认，否则「刚出一层就翻页」那一刻拿不到判据。
      const changes = (mvu && mvu.receipt && Array.isArray(mvu.receipt.changes) ? mvu.receipt.changes : [])
        .concat(mvu && mvu.delivery && mvu.delivery.pendingSubmission
          && Array.isArray(mvu.delivery.pendingSubmission.operations) ? mvu.delivery.pendingSubmission.operations : [])
      value = Array.from(new Set(changes.map((one) => {
        const path = String((one && (one.path || one.p)) || '').trim()
        // 回执里是 JSON Pointer（`/stat_data/好感/小红`），这里换成变量树里的写法
        return path.replace(/^\/?stat_data\//, '').replace(/^\/+/, '').split('/').filter(Boolean).join('.')
      }).filter(Boolean)))
      // 宿主没给回执（当前就是这样）→ 退回「比相邻两层」
      if (!value.length) value = await touchedByDiff(gameId, turn)
    } catch {
      // 直读那一轮失败也再试一次对比：两条路读的是同一个接口，但对比多走一层兜底，
      // 别因为一次偶发失败就把「谁新」判丢了（丢了会静默退回显示旧副本）。
      value = await touchedByDiff(gameId, turn).catch(() => [])
    }
    touchedOnce.set(key, { at: Date.now(), value })
    if (touchedOnce.size > 300) touchedOnce.clear()
    return value
  }

  async function touchedOf(gameId, turn) {
    const key = String(gameId || '')
    if (!key || !turn) return {}
    if (typeof ctx.tavern.getTurn !== 'function') return {}
    const memo = touchedMemo.get(key) || new Map()
    const from = Math.max(1, Number(turn) - TOUCH_LOOKBACK)
    for (let layer = from; layer <= Number(turn); layer += 1) {
      const paths = await touchedPathsOfOne(key, layer).catch(() => [])
      for (const path of paths) {
        if ((memo.get(path) || 0) < layer) memo.set(path, layer)
      }
    }
    touchedMemo.set(key, memo)
    return Object.fromEntries(memo)
  }

  /**
   * 这张卡手填的别名表（`manifest.aliases`）。
   *
   * 只解决自动规则解决不了的写法：换语言（Amy）、缩写（小艾·V）、昵称（小雨）。
   * 「小艾 / 小艾·示例」那种带间隔号的，`aliases.mjs` 里的规则本来就能认，
   * 所以这张表默认是空的 —— 只有用户真的动手填过才有内容。
   */
  const aliasTables = new Map()
  const ALIAS_TTL_MS = 4000

  async function aliasesOf(gameId) {
    const base = await varsBaseOf(gameId)
    if (!base) return {}
    const cached = aliasTables.get(base)
    if (cached && Date.now() - cached.at < ALIAS_TTL_MS) return cached.value
    let value = {}
    try {
      const manifest = await library.manifestOf(base)
      value = normalizeAliasTable(manifest.aliases)
    } catch { value = {} }
    aliasTables.set(base, { at: Date.now(), value })
    return value
  }

  function forgetAliases(base) {
    if (base) aliasTables.delete(base)
  }

  /**
   * 这一局里出现过的所有名字：立绘名 + 变量里的 NPC 名 + 角色素材名 + 主角名。
   * 面板「人物」页拿它跟别名表对，算出「还有哪些名字没归到任何人」。
   */
  async function namePoolOf(gameId, npc) {
    const pool = []
    // 被排除的旁白/叙述者：只用来在面板上说一句「为什么这里没有它」，不参与认人
    const ghosts = []
    const push = (name) => {
      const value = String(name || '').trim()
      if (!value) return
      // 「旁白」「系统提示」「叙述者」：配音里可能有音色，但没有实体。
      // 放进池子会被当成一个角色去配图、占立绘位，也在人物页里跟 NPC 并列。
      if (isGhostName(value)) {
        if (!ghosts.some(item => item.toLowerCase() === value.toLowerCase())) ghosts.push(value)
        return
      }
      // 「你 / 我 / 玩家」指的是主角本人，主角不参与 NPC 的别名合并
      if (isPlayerWord(value)) return
      if (!pool.some(item => item.toLowerCase() === value.toLowerCase())) pool.push(value)
    }
    try {
      const figures = await figureMap(gameId)
      for (const slot of figures.values()) {
        // 只认「这张卡自己的」立绘（本卡目录 + 通用库）。老目录那份是所有卡共用的，
        // 把它算成「这一局有这个人」，就会出现阿强这局列出阿明卡七个 NPC 的事。
        if (slot && slot.own === false) continue
        push(slot && slot.name)
      }
    } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:2102）：', __err) }
    for (const who of Object.keys(npc && typeof npc === 'object' ? npc : {})) {
      if (who && who !== '$meta') push(who)
    }
    try {
      // 角色素材里也可能有名字（配音用的那份），一并算进来：
      // 用户看到的「有哪些人」应该是这三处并起来的，漏一处他就找不到要合并的那个名字。
      if (typeof ctx.tavern.getCastAssets === 'function') {
        const cast = await ctx.tavern.getCastAssets({ gameId: gameId || lastGameId }).catch(() => null)
        for (const item of (cast && Array.isArray(cast.characters) ? cast.characters : [])) {
          push(item && item.name)
          for (const alias of (item && Array.isArray(item.aliases) ? item.aliases : [])) push(alias)
        }
      }
    } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:2116）：', __err) }
    // 主角不进这个池：他不是「可能被写成两个名字的 NPC」。
    // 名字仍由 `/scene` 单独下发，舞台照常认得出他。
    return { pool, ghosts }
  }

  /* ---------- 性别从哪来（2.41.0） ----------
   *
   * 为什么要有这一节：2.40 及以前，性别只有一个来源 —— 变量里的 NPC 容器
   * （`NPC.王小明.性别 = 女`）。可很多卡根本不这么存：
   * 有的剧本卡是 `在场: ["小红","小刚",…]` 一串名字 + `好感.{人名}`，一个人一个字段都没有。
   * 于是整张表的性别是空的，舞台上每个没立绘的人都按「不知道性别」发图 ——
   * 从「路人/通用」那 5 张里抽，而不是「路人/女」那 40 张。
   * 王小明卡里明明写着「小芳的大女儿」，却和男路人一个待遇。
   *
   * 现在的顺序（前面的赢）：
   *   ① 用户手填（`gender-set` → manifest.genders，按卡存）—— 他亲自点的，最可信
   *   ② 变量里的字段（卡作者写死的）
   *   ③ 立绘所在档（`立绘/男` / `立绘/女`，2.56.6 起，下面对 `figureGendersOf`）——
   *      素材库本来就把立绘按 男 / 女 / 通用 分档放，摆在哪一档就是用户给这个人定的性别。
   *      卡里的人物介绍常写「她的父亲、溺爱女儿、说到妻子」这种亲戚词，单按词数会把男的判成女
   *      （老陈就是这样被判成「女」，女性才开的胸口微动落到了他身上），有立绘档就以档为准
   *   ④ 卡自己的人物介绍（下面对 `cardGendersOf`）
   *   ⑤ 前端的称呼判断（「短发的女孩」这种，在 client.js 的 nameGenderHint）
   * 都没有就还是「不知道」—— 宁可掉通用档，也不给女孩塞男脸。
   */

  /** 卡上「用户手填的性别」：{ 名字: '男'|'女' }。读不到就当没有，不报错 */
  const genderOverrideCache = new Map()
  async function genderOverrideOf(gameId) {
    const gid = String(gameId || '') || lastGameId
    if (!gid) return {}
    const cached = genderOverrideCache.get(gid)
    if (cached && Date.now() - cached.at < 4000) return cached.value
    let value = {}
    try {
      const base = await varsBaseOf(gid)
      if (base) {
        const manifest = await library.manifestOf(base)
        if (manifest && manifest.genders && typeof manifest.genders === 'object') value = { ...manifest.genders }
      }
    } catch { value = {} }
    genderOverrideCache.set(gid, { at: Date.now(), value })
    return value
  }

  /**
   * 卡里写死的女性词。代词「她」单独算（权重 1，见 `genderOfIntro`），不放在这张表里。
   */
  const CARD_FEMALE_WORDS = [
    '女儿', '母亲', '妈妈', '姐姐', '妹妹', '妻子', '太太', '夫人', '女士', '小姐',
    '女友', '女朋友', '女性', '女孩', '女生', '少女', '女人', '姐妹', '母女', '女主人',
    '女仆', '女佣', '侍女', '修女', '圣女', '女教师', '女老师', '女学生', '学姐', '学妹',
    '之女',
  ]
  /** 卡里写死的男性词 */
  const CARD_MALE_WORDS = [
    '儿子', '父亲', '爸爸', '哥哥', '弟弟', '丈夫', '先生', '男友', '男朋友', '男性',
    '男孩', '男生', '少年', '男人', '兄弟', '父子', '男主人', '男仆', '男佣', '修士', '神父',
    '男教师', '男老师', '男学生', '学长', '学弟', '之子',
  ]

  function countWord(text, word) {
    if (!text || !word) return 0
    let count = 0
    let from = 0
    for (;;) {
      const at = text.indexOf(word, from)
      if (at < 0) break
      count += 1
      from = at + word.length
    }
    return count
  }

  /**
   * 从一段人物介绍里判性别。**证据不够就不说** ——
   * 这段文字的用途只是「给她挑一张女路人图」，不值得为它冒险。
   *
   * 权重：关系词 / 性别名词 = 2，「她」= 1。
   *   · 收「她」是因为中文写女性角色习惯用她（「她怎么说话」「她不会先开口」），
   *     不收的话小红这种条目一个词都命中不了；
   *   · 不收「他」是因为它在中文里是通用代词（「其他」「他们」），收了会把女角色判成男的；
   *   · 「她」只给 1 分，所以「他是她的哥哥」这种还是判男（2 > 1），不会被代词带偏。
   */
  function genderOfIntro(text) {
    const source = String(text || '')
    if (!source) return ''
    let female = 0
    let male = 0
    for (const word of CARD_FEMALE_WORDS) female += countWord(source, word) * 2
    for (const word of CARD_MALE_WORDS) male += countWord(source, word) * 2
    female += countWord(source, '她')
    if (female > male) return '女'
    if (male > female) return '男'
    return ''
  }

  /** 「【人物】王小明·张家」→「王小明·张家」；看着不像人名的条目一律不碰 */
  const NOT_A_NAME = ['规则', '设定', '说明', '提示', '章节', '世界', '系统', '状态', '变量', '列表', '出场表', '门槛', '格式', '写作']

  function personNameOfEntry(entry) {
    // 新版卡用「人物·小红·温特斯」分节写：这一节是**人**，剩下的才是名字；
    // 其余分节（`规则·` `机制·` `好感·`）本身就是「这一节不是人」的告示。
    // 这两张表写在函数里，是为了测试能整块抠出去跑（跟 NOT_A_NAME 的取法一致）。
    const PERSON_SECTIONS = ['人物', '角色', '主角', '登场人物', '出场人物', 'npc', 'npc人物']
    const NON_PERSON_SECTIONS = ['机制', '好感', '玩家', '事件', '物品', '地点', '世界观', '指令', '输出',
      // 2.55.25 补：这张卡还有 `势力·森佩尔·因维克塔`、`势力·精灵与不朽者` 这种条目，
      // 以前整串当名字，性别表里就长出「势力」这个假人（跟上一版 `人物` 同一个毛病）。
      '势力', '组织', '阵营', '术语', '背景', '历史', '结局', '路线']
    const comment = String((entry && entry.comment) || '').trim()
    if (!comment) return ''
    // 去掉【…】/[…]/(…) 这类前缀，剩下的才可能是名字
    let bare = comment.replace(/^[【\[（(][^】\]）)]*[】\]）)]\s*/, '').trim()
    // 卡里还有一种分节写法：`人物·小红·温特斯` / `规则·三个可玩的方向`。
    // 以前整串当名字（`人物` 成了人名、`小红·温特斯` 反倒查不到），
    // 表现就是「卡里明明写了她是女儿，舞台还是发了男路人的脸」。
    const dot = bare.search(/[·・]/)
    if (dot > 0) {
      const head = bare.slice(0, dot).trim()
      const tail = bare.slice(dot + 1).trim()
      if (PERSON_SECTIONS.includes(head)) bare = tail
      else if (NON_PERSON_SECTIONS.includes(head) || NOT_A_NAME.includes(head)) return ''
    }
    // 先判长，再截：卡里常见「小芳·张家 Nancy Carter」这种中英双写，整串能到十七八个字。
    if (!bare || bare.length > 40) return ''
    if (!/^[\u4e00-\u9fa5A-Za-z·・][\u4e00-\u9fa5A-Za-z·・\s-]*$/.test(bare)) return ''
    if (NOT_A_NAME.some(word => bare.includes(word))) return ''
    // 「常 Chang」「小芳·张家 Nancy Carter」：卡里习惯中文名后面跟一个英文名。
    // 正文和变量里写的是中文那段，所以只取第一个空格前的那一截。
    const first = bare.split(/\s+/).filter(Boolean)[0] || ''
    return first.length >= 1 && first.length <= 16 ? first : ''
  }

  /**
   * 在卡对象里找 `character_book.entries`。
   *
   * 为什么不能直接读 `card.character_book`：宿主给插件的卡有好几种形状 ——
   * 磁盘上是 `{kind,version,raw,meta}`，规范里是 `{data:{character_book}}`，
   * 还有的卡把世界书挂在 `raw.data` 下面。这里只认「有 entries 数组」的那一个，
   * 其余一律当没有（读不到就不判，绝不抛错）。
   */
  function findCharacterBook(node, depth) {
    const level = Number(depth) || 0
    if (!node || typeof node !== 'object' || level > 5) return null
    const direct = node.character_book
      || (node.data && node.data.character_book)
      || (node.raw && node.raw.character_book)
    if (direct && Array.isArray(direct.entries)) return direct
    for (const key of ['data', 'raw', 'card', 'json', 'body']) {
      const next = node[key]
      if (!next || typeof next !== 'object') continue
      const hit = findCharacterBook(next, level + 1)
      if (hit) return hit
    }
    return null
  }

  /**
   * 从**卡自己的人物介绍**里读性别：{ 名字: '男'|'女' }（长名和基名各记一份）。
   *
   * 只读 `character_book` 的 `content`，不看正文、不看第一次开场白 ——
   * 那些地方「他」「她」会互相串，判断就没有意义了。
   */
  const cardGenderCache = new Map()
  async function cardGendersOf(gameId) {
    const gid = String(gameId || '') || lastGameId
    if (!gid) return {}
    const cached = cardGenderCache.get(gid)
    if (cached && Date.now() - cached.at < 60000) return cached.value
    let value = {}
    try {
      const card = await ctx.tavern.getCard({ gameId: gid })
      const book = findCharacterBook(card, 0)
      const entries = book && Array.isArray(book.entries) ? book.entries : []
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue
        const name = personNameOfEntry(entry)
        if (!name) continue
        const gender = genderOfIntro(entry.content)
        if (!gender) continue
        if (!value[name]) value[name] = gender
        // 正文和变量里多半写简称（王小明），条目里是全名（王小明·张家）
        const base = name.split(/[·・]/)[0].trim()
        if (base && base.length >= 2 && !value[base]) value[base] = gender
      }
    } catch { value = {} }
    cardGenderCache.set(gid, { at: Date.now(), value })
    return value
  }

  /**
   * 立绘槽里这条路径属于哪个性别档（`立绘/男/…` → 男；`立绘/女/…` → 女）。
   * 通用档 / 根目录 / 服装套子目录不算 —— 看不出性别就宁可不知道。
   */
  function figureTierOf(rel) {
    const parts = String(rel || '').split('/')
    const at = parts.indexOf(KINDS.figure)
    if (at < 0) return ''
    const next = parts[at + 1] || ''
    return next === '男' || next === '女' ? next : ''
  }

  /**
   * 从「立绘放在哪一档」读性别：{ 名字: '男'|'女' }（2.56.6）。
   *
   * 为什么要拿它当来源：素材库本来就把立绘按 男 / 女 / 通用 三档放，档位就是用户摆的性别。
   * 卡里的人物介绍按关键词数数，常把「某人的父亲 / 溺爱女儿 / 说到妻子」算成女性词 ——
   * 老陈（小月的爸爸）就被判成「女」，而胸口微动只对女的开，于是他的立绘胸口也在抖。
   * 已经放进「男 / 女」档的，认档比数介绍里的词可靠。
   * 换过脸的槽（`slot.bound` 有值）不算：那张图是别人的，档位不能代表这个人。
   */
  async function figureGendersOf(gameId) {
    const table = {}
    let map
    try { map = await figureMap(gameId) } catch { return table }
    for (const slot of map.values()) {
      if (!slot || !slot.name || slot.bound) continue
      let found = ''
      const scan = (bucket) => {
        for (const rel of (bucket ? bucket.values() : [])) {
          const tier = figureTierOf(rel)
          if (tier) return tier
        }
        return ''
      }
      found = scan(slot.moods)
      if (!found && slot.outfits) {
        for (const bucket of slot.outfits.values()) {
          found = scan(bucket)
          if (found) break
        }
      }
      if (found) table[slot.name] = found
    }
    return table
  }

  /** 四个来源按优先级叠成一张表。手填 > 变量 > 立绘档 > 卡里的介绍 */
  async function gendersOf(gameId, fromVars) {
    const card = await cardGendersOf(gameId).catch(() => ({}))
    const tiers = await figureGendersOf(gameId).catch(() => ({}))
    const mine = await genderOverrideOf(gameId).catch(() => ({}))
    const merged = {}
    const put = (table) => {
      for (const [who, value] of Object.entries(table || {})) {
        const gender = normalizeGender(value)
        if (who && gender) merged[who] = gender
      }
    }
    put(card)
    put(fromVars)
    put(tiers)
    put(mine)
    return merged
  }

  /**
   * 面板上手动指定变量映射（`manifest.vars`）。
   * 按卡读盘，但面板和正文都会频繁问，所以缓存几秒；改映射时会主动清掉。
   */
  const varsOverrides = new Map()
  const VARS_OVERRIDE_MS = 4000

  async function varsBaseOf(gameId) {
    try {
      const card = await cardInfoOf(gameId)
      if (!card || !card.key) return null
      return join(library.root, card.key)
    } catch { return null }
  }

  async function varsOverrideOf(gameId) {
    const base = await varsBaseOf(gameId)
    if (!base) return {}
    const cached = varsOverrides.get(base)
    if (cached && Date.now() - cached.at < VARS_OVERRIDE_MS) return cached.value
    let value = {}
    try {
      const manifest = await library.manifestOf(base)
      value = manifest.vars && typeof manifest.vars === 'object' ? manifest.vars : {}
    } catch { value = {} }
    varsOverrides.set(base, { at: Date.now(), value })
    return value
  }

  /**
   * 面板上手动改过的值（`manifest.varFixed`）。
   *
   * 两套键共用一张表，靠 `isFieldKey` 分：
   *   - 字段名（`playerGender`）→ 改「主角性别」这个字段的值，换源也照样生效；
   *   - 树路径（`NPC.小艾.好感度`）→ 改树里某一条的值。
   * 值只活在这一层显示里，不写回存档 —— 插件接口只有读变量的份，
   * 硬改存档文件会和 MVU 的下一次结算打架。界面上要说清这一点。
   */
  const varsFixedCache = new Map()
  const VARS_FIXED_MS = 4000

  async function varsFixedOf(gameId) {
    const base = await varsBaseOf(gameId)
    if (!base) return {}
    const cached = varsFixedCache.get(base)
    if (cached && Date.now() - cached.at < VARS_FIXED_MS) return cached.value
    let value = {}
    try {
      const manifest = await library.manifestOf(base)
      value = manifest.varFixed && typeof manifest.varFixed === 'object' ? manifest.varFixed : {}
    } catch { value = {} }
    varsFixedCache.set(base, { at: Date.now(), value })
    return value
  }

  /**
   * 状态角标（HUD）的设置，按卡存在 `manifest.hud`：
   * `{ show, hidden: [路径…], pinned: [{ path, label, off }], order: [路径…] }`。
   *
   * `off` 是「面板上取消勾选了，但还留在表里」（置灰，随时能勾回来）；
   * `order` 是面板里拖出来的行顺序 —— 屏幕上那几行谁上谁下，由用户说了算。
   *
   * 为什么不放 localStorage：同一张卡可能在几个对话里开过，勾掉的项应该跟着卡走 ——
   * 和别名表、映射、改值是同一套理由（见 README 2.16.0 那条）。
   */
  const hudCache = new Map()
  const HUD_MS = 4000

  function normalizeHud(raw) {
    const value = raw && typeof raw === 'object' ? raw : {}
    const hidden = Array.isArray(value.hidden) ? value.hidden.map(item => String(item)).filter(Boolean) : []
    const pinned = Array.isArray(value.pinned)
      ? value.pinned
        .filter(item => item && typeof item === 'object' && String(item.path || '').trim())
        .map(item => {
          const out = { path: String(item.path).trim(), label: String(item.label || '').slice(0, 20) }
          // 面板上取消勾选 = 置灰留着（随时能勾回来），不是删掉
          if (item.off === true) out.off = true
          return out
        })
      : []
    // 面板里拖出来的行顺序。按路径存，换一层值会变而路径不会
    const order = Array.isArray(value.order)
      ? Array.from(new Set(value.order.map(item => String(item || '').trim()).filter(Boolean))).slice(0, 200)
      : []
    const modules = Array.isArray(value.modules)
      ? value.modules
        .filter(item => item && typeof item === 'object' && String(item.path || '').trim())
        .map(item => {
          // 打包的多路径：一条配置对应好几个变量（`NPC.*.胸围`），只有 >1 时才写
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
      : []
    return {
      // 默认开：有变量就该看得到，不想看再关
      show: value.show !== false,
      hidden,
      pinned,
      order,
      // 右侧圆钮：用户自己挑的变量路径，点开是弹层
      modules,
    }
  }

  async function hudSettingsOf(gameId) {
    const base = await varsBaseOf(gameId)
    if (!base) return normalizeHud(null)
    const cached = hudCache.get(base)
    if (cached && Date.now() - cached.at < HUD_MS) return cached.value
    let raw = null
    try {
      const manifest = await library.manifestOf(base)
      raw = manifest.hud
    } catch { raw = null }
    const value = normalizeHud(raw)
    hudCache.set(base, { at: Date.now(), value })
    return value
  }

  /**
   * 主角容器可能叫什么。两路取：
   *   1. 映射里 `playerName` 那条路径的第一段（`主角.姓名` → `主角`）；
   *   2. 变量里真读到的主角名（有的卡容器就叫 `阿明`，或者 `阿明·示例.学籍`）。
   * 用来判断「这条自选是不是主角自己的」—— 是的话并进左上角主角那一块。
   */
  function playerRootsOf(usedPath, name) {
    const roots = []
    const first = String(usedPath || '').split('.').filter(Boolean)[0] || ''
    // `(角色素材)` 这种是说明文字，不是路径
    if (first && first.charAt(0) !== '(') roots.push(first)
    const plain = String(name || '').trim()
    if (plain) roots.push(plain)
    return roots
  }

  /** 这一层的 HUD 数据。`/scene` 和 `/vars` 都走它，两边看到的必须是同一份。 */
  /**
   * 这一层变量读不到时往上借一层 —— 实现在 `hud.mjs` 的 `statForHud`。
   *
   * 为什么放在那边：决策（最多借几层、什么算「有变量」）是纯逻辑，和读盘分开之后
   * 单测能直接喂桩跑边界；留在这边只能靠正则断言源码，改坏了测试不会红。
   *
   * ★ 2.55.21：宿主的 `getTurn()` 只在消息绑过变量快照时才给 `variables`
   * （`plugin-turns.js` 的 `readVariables`：`row.variables[swipeId]`，取不到就 null）。
   * 重开 / 复制出来的局，正文在、快照可能不在。地点那边早有兜底（`carried`「借第 N 层」），
   * HUD 没有，于是出现过「日期地点都在、好感 / 属性 / 右侧圆钮全空」。
   */
  async function hudOf(gameId, turn, stat, playerRoots) {
    const settings = await hudSettingsOf(gameId)
    const fixed = await varsFixedOf(gameId).catch(() => ({}))
    // 本层快照缺失就借上一层（决策在 `hud.mjs` 的 `statForHud`，纯函数、单测直接跑）。
    // 不借的话 HUD 与右侧圆钮会一起空掉，而地点照常显示 —— 看起来像「插件只丢了一半数据」。
    const picked = await statForHud(turn, stat, at => statOf(gameId, at).catch(() => null))
    const useStat = picked.stat
    // 每条变量路径「最后一次写在第几层」：同一个人有多份好感字段时，用它决定显示哪一条。
    // 借了上一层的数据，就按那一层的回执算 —— 拿本层的回执去比上一层的数据，
    // 路径对得上、层号对不上，会挑错副本。
    const touched = await touchedOf(gameId, picked.from || turn).catch(() => ({}))
    return {
      ...buildHud(useStat, {
        fixed,
        hidden: settings.hidden,
        pinned: settings.pinned,
        // 面板里拖出来的顺序：默认那几行和自选那几行都按它排
        order: settings.order,
        // 主角容器的候选名：决定自选里哪几条并进主角块
        playerRoots: Array.isArray(playerRoots) ? playerRoots : [],
        touched,
      }),
      // 自定义模块（右侧圆钮）：路径是用户指的，值随这一层的变量走
      // （借了上一层时也走同一份，否则圆钮会跟着空 —— 3 个钮全没了就是这个原因）
      modules: buildModules(useStat, settings.modules, { fixed }),
      show: settings.show,
      // 0 = 本层变量；N = 借的第 N 层。诊断里能直接看出「面板上的数是这一层的吗」
      from: picked.from,
    }
  }

  /** 映射或改值动过之后，两个缓存都要丢，否则面板会拿旧值骗人 */
  function forgetVars(gameId, base) {
    if (base) { varsOverrides.delete(base); varsFixedCache.delete(base); hudCache.delete(base) }
    for (const cacheKey of Array.from(sceneResults.keys())) {
      if (cacheKey.startsWith(gameId + ':')) sceneResults.delete(cacheKey)
    }
  }

  /**
   * 玩家名。变量里不一定有（实测那张卡的主角容器只有心情/精力/穿搭/立绘状态，没有姓名），
   * 那时候从宿主的角色素材里拿 —— 主角要上色、要认立绘，靠的就是这个名字。
   */
  const playerNames = new Map()
  async function playerNameOf(gameId) {
    const key = String(gameId || '')
    if (!key) return ''
    const cached = playerNames.get(key)
    if (cached && Date.now() - cached.at < 30000) return cached.value
    let value = ''
    try {
      if (typeof ctx.tavern.getCastAssets === 'function') {
        const cast = await ctx.tavern.getCastAssets({ gameId: key })
        value = textOf(cast && cast.player)
        // 占位词不是名字（宿主的兜底是「你」，卡里也可能写「未定」）
        if (value && isPlaceholderValue(value)) value = ''
      }
    } catch { value = '' }
    playerNames.set(key, { at: Date.now(), value })
    return value
  }

  /**
   * 立绘绑定该挂到**谁**身上 —— 要真名，不要宿主兜底的「你」。
   *
   * 宿主那份 `getCastAssets().player` 只在局头存过用户名时才是真名；没存过就
   * 退回字面量「你」（宿主 `castCardOf` 的兜底）。拿「你」去挂绑定，等于在图谱里
   * 造一个叫「你」的假角色：舞台上它站着（有图），真正的主角名（变量里的「常」）
   * 反而没图 —— 屏幕上同时出现「阿明那张脸」和「一个写着常字的圆圈」，
   * 看着就是「同一个人变成两个」。2.55.3 修的就是这条。
   *
   * 顺序：变量里的真名（和 `/scene` 同一套认法）→ **本局名单**里写的 player
   * （前端算出来的那份，`stage.mjs` 的产物）→ 宿主那份（占位词不算）。
   * 都不行就返回空字符串 —— 宁可不挂，也不许挂到一个称呼上。
   */
  const bindPlayers = new Map()

  /** 名单里最后一层写的 player。名单是跨插件契约，等于「前端当时算出来的主角名」。 */
  async function stagePlayerOf(gameId) {
    try {
      const doc = JSON.parse(await readFile(stageFileOf(gameId), 'utf8'))
      const turns = doc && doc.turns && typeof doc.turns === 'object' ? doc.turns : {}
      let best = null
      for (const key of Object.keys(turns)) {
        const item = turns[key]
        if (!item) continue
        const at = Number(item.turn) || Number(key) || 0
        if (!best || at > best.at) best = { at, player: textOf(item.player) }
      }
      const name = best ? best.player : ''
      // 名单是「前端当时算出来的名字」，也就可能带着旧的错（`未定` 那批）。占位词一律不算
      return name && !isPlayerWord(name) && !isPlaceholderValue(name) ? name : ''
    } catch { return '' }
  }

  async function bindPlayerOf(gameId) {
    const key = String(gameId || '') || lastGameId
    if (!key) return ''
    const cached = bindPlayers.get(key)
    if (cached && Date.now() - cached.at < 4000) return cached.value
    let value = ''
    try {
      const turn = await latestTurn(key)
      const stat = turn ? await statOf(key, turn) : null
      if (stat) {
        const resolved = resolveVars(stat, await varsOverrideOf(key), await varsFixedOf(key))
        const name = textOf(resolved && resolved.playerName)
        if (name && !isPlayerWord(name)) value = name
      }
    } catch { value = '' }
    if (!value) value = await stagePlayerOf(key).catch(() => '')
    if (!value) {
      const host = await playerNameOf(key).catch(() => '')
      if (host && !isPlayerWord(host) && !isPlaceholderValue(host)) value = host
    }
    bindPlayers.set(key, { at: Date.now(), value })
    return value
  }

  /**
   * 这一轮变量「认出来的样子」：地点 / 场景 / 区域 / 时刻 / 天气 / NPC / 主角。
   * 认法在 `vars.mjs` 里（候选路径 → 按名找 → 手动指定），这里只负责取变量、套上这张卡的映射。
   * 返回 null 表示这局还没有变量（MVU 卡要跑完一轮结算才会有）。
   */
  async function varsOf(gameId, turn, given) {
    // `given`：调用方（`/scene`）为了给 HUD 用已经取过一份变量树，别为同一次读盘再问一遍宿主
    const stat = given || await statOf(gameId, turn)
    if (!stat) return null
    const override = await varsOverrideOf(gameId)
    const fixed = await varsFixedOf(gameId)
    const resolved = resolveVars(stat, override, fixed)
    // 变量里没有主角名很常见（那张卡的主角容器只有心情/精力/穿搭）。问一次宿主补上，
    // 否则主角不上色、体检也说「这个人没图」。
    if (!resolved.playerName) {
      const name = await playerNameOf(gameId)
      if (name && !isPlaceholderValue(name)) {
        resolved.playerName = name
        resolved.used.playerName = { path: '(角色素材)', how: '宿主补' }
        const at = resolved.missing.indexOf('playerName')
        if (at >= 0) resolved.missing.splice(at, 1)
      }
    }
    return resolved
  }

  function textOf(value) {
    return value === null || value === undefined ? '' : String(value).trim()
  }

  /** 按一串可能的键名取一个值：`性别` / `gender` 这种同义写法都试一遍 */
  function pickField(node, names) {
    if (!node || typeof node !== 'object') return ''
    for (const key of names) {
      if (!(key in node)) continue
      const value = node[key]
      if (value === null || value === undefined) continue
      if (typeof value === 'object') continue
      const text = String(value).trim()
      if (text) return text
    }
    return ''
  }

  /* ---------------- 公共名单：这一层第几句有谁 ---------------- */
  //
  // 为什么放在 `data/cast-turns/` 而不是插件目录：
  // 这份名单不是视觉小说的私有物 —— 生图要按句子选人（第 33 句只有小艾和阿明）。
  // 放在中立位置，谁在都能写、谁都能读，读者不需要知道写它的是哪个插件、装在哪。
  //
  // 为什么不用变量里的「在场」：那是整轮最终态，人会赖着不走、也会漏掉刚提到的人，
  // 前端立绘早在 2.22 就弃用了它（见 client.js 里 stagePresent 的注释），
  // 这里沿用同一套口径，避免「左边名单两个人、CG 画三个人」。
  //
  // 一局一份文件，按层累积；写入方用 `by` 标明精度，读者可以只信一部分。

  function stageDir() {
    // 测试可以用环境变量把公共名单指到临时目录，避免假局号（g-test / g-cache 之类）
    // 写进真实的 data/cast-turns。生产环境不会设这个变量，走原来的算法。
    const override = String(process.env.DSH_TAVERN_CAST_DIR || '').trim()
    if (override) return resolve(override)
    // 这里不引用模块级 DATA_DIR：抠函数式的测试（t-stage-digest / t-stage-turns）
    // 只把 HERE 传进来，引用 DATA_DIR 会让它们 ReferenceError。
    const dataRoot = String(process.env.DSH_TAVERN_DATA_DIR || '').trim()
    return join(dataRoot || resolve(HERE, '../..'), 'cast-turns')
  }

  function stageFileOf(gameId) {
    const key = String(gameId || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120)
    return join(stageDir(), (key || 'unknown') + '.json')
  }

  /** 同一局的写盘串行化：结算兜底和前端上报可能同时到，读-改-写不能交错。 */
  const stageWrites = new Map()
  const STAGE_KEEP_TURNS = 200

  /**
   * 写一层的名单。
   *
   * **覆盖保护**：同一层、同一版正文，低可信度的名单不许覆盖高可信度的。
   * 起因（2026-11-19 第 31 层）：配音那份标注是准确的，前端后来又算了一份「猜的」，
   * `by` 都写成 `visual-novel/lines`，猜的那份把准确的顶掉了，事后完全看不出。
   * 判据用 `sig`（正文指纹，由 `textSignature` 算）—— 正文变了就该覆盖，
   * 正文没变就不该让猜的版本盖掉标的版本。
   *
   * 返回 `{ ok, table, rejected, reason }`。`ok: false` 只代表写盘失败；
   * `rejected: true` 是「没写，因为已有更好的」，这不算错，调用方不该当失败处理。
   */
  async function writeStageTurn(gameId, turn, table) {
    const key = String(gameId || '')
    const at = Number(turn) || 0
    if (!key || !at || !table) return { ok: false, table: null, rejected: false, reason: '缺少局号、层号或名单' }
    const run = (stageWrites.get(key) || Promise.resolve()).then(async () => {
      const file = stageFileOf(key)
      let doc = { schema: STAGE_SCHEMA, gameId: key, turns: {} }
      try {
        const old = JSON.parse(await readFile(file, 'utf8'))
        if (old && typeof old === 'object' && old.turns && typeof old.turns === 'object') {
          doc = Object.assign(doc, old, { gameId: key })
        }
      } catch (error) {
        // 文件不存在是常态（第一次写），别的错误也不该拦住出图 —— 顶多没这份名单
        if (error && error.code !== 'ENOENT') {
          console.warn('[dsh-tavern-visual-novel] 读公共名单失败:', error.message)
        }
      }
      const previous = doc.turns[String(at)] || null
      if (!shouldReplaceStage(previous, table)) {
        return {
          ok: true,
          table: previous,
          rejected: true,
          reason: `已有更可信的名单（${previous.annotation || previous.by}，可信度 ${stageRank(previous)}），这一份（${table.annotation || table.by}，可信度 ${stageRank(table)}）没覆盖`,
        }
      }
      doc.schema = STAGE_SCHEMA
      doc.version = STAGE_VERSION
      doc.turns[String(at)] = table
      const turns = Object.keys(doc.turns).map(Number).sort((a, b) => a - b)
      while (turns.length > STAGE_KEEP_TURNS) delete doc.turns[String(turns.shift())]
      doc.updatedAt = new Date().toISOString()
      await mkdir(stageDir(), { recursive: true })
      await writeFile(file, JSON.stringify(doc), 'utf8')
      return { ok: true, table: doc.turns[String(at)], rejected: false, reason: '' }
    }).catch((error) => {
      console.warn('[dsh-tavern-visual-novel] 写公共名单失败:', error && error.message)
      return { ok: false, table: null, rejected: false, reason: String((error && error.message) || '写盘失败') }
    })
    stageWrites.set(key, run)
    return run
  }

  function cleanStageLines(lines) {
    if (!Array.isArray(lines)) return []
    return lines.slice(0, 4000).map((row) => {
      const names = Array.isArray(row) ? row : []
      return names.slice(0, 8).map(name => String(name || '').trim()).filter(Boolean)
    })
  }

  const sceneResults = new Map()

  // 这一轮在哪、什么天气、该用哪张背景图。正文区每一轮都会问一次，所以带缓存。
  handle(`${name}/scene`, async (args = {}) => {
    const gameId = String(args.gameId || '')
    let turn = Number(args.turn) || 0
    // 侧栏面板只有 gameId，没有层数 —— 自己去问，不然面板上「这一层在哪」永远是空的
    if (!turn) turn = await latestTurn(gameId)
    const cacheKey = `${gameId}:${turn}`
    const cached = sceneResults.get(cacheKey)
    // fresh：面板刚改了配对 / 换了源，别让它吃 30 秒前的缓存（2.56.4）
    if (!args.fresh && cached && Date.now() - cached.at < (cached.ttl || SCENE_CACHE_MS)) return cached.value

    // 变量怎么读交给 vars.mjs：先按候选路径，再按名字找，最后才是这张卡手动指定的。
    // 写死 `stat.位置.地点` 只对一种卡有效，换张卡就四个字段全空。
    const stat = await statOf(gameId, turn)
    let vars = await varsOf(gameId, turn, stat)
    // 这一层**一个地点都没读到**（变量还没结算 / 这层的 stat_data 停在上一层）时，
    // 先借上一层的：宁可画面停在上一个地点，也不要突然掉回「默认.jpg」并且把左右两栏清空。
    // 借来的一定标出来（`carried`），诊断里一眼能看出「这不是这一层的地点」。
    let carried = ''
    if ((!vars || (!textOf(vars.place) && !textOf(vars.scene))) && turn > 1) {
      const before = await varsOf(gameId, turn - 1).catch(() => null)
      if (before && (textOf(before.place) || textOf(before.scene))) {
        vars = before
        carried = `借第 ${turn - 1} 层`
      }
    }
    const place = textOf(vars && vars.place)
    const scene = textOf(vars && vars.scene)
    const spot = textOf(vars && vars.spot)
    const region = textOf(vars && vars.region)
    const clock = textOf(vars && vars.clock)
    const date = textOf(vars && vars.date)
    const weather = textOf(vars && vars.weather)
    const moment = momentOf(clock)
    const picked = await pickSceneFile({ place, scene, region, spot, moment, gameId })
    const bg = picked ? picked.rel : null

    // 本轮在场的人 + 每个人性别：给舞台垫立绘、给说话人上色用。
    // 变量里的键是短名（小艾），立绘是全名（小艾·示例），这里统一换成全名。
    // 手填的别名表优先 —— `Amy`、`小艾·V` 这种写法只有用户知道是同一个人才认得出。
    const aliases = await aliasesOf(gameId).catch(() => ({}))
    const present = []
    const genders = {}
    const ages = {}
    const npc = vars && vars.npc
    if (npc && typeof npc === 'object' && !Array.isArray(npc)) {
      let fullNames = []
      try {
        fullNames = Array.from((await figureMap(gameId)).values()).map((slot) => slot.name)
      } catch {
        fullNames = []
      }
      const resolve = (short) => {
        if (!short) return ''
        return resolveName(aliases, fullNames, short)
      }
      for (const [who, slot] of Object.entries(npc)) {
        if (!who || who === '$meta' || !slot || typeof slot !== 'object') continue
        // 有的卡会在 NPC 容器里放一条「旁白」当叙述者 —— 它没有实体，不进在场名单。
        // 「你 / 玩家」这类代词指的就是主角，主角由 `/scene` 的 player 单独给，也不该混进 NPC 在场表。
        if (isGhostName(who) || isPlayerWord(who)) continue
        const full = resolve(who)
        // 容器认出来了，里面的字段名也可能不一样（`性别` / `gender`、`在场` / `present`）。
        // 这些都是软识别：命中哪个用哪个，全没有就当没写，不影响别的字段。
        //
        // 性别**必须再摊平一次**（2.55.25）：这张卡把性别写在 `小红.基础档案.性别`，
        // 只看第一层就是空。这个字不只画面用 —— 舞台胸口微动（只对女性）、
        // 路人的男女立绘、说话人配色全靠它，读不到的表现是「她站着胸口不动」，
        // 而变量里明明写着「女」，用户看不出是这一步断的。
        const gender = textOf(pickField(slot, ['性别', 'gender', 'sex', 'Gender']))
          || genderOfPerson(slot).value
        if (full && gender) genders[full] = gender
        // 2.56.9：年龄（老人 / 儿童不抖胸口）—— 同样要摊平，`小红.基础档案.年龄` 也在第二层
        const age = textOf(pickField(slot, ['年龄', '岁数', 'age', 'Age'])) || ageOfPerson(slot).value
        if (full && age) ages[full] = age
        const flag = pickField(slot, ['在场', 'present', 'here', 'Present'])
        if (full && (flag === 'true' || flag === '1' || flag === '是' || flag === 'yes')) present.push(full)
      }
    }

    // 主角也上色。变量里有姓名就用它；没有就问宿主（这卡的主角容器里真没名字）。
    // 性别仍然缺的时候按男主处理，要改就改这一行。
    let playerName = textOf(vars && vars.playerName)
    if (!playerName) playerName = await playerNameOf(gameId)
    if (playerName) genders[playerName] = textOf(vars && vars.playerGender) || '男'

    // 上面这份只是「变量里写了性别的人」。2.41.0 起再叠两层：
    // 卡的介绍（`【人物】王小明·张家` 里写着「大女儿」）+ 用户在人物页手填的。
    // 顺序是 手填 > 变量 > 介绍 —— 用户点的永远压得住其余两处。
    const knownGenders = await gendersOf(gameId, genders).catch(() => genders)

    // 这一局的全部名字，下发给前端当「正文里扫描谁」的名册。
    //
    // 为什么不能只靠上面的 genders + 立绘：那两样都是「有图 / 有性别」的人。
    // 卡里登记过、素材库里有音色、但从没进过变量、也没有专属立绘的人（例如艾米），
    // 在正文里被提到时前端根本认不出来 —— 于是名单里少一个人，生图照着一张空名单画。
    // 名册只用来**认名字**，不代表这个人一定在场；在场由 beats 决定，两件事别混。
    let scenePool = []
    try {
      const named = await namePoolOf(gameId, npc)
      scenePool = (named.pool || []).filter(Boolean)
    } catch { scenePool = [] }

    // 跟上一轮比：背景、地点或天气变了才铺整张横幅，否则只留一条细地点条
    let changed = true
    if (turn > 1) {
      const before = await varsOf(gameId, turn - 1)
      const beforePlace = textOf(before && before.place)
      const beforeScene = textOf(before && before.scene)
      const beforeSpot = textOf(before && before.spot)
      const beforeWeather = textOf(before && before.weather)
      const beforePicked = await pickSceneFile({
        place: beforePlace,
        scene: beforeScene,
        region: textOf(before && before.region),
        spot: beforeSpot,
        moment: momentOf(textOf(before && before.clock)),
        gameId,
      })
      const beforeBg = beforePicked ? beforePicked.rel : null
      changed = bg !== beforeBg || place !== beforePlace || scene !== beforeScene || spot !== beforeSpot || weather !== beforeWeather
    }

    // 状态角标的数据（血条 / 钱 / 好感）。跟着 `/scene` 一起下发，正文就不用多问一趟；
    // 它和舞台用的是同一份变量树、同一份改值表，所以「面板上改了值，角标当场跟着变」。
    const hud = await hudOf(gameId, turn, stat, playerRootsOf(
      vars && vars.used && vars.used.playerName ? vars.used.playerName.path : '',
      vars && vars.playerName,
    ))

    // bgHow / bgFile 是给素材页和体检看的：这张图怎么命中的、最省事的命名是什么。
    // 以前只回一个 bg 字符串，图上明明有却不变的时候，界面上一句话都说不出来。
    const value = {
      bg,
      bgHow: picked ? picked.how : '',
      bgOn: picked ? picked.on : '',
      bgFile: picked ? picked.file : '',
      want: sceneFileName({ place, moment }),
      place, scene, spot, region, clock, date, moment, weather, present, genders: knownGenders, ages, player: playerName, changed,
      // 空 = 用的是这一层自己的变量；「借第 N 层」= 这一层没读到地点，先沿用上一层
      carried,
      // 「认名字用的名册」：立绘 ∪ 变量 ∪ 卡里登记的 ∪ 素材库。前端拿它扫正文，
      // 只决定「这段文字里提到了谁」，不决定「谁在场」。
      pool: scenePool,
      // 前端合并同名（「小艾」/「Amy」）要用的别名表。跟着 /scene 一起下发，
      // 是因为舞台每一层都在画，单独再问一次会多一次往返、还可能跟这一层的变量对不上号。
      aliases,
      // 每个字段走的哪条路：面板上「这一层在找什么」旁边可以直接标出来，
      // 值不对时一眼能看出是「按名找猜错了」还是「手动指定的路径失效了」。
      varsUsed: vars ? vars.used : {},
      varsMissing: vars ? vars.missing : [],
      // NPC 容器**实际**在哪。中文卡叫「人物」「角色」、英文卡叫 `characters`，
      // 还有放进 `世界.人物` 的嵌套写法 —— 前端光看路径第一段猜不出来，
      // 所以由这边（`resolveVars` 已经认完了）直接告诉它。
      npcPath: vars && vars.used && vars.used.npc && vars.used.npc.path ? vars.used.npc.path : '',
      // 状态角标的数据（血条 / 钱 / 好感）。跟着 `/scene` 一起下发，正文就不用多问一趟；
      // 它和舞台用的是同一份变量树、同一份改值表，所以「面板上改了值，角标当场跟着变」。
      hud,
      // 0 = 用的是这一层自己的变量；N = 这一层没有快照，借了第 N 层（2.55.21）。
      // 诊断里和 `carried` 并排看：两个都借同一层，说明这一层确实没变量，不是选错源。
      hudFrom: (hud && Number(hud.from)) || 0,
      // 诊断：每个人最后显示的是哪一条。同一张卡常把好感抄两份（`NPC.小红.好感度` +
      // `好感.小红`），报「变量 12、左边还是 10」时看这一行就能对上号。
      hudAff: (Array.isArray(hud && hud.affinity) ? hud.affinity : [])
        .filter(row => row.name)
        .map(row => row.name + '=' + row.value + '@' + row.path)
        .slice(0, 16),
    }
    // 记一笔「这局在过哪、见过谁」：体检靠它才说得清「背景缺酒馆_夜晚」。
    // 不 await —— 写盘失败只该少一条统计，不该拖慢翻页。
    if (place || present.length) {
      cardInfoOf(gameId)
        .then(card => card && library.recordSeen(join(library.root, card.key), { place, moment, scene, people: present }))
        .catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:2964）：', __err) })
    }
    // 读不到地点 = 这一轮变量还没结算完，缓存要短，让前端的重试能问到新值。
    // ★ 2.55.21：HUD 也是借上一层的时候，同样要短缓存 —— 否则这一层的变量
    // 半分钟后到了，面板还要拿旧缓存撑满一分钟，看起来像「借了就再也不换回来」。
    const borrowed = Boolean(hud && hud.from)
    sceneResults.set(cacheKey, { at: Date.now(), ttl: place && !borrowed ? SCENE_CACHE_MS : 1500, value })
    return value
  })

  /**
   * 变量诊断：这张卡的变量读成了什么、每个字段走的哪条路、读不到时有哪些候选。
   * 规划里选 A（候选表 + 诊断 + 手动指定）的全部理由就是这一屏 ——
   * 猜错时看一眼、点两下就好，而不是让每张新卡走一遍向导。
   */
  handle(`${name}/vars`, async (args = {}) => {
    // 同上：没给局号就明说。退回 lastGameId 会把另一个对话的变量整棵端出来，
    // 界面上看着像「这张卡多了十几个人」，其实根本不是这张卡。
    const asked = String(args.gameId || '')
    if (!asked) throw new Error('没认出这是哪一局，关掉面板重开一次就好')
    const gameId = asked
    let turn = Number(args.turn) || 0
    if (!turn) turn = await latestTurn(gameId).catch(() => 0)

    let stat = null
    try { stat = await statOf(gameId, turn) } catch { stat = null }
    const override = await varsOverrideOf(gameId).catch(() => ({}))
    const fixed = await varsFixedOf(gameId).catch(() => ({}))
    let card = null
    try { card = await cardInfoOf(gameId) } catch { card = null }
    const who = {
      cardKey: card ? card.key : '',
      cardName: card ? (card.name || card.key) : '',
    }

    if (!stat) {
      const noVarSettings = await hudSettingsOf(gameId).catch(() => normalizeHud(null))
      // 没变量时也要把钉过的自选列出来（全部标 missing）：面板得能看见、能删，
      // 否则「这层没结算」就等于这些配置被藏起来了
      const noVarHud = buildHud(null, { pinned: noVarSettings.pinned, order: noVarSettings.order })
      return {
        ok: true, hasVars: false, leafCount: 0, turn, ...who,
        fields: [], missing: VAR_SPEC.filter(spec => !spec.optional).map(spec => spec.key), override, fixed, fixedCount: 0, outline: [],
        // 没变量也要给设置：面板要能先把「显示 / 不显示」定下来
        hud: {
          ...noVarHud,
          modules: [],
          show: noVarSettings.show,
          settings: noVarSettings,
        },
        note: turn
          ? '这一层还没有变量 —— MVU 卡要等后台结算跑完（生成过一层之后）才会有。'
          : '还没开始这一局。',
      }
    }

    const described = describeVars(stat, override, fixed)
    // 主角名变量里没有时，正文那边是从角色素材补的；诊断也得显示同一个值，
    // 否则用户会以为「主角姓名读不到」而去手动改一条本来就改不出来的映射。
    const pField = described.fields.find(item => item.key === 'playerName')
    if (pField && !pField.value) {
      const name = await playerNameOf(gameId)
      if (name) {
        pField.value = name
        pField.path = '(角色素材)'
        pField.how = '宿主补'
        described.missing = described.missing.filter(key => key !== 'playerName')
      }
    }
    const hudSettings = await hudSettingsOf(gameId)
    return {
      ok: true,
      hasVars: described.hasVars,
      leafCount: described.leafCount,
      fixedCount: described.fixedCount,
      turn,
      ...who,
      fields: described.fields,
      missing: described.missing,
      override,
      fixed,
      outline: varsOutline(stat, {}, fixed),
      // 角标这一栏：`vital/attr/affinity/pinned` 是自动挑出来的行（含被勾掉的 `hidden`），
      // `settings` 是这张卡的设置。面板上「勾掉哪几项」「钉哪一条」直接读这两块。
      hud: {
        ...(await hudOf(gameId, turn, stat, playerRootsOf(
          pField && pField.path,
          pField && pField.value,
        ))),
        settings: hudSettings,
      },
      note: described.hasVars ? '' : '变量是空的（stat_data 里没有任何字段）—— 这局可能没在用 MVU 变量。',
    }
  })

  /**
   * 状态角标的设置：`{ show, hidden, pinned }`，存 `manifest.hud`。
   *
   * `hidden` 是「自动挑出来但我不想看」的路径；`pinned` 是「自动挑不出来但我想看」的路径。
   * 两个都按路径存，因为同一张卡换一层，值会变而路径不会。
   */
  handle(`${name}/hud-set`, async (args = {}) => {
    const gameId = String(args.gameId || '') || lastGameId
    const base = await varsBaseOf(gameId)
    if (!base) throw new Error('还没开始一局游戏，没法按卡记住角标设置')
    const saved = await library.updateManifest(base, (manifest) => {
      const next = normalizeHud(manifest.hud)
      if (args.show !== undefined) next.show = Boolean(args.show)
      if (args.hidden !== undefined) next.hidden = normalizeHud({ hidden: args.hidden }).hidden
      if (args.pinned !== undefined) next.pinned = normalizeHud({ pinned: args.pinned }).pinned
      // 面板里拖动排序的结果：默认那几行和自选那几行共用一份顺序
      if (args.order !== undefined) next.order = normalizeHud({ order: args.order }).order
      if (args.modules !== undefined) next.modules = normalizeHud({ modules: args.modules }).modules
      manifest.hud = next
      return next
    })
    // 改完立刻作废这一局的场景缓存：正文那几层挂着的角标要马上按新设置重画，
    // 不然用户勾掉一项之后还得等缓存过期才看得到效果。
    forgetVars(gameId, base)
    hudCache.set(base, { at: Date.now(), value: saved })
    return { ok: true, hud: saved }
  })

  /** 手动指定一个字段走哪条路径。`path` 传空 = 取消这一项，回到自动认。 */
  handle(`${name}/vars-set`, async (args = {}) => {
    const gameId = String(args.gameId || '') || lastGameId
    const key = String(args.key || '')
    const spec = VAR_SPEC.find(item => item.key === key)
    if (!spec) throw new Error('不认识的字段：' + key)
    const base = await varsBaseOf(gameId)
    if (!base) throw new Error('还没开始一局游戏，没法按卡记住映射')

    const path = String(args.path || '').trim()

    if (path) {
      // 存之前先确认这条路径现在真的读得到东西。存一条读不到的路径比不存更糟：
      // 它会一直盖住自动识别，而界面上看起来「什么都没变」。
      const turn = Number(args.turn) || (await latestTurn(gameId))
      const stat = await statOf(gameId, turn).catch(() => null)
      const value = readPath(stat, path)
      const good = spec.want === 'object'
        ? Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0
        : value !== null && value !== undefined && typeof value !== 'object' && String(value).trim() !== ''
      if (!good) throw new Error('这条路径这一层读不到内容：' + path)
    }

    // 读-改-写走队列：这一份 manifest 同时有 recordSeen（每次 /scene）在写，
    // 各写各的快照就会互相覆盖 —— 「改完切走又变回去」就是这么来的。
    const vars = await library.updateManifest(base, (manifest) => {
      const table = manifest.vars && typeof manifest.vars === 'object' ? { ...manifest.vars } : {}
      if (path) table[key] = path
      else delete table[key]
      manifest.vars = table
      return table
    })
    varsOverrides.set(base, { at: Date.now(), value: vars })
    // 这一局的场景缓存也要丢：映射换了，下一层该用哪张图、该报什么地点就变了
    forgetVars(gameId, base)
    return { ok: true, override: vars }
  })

  /**
   * 改一个值。`key` 既可以是八个字段名（`playerGender`），也可以是变量树里的路径
   * （`NPC.小艾.好感度`）；`value` 传空 = 取消这个改值，回到自动读。
   *
   * 只改插件看到的值，**不写存档**：插件接口只有读变量的份，硬改存档文件会和下一次
   * MVU 结算打架。界面上的「改值」下面写清楚这一句，免得用户以为游戏状态被改了。
   */
  handle(`${name}/vars-fixed-set`, async (args = {}) => {
    const gameId = String(args.gameId || '') || lastGameId
    const key = String(args.key || '').trim()
    if (!key) throw new Error('没说是哪一个变量')
    const base = await varsBaseOf(gameId)
    if (!base) throw new Error('还没开始一局游戏，没法按卡记住改过的值')

    const raw = args.value
    const text = raw === null || raw === undefined ? '' : String(raw).trim()

    // 路径级的改值要按「原来那条的类型」存（数字存数字，布尔存布尔），
    // 所以原值先读出来；顺便把「读不到 / 是对象」这些情况在写盘前就挡掉。
    const field = isFieldKey(key)
    let before
    if (!text) {
      // 取消：下面只删这一条，不需要原值
    } else if (field) {
      const spec = VAR_SPEC.find(item => item.key === key)
      if (spec && spec.want === 'object') throw new Error('人物表是整张表，不能在「改值」里改——请进 NPC 那一栏点人')
    } else {
      // 树路径：必须这一层真的存在，而且得是标量。
      // 存一条读不到的路径比不存更糟 —— 它会一直挂着，界面上看起来「什么都没变」。
      const turn = Number(args.turn) || (await latestTurn(gameId))
      const stat = await statOf(gameId, turn).catch(() => null)
      before = readPath(stat, key)
      if (before === undefined) throw new Error('变量树里没有这条路径：' + key)
      if (before !== null && typeof before === 'object') throw new Error('这一条是对象或数组，改不了单值：' + key)
      if (typeof before === 'number' && !Number.isFinite(Number(text))) {
        throw new Error('这一条原来是数字，要填数字：' + key)
      }
    }

    const table = await library.updateManifest(base, (current) => {
      const next = current.varFixed && typeof current.varFixed === 'object' ? { ...current.varFixed } : {}
      if (!text) delete next[key]
      else if (typeof before === 'number') next[key] = Number(text)
      else if (typeof before === 'boolean') next[key] = /^(true|1|是|对|on|yes)$/i.test(text)
      else next[key] = text
      current.varFixed = next
      return next
    })
    // 先丢缓存再回写：forgetVars 会把这个 base 的两份缓存都清掉，
    // 顺序反了就等于「刚存的值立刻被自己删掉」，界面看着像没生效。
    forgetVars(gameId, base)
    varsFixedCache.set(base, { at: Date.now(), value: table })
    return { ok: true, fixed: table }
  })

  /**
   * 「这一局」到底是哪一局 —— 面板打开时拿它校准。
   *
   * 为什么需要：面板的局号原来只有两个来源 —— 正文渲染时记进 localStorage 的，
   * 和宿主「最后结算」的。前者在重启后、或者正文样式不是视觉小说时会一直是**上一次
   * 那个对话**的号（`rememberGame` 只在新号非空时才写）；后者在重启后是空的。
   * 结果就是在阿强这局打开面板，读的却是阿明那局的变量与角色素材（小艾·示例、
   * 林小雨…），连「主角」都显示成阿明·示例。
   *
   * 可靠依据：`data/index.json` 每个对话带 `lastOpenedAt`，切换对话就会更新；
   * `data/sessions.json` 是 sessionId → chatId 的映射。两者一拼就是「最近打开的那一局」。
   *
   * 只在**游玩局**里挑（`cardPath` 非空），卡片工作台那种没有卡的空对话跳过。
   */
  async function recentGameOf() {
    const dataRoot = DATA_DIR
    try {
      const [linksRaw, indexRaw] = await Promise.all([
        readFile(join(dataRoot, 'sessions.json'), 'utf8'),
        readFile(join(dataRoot, 'index.json'), 'utf8'),
      ])
      const links = JSON.parse(linksRaw) || {}
      const chats = JSON.parse(indexRaw)?.chats || []
      const byChat = new Map()
      for (const [sessionId, chatId] of Object.entries(links)) {
        if (typeof chatId === 'string' && sessionId) byChat.set(chatId, sessionId)
      }
      let best = null
      for (const chat of Array.isArray(chats) ? chats : []) {
        if (!chat || !chat.id || !chat.cardPath) continue
        const gameId = byChat.get(chat.id)
        if (!gameId) continue
        const at = Number(chat.lastOpenedAt) || Number(chat.updatedAt) || 0
        if (!best || at > best.at) best = { gameId, at, cardName: chat.cardName || '', cardPath: chat.cardPath, chatId: chat.id }
      }
      return best
    } catch {
      return null
    }
  }

  handle(`${name}/current-game`, async () => {
    const found = await recentGameOf()
    if (!found) return { ok: false, gameId: '', cardName: '' }
    return { ok: true, gameId: found.gameId, cardName: found.cardName, at: found.at, chatId: found.chatId }
  })

  /**
   * 人物页：这一局有哪些人、谁是谁的别名、还有哪些名字没归到任何人。
   *
   * 名字池是三处并起来的（立绘文件名 / 变量里的 NPC 键 / 角色素材），
   * 因为「同一个人的两种写法」经常一个在图上、一个在变量里 —— 只看一处就永远凑不齐。
   */
  handle(`${name}/people`, async (args = {}) => {
    const gameId = String(args.gameId || '') || lastGameId
    let turn = Number(args.turn) || 0
    if (!turn) turn = await latestTurn(gameId).catch(() => 0)
    const aliases = await aliasesOf(gameId).catch(() => ({}))

    let vars = null
    try { vars = await varsOf(gameId, turn) } catch { vars = null }
    const npc = vars && vars.npc && typeof vars.npc === 'object' && !Array.isArray(vars.npc) ? vars.npc : {}
    // 先按「已经能自动并的」（·规则 + 手填表）收一遍再列：
    // 不然面板上写着两个人（小艾 / 小艾·示例），台上却只站一个 —— 用户会以为插件坏了。
    const named = await namePoolOf(gameId, npc).catch(() => ({ pool: [], ghosts: [] }))
    const pool = collapseNames(aliases, named.pool)
    // 被排除的旁白：只在页面上说明一句，不列进名单
    const ignoredGhosts = named.ghosts.slice()

    let figures = new Map()
    try { figures = await figureMap(gameId) } catch { figures = new Map() }

    // 性别：变量里写了就听变量（短名先对齐成全名）；主角从 `playerGender` 来
    const genders = {}
    for (const [who, slot] of Object.entries(npc)) {
      if (!who || !slot || typeof slot !== 'object') continue
      if (isGhostName(who)) continue
      const full = resolveName(aliases, pool, who)
      // 同 `/scene`：性别常埋在 `基础档案.性别`，只读第一层会让名录上这个人「性别未知」，
      // 于是胸口微动那道「只对女性」的门永远过不去。摊平兜一次（≤3 层）。
      const gender = textOf(pickField(slot, ['性别', 'gender', 'sex', 'Gender']))
        || genderOfPerson(slot).value
      if (full && gender) genders[full] = gender
    }
    let player = textOf(vars && vars.playerName)
    if (!player) player = await playerNameOf(gameId).catch(() => '')
    const playerGender = textOf(vars && vars.playerGender)
    if (player) genders[player] = playerGender || '男'

    // 立绘张数要按「认出来的这个人」算：`小艾_angry.png` 和 `小艾·示例.png`
    // 在盘上是两个名字、两个人两个槽，但在这个人身上是同一套脸。
    const slotList = Array.from(figures.values()).filter(slot => slot && slot.name)
    const slotNames = slotList.map(slot => slot.name)
    const figureOf = (name) => {
      const want = String(name || '').toLowerCase()
      // 名单上的名字可能只是简称（小艾），图上存的是全名（小艾·示例）。把行名也解一遍：
      // 老目录里的图不算「这一局有谁」，但「这个人有几张图」还得按名字对上去。
      const full = resolveName(aliases, slotNames, name).toLowerCase()
      const members = slotList.filter((slot) => {
        const key = slot.name.toLowerCase()
        if (key === want || key === full) return true
        return resolveName(aliases, pool, slot.name).toLowerCase() === want
      })
      if (!members.length) return null
      const moods = new Set()
      for (const slot of members) {
        for (const mood of (slot.moods ? slot.moods.keys() : [])) moods.add(mood)
      }
      return { name: members[0].name, moods: moods.size }
    }
    const npcKeys = Object.keys(npc).filter(who => who && who !== '$meta')

    // 性别四层（2.56.6 起加入「立绘档」）：手填 > 变量 > 立绘档 > 卡里的介绍。
    // 面板上要能说清「这个字是谁给的」—— 不然用户看到「女」却不知道为什么，也不知道能改。
    const myGenders = await genderOverrideOf(gameId).catch(() => ({}))
    const cardGenders = await cardGendersOf(gameId).catch(() => ({}))
    const figureGenders = await figureGendersOf(gameId).catch(() => ({}))
    const genderLookup = (table, name) => {
      const full = String(name || '').trim()
      if (!full) return ''
      const short = full.split(/[·・]/)[0].trim()
      return normalizeGender((table && (table[full] || (short && table[short]))) || '')
    }
    const genderOf = (name) => {
      const mine = genderLookup(myGenders, name)
      if (mine) return { gender: mine, how: '手填' }
      const fromVars = genderLookup(genders, name)
      if (fromVars) return { gender: fromVars, how: '变量' }
      const fromFigure = genderLookup(figureGenders, name)
      if (fromFigure) return { gender: fromFigure, how: '立绘档' }
      const fromCard = genderLookup(cardGenders, name)
      if (fromCard) return { gender: fromCard, how: '卡里的介绍' }
      return { gender: '', how: '' }
    }

    const grouped = groupPeople(aliases, pool)
    const rows = []
    const seen = new Set()
    // 这一页只管「同一个 NPC 的几种写法」。下面三类都不算 NPC：
    //   · 旁白 / 叙述 / 系统提示 —— 配音里有音色，但没有实体，不会站上台；
    //   · 主角本人 —— 他不参与「多站一个人」，名字由 `/scene` 单独给；
    //   · 「你 / 我 / 玩家」这类代词 —— 是叙述视角，不是某个角色。
    const ignored = ignoredGhosts
    const skipName = (value) => {
      if (isGhostName(value)) return 'ghost'
      if (isPlayerWord(value)) return 'player'
      if (player && value.toLowerCase() === player.toLowerCase()) return 'player'
      return ''
    }
    const addRow = (name, list, inPool) => {
      const value = String(name || '').trim()
      if (!value) return
      const why = skipName(value)
      if (why) {
        // 只有「旁白」值得在页面上说一句（用户会疑惑它为什么有音色却不在这里）；
        // 主角/代词不列是理所当然的，不用解释。
        if (why === 'ghost' && !ignored.some(item => item.toLowerCase() === value.toLowerCase())) ignored.push(value)
        return
      }
      const lower = value.toLowerCase()
      if (seen.has(lower)) return
      seen.add(lower)
      const slot = figureOf(value)
      const sex = genderOf(value)
      rows.push({
        name: value,
        aliases: list,
        inPool: Boolean(inPool),
        gender: sex.gender,
        // 这个字从哪来的：'' / '手填' / '变量' / '立绘档' / '卡里的介绍'
        genderHow: sex.how,
        figure: slot ? slot.name : '',
        moods: slot ? slot.moods : 0,
        // 变量里用哪个写法在写这个人 —— 合并正确以后，这里应该只剩一个
        vars: npcKeys.filter(who => resolveName(aliases, pool, who).toLowerCase() === lower),
        isPlayer: false,
      })
    }
    // 先列「已经填过别名的」，再列池里还没归认的（也每人一行，正好给它们补别名）
    for (const row of grouped.rows) addRow(row.name, row.aliases, row.inPool)
    for (const name of grouped.loose) addRow(name, [], true)

    rows.sort((a, b) => {
      const rank = (item) => (item.aliases.length ? 0 : 2) + (item.figure || item.vars.length ? 0 : 1)
      if (rank(a) !== rank(b)) return rank(a) - rank(b)
      if (b.moods !== a.moods) return b.moods - a.moods
      return a.name.localeCompare(b.name, 'zh-Hans-CN')
    })

    let card = null
    try { card = await cardInfoOf(gameId) } catch { card = null }
    // 手填的人物介绍：面板上每人一个输入框，舞台弹层也读这一份
    let intros = {}
    try {
      const base = await varsBaseOf(gameId)
      if (base) {
        const manifest = await library.manifestOf(base)
        intros = (manifest && manifest.intros) || {}
      }
    } catch { intros = {} }
    return {
      ok: true,
      turn,
      intros,
      cardKey: card ? card.key : '',
      cardName: card ? (card.name || card.key) : '',
      player,
      playerGender: player ? (playerGender || '男') : '',
      // 被排除的名字（旁白 / 主角代词）：面板拿它说清楚「为什么这里没有旁白」
      ignored,
      people: rows,
      // 池子里一共几个名字、其中几个已经被别名收拢 —— 面板上一句话说得清「省了几个人」
      poolCount: pool.length,
      aliasCount: rows.reduce((sum, item) => sum + item.aliases.length, 0),
      aliasTable: aliases,
    }
  })

  /**
   * 自动拼「介绍」时看这些键 —— 只收**成段的话**。
   *
   * 以前这里连「职业 / 年龄 / 阵营 / 种族 / 关系」也算，于是单人页顶上会先出现
   * 「种族：人类 · 职业：学府学生 · 年龄：18 · 关系：同学」这样一段，底下
   * 「全部字段」再列一遍一模一样的东西。同一件事说两次，还占掉半屏。
   * 现在只留真正像「这是谁」的长文本字段，短属性交给字段表。
   */
  const INTRO_KEYS = [
    '介绍', '简介', '描述', '说明', '背景', '身份', '设定', '档案', '来历', '外貌', '备注',
  ]

  /** 一段文字够不够「像介绍」：够长，或者本身就带句读（短标签不算） */
  function looksLikeProse(text) {
    const value = String(text || '').trim()
    if (!value) return false
    return value.length >= 12 || /[。！？；，、\n]/.test(value)
  }

  /**
   * 点一个 NPC 弹出来的那张卡。
   *
   * 三路数据：变量里自动找的「介绍」、面板里手填的那段、以及这个人的全部变量字段。
   * 前两路分开返回，前端才知道哪段是卡里写的、哪段是人补的（改卡之后要能分清）。
   *
   * 变量里认不出这个人时也照常返回：性别 / 好感 / 别名还在，只是没有字段而已。
   * 那种情况恰恰是最需要手填介绍的。
   */
  /**
   * 两个写法是不是同一个人。
   *
   * `npc-info` 拿到的是**立绘 / 正文里的名字**（`林小雨`），而变量容器键
   * 常常是简称（`林小雨`）。以前只把容器键解析成正式名再比，方向是反的 ——
   * 简称永远比不过全名，于是点开人物卡一片空白（用户看到的「点了没反应」）。
   * 三个判据，任一成立就算同一个人：
   *   ① 完全一样（不分大小写）；
   *   ② 手填别名表里互相指向；
   *   ③ 「·」前面那截基名相同（林小雨 / 林小雨）。
   */
  function samePerson(table, a, b) {
    const A = textOf(a).toLowerCase()
    const B = textOf(b).toLowerCase()
    if (!A || !B) return false
    if (A === B) return true
    if (canonicalIn(table, a).toLowerCase() === B) return true
    if (canonicalIn(table, b).toLowerCase() === A) return true
    const bare = (value) => {
      const text = textOf(value)
      const cut = text.split('·')[0].trim()
      return (cut && cut.length >= 2 ? cut : text).toLowerCase()
    }
    const ba = bare(a)
    const bb = bare(b)
    return ba === B || bb === A || (ba.length >= 2 && ba === bb)
  }

  /* ---------------- 一个人节点长什么样 ----------------
   *
   * 卡跟卡不一样：有的把属性直接摊在名字底下（`小艾.年龄`），有的分成几块
   * （`小红.基础档案.年龄` / `小红.外貌档案.身高`）。以前人物卡只看**第一层的标量**，
   * 第二种卡点开就是一片空白 —— 只有名字和好感，还顶一句「变量里没找到」，
   * 明明年龄、身份、身高都在里头。
   *
   * 所以统一走「先摊平、再按名字找」：摊出来的键带上前缀（`基础档案.年龄`），
   * 找值的时候浅的优先（`性别` 摆在根上就压过 `外貌档案.性别`）。
   */

  /** 一个人节点往下最多钻几层：`基础档案`=2 层，`基础档案.身体`=3 层，再深多半是日志 */
  const PERSON_DEPTH_MAX = 3
  /** 一个人最多列几条 —— 有的卡把整个成长史塞在里头，不能无限铺开 */
  const PERSON_FIELD_MAX = 120
  const PERSON_NAME_KEYS = ['名字', '姓名', '名称', 'name', 'Name']
  const PERSON_GENDER_KEYS = ['性别', 'gender', 'sex', 'Gender']
  // 2.56.9：胸口微动要放过老人 / 儿童，得知道年龄（可能是数字 21，也可能是「中年」「老年」这种词）
  const PERSON_AGE_KEYS = ['年龄', '岁数', 'age', 'Age']

  /** mvu 拿 `$__META_EXTENSIBLE__$` 占位「这张表还能长」，它不是数据 */
  function isMetaText(text) {
    return /^\$__/.test(String(text || '').trim())
  }

  /** 一格的值 → 一行能看的字。数组把标量拼起来（`残魂、厉鬼`），对象 / 空 / 元标记给空串 */
  function displayValue(value) {
    if (value === null || value === undefined) return ''
    if (typeof value === 'boolean') return value ? '是' : '否'
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
    if (typeof value === 'string') {
      const text = value.trim()
      return !text || isMetaText(text) ? '' : text
    }
    if (Array.isArray(value)) {
      // 只有元标记的数组（`["$__META_EXTENSIBLE__$"]`）= 这张表还是空的，不当一条字段
      const real = value.filter(item => !(typeof item === 'string' && isMetaText(item)))
      if (!real.length) return ''
      const parts = real.map(item => displayValue(item)).filter(Boolean)
      if (parts.length) return parts.join('、')
      // 一堆对象：说清有几项，别装成没有这条
      return '[' + real.length + ' 项]'
    }
    return ''
  }

  /**
   * 把一个人的节点摊平成 `[{ key, path, group, value }]`。
   * `key` 是叶子键（`年龄`），`path` 带前缀（`基础档案.年龄`），`group` 是那口容器。
   */
  function flattenPerson(node, limit = PERSON_FIELD_MAX) {
    const out = []
    const walk = (obj, prefix, level) => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return
      for (const key of Object.keys(obj)) {
        if (out.length >= limit) return
        if (!key || key.startsWith('$')) continue
        const value = obj[key]
        const path = prefix ? prefix + '.' + key : key
        const here = level + 1
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          if (here < PERSON_DEPTH_MAX) walk(value, path, here)
          continue
        }
        const text = displayValue(value)
        if (!text) continue
        out.push({
          key: String(key),
          path,
          group: prefix,
          value: text.length > 300 ? text.slice(0, 300) + '…' : text,
        })
      }
    }
    walk(node, '', 0)
    return out
  }

  /** 在摊平的字段里按候选键名找一条：叶子键完全等于 > 包含 > 被包含；同档浅的优先 */
  function pickInFlat(fields, names) {
    const wants = (Array.isArray(names) ? names : [names])
      .map(item => String(item || '').toLowerCase())
      .filter(Boolean)
    let best = null
    for (const field of fields) {
      const leaf = String(field.key || '').toLowerCase()
      if (!leaf) continue
      let base = 0
      for (const want of wants) {
        if (leaf === want) { base = Math.max(base, 300); continue }
        if (leaf.includes(want)) base = Math.max(base, 200)
        else if (want.includes(leaf) && leaf.length >= 2) base = Math.max(base, 120)
      }
      if (!base) continue
      const level = String(field.path).split('.').length
      const score = base + Math.max(0, 40 - level * 8)
      if (!best || score > best.score) best = { field, score }
    }
    return best ? best.field : null
  }

  /** 性别可能埋在 `基础档案.性别` 里 —— 摊平后按名字找，顺手把路径也带回去（前端要跳过这行） */
  function genderOfPerson(node, flat) {
    if (!node) return { value: '', path: '' }
    const list = Array.isArray(flat) ? flat : flattenPerson(node, 40)
    const hit = pickInFlat(list, PERSON_GENDER_KEYS)
    return hit ? { value: hit.value, path: hit.path } : { value: '', path: '' }
  }

  /** 年龄可能埋在 `基础档案.年龄` 里 —— 跟性别同一条路：摊平后按名字找（2.56.9） */
  function ageOfPerson(node, flat) {
    if (!node) return { value: '', path: '' }
    const list = Array.isArray(flat) ? flat : flattenPerson(node, 40)
    const hit = pickInFlat(list, PERSON_AGE_KEYS)
    return hit ? { value: hit.value, path: hit.path } : { value: '', path: '' }
  }

  /** 这个人叫什么：先看根上的 `名字 / 姓名`，再看摊平后的（有的卡写在 `基础档案.名字` 里） */
  function personNameOf(node) {
    const direct = textOf(pickField(node, PERSON_NAME_KEYS))
    if (direct) return direct
    const hit = pickInFlat(flattenPerson(node, 60), PERSON_NAME_KEYS)
    return hit ? hit.value : ''
  }

  handle(`${name}/npc-info`, async (args = {}) => {
    const gameId = String(args.gameId || '') || lastGameId
    const who = String(args.name || '').trim()
    if (!who) throw new Error('没说要看哪个人')
    let turn = Number(args.turn) || 0
    if (!turn) turn = await latestTurn(gameId).catch(() => 0)

    const aliases = await aliasesOf(gameId).catch(() => ({}))
    const table = normalizeAliasTable(aliases)
    let vars = null
    try { vars = await varsOf(gameId, turn) } catch { vars = null }
    const npc = vars && vars.npc && typeof vars.npc === 'object' && !Array.isArray(vars.npc) ? vars.npc : {}
    const keys = Object.keys(npc).filter(key => key && key !== '$meta')
    // 变量里这个人写作什么：`林小雨` 还是 `林小雨`。
    // 容器键对不上时再看节点里的 `名字 / 姓名` —— 有的卡键是「NPC1」这种占位名。
    const varsName = keys.find((key) => {
      if (samePerson(table, key, who)) return true
      const slot = npc[key]
      if (!slot || typeof slot !== 'object' || Array.isArray(slot)) return false
      // 名字也可能在第二层（`小红.基础档案.名字`），所以摊平后找
      const named = personNameOf(slot)
      return Boolean(named) && samePerson(table, named, who)
    }) || ''
    const node = varsName ? npc[varsName] : null
    const flat = node && typeof node === 'object' && !Array.isArray(node) ? flattenPerson(node) : []

    const fields = flat.map(field => ({
      key: field.key,
      path: field.path,
      group: field.group,
      value: field.value,
    }))
    const autoParts = []
    const autoKeys = new Set()
    for (const field of flat) {
      // 只按**叶子键**认介绍：容器叫「基础档案」不代表里面每条都是介绍
      // （`外貌档案.胸围` 这种要是按前缀认，就被当成一段介绍了）
      if (!INTRO_KEYS.some(word => field.key.includes(word))) continue
      // 键像介绍、值却是「人类」「18」这种标签：不拼进介绍，留给「全部字段」
      if (!looksLikeProse(field.value)) continue
      autoKeys.add(field.path)
      autoParts.push(field.path + '：' + field.value)
    }

    const base = await varsBaseOf(gameId)
    let manual = ''
    if (base) {
      const manifest = await library.manifestOf(base).catch(() => null)
      const intros = (manifest && manifest.intros) || {}
      // 手填的介绍可能记在「点进来的那个名字」下，也可能记在变量里的名字下，两边都认
      manual = String(intros[who] || (varsName ? intros[varsName] : '') || '')
    }

    const stat = await statOf(gameId, turn).catch(() => null)
    const fixed = await varsFixedOf(gameId).catch(() => ({}))
    const affinity = buildHud(stat || null, { fixed, hidden: [], pinned: [] }).affinity
      .find(row => row.name && samePerson(table, row.name, who)) || null
    const genderHit = genderOfPerson(node, flat)
    const gender = genderHit.value

    return {
      ok: true,
      name: who,
      varsName,
      gender: gender || '',
      // 性别这一行埋在哪儿：前端拿它把「全部字段」里重复的那条跳掉
      genderKey: genderHit.path || '',
      affinity,
      aliases: Array.isArray(table[who])
        ? table[who]
        : (Array.isArray(table[varsName]) ? table[varsName] : []),
      manual,
      auto: autoParts.join('\n\n'),
      // 哪些字段已经被算进「介绍」了：前端可以少列一遍，也可能想标一下
      autoKeys: Array.from(autoKeys),
      fields,
    }
  })

  /** 性别排序档位：0 女 / 1 男 / 2 没写。`female` 里含 `male`，两条的顺序不能反。 */
  function genderRank(gender) {
    const text = String(gender || '').toLowerCase()
    if (!text) return 2
    if (/女|female|girl|woman|♀/.test(text)) return 0
    if (/男|male|boy|man|♂/.test(text)) return 1
    return 2
  }

  /**
   * 人物志名录：变量 `NPC` 树里认到的所有人，一次给全。
   *
   * 为什么不跟 `/scene` 一起下发：一层十几个人，每人性别/好感/别名背一遍，
   * 每层正文都要多带一份，而玩家一层未必点开一次。点圆钮的时候问一次就够。
   *
   * 排序：先女后男（没写性别的垫底），组内按好感从高到低，再按名字。
   * 主角不进来 —— 他是「我」，不是名录里的一个条目。
   */
  handle(`${name}/npc-roster`, async (args = {}) => {
    // 这里**不再**退回 lastGameId。面板只要在别的对话里开过一次，就会沿用那一局的
    // gameId；再叠上「最后结算的那一局」兜底，等于把错局的数据坐实 —— 曾经在
    // 某张卡里端出阿明·示例那十二个人。宁可回一句明说的空。
    const asked = String(args.gameId || '')
    if (!asked) {
      return { ok: false, reason: 'no-game', player: '', count: 0, people: [], note: '没认出这是哪一局：关掉面板重开一次就好' }
    }
    const gameId = asked
    let turn = Number(args.turn) || 0
    if (!turn) turn = await latestTurn(gameId).catch(() => 0)

    const aliases = await aliasesOf(gameId).catch(() => ({}))
    const table = normalizeAliasTable(aliases)
    let vars = null
    try { vars = await varsOf(gameId, turn) } catch { vars = null }
    const npc = vars && vars.npc && typeof vars.npc === 'object' && !Array.isArray(vars.npc) ? vars.npc : {}
    const playerName = textOf(vars && vars.playerName) || await playerNameOf(gameId).catch(() => '')

    // 变量里的键常是简称（林小雨），立绘 / 别名表里是全名（林小雨）。
    // 这里跟 `/scene` 的 present 用同一套解析 —— 名录里点开的人和台上站的是同一张脸。
    let fullNames = []
    try {
      fullNames = Array.from((await figureMap(gameId)).values()).map(slot => slot.name)
    } catch {
      fullNames = []
    }

    const stat = await statOf(gameId, turn).catch(() => null)
    const fixed = await varsFixedOf(gameId).catch(() => ({}))
    const affinityRows = buildHud(stat || null, { fixed, hidden: [], pinned: [] }).affinity

    const people = []
    for (const key of Object.keys(npc)) {
      if (!key || key === '$meta') continue
      const slot = npc[key]
      if (!slot || typeof slot !== 'object' || Array.isArray(slot)) continue
      // 混进 NPC 容器的「旁白」没有实体、「你 / 玩家」就是主角，都不是名录条目
      if (isGhostName(key) || isPlayerWord(key)) continue
      const named = textOf(pickField(slot, PERSON_NAME_KEYS)) || key
      if (playerName && samePerson(table, named, playerName)) continue
      const full = resolveName(aliases, fullNames, named) || named
      if (playerName && samePerson(table, full, playerName)) continue
      const row = affinityRows.find(item => item.name && samePerson(table, item.name, full)) || null
      people.push({
        name: full,
        varsName: key,
        // 性别也在第二层（`基础档案.性别`）：名录先女后男、卡片上的 ♀/♂ 都靠它
        gender: genderOfPerson(slot).value,
        affinity: row
          ? { num: typeof row.num === 'number' ? row.num : null, text: row.text || row.value || '' }
          : null,
      })
    }

    // 两个容器键可能指到同一个人（`林小雨` + `林小雨`）：只留第一条
    const seen = new Set()
    const unique = []
    for (const person of people) {
      const key = person.name.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      unique.push(person)
    }

    unique.sort((a, b) => {
      const ra = genderRank(a.gender)
      const rb = genderRank(b.gender)
      if (ra !== rb) return ra - rb
      const na = a.affinity && typeof a.affinity.num === 'number' ? a.affinity.num : null
      const nb = b.affinity && typeof b.affinity.num === 'number' ? b.affinity.num : null
      if (na === null && nb === null) return a.name.localeCompare(b.name, 'zh')
      if (na === null) return 1
      if (nb === null) return -1
      if (nb !== na) return nb - na
      return a.name.localeCompare(b.name, 'zh')
    })

    return { ok: true, player: playerName, count: unique.length, people: unique }
  })

  /** 手填这个人的介绍。传空串 = 删掉，回到只显示变量里那份。 */
  handle(`${name}/npc-set`, async (args = {}) => {
    const gameId = String(args.gameId || '') || lastGameId
    const who = String(args.name || '').trim()
    if (!who) throw new Error('没说这是哪个人')
    const base = await varsBaseOf(gameId)
    if (!base) throw new Error('还没开始一局游戏，没法按卡记介绍')
    const intro = String(args.intro || '').trim().slice(0, 1000)
    const intros = await library.updateManifest(base, (manifest) => {
      const table = manifest.intros && typeof manifest.intros === 'object' ? { ...manifest.intros } : {}
      if (intro) table[who] = intro
      else delete table[who]
      manifest.intros = table
      return table
    })
    return { ok: true, intro, intros }
  })

  /**
   * 给某个人记「男 / 女」（`gender` 传空 = 回到自动）。
   *
   * 存进 `manifest.genders`（按卡存，不按局）：性别是这个人的属性，换一局玩还是同一个人。
   * 为什么值得一个专门接口 —— 有的剧本卡那种卡整张表没有性别字段，舞台只能给每个
   * 没立绘的人发「通用档」的图，用户看到的就是「明明她是女的，怎么用了这张男路人」。
   * 这个字是**用户亲自点的**，所以优先级压过变量和卡的介绍。
   */
  handle(`${name}/gender-set`, async (args = {}) => {
    const gameId = String(args.gameId || '') || lastGameId
    const who = String(args.name || '').trim()
    if (!who) throw new Error('没说这是哪个人')
    const base = await varsBaseOf(gameId)
    if (!base) throw new Error('还没开始一局游戏，没法按卡记性别')
    const gender = normalizeGender(args.gender)
    const genders = await library.updateManifest(base, (manifest) => {
      const table = manifest.genders && typeof manifest.genders === 'object' ? { ...manifest.genders } : {}
      if (gender) table[who] = gender
      else delete table[who]
      manifest.genders = table
      return table
    })
    // 缓存要当场清：不清的话最多 4 秒内舞台还在用旧的那份
    genderOverrideCache.delete(String(args.gameId || '') || lastGameId)
    return { ok: true, gender, genders }
  })

  /**
   * 给某个正式名设一组别名。`aliases` 是完整的一组，传空数组 = 这个人没有别名了。
   *
   * 合并语义（用户真正想做的事是「这两个名字是一个人」）：
   * 被加进别名的那个名字，如果它自己原来也是一条正式名（带着别名），
   * 它那一串要跟着并过来，而不是留成一条孤儿记录 —— 否则 `小艾` 既在
   * `小艾·示例` 的别名里、又自己还挂着 `Amy`，改完仍然认不全。
   */
  handle(`${name}/alias-set`, async (args = {}) => {
    const gameId = String(args.gameId || '') || lastGameId
    const canonical = String(args.name || '').trim()
    if (!canonical) throw new Error('没说这是哪个人')
    const base = await varsBaseOf(gameId)
    if (!base) throw new Error('还没开始一局游戏，没法按卡记别名')

    const wanted = (Array.isArray(args.aliases) ? args.aliases : [])
      .map(item => String(item === null || item === undefined ? '' : item).trim())
      .filter(Boolean)

    const table = await library.updateManifest(base, (current) => {
      const next = normalizeAliasTable(current.aliases)
      const list = []
      const pushAlias = (name) => {
        const value = String(name || '').trim()
        if (!value) return
        if (value.toLowerCase() === canonical.toLowerCase()) return
        if (list.some(item => item.toLowerCase() === value.toLowerCase())) return
        list.push(value)
        // 这个名字自己原来是一条正式名 → 它的人和别名都并进当前这个人
        const old = Object.keys(next).find(key => key.toLowerCase() === value.toLowerCase())
        if (old) {
          const carried = Array.isArray(next[old]) ? next[old].slice() : []
          delete next[old]
          carried.forEach(pushAlias)
        }
      }
      wanted.forEach(pushAlias)

      // 一个人只能属于一个正式名：把它从别处摘掉（含它自己原来的记录）
      for (const key of Object.keys(next)) {
        next[key] = (next[key] || []).filter(item => {
          const lower = String(item).toLowerCase()
          if (lower === canonical.toLowerCase()) return false
          return !list.some(alias => alias.toLowerCase() === lower)
        })
        if (!next[key].length) delete next[key]
      }
      if (list.length) next[canonical] = list
      else delete next[canonical]
      current.aliases = next
      return next
    })

    // 认人方式变了，这一局的场景结果（在场的人、性别表）就得重算
    forgetAliases(base)
    forgetVars(gameId, base)
    return { ok: true, aliasTable: table }
  })

  // 立绘：<角色名>_<情绪>.png，或者只有一张就 <角色名>.png。
  // 三级来源，先来的赢：本卡 → 通用 _shared → 老目录（平铺，升级前的图还在这里）。
  // 丢图进目录就生效，不用进 UI 一张张传；UI 里传的 sprites 仍然会被这里盖过。
  let figureFiles = { at: 0, map: null, key: '', stamp: -1, bind: -1, player: '', onlyCard: null }
  async function figureMap(gameId) {
    const card = await cardInfoOf(gameId || lastGameId).catch(() => null)
    const cardKey = card ? card.key : ''
    const now = Date.now()
    // 主角名也算缓存键：同一张卡开两个会话、一个演小刚一个演常，
    // 只按卡 key 缓存会把上一局绑来的那张脸端给这一局。
    const bindPlayer = cardKey ? await bindPlayerOf(gameId || lastGameId) : ''
    const onlyCard = await assetsOnlyCard()
    if (figureFiles.map && figureFiles.key === cardKey && figureFiles.stamp === assetStamp
      && figureFiles.bind === bindStamp && figureFiles.player === bindPlayer
      && figureFiles.onlyCard === onlyCard
      && now - figureFiles.at < 3000) {
      return figureFiles.map
    }

    const sources = []
    if (cardKey) sources.push({ dir: join(library.root, cardKey, KINDS.figure), rel: `${LIB_REL}/${cardKey}/${KINDS.figure}`, own: true })
    // 下面两处是**所有卡共用**的，不属于这一张卡：通用库 `_shared/立绘`，以及升级前
    // 平铺在 `assets/立绘` 的老目录。图照扫 —— 舞台、立绘张数都还要用它兜底 —— 但
    // `own: false` 让「这一局有谁」别把它们算进去：否则阿强那局会把阿明卡的人物
    // （小艾·示例、熊守、莫里斯…）端上来，面板写「这一局有 12 个 NPC」。
    // 2.59.0：素材来源选「仅本卡」时这两处都不扫（通用库不参与，老目录也不参与）。
    if (!onlyCard) {
      sources.push({ dir: join(library.sharedDir, KINDS.figure), rel: `${LIB_REL}/_shared/${KINDS.figure}`, own: false })
      sources.push({ dir: join(HERE, FIGURE_DIR), rel: FIGURE_REL, own: false })
    }

    const map = new Map()
    for (const source of sources) {
      // 立绘底下分 男 / 女 / 通用 三档，档底下还能再分服装套（立绘/女/校服/小艾.png），
      // 老库还可能平铺在根目录 —— 这些都当**同一个来源**扫。
      // 顺序是 根 → 男 → 女 → 通用 → 根下的套 → 各档下的套：
      // 默认套（根和三档）先占住同名同情绪的位置，于是「通用」自然成了兜底；
      // 套里的是独立格子，跟默认套不抢。
      // 放在同一来源里而不是拆成几层，是为了让下面「同扩展名先到先得」那条规则照旧生效。
      const entries = []
      const pushDir = async (dir, sub) => {
        let names = []
        try { names = await readdir(dir) } catch { names = [] }
        for (const entry of names.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))) entries.push({ entry, sub })
      }
      await pushDir(source.dir, '')
      for (const sub of FIGURE_SUBS) {
        const at = join(source.dir, sub)
        await pushDir(at, sub)
        for (const outfit of await library.outfitDirsOf(at)) await pushDir(join(at, outfit), `${sub}/${outfit}`)
      }
      for (const outfit of await library.outfitDirsOf(source.dir)) await pushDir(join(source.dir, outfit), outfit)
      const images = entries.filter(item => IMAGE_EXT.includes(extname(item.entry).toLowerCase()))
      // 一轮里先记「组」，再让「细分情绪」盖过去：
      // 只有 小艾_angry.png 时所有生气类都用它；再加一张 小艾_annoyance.png，
      // 只有烦躁那句换图，其它生气场面仍然用 angry 那张。
      const groups = []
      const exact = []
      for (const { entry, sub } of images) {
        const parsed = parseFigureName(parse(entry).name.trim())
        if (!parsed.character) continue
        const key = parsed.character.toLowerCase()
        if (!map.has(key)) {
          map.set(key, { name: parsed.character, moods: new Map(), outfits: new Map(), own: source.own !== false })
        }
        const rel = sub ? `${source.rel}/${sub}/${entry}` : `${source.rel}/${entry}`
        const item = { key, rel, entry, parsed, outfit: outfitOfSub(sub) }
        if (parsed.mood && parsed.mood !== '默认' && parsed.mood !== parsed.group) exact.push(item)
        else if (parsed.group) groups.push(item)
        else groups.push({ ...item, parsed: { ...parsed, group: '默认' } })
      }
      const put = (list, moodKey) => {
        for (const item of list) {
          const slot = map.get(item.key)
          // 有套名就写进这套的格子，没有才写默认套。两边的键都是情绪，互不影响
          let bucket = slot.moods
          if (item.outfit) {
            if (!slot.outfits.has(item.outfit)) slot.outfits.set(item.outfit, new Map())
            bucket = slot.outfits.get(item.outfit)
          }
          const previous = bucket.get(moodKey(item))
          if (!previous) { bucket.set(moodKey(item), item.rel); continue }
          // 同一级里同名不同扩展名：按 IMAGE_PREFER 挑一个稳定的
          if (!previous.startsWith(source.rel)) continue
          const rankNew = IMAGE_PREFER.indexOf(extname(item.entry).toLowerCase())
          const rankOld = IMAGE_PREFER.indexOf(extname(previous).toLowerCase())
          if (rankNew >= 0 && (rankOld < 0 || rankNew < rankOld)) bucket.set(moodKey(item), item.rel)
        }
      }
      put(groups, item => (item.parsed.group === '默认' ? '默认' : item.parsed.group))
      put(exact, item => item.parsed.mood)
    }

    // 扫描完、进缓存之前合并绑定 —— 这是全插件**唯一**一处改「谁长什么样」。
    // 之后舞台取图、头像裁头、胸口标定的图列表、换装认套，读的都是这同一份 map，
    // 所以绑一次四处一起变，不需要在别处再写一遍。
    const bindDoc = await bindDocLoad().catch(() => null)
    applyBinds(map, bindDoc, { cardKey, player: bindPlayer, cardOnly: onlyCard })

    figureFiles = { at: now, map, key: cardKey, stamp: assetStamp, bind: bindStamp, player: bindPlayer, onlyCard }
    return map
  }

  /**
   * 路人池：正文里冒出来、但认不出是谁的角色（教习、摊主、卫兵、路人学生…）从这里抽一张。
   *
   * 2.10.4 起从「立绘」里独立出来，成为库里的第七类 `路人/`，下分 男 / 女 / 通用：
   *   本卡 `library/<卡>/路人/{男,女,通用}` → `library/_shared/路人/{男,女,通用}` →
   *   老目录 `assets/立绘/通用/{男,女}`（升级前的写法，只读兜底，老用户图不丢）
   *
   * 跟「立绘」的区别：立绘按**文件名里的角色名**匹配，名字对不上就用不了；
   * 这里的图谁都能抽，只看性别。放在立绘里当第 4 档也行，但那样「认不出的人」和
   * 「某个具体角色」会混在同一堆文件里，分不清哪张能乱用。
   */
  let genericFiles = { at: 0, map: null, key: '', stamp: -1, onlyCard: null }
  async function genericFigureMap(gameId) {
    const card = await cardInfoOf(gameId || lastGameId).catch(() => null)
    const cardKey = card ? card.key : ''
    const now = Date.now()
    const onlyCard = await assetsOnlyCard()
    if (genericFiles.map && genericFiles.key === cardKey && genericFiles.onlyCard === onlyCard
      && genericFiles.stamp === assetStamp && now - genericFiles.at < 3000) {
      return genericFiles.map
    }
    const roots = []
    if (cardKey) roots.push({ dir: join(library.root, cardKey, KINDS.pool), rel: `${LIB_REL}/${cardKey}/${KINDS.pool}` })
    if (!onlyCard) {
      roots.push({ dir: join(library.sharedDir, KINDS.pool), rel: `${LIB_REL}/_shared/${KINDS.pool}` })
      roots.push({ dir: join(HERE, GENERIC_DIR), rel: GENERIC_REL })
    }

    const map = { all: [], 男: [], 女: [], 通用: [] }
    for (const root of roots) {
      for (const sub of ['', '男', '女', '通用']) {
        const dir = sub ? join(root.dir, sub) : root.dir
        const rel = sub ? `${root.rel}/${sub}` : root.rel
        let entries = []
        try { entries = await readdir(dir) } catch { entries = [] }
        const key = sub || 'all'
        for (const entry of entries) {
          if (!IMAGE_EXT.includes(extname(entry).toLowerCase())) continue
          const url = `${rel}/${entry}`
          // 同一个文件在多个来源里只留一次（本卡图可能同时被 _shared 的链接看到）
          if (!map[key].includes(url)) map[key].push(url)
        }
        map[key].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
      }
    }
    genericFiles = { at: now, map, key: cardKey, stamp: assetStamp, onlyCard }
    return map
  }

  handle(`${name}/figures`, async (args = {}) => {
    const map = await figureMap(args.gameId)
    const figures = {}
    // 「这人这张脸是绑来的，原来是谁」：界面要显示「← 王小明」，
    // 前端合并别名时也要拿它当保护名单（不然简称会被并进全名，绑的脸当场丢）
    const bound = {}
    for (const slot of map.values()) {
      const moods = {}
      for (const [mood, file] of slot.moods) moods[mood] = file
      // 服装套直接拼进键：`校服:joy`、`校服:默认`。不另开一层结构，是因为前端合并别名时
      // 是按「名字 → 一张扁平的情绪表」整块搬的（mergeFigureSlots），多嵌一层就得在那边
      // 再写一套重定向；拼键的话它天生跟着一起搬。套名里不可能有冒号（isOutfitName 挡着），
      // 所以「键里有冒号 = 套里的图」这个判断永远准。
      if (slot.outfits && slot.outfits.size) {
        for (const [outfit, table] of slot.outfits) {
          for (const [mood, file] of table) moods[`${outfit}:${mood}`] = file
        }
      }
      figures[slot.name] = moods
      if (slot.bound) bound[slot.name] = slot.bound
    }
    // 套表（套名 → 出现在哪些地点）跟图一起下发：前端算「这层穿哪套」时不用再问一次。
    // 认不到卡（刚开局、卡还没认领）就退回通用库那份 —— 别让「认不出哪张卡」连累服装功能。
    let table = {}
    let cardKey = ''
    try {
      const card = await cardInfoOf(args.gameId || lastGameId)
      cardKey = card && card.key ? card.key : ''
      const onlyCard = await assetsOnlyCard()
      table = await library.outfitsOf(cardKey || (onlyCard ? '' : 'shared'), { mergeShared: !onlyCard })
    } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:4043）：', __err) }
    // 绑定原样回一份：界面要区分「没绑」「绑了但图不在了」—— 后者得提示重绑，
    // 不能显示成「没有立绘」，否则用户会以为记录丢了。
    let bind = { cardKey, player: null, people: {} }
    if (cardKey) {
      const card = bindCardOf(await bindDocLoad().catch(() => null), cardKey)
      bind = {
        cardKey,
        player: card && card.player ? card.player : null,
        people: card && card.people ? card.people : {},
      }
    }
    // 路人标签（2.56.0）：每张路人图「是什么人 / 什么世界 / 地域」，手动覆盖优先，否则从文件名拆。
    // 这个接口多半被频繁调用，读一次 vn-look.json 就够（几 KB）。
    let lookDoc = { tags: {}, cards: {} }
    try { lookDoc = await readLookDoc() } catch { lookDoc = { tags: {}, cards: {} } }
    const lookCard = (cardKey && lookDoc.cards && lookDoc.cards[cardKey]) || { world: '', region: '' }
    const genericMap = await genericFigureMap(args.gameId)
    const lookTags = {}
    const lookUrls = Array.from(new Set([]
      .concat(genericMap.all || [], genericMap['男'] || [], genericMap['女'] || [], genericMap['通用'] || [])))
    for (const url of lookUrls) {
      const tag = lookTagsOfUrl(url, lookDoc)
      if (lookTagWords(tag).length) lookTags[url] = tag
    }
    const generic = {
      ...genericMap,
      tags: lookTags,
      // 卡的默认题材 / 地域（素材页「路人」里设的）。没设 = 空串，不参与冲突
      card: { world: lookCard.world || '', region: lookCard.region || '' },
      // 词表随图一起下发：前端的 look / 地点归一化用同一份，不在前端再抄一遍词
      vocab: LOOK_VOCAB,
      gameId: String(args.gameId || lastGameId || ''),
    }
    return { count: map.size, figures, table, generic, bound, bind }
  })

  /**
   * 立绘绑定：这张卡里，主角或某个 NPC 改用谁的立绘。
   *
   * 三种调用（跟 `option-rule` 同一套形状）：
   *   · 只带 gameId        → 只读：现在谁绑了谁、目标还在不在；
   *   · 带 slot + to       → 存（`to` = 槽名，或行人池里那张图的路径）；
   *   · 带 slot + clear    → 解除（删掉这一条，原图立刻回来）。
   *
   * 为什么保存前要校验目标：绑定存的是**槽名**，目标被删/改名以后这条记录就成了悬空的。
   * 存的时候挡住它，比存进去再让舞台静默失联好 —— 后者用户会以为是「插件不认这张图」。
   */
  handle(`${name}/figure-bind`, async (args = {}) => {
    const gameId = String(args.gameId || lastGameId || '')
    let info = null
    try { info = await cardInfoOf(gameId) } catch { info = null }
    const cardKey = info && info.key ? info.key : ''

    const snapshotOf = async () => {
      const card = cardKey ? bindCardOf(await bindDocLoad().catch(() => null), cardKey) : null
      return {
        cardKey,
        player: card && card.player ? card.player : null,
        people: card && card.people ? card.people : {},
      }
    }

    const slot = typeof args.slot === 'string' ? args.slot.trim() : ''
    if (!slot) {
      const bind = await snapshotOf()
      return { ok: true, bind, ...(await bindStateOf(gameId, bind)) }
    }
    if (!cardKey) return { ok: false, error: '认不出这是哪张卡，绑定要按卡存 —— 先进游戏跑一轮再试' }

    const clear = args.clear === true || args.to === null || args.to === ''
    if (!clear) {
      const to = typeof args.to === 'string' ? args.to.trim() : ''
      if (!to) return { ok: false, error: '没说要绑给谁' }
      const kind = args.kind === 'pool' ? 'pool' : 'figure'
      if (kind === 'figure') {
        const map = await figureMap(gameId)
        const want = to.toLowerCase()
        const found = Array.from(map.values()).some(s => String(s.name || '').toLowerCase() === want)
        if (!found) return { ok: false, error: '库里没有「' + to + '」的立绘，先确认这张图还在不在' }
      } else if (/^(https?:)?\/\//i.test(to) || to.includes('..')) {
        return { ok: false, error: '路人图只认素材库里的路径' }
      }
      // 串行写：两次「读-改-写」并发时后写的那份会把前一份盖掉（跟标定、规则同一套）
      const job = bindChain.then(async () => {
        const doc = await bindDocLoad()
        return bindDocSave(bindPatch(doc, cardKey, slot, {
          to,
          kind,
          ...(typeof args.from === 'string' && args.from.trim() ? { from: args.from.trim() } : {}),
        }))
      })
      bindChain = job.catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:4135）：', __err) })
      const next = await job
      const bind = await snapshotOf()
      return { ok: true, bind, saved: true, ...(await bindStateOf(gameId, bind)) }
    }

    const job = bindChain.then(async () => {
      const doc = await bindDocLoad()
      return bindDocSave(bindPatch(doc, cardKey, slot, null))
    })
    bindChain = job.catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:4145）：', __err) })
    await job
    const bind = await snapshotOf()
    return { ok: true, bind, cleared: true, ...(await bindStateOf(gameId, bind)) }
  })

  /**
   * 绑定现在的落地情况：哪几条真的挂上了、哪几条目标不在了。
   *
   * 单独拆出来是因为「绑了但图没了」和「压根没绑」在界面上是两句不同的话 ——
   * 前者要提示重绑，后者只是「没有立绘」。混成一句用户会以为记录丢了。
   */
  async function bindStateOf(gameId, bind) {
    const card = bind && bind.cardKey ? bindCardOf(await bindDocLoad().catch(() => null), bind.cardKey) : null
    const list = bindListOf(card)
    if (!list.length) return { applied: [], missing: [] }
    let map = new Map()
    try { map = await figureMap(gameId) } catch { map = new Map() }
    const applied = []
    const missing = []
    const player = bind && bind.cardKey ? await playerNameOf(gameId).catch(() => '') : ''
    for (const { slot, entry } of list) {
      const name = slot === 'player' ? player : slot
      // 主角名读不到：这条既不算挂上也不算丢了 —— 只是还没到时候
      if (!name) continue
      const want = name.toLowerCase()
      const hit = map.get(want)
      const ok = entry.kind === 'pool' ? Boolean(hit) : Boolean(hit && hit.bound === entry.to)
      if (ok) applied.push({ slot: name, to: entry.to, kind: entry.kind })
      else missing.push({ slot: name, to: entry.to, kind: entry.kind })
    }
    return { applied, missing }
  }

  // 结算后变量可能变了，丢掉这一局的场景缓存
  try {
    if (typeof ctx.tavern.onTurnSettled === 'function') {
      ctx.tavern.onTurnSettled(({ gameId, turn }) => {
        // 记住这一局，控制台靠它读到运行时新生成的角色
        if (gameId) lastGameId = String(gameId)
        const prefix = `${gameId}:`
        for (const key of [...sceneResults.keys()]) {
          if (key.startsWith(prefix)) sceneResults.delete(key)
        }
        // 角色表变了（模型可能新加了 NPC），性别的按轮缓存也丢掉
        if (gameId) genderCache.delete(String(gameId))
        // 2.56.1：结算写完了 —— 推一条让页面立刻重问地点 / 标注 / 换装 / 配乐（变量这时才读得到）
        if (gameId && turn) void pushTurnFeed(gameId, turn, 'settled')
      })
    }
  } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:4195）：', __err) }


  // ---------- 预热：让框架先把这一轮的句子合成好 ----------
  // ctx.tavern.synthesizeSpeech 就是朗读本身走的那个函数（speakLine），
  // 写的是同一份语音缓存。所以这里不需要实现任何 TTS，也不需要知道玩家选了哪个渠道。
  const warmJobs = new Map()
  const WARM_KEEP = 12
  // 自动预热默认关：它是纯 GPU 开销，生成完一层要在后台逐句合成几十秒，
  // 跟界面抢显卡，表现就是正文卡得拖不动。开关在配音面板「提前合成」。
  let prewarmAuto = false

  /**
   * 预热一批句子（后备路线：只有宿主的朗读渠道时才走这里）。
   *
   * ⚠️ 正常情况**不该走到这个函数**。2026-11-20 查出来的「语音 16/16 ✓，文件数还在涨」
   * 就是它：`ctx.tavern.synthesizeSpeech` 的缓存键由宿主算，而逐句朗读走配音插件自己算的键，
   * 同一句话被两个写入口各存一份，谁也命中不了谁，宿主那份还不受「连旁白一起念」约束。
   * 现在预热由**前端直接调配音插件**（`dsh-tavern-voice/warm`，见 client.js）；只有当配音插件
   * 没装 / 老版本没有那个接口时，才退回这里，纯宿主朗读的用户不至于一句都不预热。
   *
   * 为什么会退到后端来兜：插件拿到的 `ctx.tavern` 只有 `service`（`ctx.provide('tavern', pluginApi.service)`），
   * 里面有 synthesizeSpeech，但**没有 callHandler** —— 后端没法跨插件调用，只能由前端发起。
   */
  function startWarm(gameId, key, lines) {
    const job = { key, total: lines.length, done: 0, at: 0, running: true, hits: 0, slow: 0, msSum: 0, aborted: '' }
    warmJobs.set(key, job)
    while (warmJobs.size > WARM_KEEP) {
      const oldest = warmJobs.keys().next().value
      if (oldest === key) break
      warmJobs.delete(oldest)
    }
    void (async () => {
      for (const line of lines) {
        const text = String((line && line.text) || '').trim()
        if (!text) { job.done += 1; job.at = job.done; continue }
        const started = Date.now()
        try {
          const result = await ctx.tavern.synthesizeSpeech({
            gameId,
            speaker: String((line && line.speaker) || ''),
            text,
            emotion: String((line && line.emotion) || 'neutral'),
            narration: Boolean(line && line.narration === true),
          })
          // null = 配音关着 / 渠道是浏览器朗读 / 旁白没设声音，这句本来就不会出声
          if (!result || !result.url) job.hits += 1
        } catch (error) {
          job.aborted = String((error && error.message) || error)
        }
        job.msSum += Date.now() - started
        job.done += 1
        job.at = job.done
      }
      job.running = false
    })()
    return { key, total: job.total }
  }

  handle(`${name}/prewarm`, async (args = {}) => {
    const gameId = String(args.gameId || '')
    const key = String(args.key || '')
    const lines = Array.isArray(args.lines) ? args.lines : []
    if (!gameId || !key || !lines.length) return { known: false }
    return startWarm(gameId, key, lines)
  })

  // 台词标注一保存就预热，跟玩家选了哪种正文样式无关。
  // 以前预热写在视觉小说视图里：切回内置样式视图不挂载，就一句都不预热，点朗读每句现合成。
  // speaker 必须用标注里的短名 —— speakLine 把原始名字直接写进缓存键，
  // 用全名预热、用短名朗读，永远命不中同一份缓存。
  try {
    if (typeof ctx.tavern.onCastAnnotated === 'function') {
      ctx.tavern.onCastAnnotated((payload) => {
        const gameId = payload && payload.gameId
        if (gameId) lastGameId = String(gameId)
        if (!prewarmAuto) return
        const turn = Number(payload && payload.turn) || 0
        const version = String((payload && payload.textVersion) || '')
        const rows = Array.isArray(payload && payload.lines) ? payload.lines : []
        const lines = rows
          .map(row => ({
            speaker: String((row && row.speaker) || ''),
            text: String((row && row.quote) || '').trim(),
            emotion: String((row && row.emotion) || 'neutral'),
            narration: false,
          }))
          .filter(row => row.text)
        if (!gameId || !lines.length) return
        // 配音插件装着的时候**这条服务端预热必须让路**：它只会用宿主合成器，
        // 写的是宿主键，而逐句朗读走配音插件的键 —— 白合成一份永远命中不了的音频。
        // 那条路改由前端发起（`dsh-tavern-voice/warm`），前端在正文一挂载就会发。
        if (voicePluginSeen) return
        startWarm(String(gameId), `cast|${gameId}|${turn}|${version}`, lines)
      })
    }
  } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:4291）：', __err) }

  handle(`${name}/prewarm-mode`, async (args = {}) => {
    if (args && args.on !== undefined) prewarmAuto = Boolean(args.on)
    return { on: prewarmAuto }
  })

  handle(`${name}/prewarm-progress`, async (args = {}) => {
    const job = warmJobs.get(String(args.key || ''))
    if (!job) return { known: false }
    return {
      known: true,
      done: job.done,
      at: job.at,
      total: job.total,
      running: job.running,
      hits: job.hits,
      slow: job.slow,
      msSum: job.msSum,
      aborted: job.aborted,
    }
  })

  // ---------- 台词标注：谁在说话、什么情绪 ----------
  //
  // 这块以前是靠 Tavern 官方的「对话头像」标注（registerTurnView 的 input.lines）。
  // 官方那套要玩家自己打开「对话头像」，而且一开每句台词就单独渲染一行，楼层多了会卡。
  // 现在改成两路：
  //
  //   外部（装了配音插件）→ 不注册任何结算工具，客户端直接 callHost 读它的 cast-lines。
  //                        同一层只标一次，不会因为两个插件各标一遍而多花 token。
  //   自己（没装配音插件）→ 在本插件里注册 settlementSection + settlementTool，
  //                        用同一份解析内核（script.mjs）标，质量与配音插件一致。
  //
  // 探测用文件系统：同机、插件目录名固定，比任何运行时接口都可靠。
  // 探错了也不致命 —— 客户端读不到就走自标，最多多标一轮。
  // 测试可以用 DSH_VN_VOICE_DIR 指到一个假插件目录（放一个空 index.mjs + .tavern-disabled
  // 就能验证「目录在但被禁用」），不要动真实的配音插件。生产环境不设这个变量。
  const VOICE_PLUGIN_DIR = String(process.env.DSH_VN_VOICE_DIR || '').trim() || join(HERE, '..', 'dsh-tavern-voice')
  let configRaw = {}
  // 2.62.0：config.json 搬去 data/tavern-visual-novel/config.json；旧位置只读兜底
  configRaw = (() => {
    for (const file of [join(VN_DIR, 'config.json'), join(HERE, 'config.json')]) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        if (parsed && typeof parsed === 'object') return parsed
      } catch { /* 试下一个 */ }
    }
    return {}
  })()
  let annotatePref = 'auto'
  {
    const wanted = String((configRaw && configRaw.annotate) || '')
    if (wanted === 'auto' || wanted === 'self' || wanted === 'external') annotatePref = wanted
  }
  // 模型配乐的总开关（2.57.0 起可以在配乐页运行时开关，不用改 config.json 重启）。
  // 这里只是**默认值**：data/vn-music.json 里的 on 是 boolean 时压过它。
  // 关掉时：/audio-plan 回 has:false（客户端退回按地点 + 情绪自己挑）、
  // 段落不发（空串被宿主丢掉）、vn_audio_submit 不在工具清单里。
  const musicPlanConfigOn = !/^(off|false|0|no)$/i.test(String((configRaw && configRaw.musicPlan) ?? 'on'))
  let musicOnCache = { at: 0, on: musicPlanConfigOn }
  async function musicPlanOn() {
    const now = Date.now()
    if (now - musicOnCache.at < 1500) return musicOnCache.on
    let pref = null
    try { pref = await readMusicOn() } catch { pref = null }
    const on = typeof pref === 'boolean' ? pref : musicPlanConfigOn
    musicOnCache = { at: now, on }
    return on
  }

  // 「配音插件在不在」不能只看目录里有没有 index.mjs。
  // 宿主禁用插件的方式是在插件目录里放一个 `.tavern-disabled` 文件 —— 代码原封不动、
  // 只是不加载（宿主 lib/domain/user-plugins.js:165）。只看 index.mjs 的话，禁用时这里
  // 仍判 external（本插件不注册自标），配音那头也没被加载（不注册标注）→ 两边都不标，
  // 全楼层退化成前端猜说话人；而前端问 /state 得到的却是 missing，两边说法还打架。
  // 另外加载失败（.tavern-status.json 里 ok:false）同样没注册。
  const voicePluginDisabled = (() => {
    try { return existsSync(join(VOICE_PLUGIN_DIR, '.tavern-disabled')) } catch { return false }
  })()
  const voicePluginSeen = (() => {
    try {
      if (voicePluginDisabled) return false
      if (!existsSync(join(VOICE_PLUGIN_DIR, 'index.mjs'))) return false
      // 状态文件是宿主加载完写的；ok:false = 上次启动没加载成功，等于没注册标注
      const statusFile = join(VOICE_PLUGIN_DIR, '.tavern-status.json')
      if (existsSync(statusFile)) {
        const status = JSON.parse(readFileSync(statusFile, 'utf8'))
        if (status && status.ok === false) return false
      }
      return true
    } catch { return false }
  })()

  const annotateMode = annotatePref === 'auto'
    ? (voicePluginSeen ? 'external' : 'self')
    : annotatePref

  console.info(`[dsh-tavern-visual-novel] 台词标注来源：${annotateMode === 'external'
    ? '配音插件（不重复注册）'
    : '本插件自己标'}｜解析内核 ${SYNC_VERSION}`)

  /**
   * 【提交顺序】。配音插件里有一份同样的话，这里是视觉小说自己标台词时用的版本。
   *
   * 起因：mvu_submit_update 一成功宿主就把「本轮结算已完成」立起来，同批里排在它后面
   * 的插件工具会被逐个拒绝。插件工具在清单里按名字字母序排（mvu 是 m 开头，vn_ 在后），
   * 模型照清单顺序排同批调用就会踩中。文案改不了排序，只能让变量不出现在第一批里。
   */
  const VN_ORDER_NOTE = [
    '【提交顺序｜必须分两批，不要合并进同一次 tool call】',
    '第 1 批：只交标注 —— 调用 vn_cast_submit（本轮有配乐任务时，把 vn_audio_submit 放进同一批），交完立刻停下等结果。',
    '第 2 批：先 posture_submit，最后 mvu_submit_update。',
    'mvu_submit_update 一成功，本轮结算立即封盘，之后再调插件工具会被拒绝，这一层的标注、配音、',
    '配乐会整批丢失且无法补回。所以它必须是最后一步，绝不能和第 1 批的工具出现在同一次 tool call 里。',
  ].join('\n')

  /** 给模型的【本轮台词】清单。与配音插件 buildSection 同格式，只是工具名不同 */
  /**
   * 给模型的【本轮台词】清单。与配音插件 buildSection 同格式，只是工具名不同。
   * 2.56.0 起可带 `lookNames`（这一局有专属立绘的人）：告诉模型哪些人不用填 look。
   * 不带名单也能用（只写通用说法，插件收到后照样按名单丢）。
   */
  function buildSection(quotes, lookNames) {
    if (!quotes.length) return ''
    const known = (Array.isArray(lookNames) ? lookNames : [])
      .map(name => String(name || '').trim()).filter(Boolean).slice(0, 40)
    const head = [
      '【本轮台词】',
      '下面是本轮正文里出现的台词，按顺序编号。请判断每一句是谁说的、带什么情绪，',
      '然后调用 vn_cast_submit 一次交回来（不用重复台词内容，只给编号与判断）。',
      '说话人写正文里实际用的称呼；叙述 / 旁白 / 不是人说的话一律写「旁白」。',
      '',
      '【临时路人的样子（looks，可选）】',
      '本层台词里如果有不在名单里的临时路人（店员、卫兵、老人、学生、小贩、路人…），在 vn_cast_submit 里另外带一个 looks 数组，每人一条 { name, look }；没有就不传：',
      '· name 照抄台词里对他的称呼（和 speaker 写法一致）。',
      '· look 用 2~5 个短词，逗号隔开，只写正文里看得到的：',
      '  身份（店员 / 卫兵 / 学生 / 小贩…）、年龄（小孩 / 少年 / 青年 / 中年 / 老年；按正文原话判，没写就不填）、',
      '  种族（人类 / 精灵 / 兽人…；没提到就不填）、世界（现实 / 校园 / 游戏世界 / 奇幻 / 科幻 / 古风…）、',
      '  区域（照抄这一层正文或地点里出现的地点 / 地图 / 服务器原词，如「孟买」「新手村」「三号服务器」；没出现就沿用当前地点，不要自己猜、不要改写成大区域）。',
      '· 拿不准的类别直接不写；别给主要角色和旁白填；同一个路人每层只填一条。',
      known.length
        ? '有专属立绘、不用填 look 的人：' + known.join('、') + '。'
        : '有专属立绘的主要角色不用填 look（插件会按名单丢掉）。',
    ].join('\n')
    return head + '\n' + VN_ORDER_NOTE + '\n\n' + quotes.map((quote, i) => (i + 1) + '. ' + quote).join('\n')
  }

  if (annotateMode === 'self') {
    // 同一轮里段落函数先跑、工具后跑，靠它把编号对应的台词原文递给 execute
    const pendingQuotes = new Map()
    const quoteKey = (gameId, turn) => String(gameId || '') + ' ' + String(turn || '')

    try {
      ctx.tavern.settlementSection({
        name: 'vn-lines',
        // 2.56.0 起是 async：宿主的 collectSections 会 await 段落文本（读有立绘名单要等一次扫盘）
        text: async (section) => {
          // 2.58.0：显示关着、或「台词标注」开关关着 → 整段不发（空串被宿主直接丢掉）
          if (!(await displayOn()) || !(await annotateOn())) return ''
          const body = section && typeof section.text === 'string' ? section.text : ''
          const quotes = extractQuotes(body)

          // 名单兜底先算：纯旁白的一层没有台词（下面直接 return 了），
          // 但人照样站在台上，所以不能等台词判断之后再算。
          // 这一份只靠「正文里出现过的名字」，精度低；前端打开这一层时会用
          // 带逐句说话人的版本覆盖它（by 会从 /text 变成 /lines）。
          const stageGame = String((section && section.gameId) || '')
          const stageTurn = Number(section && section.turn) || 0
          if (body && stageGame && stageTurn) {
            const segments = splitSegments(body)
            void (async () => {
              try {
                // 名字池不再是「只扫立绘图片」：卡里登记过、变量里出现过的人都算。
                // 以前只认图片，没有专属立绘的人（艾米）连进池的资格都没有，
                // 正文里提到她也认不出来。
                const named = await namePoolOf(stageGame).catch(() => ({ pool: [] }))
                const vars = await varsOf(stageGame, stageTurn).catch(() => null)
                const npcKeys = Object.keys((vars && vars.npc) || {}).filter(key => key && key !== '$meta')
                const names = Array.from(new Set((named.pool || []).concat(npcKeys)))
                const who = await playerNameOf(stageGame).catch(() => '')
                const table = await aliasesOf(stageGame).catch(() => ({}))
                await writeStageTurn(stageGame, stageTurn, buildStageTable({
                  segments,
                  pool: names,
                  player: who || '',
                  aliases: table || {},
                  turn: stageTurn,
                  text: body,
                  by: 'visual-novel/text',
                  // 后端这份只靠「正文里出现过的名字」，没有说话人标注 —— 最低可信度
                  annotation: 'text',
                }))
              } catch (error) {
                console.warn('[dsh-tavern-visual-novel] 结算时写公共名单失败:', error && error.message)
              }
            })()
          }

          if (!quotes.length) return ''
          // 段序列一起存：翻页要按正文顺序走，只拿到台词列表还原不了顺序
          pendingQuotes.set(quoteKey(section && section.gameId, section && section.turn), {
            quotes,
            segments: splitSegments(body),
          })
          if (pendingQuotes.size > 200) pendingQuotes.delete(pendingQuotes.keys().next().value)
          // 2.56.0：把这一局有专属立绘的人告诉模型 —— 「谁不用填 look」不用它猜。
          // 读不到（还没扫盘 / 没开局）就退回通用说法；插件收到 look 后本来也只对没立绘的人生效。
          let lookNames = []
          if (stageGame) {
            try {
              const figMap = await figureMap(stageGame)
              lookNames = Array.from(figMap.values()).map(slot => slot && slot.name).filter(Boolean)
            } catch { lookNames = [] }
          }
          return buildSection(quotes, lookNames)
        },
      })
    } catch (error) {
      console.warn('[dsh-tavern-visual-novel] 注册结算段落失败:', error && error.message)
    }

    try {
      ctx.tavern.settlementTool({
        name: 'vn_cast_submit',
        description: '标注本轮每句台词的说话人与情绪。本轮正文里出现过台词时必须调用一次：这是结算的第一步，单独一批提交（有配乐任务时同批带上 vn_audio_submit），等结果返回后再交 posture_submit 与 mvu_submit_update。mvu 一成功本轮即封盘，之后调用本工具会被拒绝，本层配音与在场名单全部丢失。',
        // 2.58.0：显示关着或台词标注开关关着 → 工具不在清单里（宿主生成清单与执行前校验都走它）
        enabledFor: async () => (await displayOn()) && (await annotateOn()),
        parameters: {
          type: 'object',
          properties: {
            lines: {
              type: 'array',
              description: '按【本轮台词】的编号顺序给出判断，一句一项。',
              items: {
                type: 'object',
                properties: {
                  index: { type: 'integer', description: '台词编号，从 1 开始' },
                  speaker: { type: 'string', description: '说话人的称呼；叙述、旁白或非人声一律写「旁白」' },
                  emotion: { type: 'string', enum: EMOTIONS, description: '情绪，只能取这些值之一' },
                },
                required: ['index', 'speaker', 'emotion'],
              },
            },
            looks: {
              type: 'array',
              description: '可选：只给本层台词里没有专属立绘的临时路人填，每人一条；主要角色和旁白不填，没有就不传或传空数组。',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: '台词里对这个人的称呼（和 speaker 写法一致）' },
                  look: { type: 'string', description: '2~5 个短词，逗号隔开：身份、年龄（没写就不填）、种族（没提到就不填）、世界、照抄原词的区域' },
                },
                required: ['name', 'look'],
              },
            },
          },
          required: ['lines'],
        },
        execute: async ({ gameId, turn, arguments: args }) => {
          if (!(await displayOn()) || !(await annotateOn())) {
            return { ok: false, error: '【本轮台词标注】这个功能现在没打开，不要调用。本轮其它内容照常交。' }
          }
          const pending = pendingQuotes.get(quoteKey(gameId, turn)) || { quotes: [], segments: [] }
          const quoted = pending.quotes || []
          const raw = Array.isArray(args && args.lines) ? args.lines : []
          const lines = []
          for (const item of raw) {
            const index = Number(item && item.index)
            if (!Number.isInteger(index) || index < 1 || index > quoted.length) continue
            const speaker = String((item && item.speaker) || '').trim() || '旁白'
            const emotion = EMOTIONS.indexOf(String(item && item.emotion)) >= 0 ? String(item.emotion) : 'neutral'
            lines.push({ index, quote: quoted[index - 1], speaker, emotion })
          }
          if (!lines.length) return { ok: false, error: '没有可用的标注' }
          await writeTurnLines(gameId, turn, lines)

          const byIndex = new Map(lines.map(item => [item.index, item]))
          const segments = (pending.segments || []).map((seg) => {
            if (!seg || seg.kind !== 'line') return seg
            const hit = byIndex.get(seg.index)
            return { ...seg, speaker: hit ? hit.speaker : '旁白', emotion: hit ? hit.emotion : 'neutral' }
          }).filter(Boolean)
          if (segments.length) await writeTurnSegments(gameId, turn, segments)
          // 2.56.0：临时路人的样子线索（可选）。只有本插件自标模式才有这一步；
          // 有专属立绘的人也不会用到它 —— 前端只在「没有专属立绘、退路人图」那条路里读。
          const looks = cleanLookRows(args && args.looks)
          await writeTurnLooks(gameId, turn, looks)
          // 2.56.1：落盘了就喊页面立刻来取，不等轮询
          await pushTurnFeed(gameId, turn, 'cast')
          return {
            ok: true,
            saved: lines.length,
            segments: segments.length,
            looks: looks.length,
            next: '标注已保存。现在提交 posture_submit，最后提交 mvu_submit_update。不要回头再调本工具。',
          }
        },
      })
    } catch (error) {
      // 最常见的失败：配音插件其实装着（目录名不同所以没探测到），工具名不冲突时也会成功，
      // 真的失败了也只是没有本插件的标注，客户端会退回「按正文自己猜」。
      console.warn('[dsh-tavern-visual-novel] 注册结算工具失败，本插件不再自己标:', error && error.message)
    }
  }

  // ---------- 本轮音乐：模型在结算里交回来的配乐计划 ----------
  //
  // 与台词标注**故意分开**。台词只回答「谁在说话、什么情绪」，这块回答
  // 「这一层该响什么、什么时候换、什么时候换地方」。合成一个工具的话，
  // 模型会把两件事混着答（标完台词顺手编个情绪给音乐）；而且台词那块的工具
  // 在装了配音插件时归它管，开关不在我们手上。
  //
  // 成本：不新增对话。宿主的结算会把插件的段落与工具并进同一次请求
  // （background-agent-task.js 的 installTaskTools），这里只是多一个工具。
  // 平稳楼层允许不交 —— section 里明说了，省一次工具往返。

  /** 一串名字压成一行：多了只报个数，别把曲库整个塞进 prompt */
  function briefList(names, limit = 16) {
    const unique = [...new Set((names || []).map(name => String(name || '').trim()).filter(Boolean))]
    if (!unique.length) return ''
    const head = unique.slice(0, limit).join('、')
    return unique.length > limit ? `${head} 等 ${unique.length} 个` : head
  }

  /**
   * 曲库现状：告诉模型「库里有什么」。
   *
   * 只说分类与名字，不给文件名 —— 模型不需要、也不该去猜文件。
   * 库是空的时候也要说清：否则模型会以为「没交对」而反复改，白花工具往返。
   */
  async function audioBrief(gameId) {
    const [bgm, env, sfx] = await Promise.all([
      audioFileList(gameId, 'bgm').catch(() => []),
      audioFileList(gameId, 'env').catch(() => []),
      audioFileList(gameId, 'sfx').catch(() => []),
    ])
    if (!bgm.length && !env.length && !sfx.length) {
      return '（素材库里还没有音频。照样按语义交，补上文件就会用）'
    }
    const groups = new Map()
    const places = []
    const themes = []
    const fallbacks = []
    const adultThemes = []
    let adultCount = 0
    for (const item of bgm) {
      if (item.adult) {
        adultCount += 1
        if (item.theme) adultThemes.push(item.theme)
        continue
      }
      if (item.theme) { themes.push(item.theme); continue }
      if (item.group) groups.set(item.group, (groups.get(item.group) || 0) + 1)
      // 「主题 / 默认」是万能兜底，不是地点 —— 混进地点列表里会被模型当成一个地方
      if (item.placeNorm && BGM_DEFAULT_NAMES.includes(item.placeNorm)) fallbacks.push(item.base)
      else if (item.place) places.push(item.place)
    }
    const groupText = BGM_GROUPS.filter(group => groups.get(group))
      .map(group => `${group}(${BGM_LABEL[group]} ${groups.get(group)} 首)`).join('，')
    const lines = []
    lines.push('BGM 情绪组：' + (groupText || '（还没有按情绪命名的曲子）'))
    if (places.length) lines.push('BGM 地点专属：' + briefList(places, 10))
    if (themes.length) lines.push('BGM 角色主题：' + briefList(themes, 10))
    // 成人曲单开一行：模型得知道「谁有专属成人版、有没有通用的可退」，
    // 否则它会在成人场景里照样只交 bgm.mood，那一整段就退回普通亲密曲了
    if (adultCount) {
      const own = [...new Set(adultThemes)]
      lines.push('BGM 成人曲（只有 bgm.adult=true 的那段才放）：'
        + (own.length ? `专属成人版 → ${briefList(own, 8)}；` : '')
        + `通用 ${adultCount - adultThemes.length} 首`)
    }
    if (fallbacks.length) lines.push('BGM 兜底（哪都能放）：' + briefList(fallbacks, 6))
    lines.push('环境音：' + (briefList(env.map(item => item.place || item.base), 10) || '（无）'))
    // 音效要分两段说清楚：一类是「按情绪退」的短句，一类是「按动作名点」的拟音。
    // 混在一起列表模型只会写「开心」，库里那几十个动作音（开门、玻璃破碎）永远轮不到。
    const sfxMood = sfx.filter(item => item.group).map(item => BGM_LABEL[item.group] || item.group)
    const sfxAct = sfx.filter(item => !item.group).map(item => item.place || item.base)
    lines.push('音效 · 按情绪（哪组）:' + (briefList(sfxMood, 6) || '（无）'))
    lines.push('音效 · 按动作名（kind 照这些叫）:' + (briefList(sfxAct, 16) || '（无）'))
    return lines.join('\n')
  }

  /**
   * 【本轮音乐】那段提示词。
   *
   * 规则正文来自 prompt.mjs 的「当前预设」—— 面板上能改、能存几套切着用。
   * 这里拼的两样东西固定不变：素材库摘要（插件自己生成）和 at 必须逐字抄那条
   * （客户端靠它定位到第几拍，删掉整套音效就全落空）。
   */
  async function buildMusicSection(brief) {
    let rules = ''
    try { rules = await activeRules() } catch { rules = DEFAULT_RULES }
    return buildPromptSection(brief, rules)
  }

  /**
   * 套清单的**中间数据**：一次算清「库里现在有哪些套、每套谁有、几张、上一层交了啥」。
   *
   * 为什么拆出来：同一份数据有两处要用，说法完全不同 ——
   *   · `briefText(stats)`  → 真发给模型的那段（让它逐字照抄套名）；
   *   · `wearSummary(stats)`→ 控制台上给人看的一行摘要（「外出 2 套 · 校服 1 套；正装还没图」）。
   * 各算一遍迟早对不上（界面上说 2 套、模型收到 3 套），所以两边都从这一份走。
   */
  async function outfitStats(gameId) {
    let map = new Map()
    try { map = await figureMap(gameId) } catch { map = new Map() }
    const outfits = new Map()
    const plain = { moods: new Set(), people: 0 }
    for (const slot of map.values()) {
      if (slot.moods && slot.moods.size) {
        plain.people += 1
        for (const mood of slot.moods.keys()) plain.moods.add(mood)
      }
      for (const [outfit, table] of slot.outfits || []) {
        if (!outfits.has(outfit)) outfits.set(outfit, { moods: new Set(), people: [] })
        const row = outfits.get(outfit)
        for (const mood of table.keys()) row.moods.add(mood)
        if (table.size) row.people.push(slot.name)
      }
    }
    let table = {}
    try {
      const card = await cardInfoOf(gameId || lastGameId)
      const onlyCard = await assetsOnlyCard()
      table = await library.outfitsOf(card && card.key ? card.key : (onlyCard ? '' : 'shared'), { mergeShared: !onlyCard })
    } catch { table = {} }

    const kindNames = OUTFIT_KINDS.map(kind => kind.name)
    const groups = new Map()
    for (const [name, row] of outfits) {
      const group = outfitGroupOf(name)
      const list = groups.get(group) || []
      list.push({ name, row })
      groups.set(group, list)
    }
    // 上一层模型**实际交的**。控制台那行摘要要显示「上次它交了谁穿哪套」——
    // 用户问「到底模型返回了什么」，答案就是这一条，不是上面那堆清单。
    let last = []
    let lastTurn = 0
    try {
      lastTurn = await latestOutfitTurn(gameId)
      const past = await readTurnOutfit(gameId, lastTurn)
      const rows = past && Array.isArray(past.changes) ? past.changes : []
      last = rows.map(row => ({ person: String(row.person || ''), outfit: String(row.outfit || '') }))
    } catch { last = [] }

    return { outfits, plain, table, groups, kindNames, last, lastTurn }
  }

  /**
   * 真发给模型的那段清单正文。
   *
   * 只给名字和「有没有图」，不给文件名 —— 模型要的是「逐字照抄哪个词」，
   * 自己去编一个不存在的套名，前端取图就会退回默认套（不报错，但白写一条）。
   * 地点词那行也留着：老规则（按地点换套）在模型没交时还在服役，
   * 模型看得见对应关系，写 at 空的「这一层开头就是这套」就更准。
   *
   * 纯函数（只吃 stats）：模型收到的那份和控制台「排查用原文」永远是同一份。
   */
  function briefText(stats) {
    const { outfits, plain, table, groups, kindNames } = stats
    const lines = [
      `【服装类别】第一版固定 ${OUTFIT_KINDS.length} 类，outfit 只能写下面这 ${OUTFIT_KINDS.length} 个词之一，`
        + '或者写同一类里的具体套名（如「' + OUTFIT_KINDS[0].name + '02' + '」），不要自己编新类别：',
      '· ' + OUTFIT_KINDS.map(kind => kind.name).join(' / '),
    ]
    const tableWords = (members, fallback) => {
      const words = []
      for (const item of members || []) {
        for (const word of (table && Array.isArray(table[item.name]) ? table[item.name] : [])) {
          if (!words.includes(word)) words.push(word)
        }
      }
      if (words.length) return words
      return Array.isArray(fallback) ? fallback : []
    }
    const pushGroup = (group, members, preset) => {
      const words = tableWords(members, preset)
      const tail = words.length ? `；按地点自动穿的场合：${briefList(words, 4)}` : ''
      if (members.length === 1) {
        const { name, row } = members[0]
        lines.push(`· ${name} —— ${row.moods.size} 张图（${briefList([...row.moods], 6) || '空'}）`
          + `，有这套的：${briefList(row.people, 6) || '（没人）'}${tail}`)
        return
      }
      const inside = members.map(({ name, row }) =>
        `${name}（${row.moods.size} 张：${briefList([...row.moods], 4) || '空'}；有这套的：${briefList(row.people, 4) || '（没人）'}）`
      ).join('、')
      lines.push(`· ${group} —— **同一类的 ${members.length} 套**：${inside}${tail}`)
      lines.push(`  写「${group}」= 插件在这一类里替你挑一套（同一次场合不换，下次出门换另一套）；`
        + `想指定就写具体名字（${briefList(members.map(item => item.name), 4)}）`)
    }
    // 9 类全部报给模型，一张图都没有的也报 —— 不报它就永远想不到「这一场该穿正装」，
    // 而报成「写具体套名」则会逼它编库里不存在的名字。
    for (const kind of OUTFIT_KINDS) {
      const members = groups.get(kind.name) || []
      if (!members.length) {
        const preset = kind.places
        lines.push(`· ${kind.name} —— 这一类**还没有图**，写它会退回默认套`
          + (preset.length ? `；预置场合：${briefList(preset, 4)}` : ''))
        continue
      }
      pushGroup(kind.name, members, kind.places)
    }
    // 9 类之外还留着目录的（用户从别处拷进来的、老库遗留的）照样能穿，不能瞒着模型
    for (const [group, members] of groups) {
      if (kindNames.includes(group)) continue
      pushGroup(group, members, [])
    }
    if (plain.moods.size) {
      lines.push(`· （默认套，outfit 留空或者不交这一条就等于它）—— ${plain.moods.size} 种表情，${plain.people} 个人有`)
    }
    // 上一层的记录：模型看得见「她上次穿什么」，才可能故意换一套（不然它每次都挑同一个顺手的名字）
    const rows = Array.isArray(stats.last) ? stats.last : []
    if (rows.length) {
      lines.push('· 上一层的记录（换一套时别又挑它）：'
        + briefList(rows.map(row => `${row.person}=${row.outfit}`), 6))
    }
    // 套表里有、但目录里还没建文件夹的（先填了地点词、图以后再补）
    const ghost = Object.keys(table || {}).filter(name => !outfits.has(name))
    if (ghost.length) lines.push('· 套表里登记过、还没放图的：' + briefList(ghost, 8))
    lines.push('类里的第几套就是一个文件夹：立绘/女/校服/小艾_默认.png（第 2 套叫 校服02）。'
      + '每套最少一张就能用：缺的表情会在这套里自动退到「默认」，不会整套变回默认套。')
    return lines.join('\n')
  }

  /**
   * 控制台那一行摘要 —— 只留人看得懂的三件事：
   * 哪些类现在能穿（各几套）/ 哪些类还没图 / 上一次模型交了谁穿哪套。
   *
   * 为什么不直接把 `briefText` 摊给用户看：那份是写给模型的
   * （`**同一类的 2 套**`、「有这套的：小红、达莉亚…（6 个）」），
   * 用户读着像天书，也判断不出任何事 —— 缺哪类图、模型上回换没换，反而看不出来。
   *
   * 纯函数（只吃 stats），和 `briefText` 同一份来源，口径不会分叉。
   */
  function wearSummary(stats) {
    const kinds = []
    const empty = []
    for (const kind of OUTFIT_KINDS) {
      const members = stats.groups.get(kind.name) || []
      if (!members.length) { empty.push(kind.name); continue }
      const moods = new Set()
      const people = new Set()
      for (const item of members) {
        for (const mood of item.row.moods.keys()) moods.add(mood)
        for (const one of item.row.people) people.add(one)
      }
      kinds.push({ name: kind.name, sets: members.length, moods: moods.size, people: people.size })
    }
    // 9 类之外的老目录（从别处拷进来的）也算「能穿」，不能瞒着用户
    const extra = []
    for (const [group, members] of stats.groups) {
      if (stats.kindNames.includes(group)) continue
      extra.push({ name: group, sets: members.length })
    }
    return {
      kinds,
      empty,
      extra,
      plain: { moods: stats.plain.moods.size, people: stats.plain.people },
      last: (Array.isArray(stats.last) ? stats.last : []).slice(0, 8),
      lastTurn: stats.lastTurn || 0,
    }
  }

  async function outfitBrief(gameId) {
    return briefText(await outfitStats(gameId))
  }

  /**
   * 配乐段落的提交顺序说明。放在最前面，因为这一段每次结算都会出现 —— 而当本轮正文
   * 里一句台词都没有时，台词清单那一段是空的，顺序约束就没有地方写了。
   * 这里不写死标注工具名：配音插件在的时候叫 voice_cast_submit，不在的时候是 vn_cast_submit。
   */
  /**
   * 提交顺序说明。第 1 批里除了台词标注，还可能有「着装」和「配乐」——
   * 这两块都必须赶在 mvu_submit_update 之前，否则一封盘就整层丢。
   *
   * 按「现在开着哪些」现拼，不是写死：关着的那块不该出现在工具清单里，
   * 也不该在文字里提它的名字（模型会去找一个不存在的工具，白花一次往返）。
   */
  function vnOrderNote(onMusic, onOutfit) {
    const first = ['台词标注（看本轮工具清单里给的是 voice_cast_submit 还是 vn_cast_submit）']
    if (onOutfit) first.push('vn_outfit_submit')
    if (onMusic) first.push('vn_audio_submit')
    const tail = onOutfit || onMusic
      ? `mvu_submit_update 一成功，本轮结算立即封盘，之后再调${onOutfit ? ' vn_outfit_submit' : ''}${onOutfit && onMusic ? ' /' : ''}${onMusic ? ' vn_audio_submit' : ''} 会被拒绝，这一层的${onOutfit ? '着装' : ''}${onOutfit && onMusic ? '与' : ''}${onMusic ? '配乐' : ''}全部丢失。`
      : 'mvu_submit_update 一成功，本轮结算立即封盘，之后再调插件工具会被拒绝。'
    return [
      '【提交顺序｜必须分两批，不要合并进同一次 tool call】',
      `第 1 批：${first.join(' + ')}，交完立刻停下等结果。`,
      '第 2 批：先 posture_submit，最后 mvu_submit_update。',
      tail,
      '（上文若写着「插件工具失败不影响本轮结算」，那只表示主结算不会因此失败，插件这边的配乐、配音会永久缺失。）',
    ].join('\n')
  }

  /**
   * 【本轮着装】—— 跟音乐同一个套路，但开关在**运行时**（控制台人物页那个勾），
   * 所以段落和工具必须常驻注册，靠运行时再判。
   *
   * 关着的时候是**真的什么都不发**，两条路各堵一处：
   *   · 段落 text 返回空串 —— 宿主的 collectSections 见到空文本直接丢（它自己 trim 判空），
   *     不是发一个空段、更不是发一句「现在关闭」，模型那边一个字都收不到。
   *   · 工具挂 enabledFor —— 宿主生成工具清单和执行前校验都走它，关着时 vn_outfit_submit
   *     根本不在清单里，模型连这个名字都看不到。
   * 早先的写法是「发一段『这一块现在关闭，不要调用』+ 工具仍可见」，那是把开关成本
   * 转嫁给模型：模型要读完才知道别用，用户一看就知道没关干净。
   */
  let outfitOnCache = { at: 0, on: false }
  async function outfitPlanOn() {
    const now = Date.now()
    if (now - outfitOnCache.at < 1500) return outfitOnCache.on
    let on = false
    try { on = await isOutfitPlanOn() } catch { on = false }
    outfitOnCache = { at: now, on }
    return on
  }

  /**
   * 打开时**整段**发出去的文字（提交顺序说明 + 着装段）。
   *
   * 抽成一个函数，是因为控制台的「实际发出去的原文」必须跟结算时用的是同一份 ——
   * 预览走另一条拼法，两边迟早对不上，那这个预览就是在骗人。
   */
  async function outfitSectionOn(gameId) {
    let brief = ''
    try { brief = await outfitBrief(gameId) } catch { brief = '' }
    // 规则正文可能是用户改过 / 存了多套切着用的（控制台 → 人物 → 按正文换装 → 提示词）。
    // 读不到就当没改过 —— 这一段是每层都发的，不能因为读盘失败整段消失。
    let rules = ''
    try { rules = await activeOutfitRules() } catch { rules = '' }
    return [vnOrderNote(await musicPlanOn(), true), buildOutfitSection(brief, rules)].filter(Boolean).join('\n\n')
  }

  try {
    ctx.tavern.settlementSection({
      name: 'vn-outfit',
      text: async (section) => {
        // 关着 → 空串。宿主见到空文本会整段丢掉，模型一个字都收不到（见上面那段注释）。
        // 提交顺序说明不在这里兜底了：着装关着时由 vn-music 那一段补（它开着才有意义）。
        // 2.58.0：显示关着也不发（总闸）。
        if (!(await displayOn())) return ''
        if (!(await outfitPlanOn())) return ''
        return outfitSectionOn(String((section && section.gameId) || '') || lastGameId)
      },
    })
  } catch (error) {
    console.warn('[dsh-tavern-visual-novel] 注册着装段落失败:', error && error.message)
  }

  try {
    ctx.tavern.settlementTool({
      name: 'vn_outfit_submit',
      description: '交回本层每个在场角色穿着哪一套（套名照抄提示词里那份清单）。每层开头建议给在场的人各交一条 at 空的当前着装，层内换衣服再交带 at 的。必须和台词标注放在同一批（结算的第 1 批），绝不能等到 mvu_submit_update 之后：变量一提交本轮即封盘，本工具会被拒绝，这一层的换装全部丢失。',
      // 开关关着 → 工具根本不出现在清单里（宿主的工具清单与执行前校验都问这一句）。
      // 读盘失败按关着算：宁可少一个工具，也别让用户以为关掉了还在发。
      // 2.58.0：显示关着也算关着（总闸）。
      enabledFor: async () => (await displayOn()) && (await outfitPlanOn()),
      parameters: {
        type: 'object',
        properties: {
          changes: {
            type: 'array',
            description: `这一层谁穿了什么，最多 ${MAX_OUTFIT_CHANGES} 条`,
            items: {
              type: 'object',
              properties: {
                person: { type: 'string', description: '角色名，用正文里的叫法（和台词标注的说话人写法一致）' },
                outfit: { type: 'string', description: '套名，逐字照抄提示词清单里的名字；留空 / 不交 = 默认套' },
                at: { type: 'string', description: '她换好衣服那一句原文，8~20 字逐字抄；「这一层开头就是这套」时留空' },
              },
              required: ['person', 'outfit'],
            },
          },
          keep: { type: 'boolean', description: '这一层一个人都没换、内容又原样交了一次时写 true' },
        },
      },
      execute: async ({ gameId, turn, arguments: args }) => {
        if (!(await displayOn()) || !(await outfitPlanOn())) {
          return { ok: false, error: '【本轮着装】这个功能现在没打开，不要调用。本轮其它内容照常交。' }
        }
        const gid = String(gameId || '') || lastGameId
        const raw = trimRaw(args)
        const plan = cleanOutfitPlan(args)
        if (!plan) {
          // 交了但一条合格的都没有：也要落盘，否则面板显示「没交」，
          // 跟模型真的调了一次对不上，排查时得从头猜（跟音乐那块同一个理由）。
          await writeTurnOutfit(gid, turn, { accepted: false, raw, changes: [], savedAt: Date.now() })
          return { ok: false, error: '这一块是空的。person 和 outfit 都得填，至少交一条' }
        }
        await writeTurnOutfit(gid, turn, { ...plan, accepted: true, raw })
        await pushTurnFeed(gid, turn, 'outfit')
        return {
          ok: true,
          changes: plan.changes.length,
          people: [...new Set(plan.changes.map(item => item.person))].join('/') || 'none',
          next: '着装已保存。等本批的台词标注也返回后，再提交 posture_submit，最后提交 mvu_submit_update。',
        }
      },
    })
  } catch (error) {
    console.warn('[dsh-tavern-visual-novel] 注册着装工具失败:', error && error.message)
  }

  try {
    ctx.tavern.settlementSection({
      name: 'vn-music',
      text: async (section) => {
        // 2.57.0 起是运行时开关：关着时整段不发（空串被宿主的 collectSections 丢掉，
        // 模型一个字都收不到，不是发一句「已关闭」占位）。
        // 2.58.0：显示关着也不发（总闸）。
        if (!(await displayOn())) return ''
        if (!(await musicPlanOn())) return ''
        const gameId = String((section && section.gameId) || '') || lastGameId
        let brief = ''
        try { brief = await audioBrief(gameId) } catch { brief = '' }
        // 提交顺序说明只发一次：着装段开着由它带（它排在前面）。
        // 着装关着时那一段整段不发（空串被宿主丢掉），这里补上 —— 否则配乐开着、
        // 着装关着的用户会连「第 1 批 / 第 2 批」一起丢，配乐从此常常迟到。
        const outfitOn = await outfitPlanOn()
        return [outfitOn ? '' : vnOrderNote(true, false), await buildMusicSection(brief)].filter(Boolean).join('\n\n')
      },
    })
  } catch (error) {
    console.warn('[dsh-tavern-visual-novel] 注册音乐段落失败:', error && error.message)
  }

  try {
    ctx.tavern.settlementTool({
      name: 'vn_audio_submit',
        description: '交回本轮的音乐与场景计划（情绪组、地点、角色主题、动作音效、换场点）。只在这一层有变化时需要；平稳延续可以不调用。要调用时必须和台词标注放在同一批（结算的第 1 批），绝不能等到 mvu_submit_update 之后：变量一提交本轮即封盘，本工具会被拒绝，配乐整层丢失。',
        // 开关关着 → 工具根本不出现在清单里（宿主生成清单与执行前校验都走这里），
        // 模型连这个名字都看不到 —— 跟 vn_outfit_submit 同一套。显示关着同样算关着。
        enabledFor: async () => (await displayOn()) && (await musicPlanOn()),
        parameters: {
        type: 'object',
        properties: {
          bgm: {
            type: 'object',
            description: '这一层的主曲。',
            properties: {
              mood: { type: 'string', enum: BGM_GROUPS, description: '主情绪，六选一' },
              place: { type: 'string', description: '这一段主要发生在哪' },
              theme: { type: 'string', description: '这一段的女性情感中心（她是谁）；成人 / 情爱场面一定写，没主题曲也照写，服务端会退到通用成人曲' },
              adult: { type: 'boolean', description: '只有明确写到身体交合 / 性行为才写 true；亲吻、拥抱、暧昧写 false' },
              keep: { type: 'boolean', description: '平稳延续、不想换曲时写 true' },
              changes: {
                type: 'array',
                description: '一层里的情绪转折，最多 3 条',
                items: {
                  type: 'object',
                  properties: {
                    at: { type: 'string', description: '转折所在的那句原文，8~20 字逐字抄' },
                    mood: { type: 'string', enum: BGM_GROUPS },
                  },
                  required: ['at', 'mood'],
                },
              },
            },
          },
          env: {
            type: 'object',
            description: '环境声。',
            properties: { place: { type: 'string', description: '环境声所在的地方' } },
          },
          sfx: {
            type: 'array',
            description: '一次性动作声，最多 3 条',
            items: {
              type: 'object',
              properties: {
                at: { type: 'string', description: '动作所在的那句原文，8~20 字逐字抄' },
                kind: { type: 'string', description: '什么声音：玻璃破碎 / 开门 / 脚步 …' },
              },
              required: ['at'],
            },
          },
          scene: {
            type: 'array',
            description: '这一层里换了地方 / 换时段的位置，最多 3 条。at 留空表示层首就在这里',
            items: {
              type: 'object',
              properties: {
                at: { type: 'string', description: '换场后第一句原文，8~20 字逐字抄；层首留空' },
                place: { type: 'string', description: '换到哪' },
                moment: { type: 'string', enum: MOMENTS, description: '时段，没变就不填' },
              },
            },
          },
        },
      },
      execute: async ({ gameId, turn, arguments: args }) => {
        if (!(await displayOn()) || !(await musicPlanOn())) {
          return { ok: false, error: '【本轮音乐】这个功能现在没打开，不要调用。本轮其它内容照常交。' }
        }
        // 模型交来的原样留一份。清洗会丢掉它写错的东西（拼错的情绪组、对不上正文的 at），
        // 只留清洗结果是查不出「为什么不换曲」的 —— 面板上要能看到它到底写了什么。
        const raw = trimRaw(args)
        const plan = cleanPlan(args)
        if (!plan) {
          // 交了但一个合格字段都没有也要落盘：不然面板显示「这一层没有计划」，
          // 跟模型真的调了一次对不上，得从头猜。
          await writeTurnMusic(gameId, turn, { accepted: false, raw, savedAt: Date.now() })
          return { ok: false, error: '这一块是空的。本轮没有变化可以不调用' }
        }
        await writeTurnMusic(gameId, turn, { ...plan, accepted: true, raw })
        await pushTurnFeed(gameId, turn, 'audio')
        return {
          ok: true,
          bgm: plan.bgm ? (plan.bgm.keep ? 'keep' : (plan.bgm.mood || '未指定')) : 'none',
          env: plan.env ? plan.env.place : 'none',
          sfx: plan.sfx.length,
          scene: plan.scene.length,
          next: '配乐已保存。等本批的台词标注也返回后，再提交 posture_submit，最后提交 mvu_submit_update。',
        }
      },
    })
  } catch (error) {
    // 注册失败只是没有模型配乐，客户端会退回按地点 + 情绪自己挑，不影响播放
    console.warn('[dsh-tavern-visual-novel] 注册音乐工具失败:', error && error.message)
  }

  /**
   * 这一层的台词。客户端先试配音插件的 cast-lines，失败才调这里。
   * 返回值里的 source 会显示在诊断行上，一眼看出「这句是谁标的 / 是不是猜的」。
   *
   *   self     本插件自己标的，且与正文对得上
   *   stale    标过但正文改过了，已作废（附 verify 说明）
   *   empty    这一层还没标（刚生成 / 结算还没跑完）
   *   off      本插件不负责标注（外部模式）
   */
  handle(`${name}/script`, async (args = {}) => {
    const gameId = String(args.gameId || '') || lastGameId
    const turn = Number(args.turn) || 0
    const text = String(args.text || '')
    const guess = () => (text ? splitSegments(text) : [])
    const base = { gameId, turn, mode: annotateMode, sync: SYNC_VERSION, lines: [], looks: [], segments: [], verify: null }
    if (!gameId) return { ...base, source: 'empty', segments: guess() }
    if (annotateMode !== 'self') return { ...base, source: 'off', segments: guess() }

    const rows = (await readLines(gameId))[String(turn)] || []
    const segments = (await readSegments(gameId))[String(turn)] || []
    if (!rows.length) return { ...base, source: 'empty', segments: guess() }

    const check = verifyLines(rows, text)
    if (!check.ok) {
      return { ...base, source: 'stale', verify: check, segments: guess() }
    }
    // 临时路人的样子线索（2.56.0）：跟标注同一层存；标注作废（stale）时不带
    const looks = (await readLooks(gameId))[String(turn)] || []
    return { ...base, source: 'self', verify: check, lines: rows, looks: cleanLookRows(looks), segments }
  })

  /** 标注总览：面板诊断用 */
  handle(`${name}/script-info`, async () => ({
    mode: annotateMode,
    pref: annotatePref,
    voicePlugin: voicePluginSeen,
    voicePluginDir: VOICE_PLUGIN_DIR,
    sync: SYNC_VERSION,
  }))

  /**
   * 前端上报「这一层第几句有谁」，落到公共位置给生图读。
   *
   * 为什么由前端算完再传：装了配音插件时后端拿不到正文段落
   * （`settlementSection` 只在自标模式注册），而前端手里同时有正文和带说话人的标注，
   * 它本来就在逐句算立绘。让它算、后端只负责存 —— 全程只有一份实现，不会漂。
   */
  handle(`${name}/stage-save`, async (args = {}) => {
    const gameId = String(args.gameId || '')
    const turn = Number(args.turn) || 0
    if (!gameId || !turn) return { ok: false, error: '缺少局号或层号' }
    const lines = cleanStageLines(args.lines)
    if (!lines.length) return { ok: false, error: '名单是空的' }
    const clean = (list) => Array.isArray(list)
      ? list.slice(0, 200).map(name => String(name || '').trim()).filter(Boolean)
      : []
    const people = clean(args.people)
    // 指纹必须由后端统一算：前端拿 beats 算的那份会被「标注不同」带偏
    // （同一段正文，换个说话人标注 → beats 变了 → 指纹变了 → 被误判成「正文改了」，
    // 于是低可信度的名单获准覆盖高可信度的。2026-11-19 第 31 层就是这么丢的）。
    const text = typeof args.text === 'string' ? args.text : ''
    const sig = text ? textSignature(text) : String(args.sig || '').slice(0, 32)
    const present = clean(args.present)
    const table = {
      schema: STAGE_SCHEMA,
      version: STAGE_VERSION,
      // 前端算的带逐句说话人，比后端只靠正文那份准，所以它可以覆盖兜底版
      by: String(args.by || 'visual-novel/lines').slice(0, 40),
      // 说话人从哪份标注来（voice / self / host / guess）。覆盖保护靠它。
      annotation: String(args.annotation || '').slice(0, 24),
      turn,
      sig,
      player: String(args.player || '').trim().slice(0, 60),
      people,
      // 含主角的那一份。老读者只认 `people` 也不受影响。
      present: present.length ? present : people,
      lines,
    }
    const saved = await writeStageTurn(gameId, turn, table)
    if (!saved.ok || !saved.table) return { ok: false, error: saved.reason || '写盘失败' }
    // 被拒不是失败：已有更可信的一份，直接告诉界面用了哪一份
    return {
      ok: true,
      turn,
      people: saved.table.people ? saved.table.people.length : people.length,
      lines: saved.table.lines ? saved.table.lines.length : lines.length,
      by: saved.table.by,
      annotation: saved.table.annotation || '',
      rejected: Boolean(saved.rejected),
      note: saved.reason || '',
    }
  })

  /** 读回某一层的公共名单（诊断用；生图那边走自己的文件读取） */
  handle(`${name}/stage-get`, async (args = {}) => {
    const gameId = String(args.gameId || '') || lastGameId
    const turn = Number(args.turn) || 0
    if (!gameId) return { ok: false, error: '没有局号' }
    try {
      const doc = JSON.parse(await readFile(stageFileOf(gameId), 'utf8'))
      const turns = doc && doc.turns && typeof doc.turns === 'object' ? doc.turns : {}
      if (!turn) {
        const list = Object.keys(turns).map(Number).sort((a, b) => a - b)
        return { ok: true, gameId, schema: doc.schema, turns: list, last: list[list.length - 1] || 0 }
      }
      const hit = turns[String(turn)] || null
      return hit ? { ok: true, gameId, table: hit } : { ok: false, error: '这一层还没有名单' }
    } catch (error) {
      return { ok: false, error: error && error.code === 'ENOENT' ? '还没有任何名单' : String(error && error.message) }
    }
  })

  /**
   * 自己这个插件的版本号（界面上要显示，用户才知道装的到底是哪一版）。
   * 唯一真源是 package.json —— 别在前端再写一个常量，写两个就一定会漂。
   */
  handle(`${name}/version`, async () => {
    let version = ''
    try { version = String(JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8')).version || '') } catch { version = '' }
    return { version, name }
  })

  // ---------- 关于与更新（2.62.0） ----------
  //
  // 「关于与更新」页一次拿全：当前版本、更新日志、数据在哪、上手清单、系列插件、安装方式。
  // 检查更新单独一个接口（要联网，5 秒超时，失败只报原因）。
  function aboutVersion() {
    try { return String(JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8')).version || '') } catch { return '' }
  }
  function siblingPlugin(dirName) {
    const dir = join(HERE, '..', dirName)
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      return { installed: true, version: String(pkg.version || ''), dir }
    } catch { return { installed: false, version: '', dir } }
  }
  function seriesInfo() {
    return SERIES.map(item => ({ ...item, ...siblingPlugin(item.id) }))
  }
  function readSourceInfo() {
    try {
      const raw = JSON.parse(readFileSync(join(HERE, '.tavern-source.json'), 'utf8'))
      const kind = String(raw?.kind || '')
      return {
        kind: kind || 'folder', repo: String(raw?.repo || ''), ref: String(raw?.ref || ''),
        resolved: String(raw?.resolved || ''), installedAt: String(raw?.installedAt || ''),
        label: kind === 'github' ? 'GitHub 仓库安装' : kind === 'zip' ? 'ZIP 上传' : '手动放入',
      }
    } catch {
      return { kind: 'folder', repo: '', ref: '', resolved: '', installedAt: '', label: '手动放入' }
    }
  }
  async function aboutChecklist() {
    const assetsOk = (() => { try { return existsSync(join(HERE, 'assets')) } catch { return false } })()
    let displaying = true
    try { displaying = await displayOn() } catch { displaying = true }
    const siblings = seriesInfo()
    const voice = siblings.find(item => item.id === 'dsh-tavern-voice')
    const image = siblings.find(item => item.id === 'dsh-tavern-visual-image')
    return [
      { key: 'assets', label: '素材库有图 / 曲', ok: assetsOk, where: '素材',
        detail: assetsOk ? 'assets 目录在（立绘 / 背景 / 音乐）' : '还没建素材目录：点「素材」页右上角打开文件夹或直接上传' },
      { key: 'display', label: '正文显示开着', ok: displaying, where: '显示',
        detail: displaying ? '正文区正在用视觉小说显示' : '现在关着：到「显示」页点「用视觉小说」' },
      { key: 'voice', label: '配音联动（可选）', ok: Boolean(voice && voice.installed), where: '',
        detail: voice && voice.installed ? ('已装酒馆配音 ' + voice.version) : '没装酒馆配音：装了每句台词才会出声' },
      { key: 'image', label: '生图联动（可选）', ok: Boolean(image && image.installed), where: '',
        detail: image && image.installed ? ('已装视觉生图 ' + image.version) : '没装视觉生图：装了生图插画会按挂载句铺进阅读流' },
    ]
  }
  handle(`${name}/about`, async () => ({
    id: name,
    title: '视觉小说',
    layer: '显示层',
    tagline: '把正文区换成视觉小说横幅：立绘站位、背景、地点时间条、配乐、逐句翻页。',
    version: aboutVersion(),
    repo: REPO,
    releases: REPO + '/releases',
    changelog: CHANGELOG,
    data: dataInfo(),
    dataRule: DATA_RULE,
    series: seriesInfo(),
    checklist: await aboutChecklist(),
    source: readSourceInfo(),
  }))
  handle(`${name}/check-update`, async () => checkLatestRelease({ slug: REPO_SLUG, current: aboutVersion() }))

  /**
   * 配音插件的安装位置与版本：面板上「没声音」时要给一个能照着做的路径，
   * 而不是只说「去装一个」。
   *
   * 仓库地址不猜：填在 config.json 的 voiceRepo，留空就只显示本地路径。
   * （以后要换成「直接从 GitHub 装」或「在 DSH 里一键装」，改这里是唯一入口。）
   */
  handle(`${name}/voice-hint`, async () => {
    const readJson = (rel) => {
      try { return JSON.parse(readFileSync(join(VOICE_PLUGIN_DIR, rel), 'utf8')) } catch { return null }
    }
    const pkg = readJson('package.json')
    const cfg = readJson('config.json')
    return {
      dir: VOICE_PLUGIN_DIR,
      installed: voicePluginSeen,
      disabled: voicePluginDisabled,
      version: pkg && pkg.version ? String(pkg.version) : '',
      enabled: !cfg || cfg.enabled !== false,
      repo: configRaw && typeof configRaw.voiceRepo === 'string' ? configRaw.voiceRepo : '',
      pluginsDir: dirname(VOICE_PLUGIN_DIR),
    }
  })

  // ---------- 素材库 ----------
  //
  // 目录结构见 library.mjs 头注释。这里只做四件事：找这张卡的目录、
  // 收分片、把接口转给 library、读宿主媒体表（生图挂的图）。
  //
  // 为什么素材不走「舞台接口」：开了舞台，立绘/背景/音乐三样宿主都自己管，
  // 我们再写一遍就是两套并存、互相覆盖。所以库是 VN 自己的。

  const cardInfos = new Map()
  /** 面板手动挑的卡（没开局 / 开了但停在别的对话时用）。一次缓存，重开面板会重问 */
  let cardsCache = { at: 0, list: [] }

  async function cardList() {
    if (cardsCache.list.length && Date.now() - cardsCache.at < 15000) return cardsCache.list
    let list = []
    try {
      const raw = await ctx.tavern.listCards()
      list = (Array.isArray(raw) ? raw : []).map(card => ({
        id: String(card.id || ''),
        name: String(card.name || ''),
        key: cardKeyOf(card.id, card.name),
      })).filter(card => card.id || card.name)
    } catch { list = [] }
    cardsCache = { at: Date.now(), list }
    return list
  }

  function cardValue(id, name) {
    if (!id && !name) return null
    // 只有 id 时（手填/缓存里只剩路径）用文件名当显示名，别让库目录叫「未命名卡」
    let display = String(name || '')
    if (!display && id) display = String(id).split(/[\\/]/).pop().replace(/\.json$/i, '')
    return { id: String(id || ''), name: display, key: cardKeyOf(id, display) }
  }

  /**
   * 这一局玩的是哪张卡。
   *
   * 三条路，从准到宽：
   *   ① 明说 cardId（面板下拉挑的）—— 最准，没开局也能用
   *   ② 这一局最近一层楼上的 card —— 正常游玩走这条
   *   ③ getCard() 拿名字，再在 listCards 里找同名的 id —— 楼层读不到时兜底
   *
   * 以前只走 ②，而且 turn 取不到就直接返回 null，于是面板永远显示「未开局」，
   * 还因为 lastGameId 记的是上一个对话，把「深渊回响」这种别的卡的名字显示出来。
   */
  async function cardInfoOf(gameId, cardId) {
    const gid = String(gameId || '') || lastGameId
    const wanted = String(cardId || '')
    if (wanted) {
      const cacheKey = 'card:' + wanted
      const cached = cardInfos.get(cacheKey)
      if (cached) return cached
      const fromList = (await cardList()).find(card => card.id === wanted)
      const value = cardValue(wanted, fromList ? fromList.name : '')
      if (value) cardInfos.set(cacheKey, value)
      return value
    }
    if (!gid) return null
    const cached = cardInfos.get(gid)
    if (cached) return cached

    let latest = 0
    try {
      const state = await ctx.tavern.getTurnState({ gameId: gid })
      latest = Number(state && state.turn) || 0
    } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:5393）：', __err) }

    // ② 楼层上的卡：最新几层挨个试，最新那层可能还没写完
    const probes = []
    for (let back = 0; back <= 3; back += 1) if (latest - back >= 1) probes.push(latest - back)
    probes.push(1)
    for (const turn of [...new Set(probes)]) {
      try {
        const record = await ctx.tavern.getTurn({ gameId: gid, turn })
        if (record && record.card && (record.card.id || record.card.name)) {
          const value = cardValue(record.card.id, record.card.name)
          cardInfos.set(gid, value)
          return value
        }
      } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:5407）：', __err) }
    }

    // ③ 这一局的卡本身
    try {
      const card = await ctx.tavern.getCard({ gameId: gid })
      if (card && card.name) {
        const hit = (await cardList()).find(item => item.name === String(card.name))
        const value = cardValue(hit ? hit.id : '', card.name)
        cardInfos.set(gid, value)
        return value
      }
    } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:5419）：', __err) }
    return null
  }

  /** args 里的 gameId / cardId → 库目录 + 卡信息。scope='shared' 时不需要卡 */
  async function scopeOf(args = {}) {
    const scope = typeof args === 'string' ? args : args.scope
    if (scope === 'shared') {
      await library.ensure()
      return { base: library.sharedDir, scope: 'shared', card: null }
    }
    const card = await cardInfoOf(args && args.gameId, args && args.cardId)
    if (!card) throw new Error('还没开始一局游戏，现在只能看通用素材')
    const base = await library.ensureCard(card.key, card)
    return { base, scope: card.key, card }
  }

  // 分片上传的临时文件。键是浏览器生成的 uploadId
  const uploads = new Map()
  const UPLOAD_IDLE_MS = 10 * 60 * 1000

  function sweepUploads() {
    const now = Date.now()
    for (const [id, job] of uploads) {
      if (now - job.at < UPLOAD_IDLE_MS) continue
      uploads.delete(id)
      unlink(job.path).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:5445）：', __err) })
    }
  }

  /** 面板打开时的总状态：这张卡是谁、库在哪、几类各几个 */
  handle(`${name}/library`, async (args = {}) => {
    const gameId = String(args.gameId || '') || lastGameId
    let card = null
    let error = ''
    try { card = await cardInfoOf(gameId, args.cardId) } catch (e) { error = String(e && e.message || e) }
    await library.ensure()
    let counts = { figures: 0, pool: 0, scenes: 0, cg: 0, bgm: 0, env: 0, sfx: 0 }
    let sharedCounts = { figures: 0, pool: 0, scenes: 0, cg: 0, bgm: 0, env: 0, sfx: 0 }
    if (card) {
      try {
        const cardScan = await library.scan(join(library.root, card.key), card.key)
        counts = {
          figures: cardScan.figures.length, pool: cardScan.pool.length,
          scenes: cardScan.scenes.length, cg: cardScan.cg.length,
          bgm: cardScan.bgm.length, env: cardScan.env.length, sfx: cardScan.sfx.length,
        }
      } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:5466）：', __err) }
    }
    try {
      const shared = await library.scan(library.sharedDir, 'shared')
      sharedCounts = {
        figures: shared.figures.length, pool: shared.pool.length,
        scenes: shared.scenes.length, cg: shared.cg.length,
        bgm: shared.bgm.length, env: shared.env.length, sfx: shared.sfx.length,
      }
    } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:5475）：', __err) }
    let inboxCount = 0
    try { inboxCount = (await library.inbox()).items.length } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:5477）：', __err) }
    const cards = await cardList()
    return {
      root: library.root,
      prefix: LIB_REL,
      card,
      cards,
      error,
      counts,
      shared: sharedCounts,
      inbox: inboxCount,
      kinds: KINDS,
      // 立绘的三个子档。界面上靠它渲染「男 / 女 / 通用」，别在 client 里再抄一份
      figureSubs: FIGURE_SUBS,
      poolSubs: POOL_SUBS,
      // 完整清单：兜底 + 7 个组 + 28 个细分情绪（面板按 kind 分三段渲染）
      moods: MOOD_CHOICES,
      moments: MOMENTS,
      // 路人标签（2.56.0）：卡默认题材 / 地域的下拉选项
      lookWorlds: Object.keys(LOOK_VOCAB.cats.world),
      lookRegions: Object.keys(LOOK_VOCAB.cats.region),
    }
  })

  /**
   * 在系统文件管理器里打开库目录。
   *
   * 为什么要开这个口子：库在插件自己的目录里，路径长且带中文，让用户从 README 里
   * 一级级找过去不现实（真机上也确实有人找不到）。这里只接受「库根 / 某一类 / 立绘的某一档」，
   * 不接受任意路径 —— 界面传什么都会被拼到 base 下面，跑不出 library。
   */
  function openInExplorer(dir) {
    return new Promise((resolve, reject) => {
      const platform = process.platform
      const cmd = platform === 'win32' ? 'explorer.exe' : platform === 'darwin' ? 'open' : 'xdg-open'
      let child
      try {
        // explorer 的退出码经常是 1（哪怕窗口已经开了），所以只看 spawn 成功，不看 exitCode
        child = spawn(cmd, [dir], { detached: true, stdio: 'ignore' })
      } catch (error) {
        reject(error)
        return
      }
      child.once('error', reject)
      child.once('spawn', () => {
        child.unref()
        resolve(dir)
      })
    })
  }

  handle(`${name}/library-open`, async (args = {}) => {
    const { base } = await scopeOf(args)
    const kind = String(args.kind || '')
    let dir = base
    if (kind && KINDS[kind]) {
      dir = join(base, KINDS[kind])
      const sub = String(args.sub || '').trim()
      if (kind === 'figure' && sub) {
        // 可能是 档（女）、套（校服）、档+套（女/校服）。每段都得合法 ——
        // 界面传什么进来都不能让路径跑出素材库（../.. 这种要在这一层就被挡掉）。
        const parts = sub.split('/').filter(Boolean)
        const ok = parts.length === 1
          ? (FIGURE_SUBS.includes(parts[0]) || isOutfitName(parts[0]))
          : parts.length === 2 && FIGURE_SUBS.includes(parts[0]) && isOutfitName(parts[1])
        if (ok) dir = join(dir, ...parts)
      }
    }
    // 目录可能还没建（比如刚装的库），先补上再打开，不然资源管理器会跳到「找不到」
    await mkdir(dir, { recursive: true })
    try {
      await openInExplorer(dir)
    } catch (error) {
      throw new Error('没能打开文件管理器：' + String(error && error.message || error) + '　路径是 ' + dir)
    }
    return { opened: true, path: dir }
  })

  handle(`${name}/library-list`, async (args = {}) => {
    let base, scope
    try {
      const value = await scopeOf(args)
      base = value.base
      scope = value.scope
    } catch (error) {
      // 「本卡」还没认出来时不该是一条红色报错 —— 上面有卡下拉，这里只回空清单
      if (args.scope === 'shared') throw error
      return { scope: 'card', missing: true, note: String(error && error.message || error), figures: [], scenes: [], cg: [], bgm: [], env: [], sfx: [] }
    }
    const scan = await library.scan(base, scope)
    // 回给界面的路径要能直接交给 assetUrl()：library/<scope>/<类>/<文件>
    const prefix = `${LIB_REL}/${scope === 'shared' ? '_shared' : scope}`
    // 路人标签（2.56.0）：每张路人图显示 / 编辑用的标签词；卡默认题材地域一起回
    let lookDoc = { tags: {}, cards: {} }
    try { lookDoc = await readLookDoc() } catch { lookDoc = { tags: {}, cards: {} } }
    const withUrl = list => list.map(item => ({
      ...item,
      url: `${prefix}/${item.rel}`,
    }))
    const pool = withUrl(scan.pool || []).map(item => ({
      ...item,
      lookTags: lookTagWords(lookTagsOfUrl(item.url, lookDoc)),
      // 这张图的手动覆盖有没有值：界面要区分「自动识别」和「手填的」
      lookManual: Boolean(lookDoc.tags && Array.isArray(lookDoc.tags[item.url]) && lookDoc.tags[item.url].length),
    }))
    const lookCard = (scope !== 'shared' && lookDoc.cards && lookDoc.cards[scope]) || { world: '', region: '' }
    return {
      scope,
      figures: withUrl(scan.figures),
      // 路人池：第七类。少这一行界面就永远是 0 张 —— 分类在、列表空，最容易被当成「没读到」
      pool,
      scenes: withUrl(scan.scenes),
      cg: withUrl(scan.cg),
      bgm: withUrl(scan.bgm),
      env: withUrl(scan.env),
      sfx: withUrl(scan.sfx),
      lookCard,
    }
  })

  /**
   * 路人标签（2.56.0）：手动给某张路人图改标签（覆盖文件名自动识别的）。
   * args: { gameId, cardId, scope: 'card' | 'shared', url, words }；words 为空 = 删掉覆盖、回到自动识别。
   */
  handle(`${name}/look-tags-set`, async (args = {}) => {
    let scopeKey = ''
    try {
      const value = await scopeOf(args)
      scopeKey = value.scope === 'shared' ? '_shared' : value.scope
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) }
    }
    const url = String(args.url || '').trim()
    const prefix = `${LIB_REL}/${scopeKey}/路人/`
    if (!url.startsWith(prefix) || url.includes('..')) {
      return { ok: false, error: '只能改「路人」目录里的图' }
    }
    const saved = await saveLookTags(url, args.words)
    if (!saved || !saved.ok) return { ok: false, error: (saved && saved.error) || '保存失败' }
    return { ok: true, url, words: saved.words, tags: lookParse((saved.words || []).join(',')) }
  })

  /** 卡默认题材 / 地域（素材页「路人」页签顶部）。没设 = 空串，不参与冲突 */
  handle(`${name}/look-card-set`, async (args = {}) => {
    let card = null
    try { card = await cardInfoOf(args.gameId, args.cardId) } catch { card = null }
    if (!card || !card.key) return { ok: false, error: '还没认出这一局是哪张卡' }
    const saved = await saveLookCard(card.key, { world: args.world, region: args.region })
    if (!saved || !saved.ok) return { ok: false, error: (saved && saved.error) || '保存失败' }
    return { ok: true, card: saved.card }
  })

  // 一片 160 KB 的 base64（callHost 单次参数上限 256 KB，留余量）
  handle(`${name}/library-upload-chunk`, async (args = {}) => {
    sweepUploads()
    const id = String(args.uploadId || '')
    if (!id) throw new Error('缺少 uploadId')
    const data = String(args.data || '')
    if (!data) throw new Error('空分片')
    let job = uploads.get(id)
    if (!job) {
      const { base, scope } = await scopeOf(args)
      const safe = String(args.name || 'file').replace(/[\\/:*?"<>|]/g, '_')
      const path = join(library.tmpDir, `${Date.now().toString(36)}-${id}.part`)
      await mkdir(library.tmpDir, { recursive: true })
      job = { path, bytes: 0, name: safe, scope, kind: String(args.kind || 'figure'), sub: String(args.sub || ''), base, at: Date.now() }
      uploads.set(id, job)
    }
    const buffer = Buffer.from(data, 'base64')
    job.bytes += buffer.length
    job.at = Date.now()
    if (job.bytes > MAX_FILE_BYTES) {
      uploads.delete(id)
      await unlink(job.path).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:5650）：', __err) })
      throw new Error(`超过 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MB 上限`)
    }
    await appendFile(job.path, buffer)
    return { received: job.bytes }
  })

  handle(`${name}/library-upload-finish`, async (args = {}) => {
    const id = String(args.uploadId || '')
    const job = uploads.get(id)
    if (!job) throw new Error('这次上传已经过期，重新传一遍')
    uploads.delete(id)
    const placed = await library.place({ scope: job.scope, kind: job.kind, name: job.name, tmpPath: job.path, sub: job.sub })
    bumpAssets()
    const parsed = job.kind === 'figure'
      ? parseFigureName(parse(placed.name).name)
      : job.kind === 'scene'
        ? parseSceneName(parse(placed.name).name)
        : AUDIO_KINDS.includes(job.kind)
          ? parseBgmName(parse(placed.name).name)
          : null
    return { ...placed, kind: job.kind, scope: job.scope, parsed, bytes: job.bytes }
  })

  handle(`${name}/library-cancel`, async (args = {}) => {
    const id = String(args.uploadId || '')
    const job = uploads.get(id)
    if (!job) return { cancelled: false }
    uploads.delete(id)
    await unlink(job.path).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:5679）：', __err) })
    return { cancelled: true }
  })

  /** 改名 / 改角色表情 / 改地点时段。会真的重命名文件 */
  handle(`${name}/library-bind`, async (args = {}) => {
    const { base, scope } = await scopeOf(args)
    const result = await library.bind({
      scope: base === library.sharedDir ? 'shared' : scope,
      kind: String(args.kind || ''),
      rel: String(args.rel || ''),
      patch: args.patch && typeof args.patch === 'object' ? args.patch : {},
    })
    bumpAssets()
    const prefix = `${LIB_REL}/${base === library.sharedDir ? '_shared' : scope}`
    return { ...result, url: `${prefix}/${result.rel}` }
  })

  /**
   * 换档：把已经在库里的立绘挪进 男 / 女 / 通用（或退回根目录 = 未分类）。
   *
   * 分档是 2.10.2 才加的，之前传的图都在根目录；只为了换个目录就让人重传一遍不现实。
   * 支持 rels 批量：面板上「把未分类的 N 张移到这里」一次就能收拾干净。
   */
  handle(`${name}/library-move`, async (args = {}) => {
    const { base, scope } = await scopeOf(args)
    const kind = String(args.kind || 'figure')
    const sub = String(args.sub || '')
    const rels = Array.isArray(args.rels) && args.rels.length
      ? args.rels.map(rel => String(rel || '')).filter(Boolean)
      : [String(args.rel || '')].filter(Boolean)
    if (!rels.length) throw new Error('没说清要挪哪几张')
    const done = []
    const failed = []
    for (const rel of rels.slice(0, 200)) {
      try {
        done.push(await library.moveTo({
          scope: base === library.sharedDir ? 'shared' : scope,
          kind,
          rel,
          sub,
        }))
      } catch (error) {
        failed.push({ rel, error: String(error && error.message || error) })
      }
    }
    bumpAssets()
    const prefix = `${LIB_REL}/${base === library.sharedDir ? '_shared' : scope}`
    return {
      moved: done.filter(item => item.moved).length,
      failed: failed.length,
      items: done.map(item => ({ ...item, url: `${prefix}/${item.rel}` })),
      errors: failed.slice(0, 5),
    }
  })

  handle(`${name}/library-delete`, async (args = {}) => {
    const { base, scope } = await scopeOf(args)
    const gone = await library.remove({
      scope: base === library.sharedDir ? 'shared' : scope,
      kind: String(args.kind || ''),
      rel: String(args.rel || ''),
    })
    bumpAssets()
    return gone
  })

  handle(`${name}/library-doctor`, async (args = {}) => {
    let scopeInfo
    try { scopeInfo = await scopeOf(args) } catch (error) {
      if (args.scope === 'shared') throw error
      return { issues: [], counts: { figures: 0, scenes: 0, cg: 0, bgm: 0 }, known: [], missing: true, note: String(error && error.message || error) }
    }
    const { base, scope } = scopeInfo
    const gameId = String(args.gameId || '') || lastGameId
    // 这局的人：变量里的 NPC + 主角。读不到就只报「文件没匹配上」
    const known = []
    try {
      const turnNo = Number(args.turn) || 0
      const vars2 = await varsOf(gameId, turnNo || (await latestTurn(gameId)))
      const npc = vars2 && vars2.npc
      if (npc && typeof npc === 'object') {
        for (const who of Object.keys(npc)) {
          if (!who || who === '$meta') continue
          known.push(who)
        }
      }
      const player = textOf(vars2 && vars2.playerName) || (await playerNameOf(gameId))
      if (player) known.push(player)
    } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:5768）：', __err) }
    const result = await library.doctor({ base, known })
    return { ...result, scope, known }
  })

  /**
   * 服装套：读表 + 报目录里实际有哪些套。
   *
   * 两个来源要分开回，因为套表可以比目录「多」：先填「沙滩 → 海边、泳池」，
   * 图以后再生，这时候目录里没有沙滩这个文件夹，但表里得留着。
   * 界面上把两者并起来显示，缺图的套标个「还没有图」。
   */
  handle(`${name}/library-outfits`, async (args = {}) => {
    const { base, scope } = await scopeOf(args)
    const table = await library.outfitsOf(base === library.sharedDir ? 'shared' : scope)
    const dirs = new Set(await library.outfitDirsOf(join(base, KINDS.figure)))
    for (const sub of FIGURE_SUBS) {
      for (const name of await library.outfitDirsOf(join(base, KINDS.figure, sub))) dirs.add(name)
    }
    return {
      table,
      dirs: Array.from(dirs).sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')),
      // 保留字下发给界面：建套时前端要拦「默认」和男/女/通用，别让它传到后端才被悄悄改掉
      reserved: [OUTFIT_DEFAULT, ...FIGURE_SUBS],
      scope,
    }
  })

  handle(`${name}/library-outfit-set`, async (args = {}) => {
    const { base, scope } = await scopeOf(args)
    const target = base === library.sharedDir ? 'shared' : scope
    await library.saveOutfits(
      target,
      args.table && typeof args.table === 'object' ? args.table : {},
    )
    bumpAssets()
    /* 回给界面的必须是**读回来**的表，不能是落盘那份。
     * 落盘会剔掉「等于出厂预置词、且他原先没填过」的键（不往用户 manifest 里塞垃圾），
     * 直接回那份，界面上 9 类里没填过的几类当次就整行消失了 —— 看着就像「设置被重置回初始版本」。 */
    const table = await library.outfitsOf(target)
    return { table }
  })

  handle(`${name}/library-inbox`, async () => library.inbox())

  /** 待归档的一张图 → 立绘 / 背景 / 第 N 轮 CG */
  handle(`${name}/library-adopt`, async (args = {}) => {
    const { base, scope } = await scopeOf(args)
    const result = await library.adopt({
      scope: base === library.sharedDir ? 'shared' : scope,
      name: String(args.name || ''),
      kind: String(args.kind || 'cg'),
      patch: args.patch && typeof args.patch === 'object' ? args.patch : {},
    })
    bumpAssets()
    const prefix = `${LIB_REL}/${base === library.sharedDir ? '_shared' : scope}`
    return { ...result, url: `${prefix}/${result.rel}` }
  })

  /**
   * 给已经落在 cg/ 里的文件补一条归属。
   * 「收进 CG 库」是浏览器先把宿主那张图取回来再分片传进来的（插件读不到附件本体），
   * 落盘时人已经在 cg/ 里了，这一步只是把第几轮、anchor、标题记进 manifest。
   */
  handle(`${name}/library-cg-mark`, async (args = {}) => {
    const { base } = await scopeOf(args)
    const rel = String(args.rel || '')
    if (!rel.startsWith(`${KINDS.cg}/`)) throw new Error('只能给 cg 目录里的文件记归属')
    const count = await library.updateManifest(base, (manifest) => {
      manifest.cgLibrary = (manifest.cgLibrary || []).concat([{
        file: rel,
        turn: Number(args.turn) || 0,
        anchor: String(args.anchor || ''),
        caption: String(args.caption || ''),
        addedAt: Date.now(),
      }])
      return manifest.cgLibrary.length
    })
    return { ok: true, count, rel }
  })

  // ---------- 宿主媒体表：生图挂在这一轮上的图 ----------
  //
  // 生图插件把图挂在「这一轮消息」上，每条带 anchor（世界书里 <regex> 那句）。
  // 内置正文按 anchor 插在那一句之后；视觉小说自己翻页，看不到那份正文，
  // 所以这里读同一张表、用同一个 anchor，在自己的阅读流里重放一遍。
  //
  // 走文件而不是走插件接口：ctx.tavern.list() 只给「本插件自己」的媒体，
  // 拿不到生图插件的。表就在 data/plugin-media/，每条 id 前缀是局号的 base64，
  // 所以按局筛不用猜。读不到就当作没有图，不影响正文。

  let mediaCache = { at: 0, items: null }

  async function pluginMediaItems() {
    if (mediaCache.items && Date.now() - mediaCache.at < 2000) return mediaCache.items
    const dir = join(DATA_DIR, 'plugin-media')
    let entries = []
    try { entries = await readdir(dir) } catch { return [] }
    // 同一份聊天可能两种存法都在：新版酒馆把插件媒体改成 SQLite（同名 .sqlite），
    // 这时以 .sqlite 为准；只有老 .json 的聊天照旧读 .json。
    const bases = new Map()
    for (const entry of entries) {
      const m = /^([0-9a-f]+)\.(json|sqlite)$/.exec(entry)
      if (!m) continue
      const prev = bases.get(m[1])
      if (!prev || m[2] === 'sqlite') bases.set(m[1], m[2])
    }
    const items = []
    const push = item => { if (item && item.id) items.push(item) }
    // 内置 SQLite 首次加载会打一条「实验特性」警告，跟玩家无关，读的时候临时拦掉
    const loadSqlite = () => {
      const emit = process.emitWarning
      try {
        process.emitWarning = function (warning, ...rest) {
          const text = String((warning && warning.message) || warning || '')
          if (/SQLite is an experimental feature/i.test(text)) return
          return emit.call(process, warning, ...rest)
        }
        const sqlite = process.getBuiltinModule && process.getBuiltinModule('node:sqlite')
        return sqlite && typeof sqlite.DatabaseSync === 'function' ? sqlite : null
      } catch { return null } finally { process.emitWarning = emit }
    }
    let sqliteModule = null
    let sqliteLoaded = false
    for (const [base, ext] of bases) {
      try {
        if (ext === 'sqlite') {
          if (!sqliteLoaded) { sqliteLoaded = true; sqliteModule = loadSqlite() }
          const sqlite = sqliteModule
          if (sqlite) {
            const db = new sqlite.DatabaseSync(join(dir, base + '.sqlite'), { readOnly: true })
            try {
              try { db.exec('PRAGMA busy_timeout=1000') } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:5900）：', __err) }
              for (const row of db.prepare('SELECT body FROM items ORDER BY rowid').all()) {
                try { push(JSON.parse(row.body)) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:5902）：', __err) }
              }
            } finally { try { db.close() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:5904）：', __err) } }
            continue
          }
        }
        const value = JSON.parse(await readFile(join(dir, base + '.json'), 'utf8'))
        for (const item of (value && value.items) || []) push(item)
      } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:5910）：', __err) }
    }
    mediaCache = { at: Date.now(), items }
    return items
  }

  const sessionPrefix = gameId => Buffer.from(String(gameId || ''), 'utf8').toString('base64url') + '.'

  /** 诊断文件写入的排队链（理由见下面 writeVnDebugRow 的注释） */
  let vnDebugChain = Promise.resolve()

  /**
   * 排障：前端把「这一层到底拿到了什么」交上来，落到 data/vn-debug.json。
   *
   * 起因是一类很难查的现象：存储里全是对的（图 ready、anchor 逐字能在正文里找到），
   * 页面上却什么都没有。差的那一环是「浏览器手里那份正文长什么样」——
   * 正文到底多长、拆出几拍、这一层的图拿到几张、走的是舞台还是「拆不出句子就摊开原文」。
   * 这个只有前端知道，所以让它交上来，下次直接看文件，不用再猜。
   */
  handle(`${name}/vn-debug`, async (args = {}) => {
    // 串行写。两次「读-改-写」并发时，后写的那份会把前一份盖掉；
    // 更糟的是两个 writeFile 的字节互相交错，文件变成半截 JSON（实测出现过，整份记录废掉）。
    // 诊断文件唯一的价值就是「能看」，坏了等于白做，所以这里排队 + 原子替换。
    const job = vnDebugChain.then(() => writeVnDebugRow(args))
    vnDebugChain = job.then(() => undefined, () => undefined)
    return job
  })

  /**
   * 真正落一行诊断。临时文件写完再 rename：rename 是原子的，
   * 中途断电 / 并发也不会留下半截文件。
   */
  async function writeVnDebugRow(args) {
    try {
      const file = join(DATA_DIR, 'vn-debug.json')
      let list = []
      try {
        const parsed = JSON.parse(await readFile(file, 'utf8'))
        if (Array.isArray(parsed)) list = parsed
        else if (parsed && Array.isArray(parsed.entries)) list = parsed.entries
      } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:5950）：', __err) }
      const row = {
        at: new Date().toISOString(),
        turn: Number(args.turn) || 0,
        gameId: String(args.gameId || ''),
        textLen: Number(args.textLen) || 0,
        total: Number(args.total) || 0,
        folded: Boolean(args.folded),
        mediaCount: Number(args.mediaCount) || 0,
        mediaReady: Number(args.mediaReady) || 0,
        cgPlan: Array.isArray(args.cgPlan) ? args.cgPlan.slice(0, 12) : null,
        anchors: Array.isArray(args.anchors) ? args.anchors.slice(0, 6) : null,
        voiceLines: Number(args.voiceLines) || 0,
        // ★ 2.55.18：台词标注到底拿到了什么、从哪拿的、问了几轮。
        // 以前只有 `annotation`（一个词），而 `voiceLines` 记的还是**宿主官方标注**的句数，
        // 那玩意儿没开「对话头像」时恒为 0 —— 于是 40 条记录里句数全是 0，
        // 明明写着 `annotation: voice` 也查不出到底几句。白名单漏字段是踩过 6 次的坑，
        // 这里一次补齐：句数、来源、说明、轮次，外加宿主那份的句数（对照用）。
        annotationSource: String(args.annotationSource || ''),
        annotationInfo: String(args.annotationInfo || '').slice(0, 120),
        annotationTries: Number.isFinite(Number(args.annotationTries)) ? Number(args.annotationTries) : -1,
        hostLines: Number.isFinite(Number(args.hostLines)) ? Number(args.hostLines) : -1,
        head: String(args.head || '').slice(0, 60),
        // ★ 2.55.11：这一层的「画面依据」。
        // 前端一直在传这几个字段，但白名单里没有 = 前面写再多也只是白传（踩过 6 次的同一个坑）。
        // 它们是分开「变量没读到」/「读了但没匹配上」/「本来就没 HUD」的唯一线索。
        storyLen: Number(args.storyLen) || 0,
        place: String(args.place || ''),
        bg: String(args.bg || '').slice(0, 60),
        bgHow: String(args.bgHow || ''),
        carried: String(args.carried || ''),
        hasHud: Boolean(args.hasHud),
        hudAny: Boolean(args.hudAny),
        // 0 = 本层变量；N = 借的第 N 层（2.55.21）。和 carried 并排看就能分清
        // 「这一层没变量」和「读了但没匹配上」。
        hudFrom: Number(args.hudFrom) || 0,
        // -1 = 前端没传（老版本），0 = 这一层确实没有行
        outfitRows: Number.isFinite(Number(args.outfitRows)) ? Number(args.outfitRows) : -1,
        outfits: String(args.outfits || '').slice(0, 160),
        // ★ 2.55.13：每个人的好感最后读的是哪一条（`小红=12/25@好感.小红`）。
        // 卡里同一个数常抄两份，只更新其中一份时，这里能直接看出选中了哪份。
        hudAff: Array.isArray(args.hudAff) ? args.hudAff.slice(0, 16).map(String) : null,
        annotation: String(args.annotation || ''),
        // 同步渲染链（2.49.1 首版，2.49.2 改成「只抓同步链」）：同一组件在 5 毫秒内
        // 连着渲染 26 次以上时才补上这几个字段 —— 那才是 React 抛 #185 的形状。
        // 正常打字（24ms 一次）不会触发，2.49.1 那种「800ms 内数次数」会误报，已改掉。
        // `stormStack` 是当时的调用栈，用来定位到底是哪一行在 setState。
        ...(args.storm ? {
          storm: String(args.storm).slice(0, 40),
          stormCount: Number(args.stormCount) || 0,
          ...(args.stormStack ? { stormStack: String(args.stormStack).slice(0, 900) } : null),
        } : null),
        // 崩溃现场（2.49.2）：插件自己那层 ErrorBoundary 接到的错误。宿主的边界只收
        // error、把 componentStack 扔了，而 React 生产版抛 #185 时又不说哪个组件，
        // 所以这一份是唯一能定位的线索：error.stack 里有 setState 的调用点。
        ...(args.crash ? {
          crash: String(args.crash).slice(0, 300),
          ...(args.crashStack ? { crashStack: String(args.crashStack).slice(0, 1500) } : null),
          ...(args.crashComponents ? { crashComponents: String(args.crashComponents).slice(0, 1500) } : null),
        } : null),
      }
      list.push(row)
      const tmp = file + '.tmp'
      await writeFile(tmp, JSON.stringify(list.slice(-40), null, 1), 'utf8')
      await rename(tmp, file)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) }
    }
  }

  /**
   * 一轮里的图按「镜头组」排好。
   *
   * 要解决的是连拍：一组 4 张是**并发**出的，谁先出完完全随机，
   * 按 `updatedAt` 排会把第 3 张排到第 1 张前面，播放顺序就乱了。
   *
   * 规则分三层，一层比一层退：
   *   ① 同一 group 的排在一起，组内按 seq 升序（新数据）；
   *   ② 没有 group 的条目（老记录、库里的 CG）**完全不动** —— 「读不懂就退化」是底线，
   *      宁可排不出连拍，也不许因此不出图；
   *   ③ 组与组之间保持传进来的顺序。
   *
   * ③ 为什么不用时间排：宿主那边（纯文字模式）读的是同一条记录，`list()` 就是
   * 按存储数组顺序返回，也就是 attach 的顺序、即规划的顺序。这边要是按 `updatedAt`
   * 重排一次，同一个故事在两种模式里图的先后就可能不一样 —— 那种不一致最难查。
   */
  function orderByShot(list) {
    const out = []
    const placed = new Set()
    for (const row of list) {
      const group = String(row.group || '')
      if (!group) { out.push(row); continue }
      if (placed.has(group)) continue
      placed.add(group)
      const members = list
        .filter(item => String(item.group || '') === group)
        .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))
      for (const item of members) out.push(item)
    }
    return out
  }

  /**
   * 这一局每一轮的图。回给客户端的字段故意少：
   * 位置（anchor）、状态、标题、取图地址，就这四样。
   */
  handle(`${name}/turn-media`, async (args = {}) => {
    const gameId = String(args.gameId || '') || lastGameId
    if (!gameId) return { turns: {} }
    const prefix = sessionPrefix(gameId)
    const items = await pluginMediaItems()
    const turns = {}
    for (const item of items) {
      if (!String(item.id).startsWith(prefix)) continue
      const turn = Number(item.turn) || 0
      if (!turn) continue
      if (!String(item.kind || '').includes('image')) continue
      if (!turns[turn]) turns[turn] = []
      turns[turn].push({
        id: item.id,
        turn,
        status: String(item.status || ''),
        progress: Number(item.progress) || 0,
        anchor: String(item.anchor || ''),
        caption: String(item.caption || ''),
        error: String(item.error || ''),
        ready: Boolean(item.attachment) && item.status === 'ready',
        updatedAt: Number(item.updatedAt) || 0,
        // 连拍：这一张属于哪一组镜头、组内第几张。老记录没有 → 空串 / 0，
        // 排的时候当成「自成一组」，顺序和以前一模一样。
        group: String((item.data && item.data.group) || ''),
        seq: Number(item.data && item.data.seq) || 0,
        // 宿主这条地址会自己校验正文版本：正文改过就直接 404，不会给出旧图
        url: item.attachment
          ? `/api/dsh-tavern/plugin-media?sessionId=${encodeURIComponent(gameId)}&id=${encodeURIComponent(item.id)}&v=${Number(item.updatedAt) || 0}`
          : '',
      })
    }
    // 库里的 CG 也一起回：正文一改，宿主那份附件就 404（它按正文版本校验），
    // 「收进 CG 库」拷进来的那份才是对着这一句长期有效的。以前只写进清单没人读，
    // 于是按钮按下去拷了文件，改一次正文照样看不到 —— 等于白收。
    try {
      const card = await cardInfoOf(gameId, args.cardId)
      const bases = []
      if (card) bases.push({ scope: card.key, base: join(library.root, card.key) })
      bases.push({ scope: 'shared', base: library.sharedDir })
      for (const entry of bases) {
        let manifest = null
        try { manifest = await library.manifestOf(entry.base) } catch { continue }
        for (const row of (manifest && manifest.cgLibrary) || []) {
          const turn = Number(row && row.turn) || 0
          const file = String(row && row.file || '')
          if (!turn || !file) continue
          const rel = file.startsWith('cg/') ? file : `cg/${file}`
          const url = `${LIB_REL}/${entry.scope === 'shared' ? '_shared' : entry.scope}/${rel}`
          const list = turns[turn] || (turns[turn] = [])
          // 附件那边同一句已经有能看的图 → 不重复插一张
          if (list.some(row2 => row2.ready && row2.anchor && row2.anchor === String((row && row.anchor) || ''))) continue
          if (list.some(row2 => row2.url === url)) continue
          list.push({
            id: 'lib:' + url,
            turn,
            status: 'ready',
            progress: 1,
            anchor: String((row && row.anchor) || ''),
            caption: String((row && row.caption) || parse(file).name || ''),
            error: '',
            ready: true,
            updatedAt: Number((row && row.addedAt) || 0),
            fromLibrary: true,
            // 这个路径要交给浏览器的 assetUrl()，不是直接当 src
            url,
          })
        }
      }
    } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（index.mjs:6126）：', __err) }

    for (const key of Object.keys(turns)) {
      turns[key] = orderByShot(turns[key])
    }
    return { turns, version: annotateMode, sync: SYNC_VERSION }
  })
}
