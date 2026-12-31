/* dsh-tavern-visual-novel 浏览器半边。
 *
 * 两件事：
 *   1. 侧栏底部加一个「配音」入口，尽量排在「本地生图」上面
 *   2. 点开后是配音控制台：服务状态 / 7 个音色试听 / 一键把音色写进角色素材
 *
 * 真正的合成在宿主侧（index.mjs 的 speechProvider 与 handle），
 * 这里只通过 tavernUi.callHost 调它。接口拿不到时安静降级，绝不在启动阶段抛错。
 */
window.__ModuleLoader__.load({
  id: 'dsh-tavern-visual-novel',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const NS = 'dsh-tavern-visual-novel'
    const VN_EVENT = 'dsh-tavern-visual-novel:open-vn'

    /** apply 里填上，组件通过它调宿主 */
    let host = null

    /** apply 里填上，舞台组件用它调 playMusic / assetUrl */
    let tavernUiRef = null

    // ---------- 场景结果的跨层缓存 ----------
    //
    // 正文每一层都会问一次「这一轮在哪、什么天气、用哪张图」，问到的结果按 gameId:turn 存下来，
    // 翻回去看老楼层就不再问。缓存是模块级的 —— 换对话、关掉再开都还在。
    //
    // 代价是：面板上改了天气 / 地点之后，舞台用的还是缓存里那份旧快照，
    // 看着像「改了没生效」，切走再切回来也一样（缓存没清）。
    // 所以改值、换源成功之后要调 invalidateScenes()：把这一局的缓存扔掉，
    // 并通知已经挂在上面的楼层重新问一次。
    const SCENE_CACHE = new Map()
    const sceneWatchers = new Set()

    function invalidateScenes(gameId) {
      const prefix = gameId ? gameId + ':' : ''
      for (const key of Array.from(SCENE_CACHE.keys())) {
        if (!prefix || key.startsWith(prefix)) SCENE_CACHE.delete(key)
      }
      for (const watcher of Array.from(sceneWatchers)) {
        try { watcher(gameId) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:49）：', __err) }
      }
    }

    function uiNow() {
      return tavernUiRef
    }

    // ---------- 记住「现在玩的是哪一局」 ----------
    //
    // 侧栏那个入口是全局插槽，拿不到 sessionId；openOverlay 的 gameId 也要插件自己给。
    // 以前没给，服务端就不知道是哪张卡：面板显示「未开局」，或者干脆用了上一个对话的卡名
    // （看到「深渊回响」那种别的卡的名字就是这么来的）。
    // 办法：正文渲染时把 gameId 记下来（内存 + localStorage），开面板时带上。
    const GAME_MEMO_KEY = 'dsh-vn-game'
    const CARD_MEMO_KEY = 'dsh-vn-card'
    let gameMemo = ''

    function rememberGame(gameId) {
      const value = String(gameId || '')
      if (!value) return
      gameMemo = value
      try { window.localStorage.setItem(GAME_MEMO_KEY, value) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:71）：', __err) }
    }

    function currentGameId() {
      if (gameMemo) return gameMemo
      try { gameMemo = window.localStorage.getItem(GAME_MEMO_KEY) || '' } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:76）：', __err) }
      return gameMemo
    }

    /** 面板里手动挑的卡（没开局、或想整理别的卡时用） */
    function cardMemo() {
      try { return window.localStorage.getItem(CARD_MEMO_KEY) || '' } catch { return '' }
    }

    function setCardMemo(cardId) {
      try {
        if (cardId) window.localStorage.setItem(CARD_MEMO_KEY, cardId)
        else window.localStorage.removeItem(CARD_MEMO_KEY)
      } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:89）：', __err) }
    }

    // ---------- 小工具 ----------

    function base64ToBlob(base64, mediaType) {
      const binary = atob(base64)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
      return new Blob([bytes], { type: mediaType || 'audio/wav' })
    }

    // ---------- 样式 ----------

    const sectionTitle = {
      fontSize: '13px',
      fontWeight: 600,
      color: '#9fb0c8',
      margin: '16px 0 8px',
      letterSpacing: '.04em',
    }

    const cardStyle = {
      background: 'rgba(255,255,255,.04)',
      border: '1px solid rgba(255,255,255,.08)',
      borderRadius: '10px',
      padding: '12px 14px',
    }

    /* 卡片内部的子分区。2.41.0 起用来放「补充选项预设」：
     * 它跟「把选项变成按钮」是**同一件事的下一层**（选项这个功能缺了原料怎么办），
     * 平铺成一张同级卡片会让人以为那是另一个不相干的功能。 */
    const subBlock = {
      marginTop: '14px',
      paddingTop: '12px',
      borderTop: '1px solid rgba(255,255,255,.09)',
    }
    const subHead = {
      display: 'flex', alignItems: 'center', gap: '7px',
      fontSize: '12.5px', fontWeight: 600, color: '#c3d0e2',
      letterSpacing: '.02em',
    }
    // 竖条：一眼看出「这是上一块里面的」，不是新的一块
    const subBar = {
      width: '3px', height: '12px', borderRadius: '2px',
      background: 'rgba(126,208,192,.75)', flex: '0 0 auto',
    }
    const subTag = {
      fontSize: '11px', fontWeight: 400, color: '#6b7688',
      border: '1px solid rgba(255,255,255,.1)', borderRadius: '999px',
      padding: '1px 7px', lineHeight: 1.5,
    }

    const btn = (active, disabled) => ({
      background: active ? 'rgba(96,165,250,.22)' : 'rgba(255,255,255,.06)',
      color: disabled ? '#6b7688' : '#dfe4ec',
      border: '1px solid ' + (active ? 'rgba(96,165,250,.6)' : 'rgba(255,255,255,.14)'),
      borderRadius: '8px',
      padding: '6px 12px',
      cursor: disabled ? 'default' : 'pointer',
      fontSize: '12.5px',
      fontFamily: 'inherit',
    })

    /** 字节数说人话 */
    function formatBytes(value) {
      const bytes = Number(value) || 0
      if (bytes < 1024) return bytes + ' B'
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
      if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(2) + ' MB'
      return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB'
    }

    const selectStyle = {
      background: '#0f131a',
      color: '#dfe4ec',
      border: '1px solid rgba(255,255,255,.16)',      borderRadius: '8px',
      padding: '5px 8px',
      fontSize: '12.5px',
      fontFamily: 'inherit',
      minWidth: '120px',
    }

    // 角色音色那一列是「可选可填」的输入框，不是下拉框
    const inputStyle = {
      background: '#0f131a',
      color: '#dfe4ec',
      border: '1px solid rgba(255,255,255,.16)',
      borderRadius: '8px',
      padding: '5px 8px',
      fontSize: '12.5px',
      fontFamily: 'inherit',
    }

    // 二选一的按钮（本地 audio.cpp / 自定义 API）
    const seg = active => ({
      padding: '6px 14px',
      borderRadius: '8px',
      border: '1px solid ' + (active ? 'rgba(96,165,250,.65)' : 'rgba(255,255,255,.14)'),
      background: active ? 'rgba(96,165,250,.16)' : 'transparent',
      color: active ? '#93c5fd' : '#9aa6b6',
      fontSize: '12.5px',
      fontFamily: 'inherit',
      cursor: 'pointer',
    })

    // 表单一行：上面标题、中间控件、下面小字说明
    const field = (label, control, hint) => h('div', { style: { marginBottom: '10px' } },
      h('div', { style: { color: '#9aa6b6', fontSize: '12px', marginBottom: '3px' } }, label),
      control,
      hint ? h('div', { style: { color: '#6b7688', fontSize: '11px', marginTop: '3px' } }, hint) : null,
    )

    /** 能力徽章：有这个能力是亮色，没有就压暗并划线，一眼看出模型缺什么 */
    const capBadge = (label, on) => h('span', {
      key: label,
      title: on ? '这个模型支持' : '这个模型不支持',
      style: {
        padding: '1px 7px',
        borderRadius: '999px',
        fontSize: '11px',
        border: '1px solid ' + (on ? 'rgba(74,222,128,.45)' : 'rgba(255,255,255,.14)'),
        background: on ? 'rgba(74,222,128,.12)' : 'transparent',
        color: on ? '#86efac' : '#5c6779',
        textDecoration: on ? 'none' : 'line-through',
        whiteSpace: 'nowrap',
      },
    }, label)

    /**
     * 模型参数的中文名。没列到的参数直接用原字段名——
     * audio.cpp 以后加新参数时不需要改这里，界面照样能生成控件。
     */
    const OPTION_LABELS = {
      instruct: '音色描述',
      reference_text: '参考音频逐字稿',
      guidance_scale: '描述遵循强度',
      seed: '随机种子',
      temperature: '随机度',
      depth_temperature: '深层随机度',
      language: '语言',
      voice_id: '内置音色',
      template_name: '合成模板',
      emotion_text: '情绪描述',
      emotion_alpha: '情绪强度',
      num_inference_steps: '推理步数',
      speed: '语速',
      voice_samples: '参考样本',
      x_vector_only_mode: '只学音色不学内容',
      duration_scale: '时长缩放',
      max_tokens: '最长时长',
      min_tokens: '最短时长',
      text_chunk_size: '分段长度',
      text_chunk_mode: '分段方式',
      top_k: '采样候选数',
      top_p: '采样累计概率',
      repetition_penalty: '重复惩罚',
      do_sample: '随机采样',
      max_frames: '最长帧数',
      min_frames: '最短帧数',
      stop_threshold: '停止阈值',
      use_emotion_text: '启用情绪描述',
      interval_silence_ms: '句间静音（毫秒）',
      stream_chunk_policy: '流式分块策略',
      stream_frames_per_event: '每次推送帧数',
    }
    const optionLabel = name => OPTION_LABELS[name] || name
    /** 参数说明：只解释最常被问到的几个，其余留空 */
    const OPTION_HINTS = {
      instruct: '这个模型用文字描述来控制音色和语气。角色在「角色素材」里填的声音名会换算成这里的描述。',
      reference_text: '参考音频里逐字对应的稿子，要和音频一字不差。',
      guidance_scale: '越高越严格照描述来，低了音色会飘。Breeze 建议 4。',
      seed: '固定种子 + 同一句台词 = 每次都一样的声音，方便复现。',
      temperature: '越高越有起伏，也越容易跑调。',
      language: '有的模型要显式指定语言，auto 表示自己判断。',
      voice_id: '用模型自带的那几个音色，不走文字描述。',
      template_name: '决定这次合成走「零样本克隆」「跨语言」还是「描述控制」。',
      emotion_text: '有的模型要单独一段情绪文字，和音色描述分开填。',
      num_inference_steps: '越高越慢越稳。',
      speed: '大于 1 变快。',
    }
    const optionHint = name => OPTION_HINTS[name] || ''

    /** 一个参数 → 一个控件。类型照规格来：bool 复选框、enum 下拉、int/float 数字框、其余文本框 */
    const optionControl = (item, value, onChange) => {
      if (item.type === 'bool') {
        return h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', color: '#dfe4ec' } },
          h('input', { type: 'checkbox', checked: value === true, onChange: event => onChange(event.target.checked) }),
          value === true ? '开' : '关',
        )
      }
      if (Array.isArray(item.values) && item.values.length) {
        return h('select', {
          style: { ...selectStyle, width: '100%', boxSizing: 'border-box' },
          value: value === null || value === undefined ? '' : String(value),
          onChange: event => onChange(event.target.value),
        },
          h('option', { value: '' }, '（模型默认）'),
          item.values.map(choice => h('option', { key: String(choice), value: String(choice) }, String(choice))),
        )
      }
      if (item.type === 'int' || item.type === 'float') {
        return h('input', {
          type: 'number',
          step: item.type === 'int' ? '1' : 'any',
          style: { ...inputStyle, width: '100%', boxSizing: 'border-box' },
          value: value === null || value === undefined ? '' : value,
          onChange: event => onChange(event.target.value === '' ? '' : Number(event.target.value)),
        })
      }
      return h('input', {
        style: { ...inputStyle, width: '100%', boxSizing: 'border-box' },
        value: value === null || value === undefined ? '' : String(value),
        onChange: event => onChange(event.target.value),
      })
    }

    /**
     * 声音设计那块的外观。
     * 这里只写布局：底色、边框、字色交给 effect 用 !important 压，
     * 因为宿主皮肤里有的规则会把这块压成白底，普通内联样式赢不了。
     */
    const formCard = {
      position: 'relative',
      borderRadius: '10px',
      padding: '12px',
      marginBottom: '4px',
    }
    /** 强制这层元素的外观，每次渲染后都重压一遍 */
    const FORM_SKIN = [
      ['background', '#151b24'],
      ['background-color', '#151b24'],
      ['background-image', 'none'],
      ['border', '1px solid rgba(255,255,255,.14)'],
      ['border-radius', '10px'],
      ['padding', '12px'],
      ['color', '#dfe4ec'],
      // 宿主皮肤可能用 inset 阴影刷底面，它会画在背景之上、文字之下
      ['box-shadow', 'none'],
      ['text-shadow', 'none'],
      // 里面的输入框、下拉框也按深色渲染
      ['color-scheme', 'dark'],
    ]
    /** 声音设计里的按钮：给实色，别用半透明白 */
    const formBtn = (disabled) => ({
      padding: '5px 12px',
      borderRadius: '8px',
      border: '1px solid ' + (disabled ? 'rgba(255,255,255,.10)' : 'rgba(90,169,255,.55)'),
      background: disabled ? '#1c232d' : '#1d3550',
      color: disabled ? '#69737f' : '#cfe6ff',
      fontSize: '12.5px',
      fontFamily: 'inherit',
      cursor: disabled ? 'default' : 'pointer',
    })


    // ---------- 视觉小说浮层 ----------
    //
    //  跟配音控制台彻底分开：独立事件、独立开关、独立标题、独立组件。
    //  这里只放「显示」类设置，一行都不碰配音。
    //
    //  以后要拆成两个插件，这一整块连同 VnLauncher / VnTurn 一起搬走就行。

    // ---------- 素材库 ----------
    //
    // 两级：本卡 / 通用 _shared。文件名是唯一真相，改角色表情 = 真的重命名文件。
    // 上传必须分片：callHost 一次最多 256 KB，图片动辄几 MB。

    const UPLOAD_SLICE = 160 * 1024
    /* 一次拖进来的上限（2.56.2）：原来写死 20 张，拖整个文件夹（比如 120 张）时后面的
     * 被静默丢掉，看着就是「只录入了一部分」。抬到 300，真超了也会明说传了多少、还剩多少。 */
    const UPLOAD_MAX = 300
    const KIND_LABEL = { figure: '立绘', pool: '路人', scene: '背景', cg: 'CG', bgm: 'BGM', env: '环境音', sfx: '音效' }
    /** 三类音频：上传只收音频、命名走同一套解析 */
    const isAudioKind = (k) => k === 'bgm' || k === 'env' || k === 'sfx'
    /**
     * 素材试听：在素材页点一下就能听，不用开新窗口。
     *
     * 独立一个 `<audio>`，**不占 BGM 那两条轨** —— 占了就得先停正文的音乐，
     * 试听完再决定要不要恢复，状态一乱就回不去了。这里只做两件事：
     * 播这一首、把 BGM 临时压低。压低的倍数跟 CG 那一档共用 `Bgm.duck`，
     * 所以收工时恢复的是「正常音量」而不是写死的 1.0。
     *
     * 试的是哪一首存在模块级：素材页切标签会卸载组件，但歌不能因此停一半。
     */
    const Preview = (function () {
      let el = null
      let current = ''
      let ducked = false
      const watchers = new Set()

      function emit() {
        for (const fn of Array.from(watchers)) {
          try { fn(current) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:388）：', __err) }
        }
      }

      function ensure() {
        if (el) return el
        if (typeof document === 'undefined') return null
        try {
          el = document.createElement('audio')
          el.loop = true          // 试听是个片段，别两分钟就自己停
          el.preload = 'auto'
          el.volume = 0.85
          el.style.display = 'none'
          ;(document.body || document.documentElement).appendChild(el)
        } catch { el = null }
        return el
      }

      function unduck() {
        if (!ducked) return
        ducked = false
        try { Bgm.duck(false, 260) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:409）：', __err) }
      }

      function stop() {
        current = ''
        try { if (el) { el.pause(); el.removeAttribute('src'); el.load() } } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:414）：', __err) }
        unduck()
        emit()
      }

      /** 点同一首 = 停；点另一首 = 换。rel 变了才算换歌，光点同一张卡片不会重置进度 */
      function toggle(rel, url) {
        const name = String(rel || '')
        if (!name) return ''
        const node = ensure()
        if (!node) return ''
        if (current === name && !node.paused) { stop(); return '' }
        if (!ducked) {
          ducked = true
          try { Bgm.duck(true, 220) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:428）：', __err) }
        }
        current = name
        try {
          if (node.getAttribute('src') !== url) node.src = url
          try { node.currentTime = 0 } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:433）：', __err) }
          const played = node.play()
          if (played && typeof played.catch === 'function') played.catch(() => { current = ''; emit() })
        } catch { current = '' }
        emit()
        return current
      }

      function watch(fn) {
        watchers.add(fn)
        return () => { watchers.delete(fn) }
      }

      return { toggle, stop, watch, current: () => current }
    })()

    /** 上传框里按当前分类给的例子（只写一个「开心」不够，见下面的命名规则面板） */
    const KIND_EXAMPLE = {
      figure: '小艾_joy.png', pool: '游戏世界_一区_人类_黑客_青年_01.webp', scene: '酒馆_夜晚.jpg', cg: '随意命名',
      bgm: '酒馆_开心1.ogg', env: '酒馆.ogg', sfx: '开心.ogg',
    }
    const KIND_SAMPLE_RESULT = {
      figure: '小艾 · 开心（组）', pool: '游戏世界 · 一区 · 黑客 · 青年', scene: '酒馆 · 夜晚', cg: 'CG 库',
      bgm: '酒馆 · 开心', env: '酒馆（这个地点常驻）', sfx: '开心（CG 出现时放一次）',
    }
    /**
     * 上传区那行「推荐规格」。
     *
     * 数字不是拍的，是照舞台真实的显示方式倒推的：
     *  · 立绘 —— CSS 是 `height:100%;width:auto;object-fit:contain;object-position:bottom`，
     *    也就是**高度撑满、等比缩、脚底贴底**。舞台高 `52vh`（min 320 / max 660px），
     *    1080p 下 125% 缩放就是 ~700 物理像素，全屏阅读器里更高 —— 长边 1600 有富余，
     *    又不至于每张都传两三个 MB。
     *  · 背景 —— `background-size:cover`，铺满必然裁边，所以按 16:9 做、主体别贴边。
     *  · CG —— `object-fit:contain`，不裁；16:9 正好铺满，别的比例两侧留黑。
     *  · 音频 —— BGM 与环境音是 `loop = true` 的两条轨（要能接上），音效 `loop = false` 只响一次。
     * 格式则直接照 library.mjs 的 IMAGE_EXT / AUDIO_EXT 写，不写「理论上支持」的东西。
     */
    const KIND_SPEC = {
      figure: { size: '1200×1600（3:4 竖图）', fmt: 'webp / png', tip: '脚底贴着图片下沿，头顶留一点空' },
      pool: { size: '1200×1600（3:4 竖图）', fmt: 'webp / png', tip: '路人没有情绪，一张就够' },
      scene: { size: '1920×1080（16:9）', fmt: 'jpg / webp', tip: '铺满会裁边，主体别贴边' },
      cg: { size: '1920×1080（16:9）', fmt: 'jpg / webp', tip: '显示时等比铺开，别的比例两侧留黑' },
      bgm: { size: '1~3 分钟、能接上', fmt: 'mp3 / ogg · 128~192 kbps', tip: '循环播，单首 1~3 MB 就够' },
      env: { size: '30 秒~2 分钟、能接上', fmt: 'mp3 / ogg', tip: '按地点循环播' },
      sfx: { size: '一秒以内', fmt: 'mp3 / ogg', tip: 'CG 弹出那一下放一次' },
    }
    /** 没登记的 kind 也要有话说，不能因为查不到就整行消失 */
    const specOf = (k) => KIND_SPEC[k] || { size: '按画面需要', fmt: '常见格式都认', tip: '' }
    const MOOD_TEXT = {
      joy: '开心', sad: '难过', angry: '生气', surprise: '惊讶',
      fear: '害怕', love: '亲密', calm: '平静', 默认: '兜底',
    }

    /** ArrayBuffer → base64，分段拼，别把整个图塞进 fromCharCode 的参数里 */
    function base64Of(buffer) {
      const bytes = new Uint8Array(buffer)
      const step = 0x8000
      let binary = ''
      for (let i = 0; i < bytes.length; i += step) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step))
      }
      return btoa(binary)
    }

    /** 传一个文件：切片 → 逐片发给宿主 → 落盘。sub 只有立绘用（男/女/通用） */
    async function uploadFile({ file, scope, kind, gameId, cardId, sub, onProgress }) {
      const uploadId = 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
      const total = Math.max(1, Math.ceil(file.size / UPLOAD_SLICE))
      let bytes = 0
      for (let i = 0; i < total; i += 1) {
        const piece = file.slice(i * UPLOAD_SLICE, (i + 1) * UPLOAD_SLICE)
        const buffer = await piece.arrayBuffer()
        const result = await host.call('library-upload-chunk', {
          uploadId,
          name: file.name,
          scope,
          kind,
          // 子档只在第一片建任务时读一次，后面几片带不带都一样 —— 全带上，省得漏
          sub: sub || '',
          gameId,
          cardId,
          index: i,
          total,
          data: base64Of(buffer),
        })
        bytes = (result && result.received) || bytes + buffer.byteLength
        if (onProgress) onProgress(Math.min(1, bytes / Math.max(1, file.size)))
      }
      const placed = await host.call('library-upload-finish', { uploadId })
      // 新图进库了：正文那边得重新问一次图谱，不然还是老样子
      invalidateFigures()
      // 2.57.1：背景传上来了，台上那一层也得重问一次 `/scene` —— 只喊立绘那边不够，
      // 背景的旧快照还缓存着，画面要按 F5 才换。
      if (kind === 'scene' && gameId) invalidateScenes(gameId)
      return placed
    }

    /**
     * 把拖进来的东西变成文件列表。
     *
     * 直接读 dataTransfer.files 的话，拖一个文件夹进来会得到「一个 0 字节、没有扩展名的条目」，
     * 过滤完是空的，于是弹出「这些文件不是图片（音频请切到 BGM 分类再传）」——
     * 拖文件夹的人看到这句只会更迷糊。这里走 webkitGetAsEntry 递归，把里面的图/音频捞出来。
     */
    async function filesFromDrop(dataTransfer) {
      const items = dataTransfer && dataTransfer.items
      const plain = Array.from((dataTransfer && dataTransfer.files) || [])
      if (!items || !items.length || typeof items[0].webkitGetAsEntry !== 'function') {
        return { files: plain, folders: 0, inside: 0, sub: '' }
      }
      const files = []
      let folders = 0
      let inside = 0
      // 拖进来的是「女 / 男 / 通用」这一层文件夹时，顺手把名字当落点带给上传 ——
      // 不然停在「全部」时拖文件夹会全落进「通用」档，和来源文件夹对不上（2.56.2）。
      const folderSubs = []
      const readBatch = (reader) => new Promise((resolve) => reader.readEntries(resolve, () => resolve([])))
      const walk = async (entry, depth) => {
        if (!entry) return
        if (entry.isFile) {
          const file = await new Promise((resolve) => entry.file(resolve, () => resolve(null)))
          if (file) { files.push(file); inside += 1 }
          return
        }
        if (!entry.isDirectory || depth >= 4) return
        if (depth === 0 && /^(男|女|通用)$/.test(String(entry.name || ''))) folderSubs.push(String(entry.name))
        folders += 1
        const reader = entry.createReader()
        // readEntries 一次最多回 100 条，要一直读到空数组
        for (;;) {
          const batch = await readBatch(reader)
          if (!batch || !batch.length) break
          for (const child of batch) await walk(child, depth + 1)
        }
      }
      for (const item of Array.from(items)) {
        if (item.kind !== 'file') continue
        const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null
        await walk(entry, 0)
      }
      // 有的环境拿不到 entry，退回普通文件列表
      return { files: files.length ? files : plain, folders, inside, sub: folderSubs.length === 1 ? folderSubs[0] : '' }
    }

    /** 面板用的一句话统计 */
    function libraryBadge(counts) {
      if (!counts) return ''
      return '立绘 ' + counts.figures + ' · 背景 ' + counts.scenes + ' · CG ' + counts.cg + ' · BGM ' + counts.bgm
    }

    /**
     * 素材缩略图。
     *
     * 两条规矩都是踩出来的：
     *   ① object-fit 用 contain、长边贴边：cover 会把竖构图立绘的脸裁掉半张，
     *      目录里看到的东西和实际用的图对不上；
     *   ② 取图失败自己重试：刷新后素材服务偶尔还没就绪，或者这张刚传完、
     *      宿主那头还在落盘，第一次 404 就画一个裂图，最容易被当成文件丢了。
     *      重试 4 次，每次换个 ?r=n 绕开缓存；四次都不行才写「取不到图」。
     */
    function Thumb(props) {
      const rel = String(props.rel || '')
      const kind = String(props.kind || '')
      const box = Number(props.boxHeight) || 116
      const [tryNo, setTryNo] = useState(0)
      const [loaded, setLoaded] = useState(false)
      const timerRef = useRef(null)
      // 换了图就从头再试
      useEffect(() => { setTryNo(0); setLoaded(false) }, [rel])
      const dead = tryNo > 4

      const api = uiNow()
      let src = ''
      if (rel && api && typeof api.assetUrl === 'function') {
        try {
          src = api.assetUrl(rel) + (tryNo ? (rel.indexOf('?') >= 0 ? '&' : '?') + 'r=' + tryNo : '')
        } catch { src = '' }
      }

      const retry = () => {
        if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null }
        setTryNo(value => (value > 4 ? value : value + 1))
      }

      // 图半天不回来也当失败处理：宿主那头卡住时 onError 根本不会触发
      useEffect(() => {
        if (!src || dead || loaded) return undefined
        timerRef.current = setTimeout(retry, 6000)
        return () => { if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null } }
      }, [src, dead, loaded])

      const base = {
        height: box + 'px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#10151d',
        overflow: 'hidden',
      }

      // 音频不是图，别让 <img> 去 404 四次
      if (isAudioKind(kind)) {
        // bare = 卡片里用：中间那块留给叠上去的播放圆钮，别在这儿再画一遍 ♪ 和文件名
        if (props.bare) return h('div', { style: base })
        return h('div', { style: { ...base, flexDirection: 'column', gap: '2px' } },
          h('span', { style: { fontSize: '20px', color: '#7f8ea4', lineHeight: 1 } }, '♪'),
          h('span', {
            style: {
              fontSize: '10px', color: '#6b7688', maxWidth: '86%',
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            },
          }, props.name || ''))
      }

      return h('div', { style: base },
        src && !dead
          ? h('img', {
              key: tryNo,
              src,
              alt: props.name || '',
              // 长边缩放：整张图都在，绝不裁脸
              style: {
                maxWidth: '100%', maxHeight: '100%', width: 'auto', height: 'auto',
                objectFit: 'contain', display: 'block',
              },
              onLoad: () => setLoaded(true),
              onError: retry,
            })
          : h('span', {
              style: { fontSize: '10.5px', color: '#6b7688', textAlign: 'center', padding: '0 6px', lineHeight: 1.5 },
            }, dead ? '取不到图' : '载入中…'),
      )
    }

    // ---------- 生图挂在这一轮上的图 ----------
    //
    // 生图插件把图挂在消息上，每条带 anchor（世界书里 <regex> 那句）。
    // 内置正文按 anchor 插在那一句之后；视觉小说自己翻页，本来完全看不见这些图。
    // 这里读同一张表、用同一个 anchor，在自己的阅读流里重放一遍。

    /** 归一化：比 anchor 时忽略标点和空白，模型经常改一两个标点 */
    function cgNorm(value) {
      return String(value || '').replace(/[\s，。！？、；：「」『』“”‘’"'（）()《》…·,.!?;:~—\-—]/g, '')
    }

    /**
     * anchor 那句话落在第几拍。找不到返回 -1（调用方退到这一层开头）。
     *
     * 三档，从严到松：
     *   ① 整句包含 —— 世界书要求逐字复制，正常都走这一档
     *   ② anchor 包含这一句 —— anchor 跨了两句时，落在第一句
     *   ③ 前 12/10/8/6 字 —— 模型改了一两个字，逐字比对会整段落空
     * 最后一档才降级：宁可位置差一句，也别把图丢到这一层开头。
     */
    function cgBeatIndex(beats, anchor) {
      const target = cgNorm(anchor)
      if (!target || !beats || !beats.length) return -1
      const texts = beats.map(beat => cgNorm(beat && beat.text))
      for (let i = 0; i < texts.length; i += 1) {
        if (texts[i] && texts[i].includes(target)) return i
      }
      for (let i = 0; i < texts.length; i += 1) {
        if (texts[i] && texts[i].length >= 6 && target.includes(texts[i])) return i
      }
      for (const length of [12, 10, 8, 6]) {
        if (target.length < length) continue
        const head = target.slice(0, length)
        for (let i = 0; i < texts.length; i += 1) {
          if (texts[i] && texts[i].includes(head)) return i
        }
      }
      return -1
    }

    /**
     * 这一局每一轮的图：轮号 → 图（含位置、状态）。
     *
     * 楼层是虚拟滚动的，一屏可能挂着好几楼，每楼各拉一次就浪费了 ——
     * 所以做成模块级单例：一个 gameId 只拉一次，出图中的话 3 秒后自己再问一遍，
     * 出完所有楼层一起刷新，不用用户手动刷新页面。
     */
    const mediaStore = { gameId: '', turns: {}, timer: null, subs: new Set(), watched: false }

    function pullTurnMedia(gameId) {
      if (!gameId || !host) return
      host.call('turn-media', { gameId })
        .then((result) => {
          if (mediaStore.gameId !== gameId) return
          const turns = (result && result.turns) || {}
          mediaStore.turns = turns
          const pending = Object.values(turns).some(list => (list || []).some(item => item.status === 'pending'))
          mediaStore.subs.forEach(fn => { try { fn() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:725）：', __err) } })
          if (mediaStore.timer) { clearTimeout(mediaStore.timer); mediaStore.timer = null }
          // 出图中：3 秒一问。安静下来也不是就不问了 —— 生图是「先回一张待出」的，
          // 上一秒还什么都没有，半分钟后图才落盘。以前只在这种「pending」状态下轮询，
          // 于是图出来了页面也不再问，第 13 页该有的插图就那么一直空着（切层/刷新才回来）。
          // 现在空转也留一条慢心跳，切回窗口时再补一次。
          mediaStore.timer = setTimeout(() => pullTurnMedia(gameId), pending ? 3000 : 25000)
        })
        .catch(() => {
          // 后端一时读不到不该就此断掉：慢心跳继续，图出来了还能补上
          if (mediaStore.gameId !== gameId) return
          if (mediaStore.timer) clearTimeout(mediaStore.timer)
          mediaStore.timer = setTimeout(() => pullTurnMedia(gameId), 25000)
        })
    }

    /** 切回窗口 / 切回这个标签页时立刻问一次（浏览器会把后台标签的定时器拖慢） */
    function watchTurnMedia() {
      if (mediaStore.watched) return
      mediaStore.watched = true
      try {
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden && mediaStore.gameId) pullTurnMedia(mediaStore.gameId)
        })
        window.addEventListener('focus', () => {
          if (mediaStore.gameId) pullTurnMedia(mediaStore.gameId)
        })
      } catch (error) { void error }
    }

    function useTurnMedia(gameId) {
      const [, bump] = useState(0)
      useEffect(() => {
        if (!gameId) return undefined
        if (mediaStore.gameId !== gameId) {
          mediaStore.gameId = gameId
          mediaStore.turns = {}
          if (mediaStore.timer) { clearTimeout(mediaStore.timer); mediaStore.timer = null }
        }
        const sub = () => bump(value => value + 1)
        mediaStore.subs.add(sub)
        watchTurnMedia()
        pullTurnMedia(gameId)
        return () => { mediaStore.subs.delete(sub) }
      }, [gameId])
      return mediaStore.gameId === gameId ? mediaStore.turns : {}
    }

    /** 这一轮该在哪个位置插 CG。返回 {beat, items} 或 null */
    function cgPlanOf(beats, items) {
      if (!Array.isArray(items) || !items.length || !beats || !beats.length) return null
      const placed = items.map((item, order) => {
        const beat = cgBeatIndex(beats, item.anchor)
        return { item, order, beat: beat < 0 ? 0 : beat }
      }).sort((a, b) => a.beat - b.beat || a.order - b.order)
      return placed
    }

    /**
     * 整块剧情插图。
     *
     * 前三版各错一处，全在画面里能看出来：
     *   ① 背景刷成 rgba(8,10,14,.92)：竖构图的 CG 用 contain 只占中间一条，
     *      左右全是「一大块黑幕」，看着像画面坏了；
     *   ② 尺寸顶到舞台 80%，对话框被整块盖住，文案一句话都看不见；
     *   ③ 定位用的 absolute 挂在 .dsh-breeze-turn 上，但那个容器没写 position:relative，
     *      于是跑到别的祖先身上，黑块出现在正文下方、跟舞台完全脱节；
     *   ④ 第二版改成 58% 高 + 一层 .28 的压暗：黑幕没了，但整块舞台还是灰的，
     *      背景图等于也没了，而且图被压得比半屏还小。
     *
     * 现在的规矩：整个舞台不刷任何底色（背景图原样露出来），只在图自己那一块
     * 内缩一圈留白；图占舞台上方约 71% 高、88% 宽，底下一栏留给对话框；
     * 对话框永远压在它上面（CSS .is-over-cg）。
     */
    // 已经放过音效的 CG id。放在这一层而不是组件 state：
    // 前后翻页会让组件反复挂载，state 一重置就重播，同一张图会响两三次
    const cgSfxDone = new Set()

    /**
     * 正文里跟着走的插图（舞台以外的地方用）。
     *
     * 舞台有自己的一层：VnCgLayer 铺满画面、点一下继续。但「拆不出句子」的层
     * 是把原文整段摊开的，那里没有舞台 —— 图就彻底没地方挂，于是
     * 「该有插图的那一页一张都没有」。这里补一块：图就在正文下面，跟着这一层宽度走。
     */
    function VnInlineCg(props) {
      const item = props.item || null
      if (!item) return null
      const ready = Boolean(item.ready && item.url)
      if (!ready && item.status !== 'pending') return null
      const api = uiNow()
      const src = ready && item.fromLibrary && api && typeof api.assetUrl === 'function'
        ? api.assetUrl(item.url)
        : (item.url || '')
      return h('figure', { className: 'dsh-vn-inline-cg' },
        ready
          ? h('img', { src, alt: String(item.caption || ''), loading: 'lazy' })
          : h('div', { className: 'dsh-vn-inline-cg-wait' }, '出图中…'),
        item.caption ? h('figcaption', null, String(item.caption)) : null,
      )
    }

    function VnCgLayer(props) {
      const { item, onDismiss, onKeep, keepState, gameId, mood, counter, onPrev, onNext } = props
      const ready = item && item.ready && item.url
      const failed = item && item.status === 'failed'
      const pending = item && item.status === 'pending'
      const api = uiNow()
      // 库里的图走插件素材地址（assetUrl），附件那种直接就是 HTTP 地址
      const src = ready && item.fromLibrary && api && typeof api.assetUrl === 'function'
        ? api.assetUrl(item.url)
        : (item && item.url) || ''
      // 整屏看大图：舞台只有 52vh，一格漫画在里面巴掌大。放大这一层是唯一
      // 不用「猜分格」就能看清每一格的办法（分格坐标各家工作流给得并不一致，
      // 拿自家两张真图试过：白缝检测切不准，切错了比不切更难看）。
      const [zoom, setZoom] = useState(false)
      useEffect(() => {
        if (!zoom) return undefined
        const onKey = (event) => { if (event && event.key === 'Escape') setZoom(false) }
        window.addEventListener('keydown', onKey)
        return () => { window.removeEventListener('keydown', onKey) }
      }, [zoom])

      // 图在场时音乐让位：CG 是一张铺满的特写，曲子还是那个音量就盖住画面了。
      // 依赖数组空着是故意的 —— 组件挂载 = 图出现，卸载 = 收图，正好一次压低一次回升。
      // 同一层里从 A 图切到 B 图时组件不卸载，所以中间不会抖一下。
      useEffect(() => {
        Bgm.duck(true, 600)
        return () => { Bgm.duck(false, 800) }
      }, [])

      // 出图那一拍放一次音效：按当时这一层的主导情绪挑，同一张图只响一次。
      // 开关默认关（音效是用户自己放进素材库的，合不合口味只有他知道）。
      // 注意开关判断要在「记进 cgSfxDone」之前 —— 反过来的话，关着的时候看过一遍，
      // 之后打开开关，这张图就永远不响了。
      const cgSfxOn = useCgSfxPref()
      const itemId = item && item.id
      const readyId = ready ? String(itemId || '') : ''
      useEffect(() => {
        if (!cgSfxOn) return
        if (!readyId || cgSfxDone.has(readyId)) return
        cgSfxDone.add(readyId)
        if (!host || typeof host.call !== 'function') return
        const got = uiNow()
        host.call('sfx', { gameId: String(gameId || ''), mood: String(mood || '') })
          .then((info) => {
            if (!info || !info.file) return
            const url = got && typeof got.assetUrl === 'function' ? got.assetUrl(info.file) : ''
            if (url) Sfx.play(url)
          })
          .catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:875）：', __err) })
      }, [readyId, cgSfxOn])

      // 点一下不是立刻卸载，先淡 200 毫秒再走 —— 硬切回场景会「啪」一下。
      // 同拍多张时 dismissCg 会翻到下一张而不卸载，所以图一换就得复位、清掉定时器。
      //
      // 还有一种更隐蔽的情况：这 200 毫秒里用户已经点 ‹ › 翻到别的拍了。定时器里握的是
      // **旧闭包**，照调下去会用旧的 at 再翻一次页 —— 表现就是「刚翻过去又被弹回来」。
      // 所以走之前认一下这张还在不在，不在了就什么都不做。
      const [leaving, setLeaving] = useState(false)
      const leaveTimer = useRef(0)
      const liveId = useRef(itemId)
      useEffect(() => { liveId.current = itemId }, [itemId])
      const requestDismiss = () => {
        if (leaving) return
        setLeaving(true)
        leaveTimer.current = window.setTimeout(() => {
          leaveTimer.current = 0
          if (liveId.current !== itemId) return
          if (onDismiss) onDismiss()
        }, 200)
      }
      useEffect(() => {
        setLeaving(false)
        if (leaveTimer.current) {
          window.clearTimeout(leaveTimer.current)
          leaveTimer.current = 0
        }
      }, [itemId])
      useEffect(() => () => {
        if (leaveTimer.current) {
          window.clearTimeout(leaveTimer.current)
          leaveTimer.current = 0
        }
      }, [])

      return h('div', {
        className: 'dsh-vn-cg-layer' + (leaving ? ' is-leaving' : ''),
        // 舞台不压暗：CG 是一张图插在场景里，不是切到另一个画面
        onClick: (event) => { event.stopPropagation(); requestDismiss() },
        title: ready ? '点击继续' : '',
      },
        // 虚化延展底：contain 留出的空白用同一张图填上，边界就看不见了。
        // 它是气氛，不该被一眼看出「这里还有另一张图」
        ready
          ? h('img', {
              className: 'dsh-vn-cg-blur',
              src,
              alt: '',
              'aria-hidden': 'true',
              draggable: false,
            })
          : null,
        // key 绑 item：连拍翻下一张时让这一层重新挂载，落定和缓推才会重播一遍。
        // 不绑的话 React 复用同一个节点，图换了下落定手感就没了，只剩硬切。
        h('div', { className: 'dsh-vn-cg-frame', key: String(itemId || '') },
          ready
            ? h('img', {
                className: 'dsh-vn-cg-img',
                src,
                alt: item.caption || '剧情插图',
                draggable: false,
                onError: (event) => { try { event.currentTarget.style.visibility = 'hidden' } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:937）：', __err) } },
              })
            : h('div', {
                style: {
                  width: '62%', maxHeight: '58%', padding: '18px 22px',
                  background: 'rgba(16,21,29,.7)', border: '1px solid rgba(255,255,255,.12)',
                  borderRadius: '10px', textAlign: 'center',
                },
              },
                h('div', { style: { fontSize: '13px', color: failed ? '#f0a0a0' : '#c9d6e8' } },
                  failed ? '配图失败' : pending ? '配图中 ' + Math.round((item.progress || 0) * 100) + '%' : '这一张图暂时取不到'),
                failed && item.error
                  ? h('div', { style: { fontSize: '11.5px', color: '#8b97a8', marginTop: '6px', maxWidth: '360px', lineHeight: 1.6 } },
                      String(item.error).slice(0, 160))
                  : null,
                !failed
                  ? h('div', { style: { fontSize: '11.5px', color: '#7c8798', marginTop: '6px' } },
                      pending ? '出图会自动出现在这里，不用刷新' : '正文可能改过，这张图已经作废')
                  : null,
              ),
        ),
        // 压暗那一拍：先黑一层，再让图从黑里浮出来
        h('div', { className: 'dsh-vn-cg-veil' }),
        // 说明文字：纯字摆顶中，不占图的地方
        item && item.caption
          ? h('div', { className: 'dsh-vn-cg-cap', title: String(item.caption) }, item.caption)
          : null,
        // 同一拍有多张时才出这一条：这是「连拍」的播放器。
        // 以前多张只能靠点一下换一张，看不出还有几张、也回不去上一张。
        counter && counter.total > 1
          ? h('div', {
              className: 'dsh-vn-cg-count',
              onClick: (event) => event.stopPropagation(),
              title: '这一拍有 ' + counter.total + ' 张。点 ‹ › 换图，点画面继续剧情',
            },
              h('button', {
                type: 'button', className: 'dsh-vn-cg-nav',
                onClick: (event) => { event.stopPropagation(); if (onPrev) onPrev() },
              }, '‹'),
              h('span', { className: 'dsh-vn-cg-at' }, (counter.index + 1) + ' / ' + counter.total),
              h('button', {
                type: 'button', className: 'dsh-vn-cg-nav',
                onClick: (event) => { event.stopPropagation(); if (onNext) onNext() },
              }, '›'),
            )
          : null,
        // 工具条收在右上角，鼠标移上去才出来；触屏那一档常显。
        // 图上一排小方块就是「很吵」的来源，所以默认一律不占视线。
        h('div', { className: 'dsh-vn-cg-tools' },
          // 已经是库里的图了 —— 不用再收一次，只说清它是从哪儿来的
          ready && item.fromLibrary
            ? h('span', {
                className: 'dsh-vn-cg-tool is-edge',
                title: '这张来自素材库（正文改过也还在）',
              }, '库里的 CG')
            : null,
          ready && !item.fromLibrary
            ? h('button', {
                type: 'button',
                className: 'dsh-vn-cg-tool' + (keepState === 'done' ? ' is-done' : ''),
                onClick: (event) => { event.stopPropagation(); if (onKeep) onKeep(item) },
                title: '把这张图复制进素材库的 CG 目录，以后改正文也还能在这里看到',
              }, keepState === 'done' ? '已收进 CG 库' : keepState === 'busy' ? '收进中…' : '收进 CG 库')
            : null,
          // 看大图：多格漫画在舞台里一格只有巴掌大。这一步不用猜分格就能看清每一格。
          ready
            ? h('button', {
                type: 'button',
                className: 'dsh-vn-cg-tool',
                onClick: (event) => { event.stopPropagation(); setZoom(true) },
                title: '看大图：整屏铺满，多格漫画一格一格都看得清（Esc 或点一下关掉）',
              }, '看大图')
            : null,
        ),
        // 「点击继续」只在图刚出来那几秒亮一下，之后自己散掉
        ready ? h('div', { className: 'dsh-vn-cg-hint' }, '点击继续') : null,
        // 整屏看大图。它是这一层的子节点而不是 portal：舞台可能被缩放 / 嵌在阅读器里，
        // 挂到 document.body 上就会跑到另一套坐标系去（这类错以前踩过）。
        zoom && ready
          ? h('div', {
              className: 'dsh-vn-cg-viewer',
              onClick: (event) => { event.stopPropagation(); setZoom(false) },
              title: '点一下关掉',
            },
              h('img', { src, alt: item.caption || '剧情插图', draggable: false }),
              item.caption ? h('div', { className: 'dsh-vn-cg-viewer-cap' }, item.caption) : null,
            )
          : null,
      )
    }

    // ---------- 素材页 ----------

    function LibraryPage(props) {
      stormTick('LibraryPage')
      // 兜底到「正文渲染时记下的那一局」：面板可能被复用，props 里的号会是旧的
      const gameId = (props && props.gameId) || currentGameId()
      // 没开局时靠它：面板下拉挑的那张卡的 id
      const cardId = props && props.cardId
      const [state, setState] = useState(null)
      const [scope, setScope] = useState('card')
      const [kind, setKind] = useState('figure')
      // 立绘的第三级目录：'' = 全部（只是看），男 / 女 / 通用 = 看这一档、也传到这一档
      const [figureSub, setFigureSub] = useState('')
      const [list, setList] = useState(null)
      const [selected, setSelected] = useState(null)
      const [error, setError] = useState('')
      // 成功/提示信息跟报错分开：导入成功以前也是红色，看着像出错了
      const [notice, setNotice] = useState('')
      const [busy, setBusy] = useState('')
      const [uploads, setUploads] = useState([])
      const [doctor, setDoctor] = useState(null)
      const [doctorOpen, setDoctorOpen] = useState(false)
      const [inbox, setInbox] = useState(null)
      // 素材来源（2.59.0）：「本卡 + 通用」/「仅本卡」。null = 还没读到（按默认显示）
      const [assetSource, setAssetSource] = useState(null)
      const [assetBusy, setAssetBusy] = useState(false)
      const [assetMsg, setAssetMsg] = useState('')
      const [dragOver, setDragOver] = useState(false)
      const [helpOpen, setHelpOpen] = useState(false)
      // 命名规则里的情绪词表：默认收着，只给规矩，别一打开就半屏
      const [wordsOpen, setWordsOpen] = useState(false)
      // 正文这一层在哪、现在用的哪张背景、怎么命中的。背景分类靠它说清「该存成什么名」
      const [sceneNow, setSceneNow] = useState(null)
      // 这一层的曲库统计（BGM 分类顶部那行）
      const [bgmNow, setBgmNow] = useState(null)
      // 「按这一层命名」时用哪个情绪组（空 = 不写情绪，只按地点）
      const [bgmMood, setBgmMood] = useState('')
      const dropRef = useRef(null)
      const fileRef = useRef(null)
      const [draft, setDraft] = useState(null)
      // 正在试听哪一首（rel）。音频卡片点一下就播，再点一下停
      const [previewRel, setPreviewRel] = useState('')
      // 大图查看：存 rel 而不是下标 —— 列表刷新（换档、改名）之后 index 会错位
      const [zoom, setZoom] = useState('')
      // ---------- 路人标签（2.56.0） ----------
      // 选中路人图时输入框里的标签（逗号隔开）；存空 = 回到文件名自动识别
      const [lookDraft, setLookDraft] = useState('')
      // 这张卡默认的题材 / 地域（从 /library-list 的 lookCard 来）
      const [lookCard, setLookCard] = useState({ world: '', region: '' })
      const lookCardRef = useRef({ world: '', region: '' })
      const [lookBusy, setLookBusy] = useState(false)
      // ---------- 服装套（2.37.0） ----------
      // null = 不按套筛（全部）；'' = 默认套（直接放在 立绘/ 或 立绘/女/ 里的那些图，老库全在这档）；
      // 其余 = 某个**大类**（外出 / 校服 / 居家…）。**不能用 '' 同时表示「全部」和「默认套」** ——
      // 早先就是这么写的，结果档位停在「全部」时套的前缀永远对不上，点任何一套都是一片空白。
      const [figureOutfit, setFigureOutfit] = useState(null)
      // 大类里再挑具体哪一件（'' = 整组）。外出 与 外出01 同属「外出」，这里才区分它们。
      const [figureVariant, setFigureVariant] = useState('')
      // 「＋ 加一套」刚点出来的名字（外出02）：目录还不存在，落点先指过去，拖图时后端建目录。
      // 只活在这一次界面里 —— 没传图就刷新，名字自然消失，不留空文件夹。
      const [figureNew, setFigureNew] = useState('')
      /* 立绘多了以后「一张张往后翻」就找不着人：默认按角色分组，同一个人几张表情 / 几套衣服
       * 收在一块儿，组头报「这个人一共有几张、占了哪几套」。想看大图墙就切「平铺」。
       * 只对立绘有意义，别的分类不分组（背景 / BGM 本来就没有「人」这个维度）。 */
      const [figureView, setFigureView] = useState('group')
      // 按角色名找：立绘到几十上百张时，靠滚和扫是找不出来的
      const [figureFind, setFigureFind] = useState('')
      /* 详情列要跟着滚（见下面 sticky）：它粘住之后内容可能比可视区高，
       * 换一张时得把内部滚动条拨回顶部，不然新选中那张的信息从中间开始显示。 */
      const detailRef = useRef(null)
      // 后端回的 { table: {套: [地点]}, dirs: [目录里实际有的套], reserved: [保留字] }
      const [outfits, setOutfits] = useState(null)
      /* 改表时拿「最新一份」当基线：连续改两行（都是 onBlur 提交）时，
       * 第二次如果还用渲染时那份旧表，第一行刚写进去的词会被整份替换冲掉。
       * 这是「填了却没留住」的经典坑，别改成读 state。 */
      const outfitsRef = useRef(null)
      useEffect(() => { outfitsRef.current = outfits }, [outfits])
      const [outfitOpen, setOutfitOpen] = useState(false)
      // 手动钉住的那套（压过自动判断），跟正文区共用一份 localStorage
      const [forceOutfit, setForceOutfit] = useState('')
      /**
       * 套 → 大类。表里登记过、目录里已经有图的都算，两边并起来才不会漏。
       * 外出 / 外出01 / 外出02 归到同一组；只有一套的组点开就是那一套。
       */
      const outfitGroups = (function () {
        const table = (outfits && outfits.table) || {}
        const dirs = (outfits && outfits.dirs) || []
        const names = Array.from(new Set(Object.keys(table).concat(dirs)))
        const map = new Map()
        for (const name of names) {
          const group = outfitGroupOf(name)
          const row = map.get(group) || []
          if (!row.includes(name)) row.push(name)
          map.set(group, row)
        }
        for (const row of map.values()) row.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
        return { names, map, groups: Array.from(map.keys()) }
      })()
      /**
       * 「档 + 套」拼成一个目录串，后端 sub 参数就吃这个：
       *   女 + 校服 → 女/校服    只有套 → 校服    只有档 → 女
       * 只对立绘有意义；路人池没有套这个概念，仍然只有三档。
       * 选的是「大类」且这一组有好几套时，用组里第一套当落点 —— 拖图进去总要有个具体目录，
       * 界面上会写明放进了哪一套（第二行的小芯片可以再选具体的）。
       * `figureNew` 是「＋ 加一套」刚点出来的名字：目录还没建，拖图时后端会自己 mkdir。
       */
      const figureOutfitDir = (kind === 'figure' && figureOutfit !== null)
        ? (figureVariant || figureNew || ((outfitGroups.map.get(figureOutfit) || [])[0] || ''))
        : ''
      /* 档位停在「全部」时也要补上「通用」档 —— 只写套名（正装）会让图落在 立绘/正装，
       * 三档统计里算「未分类」，界面上说「放进 立绘/正装」、实际却变成 立绘/通用/正装，
       * 这就是「拖进去看不见」的另一半。落点和提示必须是同一个串。 */
      const figureSubPath = figureOutfitDir
        ? (figureSub || '通用') + '/' + figureOutfitDir
        : (figureSub || '')

      useEffect(() => Preview.watch(setPreviewRel), [])
      // 离开素材页就掐掉：抽屉关掉还在放歌，用户找不到是哪来的
      useEffect(() => () => Preview.stop(), [])
      // 2.59.0：素材来源读一次后端（存 data/vn-assets.json，跟着卡走、换设备也在）
      useEffect(() => {
        let alive = true
        host.call('asset-source', {})
          .then((res) => { if (alive) setAssetSource(res && res.onlyCard === true ? 'card' : 'all') })
          .catch(() => { if (alive) setAssetSource('all') })
        return () => { alive = false }
      }, [])

      const refreshState = useCallback(async () => {
        try {
          const result = await host.call('library', { gameId, cardId })
          setState(result || null)
          setError('')
          // 手动挑了卡 → 直接回「本卡」；认不出卡 → 只能先看通用
          if (result && result.card && cardId) setScope('card')
          else if (!result || !result.card) setScope('shared')
        } catch (e) {
          setError('读素材库失败：' + (e && e.message ? e.message : String(e)))
        }
      }, [gameId, cardId])

      /**
       * 服装套：读表 + 目录里实际有哪些套。
       * 表可以比目录多（先填「沙滩 → 海边」，图以后补），所以两者分开取、界面上并起来显示。
       */
      const refreshOutfits = useCallback(async (nextScope) => {
        const want = nextScope || scope
        try {
          const result = await host.call('library-outfits', { gameId, cardId, scope: want })
          setOutfits(result || null)
        } catch {
          // 读不到就当没有套 —— 界面退回「只有默认套」，不影响任何画面
          setOutfits(null)
        }
      }, [gameId, cardId, scope])

      useEffect(() => { refreshOutfits(scope) }, [refreshOutfits, scope])
      useEffect(() => { setForceOutfit(outfitStateGet(gameId).force) }, [gameId])

      /** 存整张表。界面每次提交的都是完整的一份，后端整份替换 */
      const saveOutfits = useCallback(async (table, note) => {
        try {
          const result = await host.call('library-outfit-set', { gameId, cardId, scope, table })
          const saved = (result && result.table) || {}
          setOutfits(current => ({ ...(current || {}), table: saved }))
          // ref 立刻跟上：下一行的 onBlur 要拿这份当基线，等 effect 就晚了
          outfitsRef.current = { ...(outfitsRef.current || {}), table: saved }
          setNotice(note || '服装套已保存')
          setError('')
          // 表变了，正文那边要重算「这层穿哪套」
          invalidateFigures()
          announceOutfit(gameId)
        } catch (e) {
          setError('存服装套失败：' + (e && e.message ? e.message : String(e)))
        }
      }, [gameId, cardId, scope])

      const refreshList = useCallback(async (nextScope) => {
        const want = nextScope || scope
        try {
          const result = await host.call('library-list', { gameId, cardId, scope: want })
          setList(result || null)
          // 2.56.0：卡默认题材 / 地域（通用 _shared 没有，回空）
          const nextLookCard = (result && result.lookCard && typeof result.lookCard === 'object')
            ? { world: String(result.lookCard.world || ''), region: String(result.lookCard.region || '') }
            : { world: '', region: '' }
          lookCardRef.current = nextLookCard
          setLookCard(nextLookCard)
          setSelected(null)
          setDraft(null)
          setLookDraft('')
        } catch (e) {
          setError('读目录失败：' + (e && e.message ? e.message : String(e)))
        }
      }, [gameId, cardId, scope])

      /** 存一张路人图的手动标签（覆盖文件名自动识别；空 = 删掉覆盖） */
      const saveLookTag = useCallback(async () => {
        if (!selected || selected.kind !== 'pool') return
        setLookBusy(true)
        setError('')
        setNotice('')
        try {
          const result = await host.call('look-tags-set', { gameId, cardId, scope, url: selected.url, words: lookDraft })
          if (!result || !result.ok) throw new Error((result && result.error) || '保存失败')
          setNotice(Array.isArray(result.words) && result.words.length
            ? '已保存「' + selected.name + '」的标签：' + result.words.join(' · ')
            : '已回到文件名自动识别：「' + selected.name + '」')
          // 图的 label 变了 → 舞台那边重取 /figures 才能拿到新 tags
          invalidateFigures()
          await refreshList(scope)
          setError('')
        } catch (e) {
          setError('存标签失败：' + (e && e.message ? e.message : String(e)))
        } finally {
          setLookBusy(false)
        }
      }, [gameId, cardId, scope, selected, lookDraft, refreshList])

      /** 存这张卡的默认题材 / 地域（换到通用 _shared 时按钮不出现） */
      const saveLookCard = useCallback(async (patch) => {
        const next = { ...(lookCardRef.current || { world: '', region: '' }), ...patch }
        lookCardRef.current = next
        setLookCard(next)
        setLookBusy(true)
        setError('')
        setNotice('')
        try {
          const result = await host.call('look-card-set', { gameId, cardId, world: next.world, region: next.region })
          if (!result || !result.ok) throw new Error((result && result.error) || '保存失败')
          const saved = (result && result.card) || next
          const clean = { world: String(saved.world || ''), region: String(saved.region || '') }
          lookCardRef.current = clean
          setLookCard(clean)
          setNotice('已保存这张卡的路人默认设定：' + (clean.world || '题材未定') + ' · ' + (clean.region || '地域未定'))
          invalidateFigures()
        } catch (e) {
          setError('存默认设定失败：' + (e && e.message ? e.message : String(e)))
        } finally {
          setLookBusy(false)
        }
      }, [gameId, cardId])

      /**
       * 让宿主弹资源管理器。路径由后端拼（库根 / 某一类 / CG 的某一档），前端只报「看哪一档」。
       * 走这条路而不是在前端拼路径：浏览器里根本不知道库装在哪。
       */
      const openFolder = useCallback(async (which) => {
        const target = which && which.kind ? which.kind : kind
        try {
          const result = await host.call('library-open', {
            gameId,
            cardId,
            scope,
            kind: target,
            sub: (target === 'figure' || target === 'pool')
              ? (target === 'figure' ? figureSubPath : (figureSub || ''))
              : '',
          })
          setError('')
          setNotice('已打开：' + ((result && result.path) || ''))
        } catch (e) {
          setError('打不开文件夹：' + (e && e.message ? e.message : String(e)))
        }
      }, [gameId, cardId, scope, kind, figureSub, figureSubPath])

      /**
       * 换档：把已经在库里的立绘挪进 男 / 女 / 通用（sub 空 = 退回根目录，算未分类）。
       *
       * 分档是 2.10.2 才有的，之前传进来的图全在根目录；为了换个目录就重传一遍太别扭，
       * 所以这里直接改位置，一次也能批量挪（「把未分类的 N 张移到这里」）。
       */
      const moveSub = useCallback(async (rels, sub) => {
        const targets = (rels || []).filter(Boolean)
        if (!targets.length || busy === 'move') return
        setBusy('move')
        setError('')
        try {
          const result = await host.call('library-move', {
            gameId, cardId, scope, kind, rels: targets, sub: sub || '',
          })
          const moved = (result && result.moved) || 0
          const errors = (result && result.errors) || []
          if (errors.length) setError('有 ' + errors.length + ' 张没挪动：' + (errors[0].error || ''))
          setNotice(moved
            ? '挪了 ' + moved + ' 张到「' + (sub || '未分类') + '」'
            : '这几张本来就在「' + (sub || '未分类') + '」里')
          if (moved) {
            invalidateFigures()
            if (kind === 'scene') invalidateScenes(gameId)
          }
          await refreshList(scope)
          await refreshState()
        } catch (e) {
          const raw = e && e.message ? e.message : String(e)
          // 和 2.10.1 的「提示词读取中」同一类坑：这是后端新口子，宿主没重开就根本没注册
          setError('换档失败：' + (/library-move/.test(raw)
            ? raw + '。宿主要从托盘「退出 DeepSeek Harness」重开一次才会认这个接口'
            : raw))
        } finally {
          setBusy('')
        }
      }, [gameId, cardId, scope, kind, busy, refreshList, refreshState])

      const refreshExtras = useCallback(async () => {
        try { setInbox(await host.call('library-inbox', {})) } catch { setInbox({ items: [] }) }
        try { setDoctor(await host.call('library-doctor', { gameId, cardId, scope, turn: props && props.turn })) } catch { setDoctor(null) }
        // 这一层在找什么背景。没开局 / 读不到变量就留空，界面上那行不显示而已
        let scene = null
        if (gameId) {
          // fresh：面板刚改了配对 / 换了源，别吃宿主那 30 秒的缓存（2.56.4）
          try { scene = await host.call('scene', { gameId, turn: props && props.turn, fresh: true }) || null } catch { scene = null }
        }
        setSceneNow(scene)
        // 顺手拿一份曲库统计：BGM 分类顶部要告诉人「现在有哪些组、哪些地点」
        try {
          setBgmNow(await host.call('bgm', {
            gameId,
            place: (scene && scene.place) || '',
            scene: (scene && scene.scene) || '',
            region: (scene && scene.region) || '',
            clock: (scene && scene.clock) || '',
          }) || null)
        } catch { setBgmNow(null) }
      }, [gameId, cardId, scope, props])

      useEffect(() => { refreshState() }, [refreshState])
      useEffect(() => { refreshList(scope) }, [scope]) // eslint-disable-line react-hooks/exhaustive-deps
      useEffect(() => { refreshExtras() }, [refreshExtras])

      /** 切素材来源：存后端 → 丢掉本局素材缓存并让舞台 / 这一层预览重问一次。失败回滚。 */
      const chooseAssetSource = async (next) => {
        if (assetBusy || assetSource === null || assetSource === next) return
        const before = assetSource
        setAssetBusy(true)
        setAssetMsg('')
        setAssetSource(next)
        try {
          const res = await host.call('asset-source', { onlyCard: next === 'card' })
          if (!res || res.ok === false) throw new Error((res && res.error) || '没存住')
          setAssetSource(res.onlyCard === true ? 'card' : 'all')
          invalidateFigures()
          invalidateScenes(gameId)
          await refreshExtras()
        } catch (e) {
          setAssetSource(before)
          setAssetMsg('换不上：' + ((e && e.message) || e))
        } finally {
          setAssetBusy(false)
        }
      }

      const itemsOf = (data, which) => {
        if (!data) return []
        if (which === 'figure') return data.figures || []
        if (which === 'scene') return data.scenes || []
        if (which === 'cg') return data.cg || []
        // bgm / env / sfx：字段名就是 kind，别再写死 data.bgm —— 那样环境音分类会显示成 BGM 的曲子
        return data[which] || []
      }
      // 立绘选中某一档时只列那一档；「全部」把根目录和三个子档一起列（老图还在根目录，不能藏起来）。
      // 套按**这一项属于哪一套**筛（`item.outfit`），不按 sub 前缀：
      // 图的 sub 是「女/外出01」，档位停在「全部」时前缀是「外出01」、永远对不上 ——
      // 那正是「点了分类一片空白」的根因。两个条件各管各的，可以一起用（女 + 外出01）。
      const list_ = (kind === 'figure' || kind === 'pool')
        ? itemsOf(list, kind).filter(item => {
            if (kind === 'figure') {
              if (figureOutfit !== null && outfitGroupOf(item.outfit || '') !== figureOutfit) return false
              if (figureVariant && (item.outfit || '') !== figureVariant) return false
            }
            if (!figureSub) return true
            const sub = item.sub || ''
            return sub === figureSub || sub.startsWith(figureSub + '/')
          })
        : itemsOf(list, kind)

      /* ---------- 立绘：按角色分组 + 按名字找（2.55.7） ----------
       * 「立绘多了展示不好」的根子是：一个人的几十张图（几套衣服 × 几种表情）平铺在一起，
       * 文件名又被截成「小李_calm…」，只能靠角标那两个字猜是谁。分组之后同一个人的
       * 表情和几套衣服排在一块儿，组头直接报「几张、占了哪几套」——多哪套少哪套一眼看得出。
       * 只改「怎么排」，不碰文件、也不改筛选：档位 / 服装套照样先筛，筛完再分组。
       */
      const figureQuery = figureFind.trim().toLowerCase()
      const listShown = (kind === 'figure' && figureQuery)
        ? (list_ || []).filter(item => String((item.parsed && item.parsed.character) || item.name || '')
            .toLowerCase().includes(figureQuery))
        : (list_ || [])
      const figureGroups = (function () {
        if (kind !== 'figure') return null
        const map = new Map()
        for (const item of listShown) {
          // 认不出角色（文件名不是「角色_情绪」）的归一堆：那批正是体检要修的
          const name = (item.parsed && item.parsed.character) || '未匹配'
          const row = map.get(name) || []
          row.push(item)
          map.set(name, row)
        }
        const groups = Array.from(map.entries()).map(pair => {
          const items = pair[1]
          const outfits = []
          for (const item of items) {
            const outfit = item.outfit || ''
            if (!outfits.includes(outfit)) outfits.push(outfit)
          }
          outfits.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
          return { name: pair[0], items, outfits }
        })
        // 「未匹配」永远排最后：它们不是一个人，是待修的文件
        groups.sort((a, b) => (a.name === '未匹配' ? 1 : b.name === '未匹配' ? -1
          : a.name.localeCompare(b.name, 'zh-Hans-CN')))
        return groups
      })()

      /* ---------- 路人池：按「题材 · 地域」分段（2.56.2） ----------
       * 新命名（游戏世界_一区_人类_黑客_青年_01.webp）全平铺时标题只能截成「游戏世界_一区_人…」，
       * 看不出是什么人。拆六段后：组头写 题材 · 地域、卡片写 身份 · 年龄 · 编号。
       * 老命名（卫兵01.webp / 人类学生01.webp）拆不出六段 → 归最后一组「旧命名」，照旧显示原名。
       */
      const poolGroups = (function () {
        if (kind !== 'pool') return null
        const map = new Map()
        for (const item of listShown) {
          const parts = lookNameParts(item.name)
          const key = parts ? (parts.world + ' · ' + (parts.region || '未标地域')) : '旧命名'
          if (!map.has(key)) map.set(key, { key, parts: parts || null, items: [], kinds: [] })
          map.get(key).items.push(item)
        }
        const groups = Array.from(map.values())
        for (const group of groups) {
          if (!group.parts) continue
          for (const item of group.items) {
            const parts = lookNameParts(item.name)
            if (!parts) continue
            const hit = group.kinds.find(row => row.kind === parts.kind)
            if (hit) hit.n += 1
            else group.kinds.push({ kind: parts.kind, n: 1 })
          }
        }
        groups.sort((a, b) => (a.key === '旧命名' ? 1 : b.key === '旧命名' ? -1 : a.key.localeCompare(b.key, 'zh-Hans-CN')))
        return groups
      })()

      /**
       * 一张素材卡片。分组视图和平铺视图共用这一份 —— 抄两份迟早改一份忘一份。
       * opts.inGroup：分组视图里组头已经写了角色名，第一行让给表情，不重复。
       */
      const assetCard = (item, opts) => {
        const inGroup = Boolean(opts && opts.inGroup)
        const active = selected && selected.rel === item.rel
        const bad = item.kind === 'figure' && item.parsed && !item.parsed.character
        // 角标显示「这一项最关键的那个字」：
        //   立绘 → 表情   背景 → 时段   环境音 → 地点
        //   BGM / 音效 → 情绪组（音效没写组就是兜底的「默认」）
        const groupTag = item.parsed && (item.parsed.group
          ? (BGM_GROUP_LABEL[item.parsed.group] || item.parsed.group)
          : '兜底')
        const tag = item.kind === 'pool'
          // 路人池的角标是档位（男 / 女 / 通用）；放在根目录的算未分类
          ? (item.sub || '未分类')
          : item.kind === 'figure'
          ? (item.parsed && item.parsed.mood || '')
          : item.kind === 'scene'
            ? (item.parsed && item.parsed.moment || '')
            : item.kind === 'env'
              ? (item.parsed && item.parsed.place || '')
              : (item.kind === 'bgm' || item.kind === 'sfx') ? groupTag : ''
        const charName = String((item.parsed && item.parsed.character) || '')
        const moodText = String((item.parsed && (item.parsed.moodLabel || MOOD_TEXT[item.parsed.mood] || item.parsed.mood)) || '')
        // sub 是「女/外出01」：斜杠换成中间点，一行里看得完；只写「女」就是默认套
        const placeText = String(item.sub || '').split('/').filter(Boolean).join(' · ')
        // 2.56.2：新规范命名的路人图拆六段显示（身份 · 年龄），老名字照旧显示原名
        const nameParts = item.kind === 'pool' ? lookNameParts(item.name) : null
        const line1 = item.kind === 'figure'
          ? (inGroup ? (moodText || '默认表情') : (charName || item.name))
          : nameParts ? (nameParts.kind || item.name) : item.name
        const line2 = item.kind === 'figure'
          ? [inGroup ? '' : moodText, placeText].filter(Boolean).join(' · ')
          : nameParts
            ? [nameParts.age, nameParts.race, '#' + nameParts.no].filter(Boolean).join(' · ')
            : (item.sub || '')
        return h('div', {
          key: item.rel,
          // 卡片上只放得下几个字，完整文件名（体检要改的就是它）挂在悬停提示里
          title: (nameParts
            ? [nameParts.world, nameParts.region || '未标地域', nameParts.race, nameParts.kind, nameParts.age, '#' + nameParts.no].filter(Boolean).join(' · ') + '\n' + item.name + (placeText ? '（' + placeText + '）' : '')
            : item.name + (placeText ? '（' + placeText + '）' : '')) + ' —— 单击选中、双击看大图',
          onClick: () => {
            setSelected(item)
            // 2.56.0：选中路人图时把它的标签摆进输入框（可改）
            if (item.kind === 'pool') setLookDraft((Array.isArray(item.lookTags) ? item.lookTags : []).join(', '))
            setDraft(item.kind === 'figure'
              ? { character: (item.parsed && item.parsed.character) || '', mood: (item.parsed && item.parsed.mood) || '默认' }
              : item.kind === 'scene'
                ? {
                    place: (item.parsed && item.parsed.place) || '', moment: (item.parsed && item.parsed.moment) || '',
                    // 2.56.4：别名挂在清单里（图名不动），编辑面板可改
                    alias: item.bind && Array.isArray(item.bind.alias) ? item.bind.alias.slice() : [],
                  }
                : isAudioKind(item.kind)
                  ? { place: (item.parsed && item.parsed.place) || '', mood: (item.parsed && item.parsed.group) || '' }
                  : item.kind === 'pool'
                    ? { name: String(item.name || '').replace(/\.[^.]+$/, '') }
                    : {})
          },
          onDoubleClick: () => {
            // 以前是 window.open 开新标签页：在宿主里等于把图扔给系统浏览器，
            // 还得自己找回来。现在统一走页面内的大图 / 试听
            try {
              if (isAudioKind(item.kind)) Preview.toggle(item.url, uiNow().assetUrl(item.url))
              else setZoom(item.rel)
            } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:1538）：', __err) }
          },
          style: {
            border: '1px solid ' + (
              previewRel && previewRel === item.url ? 'rgba(110,168,255,.9)'
                : active ? 'rgba(110,168,255,.8)'
                  : bad ? 'rgba(239,159,39,.5)' : 'rgba(255,255,255,.10)'),
            borderRadius: '9px', overflow: 'hidden', cursor: 'pointer',
            background: previewRel && previewRel === item.url ? 'rgba(110,168,255,.10)'
              : active ? 'rgba(110,168,255,.07)' : '#151b24',
          },
        },
          h('div', {
            style: { position: 'relative' },
            // 音频：点封面就听。不拦冒泡 —— 顺手把这张选中，下面就能看到它怎么命名的
            onClick: isAudioKind(item.kind)
              ? () => { try { Preview.toggle(item.url, uiNow().assetUrl(item.url)) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:1554）：', __err) } }
              : undefined,
          },
            h(Thumb, { rel: item.url, name: item.name, kind: item.kind, boxHeight: 116, bare: isAudioKind(item.kind) }),
            // 音频卡片中间那个圆钮：只是个指示，点哪儿都能听（pointerEvents 关掉免得挡住点击）
            isAudioKind(item.kind)
              ? h('div', {
                  style: {
                    position: 'absolute', inset: 0, display: 'flex',
                    alignItems: 'center', justifyContent: 'center', pointerEvents: 'none',
                  },
                },
                  h('span', {
                    style: {
                      width: '34px', height: '34px', borderRadius: '50%',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                      fontSize: '12px', lineHeight: 1,
                      background: previewRel === item.url ? 'rgba(110,168,255,.92)' : 'rgba(0,0,0,.52)',
                      border: '1px solid ' + (previewRel === item.url ? 'rgba(160,203,255,.95)' : 'rgba(255,255,255,.3)'),
                      color: '#fff',
                      boxShadow: previewRel === item.url ? '0 0 0 3px rgba(110,168,255,.18)' : 'none',
                    },
                  }, previewRel === item.url ? '■' : '▶'),
                )
              : null,
            // 图：右下角「大图」。单点仍然是选中（要改档位、改名），看清楚了再动
            !isAudioKind(item.kind)
              ? h('button', {
                  type: 'button',
                  title: '放大看这张',
                  onClick: (event) => { event.stopPropagation(); setZoom(item.rel) },
                  style: {
                    position: 'absolute', right: '4px', bottom: '4px',
                    padding: '1px 5px', borderRadius: '5px', cursor: 'zoom-in',
                    fontFamily: 'inherit', fontSize: '10px', lineHeight: 1.5,
                    background: 'rgba(0,0,0,.6)', color: '#cfd8e4',
                    border: '1px solid rgba(255,255,255,.22)',
                  },
                }, '大图')
              : null,
            tag
              ? h('span', {
                  style: {
                    position: 'absolute', top: '4px', right: '4px', fontSize: '10px',
                    padding: '1px 5px', borderRadius: '999px',
                    background: bad ? 'rgba(239,159,39,.18)' : 'rgba(0,0,0,.55)',
                    border: '1px solid ' + (bad ? 'rgba(239,159,39,.55)' : 'rgba(255,255,255,.18)'),
                    color: bad ? '#f0b968' : '#cfd8e4',
                  },
                }, bad ? '未匹配' : ((item.parsed && item.parsed.moodLabel) || MOOD_TEXT[tag] || tag))
              : null,
          ),
            h('div', { style: { padding: '4px 6px 5px' } },
            h('div', { style: { fontSize: '11px', color: '#e2e8f2', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, line1),
            // 第二行：档位 + 套（分组视图里还带上表情）。未分类的不写，免得多一排噪音
            line2
              ? h('div', { style: { fontSize: '10px', color: '#6b7688', marginTop: '1px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, line2)
              : null,
            // 2.56.0：路人图下面一行自动标签（年龄 / 种族 / 身份 / 题材 / 地域）
            // 2.56.2：新命名已把身份/年龄抬到前两行了，这一行只在老名字或手改了标签时补；
            // 手改了标签要显示出来，免得覆盖了却看不见
            item.kind === 'pool' && (!nameParts || item.lookManual)
              ? h('div', {
                  style: { fontSize: '10px', color: '#7f93ad', marginTop: '2px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                  title: (item.lookTags && item.lookTags.length) ? '路人标签：' + item.lookTags.join(' · ') : '没认出标签：当通用路人（不参与年龄 / 题材 / 地域冲突）',
                }, (item.lookTags && item.lookTags.length) ? item.lookTags.join(' · ') : '通用（无标签）')
              : null,
            // 2.56.4：背景别名（图名不动，还能顶哪些地点词）—— 配过才显示，没配不多占一行
            item.kind === 'scene' && item.bind && Array.isArray(item.bind.alias) && item.bind.alias.length
              ? h('div', {
                  style: { fontSize: '10px', color: '#7f93ad', marginTop: '2px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                  title: '别名：它还能顶这些地点 / 场景 / 具体位置 —— ' + item.bind.alias.join(' / '),
                }, '别名：' + item.bind.alias.join(' / '))
              : null,
          ),
        )
      }

      // 大图能翻的只有图，音频不进这个循环（翻过去只会是一片黑）
      const shots = (list_ || []).filter(item => !isAudioKind(item.kind))
      const zoomAt = shots.findIndex(item => item.rel === zoom)
      const zoomItem = zoomAt >= 0 ? shots[zoomAt] : null
      // Esc 关、← → 翻。翻的范围就是当前这一屏（分档过滤后的那几张）
      useEffect(() => {
        if (!zoom) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') { setZoom(''); return }
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          if (shots.length < 2 || zoomAt < 0) return
          const step = event.key === 'ArrowRight' ? 1 : shots.length - 1
          const next = shots[(zoomAt + step) % shots.length]
          if (next) { event.preventDefault(); setZoom(next.rel) }
        }
        window.addEventListener('keydown', onKey)
        return () => { window.removeEventListener('keydown', onKey) }
      }, [zoom, zoomAt, list_])

      /* 换一张时把详情内部滚动条拨回顶部。
       * 详情粘住以后自己是个滚动块：上一次翻到「表情」那一段，这一次新选中的那张
       * 就会从半截开始显示 —— 看着像上半部分缺了。 */
      useEffect(() => {
        const node = detailRef.current
        if (node && node.scrollTop) node.scrollTop = 0
      }, [selected && selected.rel])

      /** 一批文件进库。逐个传，一个失败不拖累其它。options.sub = 拖进来的文件夹名（女/男/通用） */
      const takeFiles = useCallback(async (files, options) => {
        const incoming = Array.from(files || []).filter(file => {
          if (isAudioKind(kind)) return true
          return /\.(png|jpe?g|webp|avif|gif|bmp)$/i.test(file.name || '')
        })
        if (!incoming.length) {
          const names = Array.from(files || []).map(file => String((file && file.name) || ''))
          const audio = names.some(name => /\.(mp3|ogg|oga|wav|m4a|flac|opus|aac|webm)$/i.test(name))
          const folder = names.some(name => !name || name.indexOf('.') < 0)
          if (audio && !isAudioKind(kind)) setError('拖进来的是音频。先点上面「BGM / 环境音 / 音效」里的某一个分类，再拖一次就不会跑到立绘里了。')
          else if (folder) setError('拖进来的是文件夹，里面没有找到可用的' + (isAudioKind(kind) ? '音频' : '图片') + '。')
          else setError('没有可用的文件：当前分类「' + KIND_LABEL[kind] + '」只收' + (isAudioKind(kind) ? '音频' : '图片') + '（png / jpg / webp / avif）。')
          return
        }
        const target = scope === 'shared' ? 'shared' : 'card'
        // 立绘选了具体哪一档就进哪一档；停在「全部」时按「通用」走 ——
        // 让文件直接落到 立绘/ 根目录的话，界面上的三档就永远分不干净。
        const subbed = kind === 'figure' || kind === 'pool'
        /* ⚠️ 这两个值必须**当场从渲染里取**：以前依赖数组漏了 figureSubPath，
         * 于是「点服装套 → 拖图」用的还是进页面那一刻的落点（空 → 通用），
         * 图全落进 立绘/通用，界面上点「正装」永远看不到 —— 用户说的「新图进不去」就是它。 */
        const hinted = String((options && options.sub) || '')
        const sub = subbed ? (hinted || figureSubPath || '通用') : ''
        // 「＋ 加一套」点出来的新套名：传完要把它扶正（目录已存在，不再是"还没图"）
        const created = kind === 'figure' ? figureNew : ''
        const notes = []
        if (subbed && !hinted && !figureSubPath) {
          notes.push('这一批会放进' + KIND_LABEL[kind] + '的「通用」档。想进 男/女 或某一套，先点一下再传。')
        }
        const picked = incoming.slice(0, UPLOAD_MAX)
        if (incoming.length > picked.length) {
          notes.push('一次最多传 ' + UPLOAD_MAX + ' 张：这次先传前 ' + picked.length + ' 张，还有 '
            + (incoming.length - picked.length) + ' 张没传，再拖一次剩下的。')
        }
        // 2.56.2：新命名规范的路人图（题材_地域_种族_身份_年龄_编号）拖到「立绘」页时自动改放「路人池」——
        // 立绘按角色名配，这种六段名当角色名永远对不上任何人，放进去只会多出一堆认不出的「角色」。
        // 同名同档的已在库里就跳过（2.56.2）：后端的 place() 遇到重名会另存成 `xxx_2.webp`，
        // 拖一次整个文件夹补传剩下那批时，传过的那 20 张会变成第二份、编号被挤出六段规范。
        // 键 = 类|档|文件名（小写）；用当前列表当快照，本批里传过的也记进去。
        const haveNames = new Set()
        const rowsOf = {
          figure: (list && list.figures) || [], pool: (list && list.pool) || [], scene: (list && list.scenes) || [],
          cg: (list && list.cg) || [], bgm: (list && list.bgm) || [], env: (list && list.env) || [], sfx: (list && list.sfx) || [],
        }
        for (const k of Object.keys(rowsOf)) {
          for (const item of rowsOf[k]) haveNames.add(k + '|' + String(item.sub || '') + '|' + String(item.name || '').toLowerCase())
        }
        let routed = 0
        let routedSub = ''
        let skipped = 0
        for (const file of picked) {
          const toPool = kind === 'figure' && Boolean(lookNameParts(file.name))
          const fileKind = toPool ? 'pool' : kind
          const topSub = String(sub).split('/')[0]
          const fileSub = toPool ? (['男', '女', '通用'].indexOf(topSub) >= 0 ? topSub : '通用') : sub
          const dupKey = fileKind + '|' + String(fileSub || '') + '|' + String(file.name || '').toLowerCase()
          if (haveNames.has(dupKey)) { skipped += 1; continue }
          haveNames.add(dupKey)
          if (toPool) { routed += 1; routedSub = fileSub }
          const rowId = file.name + ':' + Date.now() + Math.random()
          setUploads(prev => prev.concat([{ id: rowId, name: file.name, percent: 0, error: '', size: file.size }]))
          try {
            const done = await uploadFile({
              file, scope: target, kind: fileKind, sub: fileSub, gameId, cardId,
              onProgress: (percent) => setUploads(prev => prev.map(row => row.id === rowId ? { ...row, percent } : row)),
            })
            setUploads(prev => prev.map(row => row.id === rowId ? { ...row, percent: 1, done: true, placed: done && done.name } : row))
          } catch (e) {
            setUploads(prev => prev.map(row => row.id === rowId ? { ...row, error: (e && e.message ? e.message : String(e)) } : row))
          }
        }
        if (routed) {
          notes.push('这 ' + routed + ' 张是「题材_地域_种族_身份_年龄_编号」新命名的路人图，已放进「路人」的「'
            + (routedSub || '通用') + '」档（立绘按角色名配，这种名字放立绘里对不上任何人）。')
        }
        if (skipped) notes.push('另有 ' + skipped + ' 张同名同档已经在库里，跳过了，不会重复存两份。')
        if (notes.length) setNotice(notes.join(' '))
        await refreshList(scope)
        await refreshState()
        await refreshExtras()
        // 新套目录刚建出来 → 组里的成员、第二行小芯片、「＋ 加一套」的名字都要跟着变，
        // 不刷新的话界面还停在「还没图」，下一张图又会按老的下一套起名。
        if (kind === 'figure') {
          await refreshOutfits(scope)
          if (created) { setFigureVariant(created); setFigureNew('') }
        }
      }, [kind, scope, figureSub, figureSubPath, figureNew, gameId, list, refreshList, refreshState, refreshExtras, refreshOutfits])

      // 粘贴：面板开着的时候 Ctrl+V 直接进库
      useEffect(() => {
        const onPaste = (event) => {
          const files = event.clipboardData && event.clipboardData.files
          if (!files || !files.length) return
          event.preventDefault()
          void takeFiles(files)
        }
        window.addEventListener('paste', onPaste)
        return () => window.removeEventListener('paste', onPaste)
      }, [takeFiles])

      const doBind = useCallback(async () => {
        if (!selected || !draft) return
        setBusy('bind')
        try {
          const result = await host.call('library-bind', {
            gameId, cardId, scope, kind, rel: selected.rel,
            patch: {
              character: kind === 'figure' ? draft.character : undefined,
              // 音效按情绪组命名，环境音按地点命名，BGM 两者都吃
              mood: (kind === 'figure' || kind === 'bgm' || kind === 'sfx') ? draft.mood : undefined,
              place: (kind === 'scene' || kind === 'bgm' || kind === 'env') ? draft.place : undefined,
              moment: kind === 'scene' ? draft.moment : undefined,
              // 2.56.4：背景别名（手填的地点词，图名不动）。清空保存 = 删掉别名
              alias: kind === 'scene' ? (Array.isArray(draft.alias) ? draft.alias : []) : undefined,
              // 路人池不看名字，但想按「卫兵甲/卫兵乙」理清楚时能改，只当标签
              name: kind === 'pool' ? (String(draft.name || '').trim() || undefined) : undefined,
            },
          })
          setSelected(result && result.rel ? { ...selected, rel: result.rel, name: result.name } : selected)
          setDraft(null)
          invalidateFigures()
          // 2.57.1：背景别名 / 改名保存在这里 —— 台上那一层手上的 `/scene` 还是旧快照，
          // 不叫醒它，画面就一直是旧图（按 F5 重载才换）。
          if (kind === 'scene') invalidateScenes(gameId)
          await refreshList(scope)
          await refreshExtras()
        } catch (e) {
          setError('改名失败：' + (e && e.message ? e.message : String(e)))
        } finally { setBusy('') }
      }, [selected, draft, gameId, scope, kind, refreshList, refreshExtras])

      /**
       * 把选中的这张背景按「这一层在找的名字」重命名。
       * 用户报的那一次就是卡在这里：图传上来了，名不对，画面不变，也不知道该改什么。
       */
      const bindSceneNow = useCallback(async () => {
        if (!selected || !sceneNow) return
        const place = sceneNow.place || ''
        const moment = sceneNow.moment || ''
        if (!place) return
        setBusy('bind')
        try {
          const result = await host.call('library-bind', {
            gameId, cardId, scope, kind, rel: selected.rel,
            patch: { place, moment },
          })
          setSelected(result && result.rel ? { ...selected, rel: result.rel, name: result.name } : selected)
          setDraft(null)
          setNotice('已改成「' + (result && result.name ? result.name : place + '_' + moment) + '」，正文那边立刻就能用')
          invalidateScenes(gameId)
          await refreshList(scope)
          await refreshState()
          await refreshExtras()
        } catch (e) {
          setError('改名失败：' + (e && e.message ? e.message : String(e)))
        } finally { setBusy('') }
      }, [selected, sceneNow, gameId, cardId, scope, kind, refreshList, refreshState, refreshExtras])

      /**
       * 把一张背景「配给这一层」（2.56.4）：**不重命名**，给它在清单里挂别名。
       *
       * 为什么：变量里的地点名和图名常常不是一套叫法 —— 卡里写「张家」，图叫
       * 「小芳家.webp」。改名会把好认的图名改掉、一张图也只能顶一个名字；
       * 别名让同一张图顶多个叫法（这一层的「具体位置」「地点」「场景」**自动填好**，不用手填）。
       *
       * 2.56.5：传 item（不传就用当前选中的）—— 大图预览里点「配给这一层」时
       * 选中的不一定是大图那张（点「大图」不会选中卡片），所以必须按传进来的那张写。
       */
      const bindSceneHere = useCallback(async (item) => {
        const target = item && item.rel ? item : selected
        if (!target || !sceneNow) return
        // 「具体位置」更细（张家客厅）放前面；地点 / 场景（张家）兜底 —— 自动全填，不用手敲
        const words = sceneBindWords(sceneNow)
        if (!words.length) return
        // 用列表里最新那一行（大图传进来的可能是旧对象）
        const row = (list_ || []).find(entry => entry.rel === target.rel) || target
        const before = row.bind && Array.isArray(row.bind.alias) ? row.bind.alias.map(String) : []
        const next = before.slice()
        for (const word of words) if (!next.includes(word)) next.push(word)
        if (next.length === before.length) {
          setNotice('这张已经配给这一层了：「' + next.join(' / ') + '」')
          return
        }
        setBusy('bind')
        try {
          await host.call('library-bind', {
            gameId, cardId, scope, kind, rel: target.rel,
            patch: { alias: next },
          })
          // 选中的正是这张 → 详情里的别名框也一起填上，不用重新点一遍
          setSelected(prev => (prev && prev.rel === target.rel
            ? { ...prev, bind: { ...(prev.bind || {}), alias: next } }
            : prev))
          setDraft(prev => (prev && selected && selected.rel === target.rel
            ? { ...prev, alias: next.slice() }
            : prev))
          setNotice('已把「' + target.name + '」配给这一层：别名自动填好「' + next.join(' / ') + '」—— 图名没动，这一层直接命中它')
          // 2.57.1：用户报「配给这一层后背景没变、还是默认图，按 F5 才换」——
          // 后端清单已经改了，但台上那一层拿着旧 `/scene` 快照不放，必须喊它重问。
          invalidateScenes(gameId)
          await refreshList(scope)
          await refreshState()
          await refreshExtras()
        } catch (e) {
          setError('配对失败：' + (e && e.message ? e.message : String(e)))
        } finally { setBusy('') }
      }, [selected, list_, sceneNow, gameId, cardId, scope, kind, refreshList, refreshState, refreshExtras])

      /**
       * 把选中的这首 BGM 按「这一层的地点 + 选的情绪组」重命名。
       * 不传情绪 = 只写地点（这个地点任何时候都用它）。
       */
      // 「按这一层命名」：把选中的音频直接改成这个场景该有的名字。
      // 三类各改各的 —— BGM 地点_情绪、环境音 地点、音效 情绪组。
      const bindAudioNow = useCallback(async (audioKind) => {
        if (!selected || !sceneNow) return
        const place = sceneNow.place || ''
        if (audioKind !== 'sfx' && !place) return
        setBusy('bind')
        try {
          const patch = audioKind === 'env'
            ? { place }
            : audioKind === 'sfx'
              ? { mood: bgmMood || '' }
              : { place, mood: bgmMood || '' }
          const result = await host.call('library-bind', {
            gameId, cardId, scope, kind: audioKind, rel: selected.rel, patch,
          })
          setSelected(result && result.rel ? { ...selected, rel: result.rel, name: result.name } : selected)
          setDraft(null)
          const why = audioKind === 'env'
            ? '，这个地点一直放着它'
            : audioKind === 'sfx'
              ? (bgmMood ? '，只在「' + (BGM_GROUP_LABEL[bgmMood] || bgmMood) + '」的 CG 出现时响' : '，任何情绪的 CG 都用它')
              : (bgmMood ? '，只在「' + (BGM_GROUP_LABEL[bgmMood] || bgmMood) + '」这一组用它' : '，这个地点任何时候都用它')
          setNotice('已改成「' + (result && result.name ? result.name : place) + '」' + why)
          await refreshList(scope)
          await refreshExtras()
        } catch (e) {
          setError('改名失败：' + (e && e.message ? e.message : String(e)))
        } finally { setBusy('') }
      }, [selected, sceneNow, bgmMood, gameId, cardId, scope, refreshList, refreshExtras])

      const doDelete = useCallback(async () => {
        if (!selected) return
        setBusy('delete')
        try {
          await host.call('library-delete', { gameId, cardId, scope, kind, rel: selected.rel })
          invalidateFigures()
          if (kind === 'scene') invalidateScenes(gameId)
          setSelected(null)
          await refreshList(scope)
          await refreshState()
          await refreshExtras()
        } catch (e) {
          setError('删除失败：' + (e && e.message ? e.message : String(e)))
        } finally { setBusy('') }
      }, [selected, gameId, scope, kind, refreshList, refreshState, refreshExtras])

      const adoptOne = useCallback(async (name, target, patch) => {
        setBusy('adopt')
        try {
          await host.call('library-adopt', { gameId, cardId, scope, name, kind: target, patch })
          invalidateFigures()
          if (target === 'scene') invalidateScenes(gameId)
          await refreshList(scope)
          await refreshState()
          await refreshExtras()
        } catch (e) {
          setError('归档失败：' + (e && e.message ? e.message : String(e)))
        } finally { setBusy('') }
      }, [gameId, scope, refreshList, refreshState, refreshExtras])

      const canCard = Boolean(state && state.card)
      // 面板里的卡下拉：优先「跟着当前对话」，也可以手动指一张卡（没开局时用）
      const cardOptions = (state && state.cards) ? state.cards.slice() : []
      if (state && state.card && state.card.id && !cardOptions.some(item => item.id === state.card.id)) {
        cardOptions.unshift({ id: state.card.id, name: state.card.name })
      }
      const pickedId = cardId || ''
      const counts = scope === 'shared' ? (state && state.shared) : (state && state.counts)
      const kinds = [
        { key: 'figure', label: '立绘' },
        { key: 'pool', label: '路人' },
        { key: 'scene', label: '背景' },
        { key: 'cg', label: 'CG' },
        { key: 'bgm', label: 'BGM' },
        { key: 'env', label: '环境音' },
        { key: 'sfx', label: '音效' },
      ]
      // 时段用服务端给的那张表，别在界面上再写一份
      const MOMENT_LIST = (state && state.moments && state.moments.length)
        ? state.moments
        : ['清晨', '上午', '中午', '下午', '傍晚', '夜晚', '深夜']
      // 2.56.5：这一层「配给这一层」会自动填的别名（具体位置 / 地点 / 场景）—— 三个入口共用
      const sceneWords = sceneBindWords(sceneNow)

      return h('div', null,

        // ---------- 正文用哪些素材（2.59.0） ----------
        // 只管「取素材时去哪找」，不搬文件、不删通用库；素材页照常能看、能改通用 _shared。
        h('div', { style: sectionTitle }, '正文用哪些素材'),
        h('div', { style: { ...cardStyle, marginBottom: '12px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('span', { style: { fontSize: '12px', color: '#8b97a8' } }, '来源'),
            h('button', {
              type: 'button',
              style: btn(assetSource !== 'card', assetBusy || assetSource === null),
              disabled: assetBusy || assetSource === null,
              title: '本卡先挑，找不到再去通用库 _shared 和老目录找（默认）',
              onClick: () => { void chooseAssetSource('all') },
            }, '本卡 + 通用（默认）'),
            h('button', {
              type: 'button',
              style: btn(assetSource === 'card', assetBusy || assetSource === null),
              disabled: assetBusy || assetSource === null,
              title: '只认这张卡目录里的立绘 / 背景 / 路人 / 服装套 / 音乐',
              onClick: () => { void chooseAssetSource('card') },
            }, '仅本卡'),
            assetSource === null
              ? h('span', { style: { fontSize: '11.5px', color: '#7c8798' } }, '正在读设置…')
              : null,
          ),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.8', marginTop: '8px' } },
            '本卡 + 通用：先在这张卡的目录里按名字找，找不到再去「通用 _shared」和升级前的老目录找 —— '
            + '立绘、背景、路人、服装套表、BGM、环境音、音效都是这样（默认）。'),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.8', marginTop: '4px' } },
            '仅本卡：只认这张卡目录里的素材；通用库和老目录里的图 / 曲 / 服装套一律不用，'
            + '这张卡没放的类别就是空的（背景走默认样式、配乐静音、路人用名字占位）。'
            + '之前在通用库挑的「配给这一层」背景、指定的 BGM、绑的路人脸在「仅本卡」下也不生效，切回来就恢复。'),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.8', marginTop: '4px' } },
            '只影响正文取素材，不改素材文件；「通用 _shared」里的东西照样在上面「归属」里看、改、搬。切完立刻生效。'),
          assetMsg
            ? h('div', { style: { fontSize: '12px', color: '#e5a15a', marginTop: '6px' } }, assetMsg)
            : null,
        ),

        // ---------- 放在哪 ----------
        // 2.52.0：这两行原来没有标题、各占一行，像两条工具栏。现在合成一张卡 ——
        // 「素材归谁」和「认哪张卡」本来就是同一件事：这一批要写进哪个目录。
        h('div', { style: sectionTitle }, '放在哪'),
        h('div', { style: { ...cardStyle, marginBottom: '12px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('span', { style: { fontSize: '12px', color: '#8b97a8' } }, '归属'),
          h('button', {
            type: 'button',
            style: btn(scope === 'card', !canCard),
            disabled: !canCard,
            title: canCard ? '只给这张卡用：' + (state.card.name || '') : '还没开始一局游戏',
            onClick: () => setScope('card'),
          }, canCard ? (state.card.name || '本卡') : '本卡（未开局）'),
          h('button', {
            type: 'button',
            style: btn(scope === 'shared'),
            title: '所有卡通用：路人立绘、通用背景、默认 BGM 放这里，不用每张卡重传一遍',
            onClick: () => setScope('shared'),
          }, '通用 _shared'),
          h('span', { style: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '8px' } },
            h('button', {
              type: 'button',
              style: { ...btn(false), padding: '3px 9px', fontSize: '11.5px' },
              onClick: () => openFolder(),
              title: '在资源管理器里打开当前这一档（CG 会直接进已选的那一档）',
            }, '打开文件夹'),
            h('span', { style: { fontSize: '11.5px', color: '#6b7688' } }, libraryBadge(counts)),
          ),
        ),

          // 认哪张卡。以前这行不存在，于是「未开局」时完全没救；
          // 而认错卡（用了上一个对话的名字）也没法改。现在给自己一个开关。
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '8px' } },
          h('span', { style: { fontSize: '12px', color: '#8b97a8' } }, '本卡'),
          h('select', {
            style: { ...selectStyle, maxWidth: '320px', flex: '0 1 auto' },
            value: pickedId,
            onChange: (event) => { if (props.onPickCard) props.onPickCard(event.target.value) },
          },
            h('option', { value: '' },
              state && state.card ? '自动：' + (state.card.name || '这张卡') : '自动（跟着当前对话）'),
            cardOptions.map(item => h('option', { key: item.id || item.name, value: item.id },
              (item.name || item.id) + (item.id === pickedId ? '（已选）' : ''))),
          ),
          state && !state.card && cardOptions.length
            ? h('span', { style: { fontSize: '11.5px', color: '#8b97a8' } }, '还没认出当前对话的卡 —— 在上面选一张，素材就归到它名下')
            : null,
          ),
          h('div', { style: { ...hintLine, marginTop: '9px' } },
            '「本卡」= 这一局专用的素材（她的立绘、这张卡的背景）；「通用 _shared」= 所有卡都能用（路人脸、通用背景、默认 BGM），'
            + '放一次不用每张卡重传。认错卡是最常见的「传了图却用不上」—— 抬头看一眼这里写的是不是这一局。'),
        ),

        // ---------- 往里放 ----------
        // 这一节的顺序是「这一层在找什么 → 所以该传什么 → 往哪儿拖 → 命名规则」，
        // 说明和上传框因此挨着，不再分居两处。
        h('div', { style: sectionTitle }, '往里放'),

        // 背景分类：这一层在找什么、现在用的是哪张。
        // 以前这段完全没有，图传上来画面对不上时，界面上一句话都问不出来。
        kind === 'scene' && sceneNow && (sceneNow.place || sceneNow.scene || sceneNow.spot)
          ? (function () {
              const onDefault = sceneNow.bgHow === '默认兜底'
              const selectedAlias = selected && selected.bind && Array.isArray(selected.bind.alias)
                ? selected.bind.alias.map(String).filter(Boolean) : []
              const autoText = sceneWords.join(' / ')
              const hitHow = sceneNow.bgHow === '别名'
                ? '别名「' + (sceneNow.bgOn || '') + '」命中'
                : (sceneNow.bgHow || '同名') + '命中'
              return h('div', { style: { ...cardStyle, marginBottom: '10px', padding: '9px 12px' } },
                h('div', { style: { fontSize: '12px', color: '#c6d0de', lineHeight: 1.6 } },
                  '这一层在找：',
                  h('span', { style: { color: sceneNow.bg && !onDefault ? '#8fd694' : '#f0c674' } },
                    sceneNow.want || sceneNow.place || sceneNow.scene),
                  sceneNow.scene ? h('span', { style: { color: '#7c8798' } }, '　·　场景「' + sceneNow.scene + '」') : null,
                  sceneNow.spot ? h('span', { style: { color: '#7c8798' } }, '　·　具体位置「' + sceneNow.spot + '」') : null,
                ),
                h('div', { style: { fontSize: '11.5px', color: '#6b7688', marginTop: '3px', lineHeight: 1.7 } },
                  !sceneNow.bg
                    ? '一张都没对上。选中下面任意一张，点「配给这一层」—— 它会把'
                      + (autoText ? '「' + autoText + '」' : '这一层的地点词') + '自动填成这张图的别名（图名不用改）；'
                      + '也可以点「按它命名」改名成 ' + (sceneNow.want || sceneNow.place) + '。'
                    : onDefault
                      ? '现在用的是默认图 ' + (sceneNow.bgFile || '') + ' —— 这一层的名字一张都没对上，所以退回了默认。'
                        + '选中一张对得上的图，点「配给这一层」就会自动把「' + autoText + '」填成它的别名。'
                      : '现在用的是 ' + (sceneNow.bgFile || '这张') + '（' + hitHow + '）'),
                selected && sceneWords.length
                  ? h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', marginTop: '7px' } },
                      h('button', {
                        type: 'button',
                        style: btn(true, busy === 'bind'),
                        disabled: busy === 'bind',
                        title: '不重命名文件：自动把「' + autoText + '」写进这张图的别名，以后这一层就命中它（不用手填）',
                        onClick: () => { void bindSceneHere(selected) },
                      }, '配给这一层（自动填别名）'),
                      h('span', { style: { fontSize: '11px', color: '#7c8798' } }, '会自动填：' + autoText),
                      sceneNow.place
                        ? h('button', {
                            type: 'button',
                            style: btn(false, busy === 'bind'),
                            disabled: busy === 'bind',
                            title: '真的改图名（图名会带时段：只限那个时段用）',
                            onClick: bindSceneNow,
                          }, '按它命名（改图名）')
                        : null,
                      selectedAlias.length
                        ? h('span', { style: { fontSize: '11px', color: '#7c8798' } }, '已配别名：' + selectedAlias.join(' / '))
                        : null,
                    )
                  : null,
              )
            })()
          : null,

        // BGM 分类：这一层在哪、曲库里有什么、该写什么名字。
        // 以前只有一句「开心1.mp3」，用户不知道能按地点分，也不知道有 6 个组。
        kind === 'bgm'
          ? (function () {
              const groups = (bgmNow && bgmNow.groups) || {}
              const places = (bgmNow && bgmNow.places) || {}
              const groupText = BGM_GROUPS
                .map(key => (groups[key] ? BGM_GROUP_LABEL[key] + ' ' + groups[key] : ''))
                .filter(Boolean)
                .join(' · ')
              const placeText = Object.keys(places).slice(0, 6).map(place => place + ' ' + places[place]).join(' · ')
              const total = (bgmNow && bgmNow.total) || 0
              const target = sceneNow && sceneNow.place
                ? sceneNow.place + (bgmMood ? '_' + BGM_GROUP_LABEL[bgmMood] : '')
                : ''
              return h('div', { style: { ...cardStyle, marginBottom: '10px', padding: '9px 12px' } },
                h('div', { style: { fontSize: '12px', color: '#c6d0de', lineHeight: 1.6 } },
                  '这一层：',
                  h('span', { style: { color: sceneNow && sceneNow.place ? '#8fd694' : '#f0c674' } },
                    (sceneNow && sceneNow.place) || '还认不出地点'),
                  sceneNow && sceneNow.scene
                    ? h('span', { style: { color: '#7c8798' } }, '　·　场景「' + sceneNow.scene + '」')
                    : null,
                ),
                h('div', { style: { fontSize: '11.5px', color: '#6b7688', marginTop: '3px', lineHeight: 1.7 } },
                  total
                    ? '曲库 · 按情绪：' + (groupText || '一组都没写') + '　｜　按地点：' + (placeText || '还没写地点')
                    : '还没有任何 BGM。拖音频进来，或者存成 地点_情绪 的名字（酒馆_开心1.ogg）。'),
                h('div', { style: { fontSize: '11.5px', color: '#6b7688', marginTop: '2px', lineHeight: 1.7 } },
                  '播放时按「这一层的地点 + 这一层的主导情绪」挑：地点_情绪 最准；只写地点 = 这个地点不分情绪；'
                  + '只写情绪 = 任何地点都用；主题.ogg = 兜底。6 组：' + BGM_GROUPS.map(key => BGM_GROUP_LABEL[key]).join(' / ') + '。'),
                h('div', { style: { fontSize: '11.5px', color: '#7f8fa6', marginTop: '2px', lineHeight: '1.7' } },
                  '开／关在正文底下那排按钮的「♪ 音乐」上（鼠标停上去能看到现在放的是哪首、凭什么挑中）；'
                  + '「显示」页签里那个勾是同一个设置。'),
                selected && sceneNow && sceneNow.place
                  ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '7px' } },
                      h('select', {
                        style: { ...selectStyle, padding: '2px 6px', fontSize: '11.5px', maxWidth: '190px' },
                        value: bgmMood,
                        onChange: (event) => setBgmMood(event.target.value),
                      },
                        h('option', { value: '' }, '不写情绪（整个地点都用）'),
                        BGM_GROUPS.map(key => h('option', { key, value: key }, BGM_GROUP_LABEL[key] + '（' + key + '）')),
                      ),
                      h('button', {
                        type: 'button',
                        style: { ...btn(true, busy === 'bind'), padding: '3px 9px', fontSize: '11.5px' },
                        disabled: busy === 'bind',
                        onClick: () => bindAudioNow('bgm'),
                        title: '真的把文件改名成「' + target + '」，正文那边立刻生效',
                      }, busy === 'bind' ? '改名中…' : '把「' + selected.name + '」按这一层命名'),
                      h('span', { style: { fontSize: '11px', color: '#5f6a79' } }, '→ ' + target + (/\.\w+$/.exec(selected.name) || [''])[0]),
                    )
                  : null,
              )
            })()
          : null,

        // 环境音分类：跟 BGM 是两条轨，所以说明必须讲清「它和 BGM 同时响」这件事
        kind === 'env'
          ? (function () {
              const rows = itemsOf(list, 'env')
              const owned = {}
              for (const item of rows) {
                const key = (item.parsed && item.parsed.place) || ''
                if (key) owned[key] = (owned[key] || 0) + 1
              }
              const placeText = Object.keys(owned).slice(0, 6).map(place => place + ' ' + owned[place]).join(' · ')
              const target = (sceneNow && sceneNow.place) || ''
              return h('div', { style: { ...cardStyle, marginBottom: '10px', padding: '9px 12px' } },
                h('div', { style: { fontSize: '12px', color: '#c6d0de', lineHeight: 1.6 } },
                  '这一层：',
                  h('span', { style: { color: target ? '#8fd694' : '#f0c674' } }, target || '还认不出地点'),
                  h('span', { style: { color: '#7c8798', marginLeft: '10px' } }, '环境音 ' + rows.length + ' 首'),
                ),
                h('div', { style: { fontSize: '11.5px', color: '#6b7688', marginTop: '3px', lineHeight: 1.7 } },
                  rows.length
                    ? '已有哪些地点：' + (placeText || '都还没写地点')
                    : '还没有环境音。拖一首雨声、风声或嘈杂进来，文件名就写地点：酒馆.ogg'),
                h('div', { style: { fontSize: '11.5px', color: '#6b7688', marginTop: '2px', lineHeight: 1.7 } },
                  '环境音是第二条轨，跟 BGM 同时循环：音乐按情绪换，环境音按地点换，换曲的时候雨声不会断。'
                  + '它只看地点、不看情绪 —— 同一个地方不会因为人物生气就不下雨了。'
                  + '这个地点没传就安静，不会拿别处的环境音顶上。'),
                selected && target
                  ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '7px' } },
                      h('button', {
                        type: 'button',
                        style: { ...btn(true, busy === 'bind'), padding: '3px 9px', fontSize: '11.5px' },
                        disabled: busy === 'bind',
                        onClick: () => bindAudioNow('env'),
                        title: '把文件改名成「' + target + '」，正文那边立刻生效',
                      }, busy === 'bind' ? '改名中…' : '把「' + selected.name + '」按这一层命名'),
                      h('span', { style: { fontSize: '11px', color: '#5f6a79' } }, '→ ' + target + (/\.\w+$/.exec(selected.name) || [''])[0]),
                    )
                  : null,
              )
            })()
          : null,

        // 音效分类：CG 出现那一刻的一次性短音
        kind === 'sfx'
          ? (function () {
              const rows = itemsOf(list, 'sfx')
              const have = {}
              for (const item of rows) {
                const key = (item.parsed && item.parsed.group) || ''
                if (key) have[key] = (have[key] || 0) + 1
              }
              const covered = BGM_GROUPS.filter(key => have[key]).length
              const groupText = BGM_GROUPS.map(key => BGM_GROUP_LABEL[key] + (have[key] ? ' ' + have[key] : ' —')).join(' · ')
              const target = bgmMood ? (BGM_GROUP_LABEL[bgmMood] || bgmMood) : ''
              return h('div', { style: { ...cardStyle, marginBottom: '10px', padding: '9px 12px' } },
                h('div', { style: { fontSize: '12px', color: '#c6d0de', lineHeight: 1.6 } },
                  '音效 ' + rows.length + ' 首',
                  h('span', { style: { color: '#7c8798', marginLeft: '10px' } }, '6 个情绪组覆盖了 ' + covered + ' 组'),
                ),
                h('div', { style: { fontSize: '11.5px', color: '#6b7688', marginTop: '3px', lineHeight: 1.7 } },
                  groupText),
                h('div', { style: { fontSize: '11.5px', color: '#6b7688', marginTop: '2px', lineHeight: 1.7 } },
                  'CG 弹出来那一刻放一次，不循环，也不占 BGM 的轨 —— 就一个短音，一秒以内最好。'
                  + '按这一层当时的主导情绪挑：开心的图配开心的音。没传的那几组会退到「默认」，连默认都没有就安静。'
                  + '图被点开时 BGM 会自动压低，收起来再抬回去。'),
                selected
                  ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '7px' } },
                      h('button', {
                        type: 'button',
                        style: { ...btn(true, busy === 'bind'), padding: '3px 9px', fontSize: '11.5px' },
                        disabled: busy === 'bind',
                        onClick: () => bindAudioNow('sfx'),
                        title: target ? '把文件改名成「' + target + '」，这一组的 CG 会出现时用它' : '当前这一层还没有主导情绪，先选一个组',
                      }, busy === 'bind' ? '改名中…' : '把「' + selected.name + '」按当前情绪组命名'),
                      h('span', { style: { fontSize: '11px', color: '#5f6a79' } }, '→ ' + (target || (sceneNow && sceneNow.place ? '当前还没有情绪组' : '认不出这一层'))),
                    )
                  : null,
              )
            })()
          : null,

        // 上传
        h('div', {
          ref: dropRef,
          onDragOver: (event) => { event.preventDefault(); setDragOver(true) },
          onDragLeave: () => setDragOver(false),
          onDrop: async (event) => {
            event.preventDefault()
            setDragOver(false)
            const picked = await filesFromDrop(event.dataTransfer)
            if (!picked.files.length) {
              setError(picked.folders
                ? '文件夹里没找到能用的文件（' + KIND_LABEL[kind] + '只认' + (isAudioKind(kind) ? '音频' : '图片') + '）—— 也可能路径太深，直接拖里面的文件试试'
                : '这次拖进来的东西浏览器不给读（文件夹要拖到上面的虚线框里，别拖到输入框上）')
              return
            }
            void takeFiles(picked.files, { sub: picked.sub || '' })
          },
          onClick: () => { try { fileRef.current && fileRef.current.click() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:2267）：', __err) } },
          style: {
            border: '1px dashed ' + (dragOver ? 'rgba(110,168,255,.85)' : 'rgba(110,168,255,.42)'),
            background: dragOver ? 'rgba(110,168,255,.10)' : 'rgba(110,168,255,.04)',
            borderRadius: '10px',
            padding: '13px',
            textAlign: 'center',
            cursor: 'pointer',
            marginBottom: '10px',
          },
        },
          h('div', { style: { fontSize: '13px', color: '#c9d6e8' } }, '拖文件 / 文件夹到这里，或点一下选择'),
          h('div', { style: { fontSize: '11.5px', color: '#7c8798', marginTop: '4px', lineHeight: 1.7 } },
            '支持多选 · 剪贴板 Ctrl+V · 单张 ≤ 12MB　｜　现在按「' + KIND_LABEL[kind] + '」归类：',
            h('span', { style: { color: '#9fb0c8' } }, KIND_EXAMPLE[kind]),
            ' → ',
            KIND_SAMPLE_RESULT[kind]),
          // 规格就写在上传框里 —— 拖图之前能看见，比藏进「说明」强
          h('div', { style: { fontSize: '11.5px', color: '#6f819a', marginTop: '2px', lineHeight: 1.7 } },
            '推荐 ' + specOf(kind).size + ' · ' + specOf(kind).fmt
            + (specOf(kind).tip ? ' · ' + specOf(kind).tip : '')),
          h('div', {
            style: { fontSize: '11.5px', color: '#6ea8ff', marginTop: '2px', cursor: 'pointer' },
            onClick: (event) => { event.stopPropagation(); setHelpOpen(!helpOpen) },
          }, helpOpen ? '收起命名规则 ▲' : '命名规则（点开看全部写法）▼'),
          h('input', {
            ref: fileRef,
            type: 'file',
            multiple: true,
            accept: isAudioKind(kind) ? 'audio/*' : 'image/*',
            style: { display: 'none' },
            onChange: (event) => {
              void takeFiles(event.target.files)
              try { event.target.value = '' } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:2300）：', __err) }
            },
          }),
        ),

        // 命名规则：以前这里把 7 个组、28 个情绪、背景、BGM 全平铺出来，
        // 一打开就是半屏。现在默认只留「一行一条规矩」，词表收进下面的小开关里。
        helpOpen
          ? h('div', { style: { ...cardStyle, marginBottom: '10px', padding: '10px 12px' } },
              [
                ['立绘', '角色名_情绪.png', [
                  '只写名字（小艾.png）= 兜底；小艾_开心.png 或 小艾_joy.png = 只有开心用',
                  '写组名就管一整类：生气 管 烦躁 / 憎恨 / 不满…；组名和词表见下面',
                  '男 / 女 / 通用 只决定放哪儿，不影响跟谁配对',
                ]],
                ['路人', '题材_地域_种族_身份_年龄_编号.webp（游戏世界_一区_人类_黑客_青年_01.webp）', [
                  '题材 = 现代 / 游戏世界；地域 = 服务器名或 学校 / 办公室（路人组留空 → 双下划线，如 现代__人类_主妇_中年_01.webp）',
                  '种族 = 人类；身份 = 职业（学生 / 黑客 / 舞女 / 老人…）；年龄 = 儿童 / 少年 / 青年 / 中年 / 老年；编号 = 同桶内 01、02…',
                  '男 / 女 分文件夹放：素材库「路人」→ 男 / 女 档，别放「立绘」—— 立绘按角色名配，这种名字对不上任何人',
                  '老的短名字（卫兵01.webp、人类学生01.webp）照样认，自动拆标签；正文里认不出的人从这儿抽，同一个名字永远同一张脸',
                ]],
                ['背景', '地点_时段.jpg（酒馆_夜晚.jpg）', [
                  '只写地点（酒馆.jpg）= 全天都用；写了时段就只管那个时段（' + MOMENT_LIST.join(' / ') + '）',
                  '不用写全名：学府教室.jpg 对得上「第二皇家基础学府·三年级四班教室」；变量里的「具体位置」也能用来配别名',
                  '变量和图叫法不一样时（张家 vs 小芳家）：选中图（或在大图里）点「配给这一层（自动填别名）」，会把这一层的具体位置 / 地点 / 场景自动填好，不用手写；一张图可顶多个叫法，图名不用改，别名按最长命中优先',
                ]],
                ['BGM', '地点_情绪.ogg（酒馆_开心1.ogg）', [
                  '角色主题曲 主题_小艾.ogg；成人版 主题_小艾_成人.ogg（成人场面优先）',
                  '只写地点 = 不分情绪　｜　只写情绪 = 哪都能用　｜　主题.ogg = 兜底',
                ]],
                ['CG', '丢 _inbox 或直接传', [
                  '不分档，放在 cg/ 下，按挂载句和第几轮取',
                ]],
              ].map(row => h('div', { key: row[0], style: { marginTop: '8px' } },
                h('div', { style: { fontSize: '12px', color: '#c6d0de' } },
                  h('span', { style: { color: '#8fb8ff', fontWeight: 600 } }, row[0]),
                  h('span', { style: { color: '#7c8798', marginLeft: '10px', fontSize: '11.5px' } }, row[1])),
                row[2].map(text => h('div', { key: text, style: { fontSize: '11.5px', color: '#9fb0c8', lineHeight: 1.85 } }, '· ' + text)),
              )),
              // 七类的规格一次列全：想「统一按一套标准存」时不用一个个标签点过去看。
              // 与上传框里那行同源（KIND_SPEC），改数只改一处。
              h('div', { style: { marginTop: '10px', fontSize: '11.5px', color: '#8b97a8' } }, '· 格式与尺寸（推荐，不是硬限制）'),
              ['figure', 'pool', 'scene', 'cg', 'bgm', 'env', 'sfx'].map(key => h('div', {
                key,
                style: { fontSize: '11.5px', color: '#9fb0c8', lineHeight: 1.85 },
              },
                KIND_LABEL[key] + '：' + KIND_SPEC[key].size + ' · ' + KIND_SPEC[key].fmt
                + (KIND_SPEC[key].tip ? ' · ' + KIND_SPEC[key].tip : ''))),
              // 词表：真要查某个词怎么写才展开
              h('div', {
                style: { marginTop: '10px', fontSize: '11.5px', color: '#6ea8ff', cursor: 'pointer' },
                onClick: () => setWordsOpen(!wordsOpen),
              }, wordsOpen ? '收起情绪词表 ▲' : '情绪词表（7 组 / 28 个）▼'),
              wordsOpen
                ? h('div', { style: { marginTop: '4px' } },
                    h('div', { style: { fontSize: '11.5px', color: '#8b97a8', marginTop: '4px' } }, '· 7 个组（一张图顶一整类）'),
                    MOOD_GROUPS_LIST.map(group => h('div', { key: group, style: { fontSize: '11.5px', color: '#9fb0c8', lineHeight: 1.8 } },
                      MOOD_LABEL[group] + ' ' + group + '：' + MOOD_GROUPS[group].map(key => EMOTION_LABEL[key]).join(' / '))),
                    h('div', { style: { fontSize: '11.5px', color: '#8b97a8', marginTop: '6px' } }, '· 28 个细分（只在这一种才换）'),
                    h('div', { style: { fontSize: '11.5px', color: '#9fb0c8', lineHeight: 1.9 } },
                      Object.keys(EMOTION_LABEL).map(key => EMOTION_LABEL[key]).join(' · ')),
                  )
                : null,
              sceneNow && sceneNow.place
                ? h('div', { style: { fontSize: '11.5px', color: '#8fd694', lineHeight: 1.9, marginTop: '4px' } },
                    '当前这一层：' + (sceneNow.want || sceneNow.place) + (sceneNow.scene ? '　场景「' + sceneNow.scene + '」' : ''))
                : null,
            )
          : null,

        // 上传进度
        uploads.length
          ? h('div', { style: { marginBottom: '10px' } },
              uploads.slice(-6).map(row => h('div', {
                key: row.id,
                style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '11.5px', padding: '3px 0' },
              },
                h('span', { style: { color: row.error ? '#f0a0a0' : row.done ? '#8fd694' : '#c6d0de', flex: '0 1 auto', maxWidth: '55%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                  row.name),
                h('span', { style: { flex: '1 1 auto', height: '3px', background: 'rgba(255,255,255,.10)', borderRadius: '2px', overflow: 'hidden' } },
                  h('span', { style: { display: 'block', height: '3px', width: Math.round((row.percent || 0) * 100) + '%', background: row.error ? '#a24b4b' : '#6ea8ff' } })),
                h('span', { style: { color: row.error ? '#f0a0a0' : '#7c8798', minWidth: '64px', textAlign: 'right' } },
                  row.error ? '失败' : row.done ? formatBytes(row.size) : Math.round((row.percent || 0) * 100) + '%'),
                row.error
                  ? h('span', { title: row.error, style: { color: '#f0a0a0', cursor: 'help' } }, '?')
                  : null,
              )),
            )
          : null,

        // ---------- 库里有什么 ----------
        // 分类页签、服装套、分档、列表全在这一节：它们回答的是同一件事 ——
        // 「这个抽屉里现在有什么、还差什么」。
        h('div', { style: sectionTitle }, '库里有什么'),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '10px' } },
          kinds.map(entry => {
            const n = itemsOf(list, entry.key).length
            const active = kind === entry.key
            return h('button', {
              key: entry.key,
              type: 'button',
              onClick: () => { setKind(entry.key); setSelected(null); setDraft(null) },
              style: {
                padding: '4px 10px', borderRadius: '999px', cursor: 'pointer', fontFamily: 'inherit',
                fontSize: '12px',
                background: active ? 'rgba(110,168,255,.16)' : 'transparent',
                border: '1px solid ' + (active ? 'rgba(110,168,255,.55)' : 'rgba(255,255,255,.14)'),
                color: active ? '#a9caff' : '#8b97a8',
              },
            }, KIND_LABEL[entry.key] + (n ? ' ' + n : ''))
          }),
          state && state.inbox
            ? h('span', {
                style: {
                  padding: '4px 10px', borderRadius: '999px', fontSize: '12px',
                  border: '1px solid rgba(239,159,39,.5)', color: '#efb765',
                },
              }, '待归档 ' + state.inbox)
            : null,
        ),

        // 2.56.5：背景页在图片墙正上方常驻一条「配给这一层」—— 不用往上翻找按钮，
        // 选中一张图就能直接配；别名自动填好，不用手写。
        kind === 'scene' && sceneNow && sceneWords.length
          ? (function () {
              const words = sceneWords.join(' / ')
              const listed = selected && selected.rel
                ? ((list_ || []).find(row => row.rel === selected.rel) || selected)
                : null
              const alias = listed && listed.bind && Array.isArray(listed.bind.alias)
                ? listed.bind.alias.map(String).filter(Boolean) : []
              const allBound = Boolean(listed) && sceneWords.every(word => alias.includes(word))
              return h('div', {
                style: {
                  display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap',
                  marginBottom: '10px', padding: '7px 10px', borderRadius: '8px',
                  background: 'rgba(110,168,255,.07)', border: '1px solid rgba(110,168,255,.24)',
                },
              },
                h('span', { style: { fontSize: '11.5px', color: '#c6d0de' } },
                  '这一层在找：', h('b', { style: { color: '#a9caff', fontWeight: 600 } }, words)),
                listed
                  ? h('button', {
                      type: 'button',
                      style: { ...btn(true, busy === 'bind' || allBound), padding: '3px 10px', fontSize: '11.5px', flex: '0 0 auto' },
                      disabled: busy === 'bind' || allBound,
                      title: allBound
                        ? '这张已经配给这一层了：' + alias.join(' / ')
                        : '不重命名：自动把「' + words + '」填成「' + listed.name + '」的别名，这一层就命中它',
                      onClick: () => { void bindSceneHere(listed) },
                    }, busy === 'bind' ? '保存中…' : allBound ? '已配给这一层 ✓' : '配给这一层（自动填别名）')
                  : null,
                listed && alias.length
                  ? h('span', { style: { fontSize: '11px', color: '#7f93ad', wordBreak: 'break-all' } }, '已配别名：' + alias.join(' / '))
                  : !listed
                    ? h('span', { style: { fontSize: '11px', color: '#7c8798' } },
                        '点一张图选中，或者点「大图」放大看，里面也能直接配（别名会自动填好，不用手写）')
                    : null,
              )
            })()
          : null,

        // 服装套（只对立绘）：决定「这一层该穿哪套」。跟下面那行「存放分档」是两回事 ——
        // 档位管图放哪个抽屉，套管正文什么时候用哪套。
        // 默认套 = 直接放在 立绘/ 或 立绘/女/ 里的图（老库全在这档），所以不建「默认」这个文件夹。
        kind === 'figure'
          ? (function () {
              const table = (outfits && outfits.table) || {}
              const dirs = (outfits && outfits.dirs) || []
              // 表可以比目录多（先填地点、图后补），并起来显示才不会漏
              const names = Array.from(new Set(Object.keys(table).concat(dirs)))
              const rows = itemsOf(list, 'figure')
              // 按**大类**数，不是按文件夹数：外出 21 = 外出 17 + 外出01 4。
              // 之前按套名数、按 sub 前缀筛，档位停在「全部」时两边对不上，
              // 点任何一套都是一片空白（「这红框里没有立绘」就是它）。
              const countOfGroup = group => rows.filter(item => outfitGroupOf(item.outfit || '') === group).length
              const countOfOutfit = name => rows.filter(item => (item.outfit || '') === name).length
              const chip = (key, label, n, title) => {
                const active = figureOutfit === key
                return h('button', {
                  key: key === null ? 'all-outfits' : (key || 'default-outfit'),
                  type: 'button',
                  onClick: () => {
                    setFigureOutfit(key)
                    setFigureVariant('')
                    setFigureNew('')
                    setSelected(null)
                    setDraft(null)
                  },
                  title,
                  style: {
                    padding: '3px 9px', borderRadius: '999px', cursor: 'pointer', fontFamily: 'inherit', fontSize: '11.5px',
                    background: active ? 'rgba(232,176,96,.16)' : 'transparent',
                    border: '1px solid ' + (active ? 'rgba(232,176,96,.55)' : 'rgba(255,255,255,.14)'),
                    color: active ? '#f0c674' : (n ? '#8b97a8' : '#6b7688'),
                  },
                }, label + ' ' + (n || 0))
              }
              // 组里再选具体哪一件：类里有一套以上就出这一行（单套的组也要能「＋ 加一套」）
              const variantRow = (kind === 'figure' && figureOutfit)
                ? (function () {
                    const row = outfitGroups.map.get(figureOutfit) || []
                    const next = figureOutfit ? nextOutfitName(figureOutfit, row) : ''
                    const mini = (key, label, n, extra) => {
                      const active = extra ? figureNew === key : (figureVariant === key && !figureNew)
                      return h('button', {
                        key: key || 'variant-all',
                        type: 'button',
                        onClick: () => {
                          if (extra) { setFigureNew(key); setFigureVariant('') }
                          else { setFigureVariant(key); setFigureNew('') }
                          setSelected(null)
                          setDraft(null)
                        },
                        title: extra
                          ? '新建「' + key + '」这一套：拖图进来就有了（没传图就刷新，不会留空文件夹）'
                          : (key ? '只看「' + key + '」这一套' : '整组都看'),
                        style: {
                          padding: '2px 8px', borderRadius: '999px', cursor: 'pointer', fontFamily: 'inherit', fontSize: '11px',
                          background: active ? 'rgba(232,176,96,.12)' : 'transparent',
                          border: '1px ' + (extra ? 'dashed' : 'solid') + ' ' + (active ? 'rgba(232,176,96,.55)' : 'rgba(255,255,255,.14)'),
                          color: active ? '#e8c88f' : (extra ? '#8b97a8' : '#7c8798'),
                        },
                      }, label + (n === undefined || n === null ? '' : ' ' + n))
                    }
                    return h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '8px', paddingLeft: '2px' } },
                      h('span', { style: { fontSize: '11.5px', color: '#7c8798' } }, figureOutfit + ' 里有'),
                      mini('', '整组', countOfGroup(figureOutfit)),
                      // 表里有、库里还没图的（0 张）也列出来 —— 那是「拖图会落进这一套」，写明「还没图」免得当成已有
                      row.map((name, index) => {
                        const count = countOfOutfit(name)
                        return mini(name, '第' + (index + 1) + '套 · ' + name + (count ? '' : '（还没图）'), count || undefined)
                      }),
                      next && !row.includes(next) ? mini(next, '＋ 加一套 → ' + next, null, true) : null,
                    )
                  })()
                : null
              const kindNames = OUTFIT_KINDS.map(kind => kind.name)
              // 9 类之外还留着目录的（从别处拷进来的、老库遗留的）也要能点，不能因为不在清单里就藏起来
              const extraGroups = outfitGroups.groups.filter(name => name && !kindNames.includes(name))
              return h('div', null,
                h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '6px' } },
                  h('span', { style: { fontSize: '12px', color: '#8b97a8' } }, '服装套'),
                  chip(null, '全部套', rows.length, '不按套筛，所有套和默认套一起看'),
                  chip('', '默认套', countOfGroup(''), '只看没进套的图（直接放在 立绘/ 或 立绘/女/ 里的那些）'),
                  // 9 类是固定的：**0 张也显示**，用户才知道还能传哪几种衣服
                  OUTFIT_KINDS.map(kind => chip(kind.name, kind.name, countOfGroup(kind.name),
                    countOfGroup(kind.name)
                      ? '类里有几套，点开后在下面一行选；也可以「＋ 加一套」'
                      : '这一类还没有图 —— 点它，再把图拖进来就归到这一类')),
                  extraGroups.map(name => chip(name, name, countOfGroup(name), '不在固定 9 类里（库里已有），点它照样能看能传')),
                  h('button', {
                    type: 'button',
                    style: { ...btn(false), padding: '3px 9px', fontSize: '11.5px' },
                    onClick: () => setOutfitOpen(open => !open),
                    title: '每一类填一行「出现在哪些地点」，正文按地点自动换衣服',
                  }, outfitOpen ? '收起设置' : '设置「出现在哪」'),
                h('span', {
                  style: { marginLeft: 'auto', fontSize: '11.5px', color: '#8b97a8', display: 'flex', alignItems: 'center', gap: '5px' },
                },
                  '这一局强制穿',
                  h('select', {
                    value: forceOutfit,
                    onChange: event => {
                      const next = event.target.value
                      setForceOutfit(next)
                      outfitStatePut(gameId, { force: next })
                      announceOutfit(gameId)
                      setNotice(next ? '这一局固定穿「' + next + '」，改回自动之前都听它的' : '已改回按地点自动判断')
                    },
                    title: '剧情里换衣服、或者按地点判得不准时，用这个直接压过去',
                    style: { ...inputStyle, padding: '2px 6px', fontSize: '11.5px' },
                  },
                    h('option', { value: '' }, '自动'),
                    names.map(name => h('option', { key: name, value: name }, name)),
                  ),
                ),
                ),
                h('div', { style: { fontSize: '11px', color: '#5f6a79', marginBottom: '8px', paddingLeft: '2px', lineHeight: 1.7 } },
                  '这 9 类是固定的，不能新增。同一类里可以放好几套：第 1 套、第 2 套…（目录名 外出 / 外出02，'
                  + '点「＋ 加一套」插件替你起名）。具体穿哪一套由正文判断：同一次场合不换，下次出门换另一套。'),
                // 这一类里有一套以上时，第二行小芯片用来选具体哪套 / 再加一套
                variantRow,
              )
            })()
          : null,

        // 套表编辑：每行一套，写「出现在哪些地点」。认不出的地点会被忽略（沿用上一层），
        // 所以过渡地点（街、走廊、楼梯）故意不填 —— 这就是「放学到家路上还穿校服」的实现。
        kind === 'figure' && outfitOpen
          ? (function () {
              const table = (outfits && outfits.table) || {}
              const dirs = (outfits && outfits.dirs) || []
              const names = Array.from(new Set(Object.keys(table).concat(dirs)))
              /* 一行 = 一类，不是一套。外出 与 外出01 同属「外出」，写一次地点词两套都认 ——
               * 分开填只会让「在商场」永远只能穿 01，另一套永远轮不到。
               * 保存时把词写进这一类的**每一套**：文件里仍是「套名 → 地点词」的老格式，
               * 装回老版本也读得懂。 */
              const groupRows = (function () {
                const map = new Map()
                for (const name of names) {
                  const group = outfitGroupOf(name)
                  const row = map.get(group) || []
                  row.push(name)
                  map.set(group, row)
                }
                for (const row of map.values()) row.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
                return map
              })()
              const commit = (group, text) => {
                const words = String(text || '').split(/[,，、\s]+/).map(word => word.trim()).filter(Boolean)
                const members = groupRows.get(group) || [group]
                /* 基线取「最新那份」而不是渲染时那份：两行连着改（都是 onBlur 提交）时，
                 * 后一次整份替换会把前一次刚写的词冲掉 —— 那正是「填了却没留住」。
                 * ref 已在 saveOutfits 里立刻跟到最新，所以这里拿到的就是上一次的结果。 */
                const base = (outfitsRef.current && outfitsRef.current.table) || table
                const next = { ...base }
                // 固定 9 类清空时写**空数组**而不是删键：读表时会按「没有这个键」补预置地点词，
                // 删键等于清不掉（下一刷又回来），写空数组才是「我故意的，这一类不自动穿」。
                const fixed = OUTFIT_KINDS.some(kind => kind.name === group)
                for (const name of members) {
                  if (words.length) next[name] = words
                  else if (fixed) next[name] = []
                  else delete next[name]
                }
                // 乐观写回：下一次 blur 直接基于它，不等网络回来
                outfitsRef.current = { ...(outfitsRef.current || {}), table: next }
                const label = members.length > 1 ? group + '（' + members.join(' / ') + '）' : group
                void saveOutfits(next, words.length ? '「' + label + '」→ ' + words.join('、') : '「' + label + '」清空了地点')
              }
              return h('div', { style: { ...cardStyle, marginBottom: '10px', padding: '10px 12px' } },
                h('div', { style: { fontSize: '12px', color: '#c6d0de', marginBottom: '6px' } },
                  '每一类填一行「出现在哪些地点」，正文按这一层的地点自动切；都认不出就沿用上一次那套'),
                h('div', { style: { fontSize: '11.5px', color: '#6b7688', lineHeight: 1.7, marginBottom: '8px' } },
                  '9 类是固定的，每类已经预置了一份地点词，不合用就直接改，不用自己想填什么。'
                  + '行尾标「默认」的是插件预置的（不是你填的），改完这行标记就消失；标「不自动穿」的是你清空过。'
                  + '地点词用逗号或顿号隔开，填「学府、教室」，正文里地点是「第二皇家基础学府 · 三年级四班教室」就命中。'
                  + '「街」「走廊」「楼梯」这种路过的别填 —— 认不出反而对，衣服会跟着人走。',
                  h('br'),
                  '带 01 / 02 的是同一类的第几套（外出 / 外出02），这里只填一行就够：'
                  + '具体穿哪一套由正文判断，同一次场合不换、下次出门换一套。'),
                Array.from(groupRows.entries()).map(([group, members]) => {
                  const hasDir = members.some(name => dirs.includes(name))
                  const each = members.map(name => ({ name, words: Array.isArray(table[name]) ? table[name] : [] }))
                  /* 一行 = 一类，但词要**合并**组里每一套的，不是「取第一个非空」。
                   * 以前取第一个非空：用户填在「外出01」上的词，在「外出」这一行里一个字都看不见，
                   * 打开设置只会看到「街道、车站…」那种出厂词 —— 他说的「好像回到初始版本」就是它。 */
                  const words = []
                  for (const one of each) {
                    for (const word of one.words) if (!words.includes(word)) words.push(word)
                  }
                  const kindDef = OUTFIT_KINDS.find(kind => kind.name === group) || null
                  // 这一行显示的正好是出厂预置词 → 标「默认」，让他分得清哪些是自己填的、哪些是插件给的
                  const isPreset = Boolean(kindDef) && JSON.stringify(words) === JSON.stringify(kindDef.places)
                  const isBlank = words.length === 0
                  /* 只有**两套以上各自都填了、而且填得不一样**才提示。
                   * 「这一套有词、那一套没填」不算冲突（没填就是没有额外词），
                   * 以前那种情况也弹小字，结果每行下面都挂一句「居家01：空」，纯噪音。 */
                  const filled = each.filter(one => one.words.length)
                  const mixed = filled.length > 1 && new Set(filled.map(one => JSON.stringify(one.words))).size > 1
                  return h('div', {
                    key: group,
                    style: { marginBottom: mixed ? '9px' : '5px' },
                  },
                    h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
                      h('span', {
                        style: { fontSize: '12px', color: '#c6d0de', minWidth: '62px', whiteSpace: 'nowrap' },
                        title: hasDir ? '库里已经有这个文件夹' : '还没有图：先填表也行，图以后补',
                      }, group + (hasDir ? '' : ' ·') + (members.length > 1 ? ' ×' + members.length : '')),
                      h('input', {
                        type: 'text',
                        // defaultValue 不能跟 group 走 —— 改行名时 React 不会重置它，词就串到隔壁
                        key: group + '#' + members.join('|'),
                        defaultValue: words.join('、'),
                        placeholder: '出现在哪些地点，例如 学府、教室、操场',
                        style: { ...inputStyle, flex: 1, fontSize: '11.5px' },
                        onBlur: event => commit(group, event.target.value),
                        onKeyDown: event => { if (event.key === 'Enter') event.currentTarget.blur() },
                      }),
                      h('span', {
                        style: { fontSize: '11px', color: '#5f6a79', whiteSpace: 'nowrap', minWidth: '40px', textAlign: 'right' },
                        title: isBlank ? '这一类不按地点自动穿（剧情点名照样穿）' : (isPreset ? '这是插件预置的默认词，不是你填的' : ''),
                      }, isBlank ? '不自动穿' : (isPreset ? '默认' : '')),
                      h('button', {
                        type: 'button',
                        style: { ...btn(false), padding: '2px 8px', fontSize: '11px' },
                        // 清空过又想恢复 → 一键写回这一类出厂词（不是让他自己敲一遍）
                        title: !kindDef
                          ? '只删表里这一行，不动图片文件'
                          : (isBlank
                            ? '把这一类用回的出厂地点词（' + kindDef.places.join('、') + '）'
                            : '清空这一类的预置地点词：这一类就不按地点自动穿了（图还在，剧情点名照样穿）'),
                        onClick: () => { commit(group, isBlank && kindDef ? kindDef.places.join('、') : '') },
                      }, !kindDef ? '删' : (isBlank ? '用回默认' : '清空')),
                    ),
                    mixed
                      ? h('div', {
                          style: { fontSize: '11px', color: '#5f6a79', paddingLeft: '68px', lineHeight: 1.65 },
                        },
                          each.map(one => one.name + '：' + (one.words.length ? one.words.join('、') : '空')).join(' ｜ '),
                          h('span', { style: { color: '#4d5766' } }, '　（改这一行会写进该类每一套，统一成上面的写法）'),
                        )
                      : null,
                  )
                }),
                h('div', { style: { fontSize: '11px', color: '#5f6a79', marginTop: '6px', lineHeight: 1.7 } },
                  '上面 9 类是固定的（不能新增）：留空 = 这一类不再按地点自动穿，图还在、剧情点名照样能穿。'
                  + ' 「＋」是表里有这一类、库里还没建图的文件夹。要传图：点上面的类名 → 把文件拖进下方格子，'
                  + '或者点「打开这个目录」把文件夹拷进去。'),
              )
            })()
          : null,

        // 立绘 / 路人池的存放分档。只管「放哪儿」，跟「正文站谁、用哪张」无关。
        // 两者的档位一样（男 / 女 / 通用），但含义不同：立绘按角色名配，路人池只按性别抽。
        (kind === 'figure' || kind === 'pool')
          ? (function () {
              const rows = itemsOf(list, kind)
              const subs = kind === 'pool'
                ? ((state && state.poolSubs && state.poolSubs.length) ? state.poolSubs : ['男', '女', '通用'])
                : ((state && state.figureSubs && state.figureSubs.length) ? state.figureSubs : ['男', '女', '通用'])
              const tags = [{ key: '', label: '全部', n: rows.length }].concat(
                // 数这一档的图时要把档下所有套都算进去（sub 可能是「女/校服」）
                subs.map(sub => ({ key: sub, label: sub, n: rows.filter(item => { const value = item.sub || ''; return value === sub || value.startsWith(sub + '/') }).length })),
              )
              const orphan = rows.filter(item => !item.sub).length
              return h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '10px' } },
                h('span', { style: { fontSize: '12px', color: '#8b97a8' } }, kind === 'pool' ? '路人池分档' : '立绘分档'),
                tags.map(entry => {
                  const active = (figureSub || '') === entry.key
                  return h('button', {
                    key: entry.key || 'all',
                    type: 'button',
                    onClick: () => { setFigureSub(entry.key); setSelected(null); setDraft(null) },
                    style: {
                      padding: '3px 9px', borderRadius: '999px', cursor: 'pointer', fontFamily: 'inherit', fontSize: '11.5px',
                      background: active ? 'rgba(110,168,255,.16)' : 'transparent',
                      border: '1px solid ' + (active ? 'rgba(110,168,255,.55)' : 'rgba(255,255,255,.14)'),
                      color: active ? '#a9caff' : '#8b97a8',
                    },
                  }, entry.label + (entry.n ? ' ' + entry.n : ''))
                }),
                orphan
                  ? h('span', { style: { fontSize: '11px', color: '#6b7688' } },
                      '（另有 ' + orphan + ' 张直接放在 ' + (kind === 'pool' ? '路人/' : '立绘/') + ' 根目录，算未分类）')
                  : null,
                // 停在「男 / 女 / 通用」还看见未分类的图 → 直接给一个一键搬过来的口子。
                // 之前传的图全在根目录，一张张点开挪太费事。
                orphan && figureSubPath
                  ? h('button', {
                      type: 'button',
                      style: { ...btn(false, busy === 'move'), padding: '3px 9px', fontSize: '11.5px', whiteSpace: 'nowrap' },
                      disabled: busy === 'move',
                      title: '把根目录这 ' + orphan + ' 张挪进「' + (figureSubPath || '未分类') + '」（只是换位置，不影响正文用哪张）',
                      onClick: () => moveSub(rows.filter(item => !item.sub).map(item => item.rel), figureSubPath),
                    }, busy === 'move' ? '挪动中…' : '把未分类的 ' + orphan + ' 张移到这里')
                  : null,
                h('button', {
                  type: 'button',
                  style: { marginLeft: 'auto', ...btn(false), padding: '3px 9px', fontSize: '11.5px' },
                  onClick: () => openFolder({ kind }),
                  title: figureSubPath
                    ? '打开 ' + (KIND_LABEL[kind] || kind) + '/' + figureSubPath
                    : '打开 ' + (KIND_LABEL[kind] || kind) + ' 目录（三个子档都在里面）',
                }, '打开这个目录'),
              )
            })()
          : null,

        // 路人标签（2.56.0）：规则说明 + 这张卡的默认题材 / 地域（卡默认设定）
        kind === 'pool'
          ? h('div', { style: { ...cardStyle, marginBottom: '10px', padding: '9px 12px' } },
              h('div', { style: { fontSize: '12px', color: '#c6d0de', lineHeight: 1.6 } }, '路人挑脸按标签匹配（2.56.0）'),
              h('div', { style: { fontSize: '11.5px', color: '#6b7688', marginTop: '3px', lineHeight: 1.7 } },
                '年龄锁死：描写写了老人，就不会给标着青年 / 学生的图（没标年龄的图算「未定」，先找标对的，一张都没有才用它）。'
                + '题材 / 地域 / 种族明确对不上直接排除（非人种族只在奇幻 / 科幻 / 游戏世界出场）；身份只加分；没标的当通用。'
                + '标签默认从文件名自动拆：新规范 题材_地域_种族_身份_年龄_编号（游戏世界_一区_人类_黑客_青年_01.webp；'
                + '现代_学校_人类_学生_青年_01.webp；地域留空写双下划线 现代__人类_主妇_中年_01.webp），'
                + '老的 人类学生01.webp 也认（顺序随意）；选一张图可以在右边手改标签。'
                + '下面是按题材 · 地域分段、卡片第一行是身份、第二行是年龄 · 种族 · 编号。'
                + '同一局同一个人第一次给了哪张就记住，换层 / 翻页不换脸。'),
              scope !== 'shared'
                ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '8px' } },
                    h('span', { style: { fontSize: '11.5px', color: '#8b97a8' } }, '这张卡的默认设定'),
                    h('select', {
                      style: { ...selectStyle, padding: '2px 6px', fontSize: '11.5px', maxWidth: '150px' },
                      value: lookCard.world || '',
                      title: '正文 / 地点认不出这一层在什么世界时，按这里算；不填 = 不参与冲突',
                      onChange: (event) => saveLookCard({ world: event.target.value }),
                    },
                      h('option', { value: '' }, '题材：未定'),
                      ((state && state.lookWorlds) || []).map(word => h('option', { key: word, value: word }, word)),
                    ),
                    h('select', {
                      style: { ...selectStyle, padding: '2px 6px', fontSize: '11.5px', maxWidth: '150px' },
                      value: lookCard.region || '',
                      title: '正文 / 地点认不出地域时，按这里算；不填 = 不参与冲突',
                      onChange: (event) => saveLookCard({ region: event.target.value }),
                    },
                      h('option', { value: '' }, '地域：未定'),
                      ((state && state.lookRegions) || []).map(word => h('option', { key: word, value: word }, word)),
                    ),
                    h('span', { style: { fontSize: '11px', color: '#6b7688' } }, '「通用 _shared」里的图所有卡共享，没有卡默认设定'),
                  )
                : h('div', { style: { fontSize: '11px', color: '#6b7688', marginTop: '6px' } },
                    '现在看的是「通用 _shared」：没有卡默认设定；每张图的标签选中后可以在右边手改。'),
            )
          : null,

        error
          ? h('div', { style: { color: '#f0a0a0', fontSize: '11.5px', marginBottom: '8px', lineHeight: 1.6 } }, error)
          : null,

        notice
          ? h('div', {
              style: { color: '#8fd694', fontSize: '11.5px', marginBottom: '8px', lineHeight: 1.6, cursor: 'pointer' },
              onClick: () => setNotice(''),
              title: '点一下收起',
            }, notice)
          : null,

        // 网格 + 详情
        h('div', { style: { display: 'flex', gap: '12px', alignItems: 'flex-start' } },
          h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
            // 立绘多了以后先给一行「现在在看什么」：多少张、几个人、按人还是平铺、找谁
            kind === 'figure' && (list_ || []).length
              ? h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '8px' } },
                  h('span', { style: { fontSize: '11.5px', color: '#8b97a8' } },
                    '立绘 ' + list_.length + ' 张'
                    + (figureQuery
                      ? ' · 名字里带这几个字的有 ' + listShown.length + ' 张'
                      : ' · ' + (figureGroups || []).filter(group => group.name !== '未匹配').length + ' 个角色')),
                  h('button', {
                    type: 'button',
                    onClick: () => setFigureView('group'),
                    title: '同一个人几张表情、几套衣服排在一块儿 —— 找人、看哪套衣服缺图都最快',
                    style: {
                      padding: '2px 9px', borderRadius: '999px', cursor: 'pointer', fontFamily: 'inherit', fontSize: '11px',
                      background: figureView === 'group' ? 'rgba(110,168,255,.16)' : 'transparent',
                      border: '1px solid ' + (figureView === 'group' ? 'rgba(110,168,255,.55)' : 'rgba(255,255,255,.14)'),
                      color: figureView === 'group' ? '#a9caff' : '#8b97a8',
                    },
                  }, '按人分组'),
                  h('button', {
                    type: 'button',
                    onClick: () => setFigureView('flat'),
                    title: '所有人的图铺成一片，只按档位 / 服装套排 —— 想一眼看全库里有多少张时用这个',
                    style: {
                      padding: '2px 9px', borderRadius: '999px', cursor: 'pointer', fontFamily: 'inherit', fontSize: '11px',
                      background: figureView === 'flat' ? 'rgba(110,168,255,.16)' : 'transparent',
                      border: '1px solid ' + (figureView === 'flat' ? 'rgba(110,168,255,.55)' : 'rgba(255,255,255,.14)'),
                      color: figureView === 'flat' ? '#a9caff' : '#8b97a8',
                    },
                  }, '平铺'),
                  h('input', {
                    style: { ...inputStyle, width: '160px', padding: '2px 8px', fontSize: '11.5px', marginLeft: 'auto' },
                    placeholder: '按角色名找…',
                    value: figureFind,
                    onChange: event => setFigureFind(event.target.value),
                  }),
                )
              : null,

            listShown.length
              ? (kind === 'figure' && figureView === 'group'
                  // 分组：组头报「多少人、几张、占了哪几套」，组内还是同一套小卡片
                  ? h('div', null,
                      figureGroups.map(group => h('div', {
                        key: group.name,
                        style: { marginBottom: '14px' },
                      },
                        h('div', {
                          style: { display: 'flex', alignItems: 'baseline', gap: '8px', padding: '0 2px 5px', flexWrap: 'wrap' },
                        },
                          h('span', {
                            style: {
                              fontSize: '12.5px', fontWeight: 600,
                              color: group.name === '未匹配' ? '#f0b968' : '#dfe4ec',
                              cursor: group.name === '未匹配' ? 'default' : 'pointer',
                            },
                            title: group.name === '未匹配'
                              ? '这些文件名不是「角色_情绪」，认不出是谁 —— 体检里会列出来'
                              : '点一下：只看这个人的图',
                            onClick: group.name === '未匹配' ? undefined : () => setFigureFind(group.name),
                          }, group.name),
                          h('span', { style: { fontSize: '11px', color: '#6b7688' } }, group.items.length + ' 张'),
                          group.outfits.length
                            ? h('span', { style: { fontSize: '11px', color: '#8b97a8' } },
                                group.outfits.map(name => name || '默认套').join(' / '))
                            : null,
                        ),
                        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(96px, 1fr))', gap: '8px' } },
                          group.items.map(item => assetCard(item, { inGroup: true }))),
                      )),
                    )
                  : kind === 'pool' && poolGroups
                    ? h('div', null,
                        poolGroups.map(group => h('div', {
                          key: group.key,
                          style: { marginBottom: '14px' },
                        },
                          h('div', {
                            style: { display: 'flex', alignItems: 'baseline', gap: '8px', padding: '0 2px 5px', flexWrap: 'wrap' },
                          },
                            h('span', {
                              style: {
                                fontSize: '12.5px', fontWeight: 600,
                                color: group.key === '旧命名' ? '#9fb0c8' : '#dfe4ec',
                              },
                            }, group.key),
                            h('span', { style: { fontSize: '11px', color: '#6b7688' } }, group.items.length + ' 张'),
                            group.kinds && group.kinds.length
                              ? h('span', { style: { fontSize: '11px', color: '#7f93ad' } },
                                  group.kinds.map(row => row.kind + ' ' + row.n).join(' / '))
                              : null,
                            group.key === '旧命名'
                              ? h('span', { style: { fontSize: '11px', color: '#5f6a79' } }, '老命名，标题照旧显示文件名')
                              : null,
                          ),
                          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(96px, 1fr))', gap: '8px' } },
                            group.items.map(item => assetCard(item))),
                        )))
                    : h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(96px, 1fr))', gap: '8px' } },
                      listShown.map(item => assetCard(item))))
              : (list_ && list_.length
                  // 有图、但被搜索词筛空了：给一条能撤掉筛选的路，别让人以为图没了
                  ? h('div', { style: { color: '#6b7688', fontSize: '12px', padding: '14px 0', lineHeight: 1.8 } },
                      '没有名字里带「' + figureFind.trim() + '」的立绘。',
                      h('span', {
                        style: { color: '#8b97a8', cursor: 'pointer', marginLeft: '6px', textDecoration: 'underline' },
                        onClick: () => setFigureFind(''),
                      }, '清除筛选'))
                  : list && list.missing
                    ? h('div', { style: { color: '#8b97a8', fontSize: '12px', padding: '18px 0', lineHeight: 1.9 } },
                        '还没认出这是哪张卡，所以「本卡」的目录还开不了。',
                        h('br'),
                        '在最上面「本卡」那一行选一张卡就行；或者先在对话里翻一页，我再自动认一次。')
                    : h('div', { style: { color: '#6b7688', fontSize: '12px', padding: '18px 0', lineHeight: 1.8 } },
                      '这一类还是空的。上面拖文件进来就行 —— 放进库里立刻生效，正文不用刷新。',
                      // 固定 9 类里 0 张的那种：说清「拖进来会落到哪个目录」，不用他猜
                      kind === 'figure' && figureOutfit && figureSubPath
                        ? h('span', null,
                            h('br'),
                            '现在拖进来会放进 ',
                            h('span', { style: { color: '#9fb0c8' } }, '立绘/' + figureSubPath),
                            '（目录没有就自动建）。选择「＋ 加一套」后也是这样。')
                        : null,
                      h('br'),
                      '也可以直接丢进 ',
                      h('span', { style: { color: '#9fb0c8' } }, 'assets/library/' + (scope === 'shared' ? '_shared' : (state && state.card ? state.card.key : '<卡名>')) + '/' + (KINDS_DIR[kind] || kind)),
                      ' 目录。')),

            // 体检
            // 贴在面板底部：内容变多时它不动，展开的问题列表往下长。
            // bottom:0 + 负的下外边距，是为了抵掉滚动区那 16px 下内边距，
            // 不然滚到底会看见条下面漏一条缝
            doctor
              ? h('div', { style: { position: 'sticky', bottom: 0, marginTop: '12px', marginBottom: '-16px', background: '#161a22', paddingTop: '6px', paddingBottom: '10px', borderTop: '1px solid rgba(255,255,255,.08)' } },
                  h('div', {
                    onClick: () => setDoctorOpen(!doctorOpen),
                    style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' },
                  },
                    h('span', { style: { fontSize: '12.5px', color: '#e2e8f2' } }, '体检'),
                    h('span', {
                      style: {
                        fontSize: '11px', padding: '1px 7px', borderRadius: '999px',
                        background: doctor.issues.length ? 'rgba(239,159,39,.16)' : 'rgba(74,222,128,.14)',
                        border: '1px solid ' + (doctor.issues.length ? 'rgba(239,159,39,.5)' : 'rgba(74,222,128,.45)'),
                        color: doctor.issues.length ? '#f0b968' : '#8fd694',
                      },
                    }, doctor.issues.length ? doctor.issues.length + ' 个问题' : '没有明显问题'),
                    h('span', { style: { marginLeft: 'auto', fontSize: '11.5px', color: '#7c8798' } }, doctorOpen ? '收起 ▲' : '展开 ▼'),
                  ),
                  doctorOpen
                    ? h('div', { style: { marginTop: '8px' } },
                        doctor.issues.length
                          ? doctor.issues.slice(0, 40).map((issue, index) => h('div', {
                              key: issue.code + index,
                              style: { display: 'flex', alignItems: 'center', gap: '8px', padding: '4px 0', fontSize: '11.5px', color: '#b9c5d6' },
                            },
                              h('span', {
                                style: {
                                  width: '4px', height: '4px', borderRadius: '50%', flex: '0 0 auto',
                                  background: issue.level === 'warn' ? '#ef9f27' : '#6b7688',
                                },
                              }),
                              h('span', { style: { flex: '1 1 auto', lineHeight: 1.6 } }, issue.text),
                              issue.actions && issue.actions.includes('bind')
                                ? h('button', {
                                    type: 'button',
                                    style: { ...btn(false, false), padding: '2px 8px', fontSize: '11px' },
                                    onClick: () => {
                                      const hit = list_.find(row => row.rel === issue.rel)
                                      if (hit) {
                                        setSelected(hit)
                                        setDraft({ character: issue.suspect || '', mood: '默认' })
                                      }
                                    },
                                  }, '绑人')
                                : null,
                            ))
                          : h('div', { style: { fontSize: '11.5px', color: '#8fd694', padding: '4px 0' } }, '立绘、背景、尺寸都看不出问题。'),
                      )
                    : null,
                )
              : null,

            // 待归档
            inbox && inbox.items && inbox.items.length
              ? h('div', { style: { marginTop: '12px', ...cardStyle, padding: '10px 12px', borderColor: 'rgba(239,159,39,.35)' } },
                  h('div', { style: { fontSize: '12px', color: '#efb765' } }, '待归档 ' + inbox.items.length + ' 张 · 来自生图插件'),
                  h('div', { style: { fontSize: '11px', color: '#6b7688', marginTop: '2px' } }, '放在 _inbox 里的图。设成 CG 会按轮绑定，设成立绘/背景会按文件名归档。'),
                  inbox.items.slice(0, 8).map(item => {
                    const turn = item.sidecar && Number(item.sidecar.turn) || 0
                    return h('div', { key: item.name, style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px' } },
                      h('img', {
                        src: (uiNow() && uiNow().assetUrl) ? uiNow().assetUrl('library/_inbox/' + item.name) : '',
                        alt: item.name,
                        style: { width: '34px', height: '34px', objectFit: 'cover', borderRadius: '5px', background: '#1d2735', flex: '0 0 auto' },
                      }),
                      h('span', { style: { flex: '1 1 auto', minWidth: 0, fontSize: '11.5px', color: '#c6d0de', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.name),
                      h('button', {
                        type: 'button',
                        style: { ...btn(false, busy === 'adopt'), padding: '3px 9px', fontSize: '11px', whiteSpace: 'nowrap' },
                        disabled: busy === 'adopt',
                        onClick: () => adoptOne(item.name, 'cg', { turn: turn || (props && props.turn) || 0, caption: item.sidecar && item.sidecar.caption || '' }),
                      }, turn ? '设为第 ' + turn + ' 轮 CG' : '设为 CG'),
                      h('button', {
                        type: 'button',
                        style: { ...btn(false, busy === 'adopt'), padding: '3px 9px', fontSize: '11px' },
                        disabled: busy === 'adopt',
                        onClick: () => adoptOne(item.name, 'scene', { place: '未命名', moment: '' }),
                      }, '当背景'),
                    )
                  }),
                )
              : null,
          ),

          // 详情
          //
          // 这块以前跟网格并排、蹲在整页最上面：图一多，滚到第 5 屏点一张想改名，
          // 得先滚回顶部去填，填完再滚下来找下一张 —— 来回拉。现在让它「粘」在
          // 滚动区顶部（sticky）：点哪张，改哪张的东西就在右上角，不用挪。
          // 高度必须封顶：面板最高 880，减掉标题栏 / 页签 ≈ 116，滚动区可视高度不超过 764；
          // 不封顶的话 sticky 块比可视区还高，底部会被容器裁掉、怎么滚都看不见。
          selected
            ? h('div', {
                ref: detailRef,
                style: {
                  width: '252px', flex: '0 0 252px',
                  alignSelf: 'flex-start',
                  position: 'sticky', top: '0px',
                  maxHeight: 'min(calc(100vh - 200px), 764px)',
                  overflowY: 'auto',
                  background: '#141a22', border: '1px solid rgba(255,255,255,.10)',
                  borderRadius: '10px', padding: '10px', boxSizing: 'border-box',
                },
              },
                // 粘住之后它会一直跟着，得留一个「看完了」的出口
                h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '6px' } },
                  h('span', { style: { fontSize: '11px', color: '#6b7688' } }, '改这一张'),
                  // 这块内容比可视区高，本身可以上下滚 —— 不说一句，会以为「保存」丢了
                  h('span', { style: { fontSize: '10px', color: '#4d5766' }, title: '内容多的时候这块自己带滚动条，鼠标滚轮停在这里面就往下走' }, '⇅ 可上下滚'),
                  h('button', {
                    type: 'button',
                    title: '收起这一块（只是关掉面板，不改任何文件）',
                    onClick: () => setSelected(null),
                    style: {
                      marginLeft: 'auto', padding: '0 6px', borderRadius: '6px',
                      cursor: 'pointer', fontFamily: 'inherit', fontSize: '11px', lineHeight: '18px',
                      background: 'transparent', border: '1px solid rgba(255,255,255,.14)', color: '#8b97a8',
                    },
                  }, '收起 ✕'),
                ),
                h('div', {
                  style: {
                    borderRadius: '7px', overflow: 'hidden', marginBottom: '8px', position: 'relative',
                    cursor: isAudioKind(selected.kind) ? 'pointer' : 'zoom-in',
                  },
                  title: isAudioKind(selected.kind) ? '点一下试听' : '点一下放大看',
                  onClick: () => {
                    try {
                      if (isAudioKind(selected.kind)) Preview.toggle(selected.url, uiNow().assetUrl(selected.url))
                      else setZoom(selected.rel)
                    } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:3085）：', __err) }
                  },
                },
                  h(Thumb, { rel: selected.url, name: selected.name, kind: selected.kind, boxHeight: 136 }),
                ),
                // 音频：明说一句能听，不然那个 ♪ 只是个图
                isAudioKind(selected.kind)
                  ? h('button', {
                      type: 'button',
                      style: { ...btn(false, false), width: '100%', padding: '5px 8px', fontSize: '11.5px', marginBottom: '6px' },
                      onClick: () => { try { Preview.toggle(selected.url, uiNow().assetUrl(selected.url)) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:3095）：', __err) } },
                    }, previewRel === selected.url ? '■ 停止试听' : '▶ 试听这首')
                  : null,
                h('div', { style: { fontSize: '11.5px', color: '#e2e8f2', wordBreak: 'break-all' } }, selected.name),
                h('div', { style: { fontSize: '11px', color: '#7c8798', marginTop: '2px' } },
                  (selected.width ? selected.width + ' × ' + selected.height + ' · ' : '') + formatBytes(selected.size)),
                // 图上直接给个入口：小缩略图看不清脸，改名 / 换档之前总得先看清
                !isAudioKind(selected.kind)
                  ? h('button', {
                      type: 'button',
                      style: { ...btn(false, false), width: '100%', padding: '4px 8px', fontSize: '11.5px', marginTop: '6px' },
                      onClick: () => setZoom(selected.rel),
                    }, '放大看这一张')
                  : null,
                // 2.56.5：背景详情里直接给「配给这一层」—— 不用往上面找按钮；别名自动填好，不用手写
                selected.kind === 'scene' && sceneNow && sceneWords.length
                  ? (function () {
                      const words = sceneWords.join(' / ')
                      const alias = selected.bind && Array.isArray(selected.bind.alias)
                        ? selected.bind.alias.map(String).filter(Boolean) : []
                      const allBound = sceneWords.every(word => alias.includes(word))
                      return h('div', {
                        style: {
                          marginTop: '8px', padding: '7px 8px', borderRadius: '8px',
                          background: 'rgba(110,168,255,.08)', border: '1px solid rgba(110,168,255,.28)',
                        },
                      },
                        h('button', {
                          type: 'button',
                          style: { ...btn(true, busy === 'bind' || allBound), width: '100%', padding: '5px 8px', fontSize: '11.5px' },
                          disabled: busy === 'bind' || allBound,
                          title: allBound
                            ? '这张已经配给这一层了：' + alias.join(' / ')
                            : '不重命名：自动把「' + words + '」填成这张图的别名，这一层就命中它',
                          onClick: () => { void bindSceneHere(selected) },
                        }, busy === 'bind' ? '保存中…' : allBound ? '已配给这一层 ✓' : '配给这一层（自动填别名）'),
                        h('div', { style: { fontSize: '10.5px', color: '#8b97a8', marginTop: '4px', lineHeight: 1.6 } },
                          '这一层在找：' + words + '　·　图名不动'),
                        alias.length
                          ? h('div', { style: { fontSize: '10.5px', color: '#7f93ad', marginTop: '3px', lineHeight: 1.6, wordBreak: 'break-all' } },
                              '已配别名：' + alias.join(' / '))
                          : null,
                      )
                    })()
                  : null,
                // 听着不对就是名字的问题 —— 明说这一句，不然只会觉得「放错了」
                isAudioKind(selected.kind)
                  ? h('div', { style: { fontSize: '10.5px', color: '#6b7688', marginTop: '5px', lineHeight: 1.6 } },
                      '听一遍就知道对不对。不对就改名字：主题_小艾、主题_小艾_成人、成人1 … 文件名决定它什么时候响。')
                  : null,

                // 单张换档：分档只决定「放哪个目录」，不改文件名，
                // 所以跟下面的「保存」（真的重命名文件）不是一回事，分开摆。
                (selected.kind === 'figure' || selected.kind === 'pool')
                  ? h('div', null,
                      h('div', { style: { fontSize: '11.5px', color: '#8b97a8', marginTop: '10px' } }, '存放档位'),
                      h('div', { style: { display: 'flex', gap: '5px', flexWrap: 'wrap', marginTop: '5px' } },
                        [{ key: '', label: '未分类' }]
                          .concat(((state && state.figureSubs && state.figureSubs.length) ? state.figureSubs : ['男', '女', '通用'])
                            .map(sub => ({ key: sub, label: sub })))
                          .map(entry => {
                            // 换档时**保留它现在所在的套** —— 否则从 女/校服 点一下「男」
                            // 就变成 男/（套丢了，图移到默认套里去了，看着像衣服没了）。
                            const outfitNow = selected.outfit || ''
                            const target = entry.key ? (outfitNow ? entry.key + '/' + outfitNow : entry.key) : outfitNow
                            const active = (selected.sub || '') === target
                            return h('button', {
                              key: entry.key || 'none',
                              type: 'button',
                              disabled: busy === 'move' || active,
                              title: active ? '现在就在这一档' : '挪到「' + (target || '未分类') + '」（只是换位置，不改文件名）',
                              onClick: () => moveSub([selected.rel], target),
                              style: {
                                padding: '3px 8px', borderRadius: '999px', fontSize: '11px',
                                fontFamily: 'inherit', cursor: active ? 'default' : 'pointer',
                                background: active ? 'rgba(110,168,255,.16)' : 'transparent',
                                border: '1px solid ' + (active ? 'rgba(110,168,255,.55)' : 'rgba(255,255,255,.14)'),
                                color: active ? '#a9caff' : '#8b97a8',
                              },
                            }, entry.label)
                          }),
                      ),
                      h('div', { style: { fontSize: '11px', color: '#6b7688', marginTop: '4px', lineHeight: 1.6 } },
                        selected.kind === 'pool'
                          ? '只决定放哪个目录；路人从这三档里按性别取候选，再按标签（年龄 / 题材 / 地域 / 种族 / 身份）挑，文件名也参与标签自动识别。'
                          : '只换目录，不改文件名。'),
                      // 换套：档位管抽屉，套管「这一层穿哪套」。两个维度分开摆，
                      // 换档时保留套、换套时保留档，谁也不吃掉谁。
                      selected.kind === 'figure'
                        ? (function () {
                            const outfitNames = Array.from(new Set(
                              Object.keys((outfits && outfits.table) || {}).concat((outfits && outfits.dirs) || []),
                            ))
                            if (!outfitNames.length) return null
                            const top = (selected.sub || '').split('/')[0]
                            const isTop = ['男', '女', '通用'].includes(top)
                            return h('div', null,
                              h('div', { style: { fontSize: '11.5px', color: '#8b97a8', marginTop: '8px' } }, '放进哪一套'),
                              h('div', { style: { display: 'flex', gap: '5px', flexWrap: 'wrap', marginTop: '5px' } },
                                [{ key: '', label: '默认套' }].concat(outfitNames.map(name => ({ key: name, label: name })))
                                  .map(entry => {
                                    const target = entry.key ? (isTop ? top + '/' + entry.key : entry.key) : (isTop ? top : '')
                                    const active = (selected.outfit || '') === entry.key
                                    return h('button', {
                                      key: entry.key || 'plain',
                                      type: 'button',
                                      disabled: busy === 'move' || active,
                                      title: active ? '现在就在这一套' : '挪进「' + (target || '默认套') + '」（只是换位置，不改文件名）',
                                      onClick: () => moveSub([selected.rel], target),
                                      style: {
                                        padding: '3px 8px', borderRadius: '999px', fontSize: '11px',
                                        fontFamily: 'inherit', cursor: active ? 'default' : 'pointer',
                                        background: active ? 'rgba(232,176,96,.16)' : 'transparent',
                                        border: '1px solid ' + (active ? 'rgba(232,176,96,.55)' : 'rgba(255,255,255,.14)'),
                                        color: active ? '#f0c674' : '#8b97a8',
                                      },
                                    }, entry.label)
                                  }),
                              ),
                            )
                          })()
                        : null,
                    )
                  : null,

                // 路人池：文件名既用来展示，也自动拆成标签（2.56.0 起参与挑脸）
                draft && kind === 'pool'
                  ? h('div', null,
                      h('div', { style: { fontSize: '11.5px', color: '#8b97a8', marginTop: '10px' } }, '文件名（也自动拆标签）'),
                      h('input', {
                        style: { ...inputStyle, width: '100%', boxSizing: 'border-box', marginTop: '3px' },
                        value: draft.name || '',
                        placeholder: '比如 卫兵01',
                        onChange: (event) => setDraft({ ...draft, name: event.target.value }),
                      }),
                      h('div', { style: { fontSize: '11px', color: '#6b7688', marginTop: '5px', wordBreak: 'break-all' } },
                        '存成：' + (draft.name || '（原名）') + (/\.[^.]+$/.exec(selected.name) || [''])[0]),
                    )
                  : null,

                // 2.56.0：路人标签手动覆盖（不改文件名）。留空保存 = 删掉覆盖、回到自动识别
                selected && selected.kind === 'pool'
                  ? h('div', null,
                      h('div', { style: { fontSize: '11.5px', color: '#8b97a8', marginTop: '10px' } }, '路人标签'),
                      h('input', {
                        style: { ...inputStyle, width: '100%', boxSizing: 'border-box', marginTop: '3px' },
                        value: lookDraft,
                        placeholder: '如：小贩, 老年, 人类, 现实, 印度（留空 = 按文件名自动识别）',
                        onChange: (event) => setLookDraft(event.target.value),
                      }),
                      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '6px', flexWrap: 'wrap' } },
                        h('button', {
                          type: 'button',
                          style: { ...btn(true, lookBusy), padding: '3px 10px', fontSize: '11.5px' },
                          disabled: lookBusy,
                          title: '存进 data/vn-look.json，覆盖从文件名自动拆的标签（不改文件名）',
                          onClick: saveLookTag,
                        }, lookBusy ? '保存中…' : '保存标签'),
                        h('span', { style: { fontSize: '11px', color: '#6b7688', lineHeight: '1.6', flex: '1 1 170px' } },
                          selected.lookManual
                            ? '现在用的是手动标签；清空再保存 = 回到文件名自动识别。'
                            : '现在是文件名自动识别：' + ((selected.lookTags || []).join(' · ') || '没认出类别（通用）'),
                        ),
                      ),
                    )
                  : null,

                draft && kind === 'figure'
                  ? h('div', null,
                      h('div', { style: { fontSize: '11.5px', color: '#8b97a8', marginTop: '10px' } }, '角色'),
                      h('input', {
                        style: { ...inputStyle, width: '100%', boxSizing: 'border-box', marginTop: '3px' },
                        value: draft.character || '',
                        placeholder: '角色名，和卡里/变量里一致',
                        onChange: (event) => setDraft({ ...draft, character: event.target.value }),
                      }),
                      h('div', { style: { fontSize: '11.5px', color: '#8b97a8', marginTop: '8px' } }, '表情'),
                      h('select', {
                        style: { ...selectStyle, width: '100%', boxSizing: 'border-box', marginTop: '3px' },
                        value: draft.mood || '默认',
                        onChange: (event) => setDraft({ ...draft, mood: event.target.value }),
                      },
                        (function () {
                          const all = (state && state.moods) || []
                          const fallback = all.filter(mood => mood.kind === 'fallback')
                          const groups = all.filter(mood => mood.kind === 'group')
                          const emotions = all.filter(mood => mood.kind === 'emotion')
                          const known = new Set(all.map(mood => mood.key))
                          const extra = draft.mood && !known.has(draft.mood)
                            ? [h('option', { key: 'extra', value: draft.mood }, draft.mood + '（不在清单里）')]
                            : []
                          return [
                            ...extra,
                            ...fallback.map(mood => h('option', { key: mood.key, value: mood.key }, mood.label)),
                            h('optgroup', { key: 'groups', label: '整个表情组 —— 一张图顶这一类的所有情绪' },
                              groups.map(mood => h('option', { key: mood.key, value: mood.key }, mood.label + '（组）'))),
                            h('optgroup', { key: 'emotions', label: '细分情绪 —— 只有这一种情绪才换这张' },
                              emotions.map(mood => h('option', { key: mood.key, value: mood.key },
                                mood.label + (mood.hint ? ' · ' + mood.hint + '组' : '')))),
                          ]
                        })(),
                      ),
                      // 保存 = 真的重命名文件，所以先把新文件名摆出来，不用猜
                      h('div', { style: { fontSize: '11px', color: '#6b7688', marginTop: '5px', wordBreak: 'break-all' } },
                        '存成：' + (draft.character || '角色') + (draft.mood && draft.mood !== '默认' ? '_' + draft.mood : '') + (/\.\w+$/.exec(selected.name) || [''])[0]),
                    )
                  : null,

                draft && kind === 'scene'
                  ? h('div', null,
                      h('div', { style: { fontSize: '11.5px', color: '#8b97a8', marginTop: '10px' } }, '地点'),
                      h('input', {
                        style: { ...inputStyle, width: '100%', boxSizing: 'border-box', marginTop: '3px' },
                        value: draft.place || '',
                        placeholder: '和变量 位置.地点 一致',
                        onChange: (event) => setDraft({ ...draft, place: event.target.value }),
                      }),
                      h('div', { style: { fontSize: '11.5px', color: '#8b97a8', marginTop: '8px' } }, '时段（可不填）'),
                      h('select', {
                        style: { ...selectStyle, width: '100%', boxSizing: 'border-box', marginTop: '3px' },
                        value: draft.moment || '',
                        onChange: (event) => setDraft({ ...draft, moment: event.target.value }),
                      },
                        [''].concat(state && state.moments ? state.moments : []).map(key => h('option', { key: key || 'any', value: key }, key || '不区分时段（兜底）')),
                      ),
                      // 2.56.4：别名（图名不动）—— 卡里的叫法和图名不一样时，让这张图也顶那些叫法
                      h('div', { style: { fontSize: '11.5px', color: '#8b97a8', marginTop: '10px' } }, '别名（可不填；它还能顶哪些地点 / 场景 / 具体位置）'),
                      h('input', {
                        style: { ...inputStyle, width: '100%', boxSizing: 'border-box', marginTop: '3px' },
                        value: (Array.isArray(draft.alias) ? draft.alias : []).join('，'),
                        placeholder: '多个用逗号隔开，如：张家，张家客厅',
                        onChange: (event) => setDraft({
                          ...draft,
                          alias: String(event.target.value || '').split(/[,，、;；\n]+/).map(word => word.trim()).filter(Boolean),
                        }),
                      }),
                      h('div', { style: { fontSize: '11px', color: '#6b7688', marginTop: '4px', lineHeight: 1.6 } },
                        '别名写进素材清单，不改文件名。变量里的地名包含这个词就命中（越长的词越优先）；正文的「具体位置」也能对。'),
                    )
                  : null,

                // 三类音频的编辑项各不相同：
                //   BGM    地点 + 情绪组，都能留空（留空 = 兜底）
                //   环境音  只有地点，必填 —— 环境音就是「这个地方的声音」，不写地点它没有意义
                //   音效    只有情绪组，必填；选「默认」= 任何情绪都用它
                draft && isAudioKind(kind)
                  ? h('div', null,
                      (kind === 'bgm' || kind === 'env')
                        ? h('div', null,
                            h('div', { style: { fontSize: '11.5px', color: '#8b97a8', marginTop: '10px' } },
                              kind === 'env' ? '地点（必填）' : '地点（可不填）'),
                            h('input', {
                              style: { ...inputStyle, width: '100%', boxSizing: 'border-box', marginTop: '3px' },
                              value: draft.place || '',
                              placeholder: kind === 'env'
                                ? '和变量 位置.地点 一致，比如 酒馆'
                                : '和变量 位置.地点 一致；留空 = 哪都能用',
                              onChange: (event) => setDraft({ ...draft, place: event.target.value }),
                            }),
                          )
                        : null,
                      (kind === 'bgm' || kind === 'sfx')
                        ? h('div', null,
                            h('div', { style: { fontSize: '11.5px', color: '#8b97a8', marginTop: '8px' } },
                              kind === 'sfx' ? '情绪组（不选 = 默认，任何情绪都用它）' : '情绪组（可不填）'),
                            h('select', {
                              style: { ...selectStyle, width: '100%', boxSizing: 'border-box', marginTop: '3px' },
                              value: draft.mood || '',
                              onChange: (event) => setDraft({ ...draft, mood: event.target.value }),
                            },
                              h('option', { value: '' }, kind === 'sfx'
                                ? '默认（任何情绪都用它）'
                                : '不挑情绪（这个地点一直用它）'),
                              BGM_GROUPS.map(key => h('option', { key, value: key }, BGM_GROUP_LABEL[key] + '（' + key + '）')),
                            ),
                          )
                        : null,
                      h('div', { style: { fontSize: '11px', color: '#6b7688', marginTop: '5px', wordBreak: 'break-all' } },
                        '存成：' + (
                          kind === 'env'
                            ? (draft.place || '（要写地点）')
                            : kind === 'sfx'
                              ? (draft.mood ? BGM_GROUP_LABEL[draft.mood] : '默认')
                              : ((draft.place || '') + (draft.mood ? '_' + BGM_GROUP_LABEL[draft.mood] : '') || '（至少写一个）')
                        )
                        + (/\.\w+$/.exec(selected.name) || [''])[0]),
                    )
                  : null,

                h('div', { style: { display: 'flex', gap: '6px', marginTop: '12px' } },
                  h('button', {
                    type: 'button',
                    style: { ...btn(true, busy === 'bind' || !draft), flex: '1', padding: '5px 0' },
                    disabled: busy === 'bind' || !draft,
                    onClick: doBind,
                  }, busy === 'bind' ? '保存中…' : '保存'),
                  h('button', {
                    type: 'button',
                    style: { ...btn(false, busy === 'delete'), padding: '5px 10px' },
                    disabled: busy === 'delete',
                    onClick: doDelete,
                  }, '删除'),
                ),
                h('div', { style: { fontSize: '10.5px', color: '#5f6a79', marginTop: '7px', lineHeight: 1.6 } },
                  '保存 = 真的重命名文件。删除进 _trash/日期/，可以捞回来。改完正文立刻生效。'),
              )
            : null,
        ),

        /**
         * 大图查看。
         *
         * 为什么不用新窗口：宿主里 window.open 会交给系统浏览器，看完得自己切回来，
         * 而且素材页选中的那一张、当前分档全都丢了。这里是页面内的遮罩，
         * Esc 关、← → 翻当前这一屏，顺手还能对着图看清再决定要不要改名。
         */
        zoomItem
          ? h('div', {
              style: {
                position: 'fixed', inset: 0, zIndex: 9999,
                background: 'rgba(6,9,13,.93)',
                display: 'flex', flexDirection: 'column',
                padding: '12px 16px', boxSizing: 'border-box',
              },
              onClick: () => setZoom(''),
            },
              h('div', {
                style: { display: 'flex', alignItems: 'center', gap: '10px', fontSize: '11.5px', color: '#cfd8e4', flex: '0 0 auto' },
                onClick: (event) => event.stopPropagation(),
              },
                h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, zoomItem.name),
                h('span', { style: { color: '#7c8798', flex: '0 0 auto' } },
                  (zoomItem.width ? zoomItem.width + ' × ' + zoomItem.height + ' · ' : '') + formatBytes(zoomItem.size)),
                // 2.56.5：大图里就能直接「配给这一层」—— 不用关掉再找；别名自动填好，不用手填
                zoomItem.kind === 'scene' && sceneWords.length
                  ? (function () {
                      const row = (list_ || []).find(entry => entry.rel === zoomItem.rel) || zoomItem
                      const alias = row.bind && Array.isArray(row.bind.alias)
                        ? row.bind.alias.map(String).filter(Boolean) : []
                      const words = sceneWords.join(' / ')
                      const allBound = sceneWords.every(word => alias.includes(word))
                      return h('span', {
                        style: {
                          display: 'inline-flex', alignItems: 'center', gap: '6px',
                          marginLeft: 'auto', flex: '0 1 auto', minWidth: 0, flexWrap: 'wrap', justifyContent: 'flex-end',
                        },
                      },
                        h('span', { style: { fontSize: '11px', color: '#8b97a8' } }, '这一层在找：' + words),
                        h('button', {
                          type: 'button',
                          style: { ...btn(true, busy === 'bind' || allBound), padding: '3px 10px', fontSize: '11.5px', flex: '0 0 auto' },
                          disabled: busy === 'bind' || allBound,
                          title: allBound
                            ? '这张已经配给这一层了：' + alias.join(' / ')
                            : '不重命名：自动把「' + words + '」填成这张图的别名，这一层就命中它（不用手填）',
                          onClick: () => { void bindSceneHere(zoomItem) },
                        }, busy === 'bind' ? '保存中…' : allBound ? '已配给这一层 ✓' : '配给这一层（自动填别名）'),
                        alias.length
                          ? h('span', { style: { fontSize: '11px', color: '#7f93ad' } }, '已配别名：' + alias.join(' / '))
                          : null,
                      )
                    })()
                  : h('span', { style: { marginLeft: 'auto' } }),
                h('span', { style: { color: '#6b7688', flex: '0 0 auto' } },
                  shots.length > 1 ? (zoomAt + 1) + ' / ' + shots.length : ''),
                h('button', {
                  type: 'button',
                  style: { ...btn(false, false), padding: '3px 10px', fontSize: '11.5px', flex: '0 0 auto' },
                  onClick: () => setZoom(''),
                }, '关闭 ✕'),
              ),
              h('div', {
                style: { flex: '1 1 auto', minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', padding: '10px 0' },
              },
                shots.length > 1
                  ? h('button', {
                      type: 'button',
                      title: '上一张（←）',
                      style: { ...btn(false, false), padding: '4px 11px', fontSize: '16px', lineHeight: 1, flex: '0 0 auto' },
                      onClick: (event) => {
                        event.stopPropagation()
                        const prev = shots[(zoomAt + shots.length - 1) % shots.length]
                        if (prev) setZoom(prev.rel)
                      },
                    }, '‹')
                  : null,
                h('img', {
                  src: (uiNow() && uiNow().assetUrl) ? uiNow().assetUrl(zoomItem.url) : '',
                  alt: zoomItem.name,
                  onClick: (event) => event.stopPropagation(),
                  style: {
                    maxWidth: '100%', maxHeight: '100%', width: 'auto', height: 'auto',
                    objectFit: 'contain', display: 'block', borderRadius: '6px',
                    boxShadow: '0 18px 50px rgba(0,0,0,.6)',
                  },
                }),
                shots.length > 1
                  ? h('button', {
                      type: 'button',
                      title: '下一张（→）',
                      style: { ...btn(false, false), padding: '4px 11px', fontSize: '16px', lineHeight: 1, flex: '0 0 auto' },
                      onClick: (event) => {
                        event.stopPropagation()
                        const next = shots[(zoomAt + 1) % shots.length]
                        if (next) setZoom(next.rel)
                      },
                    }, '›')
                  : null,
              ),
              h('div', {
                style: { flex: '0 0 auto', textAlign: 'center', fontSize: '11px', color: '#6b7688' },
              }, '按 Esc 或点空白处关闭' + (shots.length > 1 ? '，← → 翻上一张 / 下一张' : '')),
            )
          : null,
      )
    }

    /** 素材页里显示目录名用的，和 library.mjs 的 KINDS 对齐 */
    const KINDS_DIR = { figure: '立绘', pool: '路人', scene: '背景', cg: 'cg', bgm: 'bgm', env: 'env', sfx: 'sfx' }

    // ---------- 配乐页 ----------
    //
    // 这页解决两个「说不清」：
    //   ① 环境音到底太抢还是太弱 —— 只有真机上听才知道，所以给滑条，不当场定死；
    //   ② 这一层为什么换这首 / 为什么不换 —— 把「发给模型的提示词」「模型交回来的原文」
    //      「本地挑中的文件与档位」摆在一起才叫对账，少一样都只能猜。
    const audioCell = { fontSize: '12px', color: '#c6d0de', lineHeight: 1.7, wordBreak: 'break-all' }
    const audioMuted = { fontSize: '11.5px', color: '#6b7688', lineHeight: 1.7 }
    const preStyle = {
      margin: '6px 0 0',
      padding: '8px 10px',
      background: 'rgba(0,0,0,.35)',
      borderRadius: '8px',
      fontSize: '11.5px',
      lineHeight: 1.6,
      color: '#c6d0de',
      maxHeight: '280px',
      overflow: 'auto',
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-all',
    }

    function audioBaseName(url) {
      try {
        const text = String(url || '')
        const tail = text.split('/').pop() || ''
        return decodeURIComponent(tail.split('?')[0]) || tail
      } catch { return '' }
    }

    /**
     * 报错原文常常只有一句 "no handler .../audio-prompt"，用户看不出该干什么。
     * 这个插件后端不热更：改了 index.mjs 必须从托盘退出重开，前端刷新没用 —— 所以补一句。
     */
    function promptErrText(message) {
      const text = String(message || '')
      return /audio-prompt/.test(text)
        ? text + '。酒馆那边还没加载到这个功能 —— 从托盘「退出 DeepSeek Harness」重开一次就好'
        : text
    }

    /**
     * 限时等一个 Promise。宿主那边没注册这个接口、或者干脆不回话时，
     * 界面不能一直停在「读取中…」—— 卡住和坏掉得让人分得出来。
     * 定时器在两端都清掉，免得面板关了还挂着一个 window 计时。
     */
    function callWithTimeout(promise, ms, message) {
      let timer = null
      return new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
        Promise.resolve(promise).then(
          (value) => { clearTimeout(timer); resolve(value) },
          (err) => { clearTimeout(timer); reject(err) },
        )
      })
    }

    function AudioPage(props) {
      const gameId = (props && props.gameId) || currentGameId()
      const [vols, setVols] = useState(() => volumePref())
      // 背景音乐总开关（2.52.0 从「显示」页搬来）：它跟下面四根音量滑条、跟「本轮音乐」
      // 是同一件事的三层 —— 出不出声 / 多大声 / 这一层放哪首。分在两页就得来回跳。
      const [bgmOn, setBgmOn] = useState(() => bgmPref())
      // CG 出图那一刻的短音开关。放在「音量」这一块里、紧挨着「音效」那根滑条 ——
      // 它俩是同一件事的两半（响不响 / 多大声），分开摆就得满世界找。
      const cgSfxOn = useCgSfxPref()
      // 台词音量单独存：它跟配音插件共用，不在 VOLUME_KEY 那个对象里
      const [voiceVol, setVoiceVol] = useState(() => voiceVolumePref())
      const [plan, setPlan] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      // 提示词预设：prompt 是服务端那一份（内置 + 我存的几套 + 当前拼出来的成品）
      const [prompt, setPrompt] = useState(null)
      const [promptSel, setPromptSel] = useState('')
      const [promptName, setPromptName] = useState('')
      const [promptText, setPromptText] = useState('')
      const [promptBusy, setPromptBusy] = useState('')
      const [promptNotice, setPromptNotice] = useState('')
      // 单独一个错，不跟上面「读配乐计划失败」共用：那个每 12 秒静默刷新成功就清空一次，
      // 提示词一旦读失败，红字会闪一下就消失，只剩个「读取中…」永远转着。
      const [promptErr, setPromptErr] = useState('')
      // 2.57.0：模型配乐开关 + 「这一层指定放哪首」。music 来自 music-choices（一次带回
      // 开关 / 这一层的指定 / 可选曲库）；pickDraft 是下拉框里还没保存的选择。
      const [music, setMusic] = useState(null)
      const [pickDraft, setPickDraft] = useState('')
      const [musicBusy, setMusicBusy] = useState('')
      const [musicNotice, setMusicNotice] = useState('')

      // 别的面板 / 别处改了音量，这里的滑条也要跟着动（同一个 localStorage）
      useEffect(() => {
        const fn = (next) => setVols(next)
        volumeListeners.add(fn)
        return () => { volumeListeners.delete(fn) }
      }, [])

      // 台词音量：配音插件那边（设置 → 酒馆配音）也有一根同 key 的滑条，
      // 它拖完会派事件，这边把读数跟上；反过来我们这边拖完也派。
      useEffect(() => {
        const onVoiceVolume = () => setVoiceVol(voiceVolumePref())
        window.addEventListener(VOICE_VOLUME_EVENT, onVoiceVolume)
        return () => window.removeEventListener(VOICE_VOLUME_EVENT, onVoiceVolume)
      }, [])

      // 面板开着的时候，结算完应该自己更新 —— 「模型这次交了什么」不该还要手点刷新。
      // silent 那几次不动 busy，免得每 12 秒闪一下「读取中」。
      const load = useCallback(async (silent) => {
        if (!host || typeof host.call !== 'function') return
        if (!silent) setBusy(true)
        try {
          // latest: 1 —— 这一层模型没交计划时，回退到最近一次真交过的（只在面板里这么做）
          setPlan(await host.call('audio-plan', { gameId, debug: 1, latest: 1 }) || null)
          setError('')
        } catch (err) {
          setError('读配乐计划失败：' + (err && err.message ? err.message : String(err)))
        } finally {
          if (!silent) setBusy(false)
        }
      }, [gameId])
      useEffect(() => { load() }, [load])
      useEffect(() => {
        const timer = setInterval(() => { load(true) }, 12000)
        return () => clearInterval(timer)
      }, [load])

      // 开关 / 指定 / 曲库清单：只在进页面、手动刷新和改完之后读，不跟 12 秒轮询 ——
      // 轮询里重设 pickDraft 会把用户正在下拉框里挑的那一项打回去。
      const loadMusic = useCallback(async () => {
        if (!host || typeof host.call !== 'function') return
        try {
          const result = await host.call('music-choices', { gameId })
          if (!result || !result.ok) return
          setMusic(result)
          setPickDraft(result.pick || '')
        } catch { /* 读不到就先不显示曲库清单；开关和指定仍能点，失败会写进 notice */ }
      }, [gameId])
      useEffect(() => { loadMusic() }, [loadMusic])

      const saveMusic = async (args) => {
        if (!host || typeof host.call !== 'function') return
        setMusicBusy(args.kind || 'set')
        setMusicNotice('')
        try {
          const result = await host.call('music-set', { gameId, ...args })
          if (!result || result.ok === false) {
            setMusicNotice('失败：' + ((result && result.error) || '没存上'))
            return
          }
          setMusic(prev => ({
            ...(prev || {}),
            on: result.on,
            ...(result.file !== undefined ? { pick: result.file || '', pickMissing: false } : {}),
            ...(result.turn ? { turn: result.turn } : {}),
          }))
          if (result.file !== undefined) setPickDraft(result.file || '')
          setMusicNotice(args.on !== undefined
            ? (result.on ? '模型配乐已打开：这一层照旧交给模型判。' : '模型配乐已关：正文改回按「地点 + 情绪」自动挑。')
            : (result.file
                ? '已指定：第 ' + String(result.turn || (music && music.turn) || '—') + ' 层放这首。'
                : '已取消指定，这一层回到' + (result.on ? '模型计划 / 自动挑。' : '按地点 + 情绪自动挑。')))
          load(true)
        } catch (err) {
          setMusicNotice('失败：' + promptErrText(err && err.message ? err.message : String(err)))
        } finally {
          setMusicBusy('')
        }
      }

      const loadPrompt = useCallback(async (keepSel) => {
        if (!host || typeof host.call !== 'function') { setPromptErr('拿不到插件接口，刷新页面再试'); return }
        setPromptErr('')
        try {
          // 10 秒没回话就按失败算：I/O 一卡住，「读取中…」会一直转，看不出是慢还是坏了
          const data = await callWithTimeout(
            host.call('audio-prompt', { gameId }), 10000, '宿主 10 秒没有回话',
          )
          if (!data) { setPromptErr('宿主没返回内容'); return }
          setPrompt(data)
          setPromptSel(prev => {
            const wanted = keepSel || prev
            const ok = wanted === 'builtin' || (data.presets || []).some(item => item.id === wanted)
            return ok ? wanted : (data.activeId || 'builtin')
          })
        } catch (err) {
          setPromptErr(err && err.message ? err.message : String(err))
        }
      }, [gameId])
      useEffect(() => { loadPrompt() }, [loadPrompt])

      // 选中的那一套变了就把输入框铺成它的内容。
      // 只在 prompt / promptSel 变的时候跑：自己打字不会把输入框刷回旧文本。
      useEffect(() => {
        if (!prompt) return
        const hit = promptSel === 'builtin'
          ? prompt.builtin
          : (prompt.presets || []).find(item => item.id === promptSel) || prompt.builtin
        setPromptName(hit && hit.id !== 'builtin' ? hit.name : '')
        setPromptText((hit && hit.text) || '')
      }, [prompt, promptSel])

      const promptAction = async (kind, args) => {
        setPromptBusy(kind)
        setPromptNotice('')
        try {
          const result = await host.call('audio-prompt-' + kind, { gameId, ...args })
          if (result && result.ok === false) {
            setPromptNotice(result.error || '没存上')
            return
          }
          const next = (result && result.preview) || null
          if (next) {
            setPrompt(next)
            setPromptSel(next.activeId || 'builtin')
          }
          setPromptNotice(
            kind === 'save' ? '已保存，这套现在生效'
              : kind === 'use' ? '已切换，下一层结算就用这套'
                : '已删除',
          )
        } catch (err) {
          setPromptNotice('失败：' + promptErrText(err && err.message ? err.message : String(err)))
        } finally {
          setPromptBusy('')
        }
      }

      const slider = (kind) => {
        // 「音效」这一档多一颗开关。它只在 CG 出图那一刻用得上，而「把音量拖到 0」
        // 看着像开着却没声，是最容易让人以为坏了的状态 —— 所以给一颗明确的开关，
        // 默认关。素材取自「素材库 → 音效」，想换声音去那里换，代码不管好不好听。
        const sfxToggle = kind === 'sfx'
          ? h('button', {
              type: 'button',
              onClick: () => saveCgSfxPref(!cgSfxOn),
              title: cgSfxOn
                ? '出图时会放一个短音（从「素材库 → 音效」里按当时情绪挑）。点一下关掉'
                : '出图时不放声音。点一下打开 —— 声音取自「素材库 → 音效」，想换就去那里换',
              style: {
                padding: '3px 10px', borderRadius: '999px', cursor: 'pointer',
                fontFamily: 'inherit', fontSize: '11.5px', lineHeight: '16px',
                flex: '0 0 auto', whiteSpace: 'nowrap',
                background: cgSfxOn ? 'rgba(110,168,255,.16)' : 'transparent',
                border: '1px solid ' + (cgSfxOn ? 'rgba(110,168,255,.55)' : 'rgba(128,128,128,.40)'),
                color: cgSfxOn ? '#8fb8ff' : 'inherit',
                opacity: cgSfxOn ? 1 : 0.62,
              },
            }, cgSfxOn ? '出图时响' : '出图时静音')
          : null
        return h('div', {
          key: 'vol-' + kind,
          style: { display: 'flex', alignItems: 'center', gap: '10px', marginTop: '8px' },
        },
          h('span', { style: { ...audioCell, minWidth: '64px' } }, VOLUME_LABEL[kind]),
          h('input', {
            type: 'range', min: 0, max: 100, step: 1, value: vols[kind],
            style: { flex: '1 1 160px', accentColor: '#6ea8ff', cursor: 'pointer' },
            onChange: (event) => {
              const next = Number(event.target.value) || 0
              applyVolume(kind, next)
              // 不直接 setVols(next)：applyVolume 会广播，走上面那个监听，
              // 这里再设一次只是让「还没挂监听」的极端情况也不卡手感
              setVols(volumePref())
            },
          }),
          h('span', { style: { ...audioCell, minWidth: '34px', textAlign: 'right' } }, String(vols[kind])),
          sfxToggle,
        )
      }

      const playingLine = (kind) => {
        try {
          const lane = kind === 'env' ? Bgm.env : Bgm
          const state = lane.status()
          const name = audioBaseName(state.url)
          if (!name) return kind === 'env' ? '没在放：这个地点没有环境音，或者音乐关着' : '没在放：这一层还没挑到曲子'
          return (state.playing ? '正在放：' : '已就绪（被浏览器拦了自动播，点一下正文就行）：') + name
        } catch { return '' }
      }

      const planRows = []
      if (plan && Array.isArray(plan.bgm)) {
        for (const item of plan.bgm) {
          planRows.push({
            key: 'bgm-' + planRows.length,
            tag: 'BGM',
            at: item.at ? '「' + item.at + '」' : (item.keep ? '整层（延续）' : '层首'),
            want: [
              item.groupLabel || item.group || '',
              item.place || '',
              item.theme ? '主题 ' + item.theme : '',
              item.adult ? '成人' : '',
            ].filter(Boolean).join(' · '),
            got: item.title || '（没挑到）',
            how: item.how || '',
          })
        }
      }
      for (const item of (plan && plan.env) || []) {
        planRows.push({
          key: 'env-' + planRows.length,
          tag: '环境音',
          at: '整层',
          want: item.place || '',
          got: item.title || '（没挑到）',
          how: item.how || '',
        })
      }
      for (const item of (plan && plan.sfx) || []) {
        planRows.push({
          key: 'sfx-' + planRows.length,
          tag: '音效',
          at: '「' + (item.at || '') + '」',
          want: item.kind || '',
          got: item.title || '（没挑到）',
          how: item.how || '',
        })
      }
      // 换场：模型说「换到哪」，本地挑图。层首那条 at 是空的，所以单独标一下 ——
      // 它也是唯一一条「自动补」的（模型没写层首时按上一层的变量补），得看得出来。
      for (const item of (plan && plan.scene) || []) {
        planRows.push({
          key: 'scene-' + planRows.length,
          tag: '背景',
          at: item.at ? '「' + item.at + '」' : '层首',
          want: [item.place || '', item.moment || ''].filter(Boolean).join(' · ') || '（未指定）',
          got: item.file || '（没挑到，沿用上一张）',
          how: [item.start ? (item.auto ? '层首·按上一层补' : '层首') : '换场', item.how && item.how !== 'none' ? item.how : '']
            .filter(Boolean).join(' · '),
        })
      }

      const sourceText = !plan
        ? '—'
        : plan.has
          ? (plan.source === 'manual' ? '手动指定'
            : plan.source === 'model' ? '模型配乐' : String(plan.source || ''))
          : (plan.source === 'model-empty'
            ? '模型给了计划，但格式不对'
            : (plan.off ? '模型配乐已关，按「地点 + 情绪」自动挑' : '没有计划，走「按地点 + 情绪自动挑」'))

      const rawText = (() => {
        if (!plan || !plan.raw) return ''
        const raw = plan.raw
        if (raw && typeof raw === 'object' && typeof raw.truncated === 'string') return raw.truncated + '\n…（超过 4KB，已截断）'
        try { return JSON.stringify(raw, null, 2) } catch { return '' }
      })()

      return h(React.Fragment, null,
        // 总闸放在最前面：下面那些滑条和「这一层放哪首」，都建立在「这里开着」之上。
        h('div', { style: sectionTitle }, '背景音乐'),
        h('div', { style: cardStyle },
          h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: bgmOn,
              style: { width: '15px', height: '15px', accentColor: '#6ea8ff', cursor: 'pointer', margin: 0 },
              onChange: (event) => {
                const next = Boolean(event.target && event.target.checked)
                setBgmOn(next)
                saveBgmPref(next)
              },
            }),
            h('span', { style: { color: '#dfe4ec', fontSize: '13px' } }, '正文区自动播放背景音乐'),
          ),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '8px' } },
            '关掉就一句都不放：舞台不出 BGM、也不出环境音，但下面的音量和「本轮音乐」照旧记着，'
            + '再打开还是原来那套。曲子从「素材库 → 音乐 / 环境音」来。'),
        ),

        h('div', { style: sectionTitle }, '配音'),
        h(VoiceSection, { gameId }),

        h('div', { style: sectionTitle }, '音量'),
        h('div', { style: cardStyle },
          slider('bgm'), slider('env'), slider('sfx'),
          // 台词那根跟配音插件共用同一个 key（配音插件「设置 → 酒馆配音」里也有一根）
          h('div', { key: 'vol-voice', style: { display: 'flex', alignItems: 'center', gap: '10px', marginTop: '8px' } },
            h('span', { style: { ...audioCell, minWidth: '64px' } }, '台词'),
            h('input', {
              type: 'range', min: 0, max: 100, step: 1, value: voiceVol,
              style: { flex: '1 1 160px', accentColor: '#6ea8ff', cursor: 'pointer' },
              onChange: (event) => { setVoiceVol(saveVoiceVolumePref(Number(event.target.value))) },
            }),
            h('span', { style: { ...audioCell, minWidth: '34px', textAlign: 'right' } }, String(voiceVol)),
          ),
          h('div', { style: { ...audioMuted, marginTop: '10px' } }, playingLine('bgm')),
          h('div', { style: audioMuted }, playingLine('env')),
          h('div', { style: { ...audioMuted, marginTop: '8px' } },
            '拖动立刻生效，连正在放的那首也会跟着变，不用刷新。存本地，四档互相独立：'
            + '环境音听不见就单独把它拉上来，不用把 BGM 一起调大。'
            + 'CG 出现时 BGM 会自动压到当前音量的 45%，收图后回位。'),
          h('div', { style: { ...audioMuted, marginTop: '6px' } },
            '「台词」这一档是配音插件念白用的，跟它「设置 → 酒馆配音 → 音量」是同一个值：'
            + '在哪边拖都一样，正在念的那句也会跟着变。'),
        ),

        h('div', { style: sectionTitle }, '模型配乐 · 指定'),
        h('div', { style: cardStyle },
          !music
            ? h('div', { style: audioMuted }, '读取中…')
            : h(React.Fragment, null,
                h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' } },
                  h('input', {
                    type: 'checkbox',
                    checked: music.on === true,
                    disabled: Boolean(musicBusy),
                    style: { width: '15px', height: '15px', accentColor: '#6ea8ff', cursor: 'pointer', margin: 0 },
                    onChange: (event) => { void saveMusic({ on: Boolean(event.target && event.target.checked), kind: 'on' }) },
                  }),
                  h('span', { style: { color: '#dfe4ec', fontSize: '13px' } }, '模型配乐：模型判这一层放什么（情绪 / 换曲 / 环境音 / 换场）'),
                ),
                h('div', { style: { ...audioMuted, marginTop: '6px' } },
                  '关掉后模型不再管这一层放什么，改回按「地点 + 情绪」自己挑；'
                  + '已经安排好的配乐会留着，再打开照旧用。点了立刻生效，不用重启酒馆。'),
                h('div', { style: { marginTop: '12px', paddingTop: '10px', borderTop: '1px solid rgba(255,255,255,.08)' } },
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                    h('span', { style: { ...audioCell, minWidth: '64px' } }, '指定这一层'),
                    h('span', { style: audioMuted }, music.turn ? '第 ' + music.turn + ' 层' : '（不知道第几层）'),
                    h('select', {
                      value: pickDraft,
                      disabled: !music.turn || Boolean(musicBusy),
                      style: {
                        flex: '1 1 220px', minWidth: '180px', padding: '5px 8px', borderRadius: '7px',
                        background: 'rgba(0,0,0,.35)', color: '#dfe4ec', border: '1px solid rgba(255,255,255,.16)',
                        fontFamily: 'inherit', fontSize: '12.5px',
                      },
                      onChange: (event) => setPickDraft(event.target.value),
                    },
                      h('option', { value: '' }, '不指定（照模型计划 / 按地点 + 情绪自动挑）'),
                      (music.bgm || []).map(item => h('option', { key: item.file, value: item.file },
                        item.title
                        + (item.groupLabel ? ' · ' + item.groupLabel : '')
                        + (item.place ? ' · ' + item.place : '')
                        + (item.theme ? ' · 主题 ' + item.theme : '')
                        + (item.adult ? ' · 成人' : '')
                        + (item.from === 'card' ? '' : '（通用）'))),
                    ),
                    h('button', {
                      type: 'button',
                      style: btn(true, musicBusy === 'pick'),
                      disabled: Boolean(musicBusy) || !music.turn || pickDraft === (music.pick || ''),
                      onClick: () => { void saveMusic({ file: pickDraft, kind: 'pick' }) },
                    }, musicBusy === 'pick' ? '保存中…' : (pickDraft ? '指定给这一层' : '取消指定')),
                  ),
                  music.pick
                    ? h('div', { style: { ...audioMuted, color: '#8fd694', marginTop: '6px' } },
                        '这一层已指定：'
                        + (((music.bgm || []).find(item => item.file === music.pick) || {}).title || music.pick)
                        + '（只放这一首，模型的换曲转折不插进来；环境音 / 音效 / 换场照模型的）')
                    : (music.pickMissing
                        ? h('div', { style: { ...audioMuted, color: '#f0c674', marginTop: '6px' } },
                            '之前指定的曲子不在曲库里（删了或改名了），已忽略。')
                        : null),
                  musicNotice
                    ? h('div', { style: { ...audioMuted, color: /^失败/.test(musicNotice) ? '#e0836f' : '#8fd694', marginTop: '6px' } }, musicNotice)
                    : null,
                  h('div', { style: { ...audioMuted, marginTop: '6px' } },
                    '指定只对这一层有效，换一层要重新指定；模型配乐关着也能用指定（关掉模型、逐层手挑）。'
                    + '曲子清单来自「本卡 + 通用」的 BGM 文件，想增减去素材库的 BGM 分页。'),
                ),
              ),
        ),

        h('div', { style: sectionTitle }, '本轮音乐'),
        h('div', { style: cardStyle },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            h('span', { style: audioCell }, '第 ' + (plan && plan.turn ? plan.turn : '—') + ' 层'),
            plan && plan.stale
              ? h('span', { style: { ...audioMuted, color: '#f0c674' } }, '（第 ' + plan.askedTurn + ' 层没交，这是最近一次）')
              : null,
            h('span', {
              style: {
                ...audioMuted,
                padding: '1px 8px',
                borderRadius: '999px',
                border: '1px solid ' + (plan && plan.has ? 'rgba(96,165,250,.55)' : 'rgba(255,255,255,.16)'),
                color: plan && plan.has ? '#8fb8ff' : '#7c8798',
              },
            }, sourceText),
            h('button', {
              type: 'button',
              style: btn(false, Boolean(busy)),
              disabled: Boolean(busy),
              onClick: () => { load(); loadMusic() },
            }, busy ? '读取中…' : '刷新'),
          ),
          error ? h('div', { style: { color: '#f87171', fontSize: '12px', marginTop: '8px' } }, error) : null,
          plan && plan.diag ? h('div', { style: { ...audioMuted, marginTop: '8px' } }, plan.diag) : null,

          planRows.length
            ? h('div', { style: { marginTop: '8px' } },
                planRows.map(row => h('div', {
                  key: row.key,
                  style: {
                    display: 'grid',
                    gridTemplateColumns: '56px minmax(0,1.1fr) minmax(0,1fr) minmax(0,1.5fr) minmax(72px,110px)',
                    gap: '8px',
                    alignItems: 'baseline',
                    padding: '6px 0',
                    borderTop: '1px solid rgba(255,255,255,.06)',
                  },
                },
                  h('span', { style: { ...audioMuted, color: '#8fb8ff' } }, row.tag),
                  h('span', { style: audioMuted }, row.at),
                  h('span', { style: audioMuted }, row.want || '—'),
                  h('span', { style: { ...audioCell, color: row.got.startsWith('（') ? '#e0836f' : '#8fd694' } }, row.got),
                  h('span', { style: audioMuted }, row.how && row.how !== 'none' ? row.how : '—'),
                )),
              )
            : h('div', { style: { ...audioMuted, marginTop: '8px' } }, '这一层没有可显示的条目（模型没调用，或还没结算完）。'),

          rawText
            ? h('details', { style: { marginTop: '10px' } },
                h('summary', { style: { ...audioCell, cursor: 'pointer', color: '#8fb8ff' } },
                  '模型交回来的原文（第 ' + (plan.turn || '—') + ' 层'
                  + (plan.stale ? ' · 最新一次' : '') + '，未清洗）'),
                h('pre', { style: preStyle }, rawText),
              )
            : null,

          h('div', { style: { ...audioMuted, marginTop: '10px' } },
            '这张表是这一层实际用的音乐：左边是类别和位置，中间两列是「打算用」和「最后选中」，右边是来源。'
            + '「打算用」和「最后选中」对不上，多半是曲库里没有合适的那一首，补上对应的音乐文件就好。'
            + '「背景」那几行是换场；标着「按上一层补」的，是这一层开头没指定、沿用上一层的。'),
        ),

        h('div', { style: sectionTitle }, '提示词'),
        h('div', { style: cardStyle },
          prompt
            ? h(React.Fragment, null,
                h('div', { style: audioMuted },
                  '这一段决定模型怎么判情绪、地点、角色主题和换场。想让它更看重某一样，就改一版存下来 —— '
                  + '可以存好几套，切着用。里面这几项（背景音乐 / 环境音 / 音效 / 换场）是固定的，这里改的是判断规则。'),

                h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '9px' } },
                  h('select', {
                    value: promptSel || 'builtin',
                    style: {
                      flex: '1 1 180px', minWidth: '160px', padding: '5px 8px', borderRadius: '7px',
                      background: 'rgba(0,0,0,.35)', color: '#dfe4ec', border: '1px solid rgba(255,255,255,.16)',
                      fontFamily: 'inherit', fontSize: '12.5px',
                    },
                    onChange: (event) => { setPromptSel(event.target.value); setPromptNotice('') },
                  },
                    h('option', { value: 'builtin' }, '默认（内置）'),
                    (prompt.presets || []).map(item => h('option', { key: item.id, value: item.id }, item.name)),
                  ),
                  promptSel !== prompt.activeId
                    ? h('button', {
                        type: 'button',
                        style: btn(true, promptBusy === 'use'),
                        disabled: promptBusy === 'use',
                        onClick: () => promptAction('use', { id: promptSel || 'builtin' }),
                      }, '用这套')
                    : h('span', {
                        style: {
                          ...audioMuted, padding: '1px 8px', borderRadius: '999px',
                          border: '1px solid rgba(96,165,250,.55)', color: '#8fb8ff',
                        },
                      }, '正在用'),
                ),

                promptSel !== 'builtin'
                  ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px' } },
                      h('span', { style: { ...audioMuted, minWidth: '32px' } }, '名字'),
                      h('input', {
                        type: 'text',
                        value: promptName,
                        placeholder: '例如：更重地点、少换曲',
                        style: {
                          flex: '1 1 auto', padding: '5px 8px', borderRadius: '7px',
                          background: 'rgba(0,0,0,.35)', color: '#dfe4ec', border: '1px solid rgba(255,255,255,.16)',
                          fontFamily: 'inherit', fontSize: '12.5px',
                        },
                        onChange: (event) => setPromptName(event.target.value),
                      }),
                    )
                  : null,

                h('textarea', {
                  value: promptText,
                  spellCheck: false,
                  style: {
                    width: '100%', boxSizing: 'border-box', marginTop: '8px', minHeight: '210px',
                    padding: '9px 10px', borderRadius: '8px', background: 'rgba(0,0,0,.35)',
                    color: '#c6d0de', border: '1px solid rgba(255,255,255,.16)',
                    fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '11.5px', lineHeight: 1.65,
                    resize: 'vertical',
                  },
                  onChange: (event) => setPromptText(event.target.value),
                }),

                h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px' } },
                  h('button', {
                    type: 'button',
                    style: btn(true, Boolean(promptBusy)),
                    disabled: Boolean(promptBusy),
                    onClick: () => promptAction('save', {
                      // 内置那套不能改：改完点保存＝存成新的一套
                      id: promptSel === 'builtin' ? '' : promptSel,
                      name: promptSel === 'builtin' ? (promptName || '我的版本') : promptName,
                      text: promptText,
                    }),
                  }, promptBusy === 'save'
                    ? '保存中…'
                    : (promptSel === 'builtin' ? '存成新的一套' : '保存这套')),
                  promptSel !== 'builtin'
                    ? h('button', {
                        type: 'button',
                        style: btn(false, Boolean(promptBusy)),
                        disabled: Boolean(promptBusy),
                        onClick: () => promptAction('save', { id: '', name: (promptName || '未命名') + ' 副本', text: promptText }),
                      }, '另存为新的一套')
                    : null,
                  promptSel !== 'builtin'
                    ? h('button', {
                        type: 'button',
                        style: btn(false, Boolean(promptBusy)),
                        disabled: Boolean(promptBusy),
                        onClick: () => promptAction('delete', { id: promptSel }),
                      }, '删除')
                    : null,
                  h('button', {
                    type: 'button',
                    style: btn(false, Boolean(promptBusy)),
                    disabled: Boolean(promptBusy),
                    onClick: () => { if (prompt.builtin) setPromptText(prompt.builtin.text); setPromptNotice('已填回默认内容，点保存才会生效') },
                  }, '填回默认内容'),
                ),

                promptNotice
                  ? h('div', { style: { ...audioMuted, color: '#8fd694', marginTop: '7px' } }, promptNotice)
                  : null,

                h('div', { style: { ...audioMuted, marginTop: '8px' } },
                  '可用占位符（不写就自动把素材库放在正文前面）：'
                  + (prompt.placeholders || []).map(item => item.token + ' = ' + item.hint).join('；')),

                h('details', { style: { marginTop: '9px' } },
                  h('summary', { style: { ...audioCell, cursor: 'pointer', color: '#8fb8ff' } }, '这套现在实际发出去的样子'),
                  h('pre', { style: preStyle }, prompt.section || ''),
                ),
              )
            : h(React.Fragment, null,
                h('div', { style: promptErr ? { ...audioCell, color: '#e0836f' } : audioMuted },
                  promptErr ? '读不到提示词：' + promptErrText(promptErr) : '读取中…'),
                promptErr
                  ? h('button', {
                      type: 'button',
                      style: { ...btn(false, false), marginTop: '8px' },
                      onClick: () => loadPrompt(promptSel),
                    }, '重试')
                  : null,
                // 接口不通也得让「这一版实际发出去的是什么」看得见：配乐计划那次 debug
                // 请求本来就带回了 section，借它显示，总比整块空着有用。
                promptErr && plan && plan.section
                  ? h('details', { style: { marginTop: '10px' }, open: true },
                      h('summary', { style: { ...audioCell, cursor: 'pointer', color: '#8fb8ff' } },
                        '现在实际发出去的这一段（只读，改不了）'),
                      h('pre', { style: preStyle }, plan.section),
                    )
                  : null,
              ),
            ),
      )
    }

    // 面板分页。仍是横排页签 —— 下拉省地方，但收起后就没人知道还有别的页，
    // 所以页签照旧全摊在外面；区别是搬到了标题栏**下面**那一行（在滚动区之外），
    // 切页只换中间那块，页签本身不会跟着内容上下跑。
    const VN_TABS = [
      { id: 'library', label: '素材' },
      { id: 'vars', label: '变量', hint: '这张卡的变量读成了什么，对不上就在这里改' },
      { id: 'people', label: '人物', hint: '同一个人的几种写法并成一个，舞台上就不会多站一个人' },
      { id: 'display', label: '显示' },
      { id: 'audio', label: '配乐' },
      { id: 'about', label: '关于与更新', hint: '版本、更新日志、怎么更新、数据在哪' },
    ]
    /** 页签条：钉在标题栏下面，跟外壳同底色（两个插件用同一套数值） */
    const PANEL_TABBAR = {
      display: 'flex',
      gap: '22px',
      flex: '0 0 auto',
      padding: '0 20px',
      background: '#161a22',
      borderBottom: '1px solid rgba(255,255,255,.08)',
    }
    /** 横排页签：选中那条带下划线，一屏能看全有哪几页 */
    function panelTabBar(entries, tab, onPick) {
      return h('div', { style: PANEL_TABBAR },
        entries.map(entry => h('button', {
          key: entry.id,
          type: 'button',
          title: entry.hint || entry.label,
          'aria-pressed': tab === entry.id,
          onClick: () => onPick(entry.id),
          style: {
            background: 'transparent',
            border: 'none',
            cursor: 'pointer',
            fontFamily: 'inherit',
            padding: '10px 0 8px',
            marginBottom: '-1px',
            fontSize: '13px',
            fontWeight: tab === entry.id ? 600 : 400,
            color: tab === entry.id ? '#8fb8ff' : '#7c8798',
            borderBottom: '2px solid ' + (tab === entry.id ? '#6ea8ff' : 'transparent'),
          },
        }, entry.label)))
    }
    /** 面板外壳：宽高、标题栏、滚动区、底栏，两个插件共用同一份数值 */
    const PANEL_SHELL = {
      width: 'min(1080px, calc(100vw - 64px))',
      height: 'min(880px, calc(100vh - 80px))',
      display: 'flex',
      flexDirection: 'column',
      overflow: 'hidden',
      background: '#161a22',
      color: '#dfe4ec',
      border: '1px solid rgba(255,255,255,.14)',
      borderRadius: '14px',
      boxShadow: '0 24px 64px rgba(0,0,0,.55)',
      fontSize: '13px',
      lineHeight: 1.6,
      zIndex: 9999,
    }
    const PANEL_HEAD = {
      display: 'flex',
      alignItems: 'center',
      gap: '12px',
      flex: '0 0 auto',
      padding: '13px 20px',
      borderBottom: '1px solid rgba(255,255,255,.10)',
    }
    /**
     * 版本号小标签。数字只有一个来源：后端读 package.json（host.call('version')），
     * 前端不存常量 —— 存了就会和真实装的那一版对不上。
     * 读不到就什么都不显示，绝不显示一个猜的号。
     */
    let VN_VERSION_CACHE = ''
    function usePluginVersion() {
      const [version, setVersion] = React.useState(VN_VERSION_CACHE)
      React.useEffect(() => {
        if (VN_VERSION_CACHE) return undefined
        if (!host || typeof host.call !== 'function') return undefined
        let alive = true
        host.call('version', {}).then((info) => {
          if (!alive || !info || !info.version) return
          VN_VERSION_CACHE = String(info.version)
          setVersion(VN_VERSION_CACHE)
        }).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:4264）：', __err) })
        return () => { alive = false }
      }, [])
      return version
    }
    function VersionTag() {
      const version = usePluginVersion()
      if (!version) return null
      return h('span', {
        title: '装的是哪一版（来自 package.json）',
        style: {
          fontSize: '11px',
          lineHeight: '16px',
          padding: '1px 6px',
          borderRadius: '6px',
          color: '#9aa6b8',
          background: 'rgba(255,255,255,.06)',
          border: '1px solid rgba(255,255,255,.10)',
          fontFamily: 'ui-monospace, Consolas, monospace',
        },
      }, 'v' + version)
    }
    const PANEL_BODY = {
      flex: '1 1 auto',
      minHeight: 0,
      overflowY: 'auto',
      overflowX: 'hidden',
      padding: '14px 20px 16px',
    }

    /**
     * 变量页：这张卡的变量被读成了什么，以及能对它做两件事。
     *
     * 这两件事之前混在同一颗「改」按钮里，用户点了以为是改值，实际改的是「从哪读」——
     * 于是「主角性别」被指成了 `NPC·老阿明.性别`，屏幕上显示男，他心里想的是「我要填女」。
     * 现在分开摆：
     *   **改值** —— 这一项就是它（背景、立绘、地点条按它走；只活在这一层显示里，不写存档）；
     *   **换源** —— 这一项从变量树的哪一条读。
     */
    const HOW_STYLE = {
      手动: { color: '#93c5fd', border: 'rgba(96,165,250,.55)', title: '你指定的路径' },
      候选: { color: '#86efac', border: 'rgba(74,222,128,.45)', title: '按常见写法对上的' },
      按名找: { color: '#fcd34d', border: 'rgba(250,204,21,.45)', title: '猜的：在变量树里按名字找的，建议确认一下' },
      场景代地点: { color: '#fcd34d', border: 'rgba(250,204,21,.45)', title: '这张卡没有「地点」，用「场景」顶上' },
      宿主补: { color: '#c4b5fd', border: 'rgba(167,139,250,.45)', title: '变量里没有，从角色素材补的' },
      改值: { color: '#f0abfc', border: 'rgba(232,121,249,.55)', title: '你改的值：只影响插件显示，不写游戏存档' },
    }

    // 展开的编辑器：比候选下拉宽一点，因为要放输入框和按钮
    const editorBox = {
      margin: '0 14px 10px 96px',
      border: '1px solid rgba(255,255,255,.10)',
      borderRadius: '8px',
      background: 'rgba(0,0,0,.24)',
      padding: '8px 10px',
    }
    const hintLine = { fontSize: '11.5px', color: '#7c8798', lineHeight: 1.75 }

    /**
     * 人物页：把同一个人的几种写法并成一个。
     *
     * 为什么不自动：能自动的（`小艾` / `小艾·示例`，按间隔号拆）`aliases.mjs` 已经做了；
     * 剩下的 `Amy`、`小艾·V`、`小雨` 只有玩这张卡的人知道指的是谁。
     * 不合并的后果不是「名字显示得不好看」，而是**舞台上多站一个人**：
     * 正文写「小艾」、立绘叫「小艾·示例」、变量里写「Amy」，三个槽各自点亮。
     *
     * 每行一张卡：正式名 + 别名胶囊 + 这个人现在有什么（立绘几张、变量里怎么写、是不是主角）。
     * 点「＋ 别名」可以从别人的名字里挑（这就是「合并两个人」），也可以直接打字。
     */
    function PeoplePage(props) {
      stormTick('PeoplePage')
      const gameId = (props && props.gameId) || currentGameId()
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState('')
      // 正在给谁加别名（空 = 都收着）。一次只开一个，铺开三四个输入框就找不到焦点
      const [open, setOpen] = useState('')
      const [draft, setDraft] = useState('')
      // 介绍：一次只开一个，跟「＋ 别名」共用同一行的位置
      const [introOpen, setIntroOpen] = useState('')
      const [introDraft, setIntroDraft] = useState('')
      const [notice, setNotice] = useState('')
      // ---- 说话时的胸口微动 ----
      //
      // 2.48.0 起这一块从「显示」页搬到「人物」页：它的每一项都是**跟人绑定**的
      // （位置按人标、开关按人关），放在「显示」页时那一片是「一堆陌生名字 + 80 像素小图」，
      // 既不知道该改谁，也点不准。放在这里，每个人的标定就长在他自己那一行里。
      //
      // `figs` 存 `/figures` 的整份返回（专属立绘 + 通用立绘），缩略图从它取。
      const [fx, setFx] = useState(() => figureFxSnapshot())
      // 正在摊开标定的人（空 = 都收着）。一次只开一个，和「＋别名」「介绍」同一套交互。
      const [fxOpen, setFxOpen] = useState('')
      const [fxBusy, setFxBusy] = useState('')
      const [fxMsg, setFxMsg] = useState('')
      // 立绘微动（2.44.0 在「显示」页，2.52.0 并到这一页）：全舞台偏好，不是某个人的。
      // 跟胸口微动归成一节「立绘动效」，是因为用户心里它俩就是一件事 —— 「图动不动」。
      const [figIdle, setFigIdle] = useState(() => vnOptionsPref(VN_FIG_IDLE, true))
      // 起伏幅度与周期（2.52.4）：拖滑条立刻存、立刻派事件，开着的舞台马上跟着变。
      const [figTune, setFigTune] = useState(() => figMotionTune())
      const pickFigTune = (patch) => {
        const next = { ...figTune, ...patch }
        setFigTune(next)
        if (patch.amp !== undefined) vnNumSave(VN_FIG_AMP, next.amp)
        if (patch.breath !== undefined) vnNumSave(VN_FIG_BREATH, next.breath)
      }
      const [figs, setFigs] = useState(null)
      // ---- 立绘绑定（2.54.0）----
      //
      // 「这张卡里谁用谁的立绘」。主角没图、或者某个 NPC 的图不满意，都在这里换个脸。
      // 存的是**槽名**不是文件路径：目标以后加表情、加服装套，绑的人自动跟着有。
      // 只开一个（`bindOpen` = 'player' 或人名），和「别名 / 介绍 / 胸口」互斥。
      const [bindOpen, setBindOpen] = useState('')
      const [bindQuery, setBindQuery] = useState('')
      // 路人档：'' = 跟着这个人的性别，'男' / '女' / '通用' 可以手动切
      const [bindPool, setBindPool] = useState('')
      const [bindBusy, setBindBusy] = useState(false)
      const [bindMsg, setBindMsg] = useState('')
      // 2.60.0：点候选先弹大图看清楚，按「用这张」才真保存。
      // 以前点一下就直接绑上，缩略图只有 88 像素高 —— 还没看清就换了脸。
      // 存 { slot, items, index }：items 是点开那一刻**当前筛出来的一组候选**（人物或路人图），
      // 空 = 没在看。2.61.0 起大图里能翻上一张 / 下一张，就翻这一组 ——
      // 筛了人名 / 选了男·女·通用档就只在那几格里翻，没筛就按原来的顺序整组翻。
      const [bindPreview, setBindPreview] = useState(null)
      // 换人 / 收起面板时把大图一起收掉（不然下次点开会带着上一个人的预览）
      useEffect(() => { setBindPreview(null) }, [bindOpen])
      // Esc 关掉大图（不选）；← → 在当前这组候选里翻上一张 / 下一张（首尾循环）。
      // 和素材页的大图查看同一套键位。
      useEffect(() => {
        if (!bindPreview) return undefined
        const onKey = (event) => {
          if (!event) return
          if (event.key === 'Escape') { setBindPreview(null); return }
          if (bindBusy) return
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          const step = event.key === 'ArrowRight' ? 1 : -1
          setBindPreview((cur) => {
            if (!cur || !Array.isArray(cur.items) || cur.items.length < 2) return cur
            const next = (cur.index + step + cur.items.length) % cur.items.length
            return next === cur.index ? cur : { ...cur, index: next }
          })
          setBindMsg('')
        }
        window.addEventListener('keydown', onKey)
        return () => { window.removeEventListener('keydown', onKey) }
      }, [bindPreview, bindBusy])
      // 标定面板里正在看哪一张（她的表情 / 服装套可能有好几张）。空 = 用第一张。
      const [fxArt, setFxArt] = useState('')
      // 当前这张图的宽高比。面板高度是固定的，宽度按比例算 —— 详见 fxPad 里那段注释。
      const [fxAr, setFxAr] = useState(0)
      const fxTimers = useRef({})
      // ---- 按正文换装（2.50.0）----
      //
      // 开关存在 data/vn-outfit.json，不是 config.json：那个文件只在启动时读一次，
      // 改完得退托盘重开，零基础用户不会接受「点了没反应」。
      // 段落和工具一直挂着，执行时再看这个开关，所以这里是**切了就生效**的。
      const [wearOn, setWearOn] = useState(null)
      const [wearBusy, setWearBusy] = useState(false)
      const [wearMsg, setWearMsg] = useState('')
      // 套清单（后端按素材库真实内容生成）。用户得先知道「套名要叫什么」，
      // 提示词里那句「照抄清单」才有东西可抄。
      //
      // 两份，用途完全不同，别又合并回一个：
      //   · `wearFacts` 给**人**看 —— 「外出 2 套 · 校服 1 套；正装还没图 / 上次模型交的：小红=外出01」；
      //   · `wearBrief` 给**模型**看的那份原文（`**同一类的 2 套**`、表情英文名、人名清单），
      //     只留作排查，折在「模型收到的清单原文」里。
      const [wearBrief, setWearBrief] = useState('')
      const [wearFacts, setWearFacts] = useState(null)
      // 提示词那一块：服务端给「内置 + 我改的 + 拼好的成品」，本地只管正在编辑的这份文本。
      // 只在用户点开时才拉 —— 这一段带套清单，体量不小，进页面就拉是白花一次往返。
      const [wearPrompt, setWearPrompt] = useState(null)
      // 2.62.3：提示词跟配乐一样能存多套 —— 下拉里选哪套，输入框就铺哪套的内容；点「用这套」才生效
      const [wearPromptSel, setWearPromptSel] = useState('builtin')
      const [wearPromptName, setWearPromptName] = useState('')
      const [wearPromptText, setWearPromptText] = useState('')
      const [wearPromptBusy, setWearPromptBusy] = useState('')
      const [wearPromptMsg, setWearPromptMsg] = useState('')
      const [wearPromptErr, setWearPromptErr] = useState('')
      useEffect(() => {
        let alive = true
        // 换局就作废：这份预览里带着「这一局素材库有哪些套」，留着上一局的会骗人
        setWearPrompt(null)
        setWearBrief('')
        setWearFacts(null)
        setWearPromptMsg('')
        setWearPromptErr('')
        // 名单也收回默认「只摊开前几个」：换一局人数不同，上一局展开过不该带过来
        setPeopleMore(false)
        host.call('outfit-set', { gameId, brief: true })
          .then((res) => {
            if (!alive || !res) return
            setWearOn(res.on === true)
            setWearBrief(String(res.brief || ''))
            // 老后端没有 summary 字段：回 null，界面只显示折叠的原文，不硬编一份假摘要
            setWearFacts(res.summary && typeof res.summary === 'object' ? res.summary : null)
          })
          .catch(() => { if (alive) setWearOn(false) })
        return () => { alive = false }
      }, [gameId])

      /** 从服务端那份数据里挑出「要看的那一套」：选中的 → 正在用的 → 内置 */
      const pickWearPrompt = (data, wanted) => {
        const presets = Array.isArray(data && data.presets) ? data.presets : []
        const asked = wanted || (data && data.activeId) || 'builtin'
        const ok = asked === 'builtin' || presets.some(item => item.id === asked)
        const id = ok ? asked : ((data && data.activeId) || 'builtin')
        const hit = id === 'builtin'
          ? (data && data.builtin)
          : (presets.find(item => item.id === id) || (data && data.builtin))
        return {
          id,
          name: id === 'builtin' ? '' : String((hit && hit.name) || ''),
          text: String((hit && hit.text) || ''),
        }
      }
      /** 把一份服务端返回铺到界面：数据 / 当前选中的那套 / 名字 / 输入框内容 */
      const showWearPrompt = (data, wanted) => {
        setWearPrompt(data)
        const picked = pickWearPrompt(data, wanted)
        setWearPromptSel(picked.id)
        setWearPromptName(picked.name)
        setWearPromptText(picked.text)
      }

      /** 拉一次提示词（含已存的几套）。keepSel = 保持正在看的那一套（保存 / 切换后用返回的那份重铺） */
      const loadWearPrompt = async (keepSel) => {
        setWearPromptErr('')
        try {
          const data = await host.call('outfit-prompt', { gameId })
          if (!data) { setWearPromptErr('宿主没返回内容'); return }
          showWearPrompt(data, keepSel || '')
        } catch (error) {
          const text = String((error && error.message) || error)
          setWearPromptErr(/outfit-prompt/.test(text)
            ? text + '。宿主那边还没加载到这个接口 —— 从托盘「退出 DeepSeek Harness」重开一次就好'
            : text)
        }
      }

      const wearPromptAction = async (kind, args) => {
        setWearPromptBusy(kind)
        setWearPromptMsg('')
        try {
          const res = kind === 'reset'
            ? await host.call('outfit-prompt-reset', { gameId, ...(args || {}) })
            : await host.call('outfit-prompt-' + kind, { gameId, ...(args || {}) })
          if (res && res.ok === false) {
            setWearPromptMsg(String(res.error || '没存上'))
            if (res.presets) showWearPrompt(res, res.activeId || '')
            return
          }
          if (res) showWearPrompt(res, res.activeId || 'builtin')
          setWearPromptMsg(kind === 'reset' ? '已恢复默认（内置那份）'
            : kind === 'use' ? '已切换，下一层结算就用这套'
              : kind === 'delete' ? '已删除'
                : '已保存，下一层结算就用这套')
        } catch (error) {
          const text = String((error && error.message) || error)
          setWearPromptMsg('失败：' + (/outfit-prompt/.test(text)
            ? text + '。宿主还没加载到这个接口，从托盘退出重开一次'
            : text))
        } finally {
          setWearPromptBusy('')
        }
      }
      const wearToggle = async (next) => {
        setWearBusy(true)
        setWearMsg('')
        setWearOn(next)
        try {
          const res = await host.call('outfit-set', { gameId, on: next })
          // 回的是「文件里现在是什么」，照入参回的话开关会跟实际相反
          if (res && res.ok) setWearOn(res.on === true)
          else if (res && res.error) setWearMsg(String(res.error))
        } catch (error) {
          setWearMsg('存不上：' + ((error && error.message) || error))
        } finally {
          setWearBusy(false)
        }
      }
      // ---- 人物列表排序 ----
      // 默认「女的在前」：这一页最常干的事是标女性角色的胸口、给没立绘的人定性别，
      // 男的混在中间要往下翻。选择记在自己的浏览器里，不动任何数据文件。
      const [peopleSort, setPeopleSort] = useState(() => peopleSortLoad())
      const pickSort = (id) => {
        setPeopleSort(id)
        peopleSortSave(id)
      }
      /** 名单默认只摊开前几个：九个人一人一张卡，下面的开关全被推到两屏之外。 */
      const [peopleMore, setPeopleMore] = useState(false)
      /** 一个位置值夹进后端给的取值范围。前端不自己定上下限，副本迟早跟后端对不上。 */
      const fxClamp = (spot) => {
        const ranges = (fx && fx.ranges) || { cy: [15, 65], cx: [30, 70], rx: [8, 60] }
        const fit = (value, range) => Math.min(range[1], Math.max(range[0], Math.round(value * 10) / 10))
        return { cy: fit(spot.cy, ranges.cy), cx: fit(spot.cx, ranges.cx), rx: fit(spot.rx, ranges.rx) }
      }
      /** 存一次，把后端回的整份快照换到界面上（后端也顺手换了前端那份缓存）。 */
      const fxSend = async (patch) => {
        setFxBusy('save')
        try {
          const res = await host.call('figure-fx', patch)
          if (res && res.ok) {
            setFx(res)
            figureFxBook = res
            setFxMsg('')
            try { window.dispatchEvent(new CustomEvent(VN_FIGURE_FX_EVENT)) } catch (error) { void error }
          } else if (res && res.error) {
            setFxMsg(String(res.error))
          }
        } catch (error) {
          setFxMsg('存不上：' + ((error && error.message) || error))
        } finally {
          setFxBusy('')
        }
      }
      /**
       * 先把位置记在界面上（点了立刻看到光斑动），停手 240 毫秒再写盘。
       *
       * `image` 是这张图在立绘索引里的键（`校服:joy` / `joy`，默认套的图不带冒号）。
       * 标定按**图**存：2.52.3 之前按服装套存，可同一套里换个动作（抱臂、侧身、特写）
       * 胸线就能差十来个点，一套共用一份必然有一半是歪的。没传 image 时仍按套存
       * —— 那是给「整套兜底」用的入口，老数据也走这条。
       */
      const fxSpotPush = (name, spot, outfit, image) => {
        const slot = String(outfit || '')
        const pic = String(image || '')
        const key = fxSpotKey(pic, slot)
        const clean = fxClamp(spot)
        setFx((current) => {
          if (!current) return current
          const people = { ...(current.people || {}) }
          const table = { ...(people[name] || {}) }
          table[key] = clean
          people[name] = table
          return { ...current, people }
        })
        // 防抖按「人 + 这张图」分：连着点两张不同的图，不该互相把对方的写盘取消掉
        const timerKey = name + '|' + key
        clearTimeout(fxTimers.current[timerKey])
        fxTimers.current[timerKey] = setTimeout(() => {
          fxSend({ person: name, image: pic, outfit: slot, spot: clean })
        }, 240)
      }
      /** 幅度 / 快慢两个滑条。拖一次 input 会来几十个事件，停手 260 毫秒才写一次盘。 */
      const fxSlider = (label, key, range, step, unit, digits) => {
        const value = typeof fx[key] === 'number' ? fx[key] : range[0]
        return h('label', {
          style: { display: 'flex', alignItems: 'center', gap: '7px', color: '#9aa4b6', fontSize: '12px' },
        },
          // label 给固定宽度（2.53.0）：四个滑条分两行，「一起一落」和「一下」字数不一样，
          // 不给宽度的话两行的滑条起点会差二十来像素，看着像没对齐。
          h('span', { style: { minWidth: '52px' } }, label),
          h('input', {
            type: 'range',
            min: range[0],
            max: range[1],
            step,
            value,
            style: { width: '132px', accentColor: '#7cb2ff' },
            onChange: (event) => {
              const next = Number(event.target.value)
              setFx((current) => (current ? { ...current, [key]: next } : current))
              clearTimeout(fxTimers.current['@' + key])
              fxTimers.current['@' + key] = setTimeout(() => { fxSend({ [key]: next }) }, 260)
            },
          }),
          h('span', { style: { color: '#cfd8e6', minWidth: '48px', fontVariantNumeric: 'tabular-nums' } },
            value.toFixed(digits) + unit),
        )
      }
      /**
       * 这个人**所有**能用的图 —— 不只一张。
       *
       * 一个人常有六七个表情、还可能带两三套衣服（键写成 `校服:joy`）。标定面板要把它们
       * 全列出来：有的表情图构图差很多（`小艾_angry.png` 是 1:1 的方图，其余是 899×1600 的
       * 全身像），只给一张代表，用户标完切到别的表情又会觉得偏 —— 那就挑那张重新点一次。
       *
       * 优先用 `people` 已经归并出来的立绘槽（`row.figure`）—— 那一路已经把「小艾」和
       * 「小艾·示例」认成一个人了，简写不会变成两个条目。没有专属立绘的人（教习、摊主…）
       * 舞台上用的是「路人 / 性别」里按名字恒定的一张，这里用同一个函数取，保证
       * 「你看到的那张脸」就是「舞台上那张脸」。
       *
       * ⚠️ 2.49.3：`row.figure` **只是第一张**，不是全部。同一个人的图可能被文件名拆进
       * 两个槽（`小艾·示例.webp` + `小艾_angry.png`），所以这里按「同一个人」把所有槽并起来，
       * 和后端 `figureOf` 数张数用的是同一条规则 —— 否则面板上会出现
       * 「行上写 2 张、下面只有 1 张能选」。
       */
      const fxArtsOf = (row) => {
        const api = uiNow()
        const toUrl = (file) => {
          if (!file) return ''
          try { return api && typeof api.assetUrl === 'function' ? api.assetUrl(file) : '' } catch (error) { return '' }
        }
        const figures = (figs && figs.figures) || {}
        const queries = [row.name].concat(row.aliases || [])
        // 一个人可能**散在好几个立绘槽里**：`小艾·示例.webp` 是一个槽，`小艾_angry.png`
        // 是另一个（文件名不同 = 索引里两个键）。后端数「立绘 2 张」时就是把同名的槽并起来
        // 数的（`figureOf` 里那段 Set），面板必须用同一套认法 —— 2.49.2 之前这里只取
        // `row.figure` 那一个槽，于是行上写「立绘 2 张」、下面只给一张能选（用户 2.49.3 反馈）。
        const matched = Object.keys(figures).filter((key) => queries.some((one) => fxSamePerson(key, one)))
        // 自己那一槽先遍历（最终顺序下面还会按「默认套 + 默认表情」再排一次）。
        const primary = String(row.figure || '')
        const slots = primary && figures[primary]
          ? [primary].concat(matched.filter((key) => key !== primary))
          : matched
        const list = []
        const seen = new Set()
        for (const slot of slots) {
          const moods = figures[slot]
          if (!moods) continue
          const keys = Object.keys(moods).filter((key) => moods[key])
          // 默认套在前（键里没有冒号的），套里的图在后
          const ordered = keys.filter((key) => key.indexOf(':') < 0)
            .concat(keys.filter((key) => key.indexOf(':') >= 0))
          for (const key of ordered) {
            const url = toUrl(moods[key])
            // 同一个文件被两个槽看到时只留一次（别名并进来以后很常见）
            if (!url || seen.has(url)) continue
            seen.add(url)
            const cut = key.indexOf(':')
            list.push({
              url,
              // 立绘索引里那个原始键（`校服:joy` / `joy`）。胸口位置就存在这个键上 ——
              // 存「第几张图」不行（换套就变），存「套」也不行（同一套里动作不同位置不同）。
              key,
              outfit: cut < 0 ? '' : key.slice(0, cut),
              mood: fxMoodLabel(cut < 0 ? key : key.slice(cut + 1)),
              // 这张图挂在哪个名字下。两个槽画的都是她，但构图可能差很多
              // （`小艾_angry.png` 是 1:1 特写），缩略图的悬停提示要能说清是哪张。
              who: slot,
            })
          }
        }
        // 跨槽排序：**「默认套 + 默认表情」那张排最前**。一个人常是「全身默认图 + 一张 1:1 特写」
        // 两个槽（`小艾·示例.webp` / `小艾_angry.png`），打开面板该先看到全身那张 ——
        // 构图规整、标一次就够；先落在特写上，标出来的位置对全身图是错的。
        // 稳定排序：同一档内保持「自己那一槽优先、套里的图在后」的原顺序。
        const fxRank = (one) => (one.outfit ? 2 : 0) + (one.mood === '默认' ? 0 : 1)
        list.sort((a, b) => fxRank(a) - fxRank(b))
        if (list.length) return { list, generic: false, slot: primary || slots[0] || '' }
        const fallback = typeof genericFigure === 'function' ? genericFigure(row.name, row.gender) : ''
        return fallback
          ? { list: [{ url: fallback, outfit: '', mood: '通用脸', who: row.name }], generic: true, slot: '' }
          : { list: [], generic: false, slot: '' }
      }
      useEffect(() => {
        let alive = true
        if (!figureFxSnapshot()) figureFxReload()
        figureFxReload().then((res) => { if (alive && res) setFx(res) }).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:4711）：', __err) })
        return () => {
          alive = false
          Object.keys(fxTimers.current).forEach((key) => clearTimeout(fxTimers.current[key]))
        }
      }, [])

      const load = useCallback(async () => {
        if (!host) return
        try {
          // 立绘清单跟人物一起读：标定面板长在每个人那一行里，缺图就是一行空框。
          // `/figures` 读不到不算错误（这张卡可能就没放立绘），照常出人物列表。
          const [result, figRes] = await Promise.all([
            host.call('people', { gameId }),
            host.call('figures', { gameId }).catch(() => null),
          ])
          setData(result || null)
          setFigs(figRes || null)
          // 通用立绘池顺手填一次：舞台那边是「加载立绘时」才填的，控制台可能先打开，
          // 不填的话「没有专属立绘的人」在标定面板上会显示成一张空框。
          if (figRes && figRes.generic) GENERIC_POOL = figRes.generic
          // 面板自己也要用最新的表：舞台等 /scene 回来才更新，中间会闪一下旧的分组
          if (result && result.aliasTable) rememberAliases(gameId, result.aliasTable)
          setError('')
        } catch (e) {
          setError('读人物失败：' + (e && e.message ? e.message : String(e)))
        }
      }, [gameId])

      useEffect(() => { load() }, [load])

      // 舞台上的「写介绍」进来：这个人是谁要自己找一遍（正文／立绘写全名，
      // 变量里可能是简称），找到就把他的介绍编辑器直接摊开 —— 不然用户还得
      // 在几十行里再找一次「那个名字」。
      const focusName = String((props && props.focus) || '')
      const focusAt = String((props && props.focusAt) || '')
      const focusDone = useRef('')
      useEffect(() => {
        const stamp = focusAt + '|' + focusName
        if (!focusName || !data || focusDone.current === stamp) return
        focusDone.current = stamp
        const bare = (value) => {
          const text = String(value || '').trim()
          const cut = text.split('·')[0].trim()
          return (cut.length >= 2 ? cut : text).toLowerCase()
        }
        const key = bare(focusName)
        const hit = (data.people || []).find((row) => {
          if (!row || !row.name) return false
          if (row.name.toLowerCase() === focusName.toLowerCase()) return true
          const mine = bare(row.name)
          return Boolean(mine) && (mine === key || mine.startsWith(key) || key.startsWith(mine))
        })
        if (!hit) return
        setOpen('')
        setIntroOpen(hit.name)
        setDraft('')
        setIntroDraft(String((data.intros || {})[hit.name] || ''))
      }, [focusName, focusAt, data])

      /** 存一组别名（完整的一组，不是增量）。空数组 = 这个人没有别名了。 */
      const save = async (name, aliases) => {
        setBusy(name)
        setError('')
        setNotice('')
        try {
          const result = await host.call('alias-set', { gameId, name, aliases })
          if (result && result.aliasTable) rememberAliases(gameId, result.aliasTable)
          // 认人方式变了：这一局的「在场的人 / 性别表」要重算，立绘槽的合并也要重算。
          // 不喊这两声，正文里还是两个人站着 —— 用户会以为没保存。
          invalidateScenes(gameId)
          invalidateFigures()
          setOpen('')
          setDraft('')
          await load()
          setNotice(aliases.length ? '已保存：以后这些写法都算同一个人' : '已取消这个人的别名')
        } catch (e) {
          setError('没改成：' + (e && e.message ? e.message : String(e)))
        } finally {
          setBusy('')
        }
      }

      /** 存手填介绍。`value` 传空串 = 清掉，回到只显示变量里那份。 */
      const saveIntro = async (name, value) => {
        const text = value === undefined ? introDraft.trim() : value
        setBusy(name)
        setError('')
        setNotice('')
        try {
          await host.call('npc-set', { gameId, name, intro: text })
          setIntroOpen('')
          setIntroDraft('')
          await load()
          setNotice(text ? '介绍已存：舞台上点这个名字就会弹出来' : '已清空这个人的手填介绍')
        } catch (e) {
          setError('没存上：' + (e && e.message ? e.message : String(e)))
        } finally {
          setBusy('')
        }
      }

      /** 记「男 / 女」。传空串 = 回到自动（变量 + 立绘档 + 卡里的介绍）。 */
      const saveGender = async (name, value) => {
        setBusy(name)
        setError('')
        setNotice('')
        try {
          await host.call('gender-set', { gameId, name, gender: value })
          // 性别变了，这一局的「在场」要重算：舞台按性别挑路人图，不重算就还是旧那张脸。
          invalidateScenes(gameId)
          await load()
          setNotice(value
            ? '已记下：' + name + ' 是' + value + '的 —— 舞台会从「路人 / ' + value + '」那一档挑图'
            : '已改回自动判断：' + name)
        } catch (e) {
          setError('没存上：' + (e && e.message ? e.message : String(e)))
        } finally {
          setBusy('')
        }
      }

      /**
       * 存一条立绘绑定（2.54.0）。
       *
       * `slot` = `'player'` 或 NPC 的名字；`to` 传空 = 解除（回到她原来的图 / 路人脸）。
       * 存完必须喊两声：`invalidateFigures()` 让所有楼层的图谱重取（舞台换脸），
       * `invalidateScenes()` 让「这一层有谁」重算（头像、在场表跟着变）。
       * 少喊一声的表现是「面板写着已保存，台上还是旧脸」—— 用户会以为没生效。
       */
      const saveBind = async (slot, to, kind) => {
        if (!host) return
        setBindBusy(true)
        setBindMsg('')
        setError('')
        setNotice('')
        try {
          const result = await host.call('figure-bind', {
            gameId, slot, to: to || '', kind: kind || 'figure', clear: !to,
          })
          if (result && result.ok === false) throw new Error(result.error || '没存上')
          invalidateFigures()
          invalidateScenes(gameId)
          await load()
          if (to) {
            const missing = (result && Array.isArray(result.missing) ? result.missing : [])
              .filter(item => item.slot === slot || (slot === 'player' && item.slot === (data && data.player)))
            setBindMsg(missing.length
              ? '存下了，但那张图现在读不到 —— 舞台先用原来的脸，等图回来会自动挂上'
              : '已记下：换脸成功，舞台、头像、胸口标定一起用它')
          } else {
            setBindMsg('已解除：回到她原来的图（没有专属图就是路人脸）')
          }
          setBindPreview(null)
          setBindOpen('')
          setBindQuery('')
        } catch (e) {
          setBindMsg('没存上：' + (e && e.message ? e.message : String(e)))
        } finally {
          setBindBusy(false)
        }
      }

      if (error && !data) return h('div', { style: { ...cardStyle, color: '#fca5a5' } }, error)

      if (!data) return h('div', { style: { color: '#7c8798', padding: '20px 0' } }, '正在看这一局有哪些人…')

      const people = data.people || []
      // 绑定现状（2.54.0）：
      //   · `bindMap`   —— 真挂上的槽 → 来源（「小红 → 王小明」），行上写「绑的 ← 王小明」；
      //   · `bindDoc`   —— 用户存过的记录。它和 bindMap 的差就是「存了但图没了」，
      //     这种要提示重绑，不能显示成「没有立绘」（用户会以为记录丢了）。
      const bindMap = (figs && figs.bound) || {}
      const bindDoc = (figs && figs.bind) || {}
      // 主角那条存的是 `bind.player`，不在 `people` 里 —— 只查 people 会让
      // 「主角绑的图丢了」显示成「没有立绘」，记录明明还在（静默失效，必须避免）
      const bindWantOf = (name) => {
        const value = String(name || '')
        if (!value) return null
        const mine = data.player && value.toLowerCase() === String(data.player).toLowerCase()
        if (mine && bindDoc.player) return bindDoc.player
        return (bindDoc.people || {})[value] || null
      }
      // 主角在 `/figures` 里的槽：名字可能只写简称（「阿明」对「阿明·示例」），
      // 用舞台那套同人规则认一遍，别因为差一个间隔号就说他「没有立绘」。
      const playerSlot = data.player
        ? (Object.keys((figs && figs.figures) || {}).find(key => fxSamePerson(key, data.player)) || '')
        : ''
      const playerTable = (playerSlot && figs && figs.figures) ? (figs.figures[playerSlot] || {}) : {}
      const playerCount = Object.keys(playerTable).length
      // 主角的「行」：胸口标定和换脸都拿它当入参，跟 NPC 那些行同形
      const playerRow = data.player
        ? {
            name: data.player,
            aliases: [],
            gender: data.playerGender || '',
            figure: playerSlot,
            moods: playerCount,
            vars: [],
            inPool: false,
            isPlayer: true,
          }
        : null
      const merged = people.filter(item => item.aliases.length > 0).length
      const ignored = Array.isArray(data.ignored) ? data.ignored : []

      const [sortKey, sortDir] = String(peopleSort || '').split(':')
      // 方向读不出来就交给 fxSortPeople 用该依据的默认（名字档是 A→Z，另外两档是多的在前）
      const ordered = fxSortPeople(people, sortKey, sortDir === 'asc' ? false : (sortDir === 'desc' ? true : undefined))
      // 默认只摊开前 6 个；要找人点「展开其余 N 人」。正在编辑的那个人一定在展开区里
      // （他是被点出来的，点之前就在屏幕上），所以收起时把三个编辑器一起关掉。
      const PEOPLE_SHOW = 6
      const shown = peopleMore ? ordered : ordered.slice(0, PEOPLE_SHOW)
      const hiddenCount = Math.max(0, ordered.length - PEOPLE_SHOW)

      const chipStyle = (color) => ({
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        padding: '1px 7px',
        borderRadius: '999px',
        border: '1px solid ' + (color ? color.border : 'rgba(255,255,255,.16)'),
        color: color ? color.color : '#9aa6b6',
        fontSize: '11.5px',
        lineHeight: '18px',
        background: 'rgba(255,255,255,.03)',
      })
      const tagStyle = { fontSize: '11.5px', color: '#7c8798' }
      // 「上抬 / 微颤」那两个字的小标签：宽度对齐（4 个字的位置留给更长的「一起一落」）。
      const fxGroupLabel = { fontSize: '12px', color: '#9aa4b6', minWidth: '26px', fontWeight: 600 }

      const addBox = (row) => {
        const others = people
          .filter(item => item.name !== row.name)
          .filter(item => !row.aliases.some(alias => alias.toLowerCase() === item.name.toLowerCase()))
        const query = draft.trim().toLowerCase()
        const hits = (query ? others.filter(item => item.name.toLowerCase().includes(query)) : others).slice(0, 10)
        return h('div', { style: editorBox },
          h('div', { style: hintLine },
            '把它们并成一个人：并进来以后，正文里写这些名字都算「' + row.name + '」，',
            '立绘和声音也共用这一份。原来自带别名的人会连它的别名一起并过来。'),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '7px', flexWrap: 'wrap' } },
            h('input', {
              style: { ...inputStyle, flex: '1 1 180px', minWidth: '140px' },
              value: draft,
              placeholder: '另一个写法，例如 Amy / 小艾·V',
              onChange: (event) => setDraft(event.target.value),
              onKeyDown: (event) => {
                if (event.key !== 'Enter') return
                const value = draft.trim()
                if (!value) return
                save(row.name, row.aliases.concat([value]))
              },
            }),
            h('button', {
              type: 'button',
              style: btn(true, busy === row.name || !draft.trim()),
              disabled: busy === row.name || !draft.trim(),
              onClick: () => save(row.name, row.aliases.concat([draft.trim()])),
            }, '合并进来'),
          ),
          hits.length
            ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '5px', marginTop: '8px' } },
                h('span', { style: { ...tagStyle, marginRight: '2px' } }, '这局里出现过的：'),
                hits.map(item => h('button', {
                  key: 'p-' + item.name,
                  type: 'button',
                  title: '并进「' + row.name + '」',
                  style: { ...chipStyle({ color: '#93c5fd', border: 'rgba(96,165,250,.45)' }), cursor: 'pointer', fontFamily: 'inherit' },
                  disabled: busy === row.name,
                  onClick: () => save(row.name, row.aliases.concat([item.name])),
                }, item.name)))
            : h('div', { style: { ...tagStyle, marginTop: '8px' } },
                others.length ? '没有匹配的名字，直接打字也一样。' : '这局里没有别的名字了。'),
        )
      }

      /** 一行上的小状态：标过没有、是不是设了「不动」。按钮文案和标定面板共用同一套判断。 */
      const fxBrief = (row) => {
        const peopleTable = (fx && fx.people) || {}
        const table = peopleTable[fxFindName(peopleTable, row.name)] || null
        const stills = (fx && fx.still) || {}
        const stillTable = stills[fxFindName(stills, row.name)] || null
        const offs = (fx && fx.off) || {}
        // 「标过」= 这个人名下有任何一套服装的位置，或者有某张图被单独设了「不动」（2.56.3）——
        // 两样都是在标定面板里做的事，行上要看得出来已经调过。
        return {
          marked: Boolean((table && Object.keys(table).length) || (stillTable && Object.keys(stillTable).length)),
          off: Boolean(offs[fxFindName(offs, row.name)]),
        }
      }
      /**
       * 一个人的标定面板。就长在他自己那一行里 —— 摊开时这一行变高，不用跳页，
       * 也不会出现「上面一堆名字、下面一张不知道是谁的图」那种对不上号的情况。
       *
       * 2.49.0 按真机反馈改了三处：
       *   ① **虚线换成蒙版**（原来那根 1.5px 的浅蓝虚线在浅色衣服上看不见）。
       *      现在画的是一块半透明羽化光斑，和舞台那块 `mask-image` **同一套算式、同一组渐变止点**：
       *      中心最实、42% 之后开始淡、边缘完全化开。图上看到的就是实际会动的范围，
       *      不用再靠一根线去猜「边界在哪」。
       *   ② **范围能调**：8~60% 的滑条，跟着 `rx` 走；横向半径一变，纵向按 0.76 联动
       *      （舞台上就是这么算的，不给单独一项 —— 多一个滑条只是多一个能调歪的地方）。
       *   ③ **多张立绘全列出来**：一个人常有六七个表情、还可能带两三套衣服，
       *      下面一排小图点哪张就在哪张上标。位置按**这一张图**存（`@校服:joy`）——
       *      同一套衣服换个动作，胸线也能差十来个点，按套共用一份必有一半是歪的（2.52.3）。
       *      没逐张标过的图，才回落到这一套 / 默认套的老标定。
       *   ④ **高度固定 420px**，宽度按图片比例算：竖的全身像 236 宽、方形的表情图 420 宽。
       *      以前是「宽固定 280 + 高度按比例」，竖图会把这一行撑到 500 高，翻到下一张又缩回去，
       *      整页跟着跳。
       */
      /**
       * 选脸面板（2.54.0）：这张卡里，这个人用谁的立绘。
       *
       * 两组候选：
       *   · **人物** —— 库里有专属立绘的人。选谁就用谁的**全套**表情和服装套（整槽替换，
       *     不是只换一张），所以她的「生气 / 开心 / 换套」都会跟着来；
       *   · **路人图** —— 没有角色名的一张图。给本来就没专属立绘的 NPC 定点一张脸用，
       *     代价是她只有这一张，舞台上有情绪变化也不会换表情（面板上写明）。
       *
       * 为什么不做「复制一张图改成她的名字」：那会多出一个独立角色，卡上一更新素材
       * 就被覆盖；有 11 个服装套时还要复制 11 份。绑定只是读图时的一次重定向。
       */
      const bindPad = (slot, label, gender, boxStyle) => {
        const figures = (figs && figs.figures) || {}
        const generic = (figs && figs.generic) || { all: [], 男: [], 女: [], 通用: [] }
        const bound = (figs && figs.bound) || {}
        const api = uiNow()
        // 只有当前这个面板（这一个人）的预览才显示；换人时旧预览自动作废
        const previewGroup = bindPreview && bindPreview.slot === slot && Array.isArray(bindPreview.items)
          && bindPreview.items.length ? bindPreview : null
        const previewIndex = previewGroup
          ? Math.min(Math.max(Number(previewGroup.index) || 0, 0), previewGroup.items.length - 1)
          : 0
        const preview = previewGroup ? previewGroup.items[previewIndex] || null : null
        const previewTotal = previewGroup ? previewGroup.items.length : 0
        // 翻一张：首尾循环；只在当前这一组里转，绝不跨组 / 跨筛选条件
        const flipPreview = (step) => {
          if (!previewGroup || previewTotal < 2) return
          const next = (previewIndex + step + previewTotal) % previewTotal
          setBindMsg('')
          setBindPreview({ ...previewGroup, index: next })
        }
        const toUrl = (file) => {
          if (!file) return ''
          try { return api && typeof api.assetUrl === 'function' ? api.assetUrl(file) : '' } catch (error) { return '' }
        }
        // 封面取「默认套 + 默认表情」那张：构图最规整，缩略图不会是一张特写
        const coverOf = (moods) => {
          const keys = Object.keys(moods || {}).filter(key => moods[key])
          const plain = keys.filter(key => key.indexOf(':') < 0)
          const pick = plain.indexOf('默认') >= 0 ? '默认' : (plain[0] || keys[0] || '')
          return pick ? toUrl(moods[pick]) : ''
        }
        const query = bindQuery.trim().toLowerCase()
        const people = Object.keys(figures)
          // 不能用「自己」当候选：那等于没绑，还会在库里凭空多一条自己指自己的记录
          .filter(name => name.toLowerCase() !== String(label || '').toLowerCase())
          .filter(name => !query || name.toLowerCase().includes(query))
          .map(name => ({ name, cover: coverOf(figures[name]), count: Object.keys(figures[name] || {}).length }))
          .filter(item => item.cover)
          .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'))

        const sex = String(gender || '').trim()
        // 默认落在她性别那一档；性别未定就用通用档（跟舞台发路人脸的口径一致）
        const poolKey = bindPool || (sex === '女' || sex === '男' ? sex : '通用')
        const pool = (generic[poolKey] || []).map(url => toUrl(url)).filter(Boolean)

        const now = bound[label] || ''
        const bind = (figs && figs.bind) || {}
        const want = slot === 'player' ? (bind.player || null) : ((bind.people || {})[slot] || null)
        // 存了但没挂上：图被删 / 改名。要说清是「记录还在、图没了」，不是「你没绑」
        const broken = want && !now ? want.to : ''

        const nameRow = { fontSize: '11px', color: '#c6d0de', lineHeight: '1.3', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
        const tile = (item, list, index) => h('button', {
          type: 'button',
          key: 'bind-' + item.url,
          title: item.title || '',
          disabled: bindBusy,
          style: {
            position: 'relative',
            display: 'flex',
            flexDirection: 'column',
            gap: '3px',
            alignItems: 'stretch',
            width: '100%',
            padding: '3px',
            borderRadius: '7px',
            cursor: bindBusy ? 'default' : 'pointer',
            fontFamily: 'inherit',
            border: '1px solid ' + (item.active ? 'rgba(110,168,255,.85)' : 'rgba(255,255,255,.10)'),
            background: item.active ? 'rgba(110,168,255,.16)' : 'rgba(0,0,0,.28)',
            opacity: bindBusy ? 0.6 : 1,
          },
          // 2.60.0：单击先看大图，不直接保存；保存走大图里的「用这张」
          // 2.61.0：把这一组（筛过的）候选一起带上，大图里才能翻下一张
          onClick: () => {
            setBindMsg('')
            const group = Array.isArray(list) ? list : [item]
            const at = Math.max(0, group.indexOf(item))
            setBindPreview({
              slot,
              index: Number.isInteger(index) ? index : at,
              items: group.map(one => ({
                url: one.url, label: one.label, hint: one.hint || '',
                to: one.to, kind: one.kind, title: one.title || '',
              })),
            })
          },
        },
          h('div', { style: { height: '88px', background: '#0b0e14', borderRadius: '5px', overflow: 'hidden' } },
            h('img', {
              src: item.url,
              alt: '',
              style: { width: '100%', height: '100%', objectFit: 'contain', display: 'block' },
            }),
          ),
          h('div', { style: nameRow }, item.label),
          item.hint ? h('div', { style: { fontSize: '10px', color: '#7c8798' } }, item.hint) : null,
        )

        const groupTitle = (text, extra) => h('div', {
          style: { display: 'flex', alignItems: 'center', gap: '8px', margin: '10px 0 6px' },
        },
          h('span', { style: { fontSize: '11.5px', color: '#9aa4b6', fontWeight: 600 } }, text),
          extra || null,
        )
        const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(74px,1fr))', gap: '6px' }
        // 当前这一屏真正显示出来的候选（人物：按搜索词筛过 + 排序；路人图：按男/女/通用档筛过）。
        // 大图翻页就翻这两组，顺序与缩略图完全一致。
        const figureItems = people.slice(0, 120).map(item => ({
          url: item.cover,
          label: item.name,
          hint: item.count + ' 张',
          to: item.name,
          kind: 'figure',
          active: Boolean(now) && now.toLowerCase() === item.name.toLowerCase(),
          title: '用「' + item.name + '」的全套立绘（' + item.count + ' 张）',
        }))
        const poolItems = pool.slice(0, 120).map(url => ({
          url,
          label: url.split('/').slice(-1)[0].replace(/\.[^.]+$/, ''),
          to: url,
          kind: 'pool',
          active: Boolean(now) && now === url,
          title: '把这张定给她（只有这一张，不会换表情）',
        }))
        // 图片两侧的翻页箭头（只在多于一张时出现）
        const navBtn = (text, title, key, side, onClick) => h('button', {
          type: 'button',
          key,
          title,
          'aria-label': title,
          disabled: bindBusy,
          style: {
            position: 'absolute', top: '50%', transform: 'translateY(-50%)', [side]: '6px',
            width: '32px', height: '48px', borderRadius: '8px', padding: 0,
            border: '1px solid rgba(255,255,255,.18)', background: 'rgba(10,14,21,.78)',
            color: '#dbe6f5', fontSize: '22px', lineHeight: '1',
            cursor: bindBusy ? 'default' : 'pointer', opacity: bindBusy ? 0.45 : 1,
            display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'inherit',
          },
          onClick: (event) => { if (event && event.stopPropagation) event.stopPropagation(); onClick() },
        }, text)

        return h('div', { style: { ...editorBox, marginTop: '8px', ...(boxStyle || {}) } },
          h('div', { style: hintLine },
            '选一张脸给她用。选「人物」＝ 用那个人的整套表情和服装套；选「路人图」＝ 只有这一张，'
            + '舞台上不会换表情。绑定不改素材库，解除就回到原来的图。'
            + '点候选先看大图，再按「用这张」才保存。'),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '7px', marginTop: '7px', flexWrap: 'wrap' } },
            h('input', {
              style: { ...inputStyle, flex: '1 1 180px', minWidth: '140px' },
              value: bindQuery,
              placeholder: '找人的名字…',
              onChange: (event) => setBindQuery(event.target.value),
            }),
            now
              ? h('span', { style: chipStyle({ color: '#a7f3d0', border: 'rgba(52,211,153,.38)' }) }, '现在 ← ' + now)
              : (want ? null : h('span', { style: { fontSize: '11.5px', color: '#8b97a8' } }, '现在：没有专属立绘（路人脸）')),
            broken
              ? h('span', { style: chipStyle({ color: '#fcd34d', border: 'rgba(252,211,77,.45)' }) }, '绑的「' + broken + '」现在读不到')
              : null,
          ),

          groupTitle('人物 · 用谁的整套立绘', h('span', { style: { fontSize: '11px', color: '#6f7c8f' } }, people.length + ' 个可选')),
          people.length
            ? h('div', { style: { ...grid, maxHeight: '284px', overflowY: 'auto', paddingRight: '2px' } },
                figureItems.map((item, index) => tile(item, figureItems, index)))
            : h('div', { style: { ...hintLine, color: '#6f7c8f' } },
                query ? '没有名字里带「' + bindQuery.trim() + '」的人' : '库里还没有任何带角色名的立绘'),

          groupTitle('路人图 · 只有这一张',
            h('span', { style: { display: 'inline-flex', gap: '3px' } },
              ['男', '女', '通用'].map(key => h('button', {
                type: 'button',
                key: 'pool-' + key,
                style: {
                  ...chipStyle(poolKey === key ? { color: '#93c5fd', border: 'rgba(96,165,250,.55)' } : null),
                  cursor: 'pointer', fontFamily: 'inherit',
                  background: poolKey === key ? 'rgba(96,165,250,.16)' : 'rgba(255,255,255,.03)',
                },
                onClick: () => setBindPool(key),
              }, key)))),
          pool.length
            ? h('div', { style: { ...grid, maxHeight: '248px', overflowY: 'auto', paddingRight: '2px' } },
                poolItems.map((item, index) => tile(item, poolItems, index)))
            : h('div', { style: { ...hintLine, color: '#6f7c8f' } }, '「路人 / ' + poolKey + '」这一档还是空的'),

          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '9px', flexWrap: 'wrap' } },
            h('button', {
              type: 'button',
              style: btn(false, bindBusy),
              disabled: bindBusy || !want,
              onClick: () => saveBind(slot, ''),
            }, '不绑（回到原来的）'),
            h('span', { style: { ...tagStyle, flex: '1 1 auto' } },
              bindBusy ? '正在存…' : (bindMsg || '绑完立刻生效，不用重启')),
            h('button', {
              type: 'button',
              style: btn(false, bindBusy),
              onClick: () => { setBindOpen(''); setBindQuery('') },
            }, '收起'),
          ),

          // 大图预览（2.60.0）：点候选后先看大图再决定。点空白 / Esc / 取消都只是关掉，
          // 不会保存；只有「用这张」才调 saveBind。
          preview
            ? h('div', {
                key: 'bind-preview',
                style: {
                  position: 'fixed', inset: 0, zIndex: 10000,
                  background: 'rgba(6,9,13,.9)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  padding: '16px', boxSizing: 'border-box',
                },
                title: '点空白处或按 Esc 关掉（不保存）',
                onClick: () => setBindPreview(null),
              },
                h('div', {
                  style: {
                    display: 'flex', flexDirection: 'column', gap: '10px',
                    maxWidth: '94vw', maxHeight: '94vh', boxSizing: 'border-box',
                    padding: '14px 16px', borderRadius: '12px',
                    background: '#111722', border: '1px solid rgba(255,255,255,.14)',
                    boxShadow: '0 18px 50px rgba(0,0,0,.55)',
                  },
                  onClick: (event) => event.stopPropagation(),
                },
                  h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap' } },
                    h('span', { style: { fontSize: '14px', fontWeight: 600, color: '#e5edf8' } }, preview.label),
                    preview.hint
                      ? h('span', { style: { fontSize: '11.5px', color: '#7c8798' } }, preview.hint)
                      : null,
                    h('span', { style: { flex: '1 1 auto' } }),
                    previewTotal > 1
                      ? h('span', {
                          style: {
                            fontSize: '11.5px', color: '#8fb8ff',
                            border: '1px solid rgba(143,184,255,.35)', borderRadius: '999px', padding: '2px 9px',
                          },
                        }, (previewIndex + 1) + ' / ' + previewTotal + ' 张')
                      : null,
                  ),
                  h('div', {
                    style: {
                      position: 'relative',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                      background: '#0b0e14', borderRadius: '8px', padding: '8px',
                      minWidth: 'min(78vw, 420px)',
                    },
                  },
                    previewTotal > 1
                      ? navBtn('‹', '上一张（← 方向键）', 'bind-prev', 'left', () => flipPreview(-1))
                      : null,
                    h('img', {
                      src: preview.url,
                      alt: preview.label,
                      style: {
                        display: 'block', maxWidth: 'min(86vw, 760px)', maxHeight: '68vh',
                        width: 'auto', height: 'auto', objectFit: 'contain',
                      },
                    }),
                    previewTotal > 1
                      ? navBtn('›', '下一张（→ 方向键）', 'bind-next', 'right', () => flipPreview(1))
                      : null,
                  ),
                  preview.title
                    ? h('div', { style: { fontSize: '11.5px', color: '#8b97a8', lineHeight: 1.6 } }, preview.title)
                    : null,
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                    h('button', {
                      type: 'button',
                      style: btn(true, bindBusy),
                      disabled: bindBusy,
                      onClick: () => saveBind(previewGroup.slot, preview.to, preview.kind),
                    }, bindBusy ? '正在存…' : '用这张'),
                    h('button', {
                      type: 'button',
                      style: btn(false, bindBusy),
                      disabled: bindBusy,
                      onClick: () => setBindPreview(null),
                    }, '取消'),
                    bindMsg
                      ? h('span', {
                          style: {
                            fontSize: '11.5px', flex: '1 1 auto',
                            color: bindMsg.indexOf('没存上') === 0 ? '#fca5a5' : '#a7f3d0',
                          },
                        }, bindMsg)
                      : h('span', { style: { fontSize: '11.5px', color: '#6f7c8f', flex: '1 1 auto' } },
                          previewTotal > 1
                            ? '翻的是当前筛出来的这组（' + previewTotal + ' 张）；按 ← → 也能翻，Esc / 点空白关掉不保存'
                            : '看清楚了再选；按 Esc 或点空白处也能关掉，不会保存'),
                  ),
                ),
              )
            : null,
        )
      }

      const fxPad = (row, boxStyle) => {
        const arts = fxArtsOf(row)
        const list = (arts && arts.list) || []
        const picked = list.find((one) => one.url === fxArt) || list[0] || null
        // 两张图来自不同的名字槽（小艾·示例 / 小艾）：缩略图上要说清是哪一张。
        const manyWho = new Set(list.map((one) => one.who)).size > 1
        // 位置按**图**存；这张图的套名只用来找上一级兜底。
        const slot = picked ? picked.outfit : ''
        const pic = picked ? String(picked.key || '') : ''
        const peopleTable = (fx && fx.people) || {}
        const key = fxFindName(peopleTable, row.name) || row.name
        const table = peopleTable[key] || {}
        const found = fxSpotFind(table, pic, slot)
        const doneCount = list.filter((one) => Boolean(table['@' + String(one.key || '')])).length
        const spot = (found && found.spot) || (fx && fx.defaults) || { cy: 32, cx: 50, rx: 17 }
        // 只有「这一张图自己标过」才算标过；用着套级 / 默认套的老标定要如实说
        const marked = Boolean(found && found.level === 'image')
        const level = found ? found.level : 'none'
        const offs = (fx && fx.off) || {}
        const off = Boolean(offs[fxFindName(offs, row.name) || row.name])
        // 2.56.3：这一张图自己是不是被设成「不动」（背面 / 侧面这种某个姿势动起来难看）。
        // 按图存（`@图键`）：同一个人换个表情照常动，不是整个人关掉。
        const stills = (fx && fx.still) || {}
        const stillKey = fxFindName(stills, row.name)
        const stillTable = stillKey ? stills[stillKey] : null
        const imgStill = Boolean(pic && stillTable && stillTable['@' + pic] === true)
        // 宽 = 高 × 图片比例。比例没量到就先按这套素材最常见的 0.562（899×1600），
        // 量到之后一次重渲染就对了 —— 不会出现「点了半天对不上」那种窗口。
        //
        // **不夹宽度**：这一格必须和图片严丝合缝，点击换算和蒙版百分比都以它为准。
        // 一旦为了「别太宽」给它加下限/上限，图在里面就会被 letterbox，点在 32% 就不等于
        // 图片的 32% —— 与其画歪，不如按真实比例给（比例本身离谱就退回兜底值）。
        const sane = fxAr > 0.2 && fxAr < 3
        const ratio = sane ? fxAr : 0.5625
        const shotW = Math.round(FX_SHOT_H * ratio)
        const ranges = (fx && fx.ranges) || { rx: [8, 60] }
        const push = (next) => fxSpotPush(row.name, { cy: spot.cy, cx: spot.cx, rx: spot.rx, ...next }, slot, pic)
        const nudge = (dcy, dcx) => push({ cy: spot.cy + dcy, cx: spot.cx + dcx })
        const stepBtn = (text, title, onClick) => h('button', {
          type: 'button',
          title,
          style: {
            font: '13px/1 inherit', color: '#a9b4c4', background: '#161c27',
            border: '1px solid #232a38', borderRadius: '5px',
            padding: '6px 10px', cursor: 'pointer',
          },
          onClick,
        }, text)
        return h('div', { style: { ...editorBox, marginTop: '8px', ...(boxStyle || {}) } },
          // 顶部一行：报现在标的是**哪一张**（第几张图、哪套、什么表情）
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '8px' } },
            h('span', { style: { fontSize: '12px', color: '#8b97a8' } },
              list.length > 1
                ? '她有 ' + list.length + ' 张图，点下面那张就在那张上标：'
                : '她这张图：'),
            picked && slot
              ? h('span', { style: chipStyle({ color: '#fcd34d', border: 'rgba(252,211,77,.45)' }) }, '服装套「' + slot + '」')
              : null,
            picked
              ? h('span', { style: chipStyle({ color: '#a7f3d0', border: 'rgba(52,211,153,.38)' }) },
                  '正在标：' + picked.mood + (picked.outfit ? '' : '（默认套）'))
              : null,
            // 进度条式的提示：六七个表情逐张标的时候，得知道还剩几张没标。
            // 只数「这张图自己」标过的，套级 / 默认套的回落不算 —— 那些不是「标过了」。
            list.length > 1
              ? h('span', { style: { fontSize: '11.5px', color: doneCount >= list.length ? '#86efac' : '#8b97a8' } },
                  '已标 ' + doneCount + ' / ' + list.length + ' 张')
              : null,
          ),

          h('div', { style: { display: 'flex', gap: '18px', alignItems: 'flex-start', flexWrap: 'wrap' } },
            h('div', { style: { flex: '0 0 auto', display: 'flex', flexDirection: 'column', gap: '7px', width: shotW + 'px' } },
              picked
                ? h('div', {
                    title: off
                      ? '这个人现在设为「不动」'
                      : (imgStill ? '这一张已设为「不动」（舞台不会动）；换别的表情照常标' : '在她胸口最鼓的地方点一下'),
                    style: {
                      position: 'relative',
                      width: shotW + 'px',
                      height: FX_SHOT_H + 'px',
                      overflow: 'hidden',
                      background: '#0b0e14',
                      border: '1px solid ' + (imgStill ? '#7a5a1f' : (marked ? '#2f5c96' : '#212838')),
                      borderRadius: '8px',
                      cursor: off ? 'not-allowed' : 'crosshair',
                      opacity: off ? 0.45 : 1,
                    },
                    onClick: (event) => {
                      if (off) return
                      const el = event.currentTarget
                      const w = el.clientWidth
                      const hgt = el.clientHeight
                      if (!w || !hgt) return
                      const box = el.getBoundingClientRect()
                      // 用 clientWidth/Height + clientLeft/Top：把 1px 边框刨掉，
                      // 点在图的最下沿就是 100%，不会变成 99%。
                      const cy = Math.min(100, Math.max(0,
                        Math.round(((event.clientY - box.top - el.clientTop) / hgt) * 100)))
                      const cx = Math.min(100, Math.max(0,
                        Math.round(((event.clientX - box.left - el.clientLeft) / w) * 100)))
                      push({ cy, cx })
                    },
                  },
                    h('img', {
                      src: picked.url,
                      alt: '',
                      style: { width: '100%', height: '100%', objectFit: 'contain', display: 'block' },
                      // 量真实比例 → 决定这一格多宽。高度是固定的，所以面板不会跟着图的比例变高变矮。
                      onLoad: (event) => {
                        const img = event && event.currentTarget
                        if (!img || !img.naturalWidth || !img.naturalHeight) return
                        const next = Math.round((img.naturalWidth / img.naturalHeight) * 1000) / 1000
                        if (!(next > 0)) return
                        setFxAr((current) => (current === next ? current : next))
                      },
                    }),

                    // ---- 半透明光斑：这就是舞台上会动的那一块 ----
                    // 2.53.1 起舞台那边是位移场，作用范围 = 这个椭圆 × CHEST_WARP_SPREAD。
                    // 那个常数现在是 1.0，所以「图上画到哪儿、台上就动到哪儿」，
                    // 光圈边缘 = 位移归零的位置。改那个常数时这里不用跟着改（它按 rx 画），
                    // 但要在说明里同步，否则两边的说法会对不上。
                    h('i', {
                      'aria-hidden': 'true',
                      style: {
                        position: 'absolute',
                        inset: 0,
                        pointerEvents: 'none',
                        // 设为「不动」的这张把光斑压淡：一眼看出舞台不会动它
                        opacity: imgStill ? 0.22 : 1,
                        // 浓度是量过的：0.6 上下在白衬衫上呈青蓝、在深色外套上是亮蓝，
                        // 两头都看得清；再淡一点（0.5）纯白衣服上几乎看不出（实测色差只有 20 多）。
                        // 色相用蓝紫而不是纯蓝 —— 皮肤上的纯蓝会发灰，蓝紫更像「高亮」。
                        background: 'radial-gradient(ellipse ' + spot.rx + '% ' + (spot.rx * 0.76).toFixed(2) + '% at '
                          + spot.cx + '% ' + spot.cy + '%,'
                          + 'rgba(124,178,255,.62) 0%,rgba(124,178,255,.56) 42%,'
                          + 'rgba(124,178,255,.34) 62%,rgba(124,178,255,.12) 80%,rgba(124,178,255,0) 100%)',
                      },
                    }),
                    // 中心那一点：标定的是「圆心在哪」，有个实心点才看得出对没对准
                    h('i', {
                      'aria-hidden': 'true',
                      style: {
                        position: 'absolute',
                        left: spot.cx + '%',
                        top: spot.cy + '%',
                        width: '9px',
                        height: '9px',
                        marginLeft: '-4.5px',
                        marginTop: '-4.5px',
                        borderRadius: '50%',
                        background: 'rgba(236,246,255,.92)',
                        boxShadow: '0 0 0 1px rgba(12,18,26,.75)',
                        pointerEvents: 'none',
                      },
                    }),
                  )
                : h('div', {
                    style: {
                      width: '100%', boxSizing: 'border-box', color: '#7c8798',
                      fontSize: '12px', padding: '14px', border: '1px dashed #2a3242', borderRadius: '8px',
                    },
                  }, figs
                    ? '这个人现在没有立绘（舞台上显示的是名字首字那颗圆圈）—— 圆圈不参与微动，也就没什么可标的。'
                    : '正在读立绘清单…'),

              // 她的每一张图都列出来。超过一行的就换行，不横向滚动 ——
              // 横向滚动条会把「还有几张」藏起来，等于没列。
              list.length > 1
                ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
                    list.map((one, index) => {
                      const on = picked && one.url === picked.url
                      // 这一张自己标过没有（套级兜底不算）：缩略图上给一圈绿边，
                      // 逐张标的时候不用每张都点进去确认。
                      const ownMark = Boolean(table['@' + String(one.key || '')])
                      return h('button', {
                        key: 'art-' + index,
                        type: 'button',
                        title: (manyWho ? one.who + ' · ' : '') + (one.outfit ? one.outfit + ' · ' : '') + one.mood
                          + (ownMark ? '（已标）' : ''),
                        style: {
                          display: 'block',
                          height: '52px',
                          padding: 0,
                          background: '#0b0e14',
                          border: '1px solid ' + (on ? '#2f5c96' : (ownMark ? '#2f7d58' : '#232a38')),
                          borderRadius: '6px',
                          overflow: 'hidden',
                          cursor: 'pointer',
                          opacity: on ? 1 : 0.6,
                          flex: '0 0 auto',
                        },
                        onClick: () => {
                          if (one.url === fxArt) return
                          setFxArt(one.url)
                          // 换图 = 旧比例作废，等新图 onLoad 再量（不然方图会先按竖图的比例挤一下）
                          setFxAr(0)
                        },
                      },
                        h('img', {
                          src: one.url,
                          alt: one.mood,
                          style: { height: '100%', width: 'auto', display: 'block', objectFit: 'contain' },
                        }),
                      )
                    }),
                  )
                : null,
            ),

            h('div', { style: { flex: '1 1 260px', minWidth: '240px', maxWidth: '520px' } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                h('span', { style: { color: '#dfe4ec', fontSize: '13px' } },
                  '胸口高度 ' + spot.cy + '% · 横向 ' + spot.cx + '%'),
                marked
                  ? h('span', { style: chipStyle({ color: '#93c5fd', border: 'rgba(96,165,250,.45)' }) }, '这张已标')
                  : level === 'outfit'
                    ? h('span', { style: { fontSize: '11.5px', color: '#c9b27a' } }, '沿用这一套的标定')
                    : level === 'base'
                      ? h('span', { style: { fontSize: '11.5px', color: '#c9b27a' } }, '沿用默认套的标定')
                      : h('span', { style: { fontSize: '11.5px', color: '#7c8798' } }, '用默认值'),
                imgStill
                  ? h('span', {
                      style: chipStyle({ color: '#fcd34d', border: 'rgba(252,211,77,.48)' }),
                      title: '这一张图舞台不会让她胸口动；同一个人别的表情照常动',
                    }, '这张不动')
                  : null,
                arts && arts.generic
                  ? h('span', { style: { fontSize: '11.5px', color: '#8b97a8' } }, '通用立绘')
                  : null,
              ),
              // 范围：舞台上那团位移（2.53.1 起没有蒙版了，就是位移场衰减到零的范围）。
              // 太小的圈看着像「胸口有个点在跳」，太大又会把肩膀一起带着动 ——
              // 所以给个滑条，边拖边在左边图上看着调。
              h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '10px', flexWrap: 'wrap', color: '#9aa4b6', fontSize: '12px' } },
                h('span', null, '范围'),
                h('input', {
                  type: 'range',
                  min: ranges.rx[0],
                  max: ranges.rx[1],
                  step: 0.5,
                  value: spot.rx,
                  style: { width: '150px', accentColor: '#7cb2ff' },
                  onChange: (event) => push({ rx: Number(event.target.value) }),
                }),
                h('span', { style: { color: '#cfd8e6', minWidth: '58px', fontVariantNumeric: 'tabular-nums' } },
                  spot.rx.toFixed(1) + '%'),
                h('span', { style: { fontSize: '11.5px', color: '#6b7688' } },
                  '画面宽约 ' + Math.round(spot.rx * 2) + '%'),
              ),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '10px', flexWrap: 'wrap' } },
                h('span', { style: { fontSize: '12px', color: '#7c8798', marginRight: '2px' } }, '点不准就微调'),
                stepBtn('↑', '往上 1%', () => nudge(-1, 0)),
                stepBtn('↓', '往下 1%', () => nudge(1, 0)),
                stepBtn('←', '往左 2%', () => nudge(0, -2)),
                stepBtn('→', '往右 2%', () => nudge(0, 2)),
              ),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '10px', flexWrap: 'wrap' } },
                h('button', {
                  type: 'button',
                  style: btn(false, false),
                  onClick: () => fxSend({ person: row.name, disable: !off }),
                }, off ? '恢复微动' : '这个人不动'),
                // 2.56.3：只让这一张不动 —— 背面、侧面、抱臂这种姿势动起来难看。
                // 按图存（`@图键`），同一个人别的表情照常动；整个人不动还是上面那颗。
                picked && pic
                  ? h('button', {
                      type: 'button',
                      style: btn(false, off),
                      disabled: off,
                      title: off
                        ? '这个人现在是整体「不动」—— 先点「恢复微动」，再逐张挑哪些图要跳过'
                        : (imgStill
                            ? '让这一张恢复动（这个人别的图一直不受影响）'
                            : '只跳过这一张（背面 / 侧面这种姿势）：同一个人别的表情照常动'),
                      onClick: () => fxSend({ person: row.name, image: pic, outfit: slot, still: !imgStill }),
                    }, imgStill ? '这张恢复微动' : '这张不动')
                  : null,
                marked
                  ? h('button', {
                      type: 'button',
                      style: btn(false, false),
                      onClick: () => fxSend({ person: row.name, image: pic, outfit: slot, spot: null }),
                    }, '清除这张的标定')
                  : null,
                fxBusy === 'save'
                  ? h('span', { style: { fontSize: '11.5px', color: '#6b7688' } }, '保存中…')
                  : null,
                fxMsg ? h('span', { style: { fontSize: '11.5px', color: '#e2a05e' } }, fxMsg) : null,
              ),
              h('div', { style: { ...hintLine, marginTop: '10px' } },
                '在图上她胸口最鼓的地方点一下 —— 那块半透明的光就是实际会动的范围，点完立刻生效，'
                + '回到舞台那一句就能看到。'),
              // 「按图存」这条是 2.52.3 改的：原来按服装套存，用户发现同一套换个动作位置就不对了。
              // 面板上只留结论，为什么不按套算、为什么不能自动识别，都在功能介绍页。
              h('div', { style: { ...hintLine, marginTop: '4px' } },
                '位置按这一张图存：换张图（换动作、换角度、换衣服）就是另一份，所以要逐张标。'
                + '没标过的图会先用这一套的、再没有就用默认值 —— 标过的永远优先。'),
              // 2.56.3：某张姿势不好看时只跳过这一张，不用整个人关掉
              h('div', { style: { ...hintLine, marginTop: '4px' } },
                '某张动起来难看（背面、侧面、抱臂）就点「这张不动」：只跳过这一张，'
                + '这个人别的表情照常动；上面那颗「这个人不动」是整个人都不动。'),
              arts && arts.generic
                ? h('div', { style: { ...hintLine, marginTop: '4px' } },
                    '她用的是素材库「路人」里的一张通用脸 —— 标定只对她自己生效，'
                    + '别的临时角色不受影响。')
                : null,
            ),
          ),
        )
      }

      return h('div', null,
        // ---------- 这一局的人：名单和它的抬头必须挨着 ----------
        //
        // 2.52.0 之前「这一局有 N 个 NPC」和下面那份名单之间插着换装、胸口两张卡 ——
        // 排序按钮在抬头里，名单却在两屏之后，看着像两件事。现在抬头 → 名单连着走，
        // 跟人有关的开关（立绘动效、换装）都排到名单后面各自成节。
        h('div', { style: sectionTitle }, '这一局的人'),
        h('div', { style: { ...cardStyle, marginBottom: '12px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            h('div', { style: { fontWeight: 600 } }, '这一局有 ' + people.length + ' 个 NPC'),
            // 卡名摆在头一行：这一页曾经因为局号串了，在阿强里列出阿明的人 ——
            // 有卡名在，一眼就能看出「这根本不是这张卡」。
            data.cardName
              ? h('span', { style: tagStyle, title: '面板现在读的是这张卡' }, '「' + data.cardName + '」')
              : null,
            merged ? h('span', { style: chipStyle({ color: '#86efac', border: 'rgba(74,222,128,.45)' }) }, merged + ' 个人填过别名') : null,
            h('div', { style: { flex: '1 1 auto' } }),
            // 排序：本地算，不动任何数据文件；选择记在自己浏览器里。
            // 一个下拉装六种「依据 × 正向/反向」，选中态由下拉自己显示 ——
            // 三颗按钮 + 一颗箭头的老写法，用户得先点依据再点方向，还看不出当前是哪一档。
            h('span', { style: tagStyle }, '排序'),
            h('select', {
              value: peopleSort,
              title: '只影响这一页名单的先后，不改任何数据',
              style: {
                padding: '2px 6px', borderRadius: '7px', fontSize: '12px',
                fontFamily: 'inherit', color: '#c6d0de', background: 'rgba(0,0,0,.35)',
                border: '1px solid rgba(255,255,255,.16)', cursor: 'pointer',
              },
              onChange: (event) => pickSort(event.target.value),
            }, PEOPLE_SORT_OPTS.map(pair => h('option', {
              key: pair[0], value: pair[0], style: { background: '#1b1f27', color: '#dfe4ec' },
            }, pair[1]))),
            h('button', {
              type: 'button',
              style: btn(false, busy === '__load'),
              disabled: busy === '__load',
              onClick: () => { setBusy('__load'); load().then(() => setBusy('')) },
            }, '重新读一次')),
          // 这一页的说明只留「要你动手的三件事」。判断顺序、旁白为什么没有别名、
          // 别名怎么认（带「·」自动并、Amy / 小艾·V 要手点）这些在功能介绍页里写全，
          // 面板上堆三段话的结果就是——真要用的时候已经找不到按钮了。
          h('div', { style: { ...hintLine, marginTop: '6px' } },
            '只列 NPC（主角和旁白不在里面）。同一个人的两个名字用「＋ 别名」并起来，舞台上就不会站成两个人；'
            + '「男 / 女」决定没立绘的人从哪一档路人脸里挑 —— 点一下定住，再点一下回到自动。'),
          ignored.length
            ? h('div', { style: { ...hintLine, marginTop: '4px', color: '#6f7c8f' } },
                '已主动排除：' + ignored.join('、'))
            : null,
          notice ? h('div', { style: { fontSize: '12px', color: '#86efac', marginTop: '6px' } }, notice) : null,
          error ? h('div', { style: { fontSize: '12px', color: '#fca5a5', marginTop: '6px' } }, error) : null,

          // ---------- 主角：也占一行，但不进 NPC 名单 ----------
          //
          // 为什么不列进 people：他不是「可能被写成两个名字的 NPC」，列进去会让「这一局有 N 个 NPC」
          // 多算一个，也会被排序、被折叠。但他同样需要两件事 —— 有张脸、能标胸口。
          // 2.54.0 之前这两件事他一样都没有（立绘靠文件名认人，他没有文件；
          // 人物页只列 NPC，连个能点的地方都没有）。
          playerRow
            ? h('div', {
                style: {
                  marginTop: '10px',
                  paddingTop: '10px',
                  borderTop: '1px solid rgba(255,255,255,.08)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  flexWrap: 'wrap',
                },
              },
                h('span', { style: { fontSize: '11px', color: '#8b97a8' } }, '主角'),
                h('span', { style: { fontWeight: 600, fontSize: '13.5px' } }, data.player),
                data.playerGender
                  ? h('span', { style: chipStyle({ color: '#93c5fd', border: 'rgba(96,165,250,.45)' }) }, data.playerGender)
                  : null,
                playerSlot
                  ? h('span', { style: tagStyle },
                      '立绘 ' + playerCount + ' 张'
                      + (bindMap[data.player] ? '（绑的 ← ' + bindMap[data.player] + '）' : ''))
                  : (bindWantOf(data.player)
                      ? h('span', { style: { ...tagStyle, color: '#fcd34d' } },
                          '绑的「' + bindWantOf(data.player).to + '」现在读不到 · 先用名字首字')
                      : h('span', { style: { ...tagStyle, color: '#8b97a8' } }, '没有立绘 · 舞台上只有名字首字')),
                h('div', { style: { flex: '1 1 auto' } }),
                h('button', {
                  type: 'button',
                  style: btn(bindOpen === 'player', bindBusy),
                  title: '这张卡里，主角用谁的立绘（不改素材库，随时能解除）',
                  onClick: () => {
                    if (bindOpen === 'player') { setBindOpen(''); return }
                    setBindOpen('player')
                    setBindQuery('')
                    setBindPool('')
                    setBindMsg('')
                    setOpen('')
                    setIntroOpen('')
                    setFxOpen('')
                  },
                }, bindOpen === 'player' ? '收起' : (playerSlot ? '换一张' : '绑定一张')),
                h('button', {
                  type: 'button',
                  style: btn(fxOpen === data.player, false),
                  title: '主角说话时，胸口那一块在哪儿微动',
                  onClick: () => {
                    if (fxOpen === data.player) { setFxOpen(''); return }
                    setFxOpen(data.player)
                    setOpen('')
                    setIntroOpen('')
                    setBindOpen('')
                    // 换人 → 上一张图和它的比例都作废（照人物行那套）
                    setFxArt('')
                    setFxAr(0)
                    if (!fx) figureFxReload().then((res) => { if (res) setFx(res) }).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:5757）：', __err) })
                  },
                }, fxOpen === data.player ? '收起' : (fxBrief(playerRow).marked ? '胸口 · 已标' : '胸口')),
              )
            : null,
          bindMsg ? h('div', { style: { fontSize: '12px', color: '#c6d0de', marginTop: '6px' } }, bindMsg) : null,
          // 主角的两个面板：跟人物行同一套组件，只是左边距收回来（它在抬头卡里，不是行卡里）
          bindOpen === 'player' && playerRow
            ? bindPad('player', data.player, data.playerGender, { margin: '10px 0 0' })
            : null,
          fxOpen === data.player && playerRow
            ? fxPad(playerRow, { margin: '10px 0 0' })
            : null,
        ),
        people.length ? null : h('div', { style: { ...cardStyle, color: '#7c8798' } },
          '这一局还没有认到 NPC —— 立绘目录、变量里的 NPC、角色素材三处都是空的。'),

        shown.map(row => h('div', { key: 'who-' + row.name, style: { ...cardStyle, marginBottom: '8px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('div', { style: { fontWeight: 600, fontSize: '13.5px' } }, row.name),
            // 性别：两枚小药丸，点一下就记下，再点一下回到自动。
            // 为什么放在人物页：卡里没写性别时，舞台只能给没立绘的人发「通用档」的路人图 ——
            // 王小明明明是「大女儿」，却和男路人一张图。这个字由用户点，优先级压过变量和卡的介绍。
            // 「这个字是怎么来的」（变量 / 卡里介绍 / 你点的）塞进两枚药丸的 title ——
            // 它是排查用的，不该在每行都占一段灰字。
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '3px' } },
              ['男', '女'].map(value => h('button', {
                key: 'sex-' + value,
                type: 'button',
                title: '记成「' + value + '」—— 没立绘的人会从「路人 / ' + value + '」那一档挑图。再点一下回到自动'
                  + (row.genderHow ? '\n现在这个判断来自：' + row.genderHow : ''),
                disabled: busy === row.name,
                style: {
                  ...chipStyle(row.gender === value ? { color: '#86efac', border: 'rgba(74,222,128,.5)' } : null),
                  cursor: busy === row.name ? 'default' : 'pointer',
                  fontFamily: 'inherit',
                  background: row.gender === value ? 'rgba(74,222,128,.14)' : 'rgba(255,255,255,.03)',
                  opacity: row.gender === value ? 1 : 0.55,
                },
                onClick: () => saveGender(row.name, row.gender === value ? '' : value),
              }, value)),
              row.gender ? null : h('span', { style: { fontSize: '11.5px', color: '#7c8798' } }, '性别未定'),
            ),
            row.figure
              ? h('span', { style: tagStyle },
                  '立绘 ' + row.moods + ' 张'
                  + (bindMap[row.name] ? '（绑的 ← ' + bindMap[row.name] + '）' : ''))
              : (bindWantOf(row.name)
                  // 存了记录但没挂上：目标是另一个人的槽，那张图被删/改名了
                  ? h('span', { style: { ...tagStyle, color: '#fcd34d' } },
                      '绑的「' + bindWantOf(row.name).to + '」现在读不到 · 先用路人脸')
                  : h('span', { style: { ...tagStyle, color: '#8b97a8' } }, '没有立绘')),
            row.vars.length
              ? h('span', { style: tagStyle }, '变量里叫 ' + row.vars.join('、'))
              : null,
            !row.inPool && !row.vars.length
              ? h('span', { style: { ...tagStyle, color: '#fcd34d' } }, '这个名字现在哪都没出现')
              : null,
            h('div', { style: { flex: '1 1 auto' } }),
            // 换脸（2.54.0）：有专属立绘但不好看 → 「换一张」；本来就没图 → 「给她一张脸」。
            // 跟「＋别名 / 介绍 / 胸口」互斥展开，一屏只有一个编辑器。
            h('button', {
              type: 'button',
              style: btn(bindOpen === row.name, bindBusy),
              disabled: bindBusy && bindOpen === row.name,
              title: '这张卡里让她用别人的立绘（不改素材库，随时能解除）',
              onClick: () => {
                if (bindOpen === row.name) { setBindOpen(''); return }
                setBindOpen(row.name)
                setBindQuery('')
                setBindPool('')
                setBindMsg('')
                setOpen('')
                setIntroOpen('')
                setFxOpen('')
              },
            }, bindOpen === row.name ? '收起' : (row.figure ? '换一张' : '给她一张脸')),
            h('button', {
              type: 'button',
              style: btn(open === row.name, busy === row.name),
              disabled: busy === row.name,
              onClick: () => {
                if (open === row.name) { setOpen(''); return }
                setOpen(row.name)
                setDraft('')
                setFxOpen('')
                setBindOpen('')
              },
            }, open === row.name ? '收起' : '＋ 别名'),
            h('button', {
              type: 'button',
              style: btn(introOpen === row.name, busy === row.name),
              disabled: busy === row.name,
              title: '舞台上点这个人时弹出的那段话',
              onClick: () => {
                if (introOpen === row.name) { setIntroOpen(''); return }
                setIntroOpen(row.name)
                setDraft('')
                setIntroDraft(String((data.intros || {})[row.name] || ''))
                setFxOpen('')
                setBindOpen('')
              },
            }, '介绍' + ((data.intros || {})[row.name] ? ' · 已写' : '')),
            // 胸口微动的位置就长在每个人自己这一行上：点开是本行的大图，不用跳到别的页。
            // 三颗按钮（别名 / 介绍 / 胸口）互斥展开 —— 同时摊开三个编辑器，一屏就找不到焦点。
            h('button', {
              type: 'button',
              style: btn(fxOpen === row.name, false),
              title: '她说话（或你在角标上点亮她）时，胸口那一块在哪儿微动',
              onClick: () => {
                if (fxOpen === row.name) { setFxOpen(''); return }
                setFxOpen(row.name)
                setOpen('')
                setIntroOpen('')
                setBindOpen('')
                // 换人 → 上一张图和它的比例都作废：不然会先按上一个人的图挤一下再跳过来。
                setFxArt('')
                setFxAr(0)
                if (!fx) figureFxReload().then((res) => { if (res) setFx(res) }).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:5875）：', __err) })
              },
            }, fxOpen === row.name ? '收起' : (fxBrief(row).marked ? '胸口 · 已标' : '胸口')),
          ),

          row.aliases.length
            ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '5px', marginTop: '7px' } },
                row.aliases.map(alias => h('span', {
                  key: 'a-' + alias,
                  style: chipStyle({ color: '#93c5fd', border: 'rgba(96,165,250,.5)' }),
                },
                  alias,
                  h('span', {
                    title: '不再把「' + alias + '」算成这个人',
                    style: { cursor: 'pointer', color: '#7c8798', marginLeft: '2px' },
                    onClick: () => save(row.name, row.aliases.filter(item => item !== alias)),
                  }, '✕'))))
            : null,

          open === row.name ? addBox(row) : null,

          introOpen === row.name ? h('div', { style: editorBox },
            h('div', { style: hintLine },
              '舞台上点这个人，弹出来的就是这一段。变量里若有「介绍 / 身份 / 描述 / 背景」这类字段，',
              '会作为「变量里的」排在上面；这里写的是你补的，两段都显示。'),
            h('textarea', {
              style: {
                ...inputStyle,
                width: '100%',
                minHeight: '76px',
                marginTop: '7px',
                resize: 'vertical',
                fontFamily: 'inherit',
                lineHeight: '1.7',
              },
              value: introDraft,
              placeholder: '例如：酒馆老板娘，说话总带刺，但记得每个常客的口味。',
              onChange: (event) => setIntroDraft(event.target.value),
            }),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '7px', flexWrap: 'wrap' } },
              h('button', {
                type: 'button',
                style: btn(true, busy === row.name),
                disabled: busy === row.name,
                onClick: () => saveIntro(row.name),
              }, '保存'),
              h('button', {
                type: 'button',
                style: btn(false, busy === row.name),
                disabled: busy === row.name || !(data.intros || {})[row.name],
                onClick: () => { setIntroDraft(''); saveIntro(row.name, '') },
              }, '清空'),
              h('span', { style: { ...tagStyle, flex: '1 1 auto' } }, introDraft.trim().length + ' / 1000 字'),
              h('button', {
                type: 'button',
                style: btn(false, false),
                onClick: () => setIntroOpen(''),
              }, '收起'),
            ),
          ) : null,

          bindOpen === row.name ? bindPad(row.name, row.name, row.gender) : null,

          fxOpen === row.name ? fxPad(row) : null,
        )),

        // 人多了就折起来：九个人一人一张卡，「立绘动效 / 按正文换装」会被推到两屏之外，
        // 而这两节才是要调参数的地方。默认摊 6 个，其余一点就开。
        hiddenCount
          ? h('div', { style: { display: 'flex', justifyContent: 'center', marginBottom: '12px' } },
              h('button', {
                type: 'button',
                style: btn(false, false),
                onClick: () => {
                  const next = !peopleMore
                  setPeopleMore(next)
                  // 收起来时把摊开的编辑器关掉：藏起来的那几个人不该留着展开态
                  if (!next) { setOpen(''); setIntroOpen(''); setFxOpen('') }
                },
              }, peopleMore ? '只看前 ' + PEOPLE_SHOW + ' 人 ▲' : '展开其余 ' + hiddenCount + ' 人 ▼'))
          : null,

        // ---------- 立绘动效：跟人走的那一类（2.52.0 从「显示」页并过来）--------
        h('div', { style: sectionTitle }, '立绘动效'),

        // 呼吸 / 换重心：一张静态图看着像活的。这是全舞台的，谁都不挑。
        h('div', { style: { ...cardStyle, marginBottom: '12px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            h('div', { style: { fontWeight: 600 } }, '立绘微动'),
            h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: figIdle,
                style: { width: '15px', height: '15px', accentColor: '#6ea8ff', cursor: 'pointer', margin: 0 },
                onChange: (event) => {
                  const next = Boolean(event.target && event.target.checked)
                  setFigIdle(next)
                  vnOptionsSave(VN_FIG_IDLE, next)
                },
              }),
              h('span', { style: { color: '#dfe4ec', fontSize: '13px' } }, '让立绘缓慢呼吸、微微换重心'),
            ),
          ),
          // 两个手感滑条（2.52.4）。为什么给滑条而不是写死：同样的效果放在「大立绘 + 小舞台」
          // 和「小头像 + 大舞台」上，同样的百分比看起来完全不一样。参考值只是起点。
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', marginTop: '10px', flexWrap: 'wrap', opacity: figIdle ? 1 : 0.45 } },
            h('span', { style: { fontSize: '12px', color: '#9aa4b6', minWidth: '34px' } }, '幅度'),
            h('input', {
              type: 'range',
              min: FIG_AMP_MIN,
              max: FIG_AMP_MAX,
              step: 0.1,
              value: figTune.amp,
              disabled: !figIdle,
              title: '最高点相对脚底抬高多少（占身高的百分比）',
              style: { width: '150px', accentColor: '#7cb2ff' },
              onChange: (event) => pickFigTune({ amp: Number(event.target.value) }),
            }),
            h('span', { style: { color: '#cfd8e6', fontSize: '12px', minWidth: '48px', fontVariantNumeric: 'tabular-nums' } },
              figTune.amp.toFixed(1) + '%'),
            h('span', { style: { fontSize: '11.5px', color: '#6b7688' } }, '占身高'),
          ),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', marginTop: '6px', flexWrap: 'wrap', opacity: figIdle ? 1 : 0.45 } },
            h('span', { style: { fontSize: '12px', color: '#9aa4b6', minWidth: '34px' } }, '节奏'),
            h('input', {
              type: 'range',
              min: FIG_BREATH_MIN,
              max: FIG_BREATH_MAX,
              step: 0.2,
              value: figTune.breath,
              disabled: !figIdle,
              title: '一次「吸气到回落」用多少秒',
              style: { width: '150px', accentColor: '#7cb2ff' },
              onChange: (event) => pickFigTune({ breath: Number(event.target.value) }),
            }),
            h('span', { style: { color: '#cfd8e6', fontSize: '12px', minWidth: '48px', fontVariantNumeric: 'tabular-nums' } },
              figTune.breath.toFixed(1) + ' 秒'),
            h('span', { style: { fontSize: '11.5px', color: '#6b7688' } }, '一呼一吸'),
          ),
          h('div', { style: { ...hintLine, marginTop: '8px' } },
            '越往上动得越多、脚下一动不动（原点在脚底），所以裙子几乎看不出来。'
            + '不需要任何素材；关掉就完全静止（说话那一下轻抬不受影响），系统开了「减少动态效果」时自动不动。'),
        ),
        // ---- 胸口微动：总开关与手感 ----（2.49.3 起不只管说话，亮着就动）
        //
        // 2.48.0 从「显示」页搬到这里。为什么：这项功能的每一条数据都挂在某个人身上
        // （位置按人标、开关按人关），总开关只是一道闸。放在「显示」页时，那一块是
        // 「一堆陌生名字 + 80 像素小图」，既不知道该改谁，也点不准。
        h('div', { style: { ...cardStyle, marginBottom: '12px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            h('div', { style: { fontWeight: 600 } }, '胸口微动'),
            !fx
              ? h('span', { style: tagStyle }, '正在读设置…')
              : h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' } },
                  h('input', {
                    type: 'checkbox',
                    checked: fx.on === true,
                    style: { width: '15px', height: '15px', accentColor: '#6ea8ff', cursor: 'pointer', margin: 0 },
                    onChange: (event) => {
                      const next = Boolean(event.target && event.target.checked)
                      setFx({ ...fx, on: next })
                      fxSend({ on: next })
                    },
                  }),
                  h('span', { style: { color: '#dfe4ec', fontSize: '13px' } },
                    '亮着就动：她开口、你点亮她、或旁白没人说话时，胸口轻轻起伏'),
                ),
            h('div', { style: { flex: '1 1 auto' } }),
            fx && fx.on
              ? h('span', { style: tagStyle },
                  (() => {
                    const marked = Object.keys(fx.people || {}).length
                    return marked ? '已标定 ' + marked + ' 个人' : '还没标过谁 · 都用默认位置'
                  })())
              : null,
          ),
          fx
            ? h('div', { style: { ...hintLine, marginTop: '7px' } },
                '只对女性生效。位置按人标：点名单那一行的「胸口」，在她胸口最鼓的地方点一下；'
                + '没标过的人用画面高度 32% 的固定值。'
                + '位置只标一次 —— 下面的上抬和微颤都从这一个点出发，不用标两遍。')
            : null,
          // 2.53.0：两组手感，各两行。上抬管「看得见的起伏」，微颤管「看着有肉」，
          // 任一项拖到 0 = 关掉那一半（用户可以只开上抬，也可以只开微颤）。
          fx && fx.on
            ? h('div', { style: { marginTop: '10px' } },
                h('div', { style: { display: 'flex', gap: '16px', flexWrap: 'wrap', alignItems: 'center' } },
                  h('span', { style: fxGroupLabel }, '上抬'),
                  fxSlider('高度', 'lift', fx.ranges.lift, 0.1, '%', 1),
                  fxSlider('一起一落', 'liftDur', fx.ranges.liftDur, 0.1, 's', 1),
                ),
                h('div', { style: { display: 'flex', gap: '16px', flexWrap: 'wrap', alignItems: 'center', marginTop: '6px' } },
                  h('span', { style: fxGroupLabel }, '微颤'),
                  fxSlider('幅度', 'jitter', fx.ranges.jitter, 0.1, '%', 1),
                  // 2.53.3：「一下」改成「时长」—— 上限放宽到 2 秒以后，「一下 2 秒」读着矛盾。
                  fxSlider('时长', 'jitterDur', fx.ranges.jitterDur, 0.1, 's', 1),
                ),
                h('div', { style: { ...hintLine, marginTop: '8px' } },
                  '上抬 = 从胸下围往上挺起再落回去，负责「起伏有多大」；微颤 = 贴在上面的小抖，'
                  + '负责「看着有肉」。任一项拖到 0 就是关掉它，两个都能单独用，一起开才是完整的。'
                  + '微颤是上下各抖一下（峰峰约是它两倍），别超过上抬的三分之一 —— 2.8% 配 0.4% 正好。'
                  + '两个都只作用在你标的那一块（人物 → 胸口），不会带着肩膀和裙摆一起动。'),
              )
            : null,
          fxMsg ? h('div', { style: { fontSize: '12px', color: '#e2a05e', marginTop: '6px' } }, fxMsg) : null,
        ),

        // ---------- 换装 ----------
        h('div', { style: sectionTitle }, '按正文换装'),
        // ---- 按正文换装：总开关 + 套清单（2.50.0）----
        //
        // 为什么放在「人物」页：套是**某个人**的（校服、居家、泳衣都是她的图），
        // 跟胸口位置一样是按人、按套存的，放在「显示」页就成了「一堆不属于任何人的开关」。
        h('div', { style: { ...cardStyle, marginBottom: '12px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            h('div', { style: { fontWeight: 600 } }, '按正文换装'),
            wearOn === null
              ? h('span', { style: tagStyle }, '正在读设置…')
              : h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' } },
                  h('input', {
                    type: 'checkbox',
                    checked: wearOn === true,
                    disabled: wearBusy,
                    style: { width: '15px', height: '15px', accentColor: '#6ea8ff', cursor: 'pointer', margin: 0 },
                    onChange: (event) => wearToggle(Boolean(event.target && event.target.checked)),
                  }),
                  h('span', { style: { color: '#dfe4ec', fontSize: '13px' } },
                    '模型判她这一层穿哪套，立绘跟着换'),
                ),
            h('div', { style: { flex: '1 1 auto' } }),
            wearOn ? h('span', { style: { ...tagStyle, color: '#86efac', border: 'rgba(74,222,128,.45)' } }, '已开') : null,
          ),
          // 只留「它会做什么、没做时怎么退」。为什么按人算、为什么跟台词同一批、
          // 套没有图会怎样这些解释，都在功能介绍页的「服装套」那一节里。
          h('div', { style: { ...hintLine, marginTop: '7px' } },
            '写正文时模型顺手标一句「这一层谁穿哪套」，立绘就按句换 —— 上学校服、回家居家、进泳池泳衣，'
            + '一层里能换好几次。没写就穿回默认套。'),
          wearMsg ? h('div', { style: { fontSize: '12px', color: '#e2a05e', marginTop: '6px' } }, wearMsg) : null,
          // ---- 给人看的只有三句：现在能穿什么 / 缺哪类 / 上一次模型实际交了谁穿哪套 ----
          //
          // `wearBrief` 是**真发给模型**的那份清单（`**同一类的 2 套**`、「有这套的：小红、达莉亚…（6 个）」），
          // 模型要它逐字照抄套名，人读着是天书，还判断不出任何事。所以摘要摆外面、原文折起来，
          // 只有排查「为什么这一层没换装」时才展开。
          wearOn && (wearFacts || wearBrief)
            ? h('div', { style: { marginTop: '9px', fontSize: '12px', color: '#9aa4b6', lineHeight: '19px' } },
                wearFacts
                  ? h(React.Fragment, null,
                      h('div', null,
                        h('span', { style: { color: '#c6d0de' } }, '现在能穿：'),
                        (wearFacts.kinds || []).length + (wearFacts.extra || []).length
                          // 套数一律写出来（哪怕是 1 套）：有的带括号有的不带，读起来像少了一项
                          ? (wearFacts.kinds || []).map(item => `${item.name}（${item.sets} 套）`)
                              .concat((wearFacts.extra || []).map(item => `${item.name}（${item.sets} 套）`))
                              .join(' · ')
                          : '还没有任何一套图 —— 先到「素材」页传立绘'),
                      (wearFacts.empty || []).length
                        ? h('div', { style: { marginTop: '2px' } },
                            '还没图的：' + wearFacts.empty.join('、') + '（写它会退回默认套）')
                        : null,
                      h('div', { style: { marginTop: '2px' } },
                        (wearFacts.last || []).length
                          ? '上一次换装：' + wearFacts.last
                              .map(row => row.person + ' 穿 ' + (row.outfit || '默认套')).join('、')
                            + (wearFacts.last.length >= 8 ? ' …' : '')
                          : (wearFacts.lastTurn
                              ? '上一次没换装 —— 都按默认套（或按地点自动判）'
                              : '还没有换装记录 —— 跑一层之后，这里会显示谁穿了哪套')),
                    )
                  : null,
                wearBrief
                  ? h('details', { style: { marginTop: '6px' } },
                      h('summary', { style: { cursor: 'pointer', fontSize: '11.5px', color: '#7c8798' } },
                        '模型收到的清单原文（排查用，平时不用看）'),
                      h('pre', {
                        style: {
                          margin: '7px 0 0', padding: '8px 10px', borderRadius: '7px',
                          background: 'rgba(255,255,255,.03)', border: '1px solid rgba(255,255,255,.07)',
                          color: '#9aa4b6', fontSize: '11.5px', lineHeight: '17px',
                          whiteSpace: 'pre-wrap', maxHeight: '220px', overflow: 'auto',
                          fontFamily: 'ui-monospace, Consolas, monospace',
                        },
                      }, wearBrief))
                  : null)
            : null,

          // ---- 给模型的那段话：能看、能改、能存、能回默认 ----
          //
          // 为什么放在这张卡里而不是另开一页：这段话只管这一个功能，改了要立刻和
          // 上面的开关、套清单对着读 —— 「规则说每层都要交」和「开关到底开没开」
          // 分在两个页面，永远分不清「没换装」是规则写错了还是没开。
          h('details', {
            style: { marginTop: '10px' },
            onToggle: (event) => {
              // 展开时才拉；收起来不清缓存，再展开还是上次那份
              if (event && event.currentTarget && event.currentTarget.open && !wearPrompt) loadWearPrompt(false)
            },
          },
            h('summary', { style: { cursor: 'pointer', fontSize: '12px', color: '#8fb8ff' } },
              '给模型的这段话（可以改、存几套切着用，也可以恢复默认）'),
            !wearPrompt
              ? h('div', { style: { ...hintLine, marginTop: '7px', color: wearPromptErr ? '#e0836f' : undefined } },
                  wearPromptErr ? '读不到：' + wearPromptErr : '正在读…')
              : h(React.Fragment, null,
                  h('div', {
                    style: {
                      ...hintLine, marginTop: '7px', display: 'flex', alignItems: 'center',
                      gap: '8px', flexWrap: 'wrap',
                    },
                  },
                    h('span', {
                      style: {
                        padding: '1px 8px', borderRadius: '999px', fontSize: '11.5px',
                        border: '1px solid ' + (wearPrompt.customized ? 'rgba(96,165,250,.55)' : 'rgba(128,128,128,.40)'),
                        color: wearPrompt.customized ? '#8fb8ff' : '#7c8798',
                      },
                    }, wearPrompt.customized ? '正在用：你存的某套' : '正在用：默认（内置）'),
                  ),
                  h('div', { style: { ...hintLine, marginTop: '5px' } },
                    '改的是「怎么判断」：什么场合该换、什么时候该交、要不要每层开头都交一条。'
                    + '换装的场合每张卡不一样 —— 可以存好几套（比如校园卡一套、游戏世界一套），要用哪套点「用这套」就切过去。'
                    + '下面这四行不在这里，改了也没用，所以一直是固定的：工具名、at 要逐字抄正文、'
                    + 'at 留空表示这一层开头、套名要照抄清单。'),
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '8px' } },
                    h('select', {
                      value: wearPromptSel || 'builtin',
                      style: {
                        flex: '1 1 180px', minWidth: '160px', padding: '5px 8px', borderRadius: '7px',
                        background: 'rgba(0,0,0,.35)', color: '#dfe4ec', border: '1px solid rgba(255,255,255,.16)',
                        fontFamily: 'inherit', fontSize: '12.5px',
                      },
                      onChange: (event) => {
                        const picked = pickWearPrompt(wearPrompt, event.target.value)
                        setWearPromptSel(picked.id)
                        setWearPromptName(picked.name)
                        setWearPromptText(picked.text)
                        setWearPromptMsg('')
                      },
                    },
                      h('option', { value: 'builtin' }, '默认（内置）'),
                      (wearPrompt.presets || []).map(item => h('option', { key: item.id, value: item.id }, item.name)),
                    ),
                    wearPromptSel !== wearPrompt.activeId
                      ? h('button', {
                          type: 'button',
                          style: btn(true, Boolean(wearPromptBusy)),
                          disabled: Boolean(wearPromptBusy),
                          onClick: () => wearPromptAction('use', { id: wearPromptSel || 'builtin' }),
                        }, wearPromptBusy === 'use' ? '切换中…' : '用这套')
                      : h('span', {
                          style: {
                            padding: '1px 8px', borderRadius: '999px', fontSize: '11.5px',
                            border: '1px solid rgba(96,165,250,.55)', color: '#8fb8ff',
                          },
                        }, '正在用'),
                  ),
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px' } },
                    h('span', { style: { ...hintLine, minWidth: '32px', marginTop: 0 } }, '名字'),
                    h('input', {
                      type: 'text',
                      value: wearPromptName,
                      placeholder: wearPromptSel === 'builtin' ? '存成新的一套时用的名字（不填就叫「我的版本」）' : '给这套起个名字，例如：进游戏服务器换战斗装',
                      style: {
                        flex: '1 1 auto', padding: '5px 8px', borderRadius: '7px',
                        background: 'rgba(0,0,0,.35)', color: '#dfe4ec', border: '1px solid rgba(255,255,255,.16)',
                        fontFamily: 'inherit', fontSize: '12.5px',
                      },
                      onChange: (event) => setWearPromptName(event.target.value),
                    }),
                  ),
                  h('textarea', {
                    value: wearPromptText,
                    spellCheck: false,
                    style: {
                      width: '100%', boxSizing: 'border-box', marginTop: '8px', minHeight: '200px',
                      padding: '9px 10px', borderRadius: '8px', background: 'rgba(0,0,0,.35)',
                      color: '#c6d0de', border: '1px solid rgba(255,255,255,.16)',
                      fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '11.5px',
                      lineHeight: 1.65, resize: 'vertical',
                    },
                    onChange: (event) => setWearPromptText(event.target.value),
                  }),
                  h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px' } },
                    h('button', {
                      type: 'button',
                      style: btn(true, Boolean(wearPromptBusy)),
                      disabled: Boolean(wearPromptBusy),
                      onClick: () => wearPromptAction('save', {
                        id: wearPromptSel === 'builtin' ? '' : wearPromptSel,
                        name: wearPromptSel === 'builtin' ? (wearPromptName || '我的版本') : wearPromptName,
                        text: wearPromptText,
                      }),
                    }, wearPromptBusy === 'save'
                      ? '保存中…'
                      : (wearPromptSel === 'builtin' ? '存成新的一套（下一层生效）' : '保存（下一层生效）')),
                    wearPromptSel !== 'builtin'
                      ? h('button', {
                          type: 'button',
                          style: btn(false, Boolean(wearPromptBusy)),
                          disabled: Boolean(wearPromptBusy),
                          onClick: () => wearPromptAction('save', {
                            id: '',
                            name: (wearPromptName || '未命名') + ' 副本',
                            text: wearPromptText,
                          }),
                        }, '另存为新的一套')
                      : null,
                    wearPromptSel !== 'builtin'
                      ? h('button', {
                          type: 'button',
                          style: btn(false, Boolean(wearPromptBusy)),
                          disabled: Boolean(wearPromptBusy),
                          onClick: () => wearPromptAction('delete', { id: wearPromptSel }),
                        }, '删除')
                      : null,
                    h('button', {
                      type: 'button',
                      style: btn(false, Boolean(wearPromptBusy)),
                      disabled: Boolean(wearPromptBusy),
                      // 只把默认内容填进输入框，不直接存 —— 想改一两个字时别把默认覆盖掉
                      onClick: () => {
                        if (wearPrompt && wearPrompt.builtin) setWearPromptText(String(wearPrompt.builtin.text || ''))
                        setWearPromptMsg('已填回默认内容，点「保存」才会生效')
                      },
                    }, '填回默认内容'),
                    h('button', {
                      type: 'button',
                      style: btn(false, Boolean(wearPromptBusy)),
                      disabled: Boolean(wearPromptBusy) || !wearPrompt.customized,
                      onClick: () => wearPromptAction('reset'),
                      title: '切回内置那份（你存的几套还在，随时能切回来）',
                    }, '恢复默认'),
                  ),
                  wearPromptMsg
                    ? h('div', { style: { ...hintLine, marginTop: '7px', color: '#8fd694' } }, wearPromptMsg)
                    : null,
                  h('div', { style: { ...hintLine, marginTop: '8px' } },
                    '占位符：'
                    + (wearPrompt.placeholders || []).map(item => item.token + ' = ' + item.hint).join('；')
                    + '（不写它就自动把清单放在规则前面）'),
                  // 原文预览只有一块，标题跟着开关换。
                  // 关着时不再单列一段「这一段一个字都不发」—— 默认就是关着，
                  // 写一块「什么都没有」纯属占地方；改规则要看的是「打开后会发什么」。
                  wearOn === false && !wearPrompt.section
                    ? null
                    : h('details', { style: { marginTop: '8px' } },
                        h('summary', { style: { cursor: 'pointer', fontSize: '12px', color: '#8fb8ff' } },
                          wearOn === false ? '打开后会发出去的原文' : '现在实际发出去的原文（含提交顺序说明）'),
                        h('pre', {
                          style: {
                            margin: '7px 0 0', padding: '9px 10px', borderRadius: '8px',
                            background: 'rgba(0,0,0,.42)', border: '1px solid rgba(255,255,255,.10)',
                            color: '#c6d0de', fontSize: '11.5px', lineHeight: '17px',
                            whiteSpace: 'pre-wrap', maxHeight: '300px', overflow: 'auto',
                            fontFamily: 'ui-monospace, Consolas, monospace',
                          },
                        }, wearPrompt.section || ''),
                      ),
                ),
          ),
        ),
      )
    }

    /**
     * 面板 →「显示 → 状态栏」。
     *
     * `hud.mjs` 的规则表能覆盖绝大多数中文卡，但一定会挑错两张：
     * 挑多了吵、挑少了缺。所以这一屏只做两件事 —— 勾掉不想要的、钉上想要的。
     * 存 `manifest.hud`（跟卡走，和映射 / 别名 / 改值同一套理由：换个对话还是同一张卡）。
     */
    /** 添加模块那棵树一层最多摊几行 */
    const MOD_TREE_PAGE = 40

    /** 一条变量路径的父段：`NPC.小艾.外貌` → `NPC.小艾`，顶层（没点）返回空 */
    function varsHeadOf(path) {
      const full = String(path || '')
      const cut = full.lastIndexOf('.')
      return cut > 0 ? full.slice(0, cut) : ''
    }

    /**
     * 变量清单的一行 —— **两处共用**（变量页「全部变量」/ 面板「手动加一条」）。
     *
     * 三格：路径 / 值 / 行尾一颗钮。路径拆两截上色：容器段（`NPC.小艾.`）灰、末段
     * （`外貌`）白。以前整条是一个 `<span>`，266 条里有大半被 `text-overflow` 截在
     * 同一位置（`NPC.小艾…`），看起来每一行都是同一条。
     */
    function varsRowView(opt) {
      const path = String(opt.path || '')
      const head = varsHeadOf(path)
      const tail = head ? path.slice(head.length + 1) : path
      return h('div', {
        key: opt.key || path,
        className: 'dsh-vars-row'
          + (opt.alt ? ' is-alt' : '')
          + (opt.open ? ' is-open' : '')
          + (opt.fixed ? ' is-fixed' : ''),
        title: path,
      },
        // 空 mark：跟逐级行、表头共用同一个左边距，三列才对得上
        h('span', { className: 'dsh-vars-mark' }),
        h('span', {
          className: 'dsh-vars-path',
          style: { fontFamily: 'ui-monospace,Consolas,monospace' },
        },
          head ? h('i', null, head + '.') : null,
          h('b', null, tail)),
        opt.fixed ? h('span', { className: 'dsh-vars-tag' }, '你改的') : null,
        h('span', {
          className: 'dsh-vars-val',
          style: { fontSize: '12.5px' },
          title: String(opt.value === undefined || opt.value === null ? '' : opt.value),
        }, String(opt.value === undefined || opt.value === null ? '' : opt.value)),
        opt.action || null,
      )
    }

    /** 表头：写明三列各是什么。没有它，266 行就是一整片字 */
    function varsHeadRow(action) {
      return h('div', { className: 'dsh-vars-head' },
        // 跟行里的 `▸` 同宽，否则三列永远差 13+10 像素
        h('span', { className: 'dsh-vars-mark' }),
        h('span', { className: 'dsh-vars-h' }, '路径'),
        h('span', { className: 'dsh-vars-h is-v' }, '值'),
        h('span', { className: 'dsh-vars-h is-a' }, action || ''),
      )
    }

    /**
     * 按父段插入分组带。`NPC.小艾` 底下二十几个字段，滚到中间已经不知道在看谁了，
     * 一条灰带把「这是谁 / 这里几条」写出来。只对「同父有两条以上」的段插 ——
     * 一条一段的话，带子比内容还多。
     */
    function varsBanded(hits, renderRow) {
      const counts = new Map()
      hits.forEach((node) => {
        const head = varsHeadOf(node && node.path)
        if (head) counts.set(head, (counts.get(head) || 0) + 1)
      })
      const out = []
      let lastHead = null
      let alt = 0
      hits.forEach((node) => {
        const head = varsHeadOf(node && node.path)
        const banded = head && counts.get(head) > 1
        if (banded && head !== lastHead) {
          out.push(h('div', { key: 'band-' + head + '-' + out.length, className: 'dsh-vars-band' },
            h('i'),
            h('span', null, head),
            h('em'),
            h('b', null, counts.get(head) + ' 项'),
          ))
          alt = 0
        }
        lastHead = banded ? head : ''
        out.push(renderRow(node, alt))
        alt += 1
      })
      return out
    }

    /**
     * 由叶子路径拼一棵树。中间层只是路径前缀（`NPC`、`NPC.小艾`），叶子带原始条目。
     *
     * **三处逐级清单共用**：添加模块 / 变量页「全部变量」/ 面板「手动加一条」。
     * 2.29.0 之前后两处是「一坨平铺」—— 一张卡 266 个标量，展开就是一整屏谁是谁
     * 都分不清的路径；现在跟添加模块一样，一次只画一层。
     */
    function varsTreeOf(items) {
      const root = { seg: '', path: '', children: new Map(), item: null }
      for (const item of items || []) {
        if (!item || !item.path) continue
        const segs = String(item.path).split('.')
        let node = root
        segs.forEach((seg, depth) => {
          const path = segs.slice(0, depth + 1).join('.')
          const next = node.children.get(seg) || { seg, path, children: new Map(), item: null }
          if (depth === segs.length - 1) next.item = item
          node.children.set(seg, next)
          node = next
        })
      }
      return root
    }

    /** 顺着 `at` 往下走。走出去了（变量刷新后那条路径没了）就停在能到的最深处。 */
    function varsWalk(tree, at) {
      let node = tree || { seg: '', path: '', children: new Map(), item: null }
      const used = []
      for (const seg of at || []) {
        const next = node.children.get(seg)
        if (!next) break
        node = next
        used.push(seg)
      }
      return { node, at: used }
    }

    /**
     * 抬头那一行：`‹ 返回` + `在 A › B`。**放在滚动框外面** ——
     * 这一层几十行，滚到中间时也得看得见怎么退回去。
     */
    function varsTrail(at, onAt) {
      const segs = at || []
      if (!segs.length) return null
      return h('div', { key: 'vars-trail', className: 'dsh-vars-trail' },
        h('button', {
          type: 'button',
          className: 'dsh-vars-back',
          title: '回到上一级',
          onClick: () => onAt(segs.slice(0, -1)),
        }, '‹ 返回'),
        h('span', { className: 'dsh-vars-trail-at' }, '在'),
        segs.map((seg, index) => h('span', { key: 'vt-' + index, className: 'dsh-vars-trail-seg' },
          index ? h('span', { className: 'dsh-vars-trail-sep' }, '›') : null,
          h('button', {
            type: 'button',
            className: 'dsh-vars-trail-btn' + (index === segs.length - 1 ? ' is-here' : ''),
            title: segs.slice(0, index + 1).join('.'),
            onClick: () => onAt(segs.slice(0, index + 1)),
          }, seg),
        )),
      )
    }

    /**
     * 逐级清单的一行 —— 一层只画这一层：
     *   有子项 → `▸ 段名 ……… N 项 [钮]`，点整行进去；
     *   叶子   → `· 段名 ……… 值   [钮]`，钮由调用方给（改 / 加 / 整块）。
     *
     * 逐级之后行里**只写当前这一段**，不再写「NPC.小艾.外貌」整条 ——
     * 整条正是以前每行看起来都一样的根子（十行全被截成 `NPC.小艾…`）。
     */
    function varsLevelRow(opt) {
      const hasKids = Boolean(opt.hasKids)
      return h('div', {
        key: opt.key || opt.path || opt.seg,
        className: 'dsh-vars-row'
          + (hasKids ? ' is-drill' : '')
          + (opt.alt ? ' is-alt' : '')
          + (opt.fixed ? ' is-fixed' : '')
          + (opt.open ? ' is-open' : ''),
        title: opt.title || opt.path || opt.seg,
        onClick: hasKids ? opt.onOpen : opt.onPick,
      },
        h('span', { className: 'dsh-vars-mark' }, hasKids ? '▸' : '·'),
        h('span', { className: 'dsh-vars-path' }, h('b', null, opt.seg)),
        h('span', {
          className: 'dsh-vars-val',
          style: { fontSize: '12.5px' },
          title: String(opt.stat === undefined || opt.stat === null ? '' : opt.stat),
        }, String(opt.stat === undefined || opt.stat === null ? '' : opt.stat)),
        opt.action || null,
      )
    }

    function HudSettings(props) {
      const gameId = (props && props.gameId) || currentGameId()
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [addOpen, setAddOpen] = useState(false)
      const [query, setQuery] = useState('')
      // 「手动加一条」也改成逐级进入：`addAt` 记进到第几层（按段），跟添加模块同一个做法
      const [addAt, setAddAt] = useState([])
      // 自定义模块（右侧圆钮）
      const [modOpen, setModOpen] = useState(false)
      const [modQuery, setModQuery] = useState('')
      // 2.28.0：**一次只画一层**。这里存的不是「哪个节点展开了」，而是「进到第几层」
      // （按段）。点 `NPC` 就换成人名那一屏，别的分类跟着收起来；点人名才出字段。
      // 以前是可折叠的树 —— 打开 NPC 之后它下面摊着，上面还杵着 主角/时间/位置/资产，
      // 越往里点屏上的东西越多，看着像「全给你列出来」。现在屏上永远只有这一层。
      const [modAt, setModAt] = useState([])
      // 拖动排序：`dragRow` / `dragMod` 是正在拖的那条，`over*` 只用来画落点提示。
      // 2.30.0：屏幕上那几块谁上谁下，由用户在面板里拖出来，别再猜。
      const [dragRow, setDragRow] = useState('')
      const [overRow, setOverRow] = useState('')
      const [dragMod, setDragMod] = useState('')
      const [overMod, setOverMod] = useState('')

      const load = useCallback(async () => {
        try {
          const result = await host.call('vars', { gameId })
          setData(result || null)
          setError('')
        } catch (e) {
          setError('读变量失败：' + (e && e.message ? e.message : String(e)))
        }
      }, [gameId])
      useEffect(() => { load() }, [load])

      const save = async (patch) => {
        setBusy(true)
        setError('')
        try {
          await host.call('hud-set', { gameId, ...patch })
          // 正文里已经画出来的楼层要按新设置重画，不然得等缓存过期才看得到效果
          invalidateScenes(gameId)
          await load()
        } catch (e) {
          setError('没存上：' + (e && e.message ? e.message : String(e)))
        } finally {
          setBusy(false)
        }
      }

      if (error && !data) {
        return h('div', { style: { ...cardStyle, color: '#fca5a5', fontSize: '12.5px' } }, error)
      }
      if (!data) {
        return h('div', { style: { color: '#7c8798', fontSize: '12.5px', padding: '10px 0' } }, '正在读变量…')
      }

      const hud = data.hud || {}
      const settings = hud.settings || { show: true, hidden: [], pinned: [] }
      const hiddenList = Array.isArray(settings.hidden) ? settings.hidden : []
      const pinnedList = Array.isArray(settings.pinned) ? settings.pinned : []
      const modules = Array.isArray(settings.modules) ? settings.modules : []
      const auto = [
        { key: 'vital', label: '主角' },
        { key: 'attr', label: '属性' },
        { key: 'affinity', label: '好感' },
        { key: 'pinned', label: '自选' },
      ].reduce((out, group) => {
        for (const row of (hud[group.key] || [])) out.push({ ...row, groupLabel: group.label })
        return out
      }, [])
      const gone = (Array.isArray(hud.hidden) ? hud.hidden : []).map(row => ({ ...row, groupLabel: '已勾掉' }))
      // 面板里的行也按 `order` 排：舞台那边是按 order 混排的（主角块里数值行和主角的自选行
      // 挨着走），面板要是还按「主角 → 属性 → 好感」分组堆，拖完看着像没动
      const orderList = Array.isArray(settings.order) ? settings.order : []
      const rowsByOrder = (list) => {
        if (!orderList.length) return list
        const pos = new Map()
        orderList.forEach((path, index) => { if (!pos.has(path)) pos.set(path, index) })
        return list.slice().sort((a, b) => {
          const ai = pos.has(a.path) ? pos.get(a.path) : Number.MAX_SAFE_INTEGER
          const bi = pos.has(b.path) ? pos.get(b.path) : Number.MAX_SAFE_INTEGER
          return ai === bi ? 0 : (ai < bi ? -1 : 1)
        })
      }
      const rows = rowsByOrder(auto.concat(gone))

      /**
       * 拖动时「只能跟同一块里的换位置」。
       * 主角 / 属性 都进左上那一块，算一组；好感、自选各自一组；勾掉的自己一组 ——
       * 让「小艾的好感」拖到「自选」里去没有任何意义，屏幕上它也不会挪到那儿。
       */
      const dragGroupOf = (row) => {
        if (!row) return 'other'
        // 「已勾掉」那一段自成一块：它们只是留在下面备查，不该跟上面的行混着挪
        if (row.groupLabel === '已勾掉') return 'gone'
        const group = String(row.group || '')
        if (group === 'pinned') return 'pinned'
        if (group === 'vital' || group === 'attr') return 'hero'
        return group || 'other'
      }

      /** 拖完的顺序：把 from 挪到 to 那个位置（往下拖落在目标后面，往上拖落在前面） */
      const reorderRows = (fromPath, toPath) => {
        const paths = rows.map(row => row.path)
        const from = paths.indexOf(fromPath)
        const to = paths.indexOf(toPath)
        if (from < 0 || to < 0 || from === to) return
        const next = paths.slice()
        next.splice(from, 1)
        next.splice(to, 0, fromPath)
        const patch = { order: next }
        // 自选那一段的顺序同时写回 `pinned` 数组：别的地方（老版本、导出的配置）读的是它，
        // 两份顺序不一致迟早会打架
        const pinnedPaths = next.filter(path => pinnedList.some(item => item && item.path === path))
        if (pinnedPaths.length > 1) {
          const rest = pinnedList.filter(item => item && pinnedPaths.indexOf(item.path) < 0)
          patch.pinned = pinnedPaths
            .map(path => pinnedList.find(item => item && item.path === path))
            .concat(rest)
        }
        save(patch)
      }

      /** 「取消勾选」= 置灰留着，随时能勾回来；「删除」才是真的从自选里拿掉 */
      const setPinOff = (path, off) => {
        save({
          pinned: pinnedList.map((item) => {
            if (!item || item.path !== path) return item
            const copy = { ...item }
            if (off) copy.off = true
            else delete copy.off
            return copy
          }),
        })
      }
      const dropPin = (path) => save({ pinned: pinnedList.filter(item => !item || item.path !== path) })

      /** 自定义模块（右侧圆钮）的顺序同理，`modules` 数组的顺序就是圆钮的顺序 */
      const reorderModules = (fromPath, toPath) => {
        const paths = modules.map(mod => mod.path)
        const from = paths.indexOf(fromPath)
        const to = paths.indexOf(toPath)
        if (from < 0 || to < 0 || from === to) return
        const next = modules.slice()
        const moved = next.splice(from, 1)[0]
        next.splice(to, 0, moved)
        save({ modules: next })
      }

      const rowView = (row, index) => {
        const isHidden = hiddenList.indexOf(row.path) >= 0
        const pinItem = pinnedList.find(item => item && item.path === row.path) || null
        const isPinned = Boolean(pinItem)
        // 自选行「取消勾选」不删掉，只是 off —— 面板上置灰，随时能勾回来
        const isOff = Boolean(pinItem && pinItem.off)
        // 这一层读不到值（路径失效 / 还没结算）：留着让用户看得见、删得掉
        const isDead = Boolean(row.missing)
        const dropped = isOff || isHidden || isDead
        const title = isPinned
          ? pinLabelOf(row)
          : (row.name ? row.name + ' · ' + row.label : row.label)
        const group = dragGroupOf(row)
        const canDrag = !busy
        const isOver = overRow === row.path && dragRow && dragRow !== row.path
        return h('label', {
          key: row.path + '#' + index,
          title: row.path + (isDead ? '（这一层读不到值）' : ''),
          draggable: canDrag,
          onDragStart: (event) => {
            setDragRow(row.path)
            try {
              event.dataTransfer.effectAllowed = 'move'
              event.dataTransfer.setData('text/plain', row.path)
            } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:6705）：', __err) }
          },
          onDragOver: (event) => {
            if (!dragRow || dragRow === row.path) return
            const from = rows.find(item => item.path === dragRow)
            if (!from || dragGroupOf(from) !== group) return
            event.preventDefault()
            try { event.dataTransfer.dropEffect = 'move' } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:6712）：', __err) }
            setOverRow(row.path)
          },
          onDragLeave: () => { setOverRow(current => (current === row.path ? '' : current)) },
          onDrop: (event) => {
            event.preventDefault()
            const from = dragRow
            setDragRow('')
            setOverRow('')
            if (from && from !== row.path) reorderRows(from, row.path)
          },
          onDragEnd: () => { setDragRow(''); setOverRow('') },
          style: {
            display: 'flex', alignItems: 'center', gap: '8px',
            padding: '3px 0', cursor: busy ? 'default' : 'pointer',
            opacity: isDead ? 0.42 : (dropped ? 0.55 : 1),
            borderTop: isOver ? '1px solid #6ea8ff' : '1px solid transparent',
          },
        },
          h('span', {
            title: '按住拖动可以调顺序（只在同一块里换）',
            style: { flex: '0 0 auto', color: '#4d5866', fontSize: '11px', letterSpacing: '-1px', cursor: canDrag ? 'grab' : 'default' },
          }, '⠿'),
          h('input', {
            type: 'checkbox',
            checked: isPinned ? !isOff : !isHidden,
            disabled: busy,
            style: { width: '14px', height: '14px', accentColor: '#6ea8ff', cursor: 'pointer', margin: 0 },
            onChange: (event) => {
              const next = Boolean(event.target && event.target.checked)
              // 自选行：勾选 = 上台 / 取消 = 置灰留着（不是删掉，删掉有单独那颗钮）
              if (isPinned) {
                setPinOff(row.path, !next)
                return
              }
              const list = hiddenList.slice()
              const at = list.indexOf(row.path)
              if (next && at >= 0) list.splice(at, 1)
              if (!next && at < 0) list.push(row.path)
              save({ hidden: list })
            },
          }),
          h('span', {
            style: {
              flex: '1 1 auto', fontSize: '12.5px', minWidth: 0,
              color: dropped ? '#7c8798' : '#dfe4ec',
              textDecoration: isDead ? 'line-through' : 'none',
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            },
          }, title),
          h('span', {
            style: { color: dropped ? '#5f6b7d' : '#8b96a8', fontSize: '12px', fontVariantNumeric: 'tabular-nums' },
          }, isDead ? '读不到' : String(row.value || '')),
          h('span', { style: { color: '#5f6b7d', fontSize: '11px' } },
            isPinned
              ? (isDead ? '自选 · 失效' : (isOff ? '自选 · 已关'
                : (row.player ? '自选 · 并入主角' : '自选')))
              : row.groupLabel),
          // 删除只给自选行：自动挑出来的那几条没有「删除」这回事 ——
          // 它们来自变量本身，删掉只会在下一层重新冒出来（取消勾选才是它的「关掉」）
          isPinned
            ? h('button', {
                type: 'button',
                disabled: busy,
                title: '从自选里删掉（想再看得重新钉一条）',
                onClick: (event) => { event.preventDefault(); event.stopPropagation(); dropPin(row.path) },
                style: {
                  flex: '0 0 auto', background: 'none', border: '1px solid rgba(255,140,140,.35)',
                  color: '#e0928f', borderRadius: '6px', padding: '0 7px', lineHeight: '17px',
                  fontSize: '11px', fontFamily: 'inherit', cursor: busy ? 'default' : 'pointer',
                },
              }, '删除')
            : null,
        )
      }

      // 「钉一条」：从全部变量里挑。只列叶子，且排除已经在上面的
      // 「钉一条」：跟「变量」页的「全部变量」**同一套画法**（等宽路径 + 右对齐的值 + 行尾一颗钮），
      // 免得同一个东西在面板里长成两副样子。候选 = 全部标量，去掉已经在上面列着的。
      const outline = Array.isArray(data.outline) ? data.outline : []
      const taken = new Set(auto.map(row => row.path).concat(pinnedList.map(item => item && item.path)))
      const q = query.trim().toLowerCase()
      const pinPool = outline.filter(item => item && item.kind === 'value' && item.type !== 'array' && !taken.has(item.path))
      // 搜的时候平铺命中（要能一眼扫到「那个字段在哪一层」）；没搜索就逐级点开
      const pinHits = q
        ? pinPool.filter(item => !q
          || String(item.path).toLowerCase().includes(q)
          || String(item.value || '').toLowerCase().includes(q))
        : []
      const pinTree = addOpen && !q ? varsTreeOf(pinPool) : null
      const pinWalk = varsWalk(pinTree, addAt)
      const pinKids = pinTree ? Array.from(pinWalk.node.children.values()) : []

      /** 钉一条到上面「要显示哪些」，然后收起候选（`空格` = 用变量里的原名） */
      const pinIt = (item) => {
        if (!item || !item.path) return
        setAddOpen(false)
        setQuery('')
        setAddAt([])
        save({ pinned: pinnedList.concat([{ path: item.path, label: item.key }]) })
      }

      // 「添加模块」的候选：整棵树都能选（对象/数组正是模块最常接的东西），
      // 已经在列表里的不再出现 —— 同一个路径挂两个钮没有意义。
      //
      // 2.23.0 起不再是一坨平铺的路径。变量本身是棵树（`NPC > 小艾 > 外貌`），
      // 平铺列表里 `NPC.小艾.外貌` 和 `NPC.林小雨.外貌` 长得几乎一样，
      // 全靠眼力分辨，几十条就把人看花。现在：**没搜索词 → 逐级点开的树**，
      // **有搜索词 → 平铺命中 + 同名打包**（搜「胸围」把 N 个人的胸围合成一个钮）。
      const usedPaths = new Set()
      for (const mod of modules) {
        if (!mod) continue
        if (mod.path) usedPaths.add(mod.path)
        if (Array.isArray(mod.paths)) mod.paths.forEach(path => usedPaths.add(path))
      }
      const trimmed = modQuery.trim().toLowerCase()
      const canAdd = modules.length < 8
      const outlineLive = outline.filter(item => item && item.path && !usedPaths.has(item.path))

      const modHits = trimmed
        ? outlineLive.filter(item => String(item.path).toLowerCase().includes(trimmed)).slice(0, 40)
        : []

      // 同名打包：按最后一段分组，≥2 条才值得打包。
      //
      // 2.25.0 起**不再只收叶子**。以前有一句 `if (item.kind === 'object') continue`，
      // 于是「胸围」（值是 92）能打包，「穿搭」（下面还有上装 / 下装 / 外套）不能 ——
      // 而「每个人的穿搭」恰恰是最该并成一个钮的东西。它们现在都能进组，
      // 弹层里点进去再展开，跟「背包 › 药品 › 回复药」是同一套画法。
      const modPacks = (() => {
        if (!trimmed) return []
        const groups = new Map()
        for (const item of outlineLive) {
          const key = String(item.key || item.path.split('.').pop() || '')
          if (!key) continue
          const list = groups.get(key) || []
          list.push(item)
          groups.set(key, list)
        }
        return Array.from(groups.entries())
          .filter(([key, list]) => list.length >= 2 && key.toLowerCase().includes(trimmed))
          .map(([key, list]) => ({
            key,
            paths: list.map(item => item.path),
            // 组里全是值 → 「一行一个」；只要有一个带子项，包出来就得逐层点开
            nested: list.some(item => item.kind === 'object'),
          }))
          .slice(0, 5)
      })()

      // 树：按 `.` 拆段，段做节点，叶子带 outline 的原始条目
      const modTree = (() => {
        if (!modOpen || trimmed) return null
        const root = { children: new Map() }
        for (const item of outlineLive) {
          const segs = String(item.path).split('.')
          let node = root
          segs.forEach((seg, depth) => {
            const last = depth === segs.length - 1
            const path = segs.slice(0, depth + 1).join('.')
            const next = node.children.get(seg) || { seg, path, children: new Map(), item: null }
            if (last) next.item = item
            node.children.set(seg, next)
            node = next
          })
        }
        return root
      })()

      const addModule = (item, extra) => {
        if (!item || !item.path) return
        const label = String(item.label || item.key || item.path.split('.').pop() || item.path).slice(0, 14)
        const next = { path: item.path, label }
        if (extra && Array.isArray(extra.paths) && extra.paths.length > 1) next.paths = extra.paths
        setModOpen(false)
        setModQuery('')
        setModAt([])
        save({ modules: modules.concat([next]) })
      }

      // 顺着 `modAt` 往下走，走出去了（变量刷新后路径没了）就停在能到的最深处
      const modHere = (() => {
        let node = modTree
        if (!node) return null
        for (const seg of modAt) {
          const next = node.children.get(seg)
          if (!next) break
          node = next
        }
        return node
      })()
      const modKids = modHere ? Array.from(modHere.children.values()) : []
      const modPage = modKids.slice(0, MOD_TREE_PAGE)

      // 一层最多摊这么多行：背包里几百件东西的时候，全渲染出来要滚一屏半才到底
      const modNode = (node, index) => {
        const kids = Array.from(node.children.values())
        const hasKids = kids.length > 0
        const item = node.item
        // 已经接成钮的路径在 outline 里被剔掉了（`outlineLive`），这一行只剩孩子 ——
        // 计数就退回孩子数，别让右侧空出一块，看着像没读到
        const used = usedPaths.has(node.path)
        return varsLevelRow({
          key: 'mn-' + node.path,
          // 2.29.0：这三处（添加模块 / 全部变量 / 手动加一条）统一用同一行、同一个口味，
          // 不再各写一套 inline 样式
          seg: node.seg,
          path: node.path,
          hasKids,
          alt: index % 2 === 1,
          stat: hasKids
            ? String(((item && item.size) || kids.length)) + ' 项'
            : String((item && item.value) || ''),
          title: hasKids ? node.path + ' · 点进去看下一级' : node.path + ' · 点一下接成圆钮',
          onOpen: () => setModAt(modAt.concat([node.seg])),
          onPick: () => { if (item) addModule(item) },
          // 「整块」只给有子项的行 —— 叶子点一下就加了，再挂一颗按钮只是噪音，
          // 一屏十来行时右侧会变成一条按钮柱。
          action: hasKids
            ? h('button', {
                type: 'button',
                className: 'dsh-vars-btn',
                disabled: busy || !canAdd || used,
                title: used ? '这条已经在右边的圆钮里了' : '把这一整块接成一个圆钮（不用点进去）',
                onClick: (event) => { event.stopPropagation(); if (item) addModule(item) },
              }, used ? '已加' : '整块')
            : h('span', { className: 'dsh-vars-plus' }, '＋'),
        })
      }

      // 进去以后抬头那一行：返回上一级 + 现在在哪（中间各级都能点回去）
      const modTrail = () => varsTrail(modAt, setModAt)

      const modHitRow = (item) => h('button', {
        key: 'modc-' + item.path,
        type: 'button',
        style: {
          display: 'flex', width: '100%', alignItems: 'center', gap: '8px',
          background: 'none', border: 0, padding: '4px 2px', cursor: 'pointer',
          textAlign: 'left', color: '#cfd8e6', fontSize: '12px', fontFamily: 'inherit',
        },
        title: item.path,
        onClick: () => addModule(item),
      },
        h('span', { style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.path),
        h('span', { style: { flex: '0 0 auto', color: '#7c8798', fontSize: '11px' } },
          item.kind === 'object' ? '对象' : (item.kind === 'array' ? '列表' : String(item.value || '').slice(0, 18))),
      )

      return h('div', null,
        h('div', { style: cardStyle },
          h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: settings.show !== false,
              disabled: busy,
              style: { width: '15px', height: '15px', accentColor: '#6ea8ff', cursor: 'pointer', margin: 0 },
              onChange: (event) => save({ show: Boolean(event.target && event.target.checked) }),
            }),
            h('span', { style: { color: '#dfe4ec', fontSize: '13px' } }, '在舞台外圈显示信息'),
          ),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '8px' } },
            '主角状态在左上、在场人物在左侧、日期 / 地点 / 天气在右上、圆钮在右侧。'
            + '数值只看名字像「生命 / 法力 / 金钱 / 好感 / 属性」的项，别的数字不会拿来当状态；'
            + '一块内容都没有时整套外圈都不出现，立绘恢复满宽。'),
          error ? h('div', { style: { color: '#fca5a5', fontSize: '12px', marginTop: '8px' } }, error) : null,
        ),

        // 2.52.0：这两块原来是「灰字小标题」，跟页签级的 sectionTitle 长得一样，
        // 于是「状态栏」下面又冒出两个同级标题，看着像三层。现在降成卡内粗体标题 ——
        // 跟第一张卡（「在舞台外圈显示信息」）一个形态，三张并列。
        h('div', { style: { ...cardStyle, marginTop: '10px' } },
          h('div', { style: { fontWeight: 600, fontSize: '13px', marginBottom: '8px' } },
            '自定义模块（右侧圆钮）' + (modules.length > 1 ? '　·　按住 ⠿ 拖动可调顺序' : '')),
          modules.length
            ? h('div', null, modules.map(mod => h('div', {
                key: 'mod-' + mod.path,
                draggable: !busy,
                onDragStart: (event) => {
                  setDragMod(mod.path)
                  try {
                    event.dataTransfer.effectAllowed = 'move'
                    event.dataTransfer.setData('text/plain', mod.path)
                  } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:6995）：', __err) }
                },
                onDragOver: (event) => {
                  if (!dragMod || dragMod === mod.path) return
                  event.preventDefault()
                  try { event.dataTransfer.dropEffect = 'move' } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:7000）：', __err) }
                  setOverMod(mod.path)
                },
                onDragLeave: () => { setOverMod(current => (current === mod.path ? '' : current)) },
                onDrop: (event) => {
                  event.preventDefault()
                  const from = dragMod
                  setDragMod('')
                  setOverMod('')
                  if (from && from !== mod.path) reorderModules(from, mod.path)
                },
                onDragEnd: () => { setDragMod(''); setOverMod('') },
                style: {
                  display: 'flex', alignItems: 'center', gap: '8px', padding: '3px 0',
                  cursor: busy ? 'default' : 'grab',
                  borderTop: overMod === mod.path && dragMod && dragMod !== mod.path
                    ? '1px solid #6ea8ff'
                    : '1px solid transparent',
                },
              },
                h('span', {
                  style: { flex: '0 0 auto', color: '#4d5866', fontSize: '11px', letterSpacing: '-1px' },
                  title: '按住拖动可以调顺序（圆钮的左右上下顺序跟着变）',
                }, '⠿'),
                h('span', { style: { flex: '0 0 auto', color: '#6ea8ff', fontSize: '12px' } }, '◆'),
                h('span', {
                  style: { flex: '1 1 auto', color: '#dfe4ec', fontSize: '12.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                  title: mod.path,
                }, mod.label || mod.path),
                // 打包出来的模块：一条配置对着好几个路径，写清楚是几项
                Array.isArray(mod.paths) && mod.paths.length > 1
                  ? h('span', {
                      style: { flex: '0 0 auto', color: '#8fb6ee', fontSize: '10.5px', border: '1px solid rgba(110,168,255,.45)', borderRadius: '999px', padding: '0 6px', lineHeight: '15px' },
                      title: mod.paths.join('\n'),
                    }, mod.paths.length + ' 项')
                  : null,
                h('span', {
                  style: { flex: '0 1 auto', color: '#5f6b7d', fontSize: '11px', maxWidth: '42%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                  title: Array.isArray(mod.paths) && mod.paths.length > 1 ? mod.paths.join('\n') : mod.path,
                }, Array.isArray(mod.paths) && mod.paths.length > 1
                  ? mod.paths[0] + ' 等 ' + mod.paths.length + ' 条'
                  : mod.path),
                h('button', {
                  type: 'button',
                  style: btn(false, busy),
                  disabled: busy,
                  onClick: () => save({ modules: modules.filter(item => item.path !== mod.path) }),
                }, '去掉'),
              )))
            : h('div', { style: { color: '#8b96a8', fontSize: '12.5px', lineHeight: '1.8' } },
                '右边那排圆钮。可以接任意变量：装备栏的状态、背包、任务日志、声望表 —— 指一个路径就行，点圆钮展开看。'),
          h('div', { style: { display: 'flex', gap: '8px', marginTop: '10px', flexWrap: 'wrap' } },
            h('button', {
              type: 'button',
              style: btn(modOpen, busy),
              disabled: busy || modules.length >= 8,
              onClick: () => { setModOpen(value => !value); setModQuery(''); setModAt([]) },
            }, modOpen ? '取消添加' : (modules.length >= 8 ? '最多 8 个' : '＋ 添加模块')),
          ),
          modOpen
            ? h('div', { style: { marginTop: '10px' } },
                h('input', {
                  value: modQuery,
                  placeholder: '搜字段名，例如 胸围 / 装备栏 / 背包（留空则逐级点开）',
                  style: { ...inputStyle, width: '100%' },
                  onChange: (event) => { setModQuery(event.target.value || ''); setModAt([]) },
                }),
                // 同名打包：搜「胸围」出来一堆 `NPC.某某.胸围`，逐个加就爆 8 个上限。
                // 合成一个钮，弹层里一行一个人 —— 这才是「同名字段」该有的样子。
                // 「穿搭」这种带子项的也走这条路：点进去再展开一层。
                modPacks.length
                  ? h('div', { style: { marginTop: '8px' } },
                      modPacks.map(pack => h('button', {
                        key: 'pack-' + pack.key,
                        type: 'button',
                        style: { ...btn(true, busy || !canAdd), width: '100%', textAlign: 'left', marginBottom: '6px' },
                        disabled: busy || !canAdd,
                        title: pack.paths.join('\n'),
                        onClick: () => addModule(
                          { path: pack.paths[0], key: pack.key, label: pack.key },
                          { paths: pack.paths },
                        ),
                      },
                        '＋ 打包「' + pack.key + '」· ' + pack.paths.length + ' 项',
                        h('span', { style: { color: '#8b96a8', fontSize: '11px', marginLeft: '8px', fontWeight: 400 } },
                          pack.nested ? '弹层里逐层点开' : '弹层里一行一个'),
                      )),
                    )
                  : null,
                // 面包屑放在滚动框**外面**：这一层几十行、滚到中间也还能一眼看到怎么退回去
                trimmed ? null : modTrail(),
                h('div', { style: { marginTop: trimmed ? '8px' : '4px', maxHeight: '210px', overflow: 'auto' } },
                  trimmed
                    ? (modHits.length
                        ? modHits.map(modHitRow)
                        : h('div', { style: { color: '#7c8798', fontSize: '12px', padding: '4px 0' } }, '没有可加的路径'))
                    : (modKids.length
                        ? modPage.map(node => modNode(node)).concat(
                            modKids.length > MOD_TREE_PAGE
                              ? [h('div', {
                                  key: 'mn-more',
                                  style: { padding: '4px 0', color: '#6b7688', fontSize: '11.5px' },
                                }, '… 还有 ' + (modKids.length - MOD_TREE_PAGE) + ' 项（搜索可以直接跳到）')]
                              : [],
                          )
                        : h('div', { style: { color: '#7c8798', fontSize: '12px', padding: '4px 0' } },
                            modAt.length ? '这一层是空的。' : '没有可加的路径')),
                ),
                h('div', { style: { color: '#6b7688', fontSize: '11.5px', lineHeight: '1.7', marginTop: '6px' } },
                  '▸ 一次只显示一层：点一行就进到它里面（别的会收起来），左上角「‹ 返回」退回来。'
                  + '「整块」不用进去，直接把这一块接成钮；叶子（· 开头）点一下就加。'),
              )
            : null,
        ),

        h('div', { style: { ...cardStyle, marginTop: '10px' } },
          h('div', { style: { fontWeight: 600, fontSize: '13px', marginBottom: '8px' } },
            '要显示哪些（' + auto.filter(row => hiddenList.indexOf(row.path) < 0
              && !(row.group === 'pinned' && (row.off || row.missing))).length + ' 项）'
            + (rows.length > 1 ? '　·　按住 ⠿ 拖动可调顺序' : '')),
          rows.length
            ? h('div', null, rows.map(rowView))
            : h('div', { style: { color: '#8b96a8', fontSize: '12.5px', lineHeight: '1.8' } },
                '这一层没挑出可显示的数值 —— 变量可能还没结算完，或者这张卡的字段名不在这套词表里。'
                + '下面可以手动钉一条。'),
          h('div', { style: { display: 'flex', gap: '8px', marginTop: '10px', flexWrap: 'wrap' } },
            h('button', {
              type: 'button',
              style: btn(addOpen, busy),
              onClick: () => { setAddOpen(value => !value); setQuery(''); setAddAt([]) },
            }, addOpen ? '取消添加' : '＋ 手动加一条'),
          ),
          addOpen
            ? h('div', { style: { marginTop: '10px' } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                  h('input', {
                    value: query,
                    placeholder: '搜路径或值（' + pinPool.length + ' 项可加；留空则逐级点开）',
                    style: { ...inputStyle, flex: '1 1 220px', boxSizing: 'border-box' },
                    onChange: (event) => { setQuery(event.target.value || ''); setAddAt([]) },
                  }),
                  h('span', { style: hintLine }, '钉住的会一直显示在舞台外圈'),
                ),
                // 面包屑在滚动框**外面**：这一层几十行，滚到中间也够得着怎么退回去
                varsTrail(pinWalk.at, setAddAt),
                h('div', { className: 'dsh-vars', style: { marginTop: '8px', maxHeight: '320px' } },
                  varsHeadRow('加'),
                  h('div', { className: 'dsh-vars-list' },
                    q
                      // 搜了就平铺命中：要能一眼扫到「那个字段到底在哪一层」
                      ? (pinHits.length
                          ? varsBanded(pinHits, (item, alt) => varsRowView({
                              key: 'pin-' + item.path,
                              path: item.path,
                              value: item.value,
                              alt: alt % 2 === 1,
                              action: h('button', {
                                type: 'button',
                                className: 'dsh-vars-btn',
                                disabled: busy,
                                title: '钉到上面「要显示哪些」',
                                onClick: () => pinIt(item),
                              }, '加'),
                            }))
                          : h('div', { className: 'dsh-vars-empty' }, '没有匹配的变量。'))
                      // 没搜索就逐级：一次只画这一层
                      : (pinKids.length
                          ? pinKids.slice(0, MOD_TREE_PAGE).map((node, index) => {
                              const kids = node.children.size
                              return varsLevelRow({
                                key: 'pin-' + node.path,
                                seg: node.seg,
                                path: node.path,
                                hasKids: kids > 0,
                                alt: index % 2 === 1,
                                stat: kids ? kids + ' 项' : String((node.item && node.item.value) || ''),
                                title: node.path + (kids ? ' · 点进去看下一级' : ' · 点一下钉到上面'),
                                onOpen: () => setAddAt(pinWalk.at.concat([node.seg])),
                                onPick: () => pinIt(node.item),
                                action: kids
                                  ? h('span', { className: 'dsh-vars-plus' }, '')
                                  : h('button', {
                                      type: 'button',
                                      className: 'dsh-vars-btn',
                                      disabled: busy,
                                      title: '钉到上面「要显示哪些」',
                                      onClick: (event) => { event.stopPropagation(); pinIt(node.item) },
                                    }, '加'),
                              })
                            })
                          : h('div', { className: 'dsh-vars-empty' },
                              pinWalk.at.length ? '这一层里没有能钉的标量。' : '这一层没有能钉的标量变量。')),
                  ),
                ),
              )
            : null,
        ),
      )
    }

    function VarsPage(props) {
      const gameId = (props && props.gameId) || currentGameId()
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState('')
      // 展开的东西：`value:<字段>` / `source:<字段>` / `path:<树里的路径>`
      // 一次只开一个 —— 两三张面板叠在一起就找不到自己在改哪一项
      const [open, setOpen] = useState('')
      const [draft, setDraft] = useState('')
      // 换源面板里的搜索：要能改成「别人的性别」，就不能只给一排候选
      const [srcQuery, setSrcQuery] = useState('')
      const [allOpen, setAllOpen] = useState(false)
      const [allQuery, setAllQuery] = useState('')
      // 「全部变量」也是逐级进入（2.29.0）：`allAt` 记进到第几层，跟添加模块同一个做法。
      // 以前是一整屏 266 条平铺路径 —— 每行都是 `NPC.小艾…`，谁也认不出谁。
      const [allAt, setAllAt] = useState([])

      const load = useCallback(async () => {
        try {
          const result = await host.call('vars', { gameId })
          setData(result || null)
          setError('')
        } catch (e) {
          setError('读变量失败：' + (e && e.message ? e.message : String(e)))
        }
      }, [gameId])

      useEffect(() => { load() }, [load])

      /** 换源：这一项以后从 `path` 读（空 = 回到自动认） */
      const choose = async (key, path) => {
        setBusy(key)
        setError('')
        try {
          await host.call('vars-set', { gameId, key, path })
          setOpen('')
          // 映射一换，正文那边的「这轮在哪 / 用哪张图」就全变了，缓存的旧答案必须作废
          invalidateScenes(gameId)
          await load()
        } catch (e) {
          setError('没改成：' + (e && e.message ? e.message : String(e)))
        } finally {
          setBusy('')
        }
      }

      /** 改值：这一项就是 `value`（空 = 回到变量里原来那个值） */
      const saveValue = async (key, value) => {
        setBusy(key)
        setError('')
        try {
          await host.call('vars-fixed-set', { gameId, key, value })
          setOpen('')
          setDraft('')
          // 同理：改完天气 / 地点，舞台上已经画出来的楼层要重问一次，
          // 否则用户看到的是缓存里的旧天气，还以为没改成（切走再切回来也一样）。
          invalidateScenes(gameId)
          await load()
        } catch (e) {
          setError('没改成：' + (e && e.message ? e.message : String(e)))
        } finally {
          setBusy('')
        }
      }

      const openValue = (key, current) => {
        if (open === 'value:' + key) { setOpen(''); return }
        setOpen('value:' + key)
        setDraft(current || '')
        setSrcQuery('')
      }
      const openSource = (key) => {
        if (open === 'source:' + key) { setOpen(''); return }
        setOpen('source:' + key)
        setSrcQuery('')
        setDraft('')
      }

      if (error && !data) {
        return h('div', { style: { ...cardStyle, color: '#fca5a5' } }, error)
      }
      if (!data) {
        return h('div', { style: { color: '#7c8798', padding: '20px 0' } }, '正在读变量…')
      }

      const fields = data.fields || []
      const found = fields.filter(item => item.value).length
      const missing = data.missing || []
      const outline = data.outline || []
      // 全部变量只列能改的（标量），对象和数组另算一行提示
      const leaves = outline.filter(node => node.kind === 'value' && node.type !== 'array')
      const allQ = allQuery.trim().toLowerCase()
      // 搜了就平铺命中；没搜就逐级点开（只画当前这一层）
      const allHits = allQ
        ? leaves.filter(node => (node.path + ' ' + String(node.value || '')).toLowerCase().includes(allQ))
        : []
      const allTree = varsTreeOf(leaves)
      const allWalk = varsWalk(allTree, allAt)
      const allKids = Array.from(allWalk.node.children.values())

      /** 叶子行的改值编辑器：平铺与逐级两种画法共用一份 */
      const editorOf = (node) => h('div', { style: { ...editorBox, margin: '2px 8px 8px' } },
        h('div', { style: hintLine },
          '改「' + node.path + '」的值：只影响插件显示，不写游戏存档。'),
        h('div', { style: { display: 'flex', gap: '6px', marginTop: '6px', flexWrap: 'wrap' } },
          h('input', {
            style: { ...inputStyle, flex: '1 1 140px' },
            value: draft,
            placeholder: node.type === 'number' ? '填数字' : (node.type === 'bool' ? '是 / 否' : '填一个值'),
            onChange: (event) => setDraft(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter') saveValue(node.path, draft) },
          }),
          node.type === 'bool'
            ? h('button', { type: 'button', style: seg(draft === '是'), onClick: () => setDraft('是') }, '是')
            : null,
          node.type === 'bool'
            ? h('button', { type: 'button', style: seg(draft === '否'), onClick: () => setDraft('否') }, '否')
            : null,
          h('button', {
            type: 'button',
            style: btn(true, busy === node.path || !draft.trim()),
            disabled: busy === node.path || !draft.trim(),
            onClick: () => saveValue(node.path, draft),
          }, '保存'),
          node.fixed
            ? h('button', {
              type: 'button',
              style: btn(false, busy === node.path),
              disabled: busy === node.path,
              onClick: () => saveValue(node.path, ''),
            }, '恢复原值')
            : null
        )
      )

      /**
       * 叶子行（能改值的那种）。
       * 平铺命中时画整条路径（要看清是哪一层的）；逐级时只画当前这一段。
       */
      const leafRow = (node, alt) => {
        const key = 'path:' + node.path
        const isOpen = open === key
        const turn = () => {
          if (isOpen) { setOpen(''); return }
          setOpen(key)
          setDraft(node.fixed ? String(node.value || '') : '')
        }
        return h('div', { key: 'leaf-' + node.path },
          allQ
            ? varsRowView({
                path: node.path,
                value: node.value,
                alt: alt % 2 === 1,
                open: isOpen,
                fixed: Boolean(node.fixed),
                action: h('button', {
                  type: 'button',
                  className: 'dsh-vars-btn' + (isOpen ? ' is-on' : ''),
                  disabled: busy === node.path,
                  onClick: (event) => { event.stopPropagation(); turn() },
                }, isOpen ? '收起' : '改'),
              })
            : varsLevelRow({
                key: 'lv-' + node.path,
                seg: node.path.split('.').pop(),
                path: node.path,
                hasKids: false,
                alt: alt % 2 === 1,
                open: isOpen,
                fixed: Boolean(node.fixed),
                stat: node.value,
                title: node.path + ' · 点一下改值',
                onPick: turn,
                action: h('button', {
                  type: 'button',
                  className: 'dsh-vars-btn' + (isOpen ? ' is-on' : ''),
                  disabled: busy === node.path,
                  onClick: (event) => { event.stopPropagation(); turn() },
                }, isOpen ? '收起' : '改'),
              }),
          isOpen ? editorOf(node) : null,
        )
      }

      const valueEditor = (key, title, current, fixedValue) => h('div', { style: editorBox },
        h('div', { style: hintLine },
          '把「' + title + '」改成：只改插件看到的值 —— 背景、立绘、地点条按它走；',
          '不写游戏存档，剧情里的数字还是原来那个。'),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '7px', flexWrap: 'wrap' } },
          key === 'playerGender'
            ? ['男', '女', '其他'].map(word => h('button', {
              key: 'q-' + word,
              type: 'button',
              style: seg(draft === word),
              onClick: () => setDraft(word),
            }, word))
            : null,
          h('input', {
            style: { ...inputStyle, flex: '1 1 160px', minWidth: '120px' },
            value: draft,
            placeholder: current || '填一个值',
            onChange: (event) => setDraft(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter') saveValue(key, draft) },
          }),
          h('button', {
            type: 'button',
            style: btn(true, busy === key || !draft.trim()),
            disabled: busy === key || !draft.trim(),
            onClick: () => saveValue(key, draft),
          }, '保存'),
          fixedValue
            ? h('button', {
              type: 'button',
              style: btn(false, busy === key),
              disabled: busy === key,
              onClick: () => saveValue(key, ''),
            }, '恢复原值')
            : null
        )
      )

      const sourcePicker = (field) => {
        const query = srcQuery.trim().toLowerCase()
        // 搜索命中的从整棵树里找（不然「改成别人的性别」这种需求永远选不到）；
        // 没搜索时先给「名字像这个字段的」，那是最可能的一条
        const searched = query
          ? leaves.filter(node => (node.path + ' ' + String(node.value || '')).toLowerCase().includes(query)).slice(0, 30)
          : []
        return h('div', { style: editorBox },
          h('div', { style: hintLine },
            '换源：让插件去变量树的哪一条读「' + field.label + '」。这是改「从哪读」，不是改值 ——',
            '想直接把值填成别的，用左边那颗「改值」。'),
          h('input', {
            style: { ...inputStyle, width: '100%', marginTop: '7px', boxSizing: 'border-box' },
            value: srcQuery,
            placeholder: '搜变量名或值，比如「性别」「好感」',
            onChange: (event) => setSrcQuery(event.target.value),
          }),
          query
            ? h('div', { style: { maxHeight: '190px', overflowY: 'auto', marginTop: '6px' } },
              searched.length
                ? searched.map(item => h('button', {
                  key: 's-' + item.path,
                  type: 'button',
                  disabled: busy === field.key,
                  onClick: () => choose(field.key, item.path),
                  style: {
                    display: 'block', width: '100%', textAlign: 'left',
                    background: item.path === field.path ? 'rgba(96,165,250,.16)' : 'transparent',
                    border: 'none', borderTop: '1px solid rgba(255,255,255,.04)',
                    color: '#dfe4ec', padding: '6px 8px', cursor: 'pointer',
                    fontFamily: 'inherit', fontSize: '12px',
                  },
                  title: item.path,
                },
                  h('span', { style: { color: '#9fb0c8' } }, item.path),
                  h('span', { style: { color: '#6f7c8f', marginLeft: '8px' } },
                    '= ' + String(item.value || '').slice(0, 36))))
                : h('div', { style: { padding: '8px 2px', color: '#7c8798', fontSize: '12px' } }, '没有匹配的变量。'))
            : h('div', { style: { maxHeight: '210px', overflowY: 'auto', marginTop: '6px' } },
              field.live && field.live.length
                ? h('div', { style: { padding: '2px 2px 6px', fontSize: '11.5px', color: '#86efac' } },
                  '常见写法里现在读得到：' + field.live.join(' · '))
                : null,
              (field.shortlist || []).length
                ? field.shortlist.map(item => h('button', {
                  key: 'p-' + item.path,
                  type: 'button',
                  disabled: busy === field.key,
                  onClick: () => choose(field.key, item.path),
                  style: {
                    display: 'block', width: '100%', textAlign: 'left',
                    background: item.path === field.path ? 'rgba(96,165,250,.16)' : 'transparent',
                    border: 'none', borderTop: '1px solid rgba(255,255,255,.04)',
                    color: '#dfe4ec', padding: '6px 8px', cursor: 'pointer',
                    fontFamily: 'inherit', fontSize: '12px',
                  },
                  title: item.path,
                },
                  h('span', { style: { color: '#9fb0c8' } }, item.path),
                  h('span', { style: { color: '#6f7c8f', marginLeft: '8px' } },
                    '= ' + String(item.value || '').slice(0, 36)),
                  item.otherPerson
                    ? h('span', { style: { color: '#fca5a5', marginLeft: '6px', fontSize: '11px' } }, '别人的字段')
                    : null))
                : h('div', { style: { padding: '8px 2px', color: '#7c8798', fontSize: '12px' } },
                  '变量树里没有像「' + field.label + '」的字段。上面搜一下，或者确认这局的变量结算了没有。'))
        )
      }

      return h('div', null,
        // ---------- 抬头 ----------
        // 2.52.0：这一页以前全是裸卡片，跟「显示」「配乐」那两页的「灰字小标题 + 卡片」
        // 不是一套。现在统一：先小标题，再内容。
        h('div', { style: sectionTitle }, '这一层的变量'),
        h('div', { style: { ...cardStyle, marginBottom: '12px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            h('span', { style: { color: '#dfe4ec', fontSize: '13.5px', fontWeight: 600 } },
              data.cardName || '还没认出这张卡'),
            h('span', { style: { color: '#7c8798', fontSize: '12px' } },
              data.turn ? '第 ' + data.turn + ' 层的变量' : '还没有层'),
            h('span', { style: { color: found === fields.length ? '#86efac' : '#fcd34d', fontSize: '12px' } },
              found + ' / ' + (fields.length || 8) + ' 个字段读到了'),
            data.fixedCount
              ? h('span', { style: { color: '#f0abfc', fontSize: '12px' } }, data.fixedCount + ' 项被你改过')
              : null,
            h('span', { style: { flex: '1 1 auto' } }),
            h('button', {
              type: 'button',
              style: btn(false, busy === '__load'),
              onClick: () => {
                setBusy('__load')
                // 「重新读一次」多半是用户觉得没生效 —— 顺手把正文的场景缓存也作废，
                // 不然面板刷新了、舞台还是老样子，看着更像坏了
                invalidateScenes(gameId)
                load().then(() => setBusy(''))
              },
            }, '重新读一次')
          ),
          h('div', { style: { ...hintLine, marginTop: '6px' } },
            data.hasVars
              ? '每个字段有两颗按钮：'
                + '「改值」= 把这一项填成别的（只影响插件显示，不写存档）；'
                + '「换源」= 这一项从变量树的哪一条读。粉标的都是你改过的值。'
              : (data.note || '这一层还没有变量。')),
          error ? h('div', { style: { color: '#fca5a5', fontSize: '12px', marginTop: '6px' } }, error) : null
        ),

        // ---------- 一行一字段 ----------
        fields.length
          ? h('div', { style: { ...cardStyle, padding: '4px 0' } },
            fields.map((field) => {
              const style = HOW_STYLE[field.how] || null
              const current = field.fixedValue || field.fixedByPath || ''
              const isEditorOpen = open === 'value:' + field.key
              const isSourceOpen = open === 'source:' + field.key
              return h('div', { key: field.key, style: { borderBottom: '1px solid rgba(255,255,255,.05)' } },
                h('div', {
                  style: {
                    display: 'flex', alignItems: 'center', gap: '8px',
                    padding: '8px 14px', minHeight: '38px',
                  },
                },
                  h('span', { style: { width: '72px', flex: '0 0 auto', color: '#9fb0c8', fontSize: '12.5px' } }, field.label),
                  h('span', {
                    style: {
                      flex: '1 1 auto', minWidth: 0,
                      color: field.value ? (field.fixedValue || field.fixedByPath ? '#f0abfc' : '#dfe4ec') : '#6b7688',
                      fontSize: '13px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                    },
                    title: field.hint || '',
                  }, field.value || '没读到'),
                  style
                    ? h('span', {
                      style: {
                        flex: '0 0 auto', fontSize: '11px', padding: '1px 7px', borderRadius: '999px',
                        color: style.color, border: '1px solid ' + style.border,
                      },
                      title: style.title,
                    }, field.how)
                    : null,
                  h('span', {
                    style: {
                      flex: '0 1 auto', maxWidth: '190px', fontSize: '11.5px', color: '#6f7c8f',
                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                    },
                    title: field.path || '',
                  }, field.path || ''),
                  h('button', {
                    type: 'button',
                    style: { ...btn(isEditorOpen, busy === field.key), padding: '4px 9px', fontSize: '12px' },
                    disabled: busy === field.key,
                    title: '把这一项的值填成别的（只影响插件显示）',
                    onClick: () => openValue(field.key, current || field.value),
                  }, '改值'),
                  h('button', {
                    type: 'button',
                    style: { ...btn(isSourceOpen, busy === field.key), padding: '4px 9px', fontSize: '12px' },
                    disabled: busy === field.key,
                    title: '这一项从变量树的哪一条读',
                    onClick: () => openSource(field.key),
                  }, '换源'),
                  (field.manual || field.fixedValue || field.fixedByPath)
                    ? h('button', {
                      type: 'button',
                      style: { ...btn(false, busy === field.key), padding: '4px 8px', fontSize: '12px' },
                      disabled: busy === field.key,
                      title: '都恢复成自动：去掉手动指定的路径和你改过的值',
                      onClick: async () => {
                        setBusy(field.key)
                        try {
                          if (field.manual) await host.call('vars-set', { gameId, key: field.key, path: '' })
                          if (field.fixedValue) await host.call('vars-fixed-set', { gameId, key: field.key, value: '' })
                          if (field.fixedByPath && field.path) await host.call('vars-fixed-set', { gameId, key: field.path, value: '' })
                          setOpen('')
                          await load()
                        } catch (e) {
                          setError('没恢复成：' + (e && e.message ? e.message : String(e)))
                        } finally { setBusy('') }
                      },
                    }, '✕')
                    : null
                ),

                // 你指的路径这一层没内容：说清楚现在用的是别处，别让人以为映射没生效
                field.manualMiss
                  ? h('div', { style: { padding: '0 14px 8px 96px', color: '#fcd34d', fontSize: '11.5px' } },
                    '你指的 ' + field.manualMiss + ' 这一层是空的，现在临时用的是 '
                    + (field.path || '别处') + '。')
                  : null,

                isEditorOpen
                  ? valueEditor(field.key, field.label, field.value, field.fixedValue || field.fixedByPath)
                  : null,

                isSourceOpen ? sourcePicker(field) : null
              )
            })
          )
          : null,

        // ---------- 全部变量（每一格都能改） ----------
        h('div', { style: sectionTitle },
          '全部变量（' + leaves.length + ' 项）'),
        h('div', { style: { ...cardStyle, marginBottom: '12px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('button', {
              type: 'button',
              style: btn(allOpen, false),
              onClick: () => {
                setAllOpen(value => !value)
                setAllQuery('')
                setAllAt([])
                setOpen('')
              },
            }, (allOpen ? '收起 ▼' : '展开 ▶')),
            h('span', { style: { ...hintLine, flex: '1 1 auto' } },
              '上面那几行是插件要用的字段；其余的变量（好感、生命、金钱……）在这里也能逐个改。')
          ),
          allOpen
            ? h('div', { style: { marginTop: '8px' } },
              h('input', {
                style: { ...inputStyle, width: '100%', boxSizing: 'border-box', marginBottom: '8px' },
                value: allQuery,
                placeholder: '搜路径或值（' + leaves.length + ' 项可改；留空则逐级点开）',
                onChange: (event) => { setAllQuery(event.target.value); setAllAt([]) },
              }),
              // 面包屑在滚动框**外面**：这一层几十行，滚到中间也够得着怎么退回去
              // 换层顺手把摊开着的编辑器收掉 —— 留着它只会让人以为「改的还是上一屏那条」
              varsTrail(allWalk.at, (next) => { setAllAt(next); setOpen('') }),
              h('div', { className: 'dsh-vars', style: { maxHeight: '360px' } },
                varsHeadRow('改'),
                h('div', { className: 'dsh-vars-list' },
                  allQ
                    // 搜了就平铺命中：要能一眼扫到「那个字段到底在哪一层」
                    ? (allHits.length
                        ? varsBanded(allHits, (node, alt) => leafRow(node, alt))
                        : h('div', { className: 'dsh-vars-empty' }, '没有匹配的变量。'))
                    // 没搜索就逐级：一次只画这一层
                    : (allKids.length
                        ? allKids.slice(0, MOD_TREE_PAGE).map((node, index) => {
                            const kids = node.children.size
                            if (!kids) return node.item ? leafRow(node.item, index) : null
                            return varsLevelRow({
                              key: 'av-' + node.path,
                              seg: node.seg,
                              path: node.path,
                              hasKids: true,
                              alt: index % 2 === 1,
                              stat: kids + ' 项',
                              title: node.path + ' · 点进去看下一级',
                              onOpen: () => { setAllAt(allWalk.at.concat([node.seg])); setOpen('') },
                              action: h('span', { className: 'dsh-vars-plus' }, ''),
                            })
                          })
                        : h('div', { className: 'dsh-vars-empty' },
                            allWalk.at.length ? '这一层里没有能改的标量。' : '这一层没有能改的标量变量。')),
                ),
              )
            )
            : null
        ),

        // ---------- 这一页帮不上忙时的出口 ----------
        missing.length
          ? h('div', { style: { ...cardStyle, marginTop: '12px', color: '#fcd34d', fontSize: '12px', lineHeight: 1.8 } },
            '有 ' + missing.length + ' 个字段没认出来：'
            + missing.map(key => {
              const field = fields.find(item => item.key === key)
              return field ? field.label : key
            }).join('、')
            + '。认不出来的字段会退回默认（背景用默认图、人物按正文认），不影响正文。'
            + '想让它对上，就点「换源」指一条，或者直接「改值」。')
          : null
      )
    }

    // ──────────────────────────────────────────────────────────
    // 「关于与更新」页（2.62.0）
    // 只展示 + 检查更新（查 GitHub 最新 Release）；真正的「更新」在酒馆「设置 → DSH Tavern → 插件」里点。
    // 三个插件的这一页用同一套版式：版本 → 检查更新 → 更新日志 → 怎么更新 → 数据在哪 → 上手清单 → 系列插件。
    // ──────────────────────────────────────────────────────────
    const ABOUT_CARD = {
      background: '#1c222d',
      border: '1px solid rgba(255,255,255,.08)',
      borderRadius: '10px',
      padding: '14px 16px',
      marginBottom: '12px',
      color: '#dfe4ec',
      fontSize: '13px',
      lineHeight: 1.7,
    }
    const ABOUT_MUTED = { color: '#9aa3b2', fontSize: '12px', lineHeight: 1.65 }
    const ABOUT_TITLE = { fontSize: '14px', fontWeight: 600, marginBottom: '8px', color: '#f0f3f8' }
    const ABOUT_BTN = {
      background: 'rgba(110,168,255,.16)', color: '#bcd4ff', border: '1px solid rgba(110,168,255,.35)',
      borderRadius: '8px', padding: '5px 12px', cursor: 'pointer', fontFamily: 'inherit', fontSize: '12.5px',
    }
    const ABOUT_LINK = { color: '#8bb8ff', textDecoration: 'none' }
    function VnAboutPage(props) {
      const onTab = props && props.onTab
      const [info, setInfo] = useState(null)
      const [err, setErr] = useState('')
      const [checking, setChecking] = useState(false)
      const [update, setUpdate] = useState(null)
      useEffect(() => {
        let alive = true
        if (!host || typeof host.call !== 'function') { setErr('浏览器侧拿不到插件接口'); return undefined }
        host.call('about', {}).then((res) => { if (alive) setInfo(res) }).catch((e) => { if (alive) setErr(String((e && e.message) || e)) })
        return () => { alive = false }
      }, [])
      const runCheck = () => {
        if (checking) return
        setChecking(true)
        setUpdate(null)
        host.call('check-update', {}).then((res) => { setUpdate(res || { error: '没有返回结果' }) })
          .catch((e) => setUpdate({ error: String((e && e.message) || e) }))
          .finally(() => setChecking(false))
      }
      if (err) return h('div', { style: ABOUT_CARD }, '关于信息没读出来：' + err)
      if (!info) return h('div', { style: ABOUT_CARD }, '正在读取版本信息…')
      const version = String(info.version || '')
      const source = info.source || {}
      const data = info.data || {}
      const check = update
      let checkLine = ''
      if (check) {
        if (check.error) checkLine = check.error
        else if (check.noRelease) checkLine = '这个仓库还没发过版本（Release）'
        else if (check.hasUpdate) checkLine = '有新版本 v' + check.latest + (check.publishedAt ? ('（' + String(check.publishedAt).slice(0, 10) + ' 发布）') : '')
        else checkLine = '当前已是最新版本' + (check.latest ? ('（v' + check.latest + '）') : '')
      }
      return h('div', null,
        h('div', { style: ABOUT_CARD },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            h('span', { style: { fontSize: '15px', fontWeight: 600 } }, info.title || '视觉小说'),
            h('span', { style: { fontSize: '12px', color: '#9aa6b8', padding: '1px 8px', borderRadius: '999px', background: 'rgba(255,255,255,.06)' } }, 'v' + version),
            h('span', { style: { fontSize: '12px', color: '#9aa6b8', padding: '1px 8px', borderRadius: '999px', background: 'rgba(255,255,255,.06)' } }, source.label || '手动放入'),
          ),
          h('div', { style: Object.assign({}, ABOUT_MUTED, { marginTop: '6px' }) }, info.tagline || ''),
          h('div', { style: { marginTop: '10px', display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            h('button', { type: 'button', style: ABOUT_BTN, disabled: checking, onClick: runCheck }, checking ? '正在检查…' : '检查更新'),
            checkLine ? h('span', { style: { fontSize: '12.5px', color: check && check.hasUpdate ? '#f0c674' : (check && check.error ? '#f0b45c' : '#9aa3b2') } }, checkLine) : null,
            check && check.hasUpdate && check.url ? h('a', { href: check.url, target: '_blank', rel: 'noopener noreferrer', style: ABOUT_LINK }, '看这一版的更新说明 →') : null,
          ),
        ),
        h('div', { style: ABOUT_CARD },
          h('div', { style: ABOUT_TITLE }, '更新日志'),
          (info.changelog || []).map((entry, idx) => h('details', { key: entry.version, open: idx < 2, style: { marginBottom: '6px' } },
            h('summary', { style: { cursor: 'pointer', color: '#dfe4ec', fontSize: '13px' } },
              'v' + entry.version + (entry.version === version ? '（当前）' : '') + (entry.date ? '　' + entry.date : '')),
            h('div', { style: { padding: '6px 0 2px 12px', borderLeft: '2px solid rgba(255,255,255,.10)', marginLeft: '6px' } },
              (entry.groups || []).map((group, gi) => h('div', { key: gi, style: { marginBottom: '6px' } },
                h('div', { style: { fontSize: '12px', color: '#8fb8ff', marginBottom: '2px' } }, group.title),
                (group.items || []).map((item, ii) => h('div', { key: ii, style: { fontSize: '12.5px', color: '#cfd6e2', lineHeight: 1.65 } }, '· ' + item)),
              )),
            ),
          )),
        ),
        h('div', { style: ABOUT_CARD },
          h('div', { style: ABOUT_TITLE }, '怎么更新'),
          h('div', { style: { fontSize: '12.5px', color: '#cfd6e2', lineHeight: 1.75 } },
            source.kind === 'github'
              ? '① 你这份是从 GitHub 仓库装的：到「设置 → DSH Tavern → 插件」找到本插件，点「更新」即可；旧版会自动备份到 data\\plugin-backups\\。'
              : '① 推荐以后用 GitHub 仓库安装（设置 → DSH Tavern → 插件 → 粘贴仓库地址），以后就能在那页一键更新；现在是「' + (source.label || '手动放入') + '」，下载新包覆盖或重新上传 ZIP 即可。',
          ),
          h('div', { style: { fontSize: '12.5px', color: '#cfd6e2', lineHeight: 1.75 } }, '② 更新完必须「完全退出 DSH 再重开」（托盘退出），页面按 Ctrl+F5 刷新。'),
          h('div', { style: { fontSize: '12.5px', color: '#cfd6e2', lineHeight: 1.75 } }, '③ 更新只换插件代码，不会动你的数据（下面列的那些）。'),
          h('div', { style: { marginTop: '8px', display: 'flex', gap: '14px', flexWrap: 'wrap', fontSize: '12.5px' } },
            info.repo ? h('a', { href: info.repo, target: '_blank', rel: 'noopener noreferrer', style: ABOUT_LINK }, 'GitHub 仓库') : null,
            info.releases ? h('a', { href: info.releases, target: '_blank', rel: 'noopener noreferrer', style: ABOUT_LINK }, '发布页（更新说明 / 历史版本 ZIP）') : null,
          ),
        ),
        h('div', { style: ABOUT_CARD },
          h('div', { style: ABOUT_TITLE }, '你的数据在哪'),
          h('div', { style: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '12px', color: '#dfe4ec', background: 'rgba(120,140,170,.12)', padding: '8px 10px', borderRadius: '6px', wordBreak: 'break-all', userSelect: 'all' } }, data.dir || '（没读到）'),
          (data.items || []).length ? h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(84px, auto) 1fr', gap: '4px 12px', fontSize: '12px', marginTop: '10px' } },
            data.items.flatMap((item) => [
              h('span', { key: item.label + '-k', style: { color: '#9aa3b2' } }, item.label),
              h('span', { key: item.label + '-v', style: { color: item.ok ? '#8fd18f' : '#f0b45c' } }, (item.ok ? '✓ ' : '○ ') + (item.detail || '')),
            ]),
          ) : null,
          data.note ? h('div', { style: Object.assign({}, ABOUT_MUTED, { marginTop: '6px', color: '#f0b45c' }) }, data.note) : null,
          (info.dataRule || []).map((line, i) => h('div', { key: i, style: Object.assign({}, ABOUT_MUTED, { marginTop: '6px' }) }, line)),
        ),
        (info.checklist || []).length ? h('div', { style: ABOUT_CARD },
          h('div', { style: ABOUT_TITLE }, '上手清单'),
          (info.checklist || []).map((item) => h('div', { key: item.key, style: { display: 'flex', gap: '8px', alignItems: 'baseline', marginBottom: '4px', flexWrap: 'wrap' } },
            h('span', { style: { color: item.ok ? '#8fd18f' : '#f0b45c', fontSize: '12.5px' } }, item.ok ? '✓' : '○'),
            h('span', { style: { fontSize: '12.5px', color: '#cfd6e2' } }, item.label + '：' + (item.detail || '')),
            item.where && onTab && !item.ok ? h('button', { type: 'button', style: Object.assign({}, ABOUT_BTN, { padding: '1px 8px', fontSize: '11.5px' }), onClick: () => onTab(item.where) }, '去「' + item.where + '」') : null,
          )),
        ) : null,
        (info.series || []).length ? h('div', { style: ABOUT_CARD },
          h('div', { style: ABOUT_TITLE }, '同一系列的插件'),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px' } },
            (info.series || []).map((item) => h('div', { key: item.id, style: { border: '1px solid rgba(255,255,255,.08)', borderRadius: '8px', padding: '10px 12px' } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', fontWeight: 600 } },
                item.name,
                h('span', { style: { fontSize: '11px', fontWeight: 400, color: item.installed ? '#8fd18f' : '#9aa3b2' } }, item.installed ? ('已装 v' + item.version) : '未安装'),
              ),
              h('div', { style: { fontSize: '12px', color: '#9aa3b2', marginTop: '4px', lineHeight: 1.6 } }, item.tagline || ''),
              h('a', { href: item.repo, target: '_blank', rel: 'noopener noreferrer', style: Object.assign({}, ABOUT_LINK, { fontSize: '12px' }) }, 'GitHub 仓库 →'),
            )),
          ),
        ) : null,
      )
    }

    function VnPanel(props) {
      // 页签状态提到外壳那边去了（下拉在标题栏里）。这里留一份兜底：
      // 万一哪天把 VnPanel 单独挂出来，它自己也能切。
      const [tabSelf, setTabSelf] = useState('library')
      const tab = (props && props.tab) || tabSelf
      const setTab = (next) => {
        setTabSelf(next)
        try { if (props && props.onTab) props.onTab(next) } catch (error) { void error }
      }
      // 手动挑了哪张卡：只用来逼素材页重画（值本身存在 localStorage）
      const [cardTick, setCardTick] = useState(0)
      const [vnStyle, setVnStyle] = useState(() => vnStylePref())
      // 台词标注开关（2.58.0）：存 data/vn-annotate.json，点了立刻生效。
      // null = 还没读到；读不到按开着显示（后端默认也是开着）。
      const [annotateOn, setAnnotateOn] = useState(null)
      const [annotateBusy, setAnnotateBusy] = useState(false)
      const [annotateMsg, setAnnotateMsg] = useState('')
      useEffect(() => {
        let alive = true
        host.call('annotate-set', {})
          .then((res) => { if (alive && res) setAnnotateOn(res.on !== false) })
          .catch(() => { if (alive) setAnnotateOn(true) })
        return () => { alive = false }
      }, [])
      const annotateToggle = async (next) => {
        if (annotateBusy) return
        setAnnotateBusy(true)
        setAnnotateMsg('')
        const before = annotateOn
        setAnnotateOn(next)
        try {
          const res = await host.call('annotate-set', { on: next })
          if (res && res.ok === false) {
            setAnnotateOn(before)
            setAnnotateMsg(String(res.error || '没存住，再试一次'))
          } else {
            setAnnotateOn(!(res && res.on === false))
            // 配音插件在的时候标注工具是它注册的 —— 立刻把新闸门同步过去
            try { void syncModelGates() } catch (error) { void error }
          }
        } catch (error) {
          setAnnotateOn(before)
          setAnnotateMsg('存不上：' + ((error && error.message) || error))
        } finally {
          setAnnotateBusy(false)
        }
      }
      // 背景压暗强度：纯前端偏好，改完立刻作用到页面上，不用存 config
      const [sceneDim, setSceneDim] = useState(() => sceneDimPref())
      // 立绘格子宽度（2.55.16）：同上，纯显示偏好
      const [figW, setFigW] = useState(() => figureWidthPref())
      // 背景音乐开关搬去「配乐」页了（2.52.0）：它跟音量、本轮音乐是同一件事的两半，
      // 留在「显示」页时，看到「背景音乐」四个字得先想一下该去哪个页签找。
      // 选项按钮的两个偏好（总开关 / 宽松模式）。改完派事件，开着的舞台立刻跟上，不用刷新。
      const [optOn, setOptOn] = useState(() => vnOptionsPref(VN_OPT_ON, true))
      const [optLoose, setOptLoose] = useState(() => vnOptionsPref(VN_OPT_LOOSE, true))
      // 立绘微动（2.44.0）的开关也搬去「人物」页了，跟胸口微动合成「立绘动效」。
      // 「让模型每轮给选项」：2.42.0 起由后端 turnSection 直接注入提示词最后，
      // 前端只管开关，不再有「复制一段贴进世界书」这一步。
      // 2.43.0 起规则文本可以自己改（按局存）：ruleText 是**已保存、真的会发出去**的那份，
      // ruleDraft 是正在编辑的草稿。两者分开，改到一半切页签不会把没保存的东西弄丢。
      // 文本始终从后端取，前端不留副本 —— 副本会跟后端漂成两个版本。
      const [ruleOn, setRuleOn] = useState(false)
      const [ruleText, setRuleText] = useState('')
      const [ruleDefault, setRuleDefault] = useState('')
      const [ruleDraft, setRuleDraft] = useState('')
      const [ruleOpen, setRuleOpen] = useState(false)
      const [ruleMsg, setRuleMsg] = useState('')
      const [ruleErr, setRuleErr] = useState('')
      const ruleGameId = (props && props.gameId) || currentGameId()
      const applyRuleRes = (res) => {
        if (!res) return
        setRuleOn(Boolean(res.on))
        if (typeof res.rule === 'string') {
          setRuleText(res.rule)
          setRuleDraft(res.rule)
        }
        if (typeof res.defaultRule === 'string') setRuleDefault(res.defaultRule)
      }
      useEffect(() => {
        let alive = true
        host.call('option-rule', { gameId: ruleGameId })
          .then((res) => { if (alive) applyRuleRes(res) })
          .catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:7912）：', __err) })
        return () => { alive = false }
      }, [ruleGameId])
      // 存不住就把开关拨回去 —— 界面显示「开着」而实际没注入，是最难查的那种假象
      const saveRuleOn = (on) => {
        setRuleOn(on)
        host.call('option-rule', { gameId: ruleGameId, on })
          .then((res) => { if (res && res.ok === false) setRuleOn(!on) })
          .catch(() => setRuleOn(!on))
      }
      // 存规则文本。传空串 = 恢复默认（后端把键删掉，不是存一份跟内置一样的副本）。
      // 成功之后一律以后端回的那份为准，不拿自己手里的草稿当「已保存」。
      const saveRuleText = (text) => {
        const next = String(text == null ? '' : text)
        setRuleErr('')
        host.call('option-rule', { gameId: ruleGameId, ruleText: next })
          .then((res) => {
            if (!res || res.ok === false) {
              setRuleErr(String((res && res.error) || '没存住，再试一次'))
              return
            }
            applyRuleRes(res)
            setRuleMsg(res.custom ? 'saved' : 'reset')
            window.setTimeout(() => setRuleMsg(''), 2400)
          })
          .catch((error) => setRuleErr(String((error && error.message) || '没存住，再试一次')))
      }
      // 草稿里有没有一行是「> ①」这种写法。没有的话模型很可能照着错的样子写，
      // 结果一个按钮都认不出来 —— 提示一句，但不拦着保存（玩家可能有自己的写法）。
      const ruleHasSample = useMemo(
        () => /^[ \t>]*[①②③④⑤⑥]/m.test(ruleDraft),
        [ruleDraft],
      )
      const ruleDirty = ruleDraft !== ruleText

      const switchVnStyle = (kind) => setVnStyle(saveVnStylePref(kind))
      // 切完顺手刷新：少一步操作，也避免「点开启了但看着没变」。
      // 留 120ms 让 localStorage 先落盘，再刷新。
      const switchAndReload = (kind) => {
        switchVnStyle(kind)
        window.setTimeout(() => { try { window.location.reload() } catch (error) { void error } }, 120)
      }

      if (tab === 'about') {
        return h(VnAboutPage, { onTab: setTab })
      }

      if (tab === 'library') {
        return h(LibraryPage, {
          key: 'lib-' + cardTick,
          gameId: (props && props.gameId) || currentGameId(),
          turn: props && props.turn,
          cardId: cardMemo(),
          onPickCard: (id) => { setCardMemo(id); setCardTick(value => value + 1) },
        })
      }

      if (tab === 'audio') {
        return h(AudioPage, {
          gameId: (props && props.gameId) || currentGameId(),
        })
      }

      if (tab === 'vars') {
        return h(VarsPage, {
          gameId: (props && props.gameId) || currentGameId(),
        })
      }

      if (tab === 'people') {
        return h(PeoplePage, {
          gameId: (props && props.gameId) || currentGameId(),
          // 舞台上点「写介绍」进来：直接把这个人的编辑器摊开，不用再找一遍
          focus: props && props.focus && props.focus.name,
          focusAt: props && props.focusAt,
        })
      }

      return h(React.Fragment, null,
        // 这一块是「开 / 关」本身，不是「样式偏好」：用户从本局设置点进来，
        // 第一眼要看到的是「现在开着没」和一颗能按的按钮，而不是三个并列的选项。
        h('div', { style: sectionTitle }, '视觉小说开关'),
        h('div', { style: cardStyle },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            h('span', { style: { color: '#dfe4ec', fontSize: '13px' } },
              vnStyle === 'builtin' ? '现在：Tavern 内置正文（视觉小说没开）' : '现在：视觉小说已开启'),
            h('button', {
              type: 'button',
              style: btn(vnStyle === 'builtin', false),
              onClick: () => switchAndReload(vnStyle === 'builtin' ? 'vn' : 'builtin'),
            }, vnStyle === 'builtin' ? '开启视觉小说' : '关闭，改回内置正文'),
            h('button', {
              type: 'button',
              style: btn(false, false),
              onClick: () => { try { window.location.reload() } catch (error) { void error } },
            }, '刷新页面'),
          ),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '8px' } },
            '点上面的按钮就会切换，并自动刷新页面。'),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '4px' } },
            '这个开关跟「酒馆状态 → 正文样式」、以及酒馆「本局设置 → 视觉小说」是同一个设置。'),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '4px' } },
            '关掉后跟没装这个插件一样：选项预设、按正文换装、模型配乐、台词标注都不会再交给模型；重新打开自动恢复。'),
        ),

        // 台词标注（2.58.0）：谁在说话、什么情绪。由模型在后台结算第 1 批单独交一次。
        // 这块必须能关：关了就不发段落、不挂工具，省掉那次模型往返；代价是说话人退回按正文猜。
        h('div', { style: sectionTitle }, '台词标注'),
        h('div', { style: { ...cardStyle, marginBottom: '12px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: annotateBusy || annotateOn === null ? 'default' : 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: annotateOn === true,
                disabled: annotateBusy || annotateOn === null,
                style: { width: '15px', height: '15px', accentColor: '#6ea8ff', cursor: 'pointer', margin: 0 },
                onChange: (event) => { void annotateToggle(Boolean(event.target && event.target.checked)) },
              }),
              h('span', { style: { color: '#dfe4ec', fontSize: '13px' } },
                '让模型标注每句台词「谁在说话、什么情绪」'),
            ),
            h('div', { style: { flex: '1 1 auto' } }),
            annotateOn === null
              ? h('span', { style: { fontSize: '11.5px', color: '#7c8798' } }, '正在读设置…')
              : annotateOn
                ? h('span', { style: { fontSize: '11.5px', color: '#86efac', border: '1px solid rgba(74,222,128,.45)', borderRadius: '999px', padding: '1px 8px' } }, '已开')
                : null,
          ),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.8', marginTop: '8px' } },
            '写正文时模型只管写；正文写完后，会再问模型一次「每句台词是谁说的、带什么情绪」。'
            + '有了它：逐句配音用对音色、说话的人立绘跟着动、没专属立绘的路人按语气挑脸。'
            + '关掉后这几样会退回按正文内容自己判断，可能把角色的声音配错。'),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.8', marginTop: '4px' } },
            '关掉后不再让模型标注台词；上面「视觉小说显示」关着的时候也一样。'),
          annotateMsg
            ? h('div', { style: { fontSize: '12px', color: '#e2a05e', marginTop: '6px' } }, annotateMsg)
            : null,
        ),

        // 选项按钮：很多卡会在正文末尾给两三条「你可以做什么」。这里把它变成能点的按钮 ——
        // 点一条就当玩家说了那句话。走的是宿主的 submitInput，不是卡里那套「去点页面假输入框」。
        h('div', { style: sectionTitle }, '选项按钮'),
        h('div', { style: cardStyle },
          h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: optOn,
              style: { width: '15px', height: '15px', accentColor: '#6ea8ff', cursor: 'pointer', margin: 0 },
              onChange: (event) => {
                const next = Boolean(event.target && event.target.checked)
                setOptOn(next)
                vnOptionsSave(VN_OPT_ON, next)
              },
            }),
            h('span', { style: { color: '#dfe4ec', fontSize: '13px' } }, '把正文末尾的选项变成能点的按钮'),
          ),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '8px' } },
            '点一条就等于你说了那句话，直接发出去。只在这一层的最后一句才出现；'
            + '认不出来就照原样显示文字，行为一点都不变。'),
          h('label', {
            style: {
              display: 'flex', alignItems: 'center', gap: '8px', cursor: optOn ? 'pointer' : 'default',
              marginTop: '12px', opacity: optOn ? 1 : 0.45,
            },
          },
            h('input', {
              type: 'checkbox',
              checked: optLoose,
              disabled: !optOn,
              style: { width: '15px', height: '15px', accentColor: '#6ea8ff', cursor: 'pointer', margin: 0 },
              onChange: (event) => {
                const next = Boolean(event.target && event.target.checked)
                setOptLoose(next)
                vnOptionsSave(VN_OPT_LOOSE, next)
              },
            }),
            h('span', { style: { color: '#dfe4ec', fontSize: '13px' } }, '宽松模式：也认「1. 2. 3.」这种普通编号'),
          ),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '8px' } },
            '关掉只认两种明确写法：<option> 标签，和「> ① ② ③」三行。'
            + '某张卡老是被误判（正文里的编号列表被当成选项）就关这一项。'),

          // ---- 子分区（2.42.0）：卡里压根没要求模型给选项时，怎么把原料补上 ----
          //
          // 上面那两个开关只管「认」。卡里没写要模型给选项，就无从认起 —— 这一块补的就是那份原料。
          // 放在选项卡片里面、用一条分隔线隔开，是因为它属于「选项」这个维度，不是并列的另一个功能。
          //
          // 2.42.0 起不再让玩家「复制 → 粘进世界书」：宿主的 turnSection 一直都能直接注入，
          // 而且能排到提示词最末尾。前端这里只留一个开关，规则文本从后端取，不存副本。
          h('div', { style: subBlock },
            h('div', { style: subHead },
              h('span', { style: subBar }),
              '补充选项预设',
              h('span', { style: subTag }, '卡里没要求给选项时用'),
            ),
            h('label', { style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', marginTop: '10px' } },
              h('input', {
                type: 'checkbox',
                checked: ruleOn,
                style: { width: '15px', height: '15px', accentColor: '#6ea8ff', cursor: 'pointer', margin: 0 },
                onChange: (event) => saveRuleOn(Boolean(event.target && event.target.checked)),
              }),
              h('span', { style: { color: '#dfe4ec', fontSize: '13px' } }, '让模型每轮在末尾给选项'),
            ),
            h('div', { style: { color: '#a8b3c4', fontSize: '12.5px', lineHeight: '1.8', marginTop: '8px' } },
              '有些卡的预设里没要求模型给选项，那就没东西可认 —— 打开这个开关，'
              + '规则由插件直接送进提示词的最末尾，下一轮就开始带着选项。'),
            h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.8', marginTop: '6px' } },
              '不用粘到世界书，也不占世界书条目；关掉就跟没开这个开关一样。'),
            h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.8', marginTop: '4px' } },
              '只对这一局生效，不影响别的局。卡自己已经有选项写法的别开'
              + '（剧情卡自带选项、或者正文里本来就是「1. 2. 3.」），'
              + '两套规则会打架，模型可能同时给两份。'),

            // 上限先说清楚：认选项的那段代码只吃 2~6 条，超了不是「多出来的不显示」，
            // 而是整块当普通正文，一条按钮都不出。这条不讲清，玩家会以为插件坏了。
            h('div', { style: { color: '#c9a227', fontSize: '12px', lineHeight: '1.8', marginTop: '8px' } },
              '一屏最多 6 条、最少 2 条；超过 6 条会整块当成普通文字，一条按钮都不出。序号用 ①~⑥。'
              + '每条长度：带圈的最多 80 字，卡自带的选项最多 200 字（「动作 + 台词」写得下），'
              + '只有「1. 2. 3.」这种编号的最多 40 字，免得把正文里的列表认成选项。'),

            h('button', {
              type: 'button',
              style: { ...btn(false, false), marginTop: '9px' },
              onClick: () => setRuleOpen(open => !open),
            }, ruleOpen ? '收起这段规则' : '改这段规则（或看一眼会发什么）'),

            ruleOpen
              ? h('div', { style: { marginTop: '9px' } },
                  h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginBottom: '6px' } },
                    '下面这段就是每轮会送到提示词最后的东西，可以直接改。'
                    + '改完点「保存」，下一轮生效 —— 只对这一局生效，别的局还是默认那段。'),
                  h('textarea', {
                    value: ruleDraft,
                    spellCheck: false,
                    rows: 16,
                    onChange: (event) => {
                      const next = String((event.target && event.target.value) || '')
                      setRuleDraft(next)
                      setRuleMsg('')
                    },
                    style: {
                      width: '100%', boxSizing: 'border-box',
                      background: 'rgba(0,0,0,.3)', color: '#c6d1e0',
                      border: '1px solid ' + (ruleDirty ? 'rgba(96,165,250,.55)' : 'rgba(255,255,255,.11)'),
                      borderRadius: '8px', padding: '10px 12px', resize: 'vertical',
                      fontFamily: 'ui-monospace, Menlo, Consolas, "Cascadia Mono", monospace',
                      fontSize: '12px', lineHeight: '1.75',
                    },
                  }),
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '9px', marginTop: '8px', flexWrap: 'wrap' } },
                    h('button', {
                      type: 'button',
                      style: btn(ruleDirty, !ruleDirty),
                      disabled: !ruleDirty,
                      onClick: () => saveRuleText(ruleDraft),
                    }, '保存'),
                    h('button', {
                      type: 'button',
                      style: btn(false, false),
                      onClick: () => saveRuleText(''),
                    }, '恢复默认'),
                    h('span', { style: { color: '#6b7688', fontSize: '12px' } },
                      ruleDraft.length + ' 字'),
                    ruleMsg === 'saved'
                      ? h('span', { style: { color: '#7ed0c0', fontSize: '12px' } }, '已保存，下一轮生效')
                      : null,
                    ruleMsg === 'reset'
                      ? h('span', { style: { color: '#7ed0c0', fontSize: '12px' } }, '已恢复成默认那段')
                      : null,
                    ruleErr
                      ? h('span', { style: { color: '#e06c75', fontSize: '12px' } }, ruleErr)
                      : null,
                  ),
                  ruleDirty && !ruleHasSample
                    ? h('div', { style: { color: '#e0a92e', fontSize: '12px', lineHeight: '1.7', marginTop: '6px' } },
                        '这段里没有一行是「> ①」这种写法。模型多半会照着你的字面意思写，'
                        + '到时候一个按钮都认不出来 —— 建议至少留一行示范。')
                    : null,
                  ruleDefault && ruleText !== ruleDefault
                    ? h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '6px' } },
                        '现在用的是你改过的版本。「恢复默认」会退回内置那段，不会留在文件里。')
                    : null,
                )
              : null,
          ),
        ),

        // 立绘宽度（2.55.16）：台上高矮不齐的总开关。
        // 图是「高度铺满 → 宽度按比例长 → 超过格子宽就等比压回」，所以格子越窄，
        // 偏宽的图被压得越狠、越矮。把它调宽 = 容得下更多宽高比 = 更齐。
        h('div', { style: sectionTitle }, '立绘宽度'),
        h('div', { style: cardStyle },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            h('input', {
              type: 'range',
              min: FIGURE_W_MIN,
              max: FIGURE_W_MAX,
              step: 1,
              value: figW,
              style: { flex: '1 1 180px', accentColor: '#6ea8ff', cursor: 'pointer' },
              onChange: event => {
                const next = Number(event.target.value)
                setFigW(saveFigureWidthPref(next))
              },
            }),
            h('span', { style: { color: '#dfe4ec', fontSize: '13px', minWidth: '56px' } }, figW + ' %'),
          ),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '8px' } },
            '每张立绘占画面宽度的比例（默认 34%）。台上人物高矮不齐时，往右调一点，直到头顶大致齐平；'
            + '调得太大会让相邻两人靠得更近。改完立刻生效，不用重启。'),
        ),

        // 背景压暗：提示词管不住「这张图碰巧很亮很花」，这一层管得住
        h('div', { style: sectionTitle }, '背景压暗'),
        h('div', { style: cardStyle },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            h('input', {
              type: 'range',
              min: 0,
              max: 100,
              step: 5,
              value: sceneDim,
              style: { flex: '1 1 180px', accentColor: '#6ea8ff', cursor: 'pointer' },
              onChange: event => {
                const next = Number(event.target.value) || 0
                setSceneDim(next)
                saveSceneDimPref(next)
              },
            }),
            h('span', { style: { color: '#dfe4ec', fontSize: '13px', minWidth: '56px' } }, sceneDim + ' / 100'),
          ),
          h('div', { style: { color: '#6b7688', fontSize: '12px', lineHeight: '1.7', marginTop: '8px' } },
            '压正文大图：亮度、饱和度、四角暗角，再叠一层顶给地点条、底给对话框的渐变。'
            + '0 = 完全不动，55 = 默认，70 以上会明显发闷。改完立刻生效，存本地，不用重启。'),
        ),

        // 状态栏：舞台外圈那些数值。放在最后一页末尾，是因为它是「画面已经能看了之后」才调的东西。
        h('div', { style: sectionTitle }, '状态栏'),
        h(HudSettings, { gameId: (props && props.gameId) || currentGameId() }),
      )
    }

    // 面板现在是不是挂着。`写介绍` / 圆钮弹层里那些入口以前只 `dispatchEvent`，
    // 面板没开过的时候根本没有监听方 —— 点了就是「没反应」。
    let PANEL_MOUNTED = false

    /**
     * 打开面板并落到某一页。
     *
     * 两条路：面板已经开着 → 一个事件让它切页（快、也不重建）；没开过 → 自己
     * `openOverlay` 一次，把 `initialTab` 带进去。宿主没有 openOverlay 时才退回事件。
     */
    function openVnPanel(tab, gameId, focus) {
      const next = String(tab || 'library')
      const who = String(focus || '')
      // 局号要跟着这一下一起传。面板只在第一次创建时钉住 gameId，之后切换对话
      // 它不会自己更新 —— 曾经因此把上一局（阿明）的变量名录端给阿强看。
      const remembered = String(gameId || '') || currentGameId()
      if (PANEL_MOUNTED) {
        try {
          window.dispatchEvent(new CustomEvent(VN_EVENT, { detail: { tab: next, focus: who, gameId: remembered, at: Date.now() } }))
        } catch (error) { void error }
        return
      }
      const api = tavernUiRef
      if (api && typeof api.openOverlay === 'function') {
        try {
          api.openOverlay({
            gameId: remembered,
            render: ({ gameId: gid, close }) => guarded('VnOverlay', h(VnOverlay, {
              initialOpen: true,
              initialTab: next,
              initialFocus: who,
              gameId: gid || remembered,
              onClose: close,
            })),
          })
          return
        } catch (error) {
          try { console.warn('[dsh-tavern-visual-novel] openOverlay 失败:', error && error.message) } catch { /* 控制台都没了就算了 */ }
        }
      }
      try {
        window.dispatchEvent(new CustomEvent(VN_EVENT, { detail: { tab: next, focus: who, gameId: remembered, at: Date.now() } }))
      } catch (error) { void error }
    }

    function VnOverlay(props) {
      stormTick('VnOverlay')
      const [open, setOpen] = useState(props && props.initialOpen === true)
      // 当前是哪一页。放在外壳里，标题栏那个下拉和里面的 VnPanel 共用一份。
      // 初始页可以由外面指定：舞台上点「写介绍」要直接落到「人物」页。
      const [tab, setTab] = useState(String((props && props.initialTab) || 'library'))
      // 「要写谁」：人物页拿到它会直接把那个人的介绍编辑器摊开。
      // `at` 只是为了让同一个人连点两次也能再触发一次（值一样时 effect 不跑）。
      const [focus, setFocus] = useState({
        name: String((props && props.initialFocus) || ''),
        at: 0,
      })
      // 面板读的是哪一局。必须在切换对话时跟着走：以前只在创建浮层那一刻取一次，
      // 之后一直用第一局的号，于是「打开阿强、看到阿明的人」。
      const [gameId, setGameId] = useState(String((props && props.gameId) || '') || currentGameId())
      // 每开一次面板 +1：让下面那个校准 effect 再跑一遍
      const [gameTick, setGameTick] = useState(0)
      const rootRef = useRef(null)

      useEffect(() => {
        PANEL_MOUNTED = true
        return () => { PANEL_MOUNTED = false }
      }, [])

      useEffect(() => {
        // 舞台上的「写介绍」走这个事件，并且指定要开哪一页。
        // 面板没开过的时候由 `openVnPanel` 自己 openOverlay，不再只发一个没人听的事件。
        const onOpen = (event) => {
          setOpen(true)
          const detail = (event && event.detail) || {}
          if (detail.tab) setTab(detail.tab)
          if (detail.gameId) setGameId(String(detail.gameId))
          if (detail.focus) setFocus({ name: String(detail.focus), at: Number(detail.at) || Date.now() })
          // 事件里的号可能还是旧的（localStorage 里那个），交给下面校准一次
          setGameTick(value => value + 1)
        }
        window.addEventListener(VN_EVENT, onOpen)
        return () => window.removeEventListener(VN_EVENT, onOpen)
      }, [])

      // 打开面板时跟宿主确认「最近打开的是哪一局」，以它为准。
      // 光靠 localStorage 不够：正文样式不是视觉小说、或者重启后先开的是另一个对话，
      // 那份缓存就一直停在上一局（实测：阿强里列出阿明的 12 个人、主角写着阿明·示例）。
      useEffect(() => {
        if (!open) return undefined
        if (!host || typeof host.call !== 'function') return undefined
        let alive = true
        host.call('current-game', {}).then((result) => {
          if (!alive || !result || result.ok === false) return
          const next = String(result.gameId || '')
          if (!next) return
          // 顺手把 localStorage 纠正过来，下次开面板不用再等这一趟
          rememberGame(next)
          setGameId((prev) => (prev === next ? prev : next))
        }).catch(() => { /* 校准失败就继续用原来的号 */ })
        return () => { alive = false }
      }, [open, gameTick])

      // openOverlay 那层自带不透明底色（框架样式 .dsh-tavern-plugin-overlay）。
      // 容器是每次 openOverlay 新建的，所以只改我们这一次那层，不牵连别的插件。
      useEffect(() => {
        let node = rootRef.current
        while (node && !(node.classList && node.classList.contains('dsh-tavern-plugin-overlay'))) node = node.parentElement
        if (!node) return undefined
        const saved = node.style.background
        node.style.background = 'transparent'
        return () => { node.style.background = saved }
      }, [open])

      if (!open) return null
      return h('div', {
        ref: rootRef,
        style: {
          position: 'fixed',
          inset: 0,
          zIndex: 9998,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          // 不铺底色：openOverlay 本身就是那一层
          background: 'transparent',
        },
        onClick: (event) => { if (event.target === event.currentTarget) { setOpen(false); try { if (props && props.onClose) props.onClose() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:8382）：', __err) } } },
      },
        h('div', { style: PANEL_SHELL },
          // 标题栏：固定在顶上，切页、内容变长都不动
          h('div', { style: PANEL_HEAD },
            h('div', { style: { fontSize: '15px', fontWeight: 600 } }, '视觉小说'),
            h(VersionTag, null),
            h('button', {
              style: { marginLeft: 'auto', background: 'transparent', color: '#dfe4ec', border: '1px solid rgba(255,255,255,.2)', borderRadius: '8px', padding: '4px 12px', cursor: 'pointer', fontFamily: 'inherit' },
              onClick: () => { setOpen(false); try { if (props && props.onClose) props.onClose() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:8391）：', __err) } },
            }, '关闭 ✕'),
          ),
          // 页签条：横排三页全摊开，且不参与滚动
          panelTabBar(VN_TABS, tab, setTab),
          // 中间：只有这一块在滚
          h('div', { style: PANEL_BODY },
            h(VnPanel, { gameId: gameId || currentGameId(), tab, onTab: setTab, focus, focusAt: focus.at }),
          ),
        ),
      )
    }

    function VnLauncher(props) {
      const wide = props?.wide !== false
      const [hover, setHover] = useState(false)
      const open = () => {
        // 统一走 openVnPanel：面板已经开着时它只切页、并且把**当前这一局**的号带过去；
        // 没开时才自己建浮层。以前这里直接 openOverlay，会再叠一层、还沿用旧局号。
        openVnPanel('library')
      }
      return h('button', {
        type: 'button',
        title: '视觉小说：素材库、正文样式、背景压暗、背景音乐',
        'aria-label': '视觉小说',
        onClick: open,
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          justifyContent: wide ? 'flex-start' : 'center',
          width: '100%',
          margin: '2px 0',
          background: hover ? 'rgba(255,255,255,.07)' : 'transparent',
          border: 'none',
          color: 'inherit',
          cursor: 'pointer',
          padding: wide ? '8px 10px' : '8px 0',
          borderRadius: '8px',
          fontSize: '13px',
          textAlign: 'left',
          fontFamily: 'inherit',
        },
      },
        h('span', { style: { fontSize: '15px', lineHeight: 1 } }, '🎬'),
        wide ? h('span', null, '视觉小说') : null,
      )
    }

    // ============================================================
    //  设置页（DSH 设置 → 视觉小说）
    // ============================================================
    //
    // DSH 的设置页是一个插槽 `settings.section`：宿主自己用它挂了
    // 「DSH Tavern」「场景生图」「配音」三页，第三方插件往里注册同样有效
    // （`node_modules/dsh-pocket` 就是这么做的，它也是 settings.section）。
    // 之前只有侧栏底部一个按钮，玩家在「设置」里找不到这个插件，会以为没装。
    //
    // 这一页放**全局**偏好，而且刻意放进最常用的那几项 —— 打开设置就能改，
    // 不用先翻控制台。它们都存在本机浏览器，对所有人物卡生效。
    // 跟「这一局」有关的东西（素材、变量、人物介绍）不放这儿 —— 那些在控制台里。
    //
    // ⚠️ 别把「酒馆配音」的开关搬进来（自动配音 / 预热）：两个插件各自能单独装，
    // 视觉小说不该替配音提供开关。音量是例外 —— 那是「这根念白多大声」，
    // 属于共用项，不算越界。
    function VnSettingsSection() {
      const [vnStyle, setVnStyle] = useState(() => vnStylePref())
      const [sceneDim, setSceneDim] = useState(() => sceneDimPref())
      const [figW, setFigW] = useState(() => figureWidthPref())
      const [bgmOn, setBgmOn] = useState(() => bgmPref())
      const [volumes, setVolumes] = useState(() => volumePref())
      // 台词（念白）音量。**跟酒馆配音插件共用同一个 key**，不是配音的开关 ——
      // 用户要的是「一次把该听见的东西全调好」，BGM 压到 20 后念白会显得特别吵。
      const [voiceVol, setVoiceVol] = useState(() => voiceVolumePref())

      // 设置页在浅色、深色主题下都会出现，所以颜色一律继承，只调透明度和边框，
      // 不写死底色 —— 写死深色在浅色设置页里就是一块黑砖。
      const muted = { display: 'block', opacity: 0.62, fontSize: '12px', lineHeight: '1.75', marginTop: '4px' }
      const groupTitle = { fontSize: '13.5px', fontWeight: 600, marginBottom: '4px' }
      const group = { paddingTop: '14px', borderTop: '1px solid rgba(128,128,128,.22)' }
      const row = { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', margin: '6px 0' }
      const slider = { flex: '1 1 150px', minWidth: '120px', accentColor: '#5b8def', cursor: 'pointer' }
      const valueText = { minWidth: '58px', textAlign: 'right', opacity: 0.75, fontSize: '12.5px' }
      const button = {
        background: 'rgba(128,128,128,.14)',
        color: 'inherit',
        border: '1px solid rgba(128,128,128,.3)',
        borderRadius: '7px',
        padding: '5px 12px',
        fontSize: '12.5px',
        fontFamily: 'inherit',
        cursor: 'pointer',
      }
      const chip = (active) => ({
        ...button,
        background: active ? 'rgba(91,141,239,.22)' : 'transparent',
        borderColor: active ? 'rgba(91,141,239,.65)' : 'rgba(128,128,128,.3)',
      })
      const toggle = (title, help, checked, onChange) => h('label', { style: { ...row, alignItems: 'flex-start', cursor: 'pointer' } },
        h('input', {
          type: 'checkbox',
          checked,
          style: { marginTop: '3px', cursor: 'pointer' },
          onChange: (event) => onChange(event.target.checked),
        }),
        h('span', { style: { flex: '1 1 200px' } }, h('span', null, title), h('span', { style: muted }, help)),
      )

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '16px', fontSize: '13px', lineHeight: '1.7', color: 'inherit' } },
        h('div', null,
          h('div', { style: { fontSize: '15px', fontWeight: 600 } }, '视觉小说', h(VersionTag, null)),
          h('div', { style: muted }, '把正文区换成视觉小说横幅：立绘站位、背景图、地点时间条、天气、背景音乐、逐句翻页。'
            + '本页开关对所有人物卡生效，改完立刻生效。'),
        ),

        h('div', { style: row },
          h('button', {
            type: 'button',
            style: { ...button, background: 'rgba(91,141,239,.16)', borderColor: 'rgba(91,141,239,.5)' },
            onClick: () => openVnPanel('library'),
          }, '打开视觉小说控制台'),
          h('span', { style: { ...muted, marginTop: 0 } }, '素材库、变量、人物志、声音都在面板里'),
        ),

        h('div', { style: group },
          h('div', { style: groupTitle }, '正文样式'),
          h('div', { style: row },
            h('span', null, '当前：' + (vnStyle === 'builtin' ? 'Tavern 内置正文' : '视觉小说')),
            h('button', { type: 'button', style: chip(vnStyle === 'vn'), onClick: () => setVnStyle(saveVnStylePref('vn')) }, '用视觉小说'),
            h('button', { type: 'button', style: chip(vnStyle === 'builtin'), onClick: () => setVnStyle(saveVnStylePref('builtin')) }, '用内置正文'),
            h('button', {
              type: 'button',
              style: button,
              onClick: () => { try { window.location.reload() } catch (error) { void error } },
            }, '刷新页面'),
          ),
          h('div', { style: muted }, '装好默认就是视觉小说。切换后要刷新页面才重画 —— Tavern 不会自己发现浏览器存储变了。'),
        ),

        h('div', { style: group },
          h('div', { style: groupTitle }, '画面'),
          h('label', { style: row },
            h('span', { style: { minWidth: '68px' } }, '立绘宽度'),
            h('input', {
              type: 'range', min: FIGURE_W_MIN, max: FIGURE_W_MAX, step: 1, value: figW, style: slider,
              onChange: (event) => setFigW(saveFigureWidthPref(Number(event.target.value))),
            }),
            h('span', { style: valueText }, figW + ' %'),
          ),
          h('div', { style: muted }, '每张立绘分到的格子宽度。调宽 → 台上更齐（偏宽的图不再被压矮），'
            + '代价是相邻的人更挤。34 = 默认；一直往右调，直到台上头顶大致齐平即可。'
            + '人物在画布里留白不同时，画布齐了头顶仍会差一点，那只能改素材。'),
          h('label', { style: row },
            h('span', { style: { minWidth: '68px' } }, '背景压暗'),
            h('input', {
              type: 'range', min: 0, max: 100, step: 5, value: sceneDim, style: slider,
              onChange: (event) => setSceneDim(saveSceneDimPref(Number(event.target.value))),
            }),
            h('span', { style: valueText }, sceneDim + ' / 100'),
          ),
          h('div', { style: muted }, '正文大图上那层暗角。0 = 完全不压，55 = 默认，70 以上会明显发闷。'),
        ),

        h('div', { style: group },
          h('div', { style: groupTitle }, '声音'),
          toggle('背景音乐', '按「地点 × 情绪」自动换曲。关掉时环境音也一起停，不会只剩雨声在响。', bgmOn, (next) => setBgmOn(saveBgmPref(next))),
          ['bgm', 'env', 'sfx'].map((kind) => h('label', { key: kind, style: row },
            h('span', { style: { minWidth: '68px' } }, VOLUME_LABEL[kind]),
            h('input', {
              type: 'range', min: 0, max: 100, step: 5, value: volumes[kind], style: slider,
              onChange: (event) => { applyVolume(kind, Number(event.target.value)); setVolumes(volumePref()) },
            }),
            h('span', { style: valueText }, String(volumes[kind])),
          )),
          h('label', { style: row },
            h('span', { style: { minWidth: '68px' } }, '台词'),
            h('input', {
              type: 'range', min: 0, max: 100, step: 5, value: voiceVol, style: slider,
              onChange: (event) => setVoiceVol(saveVoiceVolumePref(Number(event.target.value))),
            }),
            h('span', { style: valueText }, String(voiceVol)),
          ),
          h('div', { style: muted }, '「台词」是配音插件的念白多大声，跟它那边是同一根 —— 在哪边拖都算数。'),
        ),

        h('div', { style: muted },
          '这几项存在本机浏览器里，换设备或换浏览器不跟着走。素材、变量、人物介绍这类跟「这一局」有关的东西，去控制台里改。'),
        h('div', { style: { ...muted, opacity: 0.55 } },
          '台词音色、自动配音、预热属于「酒馆配音」插件：设置 → 酒馆配音，或者它的控制台。'),
      )
    }

    // ============================================================
    //  视觉小说 · 插件结构
    // ============================================================
    //
    //  ① 数据层（宿主 index.mjs）
    //     /scene /figures /bgm /characters /models /warm /cache …
    //     只管读盘和调模型，不碰 DOM。
    //
    //  ② 解析层（use 开头的 hook + 纯函数）
    //     useSceneInfo      这一轮的地点/时段/天气/背景图/性别表
    //     usePluginFigures  立绘目录索引
    //     vnBeats           正文 → 逐句 beat（台词/旁白、说话人、情绪）
    //     stagePresent      这一刻谁在镜头里（滑窗 + 淡出）
    //     canonicalName     短名 ↔ 全名归一
    //
    //  ③ 呈现层（纯展示组件，不含业务）
    //     FigureStage   立绘站位与进退场
    //     WeatherFx     天气特效
    //     对话框 / 名字 / 正文 / 情绪标签 / 地点条 / 背景压暗（CSS 全自己写）
    //
    //  ④ 表面（唯一一条渲染路径）
    //     VnTurn  注册为 turn view，画在正文区每一层里。
    //             没有侧栏舞台那条路：不需要挂载点、不需要框架的 beats、
    //             不需要跟内置舞台保持一致。
    //
    //  ⑤ 配音（在 VnTurn 里）
    //     话筒仲裁 → 标注门控 → 整轮预热 → 逐句朗读
    //
    //  ⑥ 控制台（跟渲染无关）
    //     5 页面板 + 侧栏按钮，管模型/音色/克隆/播放
    //
    //  约定：以后加显示功能，只往 ② 和 ③ 里加，不要写进 ④。
    // ============================================================

    const EMOTION_LABEL = {
      admiration: '钦佩', amusement: '逗乐', anger: '生气', annoyance: '烦躁', approval: '赞同',
      caring: '关心', confusion: '困惑', curiosity: '好奇', desire: '渴望', disappointment: '失望',
      disapproval: '不满', disgust: '嫌弃', embarrassment: '害羞', excitement: '兴奋', fear: '害怕',
      gratitude: '感激', grief: '悲痛', joy: '开心', love: '爱慕', nervousness: '紧张',
      neutral: '平静', optimism: '期待', pride: '得意', realization: '恍然', relief: '释然',
      remorse: '懊悔', sadness: '难过', surprise: '惊讶',
    }
    /**
     * 28 个情绪 → 7 个表情组。跟 library.mjs 的 MOOD_GROUPS 必须一致。
     *
     * 有这张表以前，服务端把文件名归到组（anger → angry），前端却拿情绪原名
     * （anger）去查 —— 永远查不到，全部掉到「兜底」那张。表现就是
     * 「我在面板里存了生气，正文里一点没变」。查表顺序：情绪 → 组 → 中文 → 兜底。
     */
    const MOOD_GROUPS = {
      joy: ['joy', 'amusement', 'excitement', 'approval', 'admiration', 'pride', 'optimism', 'gratitude'],
      sad: ['sadness', 'grief', 'disappointment', 'remorse', 'disapproval'],
      angry: ['anger', 'annoyance', 'disgust'],
      surprise: ['surprise', 'realization', 'confusion'],
      fear: ['fear', 'nervousness'],
      love: ['love', 'caring', 'desire', 'embarrassment'],
      calm: ['neutral', 'relief', 'curiosity'],
    }
    const MOOD_LABEL = { joy: '开心', sad: '难过', angry: '生气', surprise: '惊讶', fear: '害怕', love: '亲密', calm: '平静' }
    /**
     * 这一套里**什么情绪都没有命中**时，从剩下的表情里挑哪一张（2.55.8）。
     *
     * 不是随手拿第一张：一句平淡的旁白配一张愤怒的脸最刺眼。先笑脸、再意外/亲密，
     * 最后才轮到哭脸、怕、怒。只影响「这一套一张对得上的都没有」这种少数情况 ——
     * 正常有「默认」的那一套根本走不到这里。
     */
    const MOOD_PICK_ORDER = ['calm', 'joy', 'surprise', 'love', 'sad', 'fear', 'angry']
    const EMOTION_GROUP = (() => {
      const map = {}
      for (const group of Object.keys(MOOD_GROUPS)) for (const emotion of MOOD_GROUPS[group]) map[emotion] = group
      return map
    })()
    const MOOD_GROUPS_LIST = Object.keys(MOOD_GROUPS)

    const STYLE_ID = 'dsh-tavern-visual-novel-style'
    const STYLE_TEXT = [
      '.dsh-breeze-caret{display:inline-block;width:.5em;height:1em;margin-left:.1em;',
      'vertical-align:-.14em;background:currentColor;opacity:.5;',
      'animation:dshBreezeBlink 1s steps(2,end) infinite}',
      '@keyframes dshBreezeBlink{0%,50%{opacity:.5}50.01%,100%{opacity:0}}',
      // ---- 正文区：视觉小说横幅 ----
      '.dsh-breeze-turn{display:flex;flex-direction:column;gap:8px}',
      // 文字栏：正文装进一个对话框里，浅色深色主题都看得清
      '.dsh-breeze-turn-body{background:rgba(127,127,127,.09);border:1px solid rgba(127,127,127,.16);',
      'border-radius:12px;padding:14px 18px}',
      // 摊开原文的那些层也有插图（没有舞台，就贴在正文下面）
      '.dsh-vn-inline-cg-list{display:flex;flex-direction:column;gap:10px}',
      '.dsh-vn-inline-cg{margin:0;text-align:center}',
      '.dsh-vn-inline-cg img{max-width:100%;border-radius:10px;display:block;margin:0 auto;',
      'box-shadow:0 2px 12px rgba(0,0,0,.24)}',
      '.dsh-vn-inline-cg figcaption{font-size:11.5px;opacity:.7;margin-top:5px}',
      '.dsh-vn-inline-cg-wait{font-size:12px;opacity:.7;padding:18px 10px;',
      'border:1px dashed rgba(127,127,127,.35);border-radius:10px}',
      '.dsh-breeze-turn-scene{position:relative;height:40vh;min-height:220px;max-height:520px;',
      'border-radius:12px;overflow:hidden;background-size:cover;background-position:center;',
      'background-repeat:no-repeat;box-shadow:0 2px 12px rgba(0,0,0,.28)}',
      // ---- 背景压暗 ----
      // 提示词只能保证「画得低调」，保证不了「这一张碰巧很亮很花」。
      // 这一层是确定性的：不管模型给什么，压完都落在同一档，还能一键调强弱。
      // 五层蒙版按「满强度」写死，整体强弱靠一个 opacity 缩：
      //   暗角 / 上缘给地点条 / 下缘给对话框 / 整体压暗 / 冷灰轻雾
      // 系数 --dsh-breeze-scene-dim（0~1，默认 .55）由 JS 写进 :root。
      // 故意不用 calc() 也不用 backdrop-filter：Electron 里一旦不支持就整条声明失效，
      // 变成「什么也没压」——那种失败是看不见的。
      // z-index 是 1 而不是 0：背景图现在是两个真 div（要交叉淡入），它们占 0 那一层，
      // 压暗必须压在图上，不然换场时会先闪过一张没压过的原图。
      '.dsh-breeze-vn-stage::before,.dsh-breeze-turn-scene::after{content:"";position:absolute;',
      'inset:0;z-index:1;pointer-events:none;opacity:var(--dsh-breeze-scene-dim,.55);background-image:',
      'radial-gradient(ellipse 118% 88% at 50% 42%,rgba(6,10,16,0) 30%,rgba(6,10,16,.9) 100%),',
      'linear-gradient(to bottom,rgba(6,10,16,.9) 0%,rgba(6,10,16,0) 34%,rgba(6,10,16,.25) 62%,rgba(6,10,16,1) 100%),',
      'linear-gradient(rgba(6,10,16,.4),rgba(6,10,16,.4)),',
      'linear-gradient(rgba(74,92,116,.22),rgba(74,92,116,.22))}',
      '.dsh-breeze-turn-place{position:absolute;left:0;top:0;z-index:4;padding:5px 12px;',
      'font-size:12px;letter-spacing:.04em;color:#fff;text-shadow:0 1px 3px rgba(0,0,0,.8);',
      'background:linear-gradient(to bottom,rgba(0,0,0,.52),rgba(0,0,0,0));border-radius:12px 0 12px 0;',
      'max-width:82%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dsh-breeze-turn-place.is-inline{position:static;display:inline-block;background:none;',
      'color:inherit;opacity:.62;text-shadow:none;font-size:12px;padding:0 0 2px 8px;border-radius:0;',
      'border-left:3px solid currentColor;margin:0 0 2px 2px;max-width:100%}',
      // ---- 正文区：视觉小说阅读器（跟右侧舞台同一套效果）----
      // ① 底色用深色而不是半透明灰：背景图没出来（还在问宿主 / 这张卡没放图）时，
      //    灰色那块会被当成「背景没了」，深底色至少看着像一块空舞台；
      //    ② 背景图再补一层很淡的压边，让图和内容分得开
      // 外圈两列的宽度。立绘区、文案框、外圈本身都跟着这两个数走 ——
      // 只写一处，就不会出现「立绘让了 20%、栏只有 130px」这种错位。
      //   --dsh-vn-rail：左侧（主角栏 + 在场栏）
      //   --dsh-vn-dock：右侧（圆钮列）
      '.dsh-breeze-vn-stage{position:relative;height:52vh;min-height:320px;max-height:660px;',
      // 左列：主角栏 + 在场栏。2.22.0 加宽 10px —— 头像和名字挤在 100px 里，
      // 名字只剩三个字的宽度；加宽这点是从立绘区借的，看得出人，也不至于空。
      // 2.31.0：宽度乘 `--dsh-vn-s`。全屏 / 阅读器里舞台是 1920 宽，而这里是
      // `clamp(...,152px)` 封顶 —— 不乘系数的话栏宽停在 152px，占屏比例从 15% 掉到 8%，
      // 纵向字又没变大，整块看着「缩到一角」。系数由 `useStageScale()` 写在舞台节点上。
      '--dsh-vn-rail:calc(clamp(112px,13.5%,152px) * var(--dsh-vn-s,1));',
      // 右列（圆钮）也乘系数：它现在是整块 `transform:scale` 放大的，占位宽度必须跟着长，
      // 否则全屏时按钮视觉宽 127px 而这里只让 84px —— 立绘让位不够，右上日期栏也会压在按钮上。
      '--dsh-vn-dock:calc(84px * var(--dsh-vn-s,1));',
      'border-radius:12px;overflow:hidden;background-size:cover;background-position:center;',
      'background-repeat:no-repeat;background-color:#161c26;color:#fff;',
      'box-shadow:0 2px 14px rgba(0,0,0,.3),inset 0 0 0 1px rgba(255,255,255,.07);cursor:pointer}',
      // ---- 背景图：两层叠着换，靠 opacity 交叉淡入 ----
      // 为什么不直接给舞台写 background-image + transition：
      //   background-image 在 Chrome 里根本不可过渡，写 transition 只会「啪」一下换掉。
      // 所以改成两个绝对定位的 div，谁要显示就把谁的不透明度推到 1。
      // 层级：背景(0) → 压暗(1) → 天气(1，DOM 在后所以在上) → 立绘(2) → 对话框(3)
      '.dsh-breeze-vn-bgwrap{position:absolute;inset:0;z-index:0;overflow:hidden;',
      'border-radius:inherit;pointer-events:none;background-color:#161c26}',
      '.dsh-breeze-vn-bg{position:absolute;inset:0;opacity:0;transition:opacity .75s ease;',
      'background-size:cover;background-position:center;background-repeat:no-repeat;will-change:opacity}',
      '.dsh-breeze-vn-bg.is-on{opacity:1}',
      // ---- 对话框 / 名字 / 情绪 / 正文：全是我们自己的类名 ----
      // 原来借用框架的 dsh-tavern-stage-*，好处是白拿样式，坏处是 Tavern 一更新
      // 这些规则可能变，而且覆盖会漏到框架自己的舞台上。现在整套自己写。
      // 2.22.0 版式：**固定位置、固定高度**的整宽横幅。
      // 以前是 `bottom:14px; max-height:44%` —— 框高跟着字数列变，一句话时是一条窄条、
      // 五句话时涨到半屏，翻页时整个框在跳。用户要的是「文案多少都是这么大的框」，
      // 所以改成 `top:70% / bottom:9%`：永远占画面 70%~90%，字少时下面空着，
      // 字多时框内滚动。文字也改成**从框顶排**（flex 默认 align 起点，不再垂直居中）。
      // 2.23.0 两处版式修正（真机截图反馈）：
      //   ① 水平居中、宽 60%（左右各留 20%）。整宽横幅在 1440+ 上一条线拉到两边，
      //      眼睛要走很远才找到下一行开头；收到 60% 之后一眼一行。超宽屏再用
      //      `max-width:900px` 兜住，否则 2560 上单行 90 字，照样读不动。
      //   ② 上内边距 14 → 26px。名字牌是 `top:-16px` 的负偏移，牌底压在框内约 9px，
      //      原来正文从 14px 起排，第一行的字头正好被牌底啃掉（截图里那行就是）。
      // 全屏（2.31.2）：框的宽高本来就是百分比 —— 舞台大了它自己会大，**字号不会**。
      // 1920 上还是 16.5px 的字，一行塞下 60 多个字，看着像缩略图。所以点尺寸
      // （字号 / 内边距 / 圆角 / max-width 上限）一律乘 `--dsh-vn-s`，百分比尺寸不动：
      // 它们已经跟着舞台等比了，再乘一次就冲出画面。
      '.dsh-breeze-textbox{position:absolute;top:70%;bottom:8%;left:50%;transform:translateX(-50%);',
      'width:60%;max-width:calc(900px * var(--dsh-vn-s,1));',
      'min-width:calc(300px * var(--dsh-vn-s,1));box-sizing:border-box;',
      'padding:calc(26px * var(--dsh-vn-s,1)) calc(22px * var(--dsh-vn-s,1)) calc(12px * var(--dsh-vn-s,1));',
      'border-radius:calc(12px * var(--dsh-vn-s,1));display:flex;flex-direction:column;',
      'justify-content:flex-start;gap:0;',
      'background:linear-gradient(180deg,rgba(16,19,28,.62) 0%,rgba(8,10,16,.93) 100%);',
      'border:1px solid rgba(255,255,255,.1);',
      // 不用 overflow：名字牌是 top:-15px 的负偏移，被 overflow 一裁就没了。
      // 滚动交给里面的 `.dsh-breeze-text`。
      'overflow:visible;color:#f5f6f7;',
      'box-shadow:0 16px 46px rgba(0,0,0,.44),inset 0 1px 0 rgba(255,255,255,.07);',
      'backdrop-filter:blur(18px) saturate(1.15);-webkit-backdrop-filter:blur(18px) saturate(1.15)}',
      // 名字牌：压在文本框上边缘，靠字色带出角色身份
      // 名字牌：压在文本框上边缘，靠字色带出角色身份。负偏移和内边距都要乘系数，
      // 否则全屏下牌子里是 22px 的字、却被一圈 4px 的留白箍着，挤成一坨
      '.dsh-breeze-name{position:absolute;left:calc(18px * var(--dsh-vn-s,1));',
      'top:calc(-16px * var(--dsh-vn-s,1));display:inline-flex;align-items:baseline;',
      'gap:calc(7px * var(--dsh-vn-s,1));',
      'padding:calc(4px * var(--dsh-vn-s,1)) calc(14px * var(--dsh-vn-s,1)) calc(5px * var(--dsh-vn-s,1));',
      'border-radius:calc(9px * var(--dsh-vn-s,1));font-size:calc(13.5px * var(--dsh-vn-s,1));',
      'font-weight:600;letter-spacing:.06em;',
      'background:linear-gradient(180deg,rgba(32,37,50,.97),rgba(14,17,25,.97));',
      'border:1px solid rgba(255,255,255,.16);box-shadow:0 6px 18px rgba(0,0,0,.45);',
      'text-shadow:0 1px 6px rgba(0,0,0,.7);white-space:nowrap;max-width:62%;',
      'overflow:hidden;text-overflow:ellipsis}',
      '.dsh-breeze-emotion{font-size:calc(10.5px * var(--dsh-vn-s,1));font-weight:500;letter-spacing:.04em;',
      'padding:calc(1px * var(--dsh-vn-s,1)) calc(7px * var(--dsh-vn-s,1));',
      'border-radius:999px;color:rgba(255,255,255,.66);background:rgba(255,255,255,.11);text-shadow:none}',
      '.dsh-breeze-text{flex:1 1 auto;min-height:0;overflow-y:auto;',
      'font-size:calc(16.5px * var(--dsh-vn-s,1));line-height:1.72;',
      'letter-spacing:.01em;white-space:pre-wrap;overflow-wrap:anywhere;color:rgba(248,250,253,.95);',
      'text-shadow:0 1px 4px rgba(0,0,0,.5);',
      'padding:0 calc(4px * var(--dsh-vn-s,1)) calc(3px * var(--dsh-vn-s,1)) 0;',
      'scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.22) transparent}',
      '.dsh-breeze-text::-webkit-scrollbar{width:5px}',
      '.dsh-breeze-text::-webkit-scrollbar-thumb{background:rgba(255,255,255,.2);border-radius:3px}',
      // 高度别超过一行（29px）：38px 时最后一行整行都被压暗，读起来像掉字；
      // 峰值也压到 .72 —— 太实就成了一条黑边，半截字看着像「糊住」而不是「还有」。
      '.dsh-breeze-textbox::after{content:"";position:absolute;left:1px;right:1px;bottom:1px;',
      'height:calc(26px * var(--dsh-vn-s,1));',
      'border-radius:0 0 calc(12px * var(--dsh-vn-s,1)) calc(12px * var(--dsh-vn-s,1));pointer-events:none;',
      'background:linear-gradient(180deg,rgba(8,10,16,0) 0%,rgba(8,10,16,.32) 55%,rgba(8,10,16,.72) 100%)}',
      '.dsh-breeze-text.is-narration{color:rgba(240,244,251,.82)}',
      '.dsh-breeze-vn-stage .dsh-breeze-turn-place{z-index:8;font-size:13px}',
      // 地点条和外圈右上那块是同一份信息（地点 / 时刻 / 天气）。两个都画的时候，
      // 地点条会被左列压住一半 —— 那个「只露出下半截的字」就是这么来的。
      // 有外圈时干脆不画它；外圈没有内容（`is-bare`，比如所有模块都关掉）时才退回它。
      '.dsh-breeze-vn-stage:not(.is-bare) .dsh-breeze-turn-place{display:none}',
      // 层级：背景图 → 天气(1) → 立绘(2) → 对话框(3) → 地点条(8)
      '.dsh-breeze-figures{z-index:2}',
      '.dsh-breeze-textbox{z-index:3}',
      // 有剧情插图时对话框要压在图上，否则文案整块被盖住（这就是「文案不见了」）
      '.dsh-breeze-textbox.is-over-cg{z-index:9}',
      '.dsh-breeze-turn-scene .dsh-breeze-turn-place{z-index:4}',
      // 立绘：绝对定位到站位表给的位置，进场沿用框架的淡入，退场自己补淡出
      // 立绘区夹在左右两列之间：这是「全景」与「别压着人」之间的那个平衡点
      '.dsh-breeze-figures{position:absolute;',
      'inset:4% calc(var(--dsh-vn-dock) + 8px) 10% calc(var(--dsh-vn-rail) + 8px);',
      'transition:right .28s ease,left .28s ease}',
      // 外圈一块内容都没有时（`is-bare`）：立绘吃回那两列，
      // 否则一张没变量的卡会平白无故窄两边。
      // 文案框不参与 —— 它现在是固定 60% 居中，本来就不避让那两列；
      // 这里再写 left/right 会变成 over-constrained，框直接歪掉半屏。
      '.dsh-breeze-vn-stage.is-bare .dsh-breeze-figures{inset:4% 0 10% 0}',
      // 格子宽度（2.55.16）：默认 34%，可在「显示 · 立绘宽度」里调。
      // 它直接决定「一张图按高度铺满后，会不会被宽度上限（max-width:100%）压矮」：
      // 一个格子里能容纳的宽高比上限 = 格子宽 ÷ 立绘区高，格子越宽上限越大、越多图能按高度铺满。
      // 调到超过素材最大宽高比，台上就完全等高；代价是相邻两人靠得更近（站位表按 34% 定的）。
      '.dsh-breeze-figure{position:absolute;bottom:0;height:100%;width:calc(var(--dsh-breeze-fig-w,34) * 1%);',
      'display:flex;align-items:flex-end;justify-content:center;transform:translateX(-50%);',
      'transition:left .5s cubic-bezier(.4,0,.2,1),opacity .38s ease;will-change:left,opacity;',
      // 入场淡入：只有「新建的元素」才播（React 按名字复用节点，老人不会重播）。
      // 只碰 opacity —— 位置由 transition:left 负责，两个混在一条上会互相盖。
      'animation:dsh-figure-in .26s ease-out}',
      '@keyframes dsh-figure-in{from{opacity:0}to{opacity:1}}',
      '.dsh-breeze-figure.is-leaving{opacity:0}',
      '.dsh-breeze-figure-box{position:relative;flex:none;width:100%;height:100%;display:flex;',
      'align-items:flex-end;justify-content:center;transition:filter .35s ease,transform .35s ease}',
      '.dsh-breeze-figure-box.is-dim{filter:brightness(.55) saturate(.8)}',
      '.dsh-breeze-figure-box.is-speaking{transform:translateY(-1.5%)}',
      '.dsh-breeze-figure-body{position:relative;height:100%;width:100%;display:flex;align-items:flex-end;',
      'justify-content:center;transform-origin:50% 100%}',
      // 立绘叠着放：新图在上面 0 → 1 淡入，下面那张旧的先撑着，换表情时不会空一格
      '.dsh-breeze-figure-box img{position:absolute;bottom:0;left:50%;transform:translateX(-50%);',
      'height:100%;width:auto;max-width:100%;object-fit:contain;object-position:bottom}',
      '.dsh-breeze-figure-img{opacity:0;transition:opacity .16s ease-out}',
      '.dsh-breeze-figure-img.is-ready{opacity:1}',
      // ---- 立绘微动（2.44.0）----
      //
      // 一张静态 png 怎么看着像活的：宿主舞台里是 PIXI 的 warp 网格在算形变
      // （`dsh-tavern-stage/src/client/figure-warp.cjs`），插件碰不到那套。
      // 这里退回纯 CSS，只取那套观感里最值钱的三样：
      //   ① 呼吸 —— 极小幅度的上下起伏，吸气比回落快一点；
      //   ② 换重心 —— 绕脚底缓慢左右偏一点，看起来是重心挪了而不是整体平移；
      //   ③ 说话轻抬 —— 本来就有（`.is-speaking` 的 translateY）。
      //
      // **三层各管一个 transform，才不会互相覆盖**（这是最容易写错的地方：
      // 同一个元素上挂两个 animation 都写 transform，后一个会把前一个整个吃掉）：
      //   `.figure`       定位（translateX(-50%)）
      //   `.figure-box`   说话轻抬 + 压暗（transition）
      //   `.figure-sway`  换重心与微摆（animation，rotate）
      //   `.figure-body`  呼吸（animation，scale，原点在脚底）
      //
      // 相位错开靠每个元素自己的 `--dsh-fig-*` 变量（由人物名算种子，见 figureMotionVars）：
      // 周期差 ±10%、用负延迟直接跳到循环中段。不这么做，四个人会像齐步走一样同时吸气，
      // 一眼就露馅。
      '.dsh-breeze-figure-sway{position:relative;flex:none;width:100%;height:100%;display:flex;',
      'align-items:flex-end;justify-content:center;transform-origin:50% 100%}',
      // 幅度由 `--dsh-fig-breath-amp` 决定（用户在人物页拖的，2.52.4）：纵向拉伸多少，
      // 横向就跟着收窄一点（大约 28%）—— 只拉不窄会像被捏着脖子提了一下。
      // 原点在脚底，所以越往上位移越大、脚下一动不动，跟参考实现（网格变形里
      // 腰部以下权重衰减到 0）看着是同一回事，只是这里是线性的。
      '@keyframes dsh-breeze-figure-breath{',
      '0%,100%{transform:scale(1,1)}',
      '45%{transform:scale(calc(1 - var(--dsh-fig-breath-amp,.018) * .28),calc(1 + var(--dsh-fig-breath-amp,.018)))}',
      '72%{transform:scale(calc(1 - var(--dsh-fig-breath-amp,.018) * .1),calc(1 + var(--dsh-fig-breath-amp,.018) * .38))}}',
      '@keyframes dsh-breeze-figure-sway{',
      '0%,100%{transform:rotate(-.26deg) translateX(-.12%)}',
      '26%{transform:rotate(.22deg) translateX(.1%)}',
      '53%{transform:rotate(-.08deg) translateX(-.05%)}',
      '76%{transform:rotate(.28deg) translateX(.14%)}}',
      '.dsh-breeze-figures.is-idle .dsh-breeze-figure-sway{',
      'animation:dsh-breeze-figure-sway var(--dsh-fig-sway-dur,11s) ease-in-out var(--dsh-fig-sway-delay,0s) infinite}',
      '.dsh-breeze-figures.is-idle .dsh-breeze-figure-body{',
      'animation:dsh-breeze-figure-breath var(--dsh-fig-breath-dur,3.8s) ease-in-out var(--dsh-fig-breath-delay,0s) infinite}',
      // 系统开了「减少动态效果」就一律不动。这不是可选项：那个开关是给人防晕的。
      // 2.53.3 起心跳/微摆/胸口这三样都在这里被掐掉；位移场那两条 SMIL 动画
      // 不吃 CSS 媒体查询，由渲染时判断（见 FigureBox 里的 calm）。
      '@media (prefers-reduced-motion: reduce){',
      '.dsh-breeze-figures.is-idle .dsh-breeze-figure-sway,',
      '.dsh-breeze-figures.is-idle .dsh-breeze-figure-body{animation:none}',
      '.dsh-breeze-figure{animation:none}}',

      // ---- 胸口微动（2.47.0；2.53.0 起换成「位移场」）----
      // 一句话：**不再复制一块图去挪它**，而是让这张立绘本身按一个「中间大、四周为零」
      // 的位移场轻轻变形。复制 + 裁切是错位的根 —— 一块内容整体挪了 17px、紧挨着的那块
      // 没挪，交界处必然出现两层轮廓（用户 2026-11-27 报的「上抬下落错位比较明显」就是它）；
      // 而且两张图叠着时，半透明的纱裙还会混出一道灰带。
      // 位移场在图内部平滑衰减到 0，全程只有一张图，所以这两个毛病都不存在。
      //
      // 只有一层容器：`.dsh-breeze-figure-warp` 挂 filter（位移场），上抬和微颤都在
      // 这个滤镜里（两个 feDisplacementMap 串联，共用同一张贴图）。把「所有底图」包进来
      // → 换图过渡的那一瞬间两张图也同步位移，不会一张动一张不动。
      // 必须 inset:0（= 容器尺寸），和底图的定位规则保持同一套 —— 一旦换成 px 尺寸，
      // 里面的 img 就会重新按新容器居中，人手一多就偏。
      //
      // 2.53.3：微颤（那下「肉抖」）也搬进滤镜了。以前它是整张图 translateY 抖 ——
      // 等于「整个人在抖」，用户 2026-11-27 第三轮反馈就是这个。现在它和上抬共用同一张
      // 位移贴图，只换了更快的节奏，所以抖的也只有标定椭圆里那一块。
      '.dsh-breeze-figure-warp{position:absolute;inset:0}',
      // ---- 舞台外圈：主角栏（左上）/ 在场栏（左侧）/ 环境条（右上）/ 圆钮（右侧）----
      // 2.21.1 视觉重做。上一版每块都是「一个半透明黑方块」，四个角摆下来像 90 年代的
      // 调试面板 —— 卡片会把画面切成碎片，也不像视觉小说。改成：
      //   ① 一层渐变 scrim 兜底可读性（左侧竖条给主角+在场、顶上一条给环境条），
      //      文字直接压在画面上，没有卡片；
      //   ② 小标题用「字距 + 一根发丝线」，不用色块；
      //   ③ 数值行把进度条做成行底的一根细线，不再挤一个 22px 的小胶囊。
      //
      // 外圈自己铺满舞台但 `pointer-events:none` —— 不这么写，整块会变成
      // 「点了不翻页的死区」。只有真正有内容的小块才吃点击（左列不是）。
      '.dsh-breeze-hud{position:absolute;inset:0;z-index:9;pointer-events:none;',
      'transition:opacity .2s ease;font-size:12px;line-height:16px;color:rgba(240,245,252,.94)}',
      '.dsh-breeze-hud::before{content:"";position:absolute;left:0;top:0;bottom:0;pointer-events:none;',
      'width:calc(var(--dsh-vn-rail) + 26px);',
      // 只在左列有内容的上半段压暗：不这么做，左列内容到头之后（y≈60%）往下是一整条
      // 空着发暗的带子，看着像画面缺了一块。mask 不支持时退化成整条，不算错。
      '-webkit-mask-image:linear-gradient(180deg,#000 0%,#000 52%,rgba(0,0,0,0) 100%);',
      'mask-image:linear-gradient(180deg,#000 0%,#000 52%,rgba(0,0,0,0) 100%);',
      'background:linear-gradient(90deg,rgba(5,8,13,.76) 0%,rgba(5,8,13,.54) 58%,rgba(5,8,13,0) 100%)}',
      '.dsh-breeze-hud::after{content:"";position:absolute;left:0;right:0;top:0;height:84px;',
      'pointer-events:none;',
      'background:linear-gradient(180deg,rgba(5,8,13,.6) 0%,rgba(5,8,13,.2) 54%,rgba(5,8,13,0) 100%)}',
      '.dsh-breeze-hero,.dsh-breeze-cast,.dsh-breeze-pins,.dsh-breeze-env,',
      '.dsh-breeze-dock,.dsh-breeze-pop{pointer-events:auto}',
      // 左列整高，但内容只贴在顶上；空隙不吃点击（`pointer-events` 不在这一层）
      // 2.31.0：整块按 `--dsh-vn-s` 等比放大（transform，不影响内部布局换算）。
      // 宽高要先除以系数抵消放大 —— 否则 `height:100%` 视觉上会变成 100%×s，冲出舞台。
      '.dsh-breeze-left{position:absolute;left:0;top:0;',
      'height:calc(100% / var(--dsh-vn-s,1));',
      'width:calc((var(--dsh-vn-rail) + 10px) / var(--dsh-vn-s,1));',
      'padding:16px 2px 0 16px;',
      'display:flex;flex-direction:column;gap:14px;align-items:stretch;',
      'transform:scale(var(--dsh-vn-s,1));transform-origin:0 0}',
      // 小标题：字距拉开 + 一根渐隐发丝线。主角栏和在场栏共用，两边一致才像一套
      // 2.31.0 排版分级：一级标题 = 暖金字 + 800 加粗（原来 10px/600/灰白，
      // 跟下面的字段名几乎同色同重，远看是一团灰字，分不出层级）。
      '.dsh-breeze-hero-t,.dsh-breeze-cast-t{display:flex;align-items:center;gap:7px;margin:0 0 8px;',
      'font-size:11.5px;font-weight:800;letter-spacing:.14em;color:#f2cb8a;',
      'text-shadow:0 1px 6px rgba(0,0,0,.62),0 0 14px rgba(242,203,138,.22);',
      'overflow:hidden;white-space:nowrap}',
      '.dsh-breeze-hero-t::after,.dsh-breeze-cast-t::after{content:"";flex:1 1 auto;height:1px;',
      'background:linear-gradient(90deg,rgba(242,203,138,.46),rgba(242,203,138,0))}',
      '.dsh-breeze-hero{flex:none}',
      // 头像：**从立绘上裁头**（用户要的「小圆圈，截取立绘」）。
      // 立绘是整身像，头在画面上方 5%~20%，所以先 cover 到方框，再用 scale 放大到
      // 只留头肩那一块。`object-position` + `transform-origin` 取同一个百分比，
      // 放大后不会偏到肩膀上去。没有立绘的人退回「首字」圆圈。
      '.dsh-breeze-avatar{flex:none;width:34px;height:34px;border-radius:50%;overflow:hidden;',
      'display:inline-flex;align-items:center;justify-content:center;position:relative;',
      'background:hsl(var(--dsh-cast-hue,210) 38% 30%);',
      'box-shadow:0 0 0 1px rgba(255,255,255,.22),0 3px 10px rgba(0,0,0,.45)}',
      // 图取不到时 `<img>` 会被摘掉（见 Avatar），底下的首字就露出来 —— 永远不留一个空色块。
      // `position:absolute` 是为了让首字垫在下面：图在上面盖住它，图没了它就在。
      '.dsh-breeze-avatar img{position:absolute;inset:0;display:block;width:100%;height:100%;',
      'object-fit:cover;object-position:50% 6%;transform:scale(2);transform-origin:50% 6%}',
      '.dsh-breeze-avatar.is-sm{width:24px;height:24px}',
      '.dsh-breeze-avatar-t{font-size:12px;font-weight:600;color:rgba(255,255,255,.92);',
      'line-height:1;text-shadow:0 1px 3px rgba(0,0,0,.5)}',
      '.dsh-breeze-avatar.is-sm .dsh-breeze-avatar-t{font-size:10px}',
      // 主角那一行：头像 + 名字，左边一列里它是最先被认出来的东西
      '.dsh-breeze-hero-id{display:flex;align-items:center;gap:8px;margin:0 0 6px;',
      'min-width:0}',
      '.dsh-breeze-hero-name{flex:1 1 auto;min-width:0;font-size:14px;font-weight:700;',
      'letter-spacing:.02em;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
      'text-shadow:0 1px 6px rgba(0,0,0,.72)}',
      // 一行数值：图标 + 名字 + 数；有上限的那几行在行底压一根 2px 细线当进度
      '.dsh-breeze-hud-row{position:relative;display:flex;align-items:baseline;gap:6px;padding:3px 0 8px}',
      '.dsh-breeze-hud-row.is-fixed .dsh-breeze-hud-num{color:#f5c26b}',
      '.dsh-breeze-hud-ico{flex:none;width:10px;text-align:center;font-size:9px;line-height:1;opacity:.85}',
      '.dsh-breeze-hud-k{flex:1 1 auto;min-width:0;font-size:11.5px;font-weight:600;color:#93b9dd;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-breeze-hud-v{flex:none;display:flex;align-items:baseline;gap:6px;justify-content:flex-end}',
      '.dsh-breeze-hud-num{font-size:11.5px;font-weight:600;font-variant-numeric:tabular-nums;',
      'color:#fff;white-space:nowrap;letter-spacing:.01em;text-shadow:0 1px 4px rgba(0,0,0,.6)}',
      // 进度条压在**行底**、通栏 2px。横向并排塞不下（栏只有 100~140px，
      // 「名字 + 条 + 86/100」要 113px，窄屏只能把名字截成「生」），所以让条吃第二维。
      // 早先那版「行底细线」难看是因为又粗(2px)又有辉光、还贴着文字基线；现在
      // 离开文字 8px、去掉辉光，读起来才是条而不是下划线。
      '.dsh-breeze-hud-meter{position:absolute;left:0;right:0;bottom:2px;display:block;height:2px;',
      'border-radius:2px;background:rgba(255,255,255,.14);overflow:hidden}',
      '.dsh-breeze-hud-meter i{display:block;height:100%;border-radius:2px;background:currentColor}',
      // 右上：日期 · 地点 · 天气 一行读完（上一版是四个参差不齐的小方块）
      // 右上：日期 / 时刻 / 地点 / 天气。2.31.1 起跟着 `--dsh-vn-s` 等比放大，
      // 以**右上角**为基准（顶边和右边不动），否则放大后会往画面里漂。
      // 上限 66% 要先除掉系数：布局宽按 66%/s 算，放大回来才正好是 66%。
      '.dsh-breeze-env{position:absolute;top:15px;right:calc(var(--dsh-vn-dock) + 8px);',
      'display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;',
      'gap:0 0;max-width:calc(66% / var(--dsh-vn-s,1));pointer-events:none;',
      'transform:scale(var(--dsh-vn-s,1));transform-origin:100% 0}',
      '.dsh-breeze-env-item{display:flex;align-items:baseline;gap:5px;padding:0 11px;',
      'position:relative;max-width:100%}',
      '.dsh-breeze-env-item:first-child{padding-left:0}',
      '.dsh-breeze-env-item+.dsh-breeze-env-item{border-left:1px solid rgba(255,255,255,.17)}',
      '.dsh-breeze-env-k{font-size:9.5px;letter-spacing:.16em;color:rgba(255,255,255,.45)}',
      '.dsh-breeze-env-v{font-size:12.5px;color:rgba(255,255,255,.92);overflow:hidden;',
      'text-overflow:ellipsis;white-space:nowrap;max-width:170px;',
      'text-shadow:0 1px 5px rgba(0,0,0,.7);letter-spacing:.02em}',
      // 左侧：在场人物。一人一行，没有卡片底，只 hover 才亮一条
      '.dsh-breeze-cast{flex:0 1 auto;min-height:0;display:flex;flex-direction:column}',
      // 左侧：自选（面板里钉的路径）。名字一行、值一行 —— 这些值多是长文本，
      // 挤成「名字 …… 值」一行的话名字会被截成一个字。值超出省略，全文在 title。
      '.dsh-breeze-pins{flex:0 1 auto;min-height:0;display:flex;flex-direction:column}',
      '.dsh-breeze-pin-list{flex:0 1 auto;min-height:0;max-height:calc(26vh / var(--dsh-vn-s,1));overflow:auto;',
      'display:flex;flex-direction:column;gap:8px;margin-right:-2px;padding-right:2px}',
      '.dsh-breeze-pin-row{display:flex;flex-direction:column;gap:2px;min-width:0}',
      // 二级标题：自选行的「是谁 · 哪一块 · 字段」三段。2.31.0 起分色 ——
      // 上级（`艾米 · 当前穿着`）压成暗蓝灰当注释，字段名（`内层`）用亮青蓝当小标题，
      // 值仍是近白。三级三色，窄栏里也能一眼分出「这行讲的是什么」。
      '.dsh-breeze-pin-k{font-size:10.5px;letter-spacing:.03em;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-breeze-pin-p{color:rgba(150,178,212,.66);font-weight:500}',
      '.dsh-breeze-pin-n{color:#8fc0ea;font-weight:700;letter-spacing:.02em;',
      'text-shadow:0 1px 5px rgba(0,0,0,.55)}',
      '.dsh-breeze-pin-v{font-size:11.5px;font-weight:600;line-height:15.5px;',
      'color:rgba(255,255,255,.95);display:-webkit-box;-webkit-line-clamp:3;',
      '-webkit-box-orient:vertical;overflow:hidden;',
      'text-shadow:0 1px 4px rgba(0,0,0,.62)}',
      // 并进主角块的那些自选行（`主角.学籍`）：跟数值行挨着排，上下各留一点气口，
      // 不然「学籍」会贴着上面那条数值的进度线
      '.dsh-breeze-pin-row.is-in-hero{margin:2px 0 8px}',
      '.dsh-breeze-pin-row.is-in-hero .dsh-breeze-pin-k{font-size:10.5px;letter-spacing:.05em}',
      '.dsh-breeze-cast-list{flex:0 1 auto;min-height:0;max-height:calc(40vh / var(--dsh-vn-s,1));overflow:auto;',
      'display:flex;flex-direction:column;gap:1px;margin-right:-2px;padding-right:2px}',
      '.dsh-breeze-cast-row{display:flex;align-items:center;gap:8px;padding:4px 7px;border-radius:8px;',
      'background:none;border:0;color:rgba(238,244,251,.88);font-family:inherit;',
      'font-size:12.5px;line-height:16px;cursor:pointer;text-align:left;width:100%;',
      'transition:background .15s ease,color .15s ease}',
      '.dsh-breeze-cast-row:hover{background:rgba(255,255,255,.11);color:#fff}',
      '.dsh-breeze-cast-row.is-pick{background:rgba(255,255,255,.15);color:#fff}',
      '.dsh-breeze-cast-n{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-breeze-cast-v{flex:none;font-variant-numeric:tabular-nums;font-size:11.5px;',
      'opacity:.92;text-shadow:0 1px 4px rgba(0,0,0,.6)}',
      // 右侧：按钮列。**同一尺寸、不同底色**（底色由 `--dsh-dock-h` 决定，见 HudDock）。
      // 上一版有 backdrop-filter + 整列 44% 透明度：雾天那层雾直接透上来，
      // 按钮糊成一团灰，字读不清 —— 用户说的「太模糊、雾气挡住按钮」就是它。
      // 现在不透明、不模糊，静止也是 1。
      '.dsh-breeze-dock{position:absolute;right:6px;top:50%;',
      // 2.31.1：整列等比放大。以**右边缘中点**为原点（`100% 50%`）——
      // 右边贴着舞台边、垂直原本靠 `translateY(-50%)` 居中，缩放后两样都不动。
      'transform:translateY(-50%) scale(var(--dsh-vn-s,1));transform-origin:100% 50%;',
      'display:flex;flex-direction:column;gap:7px;align-items:stretch;width:76px}',
      '.dsh-breeze-dock-btn{width:100%;height:34px;padding:0 6px;border-radius:8px;',
      'display:flex;align-items:center;justify-content:center;text-align:center;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
      'font-family:inherit;font-size:11.5px;line-height:1;letter-spacing:.03em;cursor:pointer;',
      'color:#f2f6fc;background:hsl(var(--dsh-dock-h,210) 38% 25% / .93);',
      'border:1px solid hsl(var(--dsh-dock-h,210) 42% 48% / .6);',
      'box-shadow:0 4px 14px rgba(0,0,0,.36),inset 0 1px 0 rgba(255,255,255,.1);',
      'transition:filter .16s ease,transform .16s ease,border-color .16s ease,background .16s ease}',
      '.dsh-breeze-dock-btn:hover{filter:brightness(1.24);transform:translateX(-2px)}',
      '.dsh-breeze-dock-btn.is-on{background:hsl(var(--dsh-dock-h,210) 54% 40% / .97);',
      'border-color:hsl(var(--dsh-dock-h,210) 62% 70% / .92);',
      'box-shadow:0 0 0 1px hsl(var(--dsh-dock-h,210) 62% 70% / .45),0 4px 14px rgba(0,0,0,.36)}',
      // 通用小卡（NPC 介绍 / 模块弹层）：跟文本框同一套玻璃
      // 2.31.1：整块跟着 `--dsh-vn-s` 放大。原点取右边缘中点（模块弹层是从右侧圆钮打开的，
      // 右边贴着圆钮栏，缩放后不会往画面中间漂）；`max-height` 除系数，视觉上仍是 76%。
      '.dsh-breeze-pop{position:absolute;top:50%;z-index:2;',
      'transform:translateY(-50%) scale(var(--dsh-vn-s,1));transform-origin:100% 50%;',
      'padding:14px 15px;border-radius:14px;',
      'background:linear-gradient(180deg,rgba(20,25,36,.95),rgba(9,11,17,.97));',
      'border:1px solid rgba(255,255,255,.13);',
      'backdrop-filter:blur(20px) saturate(1.15);-webkit-backdrop-filter:blur(20px) saturate(1.15);',
      'box-shadow:0 20px 50px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.06);',
      'max-height:calc(76% / var(--dsh-vn-s,1));overflow:auto;',
      'font-size:12px;line-height:18px;color:rgba(226,234,246,.92)}',
      // 从左列打开的（贴左边），原点改左边
      '.dsh-breeze-pop-npc{left:calc(var(--dsh-vn-rail) + 20px);transform-origin:0 50%;',
      'width:min(336px,calc(100% - var(--dsh-vn-rail) - var(--dsh-vn-dock) - 28px))}',
      // 模块弹层：2.26.0 起放大一档。以前 288px 宽、12px 字，在 1020 宽的舞台上像张便签；
      // 打包「穿搭」十行名字还被截成「NPC.小艾…」，十行长得一模一样，认不出谁是谁。
      '.dsh-breeze-pop-mod{right:calc(var(--dsh-vn-dock) + 6px);box-sizing:border-box;',
      // 宽度按「舞台宽 - 圆钮栏 - 18px」算，不是按百分比：百分比乘的是内容盒，
      // 加上左右各 18px 的内边距，窄屏上会顶到屏幕左边之外（420px 时溢出 33px）。
      'width:min(368px,calc(100% - var(--dsh-vn-dock) - 18px));',
      'padding:17px 18px 14px;border-radius:16px;max-height:calc(82% / var(--dsh-vn-s,1));',
      'font-size:13.5px;line-height:21px}',
      '.dsh-breeze-pop-head{display:flex;align-items:center;gap:8px;margin-bottom:8px}',
      '.dsh-breeze-pop-mod .dsh-breeze-pop-head{margin-bottom:11px}',
      '.dsh-breeze-pop-t{font-size:15px;font-weight:600;letter-spacing:.02em;color:#fff}',
      '.dsh-breeze-pop-mod .dsh-breeze-pop-t{font-size:18px;letter-spacing:.01em}',
      '.dsh-breeze-pop-x{margin-left:auto;background:none;border:0;color:rgba(255,255,255,.42);font-size:13px;',
      'cursor:pointer;font-family:inherit;line-height:1;padding:3px 5px;border-radius:6px}',
      '.dsh-breeze-pop-x:hover{color:#fff;background:rgba(255,255,255,.1)}',
      '.dsh-breeze-pop-tags{display:flex;flex-wrap:wrap;gap:5px;margin-bottom:9px}',
      '.dsh-breeze-pop-tag{padding:1px 8px;border-radius:999px;border:1px solid rgba(255,255,255,.16);',
      'background:rgba(255,255,255,.06);color:rgba(226,234,246,.8);font-size:10.5px;line-height:16px}',
      '.dsh-breeze-pop-sec{margin-top:9px;padding-top:8px;border-top:1px solid rgba(255,255,255,.09)}',
      '.dsh-breeze-pop-sec-t{font-size:9px;font-weight:600;letter-spacing:.18em;',
      'color:rgba(255,255,255,.38);margin-bottom:5px}',
      '.dsh-breeze-pop-text{color:rgba(232,239,248,.9);line-height:1.78;white-space:pre-wrap}',
      '.dsh-breeze-pop-row{display:flex;gap:9px;padding:2px 0;align-items:baseline}',
      // 有子项的那一行可以点进去：整行给一个圆角 hover，右侧加一个 ›
      '.dsh-breeze-pop-row.is-more{cursor:pointer;border-radius:6px;margin:0 -5px;padding:2px 5px}',
      '.dsh-breeze-pop-row.is-more:hover{background:rgba(255,255,255,.07)}',
      '.dsh-breeze-pop-go{flex:0 0 auto;color:rgba(255,255,255,.3);font-size:12px;line-height:1}',
      // ---- 模块弹层里的行：两种形态 ----
      // 「块」（还能点进去）画成卡片 + 右上角项数药丸；叶子画成「键 ……… 值」的目录行。
      // 以前两种一个样，一屏十行扫下来没有落点，也分不清哪行能点。
      '.dsh-breeze-pop-mod .dsh-breeze-pop-row{gap:10px;padding:0;align-items:center}',
      '.dsh-breeze-pop-mod .dsh-breeze-pop-row.is-card{',
      'padding:9px 11px;border-radius:10px;border:1px solid rgba(255,255,255,.075);',
      'background:rgba(255,255,255,.045);margin:4px 0;cursor:pointer;',
      'transition:background .14s ease,border-color .14s ease,transform .14s ease}',
      '.dsh-breeze-pop-mod .dsh-breeze-pop-row.is-card:hover{background:rgba(120,166,255,.14);',
      'border-color:rgba(140,180,255,.42);transform:translateX(1px)}',
      '.dsh-breeze-pop-mod .dsh-breeze-pop-row.is-leaf{padding:8px 2px;align-items:baseline}',
      '.dsh-breeze-pop-mod .dsh-breeze-pop-k{flex:1 1 auto;min-width:0;display:flex;',
      'align-items:baseline;gap:6px;font-size:13.5px;color:rgba(238,244,252,.96);',
      'white-space:nowrap;overflow:hidden}',
      // 键拆三段：容器（NPC）小字、人名正常、字段名做成淡淡的药丸
      '.dsh-breeze-pop-kh{flex:0 0 auto;font-size:10.5px;color:rgba(255,255,255,.3);letter-spacing:.04em}',
      '.dsh-breeze-pop-km{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-breeze-pop-kt{flex:0 0 auto;font-size:10.5px;line-height:19px;padding:0 7px;border-radius:999px;',
      'color:rgba(160,190,235,.88);background:rgba(120,166,255,.13);letter-spacing:.02em}',
      '.dsh-breeze-pop-count{flex:0 0 auto;font-size:11.5px;line-height:20px;padding:0 9px;',
      'border-radius:999px;background:rgba(255,255,255,.09);color:rgba(226,234,246,.74);',
      'font-variant-numeric:tabular-nums}',
      '.dsh-breeze-pop-mod .dsh-breeze-pop-go{font-size:15px;color:rgba(255,255,255,.36)}',
      // 叶子行中缝那串点：目录式的引导线，把「键」「值」两列显式分开
      '.dsh-breeze-pop-lead{flex:1 1 auto;min-width:14px;margin:0 2px;transform:translateY(-4px);',
      'border-bottom:1px dotted rgba(255,255,255,.2)}',
      '.dsh-breeze-pop-mod .dsh-breeze-pop-v{flex:0 1 auto;max-width:58%;text-align:right;',
      'font-size:13px;color:rgba(238,244,252,.94);line-height:20px;',
      'font-variant-numeric:tabular-nums;overflow-wrap:anywhere}',
      // 面包屑：`穿搭 › 小艾`，点前面那截退回去
      '.dsh-breeze-pop-crumbs{display:flex;flex-wrap:wrap;align-items:center;gap:4px;margin:-3px 0 8px}',
      '.dsh-breeze-pop-mod .dsh-breeze-pop-crumbs{margin:0 0 10px;gap:5px}',
      '.dsh-breeze-pop-crumb{background:none;border:0;padding:0;color:#8ab4f8;font-size:10.5px;',
      'cursor:pointer;font-family:inherit;letter-spacing:.02em}',
      '.dsh-breeze-pop-mod .dsh-breeze-pop-crumb,.dsh-breeze-pop-mod .dsh-breeze-pop-crumb-sep{font-size:12px}',
      '.dsh-breeze-pop-crumb:hover{color:#c2d8fd}',
      '.dsh-breeze-pop-crumb.is-here{color:rgba(255,255,255,.6);cursor:default}',
      '.dsh-breeze-pop-crumb-sep{color:rgba(255,255,255,.22);font-size:10.5px}',
      '.dsh-breeze-pop-cut{margin-top:7px;font-size:10.5px;color:rgba(255,255,255,.3);line-height:1.6}',
      '.dsh-breeze-pop-mod .dsh-breeze-pop-cut{font-size:11.5px;margin-top:9px}',
      '.dsh-breeze-pop-k{flex:0 0 64px;color:rgba(255,255,255,.42);font-size:11px;overflow:hidden;',
      'text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-breeze-pop-v{flex:1 1 auto;min-width:0;color:rgba(238,244,252,.94);overflow-wrap:anywhere}',
      '.dsh-breeze-pop-foot{margin-top:10px;padding-top:8px;border-top:1px solid rgba(255,255,255,.09);',
      'display:flex;align-items:center;gap:8px;font-size:10.5px;color:rgba(255,255,255,.34)}',
      '.dsh-breeze-pop-mod .dsh-breeze-pop-foot{margin-top:12px;padding-top:10px;font-size:11.5px;gap:10px}',
      '.dsh-breeze-pop-mod .dsh-breeze-pop-text{font-size:14px;padding:2px 0 4px}',
      '.dsh-breeze-pop-mod .dsh-breeze-hud-link{font-size:12px}',
      '.dsh-breeze-hud-link{background:none;border:0;padding:0;color:#8ab4f8;font-size:11px;cursor:pointer;',
      'font-family:inherit;letter-spacing:.02em}',
      '.dsh-breeze-hud-link:hover{color:#b8d2fb}',
      // ---- 人物志：居中的圆角册子。名录和单人页共用一套玻璃，只换宽度 ----
      '.dsh-breeze-book-scrim{position:absolute;inset:0;z-index:3;pointer-events:auto;',
      'display:flex;align-items:center;justify-content:center;padding:14px;',
      'background:radial-gradient(120% 92% at 50% 42%,rgba(4,6,10,.22),rgba(4,6,10,.54))}',
      '.dsh-breeze-book{position:relative;display:flex;flex-direction:column;width:min(640px,92%);',
      // 2.31.1：人物志 / 单人页跟着舞台一起放大。以**中心**为原点（它本来就是 flex 居中的，
      // 缩放后仍在中间）；`max-height` 除系数，视觉高度还是 88%，不会顶出舞台。
      'max-height:calc(88% / var(--dsh-vn-s,1));border-radius:22px;overflow:hidden;',
      'transform:scale(var(--dsh-vn-s,1));transform-origin:50% 50%;',
      'background:linear-gradient(180deg,rgba(21,25,35,.988),rgba(9,11,17,.996));',
      'border:1px solid rgba(255,255,255,.13);',
      'box-shadow:0 30px 80px rgba(0,0,0,.66),inset 0 1px 0 rgba(255,255,255,.07);',
      '-webkit-backdrop-filter:blur(26px) saturate(1.12);backdrop-filter:blur(26px) saturate(1.12);',
      'font-size:12px;line-height:18px;color:rgba(226,234,246,.92);',
      'animation:dsh-breeze-book-in .17s ease-out}',
      // 入场动画要把缩放系数一起写进去：`to{transform:none}` 会在动画期间把卡片压回 1 倍，
      // 结束那一帧再跳到 s 倍 —— 全屏下看得见「弹一下」。
      '@keyframes dsh-breeze-book-in{from{opacity:0;',
      'transform:translateY(9px) scale(calc(.986 * var(--dsh-vn-s,1)))}',
      'to{opacity:1;transform:scale(var(--dsh-vn-s,1))}}',
      '.dsh-breeze-book.is-person{width:min(560px,90%)}',
      '.dsh-breeze-book-head{display:flex;align-items:flex-end;gap:12px;padding:16px 19px 11px;',
      'border-bottom:1px solid rgba(255,255,255,.07);flex:0 0 auto}',
      '.dsh-breeze-book-head.is-bar{align-items:center;padding:10px 14px 9px}',
      '.dsh-breeze-book-titles{flex:1 1 auto;min-width:0}',
      '.dsh-breeze-book-eyebrow{font-size:9px;letter-spacing:.22em;color:rgba(255,255,255,.32);',
      'margin-bottom:4px}',
      '.dsh-breeze-book-title{font-size:17px;font-weight:600;color:#fff;letter-spacing:.06em}',
      '.dsh-breeze-book-tools{display:flex;align-items:center;gap:9px}',
      '.dsh-breeze-book-meta{font-size:10.5px;color:rgba(255,255,255,.4);letter-spacing:.03em}',
      '.dsh-breeze-book-x{background:none;border:0;color:rgba(255,255,255,.4);font-size:12px;',
      'cursor:pointer;padding:4px 6px;border-radius:7px;font-family:inherit;line-height:1}',
      '.dsh-breeze-book-x:hover{color:#fff;background:rgba(255,255,255,.1)}',
      '.dsh-breeze-book-back{background:none;border:0;color:rgba(255,255,255,.58);font-size:11.5px;',
      'cursor:pointer;font-family:inherit;padding:3px 10px 3px 0;letter-spacing:.04em;margin-right:auto}',
      '.dsh-breeze-book-back:hover{color:#fff}',
      // 名录：卡片按 126 起跳，630 宽正好四列；窄屏自己掉成两列
      '.dsh-breeze-book-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(126px,1fr));',
      'gap:9px;padding:14px 17px 10px;overflow:auto;flex:1 1 auto;min-height:0;',
      'align-content:start;scrollbar-width:none}',
      '.dsh-breeze-book-grid::-webkit-scrollbar{width:0}',
      '.dsh-breeze-book-card{display:flex;flex-direction:column;align-items:center;gap:5px;',
      'padding:13px 6px 10px;border-radius:15px;background:rgba(255,255,255,.042);',
      'border:1px solid rgba(255,255,255,.07);cursor:pointer;font-family:inherit;',
      'transition:background .16s ease,border-color .16s ease,transform .16s ease}',
      '.dsh-breeze-book-card:hover{background:rgba(255,255,255,.085);',
      'border-color:rgba(255,255,255,.2);transform:translateY(-2px)}',
      '.dsh-breeze-book-card .dsh-breeze-avatar{width:62px;height:62px;margin-bottom:3px}',
      '.dsh-breeze-book-card .dsh-breeze-avatar-t{font-size:20px}',
      '.dsh-breeze-book-n{font-size:12px;color:rgba(240,246,254,.95);max-width:100%;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;letter-spacing:.01em}',
      '.dsh-breeze-book-m{display:flex;align-items:center;gap:8px;min-height:14px}',
      '.dsh-breeze-book-sex{font-size:10px;letter-spacing:.04em;color:rgba(255,255,255,.46)}',
      '.dsh-breeze-book-sex.is-f{color:hsl(336 58% 74%)}',
      '.dsh-breeze-book-sex.is-m{color:hsl(206 50% 70%)}',
      '.dsh-breeze-book-aff{font-size:10px;color:hsl(338 44% 67%);letter-spacing:.03em}',
      // 单人页
      '.dsh-breeze-book-hero{display:flex;gap:15px;align-items:center;padding:14px 19px 12px;',
      'flex:0 0 auto}',
      '.dsh-breeze-book-hero .dsh-breeze-avatar{width:86px;height:86px}',
      '.dsh-breeze-book-hero .dsh-breeze-avatar-t{font-size:26px}',
      '.dsh-breeze-book-who{min-width:0}',
      '.dsh-breeze-book-name{font-size:19px;font-weight:600;color:#fff;letter-spacing:.03em;',
      'margin-bottom:7px}',
      '.dsh-breeze-book-tags{display:flex;flex-wrap:wrap;gap:5px;align-items:center}',
      '.dsh-breeze-book-tag{font-size:10px;line-height:16px;padding:0 8px;border-radius:999px;',
      'border:1px solid rgba(255,255,255,.15);background:rgba(255,255,255,.055);',
      'color:rgba(226,234,246,.8)}',
      '.dsh-breeze-book-tag.is-f{color:hsl(336 56% 78%);border-color:hsl(336 46% 60% / .36)}',
      '.dsh-breeze-book-tag.is-m{color:hsl(206 52% 76%);border-color:hsl(206 42% 60% / .36)}',
      '.dsh-breeze-book-tag.is-aff{color:hsl(336 62% 78%);border-color:hsl(336 46% 60% / .36);',
      'background:hsl(336 40% 44% / .18)}',
      '.dsh-breeze-book-body{padding:0 19px 8px;overflow:auto;flex:1 1 auto;min-height:0;',
      'scrollbar-width:none}',
      '.dsh-breeze-book-body::-webkit-scrollbar{width:0}',
      '.dsh-breeze-book-sec{margin-top:9px;padding-top:8px;',
      'border-top:1px solid rgba(255,255,255,.075)}',
      '.dsh-breeze-book-sec-t{font-size:9px;font-weight:600;letter-spacing:.2em;',
      'color:rgba(255,255,255,.34);margin-bottom:6px}',
      '.dsh-breeze-book-text{font-size:12.5px;line-height:1.84;color:rgba(232,239,248,.9);',
      'white-space:pre-wrap;text-align:justify}',
      '.dsh-breeze-book-fields{display:grid;grid-template-columns:1fr 1fr;gap:0 20px}',
      '.dsh-breeze-book-fld{display:flex;gap:8px;align-items:flex-start;padding:3.5px 0;',
      'border-bottom:1px dashed rgba(255,255,255,.055);font-size:11.5px;line-height:1.5}',
      // 键列两行：上面容器名（基础档案）、下面真键名（年龄）。54px 只够四个字，
      // 拆两行之后 `基础档案.年龄` 这种路径也读得出，不必靠悬停
      '.dsh-breeze-book-fk{flex:0 0 84px;min-width:0;display:flex;flex-direction:column;',
      'color:rgba(255,255,255,.4)}',
      '.dsh-breeze-book-fg{font-style:normal;font-size:9px;line-height:1.4;letter-spacing:.04em;',
      'color:rgba(255,255,255,.2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dsh-breeze-book-fkey{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dsh-breeze-book-fv{flex:1 1 auto;min-width:0;color:rgba(238,244,252,.9);overflow-wrap:anywhere}',
      '.dsh-breeze-book-more{margin-top:8px;background:none;border:0;padding:0;',
      'color:rgba(255,255,255,.42);font-size:10.5px;cursor:pointer;font-family:inherit;',
      'letter-spacing:.06em}',
      '.dsh-breeze-book-more:hover{color:#8ab4f8}',
      '.dsh-breeze-book-note{padding:14px 19px 6px;color:rgba(255,255,255,.42);',
      'font-size:11.5px;line-height:1.8}',
      '.dsh-breeze-book-foot{display:flex;align-items:center;gap:10px;padding:9px 19px 11px;',
      'border-top:1px solid rgba(255,255,255,.075);font-size:10px;color:rgba(255,255,255,.32);',
      'letter-spacing:.02em;flex:0 0 auto}',
      '.dsh-breeze-book-hint{margin-left:auto;color:rgba(255,255,255,.22)}',
      // ---- 变量清单（面板里的两处共用）----
      // 「变量」页的「全部变量」和「显示 → 手动加一条」是同一件事的两个入口，
      // 以前两边各写一套 inline 样式，改一处另一处就漂了。现在共用 .dsh-vars-*：
      //   ① 表头写明「路径 / 值 / 动作」，一眼知道三列各是什么；
      //   ② 行有斑马纹和 hover，266 条时眼睛不会在行与行之间滑走；
      //   ③ 路径拆成「容器段（淡）+ 末段（亮）」，`NPC.小艾.外貌` 和 `NPC.小雨…`
      //      以前全被截在同一个位置，看起来是同一条。
      '.dsh-vars{--dsh-vars-val:34%;--dsh-vars-act:46px;overflow:auto;scrollbar-width:thin}',
      // 表头吸顶：266 条要滚很久，滚到一半还得知道哪一列是「值」。
      // 放在滚动容器里（而不是外面）也和各行同宽 —— 放外面会因为滚动条差出十几像素。
      '.dsh-vars-head{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:10px;',
      'padding:7px 8px 6px;background:#191d26;',
      'font-size:9.5px;letter-spacing:.18em;color:rgba(255,255,255,.34);',
      'border-bottom:1px solid rgba(255,255,255,.14)}',
      '.dsh-vars-h{flex:1 1 auto;min-width:0}',
      '.dsh-vars-h.is-v{flex:0 0 var(--dsh-vars-val);text-align:right}',
      '.dsh-vars-h.is-a{flex:0 0 var(--dsh-vars-act);text-align:center}',
      '.dsh-vars-list{padding:4px 0 6px}',
      // 逐级进入的行：左边一个 ▸（能进去）/ ·（叶子），点整行就进下一层。
      // 三处清单（添加模块 / 全部变量 / 手动加一条）共用这一套，不再各写一版。
      '.dsh-vars-row.is-drill{cursor:pointer}',
      '.dsh-vars-mark{flex:0 0 13px;text-align:center;font-size:12px;line-height:1;color:#8ea0bb}',
      '.dsh-vars-row:not(.is-drill) .dsh-vars-mark{color:rgba(255,255,255,.28);font-size:12px}',
      '.dsh-vars-plus{flex:0 0 var(--dsh-vars-act);text-align:center;color:#6ea8ff;font-size:11.5px}',
      // 面包屑：‹ 返回 + 在 A › B，点哪一段跳回哪一段
      '.dsh-vars-trail{display:flex;align-items:center;gap:6px;flex-wrap:wrap;',
      'padding:0 2px 6px;border-bottom:1px solid rgba(255,255,255,.09);margin-bottom:4px}',
      '.dsh-vars-back{display:inline-flex;align-items:center;gap:3px;background:rgba(110,168,255,.14);',
      'border:1px solid rgba(110,168,255,.4);border-radius:999px;padding:1px 9px;cursor:pointer;',
      'color:#a8c8ff;font-size:11px;font-family:inherit;line-height:1.6}',
      '.dsh-vars-back:hover{background:rgba(110,168,255,.26);color:#fff}',
      '.dsh-vars-trail-at{color:#5f6b7d;font-size:11px}',
      '.dsh-vars-trail-seg{display:inline-flex;align-items:center;gap:4px}',
      '.dsh-vars-trail-sep{color:#4b5668;font-size:11px}',
      '.dsh-vars-trail-btn{background:none;border:0;padding:0;cursor:pointer;font-family:inherit;',
      'color:#8ab4f8;font-size:11.5px}',
      '.dsh-vars-trail-btn.is-here{color:#dfe4ec;cursor:default}',
      '.dsh-vars-row{display:flex;align-items:center;gap:10px;padding:0 8px;height:33px;',
      'border-radius:7px;border-left:2px solid transparent;',
      'transition:background .13s ease,border-color .13s ease}',
      '.dsh-vars-row.is-alt{background:rgba(255,255,255,.045)}',
      '.dsh-vars-row:hover{background:rgba(96,165,250,.11)}',
      '.dsh-vars-row.is-open{background:rgba(96,165,250,.16);border-left-color:#6ea8ff}',
      '.dsh-vars-path{flex:1 1 auto;min-width:0;font-size:12.5px;letter-spacing:0;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-vars-path i{font-style:normal;color:rgba(255,255,255,.33)}',
      '.dsh-vars-path b{font-weight:400;color:rgba(234,242,252,.95)}',
      '.dsh-vars-row.is-fixed .dsh-vars-path b{color:#f0abfc}',
      '.dsh-vars-val{flex:0 0 var(--dsh-vars-val);min-width:0;text-align:right;',
      'color:rgba(226,234,246,.9);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
      'font-variant-numeric:tabular-nums}',
      '.dsh-vars-tag{flex:0 0 auto;font-size:10px;line-height:15px;padding:0 6px;border-radius:999px;',
      'color:#f0abfc;border:1px solid rgba(232,121,249,.5);white-space:nowrap}',
      '.dsh-vars-btn{flex:0 0 var(--dsh-vars-act);height:23px;display:inline-flex;align-items:center;',
      'justify-content:center;padding:0;border-radius:999px;border:1px solid rgba(255,255,255,.16);',
      'background:rgba(255,255,255,.05);color:rgba(226,234,246,.86);font-size:11.5px;line-height:1;',
      'font-family:inherit;cursor:pointer;',
      'transition:background .14s ease,color .14s ease,border-color .14s ease}',
      '.dsh-vars-btn:hover{background:rgba(96,165,250,.24);border-color:rgba(110,168,255,.6);color:#fff}',
      '.dsh-vars-btn.is-on{background:rgba(96,165,250,.3);border-color:rgba(110,168,255,.72);color:#fff}',
      '.dsh-vars-btn:disabled{opacity:.45;cursor:default}',
      // 分组带：`NPC.小艾` 底下二十条，中间插一条灰带，滚到哪儿都知道在看谁
      '.dsh-vars-band{display:flex;align-items:center;gap:8px;margin:9px 0 3px;padding:0 8px}',
      '.dsh-vars-band i{flex:0 0 auto;width:2px;height:10px;border-radius:2px;',
      'background:rgba(110,168,255,.62)}',
      '.dsh-vars-band span{flex:0 0 auto;max-width:62%;font-size:10.5px;letter-spacing:.04em;',
      'color:rgba(255,255,255,.42);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-vars-band em{flex:1 1 auto;height:1px;background:rgba(255,255,255,.07)}',
      '.dsh-vars-band b{flex:0 0 auto;font-weight:400;font-size:10.5px;color:rgba(255,255,255,.26);',
      'font-variant-numeric:tabular-nums}',
      '.dsh-vars-empty{padding:12px 8px;font-size:12px;color:rgba(255,255,255,.34)}',
      // 窄屏：左列收窄，字小一号，按钮跟着收
      '@media (max-width:520px){',
      '.dsh-breeze-vn-stage{--dsh-vn-rail:clamp(88px,24%,104px);--dsh-vn-dock:70px}',
      '.dsh-breeze-left{padding:12px 2px 0 12px;gap:11px}',
      '.dsh-breeze-cast-row{font-size:11.5px;padding:3px 5px}',
      '.dsh-breeze-dock{width:62px}',
      '.dsh-breeze-dock-btn{height:30px;font-size:10.5px}',
      '.dsh-breeze-env-v{max-width:110px;font-size:11.5px}',
      // 窄屏不放 60%：336px 上 20% 留白只剩 200 出头，一行五六个字。改成几乎整宽，
      // 但居中那套（translate + width）要一起撤掉，否则 left/right 和 transform 打架。
      '.dsh-breeze-textbox{left:10px;right:10px;transform:none;width:auto;max-width:none;',
      'min-width:0;top:70%;bottom:3%;padding:22px 15px 11px}',
      // 选项条同理：居中那套要一起撤掉，否则 left/right 和 transform 打架。
      // 窄屏上下留得更少（画面本来就小），按钮内边距也收一档。
      '.dsh-breeze-vn-options{left:10px;right:10px;transform:none;width:auto;max-width:none;',
      'min-width:0;top:8%;bottom:calc(30% + 10px)}',
      '.dsh-breeze-vn-opt{font-size:13.5px;padding:8px 14px;gap:9px}',
      // 窄屏名字牌占掉小半条框，字号和内边距都收一档，left 跟框内边距对齐
      '.dsh-breeze-name{left:15px;font-size:12.5px;padding:3px 10px 4px;max-width:74%}',
      // 窄屏一行只有 24px 高，底部渐变还是 26px 的话整行都发灰，像糊了
      '.dsh-breeze-textbox::after{height:18px}',
      '.dsh-breeze-text{font-size:14px;line-height:1.6}',
      // 工具条一定会折行，就别留 margin-left:auto 造那道大缝，两行均匀排
      '.dsh-breeze-vn-btn.is-text{margin-left:0}',
      // 人物志在窄屏几乎占满：册子撑到 100%，网格掉成两列，字段也回到一列
      '.dsh-breeze-book-scrim{padding:8px}',
      '.dsh-breeze-book,.dsh-breeze-book.is-person{width:100%;max-height:94%;border-radius:18px}',
      '.dsh-breeze-book-grid{grid-template-columns:repeat(auto-fill,minmax(104px,1fr));gap:7px;',
      'padding:12px 12px 8px}',
      '.dsh-breeze-book-card .dsh-breeze-avatar{width:52px;height:52px}',
      '.dsh-breeze-book-fields{grid-template-columns:1fr}',
      '.dsh-breeze-book-hero{padding:12px 15px 10px;gap:12px}',
      '.dsh-breeze-book-hero .dsh-breeze-avatar{width:68px;height:68px}',
      '.dsh-breeze-book-name{font-size:17px}',
      '.dsh-breeze-book-body,.dsh-breeze-book-head,.dsh-breeze-book-foot{padding-left:15px;',
      'padding-right:15px}',
      // 变量清单在窄屏：值列让出一截，字号小一号（路径本来就长）
      '.dsh-vars{--dsh-vars-val:30%;--dsh-vars-act:40px}',
      '.dsh-vars-path,.dsh-vars-val{font-size:11.5px}',
      '.dsh-vars-row{height:29px;gap:8px}',
      '}',
      '.dsh-breeze-figure-letter{margin-bottom:8%;width:min(46%,120px);aspect-ratio:1;border-radius:50%;',
      'display:inline-flex;align-items:center;justify-content:center;font-size:clamp(20px,5vw,48px);',
      'font-weight:600;color:#fff;background:hsl(var(--dsh-cast-hue,210) 45% 52%);',
      'box-shadow:0 6px 24px rgba(0,0,0,.35)}',
      // 还在等图：圆圈轻微呼吸，说明「正在来」，不是「没有图」
      '.dsh-breeze-figure-letter.is-waiting{animation:dsh-breeze-figure-wait 1.1s ease-in-out infinite}',
      '@keyframes dsh-breeze-figure-wait{0%,100%{opacity:.55}50%{opacity:.95}}',
      // ---- 旧层折叠：一行摘要（M4）----
      // 一条 20 层的对话，19 行是这个；只有最新一层还是完整舞台。
      '.dsh-breeze-vn-fold{display:flex;align-items:center;gap:10px;padding:7px 12px;margin:0;',
      'border-radius:9px;border:1px solid rgba(127,127,127,.18);background:rgba(127,127,127,.07);',
      'font-size:12.5px;line-height:1.5;cursor:pointer;color:inherit;opacity:.88;',
      'transition:background .15s ease,opacity .15s ease}',
      '.dsh-breeze-vn-fold:hover{background:rgba(127,127,127,.15);opacity:1}',
      '.dsh-breeze-vn-fold:focus-visible{outline:2px solid rgba(90,169,255,.7);outline-offset:2px}',
      '.dsh-breeze-vn-fold-no{flex:none;font-weight:600;opacity:.82;font-variant-numeric:tabular-nums}',
      '.dsh-breeze-vn-fold-place{flex:none;max-width:32%;color:#8fb8ff;overflow:hidden;',
      'text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-breeze-vn-fold-text{flex:1 1 auto;min-width:0;overflow:hidden;',
      'text-overflow:ellipsis;white-space:nowrap;opacity:.78}',
      '.dsh-breeze-vn-fold-meta{flex:none;font-size:11.5px;opacity:.55}',
      '.dsh-breeze-vn-fold-go{flex:none;color:#6ea8ff;opacity:.85}',
      // 这一行上现在有两颗按钮：点行本身是「就地展开」，点「全文」= 展开 + 直接出整段原文，
      // 点「全屏」才进浮层
      '.dsh-breeze-vn-fold-full{flex:none;appearance:none;border:1px solid rgba(127,127,127,.32);',
      'background:rgba(127,127,127,.10);color:#cfd8e6;border-radius:6px;padding:2px 9px;',
      'font-size:11.5px;font-family:inherit;line-height:18px;cursor:pointer}',
      '.dsh-breeze-vn-fold-full:hover{background:rgba(127,127,127,.22);color:#e6edf6}',
      // 「全文」和「展开」是同一件事的两种做法（就地读文本），用展开那颗的蓝，别跟「全屏」抢
      '.dsh-breeze-vn-fold-full.is-text{color:#8fb8ff;border-color:rgba(110,168,255,.38)}',
      '.dsh-breeze-vn-fold-full.is-text:hover{color:#e6edf6}',
      // ---- 全屏阅读器（M4）----
      // 舞台在楼层里是 52vh，全屏时放到 74vh；其余样式全部复用同一套类名。
      // 全屏阅读器。
      // ① 顶栏要让开 Windows 的自绘标题栏（40px 的拖拽带，窗口按钮画在上面）：
      //    只加内边距不够，右上角那颗关闭还是会被压住 —— 所以关闭按钮挪到左边，
      //    顶部再留出 `max(52px, 标题栏高 + 12px)`。
      // ② 舞台用 flex 铺满，不再靠 vh：宿主页面可能整体缩放，vh 算出来的高度
      //    在浮层里会缩成中间一个小黑框（2.13.0 的现场）。
      '.dsh-breeze-reader{position:fixed;inset:0;z-index:9997;display:flex;flex-direction:column;',
      'box-sizing:border-box;padding:max(52px,calc(var(--dsh-windows-titlebar-height,40px) + 12px)) 20px 14px;',
      'background:#080a0e;color:#dfe4ec;-webkit-app-region:no-drag;app-region:no-drag}',
      '.dsh-breeze-reader-head{flex:0 0 auto;display:flex;align-items:center;gap:12px;padding-bottom:10px}',
      '.dsh-breeze-reader-title{font-size:15px;font-weight:600}',
      '.dsh-breeze-reader-no{font-size:12.5px;opacity:.7;font-variant-numeric:tabular-nums}',
      '.dsh-breeze-reader-body{flex:1 1 auto;min-height:0;overflow:hidden;display:flex;',
      'justify-content:center;align-items:stretch}',
      '.dsh-breeze-reader-body > .dsh-breeze-turn{width:100%;max-width:none;height:100%;',
      'min-height:0;display:flex;flex-direction:column;gap:8px}',
      '.dsh-breeze-reader-body .dsh-breeze-vn-stage{flex:1 1 auto;height:auto;min-height:0;',
      'max-height:none;width:100%;border-radius:10px}',
      '.dsh-breeze-reader-bar{flex:0 0 auto;display:flex;align-items:center;gap:12px;padding-top:10px}',
      '.dsh-breeze-reader-gap{flex:1 1 auto}',
      '.dsh-breeze-reader-hint{flex:1 1 auto;text-align:right;font-size:12px;opacity:.45;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-breeze-reader-back{font-size:11px;opacity:.38;font-variant-numeric:tabular-nums;',
      'white-space:nowrap;max-width:46%;overflow:hidden;text-overflow:ellipsis}',
      '.dsh-breeze-reader-btn{appearance:none;border:1px solid rgba(255,255,255,.18);',
      'background:rgba(255,255,255,.06);color:inherit;border-radius:8px;padding:5px 14px;',
      'font-size:13px;line-height:1.5;cursor:pointer;font-family:inherit}',
      '.dsh-breeze-reader-btn:hover:not(:disabled){background:rgba(255,255,255,.13)}',
      '.dsh-breeze-reader-btn:disabled{opacity:.32;cursor:default}',
      '.dsh-breeze-reader-empty{padding:48px 24px;text-align:center;font-size:13.5px;opacity:.6}',
      // ---- 舞台工具条 ----
      // 2.21.1：上一版每颗按钮都带 1px 边框 + 灰底，在白底页面上看着像系统控件、
      // 跟上面的舞台完全不是一套。现在整条是一条淡色胶囊，按钮是**无边框幽灵按钮**，
      // 只有 hover 才浮出来；「开着」的状态用蓝色染一层 + 一圈内描边。
      // 颜色仍然只用 `rgba(127,127,127,…)` —— 深浅主题都吃得住。
      // 整条工具栏也吃系数：它紧贴在文字框下面，字号不跟就会「框大了、条还是小的」。
      // 系数写在 `.dsh-breeze-turn` 上（见 useStageScale），它和舞台是兄弟节点，所以也拿得到。
      '.dsh-breeze-vn-bar{display:flex;align-items:center;flex-wrap:wrap;',
      'gap:calc(2px * var(--dsh-vn-s,1));padding:calc(3px * var(--dsh-vn-s,1));',
      'border-radius:calc(12px * var(--dsh-vn-s,1));',
      'background:rgba(127,127,127,.1);border:1px solid rgba(127,127,127,.15)}',
      '.dsh-breeze-vn-btn{appearance:none;border:0;background:transparent;color:inherit;opacity:.7;',
      'border-radius:calc(9px * var(--dsh-vn-s,1));',
      'padding:calc(5px * var(--dsh-vn-s,1)) calc(11px * var(--dsh-vn-s,1));',
      'font-size:calc(13px * var(--dsh-vn-s,1));line-height:1.45;cursor:pointer;',
      'font-family:inherit;white-space:nowrap;flex:none;',
      'transition:background .14s ease,opacity .14s ease}',
      '.dsh-breeze-vn-btn:hover:not(:disabled){background:rgba(127,127,127,.2);opacity:1}',
      '.dsh-breeze-vn-btn:disabled{opacity:.28;cursor:default}',
      '.dsh-breeze-vn-btn.is-text{margin-left:auto;',
      'padding:calc(5px * var(--dsh-vn-s,1)) calc(12px * var(--dsh-vn-s,1));',
      'font-size:calc(12.5px * var(--dsh-vn-s,1))}',
      // 「⛶ 全屏」跟在「全文」后面：不能也吃 margin-left:auto，否则两颗按钮把空隙对半分
      '.dsh-breeze-vn-btn.is-zoom{',
      'padding:calc(5px * var(--dsh-vn-s,1)) calc(10px * var(--dsh-vn-s,1));',
      'font-size:calc(12.5px * var(--dsh-vn-s,1))}',
      '.dsh-breeze-vn-btn.is-on{opacity:1;background:rgba(90,169,255,.18);',
      'box-shadow:inset 0 0 0 1px rgba(90,169,255,.45)}',
      '.dsh-breeze-vn-tip{font-size:calc(12px * var(--dsh-vn-s,1));line-height:1.5;opacity:.72;',
      'padding:0 calc(2px * var(--dsh-vn-s,1))}',
      // 配音状态条：只在「这台机器现在根本出不了声」时挂出来，正常时不占位置
      '.dsh-breeze-vn-mute{display:flex;align-items:center;',
      'gap:calc(6px * var(--dsh-vn-s,1));font-size:calc(12.5px * var(--dsh-vn-s,1));line-height:1.6;',
      'padding:calc(6px * var(--dsh-vn-s,1)) calc(10px * var(--dsh-vn-s,1));',
      'border-radius:calc(8px * var(--dsh-vn-s,1));',
      'margin:calc(6px * var(--dsh-vn-s,1)) 0 calc(2px * var(--dsh-vn-s,1));',
      'background:rgba(251,191,36,.13);color:#e0a92e;border:1px solid rgba(251,191,36,.3)}',
      // 总开关关着的那一种点得动：直接跳去配音控制台
      '.dsh-breeze-vn-mute.is-link{cursor:pointer}',
      '.dsh-breeze-vn-mute.is-link:hover{background:rgba(251,191,36,.2)}',
      '.dsh-breeze-vn-count{font-size:calc(12.5px * var(--dsh-vn-s,1));opacity:.62;',
      'min-width:calc(62px * var(--dsh-vn-s,1));display:inline-flex;align-items:center;justify-content:center;',
      'font-variant-numeric:tabular-nums;letter-spacing:.04em}',
      // 页码可以直接输入跳转：点数字进编辑态，省得为了看第 45 拍一路点「›」。
      // 只在「这一层正文里的工具条」上有；全屏阅读器那边有自己的翻页。
      '.dsh-breeze-vn-count.is-editing{opacity:1}',
      '.dsh-breeze-vn-jump{font:inherit;color:inherit;background:none;border:0;padding:0;',
      'cursor:text;text-decoration:underline dotted;text-underline-offset:calc(3px * var(--dsh-vn-s,1))}',
      '.dsh-breeze-vn-jump:hover{opacity:.72}',
      '.dsh-breeze-vn-jump-input{width:calc(34px * var(--dsh-vn-s,1));font:inherit;color:inherit;',
      'background:rgba(127,127,127,.16);border:1px solid rgba(127,127,127,.45);',
      'border-radius:calc(4px * var(--dsh-vn-s,1));text-align:center;padding:0 calc(2px * var(--dsh-vn-s,1));',
      'outline:none;font-variant-numeric:tabular-nums}',
      '.dsh-breeze-vn-jump-input:focus{border-color:rgba(90,169,255,.75)}',
      // ---- 选项（2.40.0 重做：字幕式排布 + 大圆角 + 青瓷色）----
      //
      // ① 位置：**不再挤在对话框上沿**。以前是 `bottom:30%+14px` 往上堆，三条挤成一坨，
      //    上面留出半屏空白看着很空。现在改成「从画面上沿 14% 一直铺到对话框上方」的
      //    一整条竖直区域，按钮在里面 `space-evenly` 等距散开 —— 像文字冒险的选择肢，
      //    也把上半屏那片空背景填掉。
      // ② 外形：字幕式的轻（不画重边框）+ 大圆角（999px，取 C 那版的弧度）。
      // ③ 配色：青瓷。冷色在深色场景里不刺眼，跟暖色灯光也不打架。
      // ④ z-index 必须**低于** `.dsh-breeze-hud` 的 9：hud 是一个层叠上下文，
      //    NPC 小卡和模块弹层（`.dsh-breeze-pop`）都住在里面，子元素再高也出不来。
      //    写 10 的话点开 NPC 介绍，卡片下半截会被选项压住，看着像没打开。
      //    8 仍然高于对话框（3）、CG 层（6）和楼层标签（8，DOM 在选项之前）。
      '.dsh-breeze-vn-options{position:absolute;left:50%;transform:translateX(-50%);',
      'top:14%;bottom:calc(30% + 16px);width:60%;',
      'max-width:calc(900px * var(--dsh-vn-s,1));min-width:calc(300px * var(--dsh-vn-s,1));',
      'box-sizing:border-box;z-index:8;display:flex;flex-direction:column;justify-content:flex-end;',
      'padding:0}',
      // 只让按钮参与等距分布：下面「已选择 / 提示」那两行留在最底，不跟着散开
      '.dsh-breeze-vn-optlist{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;',
      'justify-content:space-evenly;overflow:auto;scrollbar-width:thin;',
      'padding:calc(2px * var(--dsh-vn-s,1)) 0}',
      '.dsh-breeze-vn-opt{appearance:none;flex:0 0 auto;display:flex;align-items:center;',
      'gap:calc(12px * var(--dsh-vn-s,1));width:100%;text-align:left;font-family:inherit;',
      'font-size:calc(14px * var(--dsh-vn-s,1));line-height:1.5;cursor:pointer;',
      'padding:calc(10px * var(--dsh-vn-s,1)) calc(20px * var(--dsh-vn-s,1));',
      'border-radius:999px;border:1px solid rgba(126,208,192,.16);',
      'color:#e8f5f2;background:rgba(9,21,20,.46);',
      'transition:background .13s ease,border-color .13s ease,transform .13s ease}',
      '.dsh-breeze-vn-opt:hover{border-color:rgba(150,235,218,.66);',
      'background:rgba(23,51,47,.86);transform:translateX(4px)}',
      '.dsh-breeze-vn-opt:active{transform:translateX(2px)}',
      // 旧楼层 / 正在生成 / 已经选过：按钮还在（能看见当时有什么选项），但点不动
      '.dsh-breeze-vn-opt:disabled{opacity:.46;cursor:default;transform:none}',
      '.dsh-breeze-vn-options.is-readonly .dsh-breeze-vn-opt:hover{transform:none;',
      'background:rgba(9,21,20,.46);border-color:rgba(126,208,192,.16)}',
      '.dsh-breeze-vn-opt-mark{flex:none;font-size:calc(11.5px * var(--dsh-vn-s,1));',
      'color:rgba(143,220,203,.72);letter-spacing:.08em;',
      'min-width:calc(14px * var(--dsh-vn-s,1));font-variant-numeric:tabular-nums}',
      '.dsh-breeze-vn-opt:hover .dsh-breeze-vn-opt-mark{color:#a8f0e0}',
      '.dsh-breeze-vn-opt-text{flex:1 1 auto;word-break:break-word}',
      // 长选项（2.55.5）：一行放不下时圆角胶囊会把两端撑成弧，正文反而窄。
      // 这类按钮改成小圆角、上下留一点、序号跟首行对齐，多行读起来是「一段」而不是「一颗胶囊」。
      '.dsh-breeze-vn-opt.is-long{border-radius:calc(14px * var(--dsh-vn-s,1));align-items:flex-start;',
      'padding-top:calc(9px * var(--dsh-vn-s,1));padding-bottom:calc(9px * var(--dsh-vn-s,1))}',
      '.dsh-breeze-vn-opt.is-long .dsh-breeze-vn-opt-mark{margin-top:calc(3px * var(--dsh-vn-s,1))}',
      '.dsh-breeze-vn-opt.is-picked{border-color:rgba(120,220,180,.62);color:#d6f2e6;',
      'background:rgba(18,44,38,.88)}',
      '.dsh-breeze-vn-opt-note{font-size:calc(11px * var(--dsh-vn-s,1));line-height:1.5;',
      'text-align:right;padding:calc(3px * var(--dsh-vn-s,1)) calc(6px * var(--dsh-vn-s,1));opacity:.7}',
      '.dsh-breeze-vn-opt-note.is-warn{color:#f0b357;opacity:1}',
      // 提示「这一层正文被卡里的正则换成了网页」：不挡按钮，跟在一列按钮下面
      '.dsh-breeze-vn-opt-hint{font-size:calc(11px * var(--dsh-vn-s,1));line-height:1.55;',
      'padding:calc(5px * var(--dsh-vn-s,1)) calc(9px * var(--dsh-vn-s,1));border-radius:calc(7px * var(--dsh-vn-s,1));',
      'background:rgba(251,191,36,.13);color:#e0a92e;border:1px solid rgba(251,191,36,.28)}',
      '.dsh-breeze-vn-warm{font-size:calc(11px * var(--dsh-vn-s,1));line-height:1.5;',
      'padding:calc(3px * var(--dsh-vn-s,1)) calc(9px * var(--dsh-vn-s,1));border-radius:999px;',
      'background:rgba(90,169,255,.14);color:#6ba6f5;font-variant-numeric:tabular-nums;',
      'white-space:nowrap}',
      '.dsh-breeze-vn-warm.is-warn{background:rgba(251,191,36,.14);color:#d9a01f}',
      '.dsh-breeze-vn-warm.is-done{background:rgba(74,222,128,.14);color:#3aa864}',
      // ---- 天气特效（纯 CSS，不加图片）----
      // z-index 只高过背景：天气是「空气」，得在人物和对话框下面，不然会把人糊成一片
      '.dsh-breeze-fx{position:absolute;inset:0;z-index:1;pointer-events:none;overflow:hidden}',
      '.dsh-breeze-fx-rain::before,.dsh-breeze-fx-rain-heavy::before,.dsh-breeze-fx-storm::before{',
      'content:"";position:absolute;inset:-25% -15%;animation:dshBreezeRain .6s linear infinite}',
      '.dsh-breeze-fx-rain::before{background-image:repeating-linear-gradient(102deg,',
      'rgba(198,222,255,.34) 0 1px,transparent 1px 8px)}',
      '.dsh-breeze-fx-rain-heavy::before{background-image:repeating-linear-gradient(102deg,',
      'rgba(198,222,255,.46) 0 1px,transparent 1px 5px);animation-duration:.36s}',
      '.dsh-breeze-fx-storm::before{background-image:repeating-linear-gradient(102deg,',
      'rgba(198,222,255,.44) 0 1px,transparent 1px 5px);animation-duration:.36s}',
      '.dsh-breeze-fx-storm::after{content:"";position:absolute;inset:0;background:#e8f0ff;opacity:0;',
      'animation:dshBreezeFlash 8s steps(1,end) infinite}',
      '.dsh-breeze-fx-snow::before{content:"";position:absolute;inset:-30%;',
      'background-image:radial-gradient(circle,rgba(255,255,255,.9) 0 1.3px,transparent 1.6px),',
      'radial-gradient(circle,rgba(255,255,255,.6) 0 1px,transparent 1.3px);',
      'background-size:46px 46px,31px 31px;background-position:0 0,14px 20px;',
      'animation:dshBreezeSnow 7s linear infinite}',
      '.dsh-breeze-fx-fog::before{content:"";position:absolute;inset:-10%;',
      // 雾淡一点（.5 → .32）：原来那层雾把整幅画面洗白，右侧按钮隔着它读不清，
      // 看着像「按钮被雾挡住了」。雾是氛围，不该盖住界面。
      'background:radial-gradient(ellipse at 28% 62%,rgba(228,236,248,.32),transparent 62%),',
      'radial-gradient(ellipse at 72% 38%,rgba(228,236,248,.26),transparent 58%);',
      'animation:dshBreezeFog 16s ease-in-out infinite alternate}',
      '@keyframes dshBreezeRain{from{transform:translate3d(0,-12%,0)}to{transform:translate3d(-7%,12%,0)}}',
      '@keyframes dshBreezeSnow{from{transform:translate3d(0,-14%,0)}to{transform:translate3d(4%,14%,0)}}',
      '@keyframes dshBreezeFog{from{transform:translate3d(-3%,0,0) scale(1.04)}to{transform:translate3d(3%,1%,0) scale(1.1)}}',
      '@keyframes dshBreezeFlash{0%,90%{opacity:0}91%{opacity:.24}92%{opacity:0}94%{opacity:.15}95%,100%{opacity:0}}',
      '@media (prefers-reduced-motion:reduce){.dsh-breeze-fx::before,.dsh-breeze-fx::after{animation:none!important}}',
      // 声音设计那块：宿主皮肤会用 inset 阴影或伪元素把底面刷白，背景色单独压不管用，
      // 所以阴影、伪元素一起掐掉。类名带 !important，配合行内 !important 兜底。
      '.dsh-breeze-darkform,.dsh-breeze-darkform *{box-shadow:none!important;text-shadow:none!important;filter:none!important}',
      '.dsh-breeze-darkform{background:#151b24!important;background-image:none!important;',
      'border:1px solid rgba(255,255,255,.14)!important;border-radius:10px!important;',
      'color:#dfe4ec!important;color-scheme:dark!important}',
      '.dsh-breeze-darkform::before,.dsh-breeze-darkform::after{content:none!important;display:none!important;',
      'background:none!important;box-shadow:none!important}',
      '.dsh-breeze-darkform input,.dsh-breeze-darkform textarea,.dsh-breeze-darkform select{',
      'background:#0f131a!important;color:#dfe4ec!important;box-shadow:none!important}',

      // ---------- 剧情插图（CG）----------
      // 这一段必须排在上面那些媒体查询**之后**：`is-over-cg` 要压过窄屏那套
      // `top:70%` 的对话框规则，靠的就是「同特异性、后写者赢」。
      // 一张单图 CG「像贴纸」，根子在两处：图两边露出背景、四周堆着角标。
      // 现在的规矩是「图独立成画面，别的东西不跟它抢」——
      //   ① 底铺同图的虚化延展，contain 留出的空白被它自己吃掉，边界看不见；
      //   ② 图从黑里浮出、微微回缩落定，再 9 秒极慢缓推（静止的图就是幻灯片）；
      //   ③ 角标只常驻一个计数，其余挂在 hover 上；
      //   ④ 点一下先淡出，再回场景。
      //
      // 为什么不用 cover 铺满：舞台比 16:9 的图扁得多，cover 能填满，但会把每格
      // 上下的三成裁掉 —— 多格漫画页一裁就残。宁可让主图完整、空白交给虚化底。
      '.dsh-vn-cg-layer{position:absolute;inset:0;z-index:6;cursor:pointer;',
      'background:#04070c;overflow:hidden;transition:opacity .2s ease}',
      '.dsh-vn-cg-layer.is-leaving{opacity:0}',
      '.dsh-vn-cg-blur{position:absolute;inset:0;width:100%;height:100%;',
      'object-fit:cover;transform:scale(1.14);filter:blur(26px) brightness(.38) saturate(.85);',
      'pointer-events:none;user-select:none}',
      // 落定：1.045 → 1.0。这一下是「图有了重量」的关键，纯淡入没有这个手感。
      '.dsh-vn-cg-frame{position:absolute;inset:0;display:flex;align-items:center;',
      'justify-content:center;animation:dshVnCgSettle .52s cubic-bezier(.22,.61,.36,1) both}',
      '@keyframes dshVnCgSettle{from{opacity:0;transform:scale(1.045)}to{opacity:1;transform:scale(1)}}',
      '.dsh-vn-cg-img{width:100%;height:100%;object-fit:contain;display:block;',
      // 投影用 filter 而不是 boxShadow：drop-shadow 只沿不透明像素画，等于沿图轮廓
      'filter:drop-shadow(0 18px 42px rgba(0,0,0,.62));user-select:none;',
      'animation:dshVnCgPush 9s ease-out .52s both}',
      '@keyframes dshVnCgPush{from{transform:scale(1)}to{transform:scale(1.05)}}',
      // 压暗那一拍：先黑，再让图从黑里浮出来。直接从背景淡入一张图就是贴纸。
      '.dsh-vn-cg-veil{position:absolute;inset:0;z-index:3;background:#04070c;',
      'pointer-events:none;animation:dshVnCgVeil .7s ease both}',
      '@keyframes dshVnCgVeil{0%{opacity:1}58%{opacity:.88}100%{opacity:0}}',
      '@media (prefers-reduced-motion:reduce){',
      '.dsh-vn-cg-frame,.dsh-vn-cg-img,.dsh-vn-cg-hint{animation:none}',
      '.dsh-vn-cg-veil{display:none}',
      '}',
      // 角标收进右上角，鼠标移上去才浮出来。图上一排小方块 = 「很吵」的来源。
      '.dsh-vn-cg-tools{position:absolute;top:8px;right:8px;z-index:4;display:flex;',
      'align-items:center;gap:6px;opacity:0;transition:opacity .18s ease}',
      '.dsh-vn-cg-layer:hover .dsh-vn-cg-tools,.dsh-vn-cg-layer:focus-within .dsh-vn-cg-tools{opacity:1}',
      // 触屏没有 hover，藏起来就等于没有 —— 这一档让它常显
      '@media (hover:none){.dsh-vn-cg-tools{opacity:1}}',
      '.dsh-vn-cg-tool{padding:3px 8px;border-radius:7px;background:rgba(12,16,22,.72);',
      'color:#dfe4ec;border:1px solid rgba(255,255,255,.22);font-size:11px;font-family:inherit;',
      'cursor:pointer;line-height:16px}',
      '.dsh-vn-cg-tool:hover{background:rgba(255,255,255,.22)}',
      '.dsh-vn-cg-tool.is-done{color:#8fd694;border-color:rgba(143,214,148,.4)}',
      '.dsh-vn-cg-tool.is-edge{background:transparent;border-color:rgba(143,214,148,.4);',
      'color:#8fd694;cursor:default}',
      // 说明文字：纯字，不加胶囊底
      '.dsh-vn-cg-cap{position:absolute;left:50%;top:9px;transform:translateX(-50%);z-index:4;',
      'max-width:64%;font-size:11.5px;color:rgba(255,255,255,.82);pointer-events:none;',
      'text-shadow:0 1px 4px rgba(0,0,0,.9);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      // 连拍计数：这一拍有几张、现在是第几张
      '.dsh-vn-cg-count{position:absolute;right:8px;bottom:8px;z-index:4;display:flex;',
      'align-items:center;gap:2px;padding:2px 4px;border-radius:999px;',
      'background:rgba(10,14,20,.62);border:1px solid rgba(255,255,255,.18);',
      'color:#e8eef7;font-size:11.5px;font-variant-numeric:tabular-nums;',
      'backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px)}',
      '.dsh-vn-cg-at{padding:0 2px;line-height:18px}',
      '.dsh-vn-cg-nav{width:20px;height:20px;padding:0;display:flex;align-items:center;',
      'justify-content:center;border:0;border-radius:50%;background:rgba(255,255,255,.1);',
      'color:#e8eef7;font-size:13px;line-height:1;cursor:pointer;font-family:inherit}',
      '.dsh-vn-cg-nav:hover{background:rgba(255,255,255,.24)}',
      // 「点击继续」只在图刚出来时亮三秒半，之后自己散掉，不常年挂在那儿
      '.dsh-vn-cg-hint{position:absolute;left:50%;bottom:6px;transform:translateX(-50%);z-index:4;',
      'font-size:11px;color:rgba(255,255,255,.66);pointer-events:none;',
      'text-shadow:0 1px 3px rgba(0,0,0,.9);animation:dshVnCgHint 3.6s ease both}',
      '@keyframes dshVnCgHint{0%{opacity:0}12%{opacity:.8}68%{opacity:.8}100%{opacity:0}}',
      // 整屏看大图
      '.dsh-vn-cg-viewer{position:absolute;inset:0;z-index:16;background:rgba(4,6,10,.95);',
      'display:flex;align-items:center;justify-content:center;cursor:zoom-out;',
      'animation:dshVnCgIn .16s ease both}',
      '.dsh-vn-cg-viewer img{max-width:98%;max-height:96%;object-fit:contain;display:block;',
      'filter:drop-shadow(0 10px 40px rgba(0,0,0,.6))}',
      '.dsh-vn-cg-viewer-cap{position:absolute;left:0;right:0;bottom:8px;text-align:center;',
      'font-size:12px;color:rgba(255,255,255,.7);pointer-events:none}',
      // 有 CG 时对话框改成「字幕条」：贴底、通宽、渐变底，不再是一块浮在画面中间的
      // 毛玻璃板 —— 那块板以前正好压住图的下半截，图又被挤小，两件事叠在一起就是
      // 「这页很难看」。名字牌照旧浮在条的上边缘。
      '.dsh-breeze-textbox.is-over-cg{top:auto;bottom:0;left:50%;right:auto;',
      'transform:translateX(-50%);width:min(94%,calc(1080px * var(--dsh-vn-s,1)));',
      'max-width:none;min-width:0;border:0;border-radius:0;box-shadow:none;',
      'padding:calc(30px * var(--dsh-vn-s,1)) calc(26px * var(--dsh-vn-s,1)) calc(13px * var(--dsh-vn-s,1));',
      'background:linear-gradient(180deg,rgba(4,6,10,0) 0%,rgba(4,6,10,.66) 40%,rgba(4,6,10,.9) 100%);',
      'backdrop-filter:none;-webkit-backdrop-filter:none}',
      // 字幕条自己不再叠一层底部渐变（那层是给毛玻璃板收边的）
      '.dsh-breeze-textbox.is-over-cg::after{display:none}',
      '@media (max-width:520px){',
      '.dsh-breeze-textbox.is-over-cg{left:0;right:0;transform:none;width:auto;bottom:0;',
      'padding:24px 14px 10px}',
      '}',
    ].join('')

    function installStyle() {
      try {
        if (typeof document === 'undefined') return
        const existing = document.getElementById(STYLE_ID)
        if (existing) {
          // 样式改过就原地更新：不然热重载后页面里还是旧规则
          if (existing.textContent !== STYLE_TEXT) existing.textContent = STYLE_TEXT
          return
        }
        const el = document.createElement('style')
        el.id = STYLE_ID
        el.textContent = STYLE_TEXT
        document.head.appendChild(el)
      } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:9687）：', __err) }
    }

    function castHue(name) {
      let hash = 0
      for (const char of String(name || '')) hash = (hash * 31 + char.codePointAt(0)) >>> 0
      return hash % 360
    }

    // ---------- 别名表：同一个人的不同写法 ----------
    //
    // 「小艾」对「小艾·示例」靠间隔号就能自动认；换语言（Amy）、缩写（小艾·V）、
    // 昵称（小雨）猜不出来，只能让用户在面板「人物」页里手填。
    // 表由 /scene 一起下发（跟这一层的变量同一次往返，不会对不上号），
    // 面板改完也顺手写进这里，正文下一帧就用新的。
    const ALIAS_BY_GAME = new Map()

    function aliasesFor(gameId) {
      const value = ALIAS_BY_GAME.get(String(gameId || ''))
      return value && typeof value === 'object' ? value : {}
    }

    function rememberAliases(gameId, table) {
      const key = String(gameId || '')
      if (!key || !table || typeof table !== 'object') return
      ALIAS_BY_GAME.set(key, table)
    }

    /** 名字属于谁？手填的表最硬，其次「·姓氏之前那截」。 */
    function aliasTargetOf(table, name) {
      const want = String(name || '').trim().toLowerCase()
      if (!want || !table || typeof table !== 'object') return ''
      for (const canonical of Object.keys(table)) {
        const list = Array.isArray(table[canonical]) ? table[canonical] : []
        for (const alias of list) {
          if (String(alias || '').trim().toLowerCase() === want) return String(canonical).trim()
        }
      }
      return ''
    }

    // 正文里常写简称（林小雨），立绘/变量里是带姓的全名（林小雨）
    function aliasOf(name) {
      const value = String(name || '').trim()
      if (!value) return ''
      const cut = value.split('·')[0].trim()
      return cut && cut !== value && cut.length >= 2 ? cut : ''
    }

    /**
     * 「旁白」不是人。
     *
     * 配音那边把叙述、系统提示一律标成「旁白」，它有一个音色但没有实体：
     * 不站台、没有立绘、不参与「多站一个人」的合并。以前它会被当作一个角色
     * 占掉一格立绘位，说话时还会有人物配色 —— 舞台上凭空多一个人。
     */
    const GHOST_WORDS = [
      '旁白', '旁白君', '旁白声', '画外音', '叙述', '叙述者', '解说', '解说员', '心声', '内心独白',
      '系统', '系统提示', '系统消息', '未知', '不详', '无', '某人', '众', '众人',
      'narrator', 'narration', 'narrating', 'system', 'sys', 'none', 'unknown', 'n/a', 'na', 'null', 'voiceover',
    ]
    function isGhostName(name) {
      const value = String(name || '').trim().toLowerCase()
      if (!value) return false
      if (GHOST_WORDS.indexOf(value) >= 0) return true
      const bare = value.replace(/[（(【\[].*?[)）】\]]/g, '').replace(/[：:·\s]+$/g, '').trim()
      return Boolean(bare) && GHOST_WORDS.indexOf(bare) >= 0
    }

    /**
     * 「你 / 我 / 玩家 / 主角」这类不是某个具体的 NPC，是叙述视角。
     * 和 `aliases.mjs` 里那份同一个词表，只是前端这边不 import（client.js 是独立 bundle）。
     */
    const PLAYER_WORDS = [
      '你', '您', '我', '玩家', '主角', '主人公', '本人', '自己',
      'player', 'you', 'me', 'protagonist', 'hero', 'mc',
    ]
    function isPlayerWord(name) {
      const value = String(name || '').trim().toLowerCase()
      return Boolean(value) && PLAYER_WORDS.indexOf(value) >= 0
    }

    /** 把任意写法对齐到 pool 里的正式名；对不上就原样返回 */
    function canonicalName(pool, name, table) {
      const target = String(name || '').trim()
      if (!target) return ''
      const names = Array.isArray(pool) ? pool : []
      if (names.indexOf(target) >= 0) return target
      // 手填的别名表：用户说过「这两个是一个人」，就不用再猜了
      const manual = aliasTargetOf(table, target)
      if (manual) {
        const hit = names.find(entry => String(entry).toLowerCase() === manual.toLowerCase())
        return hit || manual
      }
      // 简称对全名最准，先扫一遍
      for (const entry of names) {
        if (entry && aliasOf(entry) === target) return entry
      }
      let best = ''
      for (const entry of names) {
        if (!entry) continue
        if (entry.startsWith(target) || target.startsWith(entry)) {
          if (entry.length > best.length) best = entry
        }
      }
      return best || target
    }

    // ---------- 合并说话人：「小刚和小红」不是一个人（2.56.8） ----------
    //
    // 模型遇到「异口同声」会把两个人标成一个组合名（「小刚和小红」「小强和小红」）。
    // 这不是新角色：直接当名字用会在「在场」名单多出一格、台上多站一个空位
    // （那张脸还是按名字哈希抽的路人图），用户看到的就是「把两个人当成一个组合的人」。
    // 拆开不算「猜」——名字是模型自己写在这格里的，我们只照着切成原来的两个人；
    // 只有**每一段都认得出是谁**（名字池里、或这一层别处当过说话人）才拆，
    // 认不出就不动（宁可原样保留，也不把一个人的名字掰开）。
    // ⚠️ 这段和 stage.mjs 里的同名段落逐字一致，改一边必须改另一边。
    const SPEAKER_JOIN = /[\s和与及跟、,，/&]/

    function speakerKnownOf(list, names) {
      const set = new Set()
      const add = (name) => {
        const value = String(name || '').trim().toLowerCase()
        if (!value) return
        set.add(value)
        const base = aliasOf(name)
        if (base) set.add(base.toLowerCase())
      }
      for (const name of (Array.isArray(names) ? names : [])) add(name)
      for (const item of (Array.isArray(list) ? list : [])) {
        if (!item || item.kind !== 'line') continue
        const who = String(item.speaker || '').trim()
        if (!who || isGhostName(who) || isPlayerWord(who) || SPEAKER_JOIN.test(who)) continue
        add(who)
      }
      return set
    }

    function splitSpeaker(raw, known) {
      const value = String(raw || '').trim()
      if (!value) return []
      const low = value.toLowerCase()
      if (known.has(low)) return [value]
      const out = []
      let at = 0
      while (at < low.length) {
        if (out.length) {
          const sep = low.slice(at).match(/^[\s和与及跟、,，/&]+/)
          if (!sep) return [value]
          at += sep[0].length
          if (at >= low.length) return [value]
        }
        let hit = ''
        for (const name of known) {
          if (name.length <= hit.length) continue
          if (low.startsWith(name, at)) hit = name
        }
        if (!hit) return [value]
        out.push(value.slice(at, at + hit.length))
        at += hit.length
      }
      return out.length >= 2 ? out : [value]
    }

    /**
     * 同一个角色被存成两个名字时（「小艾」和「小艾·示例」），只留一个。
     *
     * 素材库里既有 小艾·示例.webp，又有手工存成 小艾_angry.png 的一张，
     * 两个名字就成了两个「角色」。正文写一句「小艾」，两个槽同时点亮 ——
     * 舞台上凭空多站一个人，还都挂在同一个人名下。
     * 这里在进画面之前先合并：短名只要被更长的名字当成简称，就让位给长的；
     * 手填过别名的，按表合并（`Amy` 这种猜不出来的靠的就是它）。
     *
     * 只往「池里真的有的名字」上收：表里写着 `小艾 → 小艾·示例` 但这局的立绘
     * 只有 `小艾` 一张时，仍然叫「小艾」，不然取不到图、台上空一个人。
     */
    function collapseAliases(names, table) {
      const list = []
      for (const name of (Array.isArray(names) ? names : [])) {
        const value = String(name || '').trim()
        // 旁白 / 系统提示不是人：留在池里会占掉一格立绘位，也可能被当说话人配对上的
        if (!value || isGhostName(value)) continue
        if (!list.some(item => item.toLowerCase() === value.toLowerCase())) list.push(value)
      }
      if (list.length < 2) return list
      const taken = new Map(list.map(item => [item.toLowerCase(), item]))

      const slotOf = (name) => {
        const manual = aliasTargetOf(table, name)
        if (manual && taken.has(manual.toLowerCase())) return taken.get(manual.toLowerCase())
        // 有更长的名字把它当简称用 → 并到那个名字上
        const longer = list.find(other => other.length > name.length
          && aliasOf(other).toLowerCase() === name.toLowerCase())
        return longer || name
      }

      const out = []
      const seen = new Set()
      for (const name of list) {
        const slot = slotOf(name)
        const lower = slot.toLowerCase()
        if (seen.has(lower)) continue
        seen.add(lower)
        out.push(slot)
      }
      return out
    }

    /**
     * 立绘表的同一套合并：短名那几条表情图并进全名的槽里。
     * 这样「小艾_angry.png」仍然会在她生气时用上，只是不会再单独算一个人。
     * 全名自己有的表情优先，短名只补缺的那几种。
     *
     * `protect` = 绑定的槽名（小写）：这些槽**不参与重定向**。
     * 为什么必须有：主角常叫「阿明」，卡里的全名是「阿明·示例」；绑好一张脸以后，
     * 「·」规则会把「阿明」的槽并进「阿明·示例」，绑来的图当场丢 ——
     * 表现就是「明明绑好了，舞台上还是名字首字」。用户显式选的脸，不能被自动规则改写。
     */
    function mergeFigureSlots(figures, table, protect) {
      const source = figures && typeof figures === 'object' ? figures : {}
      const keys = Object.keys(source)
      const guarded = new Set()
      for (const name of (protect instanceof Set ? protect : [])) guarded.add(String(name).toLowerCase())
      // 每个键先算「该归到谁」：手填的别名优先，其次「·」规则。
      // 先算完再合，是因为别名可能比正式名长（Amy → 小艾），
      // 边遍历边合会在正式名还没建槽的时候把表情丢掉。
      const redirect = new Map()
      for (const key of keys) {
        // 万一有人把旁白图存成 `旁白.png`，它也不该占一个角色槽
        if (isGhostName(key)) continue
        // 绑定的槽：脸是用户点选的，不跟着别名走
        if (guarded.has(key.toLowerCase())) continue
        const manual = aliasTargetOf(table, key)
        if (manual && manual.toLowerCase() !== key.toLowerCase()) {
          const hit = keys.find(other => other.toLowerCase() === manual.toLowerCase())
          if (hit) { redirect.set(key, hit); continue }
        }
        // 「小艾」并进「小艾·示例」：有更长的名字把它当简称用
        const longer = keys.find(other => other.length > key.length
          && aliasOf(other).toLowerCase() === key.toLowerCase())
        if (longer) redirect.set(key, longer)
      }
      const out = {}
      // 正式名先建槽，别名随后补缺 —— 谁先谁后由「有没有人指向它」决定
      const order = keys.slice().sort((a, b) => {
        const ra = redirect.has(a) ? 1 : 0
        const rb = redirect.has(b) ? 1 : 0
        if (ra !== rb) return ra - rb
        return b.length - a.length || a.localeCompare(b, 'zh-Hans-CN')
      })
      for (const key of order) {
        if (isGhostName(key)) continue
        const slot = source[key] && typeof source[key] === 'object' ? source[key] : {}
        const target = redirect.get(key)
        if (target && out[target]) {
          for (const mood of Object.keys(slot)) {
            if (!out[target][mood]) out[target][mood] = slot[mood]
          }
          continue
        }
        out[key] = { ...slot }
      }
      return out
    }

    // 性别表：/scene 要走一次宿主往返，缓存下来下一帧就能直接上色
    const GENDER_KEY = 'dsh-breeze-genders'
    let GENDER_CACHE = null
    function genderTable() {
      if (GENDER_CACHE) return GENDER_CACHE
      try {
        const raw = window.localStorage.getItem(GENDER_KEY)
        GENDER_CACHE = raw ? JSON.parse(raw) || {} : {}
      } catch (error) {
        void error
        GENDER_CACHE = {}
      }
      return GENDER_CACHE
    }

    function rememberGenders(map) {
      if (!map || typeof map !== 'object') return
      const merged = { ...genderTable() }
      let changed = false
      Object.keys(map).forEach((key) => {
        const value = String(map[key] || '').trim()
        if (!key || !value || merged[key] === value) return
        merged[key] = value
        changed = true
      })
      if (!changed) return
      GENDER_CACHE = merged
      try { window.localStorage.setItem(GENDER_KEY, JSON.stringify(merged)) } catch (error) { void error }
    }

    // 主角名字同理，第一次问过就记住，下次渲染立刻能判定「你」。
    //
    // ⚠️ 必须**按局分开存**。以前是一个全局键 `dsh-breeze-player`：玩过 A 卡（主角叫阿明），
    // 切回 B 卡（主角叫阿强）时，这一局的主人没读出名字（变量还没结算 / 卡里没登记），
    // 就会拿 A 卡记下的名字去顶 —— 整层「你」被标成阿明，「在场」里多出一个根本不在场的人，
    // 生图照着名单去找这个人的外貌。11-20 实测第 31/32 层就是这样被写错的。
    // 宁可这一层暂时没有主角名，也不能用别的局的名字。
    const PLAYER_KEY = 'dsh-breeze-player'
    let PLAYER_CACHE = null
    const playerKeyOf = gameId => PLAYER_KEY + ':' + String(gameId || '')
    function rememberedPlayer(gameId) {
      const gid = String(gameId || '')
      if (!gid) return ''
      if (PLAYER_CACHE && PLAYER_CACHE.gameId === gid) return PLAYER_CACHE.name
      let name = ''
      try { name = window.localStorage.getItem(playerKeyOf(gid)) || '' } catch { name = '' }
      PLAYER_CACHE = { gameId: gid, name }
      return name
    }

    function rememberPlayer(gameId, name) {
      const gid = String(gameId || '')
      const value = String(name || '').trim()
      if (!gid || !value) return
      if (rememberedPlayer(gid) === value) return
      PLAYER_CACHE = { gameId: gid, name: value }
      try { window.localStorage.setItem(playerKeyOf(gid), value) } catch (error) { void error }
    }

    // 说话人配色：女孩粉红、男人蓝色，性别认不出就用主题色。
    // 变量里没这个人时按称呼猜（2.10.5），跟取图用同一套词表 —— 脸是女脸、名字却是默认色会很怪。
    function speakerColor(genders, name) {
      const target = String(name || '').trim()
      if (!target) return ''
      const live = genders && typeof genders === 'object' ? genders : {}
      const cache = genderTable()
      const value = String(
        live[target]
        || cache[target]
        || live[canonicalName(Object.keys(live), target)]
        || cache[canonicalName(Object.keys(cache), target)]
        || '',
      ).trim() || nameGenderHint(target)
      if (/^(女|女性|female|f|♀)$/i.test(value)) return '#ff7fb6'
      if (/^(男|男性|male|m|♂)$/i.test(value)) return '#5aa9ff'
      return ''
    }

    function castFind(cast, name) {
      const target = String(name || '').trim()
      if (!target || !Array.isArray(cast)) return null
      for (const character of cast) {
        if (!character) continue
        if (character.name === target) return character
        if (Array.isArray(character.aliases) && character.aliases.includes(target)) return character
      }
      return null
    }

    /**
     * 立绘优先，其次表情头像，再次单张头像，最后人物卡封面（只有主角会用到）。
     *
     * 2.18.0 修的「一个字」：
     * 旧版 `onError` 一响就把图撤掉、换成一个名字首字的圆圈，而且**不再试**。
     * 宿主素材服务刚起来的那一下、或者一张刚传完还没落盘的图，第一次会 404：
     * 于是这一格就永久停在圆圈，只有切走再切回来（组件重建）才恢复 —— 正是「切换一下才变回立绘」。
     * 现在三条：
     *   ① 取不到就退避重试（带 ?r=n 绕开缓存），试满 4 次才认输画圆圈；
     *   ② 情绪换了文件时，先把上一张真画出来的留在台上，新图加载完再淡入盖上去；
     *   ③ 真的没有图（没给这个角色放立绘）才画圆圈。
     */
    const FIGURE_TRIES = 4
    const FIGURE_BACKOFF = [120, 320, 800, 1600]

    function figureSrc(url, tryNo) {
      const value = String(url || '')
      if (!value || !tryNo) return value
      return value + (value.indexOf('?') >= 0 ? '&' : '?') + 'r=' + tryNo
    }

    /**
     * 量出「这张图在台上真正占据的那块矩形」—— 相对立绘盒子，单位 px。
     *
     * 为什么必须量、不能在 CSS 里算（2.47.2，用户连着两次反馈「错位」）：
     * 底图是 `height:100%;width:auto;max-width:100%;object-fit:contain;object-position:bottom`，
     * 它实际占的宽度是 `min(格子宽, 格子高 × 图片比例)`。这个「两者取小」CSS 的百分比
     * 表达不出来，前两版分别用 `width:100%` 和 `width:100% + aspect-ratio` 去近似，两次都偏：
     * 格子一扁（宽 > 高×比例），算出的盒子比格子还高，`bottom:0` 让它从顶上溢出，
     * 里面的图被放大 1.35 倍再上移 —— 就是「错位更明显了」那一次。
     *
     * 做法：拿底图的**布局盒子**（`offsetWidth/offsetHeight`，不含 transform），
     * 加上它在格子里的摆放规则（`left:50% + translateX(-50%)` 水平居中、`bottom:0` 贴底），
     * 按 contain 算出内容矩形。胸口层的盒子就设成这个矩形。
     *
     * 为什么坐标要相对**格子**而不是相对图片自己：底图是绝对定位、被 flex/transform 摆到中间，
     * 它自己的盒子左边并不等于格子的左边。只量图片自己会把整层横向推出去半个身位。
     *
     * 量不出来（还没加载、尺寸为 0）返回 null，调用方据此整层不显示。
     */
    function chestRectOf(el, host) {
      if (!el || !el.naturalWidth || !el.naturalHeight) return null
      const ratio = el.naturalWidth / el.naturalHeight
      // 明显不是立绘的（横条、坏图）不认
      if (!(ratio > 0.2 && ratio < 3)) return null
      const parentW = (host && host.clientWidth) || 0
      const parentH = (host && host.clientHeight) || 0
      if (!parentW || !parentH) return null
      // offsetWidth/offsetHeight 是布局尺寸：不受呼吸/微摆的 transform 影响，不会随动画抖
      const boxW = el.offsetWidth || el.clientWidth || 0
      const boxH = el.offsetHeight || el.clientHeight || 0
      if (!boxW || !boxH) return null
      // object-fit:contain → 等比缩到装得下；object-position:50% 100% → 水平居中、贴底
      const scale = Math.min(boxW / el.naturalWidth, boxH / el.naturalHeight)
      const width = el.naturalWidth * scale
      const height = el.naturalHeight * scale
      // 底图摆在格子里：left:50% 再 translateX(-50%) → 水平居中；bottom:0 → 贴底
      const left = (parentW - boxW) / 2 + (boxW - width) / 2
      const top = (parentH - boxH) + (boxH - height)
      return {
        left: Math.round(left),
        top: Math.round(top),
        width: Math.round(width),
        height: Math.round(height),
        // 2.53.0：位移贴图用的是「容器」的百分比（滤镜挂在容器的子层上），
        // 而标定点是「图」的百分比 —— 两个要换算，所以容器尺寸也得带着。
        hostW: Math.round(parentW),
        hostH: Math.round(parentH),
      }
    }

    /**
     * 渲染风暴探测器（2.49.1 首版，2.49.2 改成「只抓同步链」）。
     *
     * React 生产版抛 #185 的判定只有一处（`react-dom-client.production.js` 里
     * `commitRootImpl` 收尾那段）：**这一轮提交完，同一棵树还有活没干完**，就把
     * `nestedUpdateCount` 加 1；连续 50 次就抛。所以 #185 的本质不是「转得快」，
     * 而是「**一轮接一轮地提交，每次提交完都还剩活**」—— 打字机每 24ms 一次、
     * 自动播放每 320ms 一次，中间活都干完了，计数会归零，**根本不会触发**。
     *
     * 2.49.1 那版数的是「800 毫秒内渲染几次」，撞上正常打字（24ms 一次 × 台上几个人）
     * 就会误报 —— 用户 2026-11-25 那次 8 条记录全是这么来的，白追了一轮。
     *
     * 2.49.2 改成看**间隔**：只有两次渲染挨在 5 毫秒内（= 同一条同步链）才累加，
     * 到 26 次就报（React 的线是 50，留一半余量），并且把当时的调用栈一起带上。
     * 写盘推到下一个任务里做 —— **绝不在渲染期同步调宿主接口**，那本身就是在
     * 渲染期制造状态更新，正是 #185 的同款写法。
     */
    const STORM_TICK = new Map()
    function stormTick(component) {
      const now = Date.now()
      const row = STORM_TICK.get(component)
      const tight = Boolean(row) && now - row.at < 5
      const n = tight ? row.n + 1 : 1
      STORM_TICK.set(component, { n, at: now, told: tight && row.told })
      if (!tight || n < 26 || row.told) return
      STORM_TICK.set(component, { n, at: now, told: true })
      let stack = ''
      try { stack = String((new Error()).stack || '').split('\n').slice(2, 9).join('\n') } catch (error) { void error }
      try {
        console.warn('[dsh-tavern-visual-novel] 同步渲染链：' + component + ' 连着渲染了 ' + n + ' 次')
      } catch (error) { void error }
      try {
        if (host && typeof host.call === 'function') {
          // 推到下一个任务：渲染期不碰宿主接口
          setTimeout(() => {
            try {
              Promise.resolve(host.call('vn-debug', {
                storm: String(component),
                stormCount: n,
                stormStack: stack.slice(0, 900),
              })).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:10152）：', __err) })
            } catch (error) { void error }
          }, 0)
        }
      } catch (error) { void error }
    }

    /**
     * 崩溃兜底 + 现场记录（2.49.2）。
     *
     * 为什么要有这一层：宿主在 `features/plugin-extensions.js` 里给每个插件套了一个
     * ErrorBoundary，但它的 `componentDidCatch(error)` **只接错误、把 componentStack 丢了**，
     * 而 React 生产版抛 #185 时错误消息只有一句 minified 文本，**不说是哪个组件**。
     * 于是每次用户报「插件 dsh-tavern-visual-novel / Minified React error #185」，
     * 我们手上什么都没有，只能靠猜 —— 已经猜错两轮了。
     *
     * 这一层在宿主边界**里面**，会先接到同一个错误，把三样东西写进 data/vn-debug.json：
     *   · `crash`            哪个入口 + 错误消息
     *   · `crashStack`       error.stack（V8 的栈里带着 setState 的调用点）
     *   · `crashComponents`  React 给的组件栈（谁渲染的谁）
     * 渲染结果和宿主那边一致（返回 null），**不改变用户看到的东西**，纯取证。
     */
    let VnCrashBoundary = null
    function crashBoundary() {
      if (VnCrashBoundary) return VnCrashBoundary
      const Base = React && React.Component
      // 拿不到 Component（有些宿主只注入了 hooks）就干脆不包：宁可少一层取证，
      // 也不能因为兜底层本身报错把整个舞台带塌。
      if (typeof Base !== 'function') return null
      VnCrashBoundary = class VnCrashBoundary extends Base {
        constructor(props) { super(props); this.state = { failed: false } }
        static getDerivedStateFromError() { return { failed: true } }
        componentDidCatch(error, info) {
          try {
            const message = String((error && error.message) || error || '').slice(0, 300)
            const stack = String((error && error.stack) || '').slice(0, 1500)
            const comps = String((info && info.componentStack) || '').slice(0, 1500)
            try { console.error('[dsh-tavern-visual-novel] 组件崩了（' + this.props.owner + '）：', error) } catch (e) { void e }
            // 推到下一个任务再写盘：错误处理函数里不做额外的事
            setTimeout(() => {
              try {
                if (host && typeof host.call === 'function') {
                  Promise.resolve(host.call('vn-debug', {
                    crash: String(this.props.owner || '?') + ': ' + message,
                    crashStack: stack,
                    crashComponents: comps,
                  })).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:10198）：', __err) })
                }
              } catch (e) { void e }
            }, 0)
          } catch (e) { void e }
        }
        render() { return this.state.failed ? null : this.props.children }
      }
      return VnCrashBoundary
    }
    /** 把任意一棵子树包进兜底，`owner` 只是写日志时用的名字。 */
    function guarded(owner, element) {
      const Boundary = crashBoundary()
      if (!Boundary) return element
      return h(Boundary, { owner }, element)
    }

    function FigureBox(props) {
      stormTick('FigureBox')
      const url = String(props.url || '')
      const known = Boolean(url) && FIGURE_IMG_OK.has(url)
      // 这张图在台上实际占的那块矩形；null = 还没量到，胸口那层先隐形（见 CSS 的 opacity）
      const [chestRect, setChestRect] = useState(null)
      // 底图元素（量尺寸的基准）与它所在的格子（尺寸一变就重量）
      const imgRef = useRef(null)
      const bodyRef = useRef(null)
      const [state, setState] = useState(known ? 'ok' : (url ? 'wait' : 'none'))
      // 上一张真画出来的图：换表情时先让它留在台上，别空一格
      const [good, setGood] = useState(known ? url : '')
      const [tryNo, setTryNo] = useState(0)
      const attempt = useRef(0)
      const timer = useRef(null)
      // 异步 onLoad 回来时 url 可能已经换了（连着翻两句）：只认当前这一张
      const liveUrl = useRef(url)
      liveUrl.current = url

      // 换了人 / 换了表情：重试次数归零，「上一张」留着做底
      useEffect(() => {
        if (timer.current) { clearTimeout(timer.current); timer.current = null }
        attempt.current = 0
        setTryNo(0)
        // 换了图就等于旧尺寸作废 —— 先清空，胸口那层自己会隐形（CSS 里 opacity:0），
        // 等新图量到矩形再淡入。少了这一句，从全身像切到方形生气脸时会拿旧矩形去画，
        // 蒙版直接偏到离胸很远的地方（2026-11-25 用户说的「震动的图上移了」）。
        // rectRef 一起清：不清的话新图量出同一个矩形时会被「值没变」挡掉，永远不写。
        rectRef.current = null
        setChestRect(null)
        if (!url) { setState('none'); setGood(''); return }
        if (FIGURE_IMG_OK.has(url)) { setState('ok'); setGood(url); return }
        setState('wait')
      }, [url])

      // 卸载时把定时器带走，免得重试打到已经不在台上的那一格
      useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

      const retry = () => {
        if (attempt.current >= FIGURE_TRIES) { setState('fail'); return }
        const wait = FIGURE_BACKOFF[Math.min(attempt.current, FIGURE_BACKOFF.length - 1)]
        if (timer.current) clearTimeout(timer.current)
        timer.current = setTimeout(() => {
          timer.current = null
          attempt.current += 1
          setTryNo(attempt.current)
        }, wait)
      }

      /**
       * 量到矩形就记下来。三条路（原图 load / 挂载时补查 / 尺寸变化）都走这一个口，
       * 避免「有的路写 inline、有的路写 class」那种分裂。值没变就不 setState，
       * 免得每次呼吸动画都触发一次重渲染。
       */
      // 上一次真正写进 state 的矩形。**值没变就一个更新都不发** —— 这一条是 2.49.2 的关键。
      //
      // 为什么不能只靠 `setChestRect(current => ...)` 里返回 current：
      // 那个「相等就不换」的判断只在**渲染开始时**才生效，而这里的 setState 发生在
      // **提交阶段**（ref 回调里），此时 React 已经把根标记成「还有活」，先把
      // nestedUpdateCount 加了 1；等它真去渲染才发现 state 没变、直接跳过。
      // 结果：**看不到任何变化，计数器却一路涨**。翻一页渲染十几次，每轮 +1，
      // 到 50 就抛 Minified React error #185（2026-11-25 用户实测报的那个）。
      // 所以必须在这里就拦住：值一样 → 连 setState 都不调。
      const rectRef = useRef(null)
      const takeRect = useCallback((el) => {
        const next = chestRectOf(el, bodyRef.current)
        if (!next) return
        const prev = rectRef.current
        if (
          prev
          && prev.left === next.left && prev.top === next.top
          && prev.width === next.width && prev.height === next.height
        ) return
        rectRef.current = next
        setChestRect(next)
      }, [])

      // 首次挂载时 ref 是「子先父后」执行的：底图那次量的时候 bodyRef 可能还是空的，
      // 这里补一次。**必须带 `[]`**：不带依赖数组的话这段会在每次渲染后都跑一遍，
      // 而它内部会 setState（量到了才写），正好是 React 明令禁止的那种写法
      // ——「setState inside useEffect，但 useEffect 没有依赖数组」正是 #185 的头号来源。
      // 挂载后 ref 已经挂好了，跑一次就够；之后换图 / 尺寸变化分别由 [url] 那条和 ResizeObserver 管。
      useEffect(() => {
        if (!chestRect) takeRect(imgRef.current)
      }, []) // eslint-disable-line react-hooks/exhaustive-deps

      // 舞台尺寸变了（开全屏、缩放窗口、改布局）图片占的矩形也跟着变，必须重量。
      // 不重量的后果：胸口那层还按旧尺寸画，人一大就偏出去，而且只有「她说话」时
      // 才看得见 —— 极容易漏过去。
      useEffect(() => {
        const box = bodyRef.current
        if (!box || typeof ResizeObserver !== 'function') return undefined
        // 拖窗口会连着来几十次回调，合并到下一帧再量一次就够
        let pending = false
        const run = () => { pending = false; takeRect(imgRef.current) }
        const ro = new ResizeObserver(() => {
          if (pending) return
          pending = true
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
          else setTimeout(run, 16)
        })
        ro.observe(box)
        return () => { pending = false; ro.disconnect() }
      }, [url]) // eslint-disable-line react-hooks/exhaustive-deps

      const dead = state === 'fail'
      // 「这一张已经画出来了」= 状态是 ok 且 ok 的就是当前这张。
      // 不能只看 state：换了表情的那一帧 state 还停在上一张的 ok，
      // 照 state 判断会先把旧图撤掉、新图又还没画出来 —— 正好空一帧。
      const isReady = state === 'ok' && good === url
      const src = url && !dead ? figureSrc(url, tryNo) : ''
      // 两张底图（留着的那张 + 当前这张）几何完全一样，量哪张都行；
      // 挂载时若已经加载完（缓存命中，load 事件不会再来），当场补量一次。
      //
      // **必须是 useCallback**：以前这里是每次渲染新建的箭头函数，React 每次提交都会
      // 先拿 null 摘一次、再拿新函数挂一次 —— 于是每渲染一次就量一次、就在提交阶段
      // setState 一次。图上已缓存时 `complete` 恒为真，这条路径等于「每帧必走」，
      // 正是 #185 的燃料（见 takeRect 上面那段注释）。
      const trackBase = useCallback((el) => {
        if (!el) return
        imgRef.current = el
        if (el.complete && el.naturalWidth) takeRect(el)
      }, [takeRect])
      const layers = []
      // 底下那张：上一张已经画出来的图，新图就位之前它一直撑着
      if (good && !isReady) {
        layers.push(h('img', {
          key: 'keep',
          src: good,
          className: 'dsh-breeze-figure-img is-ready',
          alt: '',
          'aria-hidden': 'true',
          ref: trackBase,
        }))
      }
      // 上面那张：当前这张。加载完把不透明度推到 1 —— 这就是「不再是圆圈」那一刻。
      if (src) {
        layers.push(h('img', {
          key: 'now',
          src,
          alt: props.name,
          className: 'dsh-breeze-figure-img' + (isReady ? ' is-ready' : ''),
          ref: trackBase,
          onLoad: (event) => {
            if (liveUrl.current !== url) return
            // 顺手把「图占的那块矩形」量下来：这张是台上真在显示的原图，它的 load 一定会到
            takeRect(event && event.currentTarget)
            FIGURE_IMG_OK.add(url)
            setGood(url)
            setState('ok')
          },
          onError: () => { if (liveUrl.current === url) retry() },
        }))
      }
      // 已经有一张图在台上就不再画圆圈：立绘是透明底，圆圈会从人身上透出来
      const letter = !good && !isReady
        ? h('span', {
            className: 'dsh-breeze-figure-letter' + (src ? ' is-waiting' : ''),
            style: { '--dsh-cast-hue': castHue(props.name) },
          }, Array.from(String(props.name || '?'))[0] || '?')
        : null
      // 胸口微动（2.47.0；2.53.0 拆成上抬 + 微颤；2.53.1 上抬改走位移场）。
      // 什么时候挂由外面决定（`props.chest`，2.49.3 起是「亮着就动」：说话 / 被点亮 /
      // 这一句没人说话时台上所有人）；这里只管把那一层画出来。
      // 图还没就位（src 空）就先不挂，等下一帧有了自然出来，免得先闪一块空的。
      //
      // 2.53.0：两个动作都能被拖到 0（= 关掉那一半），两个都 0 就整层不挂。
      // 2.53.1：上抬不再是「复制一块图去挪」，而是整张图过一遍位移场 —— 没有交界线。
      // 2.53.3：微颤也进了滤镜（用户 2026-11-27：「震动还是整个人震动」）。
      //   以前微颤是整张图 translateY 抖 —— 范围是整格，抖的自然就是整个人。
      //   现在它和上抬共用同一张位移贴图，只是换了一条更快的节奏，
      //   于是「哪儿动」由标定点决定，不再是「整张图一起抖」。
      const chestWant = props.chest && (props.chest.lift > 0 || props.chest.jitter > 0)
      // 尺寸没量到就不挂滤镜：位移量是「图高 × 百分比」，没有高度就算不出来。
      const warpOn = Boolean(chestWant && chestRect && chestRect.height > 0)
      // 两个动作各自独立开关（幅度拖到 0 = 关掉这一半）。任意一个为真，滤镜就得挂上。
      const liftOn = Boolean(warpOn && props.chest.lift > 0)
      const jitOn = Boolean(warpOn && props.chest.jitter > 0)
      const warpMap = useMemo(
        () => (warpOn ? chestWarpMap(props.chest, chestRect) : ''),
        // 跟「标定点」和「图在容器里的位置」两件事有关；幅度不在里面 —— 贴图只有形状，没有大小。
        // 所以上抬/微颤调幅度时不会重画贴图，只是换动画的取值。
        // chestRect 必须进依赖：窗口一变，图占的矩形和容器都变了，贴图得按新比例重画。
        [warpOn, chestRect, props.chest && props.chest.cx, props.chest && props.chest.cy, props.chest && props.chest.rx],
      )
      const warpId = warpOn ? chestWarpId(props.name) : ''
      // 位移量 = 百分比 × 图高（和 2.47 年起是同一个含义）。
      // 为什么要 ×2：贴图里「满幅」是绿 0，而 feDisplacementMap 乘的是 (G/255 − 0.5)，
      // 绿 0 相对 128 只差半格 —— 要让中心点真挪 N 像素，scale 得给 2N。
      // GAIN 补的是贴图从 192 放大到立绘尺寸时的双线性插值损失。
      const liftScale = liftOn ? -2 * (props.chest.lift / 100 * chestRect.height) * CHEST_WARP_GAIN : 0
      // 微颤是「上下都能去」，所以它正负交替（见 CHEST_JITTER_STEPS），不留偏移。
      const jitScale = jitOn ? 2 * (props.chest.jitter / 100 * chestRect.height) * CHEST_WARP_GAIN : 0
      const liftDur = props.chest ? props.chest.liftDur : 2.6
      const jitDur = props.chest ? props.chest.jitterDur : 0.4
      // 系统开了「减少动效」时 SMIL 也得停 —— 它不吃 CSS 的媒体查询，只能在这里判断。
      // 不挂 animate 就是静帧（scale 停在 0 = 一动不动），比挂着但走不动更诚实。
      const calm = typeof window !== 'undefined' && window.matchMedia
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      const chestPhase = chestWarpPhase(props.name)
      const warp = warpOn && warpMap && (liftOn || jitOn)
        ? h('svg', { width: 0, height: 0, style: { position: 'absolute' }, 'aria-hidden': 'true' },
            h('defs', null,
              h('filter', {
                id: warpId,
                filterUnits: 'objectBoundingBox',
                x: -CHEST_WARP_PAD,
                y: -CHEST_WARP_PAD,
                width: 1 + CHEST_WARP_PAD * 2,
                height: 1 + CHEST_WARP_PAD * 2,
                colorInterpolationFilters: 'sRGB',
              },
                // 一张贴图喂两个消费者：贴图只描述「哪里强、哪里为零」，不含幅度大小。
                // 两个 feDisplacementMap 串联 = 先抬起来、在那之上再颤一下。
                h('feImage', { href: warpMap, preserveAspectRatio: 'none', result: 'map' }),
                // ① 上抬：慢（默认 2.6 秒一个来回），幅度大。
                liftOn ? h('feDisplacementMap', {
                  in: 'SourceGraphic',
                  in2: 'map',
                  scale: String(liftScale),
                  xChannelSelector: 'R',
                  yChannelSelector: 'G',
                  result: 'lifted',
                }, calm ? null : h('animate', {
                  attributeName: 'scale',
                  dur: liftDur + 's',
                  // 负 begin = 直接从周期中段开始。几个人同屏才不会齐步挺胸。
                  begin: (-chestPhase * liftDur).toFixed(2) + 's',
                  repeatCount: 'indefinite',
                  calcMode: 'spline',
                  keyTimes: '0;0.38;0.52;0.78;0.90;1',
                  keySplines: CHEST_LIFT_SPLINES,
                  values: CHEST_LIFT_STEPS.map((k) => String(liftScale * k)).join(';'),
                })) : null,
                // ② 微颤：快（默认 0.4 秒一下），幅度只有上抬的 1/6 上下。
                // 接在上抬后面，所以它在「已经抬起来的那张图」上再抖 —— 两者可自由组合。
                jitOn ? h('feDisplacementMap', {
                  in: liftOn ? 'lifted' : 'SourceGraphic',
                  in2: 'map',
                  scale: String(jitScale),
                  xChannelSelector: 'R',
                  yChannelSelector: 'G',
                }, calm ? null : h('animate', {
                  attributeName: 'scale',
                  dur: jitDur + 's',
                  // 相位单独算（乘的是自己的周期），所以微颤和上抬不会锁死在一起。
                  begin: (-chestPhase * jitDur).toFixed(2) + 's',
                  repeatCount: 'indefinite',
                  calcMode: 'spline',
                  keyTimes: '0;0.24;0.48;0.66;0.84;1',
                  keySplines: CHEST_JITTER_SPLINES,
                  values: CHEST_JITTER_STEPS.map((k) => String(jitScale * k)).join(';'),
                })) : null,
              )))
        : null
      // 位移场容器：所有底图都包在里面，换图过渡那两张也一起位移。
      // 2.53.3 起里面不再套第二层 —— 微颤进了滤镜，没有 transform 动画了，
      // img 自带的 translateX(-50%) 也就不会再把谁顶掉。
      const warpStyle = warp ? { filter: 'url(#' + warpId + ')' } : null
      return h('div', {
        className: 'dsh-breeze-figure-box'
          // 压暗：只有这一处拼 `is-dim`，CSS 里的 `.is-dim{filter:brightness(.55)…}`
          // 才有人用得上。2.53.x 把胸口微动搬进滤镜那次重构把它漏掉了，表现就是
          // 「台上所有人都一样亮」—— 规则算得对（见上面 `const dim`），类名没拼上。
          // 这条是 `t-figure-dim.mjs` 盯着的，删/改名要同步改断言。
          + (props.dim ? ' is-dim' : '')
          + (props.speaking ? ' is-speaking' : '')
          // `is-chest-live` 现在只是一个**标记**（这一格胸口在动），CSS 里没有消费者了：
          // 上抬和微颤都靠滤镜里的 SMIL 动画，幅度给 0 就不挂。留着是因为测试和排查
          // 靠它认「这张图该不该动」—— 改名或删掉要同步 `t-figure-fx` 的断言。
          + (chestWant ? ' is-chest-live' : ''),
        'data-speaker': props.name,
        'data-stand-in': props.standIn ? '1' : undefined,
        title: props.standIn ? props.name + '（临时立绘：还没给这个角色放专属立绘）' : props.name,
      },
        // 外面这层只负责「换重心 / 微摆」（rotate），里面那层负责「呼吸」（scale）。
        // 分成两层是因为两个 animation 都写 transform 的话，CSS 只认最后一个 ——
        // 合在一层只能留一个效果，看着就是「只会缩放，不会晃」。
        h('div', { className: 'dsh-breeze-figure-sway' },
          h('div', { className: 'dsh-breeze-figure-body', ref: bodyRef },
            // 滤镜定义放这一层（不在被位移的子树里），避免「自己引用自己」。
            warp,
            h('div', { className: 'dsh-breeze-figure-warp', style: warpStyle }, layers),
            letter,
          ),
        ),
      )
    }

    // ---------- 立绘舞台：站位、进场、退场 ----------
    // 站位表：按同屏人数给出每个人在画面里的横向位置（百分比，0=最左 100=最右）。
    // 想让人站得更开/更靠边，改这张表就行。
    // 站位按「半个身宽」留边：`.dsh-breeze-figure` 以 left 为中心，
    // 所以最左/最右那一格的 left 不能小于「格子宽的一半」，否则人会溢到左右两列的留白上 ——
    // 那正是「左侧面板压着第一个人的肩」的来源。
    // 格子宽 34%（2.55.16 起可调，见 `--dsh-breeze-fig-w`），所以 17% 是按 34% 算出来的值：
    // 用户把格子调宽之后，最外侧那一格会开始往两边压 —— 这是那个旋钮自带的取舍，不在这里补偿。
    const FIGURE_SLOTS = {
      1: [50],
      2: [30, 70],
      3: [17, 50, 83],
      4: [17, 39, 61, 83],
    }
    const FIGURE_MAX = 4 // 同屏最多几个人（多出来的不进画面）
    const FIGURE_KEEP = 3 // 某人最后一次露面后，再撑几句才淡出
    const FIGURE_FADE_MS = 380 // 退场淡出时长，和 CSS 的 opacity 过渡保持一致
    const FIGURE_YOU = '你' // 主角的第二人称；出现不等于上台，见下面 figurePlayerShows
    const FIGURE_PLAYER_CENTER = true // 主角固定站画面中段（几格见 stagePresent 的 pin）

    /** 这一帧第 `at` 个人站哪（百分比）。人数超出站位表时取最后一格兜底。 */
    function slotLeftOf(list, at) {
      const count = Array.isArray(list) ? list.length : 0
      const table = FIGURE_SLOTS[Math.min(FIGURE_MAX, Math.max(1, count))] || FIGURE_SLOTS[3]
      return table[Math.max(0, Math.min(at, table.length - 1))]
    }

    /**
     * 每个立绘的微动相位（2.44.0）。
     *
     * 为什么要按名字算：如果所有人共用一组写死的周期，四个人会同时吸气、同时回位，
     * 看着像复制粘贴出来的动画，比完全不动还假。这里用名字的 FNV-1a 哈希取种子，
     * 结果**只跟名字有关**，所以同一个人不管刷新多少次都是同一个节奏（不会每次进页面
     * 都换了个人在呼吸）。
     *
     * 返回的五个值是给 CSS 变量用的：
     *   `--dsh-fig-breath-amp` 起伏幅度（`scaleY` 的增量，2.52.4 起可调，单位是「身高的比例」）
     *   `--dsh-fig-breath-dur` 呼吸周期：基准 ±10%（基准由用户在控制台拖，默认 2.6s）
     *   `--dsh-fig-sway-dur`   换重心周期：呼吸的 3.2~4.2 倍（慢，大部分时间是静着的）
     *
     * 胸口那两条动画的相位**不在这里**（2.53.3）：它们进了滤镜（SMIL），相位由
     * `chestWarpPhase(name)` 现算，同一套哈希、同一个来源，只是不再经 CSS 中转。
     *   两个 delay 都是**负值**：负延迟让动画直接从循环中段开始，一上来就是错开的相位，
     *   而不是「先等 2 秒再开始动」——后者会让所有人一开始都停在原点。
     *   起点相位夹在 5%~95%：哈希落 0 附近时（`维尔玛` 的 seed 是 0.002）会算成 `-0.00s`，
     *   等于没挪 —— 那个人就和「从头开始」的人撞在一起。
     *
     * `tune` 是 `{ amp, breath }`，缺省时按 1.8% / 2.6 秒算（跟控制台默认值一致）。
     * 传进来之前已经夹过范围了（`vnNumPref`），这里只防「传了个字符串」。
     */
    function figureMotionVars(name, tune) {
      const text = String(name || '')
      let hash = 2166136261
      for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index)
        hash = Math.imul(hash, 16777619) >>> 0
      }
      const seed = (hash % 1000) / 1000 // 0 ~ 0.999
      const wantAmp = Number(tune && tune.amp)
      const wantBreath = Number(tune && tune.breath)
      const amp = Number.isFinite(wantAmp) && wantAmp > 0 ? wantAmp : FIG_AMP_DEF
      const base = Number.isFinite(wantBreath) && wantBreath > 0 ? wantBreath : FIG_BREATH_DEF
      // ±10%：四个人同屏时节奏不一样，才不会像齐步走。
      const breath = base * (0.9 + seed * 0.2)
      // 换重心的速度跟着呼吸走（原来写死 9~14s）：呼吸调快了、重心还慢吞吞，
      // 看着就像「上半身在喘、下半身在发呆」。3.2~4.2 倍由哈希再抖一次。
      const sway = breath * (3.2 + ((hash >>> 10) % 500) / 100 * 0.2)
      const swaySeed = ((hash >>> 20) % 1000) / 1000
      // 起点相位夹在 5%~95%：哈希恰好落 0 附近时（`维尔玛` 就是 0.002）负延迟会变成
      // `-0.00s`，等于没挪，那个人就和「从头开始」的人撞在一起。留 5% 的底就撞不上。
      const phase = 0.05 + seed * 0.9
      const swayPhase = 0.05 + swaySeed * 0.9
      return {
        // scale(1.000, 1.018) 里的那个增量。用括号明确算好再拼，避免浮点尾巴。
        '--dsh-fig-breath-amp': (amp / 100).toFixed(4),
        '--dsh-fig-breath-dur': breath.toFixed(2) + 's',
        '--dsh-fig-breath-delay': (-phase * breath).toFixed(2) + 's',
        '--dsh-fig-sway-dur': sway.toFixed(2) + 's',
        '--dsh-fig-sway-delay': (-swayPhase * sway).toFixed(2) + 's',
        // 2.53.3 起这里不再输出胸口相位那个变量（胸口的两条动画都进了滤镜，相位由
        // chestWarpPhase 直接算，同一个哈希、值也基本一样），CSS 那边没有消费者了。
      }
    }

    // ---------- 「你」什么时候算主角在镜头里（2.55.10；2.55.30 起第一人称「我」也算） ----------
    //
    // 2.55.8 及以前：正文里出现一个「你」就把主角摆到台上 —— 连**别人台词里**说的「你」
    // 也算（「你睡着的时候一直在皱眉」「你今天话特别多」）。两个 NPC 一对话，
    // 每句台词都带「你」，主角就一直杵在画面正中（2026-12-10 示例卡开局）。
    //
    // 2.55.9 收成了「旁白里的你 + 看得见的动作才算」，这一版走过了头：
    // 「你睁开眼」「女孩先看了你一眼」「你还没回答」是第二人称的镜头落在主角身上，
    // 本来就该弹，却被当成「被提到」掐掉了 —— 用户当天就指出来了。
    //
    // 现在的口径（和 stage.mjs 那份**逐字一致**，改一边必须改另一边）：
    //   ① **台词里的「你」不算** —— 那是别人嘴里在说你（「你今天话特别多」）；
    //   ② **旁白里的「你」就算** —— 第二人称叙事里旁白是镜头，镜头里的「你」就是主角在场
    //      （「你睁开眼」「她朝你笑了笑」「你的手在发抖」都算；宾语、身体部位不再排除）；
    //   ③ 「你们」是复数，不是你一个人；
    //   ④ **第一人称旁白里的「我」一样算主角在场**（2.55.30）—— 第一人称叙事里旁白也是镜头
    //      （「我靠在座位上」「我抬起头」）；台词里的「我」是说话人自己、不算，「我们」是复数、不算。
    // 主角自己开口说台词时照旧上台 —— 那条走「说话人」规则，不经过这里。
    //
    // 为什么不靠模型标「谁在画面里」：这段判定要跑在每层每句上、还要给
    // 生图算名单（cast-turns），多问一次模型就多一层不确定。
    //
    // 台词段在真实数据里有两种形态，只按一种写会整段误判（2.55.9 就踩了这个坑）：
    //   ・ `kind:'line'` 且 text **不带引号** —— 上游已经把引号剥了，整段都是台词；
    //   ・ `kind:'line'` 且 text **以引号开头** —— 「走吧。」你转身推开门，剥掉引号剩下的是旁白。
    const FIGURE_QUOTE_RE = /"[^"\r\n]+"|“[^”\r\n]+”|«[^»\r\n]+»|「[^」\r\n]+」|『[^』\r\n]+』|＂[^＂\r\n]+＂/g
    const FIGURE_QUOTE_HEAD = /^["“«「『＂]/

    /** 这一段里「引号之外」的文字（旁白）。台词段自带旁白才返回，纯台词返回空串 */
    function figurePlainText(beat) {
      const body = String((beat && beat.text) || '')
      if (!beat || !body) return ''
      // 旁白段：整段都是镜头，只剥掉嵌在里面的台词
      if (beat.kind !== 'line') return body.replace(FIGURE_QUOTE_RE, ' ')
      // 台词段：不以引号开头 = 整段都是台词（引号已被上游剥掉），不能拿它判主角
      if (!FIGURE_QUOTE_HEAD.test(body)) return ''
      const out = body.replace(FIGURE_QUOTE_RE, ' ')
      return out === body ? '' : out
    }

    /** 这段旁白里有没有指主角的「你 / 我」（「你们 / 我们」是复数，不算） */
    function figureYouHere(text) {
      const body = String(text || '')
      for (const word of [FIGURE_YOU, '我']) {
        for (let at = body.indexOf(word); at >= 0; at = body.indexOf(word, at + 1)) {
          if (body[at + 1] === '们') continue
          return true
        }
      }
      return false
    }

    /** 这一句里，主角该不该进画面 */
    function figurePlayerShows(beat) {
      const body = String((beat && beat.text) || '')
      if (!body || (body.indexOf(FIGURE_YOU) < 0 && body.indexOf('我') < 0)) return false
      return figureYouHere(figurePlainText(beat))
    }

    // 逐句算「这一刻谁在镜头里」：
    // 台词按 speaker 登记，旁白按出现过的名字登记；
    // 主角按 figurePlayerShows 登记（旁白里有个「你」就算，台词里的不算，见上面那一段）；
    // 只有最近 FIGURE_KEEP 句内露过面的人才留在台上，当前说话人一定留。
    // 这样开头没出场的人不会提前站上去，说完话的人也不会赖着不走。
    function stagePresent(beats, at, pool, player, table) {
      const list = Array.isArray(beats) ? beats : []
      const names = Array.isArray(pool) ? pool : []
      const keep = Number(FIGURE_KEEP) || 3
      // 合并说话人（「小刚和小红」）要拆开认：能认的名字来自名字池 + 这一层别处的单独说话人
      const knownSpeakers = speakerKnownOf(list, names)
      // 台词里的说话人常是简称，先对齐到立绘的正式名（手填过别名的一并对上）
      const canon = (value) => {
        const text = String(value || '').trim()
        // 「你」是玩家本人，不是另一个人。台词标注常把它当说话人写下来，
        // 直接 canon 会在台上多出一个叫「你」的空位，和主角并排站着 ——
        // 用户看到的就是「同一个人变成两个」（2.55.3）。
        // 连主角名都还没有（第一层没结算）时返回空：宁可不站人，也不站一个「你」。
        if (isPlayerWord(text)) return player ? (canonicalName(names, player, table) || player) : ''
        return canonicalName(names, value, table)
      }
      // 第二道合并：同一个人的两种写法（「维尔玛」/「维尔玛·凯恩」）**都不在名字池里**时，
      // canon 谁也对不上，会被当成两个人并排站 —— 一条「她把粉笔放下」的旁白里
      // 名字出现过一次全名、台词标注又用了简称，舞台上就多站一个人。
      // 这里按「·姓氏之前的基名」再合一次：同一个基名只留先出现的那个当槽。
      const baseSlot = new Map()
      const unify = (name) => {
        const value = String(name || '').trim()
        if (!value) return ''
        // 手填的别名也按同一个人算（Amy 和 小艾 之间没有间隔号可拆）。
        // 手填过的时候槽名用正式名 —— 立绘文件叫的就是那个名字，用别名当槽名会取不到图。
        const manual = aliasTargetOf(table, value)
        const base = (manual || aliasOf(value) || value).toLowerCase()
        if (!baseSlot.has(base)) baseSlot.set(base, manual || value)
        return baseSlot.get(base)
      }
      const firstSeen = new Map()
      const lastSeen = new Map()
      // 露过面的句号（升序）。「什么时候上场的」要靠它算，见下面的 enterAt。
      const seenAt = new Map()
      const mark = (name, where) => {
        // 「旁白」这类没有实体的说话人不进槽：否则旁白那句会把一个空立绘位点亮
        if (!name || isGhostName(name)) return
        const slot = unify(name)
        if (!slot) return
        if (!firstSeen.has(slot)) firstSeen.set(slot, where)
        lastSeen.set(slot, where)
        const hits = seenAt.get(slot)
        // 同一句里说话人和正文都提到了他，只记一次（不然会被当成两次露面）
        if (!hits) seenAt.set(slot, [where])
        else if (hits[hits.length - 1] !== where) hits.push(where)
      }

      for (let i = 0; i <= at && i < list.length; i += 1) {
        const item = list[i]
        if (!item) continue
        if (item.kind === 'line') {
          // 「小刚和小红」拆成两个人各记一次；不是组合名就只有一个
          splitSpeaker(item.speaker, knownSpeakers).forEach((one) => mark(canon(one), i))
        }
        // 只扫旁白（引号外的叙述）：台词里提到的名字不算到场（「小芳来接我们」不算小芳在场）。
        const body = figurePlainText(item)
        if (body) {
          names.forEach((name) => {
            if (!name || isGhostName(name)) return
            const alias = aliasOf(name)
            if (body.indexOf(name) < 0 && !(alias && body.indexOf(alias) >= 0)) return
            mark(name, i)
          })
        }
        if (player && figurePlayerShows(item)) mark(canon(player), i)
      }

      // 「什么时候上场的」＝这个人**这一次连续在场**的第一句，不是「整层第一次被提到」。
      //
      // 2.45.0 拿 firstSeen 排，撞上一类很显眼的换位：某人前半层被顺口提过一句
      // （firstSeen 很早），中间十几句没他的戏、早淡出舞台了；等他真走到镜头前
      // （「小艾在靠门那侧坐下」），排序又按 firstSeen 把他排到最左，原本站左边的
      // 人整排往右挪一格 —— 用户看到的就是「一次大换位」。
      // 现在从最后一次露面往回捋，间隔不超过 keep 的算同一次在场：
      // 一直在场的人排前面（站左边），新进来的人排后面（站右边）。
      const enterCache = new Map()
      const enterAt = (name) => {
        if (enterCache.has(name)) return enterCache.get(name)
        const hits = seenAt.get(name) || []
        let start = hits.length ? hits[hits.length - 1] : 0
        for (let i = hits.length - 1; i > 0; i -= 1) {
          if (hits[i] - hits[i - 1] > keep) break
          start = hits[i - 1]
        }
        enterCache.set(name, start)
        return start
      }
      // 同一句上场的（一句话里同时提到两个人）再按整层谁先被提到、姓名定，
      // 保证同样的正文每次算出来的站位都一样。
      const byEnter = (a, b) => {
        const gap = enterAt(a) - enterAt(b)
        if (gap) return gap
        const first = (firstSeen.get(a) || 0) - (firstSeen.get(b) || 0)
        if (first) return first
        return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0
      }

      const live = []
      lastSeen.forEach((where, name) => {
        if (at - where <= keep) live.push(name)
      })
      // 按上场先后排：一直在场的人不动，新进来的加在最右边
      live.sort(byEnter)

      const current = list[at]
      // speaking 也要过一遍 unify，否则它可能是个「已经被合并掉的写法」，
      // 下面 `live.indexOf(speaking) < 0` 会为它单独补一格，等于白合并。
      // 旁白那句不属于任何人：留空，免得给它补一格空立绘位。
      // 合并说话人（「小刚和小红」）逐个人都要留：两个人都得站在台上。
      const speaking = current && current.kind === 'line' && !isGhostName(current.speaker)
        ? splitSpeaker(current.speaker, knownSpeakers).map((one) => unify(canon(one))).filter(Boolean)
        : []

      // 旁人按出场顺序站，主角固定插到中段那一格（第 2 格）。
      //
      // 1 人时只有正中那一格；2 人以上固定第二格 —— 3 人时正好是正中，4 人时是
      // 中央偏左（39%），都落在画面中段。三分之一构图要的是主角一直在中段，
      // 而不是「有几个正中格就站几」：4 人时老规矩没有正中格，主角就跟着出场
      // 顺序站，第 4 个人一进来他直接从正中被挤到最左。
      //
      // 顺序只跟「第一次露面」有关：谁后说话都不会换位置，新来的人加在最外侧，
      // 所以第 4 个人进来时，原本站最左的人不动，只有主角和紧邻的一个人各让一格。
      const pin = (arr) => {
        if (!player || !FIGURE_PLAYER_CENTER) return arr
        const spot = arr.indexOf(player)
        if (spot < 0) return arr
        const at = Math.min(arr.length >= 2 ? 1 : 0, arr.length - 1)
        if (at === spot) return arr
        const rest = arr.slice()
        rest.splice(spot, 1)
        rest.splice(at, 0, player)
        return rest
      }

      if (live.length > FIGURE_MAX) {
        // 超员时按「谁最近露过面」留人，但主角不算在竞争里：
        // 他要是被挤掉，画面中段会空着，整台人看起来像忽然少了个重心。
        const ranked = live.slice().sort((a, b) => {
          const left = a === player ? Infinity : (lastSeen.get(a) || 0)
          const right = b === player ? Infinity : (lastSeen.get(b) || 0)
          return right - left
        })
        const keepSet = new Set(ranked.slice(0, FIGURE_MAX))
        const trimmed = live.filter((name) => keepSet.has(name))
        for (const speaker of speaking) {
          if (trimmed.indexOf(speaker) >= 0) continue
          // 说话的人必须在台上。挤掉最右那个旁人，别挤主角和其他说话人 —— 否则「他开口了却不在画面里」。
          let victim = trimmed.length - 1
          while (victim >= 0 && (trimmed[victim] === player || speaking.indexOf(trimmed[victim]) >= 0)) victim -= 1
          if (victim < 0) victim = trimmed.length - 1
          trimmed[victim] = speaker
        }
        trimmed.sort(byEnter)
        return pin(trimmed)
      }
      for (const speaker of speaking) {
        if (speaker && live.indexOf(speaker) < 0) live.push(speaker)
      }
      return pin(live)
    }

    /**
     * 整层在场：这一层正文里露过面的人。
     *
     * 跟 `stagePresent` 的分工：
     *   `stagePresent` 是「**这一句**谁在台上」—— 立绘要用它，逐句算，人走了就淡出；
     *   `layerCast`    是「**这一层**有谁」—— 左侧名单用它，整层算，翻到哪个字都不变。
     *
     * 用户的原话是「在场NPC整层确定就行了（不用一页一换、主角不在里面）」。
     * 所以这里不做 `FIGURE_KEEP` 那种裁剪，也不再从变量里读 `在场` 那一栏 ——
     * 变量的保质期是整轮，人会赖着不走，也会漏掉刚提到的人。
     *
     * 主角排除在外：名单是「场上有谁」，玩家自己不需要在名单里找自己。
     */
    function layerCast(beats, pool, player, table) {
      const list = Array.isArray(beats) ? beats : []
      const names = Array.isArray(pool) ? pool : []
      const playerKey = String(player || '').trim().toLowerCase()
      const slots = new Map()   // 基名 → 正式名（同一个人的两种写法只留一个槽）
      const order = []
      const push = (value) => {
        const name = String(value || '').trim()
        if (!name || isGhostName(name) || isPlayerWord(name)) return
        const manual = aliasTargetOf(table, name)
        const base = (manual || aliasOf(name) || name).toLowerCase()
        if (!slots.has(base)) {
          slots.set(base, manual || name)
          order.push(manual || name)
          return
        }
        // 已经在槽里了，但这次给的是池里认得的正式名 → 换成正式名
        const known = slots.get(base)
        if (known !== name && names.indexOf(name) >= 0 && names.indexOf(known) < 0) {
          slots.set(base, name)
          const at = order.indexOf(known)
          if (at >= 0) order[at] = name
        }
      }
      const canon = (value) => canonicalName(names, value, table)
      // 合并说话人（「小刚和小红」）拆开各记一个人，别多出「组合人」这一格
      const knownSpeakers = speakerKnownOf(list, names)

      for (const item of list) {
        if (!item) continue
        if (item.kind === 'line') {
          splitSpeaker(item.speaker, knownSpeakers).forEach((one) => push(canon(one)))
        }
        const body = figurePlainText(item)
        if (!body) continue
        names.forEach((name) => {
          if (!name || isGhostName(name)) return
          const alias = aliasOf(name)
          if (body.indexOf(name) < 0 && !(alias && body.indexOf(alias) >= 0)) return
          push(name)
        })
      }
      // 只留认得出的人 —— 但「认得出」不等于「名字池里有」：
      // 正文里说话的人就算没有专属立绘，舞台上也会给他一张路人图（`genericFigure`），
      // 名单里却把他过滤掉，就出现「台上站着一个人，左边只写着另外两个」的错位。
      // 现在只排掉主角和旁白，其余照实列。
      return order
        .filter(name => name && name.toLowerCase() !== playerKey)
        .map((name, at) => ({ name, at }))
    }

    /**
     * 名单排序：好感高的在上，没数据的不硬塞到前面。
     *
     * 好感本身是变量里的（`NPC.小艾.好感度`），跟着 `info.hud.affinity` 下来；
     * 名字要过一遍 `canonicalName` 才能和名单里的正式名对上（变量里写「小艾」，
     * 立绘叫「小艾·示例」）。
     */
    /* ---------- 把这一层的名单上报给后端，落到公共位置给生图读 ---------- */
    //
    // 为什么要上报：生图要按句子选人（第 33 句只有老周和阿明），
    // 但它自己的后端拿不到这一层的正文和标注。把名单放在一个中立文件里，
    // 谁都不用去猜另一个插件装在哪个目录。
    //
    // 为什么在这里算：前端手里同时有正文和带说话人的标注，本来就在逐句算立绘。
    // 让它算、后端只负责存 —— 全程只有一份实现，不会和立绘打架。
    const reportedStage = new Set()

    /**
     * 名单指纹：用来判断「这一份是不是已经报过了」，也顺带当正文指纹的兜底。
     *
     * **说话人必须算进去**（2026-11-19 第 31 层踩过）：一开始只哈希正文，
     * 而「猜的」和「配音标注的」两份正文一模一样、只是说话人不同 ——
     * 指纹就撞了。后果是页面一开先报了一份猜的（标注还在路上），
     * 等配音标注回来、算出艾米那 15 句时，指纹还是同一个，
     * 被 `reportedStage.has(key)` 当成「报过了」直接拦掉，名单永远停在猜的那份。
     * 正文没变、说话人变了 = 另一份名单，必须能重报。
     */
    function stageDigest(beats) {
      let hash = 5381
      for (const beat of beats) {
        const isLine = Boolean(beat) && beat.kind === 'line'
        const text = (isLine ? 'L' + String(beat.speaker || '') + '\u0001' : 'N') + String((beat && beat.text) || '')
        for (let i = 0; i < text.length; i += 1) {
          hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0
        }
      }
      return (hash >>> 0).toString(16).padStart(8, '0')
    }

    function queueStageReport({ gameId, turn, beats, pool, player, table, text, annotation }) {
      try {
        if (!host || !gameId || !turn) return
        if (!Array.isArray(beats) || !beats.length) return
        const sig = stageDigest(beats)
        const key = String(gameId) + ':' + String(turn) + ':' + sig
        if (reportedStage.has(key)) return
        reportedStage.add(key)
        // 一层只留一条，攒太多直接清空重来
        if (reportedStage.size > 800) reportedStage.clear()

        const lines = beats.map((_, at) => stagePresent(beats, at, pool, player, table))
        const cast = layerCast(beats, pool, player, table).map(row => row.name)
        // 含主角的那一份：独角戏（只有主角说话）时 `cast` 是空的，生图会以为「这一层没人」。
        // **但只在主角真的露面时才补** —— 第三人称写别人、全篇没提「你」，把主角塞进去
        // 就等于每层都多画一个人。判断口径和 stagePresent 一致：有他的台词，或
        // 旁白里有一个「你」（2.55.10；2.55.9 还要求紧跟动作，把「你睁开眼」也掐掉了）。
        const playerName = String(player || '').trim()
        const playerOnStage = Boolean(playerName) && lines.some(row => (row || []).indexOf(playerName) >= 0)
        const present = playerOnStage && cast.indexOf(playerName) < 0 ? [playerName].concat(cast) : cast
        // 拖一拍再发：翻页时每层都会走一遍，别和渲染抢时间
        setTimeout(() => {
          Promise.resolve(host.call('stage-save', {
            gameId, turn, sig, people: cast, present, lines,
            by: 'visual-novel/lines',
            // 说话人是从哪份标注来的 —— 后端靠它决定「能不能覆盖已有的那一份」。
            // `guess` 是最低档：正文和标注对不上、按引号猜出来的，不许盖掉配音标注。
            annotation: String(annotation || 'self'),
            // 正文原文：后端用它算指纹。不能拿 beats 算 —— 换个标注 beats 就变了，
            // 会被误判成「正文改了」，从而放行低可信度的名单覆盖高可信度的。
            text: String(text || ''),
            player: playerName,
          })).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:10949）：', __err) })
        }, 1500)
      } catch (error) {
        // 上报失败不影响观看：后端还有一份只靠正文的兜底名单
      }
    }

    function castRowsOf(beats, pool, player, table, hud) {
      const list = layerCast(beats, pool, player, table)
      const affinity = Array.isArray(hud && hud.affinity) ? hud.affinity : []
      const byName = new Map()
      for (const row of affinity) {
        if (!row || !row.name) continue
        const key = canonicalName(pool, row.name, table)
        if (!byName.has(key)) byName.set(key, row)
      }
      return list
        .map(item => ({
          name: item.name,
          // 栏里放不下全名（`林小雨` 八个字），列表写基名，全名留给 title / 弹层
          short: aliasOf(item.name) || item.name,
          at: item.at,
          aff: byName.get(item.name) || null,
        }))
        .sort((a, b) => {
          const an = a.aff && typeof a.aff.num === 'number' ? a.aff.num : null
          const bn = b.aff && typeof b.aff.num === 'number' ? b.aff.num : null
          if (an === null && bn === null) return a.at - b.at
          if (an === null) return 1
          if (bn === null) return -1
          if (bn !== an) return bn - an
          return a.at - b.at
        })
    }

    // names 是「这一句该站谁」的有序数组；说话的人一定在里面。
    // 人走了不立刻卸载，先挂成 is-leaving 淡出，淡完再移除。
    /**
     * 素材图自己带的年龄段（2.56.9）：文件名六段命名的第 5 段（`现代__人类_儿童_儿童_01.webp` → 儿童）、
     * 文件名里任意一段年龄词，或素材页手动改过的标签（pool.tags[图].age）。
     * 路人图有「儿童 / 老年」段的，就算变量没写年龄、模型 look 没标年龄，也照图算。
     */
    let LOOK_PIC_AGE = { table: null, map: {} }
    function fxAgeOfPicture(pool, imageUrl) {
      const raw = String(imageUrl || '')
      if (!raw) return []
      let text = raw
      try { text = decodeURIComponent(raw) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:10996）：', __err) }
      // 两种地址都认：普通路径 `.../卡/路人/女/xxx.webp`、带参数的 `.../asset?path=library%2F…%2Fxxx.webp`。
      // 先按 / 取最后一段，再剥掉 ? / # / & 尾巴（参数里编码过的路径解出来也带 /）。
      const tail = text.split(/[\\/]/).pop() || ''
      const base = tail.split(/[?#&]/)[0].trim()
      if (!base) return []
      // 手动标签优先（pool.tags 的键是 library/.../文件名，按最后一段对；按表对象缓存一次索引）
      const table = pool && pool.tags && typeof pool.tags === 'object' ? pool.tags : null
      if (table) {
        if (LOOK_PIC_AGE.table !== table) {
          const map = {}
          for (const key of Object.keys(table)) {
            const row = table[key]
            if (row && Array.isArray(row.age) && row.age.length) {
              map[String(key).split(/[\\/]/).pop()] = row.age.slice()
            }
          }
          LOOK_PIC_AGE = { table, map }
        }
        if (LOOK_PIC_AGE.map[base]) return LOOK_PIC_AGE.map[base].slice()
      }
      if (typeof lookNameParts === 'function') {
        const parts = lookNameParts(base)
        if (parts && parts.age) return [parts.age]
      }
      if (typeof LOOK_NAME_AGES !== 'undefined') {
        const stem = base.replace(/\.[^.]+$/, '')
        for (const word of stem.split(/[\s_\-·・.，,、;；|/\\]+/)) {
          const hit = String(word || '').trim()
          if (hit && LOOK_NAME_AGES.indexOf(hit) >= 0) return [hit]
        }
      }
      return []
    }

    /**
     * 给胸口微动判断「是不是老人 / 儿童」凑年龄线索（2.56.9）：
     *   ① 变量里 NPC 的年龄（`基础档案.年龄` = 21 / 中年 / 老年）
     *   ② 模型给这个人标的年龄词（looks 里的 儿童 / 老年），没标就看称呼本身（老太太 / 小孩）
     *   ③ 素材图自己带的年龄段（`现代__人类_老人_老年_03.webp` 的 老年、素材页手动标签）
     * 三样都认不出 → 空串 → 照常动。
     */
    function fxAgeWordsOf(name, ages, pictureUrl) {
      const bits = []
      if (ages && typeof ages === 'object') {
        for (const [who, value] of Object.entries(ages)) {
          if (fxSamePerson(who, name)) { if (value) bits.push(String(value)); break }
        }
      }
      const pool = GENERIC_POOL
      if (pool) {
        if (typeof lookContextOf === 'function') {
          try {
            const ctx = lookContextOf(name, pool)
            for (const tag of (ctx && Array.isArray(ctx.age) ? ctx.age : [])) bits.push(String(tag))
          } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:11051）：', __err) }
        }
        // 素材图自己带年龄段（2.56.9）：图是老人 / 儿童段，就算上面两处都没线索也不抖
        for (const tag of fxAgeOfPicture(pool, pictureUrl)) bits.push(String(tag))
      }
      return bits.join(' ')
    }

    function FigureStage(props) {
      stormTick('FigureStage')
      const names = Array.isArray(props.names) ? props.names : []
      const key = names.join('|')
      // 站位存在条目上，而不是渲染时按「当前第几个」现算。
      // 差别就在退场那 380 毫秒：按现算的话，他一离开名单，`indexOf` 变成 -1，
      // 位置就退回 50% —— 人会从自己的位置滑到画面正中再消失，跟主角叠在一起。
      const [alive, setAlive] = useState(() => names.map((name, at) => ({
        name, leaving: false, left: slotLeftOf(names, at),
      })))
      // 立绘微动（2.44.0）：一个显示偏好，默认开。自己读、自己听事件，
      // 不从上往下传 —— 只有这一处在用，穿一路 prop 只是多一处能忘掉改名的接口。
      // 改完不用刷新页面：控制台那边存完会派 `dsh-vn-options`，这里跟着重读。
      const [idle, setIdle] = useState(() => vnOptionsPref(VN_FIG_IDLE, true))
      // 起伏幅度与呼吸周期（2.52.4）。跟开关一个来源：控制台存完派 `dsh-vn-options`，
      // 舞台这边重读一次就够了 —— 拖滑条能当场看到立绘起伏变大变小，不用刷新。
      const [motion, setMotion] = useState(() => figMotionTune())
      useEffect(() => {
        const sync = () => {
          setIdle(vnOptionsPref(VN_FIG_IDLE, true))
          setMotion(figMotionTune())
        }
        window.addEventListener('dsh-vn-options', sync)
        window.addEventListener('storage', sync)
        return () => {
          window.removeEventListener('dsh-vn-options', sync)
          window.removeEventListener('storage', sync)
        }
      }, [])

      // 胸口微动（2.47.0）：同样自读自听。首次挂载时缓存是空的，顺手拉一次后端；
      // 控制台存完会派事件，这里跟着重渲染 —— 不用刷新页面。
      const [fxBook, setFxBook] = useState(() => figureFxSnapshot())
      useEffect(() => {
        const sync = () => setFxBook(figureFxSnapshot())
        window.addEventListener(VN_FIGURE_FX_EVENT, sync)
        if (!figureFxSnapshot()) figureFxReload()
        return () => window.removeEventListener(VN_FIGURE_FX_EVENT, sync)
      }, [])

      useEffect(() => {
        setAlive((current) => {
          const next = []
          current.forEach((item) => {
            const at = names.indexOf(item.name)
            // 还在台上：跟着新的人数重排队（人数变了，格子也跟着变）
            if (at >= 0) next.push({ name: item.name, leaving: false, left: slotLeftOf(names, at) })
            // 正在退场：位置冻在他离开时那一格，原地淡出，不参与重新排位
            else if (!item.leaving) next.push({ name: item.name, leaving: true, left: item.left })
            else next.push(item)
          })
          names.forEach((name, at) => {
            if (!next.some((item) => item.name === name)) {
              next.push({ name, leaving: false, left: slotLeftOf(names, at) })
            }
          })
          return next
        })
      }, [key])

      const leavingKey = alive.filter((item) => item.leaving).map((item) => item.name).join('|')
      useEffect(() => {
        if (!leavingKey) return undefined
        const timer = setTimeout(() => {
          setAlive((current) => current.filter((item) => !item.leaving))
        }, FIGURE_FADE_MS)
        return () => clearTimeout(timer)
      }, [leavingKey])

      // 角标上点了某个人：台上把他点亮、其余人压暗。
      // 「场景人物可点击」要真的看得见效果，不然点了等于没反应。
      const focus = String(props.focus || '')
      // 说话人可能是合并名拆出来的几个人（2.56.8）：谁都得点亮，别只亮第一个
      const speakerNames = Array.isArray(props.speaker) ? props.speaker : (props.speaker ? [props.speaker] : [])
      const isSpeaker = (name) => speakerNames.indexOf(name) >= 0

      // 让位是 CSS 干的（左右两列宽写在 `--dsh-vn-rail` / `--dsh-vn-dock`），
      // 这里不再按 reserve 改 inline style —— 两处都算，迟早对不上。
      return h('div', { className: 'dsh-breeze-figures' + (idle ? ' is-idle' : '') },
        alive.map((item) => {
          // 位置是算好存在条目上的（见上面的 useState / useEffect），这里只读。
          const slot = typeof item.left === 'number' ? item.left : 50
          // 这个人这一拍穿哪套：优先按人给（模型 / 手动钉），没有才用整台那个兜底值。
          // 2.50.0 之前这里只有 `props.outfit` —— 整台一个套，所以「一个居家、一个裸露」
          // 永远画不出来。
          const myOutfit = typeof props.outfitOf === 'function'
            ? String(props.outfitOf(item.name) || '') || String(props.outfit || '')
            : String(props.outfit || '')
          // 这一拍实际用的是哪张图，连索引里的键一起拿到 —— 胸口位置按图存，
          // 只拿到地址的话就得再猜「这是哪一张」，猜错的表现是「换了个动作位置就歪」。
          const ownHit = typeof props.picture === 'function'
            ? { url: props.picture(item.name), key: '' }
            : pluginFigureHit(props.figureMap, item.name, props.emotions && props.emotions.get(item.name), myOutfit)
          const own = ownHit.url
          // 没有专属立绘时，路人（教习、摊主、卫兵…）从临时库里取一张，
          // 主角不给——主角该有真立绘，随便塞一张脸比一个圆圈更糟
          const standIn = own || (props.player && item.name === props.player)
            ? ''
            : genericFigure(item.name, genderOf(props.genders, item.name))
          // 主角不开口就一直压暗；NPC 只在别人说话时压暗。
          // 角标点了人之后以「点的那个人」为准：其他人都压暗，其余规则让位。
          const dim = focus
            ? focus !== item.name
            : (props.player && item.name === props.player
              ? !isSpeaker(item.name)
              : Boolean(speakerNames.length && !isSpeaker(item.name)))
          return h('div', {
            key: item.name,
            className: 'dsh-breeze-figure' + (item.leaving ? ' is-leaving' : ''),
            // 相位按名字算，同一个人每次进页面都是同一个节奏（见 figureMotionVars）
            style: { left: slot + '%', ...figureMotionVars(item.name, motion) },
            'data-speaker': item.name,
          },
            h(FigureBox, {
              name: item.name,
              url: own || standIn,
              standIn: Boolean(standIn),
              // 点了角标就以「点的那个人」为准：他说不说话都上浮，别人（哪怕正在说）
              // 都不上浮。README「在场人物可点」写的就是「其余人压暗」，两件事得同源 ——
              // 否则会出现「已经压暗成剪影了，还在轻轻抬一下」这种半点亮。
              speaking: focus
                ? focus === item.name
                : isSpeaker(item.name),
              // 胸口微动（2.49.3）：**亮着就动**。说话的人、被角标点亮的人、以及「这一句
              // 没人说话」（旁白、纯叙述）时台上的所有人 —— 三种状态的共同点就是「没被压暗」。
              // 2.47~2.49 只认前两种，用户看到的差别是「她自己站着的时候胸口是死的」，没法
              // 顺手验一下刚标的范围对不对。压暗的人照旧不动：四个人一起跳反而看不出谁是主体。
              chest: dim
                ? null
                // 位置按**这一拍这张图**取（`@校服:joy`），没标过才退到这一套、再退到默认套。
                // 2.52.3 之前只按套：同一套换个动作（抱臂、侧身）胸线差十来个点，
                // 一套共用一份必有一半歪的。没拿到图键（外部传图那条路）就只按套算。
                : figureFxFor(fxBook, item.name, {
                  image: ownHit.key,
                  outfit: myOutfit,
                  gender: genderOf(props.genders, item.name),
                  age: fxAgeWordsOf(item.name, props.ages, own || standIn),
                }),
              dim,
            }),
          )
        }),
      )
    }

    // ---------- 正文区：视觉小说横幅 ----------

    const WEATHER_KIND = {
      '小雨': 'rain', '细雨': 'rain', '微雨': 'rain', '阵雨': 'rain', '雨': 'rain',
      '中雨': 'rain-heavy', '大雨': 'rain-heavy', '暴雨': 'rain-heavy', '强雨': 'rain-heavy',
      '雷暴': 'storm', '雷雨': 'storm', '雷电': 'storm', '暴风雨': 'storm',
      '雪': 'snow', '小雪': 'snow', '中雪': 'snow', '大雪': 'snow', '暴雪': 'snow', '雨夹雪': 'snow',
      '雾': 'fog', '大雾': 'fog', '薄雾': 'fog', '浓雾': 'fog',
    }

    function weatherKind(weather) {
      const value = String(weather || '').trim()
      if (!value) return ''
      if (WEATHER_KIND[value]) return WEATHER_KIND[value]
      if (value.includes('雷')) return 'storm'
      if (value.includes('雪')) return 'snow'
      if (value.includes('雨')) return 'rain'
      if (value.includes('雾')) return 'fog'
      return ''
    }

    function WeatherFx(props) {
      const kind = weatherKind(props.weather)
      if (!kind) return null
      return h('div', { className: `dsh-breeze-fx dsh-breeze-fx-${kind}`, 'aria-hidden': 'true' })
    }

    // ---------- 状态栏（HUD）----------

    /** 一条数值属于哪一类 → 颜色。和 `hud.mjs` 的 tone 一一对应。 */
    const HUD_TONE = {
      hp: 'hsl(352 62% 63%)',
      mp: 'hsl(206 72% 65%)',
      mood: 'hsl(188 52% 62%)',
      coin: 'hsl(42 78% 62%)',
      attr: 'hsl(268 52% 71%)',
      like: 'hsl(330 64% 71%)',
      pin: 'hsl(190 46% 65%)',
    }
    const HUD_ICON = { hp: '♥', mp: '✦', mood: '◍', coin: '◈', attr: '◆', like: '♡', pin: '·' }

    function hudTone(row) {
      return HUD_TONE[(row && row.tone) || ''] || 'hsl(210 18% 72%)'
    }

    function hudPercent(row) {
      const ratio = Number(row && row.ratio)
      if (!Number.isFinite(ratio)) return 0
      return Math.max(0, Math.min(100, Math.round(ratio * 100)))
    }

    /**
     * 这条值要不要画进度条。
     *
     * 有条的前提是「有上限」：`86/100`、`好感 72`（按 100 算）都能画；
     * 而 `金钱 3200`、`等级 7` 没有上限，画出来永远是 0% 或者满格，是骗人。
     */
    function hudHasBar(row) {
      if (!row) return false
      if (row.group === 'attr' || row.group === 'pinned') return false
      if (row.num === null || row.num === undefined) return false
      if (Number(row.num) === 0) return true
      return hudPercent(row) > 0
    }

    /**
     * 这块有没有东西可摆。
     *
     * 抽出来是因为**两处**都要用：VnHud 自己决定画不画；VnTurn 决定立绘区要不要
     * 让出右侧那一栏。两边各写一遍条件，迟早会出现「立绘让了位、栏里空着」。
     */
    /** 「酒馆 · 夜晚 · 雨」这一行，VnHud 和 VnTurn 算的是同一句 */
    function hudPlaceLine(info) {
      const value = info || {}
      return [value.place, value.moment || value.clock, value.weather].filter(Boolean).join(' · ')
    }

    /**
     * 外圈有没有东西可摆。
     *
     * 抽出来是因为**两处**都要用：VnHud 自己决定画不画；VnTurn 决定「立绘区要不要
     * 让出左右两列」（没东西时 `is-bare` 让立绘恢复满宽）。两边各写一遍条件，
     * 迟早会出现「立绘让了位、外圈空着」。
     */
    function hudHasContent(hud, cast, placeLine) {
      if (!hud || hud.show === false) return false
      if (hud.hasAny) return true
      if (Array.isArray(cast) && cast.length) return true
      if (Array.isArray(hud.modules) && hud.modules.length) return true
      return Boolean(placeLine)
    }

    /**
     * 头像：有立绘就从立绘裁头，没有就一个「首字」圆。
     * 用户要的就是这个 —— 在场名单里一堆名字看不出谁是谁，给张脸就认识了。
     *
     * **失败要能退回首字**（2.27.0）。以前只有 `url ? <img> : <首字>` 两条路：
     * 一旦 URL 非空但取不到图（素材刚挪过、宿主那趟还没就绪、一张图两个楼层同时在抢），
     * 画出来就是一个空心的色块 —— 看着像「裂了」，比一开始就没有图更糟。
     * 现在：取不到先换一个 `?r=1` 重试一次（绕开缓存，和素材页缩略图同一招），
     * 还不行就把 `<img>` 摘掉、露出底下的首字。首字一直在，所以永远不会出现空白块。
     */
    function Avatar(props) {
      const url = String(props.url || '')
      const name = String(props.name || '')
      const small = Boolean(props.small)
      const [phase, setPhase] = useState(0)
      // 换了人（换楼层、换页）就从头再试一次
      useEffect(() => { setPhase(0) }, [url])
      const dead = !url || phase > 1
      const src = !url || !phase
        ? url
        : url + (url.indexOf('?') >= 0 ? '&' : '?') + 'r=' + phase
      return h('span', {
        className: 'dsh-breeze-avatar' + (small ? ' is-sm' : ''),
        style: { '--dsh-cast-hue': castHue(name) },
        // 取不到图时把话说在 title 上：用户能一眼看出「这是首字兜底，不是没这个人」，
        // 也能把地址念给我们听（控制台里也打了一条同样的）
        title: dead && url ? name + '（这张立绘取不到，先显示首字）' : name,
      },
        h('span', { className: 'dsh-breeze-avatar-t' }, name.slice(0, 1) || '?'),
        dead ? null : h('img', {
          src,
          alt: '',
          draggable: false,
          loading: 'lazy',
          decoding: 'async',
          onError: () => {
            if (phase >= 1) {
              try { console.warn('[dsh-tavern-visual-novel] 头像取不到：', name, url) } catch { /* 控制台都没了就算了 */ }
            }
            setPhase(value => value + 1)
          },
        }),
      )
    }

    /**
     * 自选行的对外名字。
     *
     * 只写「内层」「胸围」「外貌」没人知道是谁的 —— 这类字段一张卡里遍地都是。
     * 后端把路径上的上级段（去掉 `NPC` / `角色` 这种纯容器名）一起给了，这里拼成
     * `艾米 · 当前穿着 · 内层`。没有上级（挂在根上的）就还是光秃秃的字段名。
     */
    /**
     * 自选行的名字拆两段：`parents`（是谁 · 哪一块）和 `leaf`（字段名）。
     * 拆开是为了分色 —— 上级压成暗蓝灰当注释，字段名用亮青蓝当小标题，
     * 窄栏里一眼能分出「这行讲的是谁的什么」。
     */
    function pinLabelParts(row) {
      const leaf = String((row && row.label) || (row && row.key) || '')
      const parents = Array.isArray(row && row.parents)
        ? row.parents.map(seg => String(seg || '').trim()).filter(Boolean)
        : []
      return { parents, leaf }
    }

    function pinLabelOf(row) {
      const { parents, leaf } = pinLabelParts(row)
      if (!parents.length) return leaf
      return parents.concat(leaf ? [leaf] : []).join(' · ')
    }

    /** 自选行的小标题：上级暗一档、字段名亮一档（分色见 CSS 的 pin-p / pin-n）。 */
    function PinLabel(props) {
      const { parents, leaf } = pinLabelParts(props.row)
      return h('span', { className: 'dsh-breeze-pin-k' },
        parents.length ? h('span', { className: 'dsh-breeze-pin-p' }, parents.join(' · ') + ' · ') : null,
        leaf ? h('span', { className: 'dsh-breeze-pin-n' }, leaf) : null,
      )
    }

    /** 左上：主角状态。头像 + 名字 + 生命/法力/金钱/等级，一行一项，有上限的才画条。 */
    function HudHero(props) {
      const hud = props.hud || {}
      const vital = Array.isArray(hud.vital) ? hud.vital : []
      const attr = Array.isArray(hud.attr) ? hud.attr : []
      const auto = vital.concat(attr)
      // 面板里钉的、且挂在主角容器底下的那几条（`主角.学籍`）并进这一块 ——
      // 它们本来就是主角自己的东西，单开一块「自选」看着像跟主角无关的杂项。
      const pins = Array.isArray(props.pins) ? props.pins : []
      const player = String(props.player || '').trim()
      const avatar = String(props.avatar || '')
      // 数值行和主角的自选行按同一份顺序混排（面板里拖出来的那个顺序）
      const order = Array.isArray(hud.order) ? hud.order : []
      const rank = (path) => {
        const at = order.indexOf(String(path || ''))
        return at < 0 ? Number.MAX_SAFE_INTEGER : at
      }
      const items = auto.map(row => ({ kind: 'num', row }))
        .concat(pins.map(row => ({ kind: 'pin', row })))
        .sort((a, b) => {
          const ai = rank(a.row.path)
          const bi = rank(b.row.path)
          if (ai === bi) return 0
          return ai < bi ? -1 : 1
        })
      // 一条数值都没有也照样画：**认得出「这是谁」本身就是信息**。
      // 以前的 `if (!rows.length) return null` 让整个主角栏消失，
      // 用户看到的就是「主角面板没读到」。
      if (!items.length && !player && !avatar) return null
      // 借了上一层的变量时，标题上说明一句（2.55.21）。不这么写的话，
      // 「重开局里好感停在旧值」会被当成「插件不更新」—— 其实是这一层根本就没有快照。
      const from = Number(hud.from) || 0
      return h('div', { className: 'dsh-breeze-hero' },
        h('div', {
          className: 'dsh-breeze-hero-t',
          title: from ? '这一层没有变量快照，面板上的数沿用第 ' + from + ' 层' : undefined,
        }, from ? '主角 · 借 ' + from + ' 层' : '主角'),
        h('div', { className: 'dsh-breeze-hero-id' },
          h(Avatar, { name: player || '主角', url: avatar }),
          // 名字空着时别只写「未命名」—— 顺手告诉他去哪儿填，否则下一句就是「为什么主角是未定」
          h('span', {
            className: 'dsh-breeze-hero-name',
            title: player || '这一局的变量里没写主角名（`玩家.基础资料.姓名` 是空的）。控制台 → 变量 → 主角姓名 → 「改值」填上名字，舞台就会把他当主角。',
          }, player || '未命名'),
        ),
        items.map((item) => {
          if (item.kind === 'pin') {
            const row = item.row
            const text = String(row.text || row.value || '')
            return h('div', {
              key: 'hero-pin-' + row.path,
              className: 'dsh-breeze-pin-row is-in-hero',
              title: pinLabelOf(row) + '（' + row.path + '）\n' + text,
            },
              h(PinLabel, { row }),
              h('span', { className: 'dsh-breeze-pin-v' }, text || '—'),
            )
          }
          const row = item.row
          return h('div', {
            key: 'hero-' + row.path,
            className: 'dsh-breeze-hud-row' + (row.fixed ? ' is-fixed' : ''),
            title: row.path + (row.fixed ? '（面板上改过值）' : ''),
          },
            h('span', { className: 'dsh-breeze-hud-ico', style: { color: hudTone(row) } }, HUD_ICON[row.tone] || '·'),
            h('span', { className: 'dsh-breeze-hud-k' }, row.label),
            h('span', { className: 'dsh-breeze-hud-v' },
              hudHasBar(row)
                ? h('span', { className: 'dsh-breeze-hud-meter', style: { color: hudTone(row) } },
                    h('i', { style: { width: hudPercent(row) + '%' } }))
                : null,
              h('span', { className: 'dsh-breeze-hud-num' }, row.value),
            ),
          )
        }),
      )
    }

    /**
     * 左侧：在场人物。一人一行（头像 + 名字 + 好感），好感高的在上，点一下出介绍。
     *
     * 名单是 `layerCast` 给的整层口径（主角不在里面）；头像跟立绘走 ——
     * 台上那张脸裁下来，点开对得上人。
     */
    function HudCast(props) {
      const cast = Array.isArray(props.cast) ? props.cast : []
      if (!cast.length) return null
      const pick = String(props.pick || '')
      const picture = typeof props.picture === 'function' ? props.picture : () => ''
      return h('div', { className: 'dsh-breeze-cast' },
        h('div', { className: 'dsh-breeze-cast-t' }, '在场 · ' + cast.length),
        h('div', { className: 'dsh-breeze-cast-list' },
          cast.map(item => {
            const aff = item.aff
            // 数字型好感**只写数值**（`12`），上限挪进 title：140 宽的栏里
            // `12/25` 会把名字挤扁，而这一栏本来就不画进度条，留着上限只是噪音。
            // 想核对「12 是几分制」时鼠标停一下就有（`好感 12/25`）。
            const value = aff
              ? (typeof aff.num === 'number' ? String(aff.num) : (aff.text || aff.value))
              : ''
            const full = aff && typeof aff.num === 'number' && Number(aff.max) > 0
              ? aff.num + '/' + aff.max
              : ''
            return h('button', {
              key: 'cast-' + item.name,
              type: 'button',
              className: 'dsh-breeze-cast-row' + (pick === item.name ? ' is-pick' : ''),
              title: item.name + '：点一下看这个人' + (full ? '（好感 ' + full + '）' : ''),
              style: { '--dsh-cast-hue': castHue(item.name) },
              onClick: (event) => { event.stopPropagation(); props.onOpen(item.name) },
            },
              h(Avatar, { name: item.name, url: picture(item.name), small: true }),
              // 列表里写**基名**（`short`，由 castRowsOf 给）：140 宽的栏放不下
              // `林小雨`，截成「林小雨…」比写基名更难看。全名在 title 和弹层里。
              h('span', { className: 'dsh-breeze-cast-n', title: item.name }, item.short || item.name),
              value
                ? h('span', { className: 'dsh-breeze-cast-v', style: { color: hudTone(aff) } }, value)
                // 卡里没给这个人好感值（新登场的人很常见）——写个「—」，
                // 让「有这个人、只是没数据」跟「漏了一行」看得出来是两件事。
                : h('span', { className: 'dsh-breeze-cast-v', style: { opacity: 0.32, color: hudTone(aff) } }, '—'),
            )
          }),
        ),
      )
    }

    /**
     * 左侧：自选。面板「显示」页里钉的路径 —— 自动挑不出来、但你想看的那几条。
     *
     * 这一块以前根本不存在：`buildHud` 把 `pinned` 算出来了、面板也把它列进「要显示哪些」，
     * 但舞台这边只画 `vital` / `attr` 两组，于是「钉了跟没钉一样」。
     *
     * 布局跟主角栏不一样：自选的多半是长文本（学籍、「这件衣服是什么料子」那种），
     * 一行「名字 …… 值」在 108~150px 的窄栏里会把名字挤没，所以名字一行、值一行，
     * 值超出省略，全文放 title（鼠标停一下就看得见）。
     */
    function HudPinned(props) {
      const rows = Array.isArray(props.rows) ? props.rows : []
      if (!rows.length) return null
      return h('div', { className: 'dsh-breeze-pins' },
        h('div', { className: 'dsh-breeze-cast-t' }, '自选 · ' + rows.length),
        h('div', { className: 'dsh-breeze-pin-list' },
          rows.map((row) => {
            const text = String(row.text || row.value || '')
            return h('div', {
              key: 'pin-' + row.path,
              className: 'dsh-breeze-pin-row',
              // 名字带上上级（`艾米 · 当前穿着 · 内层`），全文和路径都在 title 里
              title: pinLabelOf(row) + '（' + row.path + '）\n' + text,
            },
              h(PinLabel, { row }),
              h('span', { className: 'dsh-breeze-pin-v' }, text || '—'),
            )
          }),
        ),
      )
    }

    /**
     * 右上：日期 / 时刻 / 地点 / 天气，一行读完。缺哪项就不摆哪项。
     *
     * `日期` 以前拿的是 `moment || clock` —— 卡里没写日期时它退到时刻，
     * 于是屏幕上是「日期 夜晚」。现在两格分开：日期只认日期，时刻只认时刻。
     */
    function HudEnv(props) {
      const info = props.info || {}
      const items = [
        { key: 'date', label: '日期', value: info.date },
        { key: 'clock', label: '时刻', value: info.clock || info.moment },
        { key: 'place', label: '地点', value: info.place },
        { key: 'weather', label: '天气', value: info.weather },
      ].filter(item => item.value)
      if (!items.length) return null
      return h('div', { className: 'dsh-breeze-env' },
        items.map(item => h('div', {
          key: 'env-' + item.key,
          className: 'dsh-breeze-env-item',
          title: item.label + '：' + item.value,
        },
          h('div', { className: 'dsh-breeze-env-k' }, item.label),
          h('div', { className: 'dsh-breeze-env-v' }, item.value),
        )),
      )
    }

    /** 右侧按钮列的底色：同一尺寸、不同色相，靠颜色分块，不靠位置记 */
    const DOCK_HUES = [212, 268, 158, 28, 336, 190, 250, 44]

    /**
     * 右侧：按钮列，全是用户自己接的变量（`manifest.hud.modules`）—— 人物志、装备栏、背包都行。
     *
     * 2.24.1 起不再有固定的「角色」那颗：NPC 容器接成模块之后点开就是人物志，
     * 两套入口指的是同一份数据，留着只是多一颗要记的钮。
     */
    function HudDock(props) {
      const modules = Array.isArray(props.modules) ? props.modules : []
      const openPath = String(props.openPath || '')
      return h('div', { className: 'dsh-breeze-dock' },
        modules.map((mod, index) => h('button', {
          key: 'mod-' + mod.path,
          type: 'button',
          className: 'dsh-breeze-dock-btn' + (openPath === mod.path ? ' is-on' : ''),
          title: mod.path,
          style: { '--dsh-dock-h': DOCK_HUES[index % DOCK_HUES.length] },
          onClick: (event) => {
            event.stopPropagation()
            // 开 / 关交给上层：NPC 类那颗要开人物志，不是切换键值弹层
            props.onModule(mod.path)
          },
        }, mod.label)),
      )
    }

    /**
     * 自定义模块的弹层。
     *
     * 一个钮底下可能是好几层（`背包 › 药品 › 回复药 › 10`），也可能是打包来的若干条
     * 路径（5 个人的「穿搭」）。两种都按「一层一屏」画：一屏只列当前这一层，
     * 带子项的点进去，面包屑点回来。这样 3 层和 8 层是同一个组件 ——
     * **深度是被「逐层展开」消化掉的，不需要拿层数上限去挡**。
     *
     * 2.26.0 起一屏里的行分成两种形态：能点进去的「块」是卡片 + 项数药丸，
     * 叶子是「键 ……… 值」的目录行。打包模块的键还会拆成「容器 / 人名 / 字段」三段，
     * 不然十条 `NPC.某某.穿搭` 全被截成「NPC.小艾…」，根本分不清是谁。
     */
    function splitKeyPath(key) {
      const segs = String(key || '').split('.').filter(Boolean)
      if (segs.length <= 1) return { head: '', main: segs[0] || String(key || ''), tail: '' }
      return {
        head: segs.slice(0, -2).join('.'),
        main: segs[segs.length - 2],
        tail: segs[segs.length - 1],
      }
    }

    function HudModulePop(props) {
      const mod = props.module || null
      const [at, setAt] = useState([])
      useEscape(true, props.onClose)
      // 换了一个模块就回第一层：同一个组件实例在切模块时不会重挂
      useEffect(() => { setAt([]) }, [mod && mod.path])
      if (!mod) return null

      const tree = mod.tree || null
      const rows = Array.isArray(mod.rows) ? mod.rows : []

      // 顺着 `at`（每级在 children 里的下标）走一遍，顺手记下走过的节点做面包屑
      const chain = []
      let node = tree
      if (tree) {
        for (const index of at) {
          const kid = node.children && node.children[index]
          if (!kid) break
          chain.push(kid)
          node = kid
        }
      }
      const kids = node && Array.isArray(node.children) ? node.children : []
      // 走到叶子（或者本来就是单值）时，这一屏就一行大字
      const here = node && !kids.length ? String(node.value || '') : ''

      // 面包屑**不含当前这一层**（当前层由标题说），否则标题写「回复药」、面包屑末尾也写
      // 「回复药」，同一句话说两遍。这里只放「怎么退回去」：背包 › 药品。
      const crumbs = [{ label: mod.label || '模块', len: 0 }].concat(
        chain.slice(0, -1).map((kid, index) => ({ label: kid.key, len: index + 1 })),
      )

      // 叶子行：`键 ………… 值`。中间那串点是目录式的引导线，把两列显式分开。
      const leafRow = (key, value, rowKey) => h('div', {
        key: rowKey,
        className: 'dsh-breeze-pop-row is-leaf',
        title: key + ' = ' + value,
      },
        h('span', { className: 'dsh-breeze-pop-k' },
          h('span', { className: 'dsh-breeze-pop-km' }, key)),
        h('span', { className: 'dsh-breeze-pop-lead' }),
        h('span', { className: 'dsh-breeze-pop-v' }, value),
      )

      const row = (kid, index) => {
        const hasKids = Boolean(kid.children && kid.children.length)
        if (!hasKids) return leafRow(kid.key, kid.value, 'mrow-' + index + '-' + kid.key)
        // 「块」：键拆三段后有层次，右侧项数做成药丸，再挂一个 ›
        const parts = splitKeyPath(kid.key)
        // 字段名跟模块名一样就别挂药丸了：打包「穿搭」十行全写「穿搭」只是噪音
        const tail = parts.tail && parts.tail !== String(mod.label || '') ? parts.tail : ''
        return h('div', {
          key: 'mrow-' + index + '-' + kid.key,
          className: 'dsh-breeze-pop-row is-card is-more',
          title: kid.key + ' · ' + kid.count + ' 项',
          onClick: (event) => { event.stopPropagation(); setAt(at.concat([index])) },
        },
          h('span', { className: 'dsh-breeze-pop-k' },
            parts.head ? h('span', { className: 'dsh-breeze-pop-kh' }, parts.head) : null,
            h('span', { className: 'dsh-breeze-pop-km' }, parts.main),
            tail ? h('span', { className: 'dsh-breeze-pop-kt' }, tail) : null,
          ),
          h('span', { className: 'dsh-breeze-pop-count' }, kid.count + ' 项'),
          h('span', { className: 'dsh-breeze-pop-go' }, '›'),
        )
      }

      return h('div', {
        className: 'dsh-breeze-pop dsh-breeze-pop-mod',
        onClick: (event) => { event.stopPropagation() },
      },
        h('div', { className: 'dsh-breeze-pop-head' },
          h('span', { className: 'dsh-breeze-pop-t' },
            // 打包模块里这一层的键是整条路径（`NPC.小艾.穿搭`），标题只要人名那一段，
            // 容器名交给面包屑（`穿搭 › 小艾`）
            chain.length ? splitKeyPath(chain[chain.length - 1].key).main : (mod.label || '模块')),
          h('button', { type: 'button', className: 'dsh-breeze-pop-x', title: '关闭', onClick: props.onClose }, '✕'),
        ),
        chain.length
          ? h('div', { className: 'dsh-breeze-pop-crumbs' },
              crumbs.map((crumb, index) => h('span', {
                key: 'crumb-' + index,
                style: { display: 'inline-flex', alignItems: 'center', gap: '4px' },
              },
                index ? h('span', { className: 'dsh-breeze-pop-crumb-sep' }, '›') : null,
                // 每一项都能点：面包屑里没有「当前层」，只有退回的落点
                h('button', {
                  type: 'button',
                  className: 'dsh-breeze-pop-crumb',
                  onClick: () => setAt(at.slice(0, crumb.len)),
                }, crumb.label),
              )))
          : null,
        tree
          ? (kids.length
              ? kids.map(row)
              : (here
                  ? h('div', { className: 'dsh-breeze-pop-text' }, here)
                  : h('div', { className: 'dsh-breeze-pop-text', style: { color: '#8b96a8' } }, '这一层是空的')))
          : (mod.kind === 'scalar'
              ? h('div', { className: 'dsh-breeze-pop-text' }, mod.value)
              : (rows.length
                  ? rows.map((item, index) => leafRow(item.key, item.value, 'mrow-old-' + index))
                  : h('div', { className: 'dsh-breeze-pop-text', style: { color: '#8b96a8' } }, '这一层这条路径是空的'))),
        (node && node.cut) || (tree && tree.cut)
          ? h('div', { className: 'dsh-breeze-pop-cut' }, '内容太多，这里只显示了一部分 · 面板「变量」页能看全部')
          : null,
        h('div', { className: 'dsh-breeze-pop-foot' },
          // 打包出来的模块只显示第一条路径 + 「等 N 条」，完整列表扔进 title
          h('span', {
            style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            title: Array.isArray(mod.paths) && mod.paths.length > 1 ? mod.paths.join('\n') : mod.path,
          }, Array.isArray(mod.paths) && mod.paths.length > 1
            ? mod.path + ' 等 ' + mod.paths.length + ' 条'
            : mod.path),
        ),
      )
    }

    // ---------- 人物志：居中的名录 + 单人页 ----------

    /** 性别归一：卡片上写「♀ 女」，英文卡里写 female 也认得 */
    function sexLabel(gender) {
      const raw = String(gender || '').trim()
      if (!raw) return null
      if (/女|female|girl|woman|♀/i.test(raw)) return { mark: '♀', text: '女', cls: 'is-f' }
      if (/男|male|boy|man|♂/i.test(raw)) return { mark: '♂', text: '男', cls: 'is-m' }
      return { mark: '', text: raw, cls: '' }
    }

    /**
     * 单人页默认摆哪几个字段。
     *
     * 「全部字段」一铺开就像体检表（很多卡每人二十几项），所以先按词表挑最可能被关心的
     * 那几条摆在外面，其余折在后面。词表是通用的 —— 不针对某张卡，换卡也不会只剩空白。
     */
    const PERSON_WORDS = [
      '身份', '职业', '职务', '头衔', '称号', '地位', '势力', '阵营', '所属', '出身', '种族',
      '年龄', '境界', '等级', '评级', '状态', '位置', '所在地', '关系', '态度',
      'identity', 'role', 'job', 'title', 'rank', 'level', 'faction', 'race', 'age', 'status',
    ]

    function personFieldScore(field) {
      const key = String((field && field.key) || '').toLowerCase()
      const text = String((field && field.value) || '')
      let score = 0
      // 命中越靠前的词越重要：身份 / 职业 / 种族这类先摆
      for (let index = 0; index < PERSON_WORDS.length; index += 1) {
        if (!key.includes(PERSON_WORDS[index])) continue
        score += Math.max(6, 30 - index)
        break
      }
      // 短句适合作「一眼看到」的标签；长段落留给上面「变量里的」那一段
      if (text.length <= 18) score += 4
      else if (text.length > 60) score -= 8
      return score
    }

    /** 挑出默认摊开的那几条；一条都不像就按原顺序取前四个 */
    function pickHighlights(fields, skipKeys) {
      const skip = skipKeys instanceof Set ? skipKeys : new Set(skipKeys || [])
      const pool = (Array.isArray(fields) ? fields : [])
        .filter(field => field && field.key && !skip.has(field.key))
      const scored = pool
        .map(field => ({ field, score: personFieldScore(field) }))
        .filter(item => item.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 6)
        .map(item => item.field)
      return scored.length ? scored : pool.slice(0, 4)
    }

    /** Esc 关弹层：舞台上还挂着一堆点击翻页的监听，键盘入口别忘了 */
    function useEscape(active, onClose) {
      useEffect(() => {
        if (!active || typeof onClose !== 'function') return undefined
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          event.stopPropagation()
          onClose()
        }
        window.addEventListener('keydown', onKey)
        return () => { window.removeEventListener('keydown', onKey) }
      }, [active, onClose])
    }

    /**
     * 这条右侧圆钮是不是「一整个 NPC 容器」。
     *
     * 深度 1 开名录；深度 2 直接开那个人的单人页。再深就是单个字段了
     * （`NPC.小艾.胸围`），仍走原来的键值弹层 —— 那种不该被换掉。
     *
     * 判据分两层：宿主给过 `npcPath`（变量里那棵树它已经认完了，中文卡叫「人物」
     * 「角色」、英文卡叫 `characters`、放在 `世界.人物` 底下都认得）就按前缀比；
     * 拿不到才退回猜名字。
     */
    const CAST_ROOTS = /^(npc|npcs|人物|角色|在场人物|登场人物|characters|character|cast|people)$/i

    function castModuleKind(mod, npcPath) {
      if (!mod) return ''
      const paths = Array.isArray(mod.paths) && mod.paths.length ? mod.paths : [mod.path]
      const root = String(npcPath || '').trim()
      const kinds = new Set()
      for (const path of paths) {
        const full = String(path || '')
        const segs = full.split('.').filter(Boolean)
        if (!segs.length) return ''
        // 有 npcPath 就只认它：`世界.人物.小艾.外貌` 的深度要从「世界」这里数，
        // 数错一级就会把「整个角色」当成「一个字段」。
        let rest = 0
        if (root && (full === root || full.startsWith(root + '.'))) {
          rest = segs.length - root.split('.').filter(Boolean).length
        } else if (!root && CAST_ROOTS.test(segs[0])) {
          rest = segs.length - 1
        } else {
          return ''
        }
        if (rest === 0) kinds.add('roster')
        else if (rest === 1) kinds.add('person')
        else return ''
      }
      if (!kinds.size) return ''
      // 打包了两个人（`NPC.小艾` + `NPC.林小雨`）时，开名录比随便挑一个更合适
      return kinds.has('roster') || paths.length > 1 ? 'roster' : 'person'
    }

    /**
     * 人物志：变量 `NPC` 树里的所有人，一人一张卡。
     *
     * 数据按需问（`npc-roster`），一次给全。排序（先女后男、组内按好感）在宿主那边做，
     * 前端只管画。点头像进单人页。
     */
    function HudCodex(props) {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const picture = typeof props.picture === 'function' ? props.picture : () => ''
      useEscape(true, props.onClose)

      useEffect(() => {
        let alive = true
        setData(null)
        setError('')
        if (!host) return undefined
        host.call('npc-roster', { gameId: props.gameId || currentGameId(), turn: props.turn })
          .then(result => { if (alive) setData(result || null) })
          .catch((e) => { if (alive) setError(e && e.message ? e.message : String(e)) })
        return () => { alive = false }
      }, [props.gameId, props.turn])

      const people = data && Array.isArray(data.people) ? data.people : []
      return h('div', {
        className: 'dsh-breeze-book-scrim',
        onClick: (event) => { event.stopPropagation(); if (props.onClose) props.onClose() },
      },
        h('div', { className: 'dsh-breeze-book', onClick: (event) => { event.stopPropagation() } },
          h('div', { className: 'dsh-breeze-book-head' },
            h('div', { className: 'dsh-breeze-book-titles' },
              h('div', { className: 'dsh-breeze-book-eyebrow' }, 'NPC · 本局登场'),
              h('div', { className: 'dsh-breeze-book-title' }, '人物志'),
            ),
            h('div', { className: 'dsh-breeze-book-tools' },
              data ? h('span', { className: 'dsh-breeze-book-meta' }, people.length + ' 人') : null,
              h('button', { type: 'button', className: 'dsh-breeze-book-x', title: '关闭', onClick: props.onClose }, '✕'),
            ),
          ),
          error ? h('div', { className: 'dsh-breeze-book-note', style: { color: '#fca5a5' } }, error) : null,
          !data && !error ? h('div', { className: 'dsh-breeze-book-note' }, '正在整理人物志…') : null,
          data && data.note ? h('div', { className: 'dsh-breeze-book-note' }, data.note) : null,
          data && data.ok !== false && !people.length
            ? h('div', { className: 'dsh-breeze-book-note' },
                '变量里还没认到人。等这一层结算完再看；这张卡要是把人物放在别处，到面板「变量」页指定 NPC 容器。')
            : null,
          people.length
            ? h('div', { className: 'dsh-breeze-book-grid' },
                people.map((person) => {
                  const sex = sexLabel(person.gender)
                  const url = picture(person.name)
                  const aff = person.affinity && typeof person.affinity.num === 'number' ? person.affinity.num : null
                  return h('button', {
                    key: 'codex-' + person.name,
                    type: 'button',
                    className: 'dsh-breeze-book-card',
                    title: person.name + (person.varsName && person.varsName !== person.name
                      ? '\n变量里写作「' + person.varsName + '」' : ''),
                    style: { '--dsh-cast-hue': castHue(person.name) },
                    onClick: (event) => { event.stopPropagation(); if (props.onOpen) props.onOpen(person.name, url) },
                  },
                    h(Avatar, { name: person.name, url }),
                    h('span', { className: 'dsh-breeze-book-n' }, person.name),
                    h('span', { className: 'dsh-breeze-book-m' },
                      sex
                        ? h('span', { className: 'dsh-breeze-book-sex' + (sex.cls ? ' ' + sex.cls : '') },
                            (sex.mark ? sex.mark + ' ' : '') + sex.text)
                        : null,
                      aff === null ? null : h('span', { className: 'dsh-breeze-book-aff' }, '♥ ' + aff),
                    ),
                  )
                }),
              )
            : null,
          h('div', { className: 'dsh-breeze-book-foot' },
            h('span', null, '点一个人，看他的介绍与全部设定'),
            h('span', { className: 'dsh-breeze-book-hint' }, '变量 · NPC'),
          ),
        ),
      )
    }

    /**
     * 单人页：从名录点进来、或者点左侧在场名单，都是这一张。
     *
     * 三块：你写的、变量里自动找的、全部字段。字段默认只摊开最可能被关心的那几条，
     * 其余折起来 —— 一张卡的 NPC 常有二十几项，全铺开像体检表，真想找的那条反而不见了。
     */
    function HudPerson(props) {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [openAll, setOpenAll] = useState(false)
      useEscape(true, props.onClose)

      useEffect(() => {
        let alive = true
        setData(null)
        setError('')
        setOpenAll(false)
        if (!host) return undefined
        host.call('npc-info', { gameId: props.gameId || currentGameId(), turn: props.turn, name: props.name })
          .then(result => { if (alive) setData(result || null) })
          .catch((e) => { if (alive) setError(e && e.message ? e.message : String(e)) })
        return () => { alive = false }
      }, [props.gameId, props.turn, props.name])

      const info = data || {}
      const sex = sexLabel(info.gender)
      const aff = info.affinity
        ? (typeof info.affinity.num === 'number' ? '♥ ' + info.affinity.num : String(info.affinity.text || ''))
        : ''
      const aliases = Array.isArray(info.aliases) ? info.aliases.filter(Boolean) : []
      const allFields = Array.isArray(info.fields) ? info.fields : []
      // 上面「变量里的」那段话是从这几个字段拼出来的（宿主把 `autoKeys` 一起给了），
      // 下面「全部字段」再列一遍就是同一件事说两次 —— 跳过它们。性别也在胶囊里了。
      const autoKeys = Array.isArray(info.autoKeys) ? info.autoKeys : []
      const skipKeys = new Set(['性别', 'gender', 'sex', 'Gender'].concat(autoKeys))
      // 性别可能埋在 `基础档案.性别`：胶囊里已经显示了，字段表别再列一遍
      if (info.genderKey) skipKeys.add(String(info.genderKey))
      const fields = allFields.filter((field) => {
        if (!field || !field.key) return false
        if (skipKeys.has(field.key)) return false
        if (field.path && skipKeys.has(field.path)) return false
        return true
      })
      const top = pickHighlights(fields)
      const topKeys = new Set(top.map(field => field.key))
      const rest = fields.filter(field => !topKeys.has(field.key))

      const fieldRow = (field, tag) => h('div', {
        key: tag + '-' + (field.path || field.key),
        className: 'dsh-breeze-book-fld',
      },
        // 键在上、容器名在下：`基础档案.年龄` 这种，光看「年龄」不知道是哪一块的
        h('span', { className: 'dsh-breeze-book-fk', title: field.path || field.key },
          field.group ? h('i', { className: 'dsh-breeze-book-fg' }, field.group) : null,
          h('span', { className: 'dsh-breeze-book-fkey' }, field.key),
        ),
        h('span', { className: 'dsh-breeze-book-fv' }, field.value),
      )

      return h('div', {
        className: 'dsh-breeze-book-scrim',
        onClick: (event) => { event.stopPropagation(); if (props.onClose) props.onClose() },
      },
        h('div', { className: 'dsh-breeze-book is-person', onClick: (event) => { event.stopPropagation() } },
          h('div', { className: 'dsh-breeze-book-head is-bar' },
            props.onBack
              ? h('button', { type: 'button', className: 'dsh-breeze-book-back', onClick: props.onBack }, '‹ 人物志')
              : h('span', { className: 'dsh-breeze-book-eyebrow', style: { margin: 0 } }, '人物'),
            h('button', { type: 'button', className: 'dsh-breeze-book-x', title: '关闭', onClick: props.onClose }, '✕'),
          ),
          h('div', { className: 'dsh-breeze-book-hero' },
            h(Avatar, { name: props.name, url: String(props.avatar || '') }),
            h('div', { className: 'dsh-breeze-book-who' },
              h('div', { className: 'dsh-breeze-book-name' }, props.name),
              (sex || aff || aliases.length)
                ? h('div', { className: 'dsh-breeze-book-tags' },
                    sex
                      ? h('span', { className: 'dsh-breeze-book-tag' + (sex.cls ? ' ' + sex.cls : '') },
                          (sex.mark ? sex.mark + ' ' : '') + sex.text)
                      : null,
                    aff ? h('span', { className: 'dsh-breeze-book-tag is-aff' }, aff) : null,
                    aliases.slice(0, 3).map((alias, index) => h('span', {
                      key: 'alias-' + index,
                      className: 'dsh-breeze-book-tag',
                    }, alias)),
                  )
                : null,
            ),
          ),
          h('div', { className: 'dsh-breeze-book-body' },
            error ? h('div', { className: 'dsh-breeze-book-note', style: { color: '#fca5a5', padding: '4px 0 0' } }, error) : null,
            !data && !error ? h('div', { className: 'dsh-breeze-book-note', style: { padding: '4px 0 0' } }, '正在读这个人的设定…') : null,
            info.manual
              ? h('div', { className: 'dsh-breeze-book-sec' },
                  h('div', { className: 'dsh-breeze-book-sec-t' }, '你写的'),
                  h('div', { className: 'dsh-breeze-book-text' }, info.manual))
              : null,
            info.auto
              ? h('div', { className: 'dsh-breeze-book-sec' },
                  h('div', { className: 'dsh-breeze-book-sec-t' }, '变量里的'),
                  h('div', { className: 'dsh-breeze-book-text' }, info.auto))
              : null,
            !info.manual && !info.auto && data
              ? h('div', { className: 'dsh-breeze-book-sec' },
                  h('div', { className: 'dsh-breeze-book-text', style: { color: 'rgba(255,255,255,.42)' } },
                    fields.length
                      ? '变量里有这个人的设定，但没有成段的「介绍 / 描述」。想补一段自己的话，点右下角「写介绍」。'
                      : '变量里没找到「介绍 / 身份 / 描述」这类字段。可以在面板里自己写一段。'))
              : null,
            fields.length
              ? h('div', { className: 'dsh-breeze-book-sec' },
                  h('div', { className: 'dsh-breeze-book-sec-t' }, '全部字段'),
                  h('div', { className: 'dsh-breeze-book-fields' },
                    top.map(field => fieldRow(field, 'top')),
                    openAll ? rest.map(field => fieldRow(field, 'rest')) : null,
                  ),
                  rest.length
                    ? h('button', {
                        type: 'button',
                        className: 'dsh-breeze-book-more',
                        onClick: () => setOpenAll(value => !value),
                      }, openAll ? '收起' : '展开全部设定 · 还有 ' + rest.length + ' 项')
                    : null,
                )
              : null,
          ),
          h('div', { className: 'dsh-breeze-book-foot' },
            h('span', { style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
              info.varsName ? '变量里写作「' + info.varsName + '」' : '变量里没有这个人'),
            h('button', { type: 'button', className: 'dsh-breeze-hud-link', onClick: props.onEdit }, '写介绍'),
          ),
        ),
      )
    }

    /**
     * 舞台外圈：左上主角栏 / 左侧在场栏 / 右上环境块 / 右侧圆钮列。
     *
     * 全部只占留白（立绘区左右各让一列，见 CSS 的 `--dsh-vn-rail` / `--dsh-vn-dock`）。
     * 外圈本身不吃点击（`pointer-events:none`），只有具体小块吃 —— 否则整块舞台
     * 会变成「点了不翻页的死区」。
     */
    function VnHud(props) {
      // 三个弹层：名录 / 单人页 / 变量模块。放在最前面，early return 之前，hook 顺序才稳。
      const [npcName, setNpcName] = useState('')
      const [npcFace, setNpcFace] = useState('')
      const [fromCodex, setFromCodex] = useState(false)
      const [codexOpen, setCodexOpen] = useState(false)
      const [modPath, setModPath] = useState('')
      const hud = props.hud || null
      const info = props.info || {}
      const cast = Array.isArray(props.cast) ? props.cast : []
      if (!hud || hud.show === false) return null
      if (!hudHasContent(hud, cast, hudPlaceLine(info))) return null

      const modules = Array.isArray(hud.modules) ? hud.modules : []
      const openModule = modules.find(mod => mod.path === modPath) || null
      // 头像统一走这里：本局立绘优先，没有就临时库的路人图（和舞台上站的**同一张脸**）
      const pictureOf = typeof props.picture === 'function' ? props.picture : () => ''
      // 舞台上那些「去面板里改」的入口：面板没开过就自己开一次（`openVnPanel`），
      // 只发事件的话监听方不存在，用户看到的就是点了没反应。
      const goPanel = (tab, focus) => openVnPanel(tab, props.gameId, focus)
      // 点左侧名单里的人：开单人页，同时把他点亮（`focus` 交给 FigureStage）——
      // 「场景人物可点击」要是点了画面没反应，等于没做。
      const openNpc = (name) => {
        setFromCodex(false)
        setNpcFace(pictureOf(name))
        setNpcName(name)
        if (props.onPick) props.onPick(props.pick === name ? '' : name)
      }
      // 从名录点进来：头像那边已经算过，别再算一遍（重算会掉一帧白）
      const openFromCodex = (name, face) => {
        setCodexOpen(false)
        setFromCodex(true)
        setNpcFace(face || pictureOf(name))
        setNpcName(name)
      }
      // 右侧圆钮：NPC 类开人物志，其余仍走键值弹层。
      // 以前「NPC」这一颗会铺一张几十行的键值表 —— 那是在读变量，不是在认人。
      const npcPath = String(info.npcPath || '')
      const openModuleAt = (path) => {
        const mod = modules.find(item => item.path === path) || null
        const kind = castModuleKind(mod, npcPath)
        if (kind === 'roster') {
          setModPath('')
          setCodexOpen(true)
          return
        }
        if (kind === 'person') {
          // 名字取「容器之后的那一段」：`世界.人物.小艾` 要点的是「小艾」，
          // 不是固定的第二段（容器嵌在 `世界` 底下时，第二段是「人物」）。
          const segs = String(path || '').split('.').filter(Boolean)
          const rootSegs = npcPath ? npcPath.split('.').filter(Boolean) : []
          const who = rootSegs.length && segs.slice(0, rootSegs.length).join('.') === npcPath
            ? (segs[rootSegs.length] || '')
            : (segs[1] || '')
          setModPath('')
          openFromCodex(who, '')
          return
        }
        setModPath(current => (current === path ? '' : path))
      }

      // 自选（面板里钉的路径）：只画上得了台的（没被取消勾选、这一层也读得到）。
      // 挂在主角容器底下的那几条并进左上角主角块，其余留在左列「自选」里。
      //
      // 已经自动挑出来的路径不再重复画一遍（钉了一条 `主角.精力`，左边会出两行 50）。
      const autoPaths = new Set(
        (Array.isArray(hud.vital) ? hud.vital : [])
          .concat(Array.isArray(hud.attr) ? hud.attr : [])
          .concat(Array.isArray(hud.affinity) ? hud.affinity : [])
          .map(row => row && row.path)
          .filter(Boolean),
      )
      const pins = (Array.isArray(hud.pinned) ? hud.pinned : [])
        .filter(row => row && !row.off && !row.missing && !autoPaths.has(row.path))
      const heroPins = pins.filter(row => row.player)
      const otherPins = pins.filter(row => !row.player)

      return h('div', { className: 'dsh-breeze-hud', onClick: (event) => { event.stopPropagation() } },
        h('div', { className: 'dsh-breeze-left' },
          h(HudHero, {
            hud,
            player: info.player,
            avatar: pictureOf(info.player),
            pins: heroPins,
          }),
          h(HudCast, { cast, pick: String(props.pick || ''), onOpen: openNpc, picture: pictureOf }),
          // 面板里钉的那几条（`manifest.hud.pinned`）：跟在场一起摆在左列
          h(HudPinned, { rows: otherPins }),
        ),
        h(HudEnv, { info }),
        h(HudDock, {
          modules,
          openPath: modPath,
          onModule: openModuleAt,
        }),
        openModule
          ? h(HudModulePop, {
              module: openModule,
              onClose: () => setModPath(''),
            })
          : null,
        codexOpen
          ? h(HudCodex, {
              gameId: props.gameId,
              turn: props.turn,
              picture: pictureOf,
              onClose: () => setCodexOpen(false),
              onOpen: openFromCodex,
            })
          : null,
        npcName
          ? h(HudPerson, {
              gameId: props.gameId,
              turn: props.turn,
              name: npcName,
              avatar: npcFace || pictureOf(npcName),
              // 只有从名录进来的才有「‹ 人物志」——从左侧名单点进来的没有上一层
              onBack: fromCodex ? () => { setNpcName(''); setNpcFace(''); setCodexOpen(true) } : null,
              onClose: () => { setNpcName(''); setNpcFace('') },
              onEdit: () => goPanel('people', npcName),
            })
          : null,
      )
    }

    /** 每轮问一次宿主；同一个 gameId:turn + 同一版正文不重复问 */
    const EMPTY_SCENE = Object.freeze({
      bg: null, place: '', scene: '', region: '', clock: '', date: '', moment: '', weather: '', changed: false,
    })

    /** 正文变了（重新生成）就重新问一次，不然场景会停在旧的那一版 */
    function textStamp(text) {
      const value = String(text || '')
      let hash = 0
      for (let i = 0; i < value.length; i++) hash = (hash * 31 + value.charCodeAt(i)) >>> 0
      return hash.toString(36) + ':' + value.length
    }

    /** 问宿主这一轮在哪、该用哪张背景。同一个 gameId:turn + 同一版正文不重复问。 */
    function useSceneInfo(gameId, turn, options) {
      const opts = options || {}
      const stamp = opts.stamp || ''
      const skip = Boolean(opts.skip)
      const settled = opts.settled
      // 2.56.1：这一轮的变量真的结算完了（VnTurn 订阅了宿主的 watchTurnState）。
      // 以前只看 `props.settled`（正文不再流式输出），可结算还要再跑 50 多秒；
      // 这个标记翻真时立刻再问一次，也用来给重试一个收手的时机。
      const done = Boolean(opts.done)
      const key = `${gameId}:${turn}`
      // 2.56.1：只有「这一层自己的地点」才算落地。借上一层的（`carried` 非空，或 HUD 借的
      // `hudFrom` 非 0）只是先垫着看，不能当成本层结论 —— 以前 `value.place` 借来也是真，
      // 前端就把借来的快照缓存下来并停止重试。实测第 19 层：结算 48 秒才落盘，42.5 秒的
      // 轮询窗口早放弃了，于是整层地点 / HUD 一直停在上层（「借第 18 层」），结算完也不换回来。
      const ownScene = (value) => Boolean(value && value.place && !value.carried && !Number(value.hudFrom || 0))
      // 面板改了值 / 换了源 → invalidateScenes() 会把这一层叫醒，epoch +1 触发重新问。
      // 没有这一步，已经画在屏幕上的楼层不会自己刷新 —— 用户会以为改值没生效。
      const [epoch, setEpoch] = useState(0)
      const [info, setInfo] = useState(() => {
        const cached = SCENE_CACHE.get(key)
        // 只认本层结论：背景永远有兜底图，借来的上一层地点也不能当本层缓存
        return cached && cached.stamp === stamp && ownScene(cached.value) ? cached.value : null
      })

      useEffect(() => {
        const watcher = (id) => {
          if (!id || id === gameId) setEpoch(n => n + 1)
        }
        sceneWatchers.add(watcher)
        return () => { sceneWatchers.delete(watcher) }
      }, [gameId])

      useEffect(() => {
        if (!gameId || !turn) { setInfo(EMPTY_SCENE); return undefined }
        // 生成中变量还没结算，问也问不到；等 settled 变 true 再问
        if (skip) { setInfo(EMPTY_SCENE); return undefined }
        const cached = SCENE_CACHE.get(key)
        if (cached && cached.stamp === stamp && ownScene(cached.value)) { setInfo(cached.value); return undefined }
        if (!host) { setInfo(EMPTY_SCENE); return undefined }
        let alive = true
        let timer = 0
        let attempt = 0
        // props.settled 只说明「正文不再流式输出」，不等于后台结算写完。
        // 变量要等结算才读得到，所以读不到本层地点就隔一会儿再问，别把「还没结算」当成「这轮没地点」。
        // 2.56.1：原表 5 档共 42.5 秒；实测结算第 1 步就要 48~55 秒（结算重试时曾晚到 3 分 42 秒），
        // 所以经常在变量落地前就放弃。窗口拉到约 5 分钟（和换装 / 配乐同一档）；结算结束
        // （done）仍没有本层地点才确定这轮没有，不再空转。
        const RETRY_MS = [1500, 3000, 5000, 8000, 12000, 15000, 20000, 30000, 30000, 30000, 30000, 30000, 30000, 30000, 30000]
        const again = () => {
          if (done || attempt >= RETRY_MS.length) return
          timer = setTimeout(ask, RETRY_MS[attempt])
          attempt += 1
        }
        const ask = () => {
          host.call('scene', { gameId, turn })
            .then(result => {
              if (!alive) return
              const value = result && typeof result === 'object' ? result : EMPTY_SCENE
              const own = ownScene(value)
              // 只缓存「这一层自己的地点」；借来的上一层先垫着看，还要继续问到本层落定
              if (own) SCENE_CACHE.set(key, { stamp, value })
              rememberGenders(value.genders)
              rememberPlayer(gameId, value.player)
              // 别名表跟着这一层一起回来。表变了（用户在人物页刚合并过人），
              // 立绘的合并结果就得重算 —— 不喊这一声，台上还是两个人。
              const before = JSON.stringify(aliasesFor(gameId))
              const after = JSON.stringify(value.aliases || {})
              rememberAliases(gameId, value.aliases || {})
              if (before !== after) { try { invalidateFigures() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:12268）：', __err) } }
              setInfo(value)
              if (!own) again()
            })
            .catch(() => {
              if (!alive) return
              setInfo(EMPTY_SCENE)
              again()
            })
        }
        ask()
        return () => { alive = false; if (timer) clearTimeout(timer) }
      }, [key, stamp, skip, settled, epoch, done])

      return info
    }

    /** 地点条：地点 · 时段 · 天气 */
    function sceneLabel(info) {
      return info ? [info.place, info.moment, info.weather].filter(Boolean).join(' · ') : ''
    }

    /** 背景图地址：插件素材优先，没有再用卡自带的 */
    function sceneBackdrop(info, fallback) {
      const api = uiNow()
      if (info && info.bg && api && typeof api.assetUrl === 'function') {
        try { return api.assetUrl(info.bg) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:12294）：', __err) }
      }
      return fallback || ''
    }

    /** 插件目录里的立绘：{ 角色名: { 情绪: 路径 } }。
     *
     * 2.18.0 起按局缓存，并且落一份 localStorage。
     *
     * 旧版只有一个槽位（`FIGURE_CACHE` + `FIGURE_CACHE_GAME`）：换个对话回来、
     * 或者刷新一下界面，缓存是空的，得等宿主那一趟往返（扫目录 + 卡片认领）才拿得到图谱。
     * 这段时间台上每个人都画成「一个字」的圆圈 —— 就是用户说的「跳转立绘还是一个字的图片」。
     * 现在：
     *   ① 每个局各留一份（`FIGURE_MAPS`），切走再切回不用重新问；
     *   ② 再落一份到 localStorage（`FIGURE_STORE`），刷新后第一帧就带着真图地址；
     *   ③ 空图谱不记账 —— 宿主刚起来时卡片可能还没认出来，扫出空表就当真会一直画圆圈。
     */
    const FIGURE_STORE_KEY = 'dsh-breeze-figures'
    const FIGURE_STORE_MAX = 4              // 最多留几局
    const FIGURE_STORE_BYTES = 400 * 1024   // 一条超过这个就不落盘（localStorage 一共 5MB）
    const FIGURE_MAPS = new Map()           // 局号 → { figures, generic, version }
    let FIGURE_STORE = null                 // localStorage 里那一份，懒加载
    // 临时角色立绘池：{ all, 男, 女 }，宿主 /figures 一起给
    let GENERIC_POOL = null
    // 素材库每动一次 +1。正文那层不会自己重取图谱，得有人喊一声（2.10.6）
    let FIGURE_VERSION = 0
    const FIGURE_WATCHERS = new Set()
    const FIGURE_JOBS = new Map()   // '局号#版本' → 正在取的那一次，几个楼层同时失效时只问宿主一遍

    // 已经确认能取到的立绘地址：命中就不必先画圆圈等 onLoad
    const FIGURE_IMG_OK = new Set()

    /** 名字 → 32 位哈希（和 figureMotionVars 同一套 FNV-1a，只是这里要自己用几位）。 */
    function chestNameHash(name) {
      const text = String(name || '')
      let hash = 2166136261
      for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index)
        hash = Math.imul(hash, 16777619) >>> 0
      }
      return hash
    }

    /** 位移场要盖住的区域 = 元素盒子向外各扩这么多（0.15 = 上下左右各 15%）。 */
    const CHEST_WARP_PAD = 0.15
    /**
     * 位移场的作用范围 = 标定椭圆的多少倍。**1.0 = 正好是用户画的那个椭圆**。
     *
     * ⚠️ 这个数千万别为了「看着更柔和」往上调（2.6 试过，被用户否了：2026-11-27
     * 反馈「整个人都在动了，不是胸部单独」）。范围一大，肩膀、手臂、腰、裙摆全都跟着走，
     * 因为「柔」和「局部」在这里是反的：范围越大，衰减越缓，波及的人体部位越多。
     *
     * 1.0 之所以还能看，靠的是纵向那条 **smootherstep** 曲线（见 chestWarpMap）：
     * 它把「压缩最狠的位置」挪到衰减带正中间，避开了上下两条高对比衣边，
     * 所以即使压缩率有 20% 上下，衬衫下摆和裙腰也不出锯齿。
     * 换成 sin 那种「边缘斜率最大」的形状配 1.0 就会在裙腰上看到台阶。
     */
    const CHEST_WARP_SPREAD = 1.0
    /** 位移幅度校准：贴图放大到实际尺寸时双线性插值会让峰值略低，乘回来。实测后定。 */
    const CHEST_WARP_GAIN = 1.07
    /** 贴图边长。192 ≈ 每 2px 一个台阶，放到 400px 宽的图上仍看不出阶梯。 */
    const CHEST_WARP_N = 192
    /** 上抬的节奏（倍率）：0 → 38% 到顶 → 52% 顶部微停 → 78% 基本落下 → 90% 轻压 → 归位。 */
    const CHEST_LIFT_STEPS = [0, 1, 0.94, 0.16, -0.06, 0]
    /** 每段都同一条缓动，和原来那套 keyframes 的 cubic-bezier(.32,.06,.36,1) 对齐。 */
    const CHEST_LIFT_SPLINES = '0.32 0.06 0.36 1;0.32 0.06 0.36 1;0.32 0.06 0.36 1;0.32 0.06 0.36 1;0.32 0.06 0.36 1'
    /**
     * 微颤的节奏（倍率，正 = 往上）：
     * 0 → 24% 往上顶 → 48% 归位 → 66% 被自重拉下去 → 84% 回弹一点 → 收住。
     *
     * 段落故意不等分 —— 等分就成了标准正弦，一眼是机器。
     * 这六个数是 2.47 年那套 CSS keyframes 原样搬过来的（24/48/66/84 的百分比也一样），
     * 唯一区别：那时候作用在整张图上（= 整个人在抖），现在作用在位场里（= 只有胸口抖）。
     */
    const CHEST_JITTER_STEPS = [0, 1, 0, -1, 0.28, 0]
    /** 对应老 CSS 那条 cubic-bezier(.42,0,.58,1)，每段一条。 */
    const CHEST_JITTER_SPLINES = '0.42 0 0.58 1;0.42 0 0.58 1;0.42 0 0.58 1;0.42 0 0.58 1;0.42 0 0.58 1'

    /**
     * 生成胸口位移贴图（data URI）。
     *
     * 每个像素编码「这一点要往上挪多少」：
     *   红 = 128    横向不动（feDisplacementMap 用 (R-0.5)×scale 当 x 位移）
     *   绿 = 0..128 绿 0 = 抬满，绿 128 = 不动
     *
     * 场 = 「横向 smoothstep 收窄」×「纵向 sin 驼峰」：中心 1，四周平滑到 0。
     * **四周为 0 是关键** —— 位移在图内部就衰减完了，没有交界线，所以不会出现
     * 「一块内容挪了、旁边没挪」的双层轮廓（那正是裁一块图去移动的老毛病）。
     *
     * `box` 是 chestRectOf 的返回值：标定点是「图宽/图高的百分比」，而滤镜挂在
     * 容器的子层上（尺寸 = 容器），所以这里统一换算成容器百分比再画。
     */
    function chestWarpMap(spot, box) {
      const span = 1 + CHEST_WARP_PAD * 2
      const W = box.hostW || box.width || 1
      const H = box.hostH || box.height || 1
      // 图在容器里的实际范围（0~1）
      const x0 = box.left / W
      const x1 = (box.left + box.width) / W
      const y0 = box.top / H
      const y1 = (box.top + box.height) / H
      const cx = x0 + spot.cx / 100 * (x1 - x0)
      const cy = y0 + spot.cy / 100 * (y1 - y0)
      const rx = spot.rx / 100 * (x1 - x0) * CHEST_WARP_SPREAD
      // 上下半径按 0.76 派生：和舞台那边同一条规则，不给第二处可调。
      const ry = spot.rx * 0.76 / 100 * (y1 - y0) * CHEST_WARP_SPREAD
      // 图自己的边缘（上下 6%、左右 6%）位移必须归零 —— 不归零就等于把图的边界
      // 也挪了，会和背景错开一条硬边（脚底、裙摆下沿最容易看出来）。
      const ex = Math.max(0.004, 0.06 * (x1 - x0))
      const ey = Math.max(0.004, 0.06 * (y1 - y0))
      const smooth = (t) => {
        const v = Math.min(1, Math.max(0, t))
        return v * v * (3 - 2 * v)
      }
      // smootherstep：0→1 且两端一阶、二阶导都为 0。用在纵向主衰减上，
      // 好处是「压缩最狠的地方」被挪到衰减带的正中间，避开了上下两条衣边。
      const smoothS = (t) => {
        const v = Math.min(1, Math.max(0, t))
        return v * v * v * (v * (v * 6 - 15) + 10)
      }
      const n = CHEST_WARP_N
      const canvas = document.createElement('canvas')
      canvas.width = n
      canvas.height = n
      const ctx = canvas.getContext('2d')
      if (!ctx) return ''
      const img = ctx.createImageData(n, n)
      for (let y = 0; y < n; y += 1) {
        // 贴图坐标 0~1 → 容器比例（滤镜区域比容器大一圈，两头各多 CHEST_WARP_PAD）
        const v = (y + 0.5) / n * span - CHEST_WARP_PAD
        const fadeY = smooth((v - y0) / ey) * smooth((y1 - v) / ey)
        const ty = Math.min(1, Math.abs((v - cy) / ry))
        // 纵向用 smootherstep：中心满幅、边缘归零，而且**两头的斜率都是 0**。
        // 不能用 sin 那种「边缘斜率最大」的形状 —— 那等于把压缩集中在边界上，
        // 边界正好压在裙腰那种高对比的衣边上，就会出现锯齿。
        const tall = smoothS(1 - ty)
        for (let x = 0; x < n; x += 1) {
          const u = (x + 0.5) / n * span - CHEST_WARP_PAD
          const fadeX = smooth((u - x0) / ex) * smooth((x1 - u) / ex)
          const tx = Math.min(1, Math.abs((u - cx) / rx))
          const wide = 1 - tx
          const field = wide * wide * (3 - 2 * wide) * tall * fadeX * fadeY
          const at = (y * n + x) * 4
          img.data[at] = 128
          img.data[at + 1] = Math.round(128 * (1 - field))
          img.data[at + 2] = 128
          img.data[at + 3] = 255
        }
      }
      ctx.putImageData(img, 0, 0)
      return canvas.toDataURL('image/png')
    }

    /** 每个角色一个稳定的滤镜 id。不能随机：随机 = 每次重渲染都新建一份滤镜。 */
    function chestWarpId(name) {
      return 'dsh-chest-warp-' + chestNameHash(name).toString(36)
    }

    /**
     * 这个角色胸口动画的相位 0~0.999。
     *
     * 上抬和微颤各乘自己的周期取负（`begin="-0.42s"`），所以「谁先谁后」两者独立 ——
     * 不会出现「抬到顶的时候正好也抖到顶」那种锁死的机械感。
     * 用的是和呼吸同一套名字哈希（`(hash >>> 20) % 1000`），只是不再经 CSS 变量中转。
     */
    function chestWarpPhase(name) {
      return ((chestNameHash(name) >>> 20) % 1000) / 1000
    }
    // 正在预取的地址：一次就够，别每个人每层都去要一遍
    const FIGURE_WARM = new Set()

    function figureStoreLoad() {
      if (FIGURE_STORE) return FIGURE_STORE
      try {
        const raw = window.localStorage.getItem(FIGURE_STORE_KEY)
        const parsed = raw ? JSON.parse(raw) : null
        FIGURE_STORE = parsed && typeof parsed === 'object' ? parsed : {}
      } catch (error) {
        void error
        FIGURE_STORE = {}
      }
      return FIGURE_STORE
    }

    /** 上一次落盘的那份图谱（刷新 / 重开界面时用它先把图画上） */
    function figureStoreGet(gameId) {
      const gid = String(gameId || '')
      if (!gid) return null
      const row = figureStoreLoad()[gid]
      if (!row || !row.figures || typeof row.figures !== 'object') return null
      if (!Object.keys(row.figures).length) return null
      // 套表一起带回来：不然刷新一下服装判定就瞎了（图还在，但不知道哪张对哪套）
      return { figures: row.figures, generic: row.generic || null, table: row.table || {}, version: -1, stored: true }
    }

    function figureStorePut(gameId, figures, generic, table) {
      const gid = String(gameId || '')
      // 空的绝不写：宁可留着上一份旧的，也不要把「这局没立绘」记下来
      if (!gid || !figures || !Object.keys(figures).length) return
      const store = figureStoreLoad()
      store[gid] = { at: Date.now(), figures, generic: generic || null, table: table || {} }
      const keys = Object.keys(store).sort((a, b) => (store[b].at || 0) - (store[a].at || 0))
      for (const key of keys.slice(FIGURE_STORE_MAX)) delete store[key]
      try {
        const text = JSON.stringify(store)
        if (text.length > FIGURE_STORE_BYTES) return
        window.localStorage.setItem(FIGURE_STORE_KEY, text)
      } catch (error) {
        // 配额满了、或者用户禁了存储：那就只留内存这份，不影响正文
        void error
      }
    }

    /**
     * 预取：图谱一到手，先把这个局会用到的立绘要一遍。
     *
     * 浏览器把图缓存住之后，下一句换情绪时 <img> 是「立刻就有」，
     * 不会再出现「先空一格 / 先一个圆圈，再换回立绘」。
     * 只取默认 / 平静这几档（一个人最多两张），并且总共不超过 24 张 ——
     * 一屏四个人、每人一张一百多 KB，够用也不会把带宽吃满。
     */
    function warmFigures(figures) {
      if (!figures) return
      if (typeof Image !== 'function') return   // 测试环境没有浏览器那套
      const api = uiNow()
      if (!api || typeof api.assetUrl !== 'function') return
      let budget = 24
      for (const name of Object.keys(figures)) {
        const slot = figures[name] || {}
        for (const mood of ['默认', '平静', 'neutral', 'calm']) {
          if (budget <= 0) return
          const rel = slot[mood]
          if (!rel) continue
          let url = ''
          try { url = api.assetUrl(rel) } catch { continue }
          if (!url || FIGURE_IMG_OK.has(url) || FIGURE_WARM.has(url)) continue
          FIGURE_WARM.add(url)
          budget -= 1
          const img = new Image()
          img.onload = () => { FIGURE_IMG_OK.add(url) }
          // 预取失败不算数：真用到的时候 FigureBox 还会按正常流程重试
          img.onerror = () => { FIGURE_WARM.delete(url) }
          img.src = url
        }
      }
    }

    /**
     * 素材库写完了（传 / 删 / 换档 / 改名 / 从 _inbox 收进来）。
     *
     * 不喊这一声的话，正文只能等到「换局」才会重新问宿主要图谱：本地缓存按 gameId
     * 命中就直接用，连请求都不发。表现就是「素材页里明明有新图，正文还是圆圈 / 还是旧脸」，
     * 而且历史楼层和当前楼层一样，都不会变。
     */
    function invalidateFigures() {
      FIGURE_VERSION += 1
      GENERIC_POOL = null
      // 不删内存里那一份：重取回来之前，旧图仍然是对的（只是可能少了新传的那张），
      // 比把整台人换成圆圈好。版本号对不上就会自动重取。
      for (const fn of Array.from(FIGURE_WATCHERS)) {
        try { fn(FIGURE_VERSION) } catch (error) { /* 某一层坏了不影响别人 */ }
      }
    }

    function usePluginFigures(gameId) {
      const gid = String(gameId || '')
      // 首帧就用得上：内存里这一局的 → 上一回落盘的 → 都没有才空着等宿主
      const [entry, setEntry] = useState(() => FIGURE_MAPS.get(gid) || figureStoreGet(gid))
      const [version, setVersion] = useState(FIGURE_VERSION)
      // 每一层都开着耳朵：素材页一喊，全楼层一起重取（历史楼层也算）
      useEffect(() => {
        const listen = next => setVersion(next)
        FIGURE_WATCHERS.add(listen)
        return () => { FIGURE_WATCHERS.delete(listen) }
      }, [])
      // 换局了：先把「这一局」的旧档端上来。否则新局的首帧还挂着上一局的人名，
      // 那段空窗期台上全是圆圈。
      useEffect(() => {
        setEntry(FIGURE_MAPS.get(gid) || figureStoreGet(gid))
      }, [gid])
      useEffect(() => {
        const live = FIGURE_MAPS.get(gid)
        // 这一版素材已经问过了：直接用，不再打扰宿主
        if (live && live.version === version) { setEntry(live); return undefined }
        if (!host) return undefined
        let alive = true
        const jobKey = gid + '#' + version
        if (!FIGURE_JOBS.has(jobKey)) {
          FIGURE_JOBS.set(jobKey, host.call('figures', { gameId: gid }).then(result => {
            // 绑定的槽要传进去当保护名单：不然「阿明」会被并进「阿明·示例」，绑来的脸当场丢
            const figures = mergeFigureSlots(
              (result && result.figures) || {},
              aliasesFor(gid),
              new Set(Object.keys((result && result.bound) || {})),
            )

            const generic = (result && result.generic) || null
            // 服装套表（套名 → 出现在哪些地点）。认不到卡时后端会退回通用库那份
            const table = (result && result.table && typeof result.table === 'object') ? result.table : {}
            // 空图谱不当真：宿主刚起来时卡片可能还没认领，扫出来就是空的。
            // 旧版把这份空表当成「这局没立绘」一直缓存着，台上的人就永远是一个字。
            if (!Object.keys(figures).length && (FIGURE_MAPS.has(gid) || figureStoreGet(gid))) {
              return { skipped: true }
            }
            return { figures, generic, table, version }
          }))
          // 只留最近几次：一局开着不动，版本号也会一直涨
          if (FIGURE_JOBS.size > 8) FIGURE_JOBS.delete(FIGURE_JOBS.keys().next().value)
        }
        FIGURE_JOBS.get(jobKey)
          .then(job => {
            if (!job) return
            if (job.skipped) {
              // 这一次不算数，让后面的楼层还能再问
              FIGURE_JOBS.delete(jobKey)
              return
            }
            if (job.generic) GENERIC_POOL = job.generic
            FIGURE_MAPS.set(gid, job)
            figureStorePut(gid, job.figures, job.generic, job.table)
            if (!alive) return
            setEntry(job)
          })
          .catch(() => {
            // 这一次失败了就丢掉，下次（或下一层）还能再问
            FIGURE_JOBS.delete(jobKey)
          })
        return () => { alive = false }
      }, [gid, version])
      // 图谱到手先把默认立绘预取一遍：换表情时不再「空一格 → 变回立绘」
      useEffect(() => {
        if (entry && entry.figures) warmFigures(entry.figures)
      }, [entry])
      // 返回 { figures, table }：table 是服装套表，调用方拿它算「这一层穿哪套」。
      // 空的时候给同一个常量，免得每次渲染都换个新对象、把下游的 useMemo 全吹掉。
      return {
        figures: (entry && entry.figures) || NO_FIGURES,
        table: (entry && entry.table) || NO_OUTFIT_TABLE,
      }
    }

    // ---------- 名字里就写着性别的人（2.10.5） ----------
    //
    // 变量里没有、卡里也没有的角色（模型只在正文里起个称呼：「短发的女孩」「老仆人」），
    // 性别表里查不到，于是掉进「不知道性别」→ 通用档，甚至抽到男脸。
    // 这类称呼本身已经把性别写在字面上，先从称呼里读，读不到再当不知道。
    //
    // 词表与配音插件 2.3.5 的 FEMALE_WORDS / MALE_WORDS **逐字一致**：
    // 同一个「短发的女孩」在两个插件里必须是同一个性别，不然会出现「女声配男脸」。
    // 改这里就去看一眼 dsh-tavern-voice/index.mjs，两边一起改。

    /** 名字里出现这些词，基本就是女的。按「命中词越长越可信」比，长的赢 */
    const FEMALE_WORDS = [
      '女孩', '女孩儿', '少女', '姑娘', '女子', '女生', '女人', '女的', '女仆', '女佣', '侍女', '女侍',
      '女官', '女学生', '女同学', '女教师', '女老师', '女侠', '女将', '女兵', '女童', '女婴', '女主角',
      '小姐', '女士', '夫人', '太太', '婆婆', '阿姨', '大妈', '大婶', '婶子', '姐姐', '妹妹', '母亲', '妈妈',
      '外婆', '奶奶', '姥姥', '公主', '女王', '老板娘', '婆娘', '妇人', '老妇', '修女', '圣女', '学姐', '学妹',
    ]

    /** 这些词是男的 */
    const MALE_WORDS = [
      '男孩', '男孩儿', '少年', '男子', '男生', '男人', '男的', '男仆', '男佣', '男学生', '男同学',
      '男教师', '男老师', '男童', '男婴', '男主角', '先生', '老爷', '大叔', '大爷', '大伯', '伯父',
      '哥哥', '弟弟', '父亲', '爸爸', '爷爷', '外公', '王子', '国王', '学长', '学弟', '修士', '神父',
      '老仆', '老管家', '伙计', '小子', '后生', '汉子', '大汉', '青年男子', '老翁', '老头',
    ]

    /**
     * 从称呼本身猜性别。只认很硬的词，拿不准就返回空
     * —— 宁可掉「通用」档，也不要给一个女孩塞男脸。
     */
    function nameGenderHint(speaker) {
      const name = String(speaker || '').trim()
      if (!name || name.length > 40) return ''
      let female = 0
      let male = 0
      for (const word of FEMALE_WORDS) if (name.includes(word) && word.length > female) female = word.length
      for (const word of MALE_WORDS) if (name.includes(word) && word.length > male) male = word.length
      // 「女装少爷」这种两边都沾的，谁长算谁；一样长就当没说
      if (female > male) return '女'
      if (male > female) return '男'
      return ''
    }

    /** 一个人的性别：变量里写了就听变量（正文写简称、变量存全名，先对齐再取），没写就看称呼 */
    function genderOf(genders, name) {
      const who = String(name || '').trim()
      if (!who) return ''
      const table = genders && typeof genders === 'object' ? genders : {}
      const value = table[who] || table[canonicalName(Object.keys(table), who)] || ''
      return String(value || '').trim() || nameGenderHint(who)
    }

    /* ---------- 路人立绘标签（2.56.0） ----------
     *
     * 以前没专属立绘的临时路人只按「性别 + 名字哈希」随机抽一张：写「白发苍苍的老人」，
     * 库里明明有老人图，照样可能抽到学生 / 青年脸。现在按标签挑：
     *   · 图上的标签：素材库路人池文件名自动拆（`中国_人类_学生_青年_01.webp`，
     *     老的 `人类学生01.webp` 也认），素材页可手动覆盖；词表由后端随 /figures 下发；
     *   · 这个人的样子：模型标注里的 `look`（只给没专属立绘的临时路人）→ 没有就看称呼本身；
     *   · 这是什么世界 / 哪儿：`look` 里的世界 + 照抄的区域原词 → 这一层地点 / 场景线索 → 卡默认设定。
     * 规则（2026-12-16 定稿）：
     *   · 年龄锁死：两边都写了又对不上直接排除；图上没标年龄算未定，先找标对的，没有才用它；
     *   · 题材 / 地域 / 种族明确冲突排除，身份只加分；没标 = 通用；
     *   · 同分按名字哈希固定一张；同一局第一次给了哪张就记住（localStorage `dsh-breeze-look`），
     *     翻页 / 下一层 / 回看旧层都不换脸。
     * 跟后端 look.mjs 是同一套词表和分类（浏览器 import 不了 .mjs），
     * 由 测试用例 逐条锁死；改一边必须改另一边。
     */
    const LOOK_STORE_KEY = 'dsh-breeze-look'
    let LOOK_CURRENT = null      // 当前渲染的这一层：{ gameId, turn, looks:[{name,look}], place, scene, region }
    let LOOK_FACES = null        // localStorage 缓存：{ [gameId]: { [名字键]: 图的相对地址 } }
    let LOOK_INDEX = null        // { vocab, index } 词表摊平后的表面词表（按长度从长到短）

    /* ---------- 新命名规范拆段（2.56.2）：题材_地域_种族_身份_年龄_编号 ----------
     * 例如 游戏世界_一区_人类_黑客_青年_01.webp、现代_学校_人类_学生_青年_01.webp；
     * 地域留空是双下划线：现代__人类_主妇_中年_01.webp。
     * 六段拆不出来（老命名 卫兵01.webp / 人类学生01.webp）→ null，界面照旧显示原名。
     * 跟后端的命名配套；新加题材词要同步这里。
     */
    const LOOK_NAME_WORLDS = ['现代', '游戏世界']
    const LOOK_NAME_AGES = ['儿童', '少年', '青年', '中年', '老年']
    function lookNameParts(file) {
      const base = String(file || '').split(/[\\/]/).pop().replace(/\.[^.]+$/, '')
      const parts = base.split('_')
      if (parts.length !== 6) return null
      const world = parts[0].trim()
      const region = parts[1].trim()
      const race = parts[2].trim()
      const kind = parts[3].trim()
      const age = parts[4].trim()
      const no = parts[5].trim()
      if (LOOK_NAME_WORLDS.indexOf(world) < 0) return null
      if (!race || !kind) return null
      if (LOOK_NAME_AGES.indexOf(age) < 0) return null
      if (!/^\d+$/.test(no)) return null
      return { world, region, race, kind, age, no }
    }

    /**
     * 背景「配给这一层」会自动填哪些别名（2.56.5）：
     * 这一层的 具体位置 → 地点 → 场景，去空去重（至少 2 个字，别名匹配也只要 2 字以上）。
     *
     * 为什么要有这一条：用户不想手敲那串关联词 —— 点一下按钮就把这一层的叫法全填好。
     * 区域（克雷登）**不填**：它太粗，会把别的克雷登地点也抢走；真要再手动补进别名框。
     */
    function sceneBindWords(scene) {
      const words = []
      if (!scene || typeof scene !== 'object') return words
      for (const raw of [scene.spot, scene.place, scene.scene]) {
        const word = String(raw || '').trim()
        if (word.length >= 2 && !words.includes(word)) words.push(word)
      }
      return words
    }

    function lookEmptyTags() {
      return { kind: [], age: [], race: [], world: [], region: [] }
    }

    const STOP_CHARS = new Set(['的', '了', '和', '与', '在', '是', '个', '位', '名', '群', '们', '着', '地', '得', '之', '及', '或', '等', '一', '些'])

    function lookPushTag(tags, cat, canon) {
      const text = String(canon || '').trim()
      if (!text) return
      // 认不出的连续片段算「自定义身份词」：单字（「的」「甲」）、或整段都是
      // 「一名 / 一个 / 这位」这种虚词碎片的，不当身份词（跟 look.mjs 的 pushTag 同一套）
      if (cat === 'kind') {
        if (text.length < 2) return
        if ([...text].every(ch => STOP_CHARS.has(ch))) return
      }
      const row = tags[cat]
      if (row && row.indexOf(text) < 0) row.push(text)
    }

    function lookIndexOf(vocab) {
      if (LOOK_INDEX && LOOK_INDEX.vocab === vocab) return LOOK_INDEX.index
      const index = []
      const cats = (vocab && vocab.cats) || {}
      for (const cat of ['age', 'race', 'world', 'region']) {
        const table = cats[cat] || {}
        for (const canon of Object.keys(table)) {
          const surfaces = [canon].concat(Array.isArray(table[canon]) ? table[canon] : [])
          for (const surface of surfaces) {
            const key = String(surface || '').toLowerCase()
            if (key) index.push({ key, cat, canon })
          }
        }
      }
      const seen = new Set()
      for (const word of (vocab && vocab.kind) || []) {
        const text = String(word || '')
        const key = text.toLowerCase()
        if (!key || seen.has(key)) continue
        seen.add(key)
        index.push({ key, cat: 'kind', canon: text })
      }
      index.sort((a, b) => b.key.length - a.key.length || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      LOOK_INDEX = { vocab, index }
      return index
    }

    function lookScanChunk(chunk, index) {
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

    /** 一段文字（逗号 / 空格分开的短词）→ 标签。跟 look.mjs 的 lookParse 同一套 */
    function lookParseWords(text, vocab) {
      const index = lookIndexOf(vocab)
      const tags = lookEmptyTags()
      const chunks = String(text || '').split(/[\s,，、;；:：|/\\]+/)
      for (const chunk0 of chunks) {
        const chunk = chunk0.trim().replace(/[0-9０-９]+$/g, '')
        if (!chunk) continue
        for (const hit of lookScanChunk(chunk, index)) lookPushTag(tags, hit.cat, hit.canon)
      }
      return tags
    }

    /** 地点 / 场景文字 → 这一层在什么世界、什么地域（跟 look.mjs 的 lookPlace 同一套） */
    function lookPlaceWords(text, vocab) {
      const index = lookIndexOf(vocab)
      const tags = lookEmptyTags()
      const raw = String(text || '')
      for (const hit of lookScanChunk(raw, index)) {
        if (hit.cat === 'world' || hit.cat === 'region') lookPushTag(tags, hit.cat, hit.canon)
      }
      const low = raw.toLowerCase()
      const cues = (vocab && vocab.placeCues) || {}
      for (const world of Object.keys(cues)) {
        const words = Array.isArray(cues[world]) ? cues[world] : []
        for (const word of words) {
          if (word && low.includes(String(word).toLowerCase())) {
            lookPushTag(tags, 'world', world)
            break
          }
        }
      }
      return { world: tags.world, region: tags.region }
    }

    function lookTagsFor(pool, url) {
      const row = pool && pool.tags && typeof pool.tags === 'object' ? pool.tags[url] : null
      return row && typeof row === 'object' ? row : null
    }

    /**
     * 这个路人该长什么样 / 在哪：有效语境 = 模型 look（或称呼本身）> 这一层地点线索 > 卡默认设定。
     * 返回 { kind, age, race, world, region } 五组，全是数组。
     */
    function lookContextOf(who, pool) {
      const vocab = pool && pool.vocab ? pool.vocab : {}
      const cur = LOOK_CURRENT && String(LOOK_CURRENT.gameId || '') === String((pool && pool.gameId) || '') ? LOOK_CURRENT : null
      const placeText = cur ? [cur.place, cur.scene, cur.region].filter(Boolean).join(' ') : ''
      const place = lookPlaceWords(placeText, vocab)
      const card = (pool && pool.card) || {}
      const sceneWorld = place.world.length ? place.world : (card.world ? [String(card.world)] : [])
      const sceneRegion = place.region.length ? place.region : (card.region ? [String(card.region)] : [])
      let own = lookEmptyTags()
      const looks = cur && Array.isArray(cur.looks) ? cur.looks : []
      for (const item of looks) {
        if (!item || !item.name) continue
        if (!fxSamePerson(item.name, who)) continue
        own = lookParseWords(item.look, vocab)
        // look 里照抄的地名 / 游戏地图 / 服务器原词也参与推断（「新手村」→ 游戏世界）
        const cues = lookPlaceWords(item.look, vocab)
        for (const word of cues.world) if (own.world.indexOf(word) < 0) own.world.push(word)
        for (const word of cues.region) if (own.region.indexOf(word) < 0) own.region.push(word)
        break
      }
      // 没有 look（或一个词都没认出来）→ 从称呼本身找：「老人」「学生甲」「服务员」
      if (!own.age.length && !own.race.length && !own.world.length && !own.region.length && !own.kind.length) {
        own = lookParseWords(String(who || ''), vocab)
      }
      return {
        kind: own.kind,
        age: own.age,
        race: own.race,
        world: own.world.length ? own.world : sceneWorld,
        region: own.region.length ? own.region : sceneRegion,
      }
    }

    /**
     * 一张图对这个人的标签合不合格：{ ok, score, cost }。
     *   · 年龄锁死：两边都写了又对不上 → ok:false（cost 4）
     *   · 题材不同组 / 地域不同处 / 种族对不上 → ok:false
     *   · 非人种族只在奇幻 / 科幻 / 游戏世界出场（或描写里明确点了这个种族）
     *   · 身份只加分不排除（4 分）；年龄 2、种族 2、地域 1、题材 1
     */
    function lookJudge(tags, ctx, vocab) {
      const t = tags && typeof tags === 'object' ? tags : {}
      const arr = value => (Array.isArray(value) ? value : [])
      const overlap = (a, b) => arr(a).some(x => arr(b).indexOf(x) >= 0)
      const groupsOf = worlds => arr(worlds).map(w => (vocab.worldGroup || {})[w] || '').filter(Boolean)
      let cost = 0
      let ok = true
      const ageBad = ctx.age.length > 0 && arr(t.age).length > 0 && !overlap(ctx.age, t.age)
      if (ageBad) { ok = false; cost += 4 }
      const ctxGroups = groupsOf(ctx.world)
      const tGroups = groupsOf(t.world)
      const worldBad = ctxGroups.length > 0 && tGroups.length > 0 && !tGroups.some(g => ctxGroups.indexOf(g) >= 0)
      if (worldBad) { ok = false; cost += 2 }
      const regionBad = ctx.region.length > 0 && arr(t.region).length > 0 && !overlap(ctx.region, t.region)
      if (regionBad) { ok = false; cost += 1 }
      const raceBad = ctx.race.length > 0 && arr(t.race).length > 0 && !overlap(ctx.race, t.race)
      if (raceBad) { ok = false; cost += 2 }
      const nonHuman = arr(vocab.nonHuman)
      const tNonHuman = arr(t.race).some(r => nonHuman.indexOf(r) >= 0)
      if (tNonHuman) {
        const allowed = arr(vocab.nonHumanWorlds)
        // 以这一层的世界为准（地点 / 卡默认 / look）；一层没认出来时才看图自己标的世界。
        // 不能把图自己标的奇幻算进去——现实街头写「精灵」，尾巴不能自己给自己放行。
        const worlds = ctxGroups.length ? ctxGroups : tGroups
        if (!worlds.some(w => allowed.indexOf(w) >= 0)) { ok = false; cost += 2 }
      }
      const score = (overlap(ctx.kind, t.kind) ? 4 : 0)
        + (overlap(ctx.age, t.age) ? 2 : 0)
        + (overlap(ctx.race, t.race) ? 2 : 0)
        + (overlap(ctx.region, t.region) ? 1 : 0)
        + (overlap(ctx.world, t.world) ? 1 : 0)
      return { ok, score, cost }
    }

    /** 从这一档的候选里挑一张。全被排除 → 退「最少冲突」的（中性图 cost=0 会胜出），不硬塞明显错的 */
    function lookPickUrl(list, ctx, pool, hashKey) {
      const vocab = pool.vocab || {}
      const ranked = []
      for (const url of list) {
        const tags = lookTagsFor(pool, url)
        if (!tags) { ranked.push({ url, score: 0, hasAge: false }); continue }
        const judged = lookJudge(tags, ctx, vocab)
        if (!judged.ok) continue
        ranked.push({ url, score: judged.score, hasAge: Array.isArray(tags.age) && tags.age.length > 0 })
      }
      let rows = ranked
      if (ctx.age.length) {
        // 年龄锁死：先只在「明确标了对的年龄」里选；一张都没有才轮到「年龄未定」的图
        const aged = ranked.filter(row => row.hasAge)
        if (aged.length) rows = aged
      }
      if (!rows.length) {
        let least = Infinity
        for (const url of list) {
          const tags = lookTagsFor(pool, url)
          const cost = tags ? lookJudge(tags, ctx, vocab).cost : 0
          if (cost < least) least = cost
        }
        rows = list.filter(url => {
          const tags = lookTagsFor(pool, url)
          return (tags ? lookJudge(tags, ctx, vocab).cost : 0) === least
        }).map(url => ({ url, score: 0 }))
      }
      if (!rows.length) return ''
      let best = -Infinity
      for (const row of rows) if (row.score > best) best = row.score
      const top = rows.filter(row => row.score === best).map(row => row.url)
      let hash = 2166136261
      for (const char of hashKey) {
        hash ^= char.codePointAt(0)
        hash = Math.imul(hash, 16777619) >>> 0
      }
      return top[hash % top.length]
    }

    function lookFaceStore() {
      if (LOOK_FACES) return LOOK_FACES
      try { LOOK_FACES = JSON.parse(window.localStorage.getItem(LOOK_STORE_KEY) || '{}') || {} } catch { LOOK_FACES = {} }
      return LOOK_FACES
    }

    /** 这一局给这个路人定过的脸（第一次给了哪张就一直是哪张） */
    function lookFaceStored(gameId, key) {
      const gid = String(gameId || '')
      if (!gid || !key) return ''
      const row = lookFaceStore()[gid]
      const url = row && typeof row === 'object' ? row[key] : ''
      return typeof url === 'string' ? url : ''
    }

    function lookFaceRemember(gameId, key, url) {
      const gid = String(gameId || '')
      if (!gid || !key || !url) return
      try {
        const all = lookFaceStore()
        const row = all[gid] && typeof all[gid] === 'object' ? { ...all[gid] } : {}
        if (row[key] === url) return
        row[key] = url
        const names = Object.keys(row)
        for (const name of names.slice(0, Math.max(0, names.length - 80))) delete row[name]
        all[gid] = row
        const gids = Object.keys(all)
        for (const id of gids.slice(0, Math.max(0, gids.length - 12))) delete all[id]
        window.localStorage.setItem(LOOK_STORE_KEY, JSON.stringify(all))
      } catch { /* 存不了只影响翻页稳定，画面照常 */ }
    }

    /**
     * 临时角色立绘：正文里冒出来、还没进变量的路人用哪张。
     * 按名字算哈希取一张，同一个名字永远同一张脸，翻页不会换人。
     * 来源是库里的「路人」这一类（本卡 → _shared），老目录 `assets/立绘/通用` 仍然兜底。
     * 取图顺序：
     *   知道性别（变量写了，或称呼里就带着「女孩」「少年」）→ 男/女 那一档 → 通用档 → 根目录
     *   实在不知道 → 通用档 → 根目录 → 男+女 混着用
     * 只往 男/ 里丢过一张的时候，路人照样能拿到脸，不至于还是圆圈。
     */
    function genericFigure(name, gender) {
      const pool = GENERIC_POOL
      if (!pool || !name) return ''
      const api = uiNow()
      if (!api || typeof api.assetUrl !== 'function') return ''
      const listOf = value => (Array.isArray(value) ? value : [])
      const all = listOf(pool.all)
      const any = listOf(pool['通用'])
      const male = listOf(pool['男'])
      const female = listOf(pool['女'])
      const key = String(gender || '').trim()
      // 写法放宽：变量里可能写「女 / 女性 / female / ♀」，都算数。
      // ⚠️ 这套口径跟 library.mjs 的 `normalizeGender` 是同一份（后端把三层
      // 性别来源归一后再下发，正常走到这里已经是「男 / 女」），
      // 靠 测试用例 逐条比对锁死 —— 改一边就去看另一边。
      const isFemale = /^(女|女性|女的|女生|女人|姑娘|female|f|♀|girl|woman)$/i.test(key)
      const isMale = /^(男|男性|男的|男生|男人|male|m|♂|boy|man)$/i.test(key)
      let list = []
      if (isMale || isFemale) {
        list = isMale ? male : female
        // 这一性别没图：先用「通用」档，再退回根目录（总比圆圈好）
        if (!list.length) list = any.length ? any : all
      } else {
        list = any.length ? any : (all.length ? all : male.concat(female))
      }
      if (!list.length) return ''
      // 哈希键用「基名」：同一个人被写成「维尔玛」和「维尔玛·凯恩」时，
      // 两页的字面量不同，取模就落到不同的脸上 —— 翻一页换一张脸，看着像换了个人。
      // 只切掉「·姓氏」那一段（aliasOf 的规则），别的名字不受影响。
      const hashKey = aliasOf(name) || String(name)
      // 2.56.0：有词表 + 标签时按标签挑（年龄锁死 / 题材地域种族冲突排除 / 身份加分 / 同局记住）；
      // 没有（老缓存 / 测试里的假池子）就退回原来按名字哈希 —— 行为跟以前一样。
      if (pool.vocab && pool.tags && typeof pool.tags === 'object') {
        const gameId = String(pool.gameId || (LOOK_CURRENT && LOOK_CURRENT.gameId) || '')
        const kept = lookFaceStored(gameId, hashKey)
        if (kept && list.indexOf(kept) >= 0) return api.assetUrl(kept)
        const ctx = lookContextOf(name, pool)
        const picked = lookPickUrl(list, ctx, pool, hashKey)
        if (picked) {
          lookFaceRemember(gameId, hashKey, picked)
          return api.assetUrl(picked)
        }
      }
      let hash = 2166136261
      for (const char of hashKey) {
        hash ^= char.codePointAt(0)
        hash = Math.imul(hash, 16777619) >>> 0
      }
      return api.assetUrl(list[hash % list.length])
    }

    /** 立绘地址：情绪 → 情绪组 → neutral → 平静 → 默认 → 目录里随便一张 */
    /* ---------- 服装套：这一层该穿哪套（2.37.0） ----------
     *
     * 跟 library.mjs 的 normSceneKey / outfitForTurn **逐字一致**，由
     * 测试用例 逐条比对锁死。前端没法 import 后端那份
     * （那边 import 了 node:fs，浏览器里跑不了），所以只能抄。
     * 改任何一边都要改另一边 —— 这跟 stagePresent 那两份实现是同一个约束。
     */
    const OUTFIT_STORE_KEY = 'dsh-breeze-outfit'
    /** 空图谱 / 空套表用同一个常量：引用稳定，下游的 useMemo 不会被无谓地重算 */
    const NO_FIGURES = {}
    const NO_OUTFIT_TABLE = {}

    function outfitNorm(text) {
      return String(text || '')
        .toLowerCase()
        .replace(/[\s·・\-_—~～:：,，.。、/\\()[\]{}"'`!！?？*#+]+/g, '')
    }

    /** 地点词被这一层的地点包住就算命中，命中的词越长越优先。认不出返回空串 */
    function outfitForTurn(here, table) {
      const haystack = outfitNorm([here.place, here.scene, here.region].filter(Boolean).join(' '))
      if (!haystack) return ''
      let best = ''
      let bestLen = 0
      for (const [name, words] of Object.entries(table && typeof table === 'object' ? table : {})) {
        for (const word of Array.isArray(words) ? words : []) {
          const key = outfitNorm(word)
          // 单字词太容易到处命中（「家」会撞上「国家」），一律不认
          if (key.length < 2) continue
          if (!haystack.includes(key)) continue
          if (key.length > bestLen) { bestLen = key.length; best = String(name) }
        }
      }
      return best
    }

    /**
     * 套的「大类」：`外出01` / `外出02` 都是**外出**那一类的第几件。
     *
     * 用户的原话：「外出01 和外出 其实都是外出的状态……他的大类应该都是属于外出」。
     * 尾号（`01` / `2` / `_3`）只表示同类的第几套，不是一个新场合 ——
     * 当成不同场合的话，套名带个 01 就永远被当成「另一类」，换装永远轮不到它。
     *
     * 与 library.mjs 的 outfitGroupOf **逐字一致**，由 测试用例 锁着。
     */
    function outfitGroupOf(name) {
      const text = String(name || '').trim()
      if (!text) return ''
      const bare = text.replace(/[\s_-]*\d+$/, '').trim()
      return bare || text
    }

    /**
     * 「整层口径」的套名（上一层收尾 / outfitLast / 整层兜底）→ 交给每个人之前先归大类（2.55.27）。
     *
     * 为什么不能原样往下传：整层那份是按**所有人的图谱并起来**挑的。这局第 2 层挑出来是
     * `外出01`（库里有这套的是 小李 / 小芳），第 3 层等待期把它原样发给每个人 ——
     * 小红 / 达莉亚只有 `外出`，`resolveOutfitName` 见「点名具体一套」就原样放行，
     * `pluginFigureHit` 找不到 `外出01:` 开头的图 → 掉回默认套（常服）。
     * 归成 `外出` 后由每个人自己的图谱挑她真有的那套（小红→外出、小芳→外出01 沿用）。
     * 模型这一行点名的（outfitRowAt）和手动钉住的（outfitForce）不经过这里：那两样是明说的。
     */
    function outfitWishOf(name) {
      return name ? outfitGroupOf(name) : ''
    }

    /**
     * 套表（套名 → 地点词）按大类合并：组里任意一套写了地点词，整组都认那些词。
     * 与 library.mjs 的 groupOutfitTable 逐字一致（同一份 parity 测试锁着）。
     */
    function groupOutfitTable(table) {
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

    /**
     * 第一版**固定的服装类别**（2.55.0）。与 library.mjs 的 OUTFIT_KINDS 逐字一致，
     * 由 测试用例 锁着 —— 改一边不改另一边，素材页和提示词就说的不是一回事。
     *
     * 界面上的意义：这 9 个格子**永远在**（哪怕 0 张图）。以前芯片只列「库里已经有图的」，
     * 空类一个字都不显示，用户根本不知道还能传哪几种衣服。
     */
    const OUTFIT_KINDS = [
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

    /**
     * 这一类里的下一套叫什么。与 library.mjs 逐字一致（parity 测试锁着）。
     * 裸名不占编号：`正装` 的下一套是 `正装01`；`外出`+`外出01` 的下一套是 `外出02`。
     */
    function nextOutfitName(group, existing) {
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
     * 这个人**实际有图**的套，按大类分组：`{ 外出: ['外出', '外出01'] }`。
     * 只算她真有图的 —— 挑到一套她没有的，舞台会退回默认套，等于白挑。
     */
    function outfitVariantsOf(slot) {
      const out = {}
      for (const key of Object.keys(slot || {})) {
        const at = key.indexOf(':')
        if (at <= 0) continue
        const outfit = key.slice(0, at)
        const group = outfitGroupOf(outfit)
        const row = out[group] || (out[group] = [])
        if (!row.includes(outfit)) row.push(outfit)
      }
      for (const row of Object.values(out)) row.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
      return out
    }

    /** 「层号 + 人名」→ 变体下标。同一层同一人永远同一套（翻页回看不该换衣服） */
    function outfitSeedIndex(seed, size) {
      if (size <= 1) return 0
      const text = String(seed || '')
      let hash = 2166136261
      for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i)
        hash = Math.imul(hash, 16777619) >>> 0
      }
      return hash % size
    }

    /**
     * 一个「大类的名字」→ 这一层具体穿哪一套。四档，顺序不能换：
     *   ① 点名了具体某一套（`外出01`）→ 就用它（人 / 模型说了算）
     *   ② 她这一类下只有一套有图 → 就是它
     *   ③ 上一次穿的就是这一类里的 → **沿用**（同一次出门不该一句话换一身）
     *   ④ 刚进这一类 → 用「这一组上一次那套的下一套」，所以连着两次出门不会是同一套
     *
     * 第 ④ 条的历史存在 localStorage 的 `byGroup` 里，由**最新一层**落地时更新。
     * 不用随机数：同一层来回翻页必须看到同一套。
     */
    function resolveOutfitName(name, opts = {}) {
      const want = String(name || '')
      if (!want) return ''
      const group = outfitGroupOf(want)
      if (want !== group) return want
      const variants = (opts.variants || {})[group] || []
      if (!variants.length) return want
      if (variants.length === 1) return variants[0]
      const last = String(opts.last || '')
      if (opts.keepLast !== false && last && variants.includes(last)) return last
      const byGroup = opts.byGroup || {}
      const prev = String(byGroup[group] || '')
      if (prev && variants.includes(prev)) return variants[(variants.indexOf(prev) + 1) % variants.length]
      return variants[outfitSeedIndex(opts.seed, variants.length)]
    }

    /**
     * 按这一行的「第几次穿这一类」（occ，2.56.9）挑具体哪一套。
     *
     * 模型行只写大类（外出 / 居家）时，原来靠全局状态 `last` / `byGroup`：
     * 下一层按地点换了类（车站回客厅 → 居家），上一层的 外出 行再渲染就被轮成 外出01，
     * 同一个场合里前后两层换了一套（真数据：第 8 / 9 层小芳）。改成按 occ 取：
     * 同一段连续同类 occ 不变 → 每层固定同一套；换一次场合 occ 加一 → 轮下一套；
     * 跟看不看最新层、别人换没换类都无关，回看旧层也稳定。
     * occ 没有（老数据 / 后端没算）→ 照旧走 resolveOutfitName。
     */
    function resolveRowOutfit(own, occ, opts = {}) {
      const want = String(own || '')
      if (!want) return ''
      const group = outfitGroupOf(want)
      const n = Number(occ) || 0
      if (want === group && n > 0) {
        const list = (opts.variants || {})[group] || []
        if (list.length) return list[(n - 1) % list.length]
      }
      return resolveOutfitName(want, opts)
    }

    /**
     * 每一局记四样东西：`last`（上一次认出的套，用来「认不出就沿用」）、
     * `force`（控制台手动钉的那套，压过一切自动判断）、
     * `byGroup`（大类 → 这一组上一次穿过的那套，用来轮换）。
     * 键必须带局号 —— 两个对话来回切时不能串（这条踩过五次）。
     */
    function outfitStateGet(gameId) {
      const gid = String(gameId || '')
      const empty = { last: '', force: '', byGroup: {} }
      if (!gid) return empty
      try {
        const all = JSON.parse(window.localStorage.getItem(OUTFIT_STORE_KEY) || '{}') || {}
        const row = all[gid] || {}
        const byGroup = row.byGroup && typeof row.byGroup === 'object' ? row.byGroup : {}
        return { last: String(row.last || ''), force: String(row.force || ''), byGroup }
      } catch { return empty }
    }

    function outfitStatePut(gameId, patch) {
      const gid = String(gameId || '')
      if (!gid) return
      try {
        const all = JSON.parse(window.localStorage.getItem(OUTFIT_STORE_KEY) || '{}') || {}
        all[gid] = { ...(all[gid] || {}), ...patch }
        // 只留最近 12 局，别把 localStorage 撑爆
        const keys = Object.keys(all)
        for (const key of keys.slice(0, Math.max(0, keys.length - 12))) delete all[key]
        window.localStorage.setItem(OUTFIT_STORE_KEY, JSON.stringify(all))
      } catch { /* 存不了就只影响「沿用」，画面照常 */ }
    }

    /* ---------- 换层沿用：新楼层在等的时候先照上一层画（2.55.22） ----------
     *
     * 用户报障：「换装、BGM 和背景默认不是沿用上一楼层最后的，新楼层生成等待的时候有点突兀。」
     *
     * 查下来三处都是同一个原因：新楼层刚出现那几十秒里，它**手上还没有属于这一层的信息** ——
     * 正文还在流（`useSceneInfo` 收到 `skip` 直接给 EMPTY_SCENE）、后台结算没跑完、换装/配乐
     * 计划更晚才落盘。这三处各自退回自己的兜底：
     *   · 背景：`info.bg` 空 → 整块舞台没图（或退回默认.jpg），看起来像画面掉了；
     *   · 立绘：`outfitAuto` 空、`outfitLast` 也没有 → 全台换回默认套（常服）；
     *   · 音乐：计划为空就落到「按地点 + 情绪挑」的老算法，地点空着 → 另起一首，
     *     等计划回来再换回去，一露面连跳两次。
     *
     * 解法：记一份「每一层**收尾时**是什么样」，新楼层在拿到自己的结论之前先照着它画。
     * 三处共用同一份记录，判据也共用一个（`settledHere`：这一层的地点落没落地）。
     * 只记收尾那一份、不记「当前翻到哪一拍」—— 下一层要接的是上一层的结局。
     */
    const LAST_LOOK_KEY = 'dsh-breeze-last-look'
    const LAST_LOOK = new Map()      // '局号:层' → { turn, bg, outfit, outfits }
    const LAST_LOOK_MAX = 40         // 内存里最多留几层（一晚上翻几十层也够）
    /** 把「每个人上一套」理干净：只留非空的「人名 → 套名」。2.55.28 */
    function cleanLookOutfits(map) {
      const out = {}
      if (!map || typeof map !== 'object') return out
      for (const [who, outfit] of Object.entries(map)) {
        const name = String(who || '').trim()
        const value = String(outfit || '').trim()
        if (name && value) out[name] = value
      }
      return out
    }
    /** 换装表的内容指纹：rememberLook 靠它判断「变了没有」，不能每渲染都重写 localStorage */
    function lookOutfitsKey(map) {
      const out = cleanLookOutfits(map)
      return Object.keys(out).sort().map(k => k + '=' + out[k]).join('|')
    }
    /* localStorage 里那一份，懒加载 + 常驻。
     * 不能每次读都 JSON.parse：打字机每 24 毫秒 setTyped 一次、每层组件都会重渲染，
     * 一屏几层就是每秒上百次解析（这份记录只有几个短字符串，但 parse 是白花的）。 */
    let LOOK_STORE = null
    function lookStoreAll() {
      if (LOOK_STORE) return LOOK_STORE
      try { LOOK_STORE = JSON.parse(window.localStorage.getItem(LAST_LOOK_KEY) || '{}') || {} } catch { LOOK_STORE = {} }
      return LOOK_STORE
    }
    /**
     * 记下这一层收尾时的样子。
     * 同一层会被写多次（背景、换装、计划各到一次），所以是**合并**不是覆盖：
     * 后到的只补自己那一项，缺的项留着上一次的。
     * 2.55.28 起多记一张 `outfits`：**每个人**收尾那套（模型是按人给的，
     * 「整层一个套名」在按地点认不出场合的卡里根本是空 —— 见 outfitHold 旁注释）。
     */
    function rememberLook(gameId, turn, look) {
      const gid = String(gameId || '')
      const at = Number(turn) || 0
      if (!gid || !at) return
      const prev = LAST_LOOK.get(gid + ':' + at) || {}
      const next = {
        turn: at,
        bg: String((look && look.bg) || prev.bg || ''),
        outfit: String((look && look.outfit) || prev.outfit || ''),
        outfits: { ...cleanLookOutfits(prev.outfits), ...cleanLookOutfits(look && look.outfits) },
      }
      const same = Boolean(prev.turn) && prev.bg === next.bg && prev.outfit === next.outfit
        && lookOutfitsKey(prev.outfits) === lookOutfitsKey(next.outfits)
      LAST_LOOK.set(gid + ':' + at, next)
      if (same) return
      if (LAST_LOOK.size > LAST_LOOK_MAX) {
        const keys = Array.from(LAST_LOOK.keys())
        for (const key of keys.slice(0, keys.length - LAST_LOOK_MAX)) LAST_LOOK.delete(key)
      }
      try {
        const all = lookStoreAll()
        // 同一局只留最近一层：落盘是为了「刷新 / 重开窗口」还能接上，
        // 不是为了翻历史 —— 局里最靠后那一层就是下一次要接的那层。
        const saved = all[gid]
        if (saved && Number(saved.turn) > at) return
        all[gid] = { ...next, at: Date.now() }
        const names = Object.keys(all)
        for (const name of names.slice(0, Math.max(0, names.length - 8))) delete all[name]
        window.localStorage.setItem(LAST_LOOK_KEY, JSON.stringify(all))
      } catch { /* 存不下只影响刷新后那一次，画面照常 */ }
    }
    /**
     * 这一层该沿用的「上一层收尾」。
     * 先查内存（同页面里翻过就一定有），再查落盘（刷新后用）——
     * 落盘那条只认「不晚于这一层」的：刷新后它往往就是这一层自己上次的样子（同一段内容，
     * 接着画没问题）；回看旧楼层时正好挡住更晚那层，不会把后面的画面搬到前面来。
     */
    function lookBefore(gameId, turn) {
      const gid = String(gameId || '')
      const at = Number(turn) || 0
      if (!gid || at <= 1) return null
      for (let back = 1; back <= 8; back += 1) {
        const hit = LAST_LOOK.get(gid + ':' + (at - back))
        if (hit && (hit.bg || hit.outfit || Object.keys(cleanLookOutfits(hit.outfits)).length)) return hit
      }
      const saved = lookStoreAll()[gid]
      if (saved && Number(saved.turn) && Number(saved.turn) <= at) return saved
      return null
    }

    /** 控制台改了强制服装 → 派个事件让正文区那几层重算（localStorage 不会跨树触发） */
    function announceOutfit(gameId) {
      try {
        window.dispatchEvent(new CustomEvent('dsh-outfit-force', { detail: { gameId: String(gameId || '') } }))
      } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:13405）：', __err) }
    }

    /**
     * 名字 → 图谱里的那一槽。简称 / 全名（林小雨 ↔ 林小雨）都要能对上。
     *
     * 抽出来是给「这人有没有这一套」用的：挑服装套变体时要知道**她实际有哪些套**，
     * 不然会挑到一套她根本没有图的，舞台当场退回默认套 —— 看着像「换装失灵」。
     *
     * ⚠️ 2.55.2：`best` 不能拿**输入名**当初始长度。以前 `best = name`，于是
     * 「输入的比图谱里的长」这一方向永远记不下槽（`key.length > best.length` 恒假）：
     * 卡里登记「小红·温特斯」、图上叫「小红」时，明明命中了却返回 null，
     * 舞台和头像一起退回路人图。命中就要先接住，再用更长的键替换。
     */
    function figureSlotOf(map, name) {
      if (!map || !name) return null
      let slot = map[name]
      let best = name
      if (slot) return { name: best, slot }
      const lower = String(name).toLowerCase()
      const alias = aliasOf(name).toLowerCase()
      for (const key of Object.keys(map)) {
        const keyLower = key.toLowerCase()
        if (keyLower === lower) return { name: key, slot: map[key] }
        const hit = (alias && keyLower.startsWith(alias))
          || keyLower.startsWith(lower)
          || lower.startsWith(keyLower)
        if (!hit) continue
        if (!slot || key.length > best.length) { best = key; slot = map[key] }
      }
      return slot ? { name: best, slot } : null
    }

    /**
     * 挑一张立绘，**连它是哪张一起回**：`{ url, key }`。
     *
     * 为什么要 `key`：胸口位置是按图存的（`@校服:joy`），舞台必须知道自己这次
     * 到底用了索引里的哪一个键 —— 情绪只是「想用哪个」，找不到时会落到 neutral / 默认，
     * 落下去之后用的已经是另一张图，位置也得跟着换。
     *
     * @param {object} map      立绘图谱：{ 名字: { 情绪: 相对路径, '校服:joy': … } }
     * @param {string} name     角色名
     * @param {string} emotion  这一句的情绪
     * @param {string} [outfit] 这一层穿的套（''= 只用默认套）。套里的键是后端拼好的「套名:情绪」
     */
    function pluginFigureHit(map, name, emotion, outfit) {
      const none = { url: '', key: '' }
      if (!map || !name) return none
      const api = uiNow()
      if (!api || typeof api.assetUrl !== 'function') return none
      // 正文写「林小雨」，文件是「林小雨」：简称对全名要能对上
      const found = figureSlotOf(map, name)
      const slot = found && found.slot
      if (!slot) return none
      // 情绪 → 几个可能的文件名（原词 / 情绪组 / 中文标签）
      const moodKeys = []
      if (emotion) {
        const mood = String(emotion).toLowerCase()
        const group = EMOTION_GROUP[mood] || (MOOD_GROUPS[mood] ? mood : '')
        if (mood) moodKeys.push(mood)
        // 文件名写成组名（小艾_angry.png）时，anger / annoyance / disgust 都该用它
        if (group) moodKeys.push(group)
        // 也认中文文件名：小可_开心.png / 小可_烦躁.png
        const label = EMOTION_LABEL[emotion]
        if (label) moodKeys.push(label)
        if (group && MOOD_LABEL[group]) moodKeys.push(MOOD_LABEL[group])
      }
      const take = (file, key) => {
        if (!file) return null
        try { return { url: api.assetUrl(file), key } } catch { return none }
      }

      // ① 先按「这一层穿的那套」查（后端把套拼进了键：校服:joy）
      //
      // 2.55.8：这一套里没有这句的情绪、也没有「默认」时，**不能掉头回默认套**。
      // 默认套是另一身衣服 —— 一句普通的旁白就把她从校服换回常服、下一句又换回来，
      // 屏幕上看着像一秒换装。所以退路在**套内部**走完：
      //   情绪 → 这一套自己的「默认」 → 平静 → 这套里挑一张（按表情优先级，稳定）
      // 只有这一套**一张图都没有**，才轮到默认套。
      if (outfit) {
        const fit = (key) => take(slot[`${outfit}:${key}`], `${outfit}:${key}`)
        for (const key of moodKeys) {
          const hit = fit(key)
          if (hit) return hit
        }
        // 「默认」排在「平静」前面：用户的原话是「回到当前服装的默认一套中，没默认就平静」。
        // 默认那张是这一套的标准构图，平静只是「碰巧没什么情绪」的那张。
        // 平静要**两种写法都试**：文件名可以是中文 `小艾_平静`，也可以是英文 `小艾_calm`
        // —— 真实素材库里 37 个套实例有 26 个没有「默认」，这 26 个全都有 calm，
        // 漏了它就白挑（会掉到下面「随便一张」，看着像又换了个表情）。
        for (const key of ['默认', '平静', 'calm', 'neutral']) {
          const hit = fit(key)
          if (hit) return hit
        }
        const prefix = `${outfit}:`
        // 剩下的按「表情优先级」挑（MOOD_PICK_ORDER），不按文件名字母：这套里只剩 angry / joy
        // 两张时，一句平淡的旁白配一张愤怒的脸最刺眼 —— 先平静 / 笑脸，最后才哭脸、愤怒。
        const rank = (word) => {
          const group = MOOD_GROUPS[word] ? word : (EMOTION_GROUP[word] || '')
          const label = group ? group : Object.keys(MOOD_LABEL).find(key => MOOD_LABEL[key] === word)
          const at = MOOD_PICK_ORDER.indexOf(label || '')
          return at < 0 ? MOOD_PICK_ORDER.length : at
        }
        const rest = Object.keys(slot)
          .filter(key => key.startsWith(prefix))
          .sort((a, b) => rank(a.slice(prefix.length)) - rank(b.slice(prefix.length))
            || a.localeCompare(b, 'zh-Hans-CN'))
        for (const key of rest) {
          const hit = take(slot[key], key)
          if (hit) return hit
        }
      }

      // ② 默认套（没进套的图）：情绪 → neutral → 平静 → 默认
      const plainKeys = moodKeys.concat(['neutral', '平静', '默认'])
      for (const key of plainKeys) {
        const hit = take(slot[key], key)
        if (hit) return hit
      }
      // 兜底：优先默认套里随便哪一张，实在一张没有才拿套里的
      const all = Object.keys(slot)
      const plain = all.filter(key => !key.includes(':'))
      const pick = plain.length ? plain : all
      if (pick.length) {
        const hit = take(slot[pick[0]], pick[0])
        if (hit) return hit
      }
      return none
    }

    /** 只要那张图的地址（大头像、名录这些地方用不到键）。 */
    function pluginFigure(map, name, emotion, outfit) {
      return pluginFigureHit(map, name, emotion, outfit).url
    }

    // 引号区间：跟框架一样只认同一行里成对出现的
    function vnQuoteRanges(text) {
      const pattern = /"[^"\r\n]+"|“[^”\r\n]+”|«[^»\r\n]+»|「[^」\r\n]+」|『[^』\r\n]+』|＂[^＂\r\n]+＂/g
      return Array.from(String(text).matchAll(pattern), (match) => [match.index, match.index + match[0].length])
    }

    // 朗读用：台词只念引号里的话（旁白部分不念），旁白整句念
    function vnSpeechText(beat) {
      const body = String((beat && beat.text) || '')
      if (!beat || beat.kind !== 'line') return body.trim()
      const quotes = vnQuoteRanges(body)
        .map((range) => body.slice(range[0] + 1, range[1] - 1).trim())
        .filter(Boolean)
      return (quotes.length ? quotes.join(' ') : body).trim()
    }

    // 把一句里的「…」按说话人上色；limit 是打字机已经打出来的字数
    function vnColoredText(text, limit, color) {
      const source = String(text || '')
      const shown = source.slice(0, limit)
      if (!color) return shown
      const ranges = vnQuoteRanges(source).filter((range) => range[0] < shown.length)
      if (!ranges.length) return shown
      const nodes = []
      let cursor = 0
      ranges.forEach((range, at) => {
        const start = Math.max(cursor, range[0])
        const end = Math.min(shown.length, range[1])
        if (start > cursor) nodes.push(source.slice(cursor, start))
        if (end > start) {
          nodes.push(h('span', {
            key: 'q' + at,
            className: 'dsh-breeze-vn-quote',
            style: { color },
          }, source.slice(start, end)))
        }
        cursor = Math.max(cursor, end)
      })
      if (cursor < shown.length) nodes.push(source.slice(cursor))
      return nodes
    }

    // 名字兜底：那一轮的台词标注缺失时（结算没写进去），靠正文猜说话人。
    //
    // 规则刻意保守——猜错比不念更难受。只看「紧贴引号」的名字，隔着句号的说明只是提到这个人，
    // 不是他在说话。主角在第二人称叙事里写作「你」，单独处理，而且要求贴得更近。
    const VN_BREAK = /[。！？!?；;]/
    const VN_PLAYER_WORDS = ['你', '主角']
    const VN_PLAYER_GAP = 6 // 「你说：」「你低声说：」够用；再远就只是句子里提到你

    function vnTokens(names, playerName) {
      const tokens = []
      const seen = new Set()
      for (const name of names) {
        const full = String(name || '').trim()
        if (!full || seen.has(full)) continue
        seen.add(full)
        const short = aliasOf(full) || full
        tokens.push({ speaker: full, player: false, words: short === full ? [full] : [short, full] })
      }
      const player = String(playerName || '').trim()
      if (player) tokens.push({ speaker: player, player: true, words: VN_PLAYER_WORDS })
      return tokens
    }

    /** 在这段文字里找最近（last）或最前（first）的一个名字，「你们」不算主角 */
    function vnTokenNear(text, tokens, mode) {
      const body = String(text || '')
      let best = null
      for (const token of tokens) {
        for (const word of token.words) {
          if (!word) continue
          let at = mode === 'last' ? body.lastIndexOf(word) : body.indexOf(word)
          let guard = 0
          while (at >= 0 && token.player && word === '你' && body[at + 1] === '们' && guard < 50) {
            guard += 1
            if (mode === 'last') {
              if (at === 0) { at = -1; break }
              at = body.lastIndexOf(word, at - 1)
            } else {
              at = body.indexOf(word, at + 1)
            }
          }
          if (at < 0) continue
          if (!best || (mode === 'last' ? at > best.at : at < best.at)) {
            best = { speaker: token.speaker, player: token.player, at, len: word.length }
          }
        }
      }
      return best
    }

    /** 名字到引号之间能不能当「他说」：不能断句；主角还得贴得极近 */
    function vnTagOk(token, gap) {
      if (!token) return false
      if (VN_BREAK.test(gap)) return false
      if (token.player) return gap.length <= VN_PLAYER_GAP
      return true
    }

    function vnGuessSpeaker(row, tokens) {
      const line = String(row || '')
      const ranges = vnQuoteRanges(line)
      if (!ranges.length || !tokens.length) return ''
      // ① 「林小雨：」这种冒号式，最可靠
      const head = line.match(/^\s*([^\s：:，。、「」“”『』]{1,8})\s*[：:]/)
      if (head) {
        const hit = tokens.find((token) => token.words.includes(head[1]))
        if (hit) return hit.speaker
      }
      // ② 「「A，」林小雨说，「B。」」——引号被拆开时，说话人夹在中间，而且紧贴开头
      for (let i = 0; i + 1 < ranges.length; i += 1) {
        const between = line.slice(ranges[i][1], ranges[i + 1][0])
        const lead = between.replace(/^[\s，,、：:]+/, '')
        const hit = vnTokenNear(lead, tokens, 'first')
        if (hit && hit.at === 0) return hit.speaker
      }
      // ③ 引号前 / 引号后，取离引号更近的那个
      const first = ranges[0]
      const last = ranges[ranges.length - 1]
      const candidates = []
      const before = vnTokenNear(line.slice(0, first[0]), tokens, 'last')
      if (before) {
        const gap = line.slice(before.at + before.len, first[0])
        if (vnTagOk(before, gap)) candidates.push({ speaker: before.speaker, gap: gap.length })
      }
      const afterText = line.slice(last[1])
      const after = vnTokenNear(afterText, tokens, 'first')
      if (after) {
        const gap = afterText.slice(0, after.at)
        if (vnTagOk(after, gap)) candidates.push({ speaker: after.speaker, gap: gap.length })
      }
      if (!candidates.length) return ''
      candidates.sort((a, b) => a.gap - b.gap)
      return candidates[0].speaker
    }

    /**
     * 这一层的台词：谁说的 + 什么情绪。
     *
     * 以前这里直接吃 Tavern 官方的「对话头像」标注（input.lines）—— 玩家不开那个开关，
     * 整层就退回「按行猜说话人」，这才是「女孩配了男声 / 说话人对不上」的根源。
     *
     * 现在三档，逐档降级：
     *   ① voice  配音插件的 cast-lines（它自己注册结算工具标的，不依赖官方标注）
     *   ② self   本插件自己标的（没装配音插件时，同一份解析内核）
     *   ③ host   宿主官方标注（装过对话头像的老用户，白给就用）
     * 都没有就先按行猜（vnBeats 的兜底分支），同时后台继续等标注。
     *
     * 标注是结算之后才写的，所以刚生成的楼层一开始必然读不到 —— 要轮询等它。
     */
    /** 去标点空白，只留字 —— 判断「这句台词在不在这段正文里」。 */
    function vnFitClean(text) {
      return String(text || '').replace(/[\s\u3000"'“”‘’「」『』（）()、，。！？；：…—～·\-~,.!?;:]/g, '')
    }

    /**
     * 这批台词真能在这段正文里找到吗 —— 用来挡「别的局的标注」。
     *
     * 配音插件的标注文件按 `session-xxx` 存，而界面手里的局号常是 `chat-xxx`，精确匹配
     * 落空之后只能按轮号找文件。轮号会撞车：两个局都有第 3 层时，谁最后写过谁赢。
     * 2.55.17 已经在后端加了「用正文认文件」，这里是第二道 —— 万一后端还是老的，
     * 或者将来又出别的岔子，界面也不该拿别人的台词去排立绘（表现为「全在猜」）。
     *
     * 拿不到正文、或这批没有台词时放行（没法判断就不拦）。
     */
    function vnLinesFitText(text, rows) {
      const clean = vnFitClean(text)
      if (!clean) return true
      const quotes = (Array.isArray(rows) ? rows : []).map(row => vnFitClean(row && row.quote)).filter(q => q.length >= 2)
      if (!quotes.length) return true
      let hit = 0
      for (const q of quotes) if (clean.includes(q.length > 12 ? q.slice(0, 12) : q)) hit += 1
      return hit / quotes.length >= 0.5
    }

    /**
     * 只留「这一层正文里真找得到」的标注行（2.56.7）。
     *
     * 配音插件喂给标注模型的是整段楼层文字，里面带着末尾的 <options> 选项块；
     * 模型会把选项也标成台词（实测 22 / 24 / 25 / 26 楼各多出 3 条，说话人有的写林一、有的写旁白）。
     * 视觉小说这边选项已经被剥出去做按钮了 —— 这些 quote 在正文（optionInfo.body）里根本找不到，
     * 留着只会让「标注 N 句」比正文台词多 3 句（22 楼 23 句，实际 20 句），看着跟正文对不上。
     * 同时也把「别的局的旧标注」里混进来的行挡掉（vnLinesFitText 只看整体过半）。
     *
     * 用跟 vnLinesCoverText 同一套「近义」判定（去标点全等 / 子串 / 前 12 字），不误杀改了一两个字的台词。
     */
    function vnLinesInText(text, rows) {
      const clean = vnFitClean(text)
      const list = Array.isArray(rows) ? rows : []
      if (!clean) return list
      return list.filter((row) => {
        const q = vnFitClean(row && row.quote)
        if (!q || q.length < 2) return true
        if (clean.includes(q)) return true
        const head = q.length > 12 ? q.slice(0, 12) : q
        return clean.includes(head)
      })
    }

    /** 正文里所有引号台词（去标点；与配音插件 extractQuotes 同一个正则） */
    function vnLinesQuotesOf(text) {
      const out = []
      const re = /"[^"\r\n]+"|“[^”\r\n]+”|«[^»\r\n]+»|「[^」\r\n]+」|『[^』\r\n]+』|＂[^＂\r\n]+＂/g
      for (const m of String(text || '').matchAll(re)) {
        const q = vnFitClean(m[0].slice(1, -1))
        if (q.length >= 2) out.push(q)
      }
      return out
    }

    /**
     * 手里这份标注把正文里的台词**盖全了没有**（召回，0~1）。2.55.27。
     *
     * 上一局的旧标注（同卡、同一段开场）能命中本局正文九成台词 —— `vnLinesFitText`
     * 那道 50% 门槛会放它过，于是新楼层开头的 20 多秒里页面拿旧标注排人；以前成功一次
     * 就永久停轮询，本局标注 24 秒后落盘也不再问，小红那句「我去前面坐。」就永远没名字牌。
     * 现在用「正文里的每一句引号台词在标注里都找得到」当「拿全了」的判据：
     * 没盖全就先用手上这份排人，同时继续轮询；配音那份 file / updatedAt 变了、
     * 更完整的一份到位再替换（见 vnScriptBetter）。
     * 拿不到正文、或正文没有台词时返回 1（放行，跟 vnLinesFitText 同一个规矩）。
     */
    function vnLinesCoverText(text, rows) {
      const quotes = vnLinesQuotesOf(text)
      if (!quotes.length) return 1
      const pool = (Array.isArray(rows) ? rows : [])
        .map(row => vnFitClean(row && row.quote))
        .filter(Boolean)
      if (!pool.length) return 0
      const set = new Set(pool)
      let hit = 0
      for (const q of quotes) {
        if (set.has(q)) { hit += 1; continue }
        const near = pool.some(p => p.includes(q) || q.includes(p)
          || (q.length > 12 && p.length >= 12 && q.startsWith(p.slice(0, 12))))
        if (near) hit += 1
      }
      return hit / quotes.length
    }

    /**
     * 新拿到的这份标注要不要替换手里这份（2.55.27）。prev / next：`{ rows, file, updatedAt, cover }`。
     *   · 手里还没有 → 要；
     *   · 配音给的出处（file 文件名 或 updatedAt 更新时间）没变 → 不要（同一份，别重渲染）；
     *   · 变了、而且新这份更完整（覆盖正文的比例更高，或一样高但台词条数更多）→ 要；
     *   · 其余不要 —— 更少的那份不能把更多的换掉。
     */
    function vnScriptBetter(prev, next) {
      const a = prev || {}
      const b = next || {}
      const aRows = Array.isArray(a.rows) ? a.rows : []
      const bRows = Array.isArray(b.rows) ? b.rows : []
      if (!aRows.length) return bRows.length > 0
      if (!bRows.length) return false
      const moved = String(a.file || '') !== String(b.file || '')
        || Number(a.updatedAt || 0) !== Number(b.updatedAt || 0)
      if (!moved) return false
      const coverA = Number(a.cover) || 0
      const coverB = Number(b.cover) || 0
      if (coverB > coverA) return true
      return coverB === coverA && bRows.length > aRows.length
    }

    function useScriptLines(gameId, turn, text, hostLines, streaming, settleTick) {
      const stamp = textStamp(text)
      const bootCount = Array.isArray(hostLines) ? hostLines.length : 0
      // tries = 已经问过几轮（每轮间隔 1.5 / 3 秒）。只给诊断和界面看：
      // 「等了多久还是没标注」在页面上不该只有一个省略号，说得出次数才分得清
      // 「刚进来还在问」和「一直问不到」。
      // done = 等待窗口用完了。没有它的话，「一层全是旁白、本来就没有台词」会永远
      // 显示「标注中…」（问不到东西也是一样的 0 句，界面上分不开）。
      const [state, setState] = useState({ lines: [], looks: [], source: 'pending', info: '', tries: 0, done: false })
      // 手里这份配音标注的出处（file / updatedAt）与覆盖度（2.55.27）。放 ref 里：
      // 轮询回调跨多次渲染、跨 settleTick 重跑 effect 都要认得出「还是不是同一份」。
      const snapRef = useRef({ key: '', file: '', updatedAt: 0, rows: [], cover: 0 })

      useEffect(() => {
        if (!gameId) return undefined
        if (streaming) return undefined
        const boot = Array.isArray(hostLines) ? hostLines : []
        // 2.55.29：key 里带上正文指纹（stamp）。「重新生成正文」是同一层（turn 不变）换了正文，
        // 不带 stamp 就会把旧正文的 26 行标注当成本层快照 —— 旧 cover=1 让「没盖全就继续等」
        // 提前 return，新标注落盘后页面永远不更新，界面一直显示上一版的说话人。
        const snapKey = gameId + ':' + turn + ':' + stamp
        let alive = true
        let tries = 0
        let timer = 0
        // 换局 / 换层 / 同层重新生成（正文换了）：旧快照作废，state 也清回「等待标注」——
        // 否则旧正文那 26 行标注会继续挂在界面排人，等新标注也永远不轮询（2.55.29）。
        if (snapRef.current.key !== snapKey) {
          snapRef.current = { key: snapKey, file: '', updatedAt: 0, rows: [], cover: 0 }
          setState((prev) => (prev.lines.length || prev.source !== 'pending' || prev.tries || prev.done
            ? { lines: [], looks: [], source: 'pending', info: '', tries: 0, done: false }
            : prev))
        }

        /** 配音插件给的这一层标注：`{ rows, looks, file, updatedAt }`。rows 为空 = 没有 / 对不上正文。 */
        const fromVoice = async () => {
          const api = uiNow()
          if (!api || typeof api.callHost !== 'function') return { rows: [], looks: [], file: '', updatedAt: 0 }
          // 跨插件调用：配音插件的 cast-lines。没装会抛 TAVERN_PLUGIN_NOT_FOUND，被下面的
          // try/catch 吃掉，正好当成「没有」，接着走本插件自标那条路。
          // 把这一层的层号也传过去（`turns`）：界面手里的局号有时是 chat-xxx，
          // 而标注文件是按 session-xxx 存的。只给局号时 loadLines 只能「取目录里最新的那份」，
          // 可能取到别的局；带上层号它就能按层号去认哪份才是这一局的（`turn-match`）。
          const res = await api.callHost('dsh-tavern-voice/cast-lines', { gameId, turn, turns: [String(turn)], text })
          const rows = (res && res.turns && res.turns[String(turn)]) || []
          // 2.56.0：临时路人的样子线索（配音插件 2.6.9 起随标注一起回，老版本没有 = 空数组）。
          // 「读不懂当没有」：字段缺了 / 不是数组都只当空，不影响台词标注。
          const rawLooks = res && res.looks && typeof res.looks === 'object' ? res.looks[String(turn)] : []
          const looks = Array.isArray(rawLooks) ? rawLooks : []
          // file / updatedAt 是配音回的「这份是从哪个文件、什么时候写的那份读的」。
          // 没变 = 还是同一份；变了 = 配音那边重写 / 换了一份（2.55.27 用来判断能不能升级）。
          const meta = {
            file: String((res && res.file) || ''),
            updatedAt: Number((res && res.updatedAt) || 0),
          }
          if (!Array.isArray(rows) || !rows.length) return { rows: [], looks: [], ...meta }
          // 2.56.7：先去掉正文里找不到的行（配音标注把 <option> 选项也标成台词了，多 3 条）
          const kept = vnLinesInText(text, rows)
          if (!kept.length) return { rows: [], looks: [], ...meta }
          // 拿到了也得对得上正文：层号撞车时配音插件会给出**别的局**的标注，
          // 那些台词一句都不在这段正文里。当作没拿到 —— 宁可继续等，也不能拿别人的
          // 台词去排立绘（那会变成「明明在场却不上台」+ 配音念错人）。
          return vnLinesFitText(text, kept) ? { rows: kept, looks, ...meta } : { rows: [], looks: [], ...meta }
        }

        const attempt = async () => {
          if (!alive) return
          // 计数放在开头：这样每一次 setState 汇报的都是「问过几次之后的结果」，
          // 成功那一轮也带着真实的轮次（放在末尾的话，成功那次永远少算一）。
          tries += 1
          const have = snapRef.current.rows.length > 0

          // ① 配音插件
          let voiceHandled = false
          try {
            const got = await fromVoice()
            if (!alive) return
            const rows = (got && got.rows) || []
            if (rows.length) {
              const snap = snapRef.current
              const cover = vnLinesCoverText(text, rows)
              const next = { key: snapKey, rows, file: got.file, updatedAt: got.updatedAt, cover }
              if (vnScriptBetter(snap, next)) {
                snapRef.current = next
                // 2.56.0：looks 跟着配音标注一起到（配音 2.6.9 起随 cast-lines 回）；老版本没有就是空
                const voiceLooks = Array.isArray(got && got.looks) ? got.looks : []
                setState(prev => ({ ...prev, lines: rows, looks: voiceLooks, source: 'voice', info: '配音插件标注', tries }))
              }
              // 拿全了（正文里每句台词都在）→ 收工，跟老行为一样不再问了。
              // 2.55.27：没拿全就**不能**当拿到最终版 —— 先用手里这份排人，同时继续轮询，
              // 等配音把本局那份写完（file / updatedAt 变了）再替换。
              if (snapRef.current.cover >= 1) return
              voiceHandled = true
            } else if (have) {
              // 之前拿到过配音标注、这一轮没回（或没通过正文校验）：别把已有的打回按行猜
              if (snapRef.current.cover >= 1) return
              voiceHandled = true
            }
          } catch {
            // 没装 / 没注册这个 handler —— 正常，往下走（拿到过配音标注的就不往下走了）
            if (have) {
              if (snapRef.current.cover >= 1) return
              voiceHandled = true
            }
          }

          // ② 本插件自标（没拿到过配音标注才走）
          if (!voiceHandled) {
            try {
              const res = await host.call('script', { gameId, turn, text })
              if (!alive) return
              const rows = (res && res.lines) || []
              // 2.56.0：跟标注同一份返回 —— 临时路人的样子线索（look）。没有就是空数组
              const looks = Array.isArray(res && res.looks) ? res.looks : []
              if (rows.length) {
                setState({ lines: rows, looks, source: 'self', info: '本插件标注', verify: res.verify, tries })
                return
              }
              if (boot.length) {
                setState({ lines: boot, looks: [], source: 'host', info: '宿主官方标注', tries })
                return
              }
              setState({
                lines: [],
                looks: [],
                source: String((res && res.source) || 'none'),
                info: (res && res.verify && res.verify.why) || '',
                verify: res && res.verify,
                tries,
              })
            } catch (error) {
              if (!alive) return
              if (boot.length) {
                setState({ lines: boot, looks: [], source: 'host', info: '宿主官方标注', tries })
                return
              }
              setState((prev) => ({ ...prev, looks: [], tries }))
            }
          }
          // 还没有完整标注：先等着，别把「还没标」当成「没标」。
          // 2.55.12：等待窗口从「20×1.5s=30 秒」放宽到约 110 秒。实测这台机器上
          // 第 4 层正文 03:32:02 出来、标注 03:33:14 才落盘（71 秒，标注本身是一次
          // 独立模型请求），30 秒的窗口必然先放弃 —— 页面就永久停在「按行猜」，
          // 用户看到的是「她说了话却没上台」。前 8 次仍 1.5 秒一次（正常十几秒就命中，
          // 不用为慢的情形拖累快的情形），之后 3 秒一次。
          if (tries >= 40) {
            // 到这里是真的问不到了。记一笔 done —— 页面据此把「标注中…」改成
            // 「标注按行猜」，不再让人对着一个永远转不完的省略号等。
            setState((prev) => ({ ...prev, tries, done: true }))
            return
          }
          timer = setTimeout(attempt, tries < 8 ? 1500 : 3000)
        }

        void attempt()
        return () => {
          alive = false
          if (timer) clearTimeout(timer)
        }
      // `settleTick`：这一层的**变量落地**了。它是浏览器这半边能拿到的最接近
      // 「结算写完了」的信号 —— 实测顺序是「先标注、后变量」（第 4 层标注 03:33:14、
      // 变量 03:33:17），所以变量一落地，标注必然已经在盘上，这一刻重取一次几乎必中，
      // 不用干等下一个 1.5 秒。轮询仍留着兜底：变量本来就读不到地点的层不会翻这个 tick。
      }, [gameId, turn, stamp, streaming, bootCount, settleTick])

      return state
    }

    /**
     * 现在这台机器能不能出声。四态：
     *   on      配音插件在，总开关开着
     *   off     配音插件在，但总开关关着（设置 → 酒馆配音 最上面那个）
     *   blocked 这一局把配音插件关掉了（宿主 callHandler 直接拒，跟「没装」报的不是同一个错）
     *   missing 没装，或者在插件列表里被禁用 —— 这两者从外面看一样：宿主只回「没有这个处理函数」
     *
     * 为什么不去问宿主：宿主只有 speak 一条路，没 provider 时它只回一句 {skip:true}，
     * 分不出「没装」和「关了」。配音插件的 /state 是轻接口：读内存里的配置，不探活不联网。
     */
    function useVoiceStatus(gameId, active, tick) {
      const [state, setState] = useState({ mode: 'unknown', detail: '', version: '', provider: '' })
      useEffect(() => {
        if (!active || !gameId) return undefined
        const api = uiNow()
        if (!api || typeof api.callHost !== 'function') return undefined
        let alive = true
        api.callHost('dsh-tavern-voice/state', { gameId })
          .then((res) => {
            if (!alive) return
            const version = String((res && res.pluginVersion) || '')
            const provider = String((res && res.provider) || '')
            setState(res && res.enabled === false
              ? { mode: 'off', detail: '配音插件的总开关是关的', version, provider }
              : { mode: 'on', detail: '', version, provider })
          })
          .catch((error) => {
            if (!alive) return
            const why = String((error && error.message) || error || '')
            setState(why.includes('关闭了插件')
              ? { mode: 'blocked', detail: why, version: '', provider: '' }
              : { mode: 'missing', detail: why, version: '', provider: '' })
          })
        return () => { alive = false }
      }, [gameId, active, tick || 0])
      return state
    }

    /** 配音不可用时的说法：一句话讲清「为什么没声音」，悬停再给怎么修 */
    function voiceWarnText(mode) {
      if (mode === 'off') {
        return {
          text: '🔇 配音已关闭：台词不会发声',
          title: '配音插件的总开关关着（设置 → 酒馆配音，最上面那个「配音已开启」）。打开后这一层重新点「朗读」就有声音。',
        }
      }
      if (mode === 'blocked') {
        return {
          text: '🔇 这一局关掉了配音插件：台词不会发声',
          title: '插件是在插件列表里按局开关的。在「插件」里把 dsh-tavern-voice 对这一局重新打开。',
        }
      }
      if (mode === 'missing') {
        return {
          text: '🔇 没检测到配音插件：台词不会发声',
          title: '没装 dsh-tavern-voice，或者在插件列表里被禁用了。装上并启用它以后，台词才会合成成语音。\n'
            + '面板 →「配乐」里有它该放的位置（可复制），装好了在那里点「再查一次」。\n'
            + '（已经装上但看不到这条消失？宿主那半边改了要整个退出 DSH 再打开。）',
        }
      }
      return null
    }

    // ---------- 配音：面板上的安装提示与跳转 ----------
    //
    // 正文那条「🔇 配音已关闭」只在最新一层出现、说过就滚走了。面板这里常驻一块，
    // 三种「没声音」的原因各给各的修法，装都没装的时候给出它该待的路径。
    const VOICE_OPEN_EVENT = 'dsh-tavern-voice:open-console'

    /** 叫起配音控制台：配音插件在侧栏入口上挂了监听（2.4.0 起），没装着就没人应 */
    function openVoiceConsole() {
      try { window.dispatchEvent(new CustomEvent(VOICE_OPEN_EVENT)) } catch { return false }
      return true
    }

    function copyText(text) {
      const value = String(text || '')
      if (!value) return Promise.resolve(false)
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          return navigator.clipboard.writeText(value).then(() => true, () => false)
        }
      } catch { /* 没剪贴板权限：下面回 false，界面显示「复制失败」 */ }
      return Promise.resolve(false)
    }

    const voicePathStyle = {
      fontSize: '11.5px',
      lineHeight: 1.6,
      color: '#c6d0de',
      fontFamily: 'ui-monospace, Consolas, Menlo, monospace',
      background: 'rgba(0,0,0,.35)',
      padding: '2px 8px',
      borderRadius: '6px',
      wordBreak: 'break-all',
    }

    /**
     * 「配音」块：状态 + 安装路径 + 一个跳去配音控制台的按钮。
     *
     * 状态问配音插件的 /state（轻接口，不探活）；路径问本插件的 /voice-hint
     * （文件系统看的）。两者互补：插件在、但这一局被关掉时，路径照样读得到。
     */
    function VoiceSection(props) {
      const gameId = String((props && props.gameId) || '') || currentGameId()
      const [tick, setTick] = useState(0)
      const voice = useVoiceStatus(gameId, true, tick)
      const [hint, setHint] = useState(null)
      const [note, setNote] = useState('')
      const [copied, setCopied] = useState('')
      const aliveRef = useRef(true)

      useEffect(() => {
        aliveRef.current = true
        return () => { aliveRef.current = false }
      }, [])

      const loadHint = useCallback(async () => {
        if (!host || typeof host.call !== 'function') return
        try {
          const got = await host.call('voice-hint', {}) || null
          if (aliveRef.current) setHint(got)
        } catch { if (aliveRef.current) setHint(null) }
      }, [])
      useEffect(() => { loadHint() }, [loadHint])

      const recheck = () => {
        setNote('')
        setCopied('')
        setTick(value => value + 1)
        loadHint()
      }

      const jump = () => {
        setNote('')
        openVoiceConsole()
        // 派事件是广播，没人接也不报错。500ms 后看一眼浮层到底起没起来，
        // 起不来就直说侧栏那个按钮 —— 别让用户对着没反应的按钮反复点。
        setTimeout(() => {
          let ok = false
          try { ok = Boolean(document.querySelector('[data-dsh-tavern-voice-console]')) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:14110）：', __err) }
          if (!ok && aliveRef.current) setNote('没跳过去？侧栏底部有一个「配音」按钮，点它一样。')
        }, 500)
      }

      const copy = (what, value) => {
        copyText(value).then((ok) => {
          if (!aliveRef.current) return
          setCopied(ok ? what : what + '-fail')
          setTimeout(() => { if (aliveRef.current) setCopied('') }, 1600)
        })
      }

      const mode = voice.mode === 'unknown' && !gameId && hint
        // 没开局时问不了 /state（它要 gameId），就退回文件系统看到的：
        // 「装没装」「开关开没开」够用于提示，「这一局被关了」那种只有问过才知道。
        ? (hint.installed ? (hint.enabled ? 'on' : 'off') : 'missing')
        : voice.mode
      const version = (hint && hint.version) || voice.version || ''
      const dir = (hint && hint.dir) || ''
      const repo = (hint && hint.repo) || ''
      const title = mode === 'on' ? '🟢 配音已接入'
        : mode === 'off' ? '🟡 配音已接入，但总开关关着'
          : mode === 'blocked' ? '🔴 这一局关掉了配音插件'
            : mode === 'missing' ? '🔴 没检测到配音插件'
              : '⋯ 正在检查配音插件'

      const rows = []
      if (mode === 'on' || mode === 'off') {
        rows.push(h('div', { key: 'v-body', style: { ...audioCell, marginTop: '6px' } },
          mode === 'on'
            ? '合成在配音插件那儿，这边只决定「什么时候念哪一句」。想让台词自动开口，'
              + '正文那排点「🔊 朗读」，或者在配音控制台里打开「自动配音」。'
            : '配音控制台最上面那个「配音已开启」关上以后，整个插件都不合成、也不预热。点右边打开它。'))
      } else if (mode === 'blocked') {
        rows.push(h('div', { key: 'v-body', style: { ...audioCell, marginTop: '6px' } },
          '插件是按局开关的：在侧栏「插件」里把 dsh-tavern-voice 对这一局重新打开，再点「再查一次」。'))
      } else if (mode === 'missing') {
        rows.push(h('div', { key: 'v-dir', style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '6px' } },
          h('span', { style: audioMuted }, '应该放在'),
          h('code', { style: voicePathStyle }, dir || '（暂时读不到）'),
          h('button', {
            type: 'button',
            style: btn(false, false),
            onClick: () => copy('dir', dir),
            title: '复制这个路径，粘到文件管理器地址栏就能打开',
          }, copied === 'dir' ? '已复制' : copied === 'dir-fail' ? '复制失败' : '复制路径'),
        ))
        rows.push(h('div', { key: 'v-repo', style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '4px' } },
          h('span', { style: audioMuted }, '仓库'),
          repo
            ? h('code', { style: voicePathStyle }, repo)
            : h('span', { style: audioMuted }, '没配'),
          repo ? h('button', {
            type: 'button',
            style: btn(false, false),
            onClick: () => copy('repo', repo),
          }, copied === 'repo' ? '已复制' : copied === 'repo-fail' ? '复制失败' : '复制链接') : null,
        ))
        rows.push(h('div', { key: 'v-foot', style: { ...audioMuted, marginTop: '6px' } },
          '装好、并在这台机器上启用以后，点「再查一次」。宿主那半边改过的话要整个退出 DSH 再打开。'))
      } else {
        rows.push(h('div', { key: 'v-body', style: { ...audioMuted, marginTop: '6px' } }, '正在问配音插件…'))
      }

      if (note) rows.push(h('div', { key: 'v-note', style: { ...audioMuted, marginTop: '6px', color: '#e0b341' } }, note))

      return h('div', { style: cardStyle },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
          h('span', { style: { color: '#dfe4ec', fontSize: '13px' } }, title + (version ? ' · ' + version : '')),
          mode === 'on' || mode === 'off'
            ? h('button', { type: 'button', style: btn(false, false), onClick: jump }, '打开配音控制台 →')
            : h('button', { type: 'button', style: btn(false, false), onClick: recheck }, '再查一次'),
        ),
        ...rows,
      )
    }

    // ---------- 选项（2026-11-24，用户要的「galgame 那种能点的选项」）----------
    //
    // 卡给选项的写法不止一种 —— 世界书怎么写、卡有没有配正则，都会让同一件事长得不一样：
    //
    //   A 标准标签   <options><option>…</option></options>        这张卡的预设就是这么要求的
    //   B 带圈三行   > ① … / > ② … / > ③ …                        同一张卡的历史层是这种
    //   C 普通编号   1. / 2. / 3. 或 A. / B. / C. 连续几行          没写标签的卡
    //   D 已被换网页 卡里「显示」正则把整段换成了一段 HTML          选项藏在 <template id="ew-raw"> 里
    //
    // 三条硬规则，**宁可漏认，不许误认**。认错的代价是「正文里一段编号列表被当成选项」，
    // 点一下就替玩家真发一句话出去 —— 比没有按钮糟糕得多：
    //   ① 必须在正文最末尾（选项段之后只允许空行）
    //   ② 至少 2 条、最多 6 条
    //   ③ 每条 1~40 字（2.57.2：显式标签里「去」「不去」这种单字选项也算 —— 以前卡在 2 字门槛整组消失）
    const VN_OPTION_CIRCLED = '①②③④⑤⑥'

    // 三种写法的长度门槛不一样，因为「认错」的代价不一样（2.55.5）：
    //   · `<option>` 标签、网页里的 ew-opt —— 卡自己声明了「这是选项」，不存在猜的成分，
    //     门槛只用来挡住「整段剧情被塞进一个选项」，所以放到 200 字；
    //     卡里常写「标题（类型）——伸手揽住她的肩，凑在耳边说：…」这种，60 多字很常见；
    //   · 「> ①」带圈 —— 也是明确写法（插件自己的规则就用这种），80 字够放下「动作 + 一句台词」；
    //   · 「1. / A.」裸编号（宽松模式）—— 最容易把正文里的编号列表误当选项，仍然 40 字。
    //     这三档分开之前是共用一个 40 字，后果就是用户这层：三条分别 63 / 48 / 36 字，
    //     第一条超了，整块被当成普通正文，一条按钮都不出。
    const VN_OPT_TAG_MAX = 200
    const VN_OPT_MARK_MAX = 80
    const VN_OPT_LOOSE_MAX = 40

    function vnOptionClean(value) {
      return String(value == null ? '' : value)
        .replace(/<[^>]*>/g, '')                 // 选项里夹的 <b> 这类标签
        .replace(/[*_`]/g, '')                   // markdown 强调
        .replace(/^[①②③④⑤⑥][.、:：)）\s]*/, '')  // 行首圆圈数字
        .replace(/^[A-Fa-f1-6][.、:：)）]\s*/, '')  // 行首 A. / 1.
        .replace(/\s+/g, ' ')
        .trim()
    }

    /** D：正文已经是一段网页了。选项在 <template id="ew-raw"> 里，或者直接就是 <option> */
    function vnOptionsFromHtml(source) {
      const template = String(source).match(/<template[^>]*id=["']ew-raw["'][^>]*>([\s\S]*?)<\/template>/i)
      const body = template ? template[1] : String(source)
      const out = []
      // 只认「真的 <option> 或 <option 属性>」，不认 <options> 那个容器标签 ——
      // `[^>]*` 会把 <options> 的 s 一起吃下去，接着把紧跟在后面的第一个 <option> 也吞进这一条。
      const options = /<option(?:\s[^>]*)?>([\s\S]*?)<\/option>/gi
      let hit
      while ((hit = options.exec(body))) {
        const text = vnOptionClean(hit[1])
        if (text) out.push(text)
      }
      if (out.length) return out
      // ew-opt 那种（自己写的 div 版本）
      const blocks = /class=["'][^"']*\bew-opt\b[^"']*["'][^>]*>([\s\S]*?)<\//gi
      while ((hit = blocks.exec(body))) {
        const text = vnOptionClean(hit[1])
        if (text) out.push(text)
      }
      if (out.length) return out
      // template 里存的就是「> ① …」三行（卡用的是「带圈数字」那条正则）
      for (const row of String(body).split(/\r?\n/)) {
        const line = row.replace(/^[ \t]*>?[ \t]*/, '')
        if (VN_OPTION_CIRCLED.indexOf(line.charAt(0)) < 0) continue
        const text = vnOptionClean(line)
        if (text) out.push(text)
      }
      return out
    }

    /**
     * 把卡里「显示」正则塞进正文的那段网页整块剪掉（2026-11-24）。
     *
     * 有些卡（比如「某张剧本卡」）带两条「显示」正则，把正文末尾的
     * <options> 或「> ①②③」替换成一大段网页（实测 7172 字，含 <style> 和 <script>），
     * 于是酒馆正文里选项是能点的按钮。可视觉小说拿到的正文里也带着这段 —— 按行拆句时
     * 每一行 CSS 都成一拍，十几句的剧情直接膨胀成 200 多拍，念白还会去念 body { padding: … }。
     *
     * 这里按「网页块的起止」整段剪掉，不做语法猜测：
     *   起点：```html 围栏 → 其次 <!DOCTYPE html> → 再次 <style / <template id="ew-raw">
     *   终点：围栏闭合 → 其次 </html> → 都没有就吃到结尾
     * 剪完剩下的就是故事原文；网页前后都有正文时（选项夹在中间那种）两边都保留。
     * 返回 { body, had }：had = 这一层确实带网页块。
     */
    /** 把「已经渲染成网页的代码块」还原成源码：`&lt;option&gt;` → `<option>` */
    function vnUnescapePage(source) {
      return String(source == null ? '' : source)
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#0*39;|&apos;/gi, "'")
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
    }

    /**
     * 这一段是不是「卡里正则换出来的那块网页」。
     * 判据只看内容：带 `<option>`、带 ew-raw 模板、或者是一整份 HTML 文档。
     */
    function vnLooksLikePage(source) {
      return /<option[\s>]|id=["']ew-raw["']|<!doctype\s+html|<html[\s>]/i.test(String(source || ''))
    }

    function vnStripPageBlock(source) {
      const text = String(source == null ? '' : source)
      // ★ 先认「已经渲染过」的形态（2.55.11）：
      // 宿主会把 ```html 围栏渲染成 `<pre><code class="language-html">…</code></pre>`，
      // 里面的标签全被转义成 `&lt;option&gt;`。于是围栏没了、`<!DOCTYPE` 也没了，
      // 下面那两条正则一条都不中 —— 整块 7000 字网页原样当正文拆句，选项一个也认不出
      // （2026-12-11 实测：第 3 楼 7785 字，正文里能读到 `body { padding: … }`，
      //  三个选项变成了「小红说：我也是刚来…」三句台词）。
      const codeRe = /<pre[^>]*>\s*<code[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi
      let page = ''
      let cut = false
      let kept = ''
      let last = 0
      let hitCode
      while ((hitCode = codeRe.exec(text))) {
        const inner = vnUnescapePage(hitCode[1])
        if (!vnLooksLikePage(inner)) continue
        kept += text.slice(last, hitCode.index)
        last = hitCode.index + hitCode[0].length
        page += (page ? '\n' : '') + inner
        cut = true
      }
      if (cut) {
        const body = (kept + text.slice(last))
          .replace(/[ \t]+\n/g, '\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim()
        return { body, had: true, page }
      }

      // 两种形态：整块网页（有围栏或 doctype，剪到闭合）、散装代码（只有 style/script，只删块）
      const whole = /```[ \t]*html|<!DOCTYPE\s+html/i.test(text)
      const loose = !whole && /id=["']ew-raw["']|<style[\s>]|<script[\s>]/i.test(text)
      if (!whole && !loose) return { body: text, had: false, page: '' }

      if (loose) {
        // 没有围栏：只把代码块本身去掉，后面的正文一个字都不动。
        // 剩下的空壳标签（<div class="ew-list"> 这种整行没字的）交给 vnBeats 那层删。
        const body = text
          .replace(/<style[\s\S]*?<\/style>/gi, '')
          .replace(/<script[\s\S]*?<\/script>/gi, '')
          .replace(/<template[^>]*>[\s\S]*?<\/template>/gi, '')
          .replace(/[ \t]+\n/g, '\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim()
        return { body, had: true, page: '' }
      }

      let start = -1
      const fence = text.search(/```[ \t]*html/i)
      if (fence >= 0) start = fence
      if (start < 0) {
        const doctype = text.search(/<!DOCTYPE\s+html/i)
        if (doctype >= 0) start = doctype
      }
      if (start < 0) {
        const marks = [text.search(/<style[\s>]/i), text.search(/<template[^>]*id=["']ew-raw["']/i)]
          .filter(index => index >= 0)
        if (marks.length) {
          start = Math.min.apply(null, marks)
          while (start > 0 && text.charAt(start - 1) !== '\n') start -= 1
        }
      }
      if (start < 0) return { body: text, had: false, page: '' }

      let end = text.length
      if (fence >= 0) {
        const close = text.indexOf('```', fence + 3)
        if (close >= 0) end = close + 3
      } else {
        const close = text.search(/<\/html>/i)
        if (close >= 0) end = close + 7
      }

      const body = (text.slice(0, start) + '\n' + text.slice(end))
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
      return { body, had: true, page: '' }
    }

    /**
     * 从一层正文里把选项抽出来，同时把那段文字从正文里剥掉（剥完的正文照旧拆句）。
     *
     * 返回 { options, body, html }：
     *   options 空数组 = 这一层没有选项，调用方什么都不做，行为与以前完全一致；
     *   body    永远是「可以拿去拆句的干净正文」—— 卡的正则换出来的网页已经先剪掉了；
     *   html    true  = 剪完什么都不剩（整层就是那段网页），正文拆不出句子，只能给按钮。
     *
     * loose = 要不要也认「1. 2. 3.」这类普通编号（默认认，控制台里能关）。
     */
    function vnOptionsOf(source, options) {
      const loose = !options || options.loose !== false
      const text = String(source == null ? '' : source)
      // 先剪网页再判断，后面所有分支都在这份干净正文上做。
      // 以前这里把整段 7742 字原样当 body 交出去，结果拆出 218 拍（每行 CSS 一拍）。
      const page = vnStripPageBlock(text)
      const clean = page.body
      const none = { options: [], body: clean, html: page.had && !clean }

      // D：这一层原本是网页。选项从 <template id="ew-raw"> 里抠回来，正文用剪干净的。
      if (page.had) {
        const list = vnOptionsFromHtml(page.page || text).filter(item => item.length >= 1 && item.length <= VN_OPT_TAG_MAX)
        if (list.length >= 2 && list.length <= 6) return { options: list, body: clean, html: !clean }
        // 抠不出选项也不算失败：正文已经洗干净了，继续按 A/B/C 试
      }

      if (!clean) return none

      // A：标准标签
      const block = clean.match(/<options>([\s\S]*?)<\/options>/i)
      if (block) {
        const after = clean.slice(block.index + block[0].length)
        // 规矩没变：选项块必须在末尾（后面只剩空行），不是「正文中间出现一个 options」就算。
        const atEnd = !after.trim()
        if (atEnd) {
          const list = []
          const re = /<option(?:\s[^>]*)?>([\s\S]*?)<\/option>/gi
          let hit
          while ((hit = re.exec(block[1]))) {
            const one = vnOptionClean(hit[1])
            if (one) list.push(one)
          }
          if (list.length >= 2 && list.length <= 6 && list.every(one => one.length >= 1 && one.length <= VN_OPT_TAG_MAX)) {
            return { options: list, body: clean.slice(0, block.index).trimEnd(), html: false }
          }
          // 标签在末尾、但条数不合规或某条长得像段落：不显示按钮，
          // 但壳子要洗掉 —— `<options>` / `</option>` 不是内容，留在正文里会被拆成拍、
          // 一句句念出来。洗完剩下的文字照旧当普通正文显示，信息不丢。
          const flat = block[1]
            .replace(/<[^>]*>/g, '\n')
            .split(/\r?\n/)
            .map(row => vnOptionClean(row))
            .filter(Boolean)
            .join('\n')
          const body = (clean.slice(0, block.index).trimEnd() + (flat ? '\n\n' + flat : '')).trim()
          return { options: [], body: body || clean, html: false }
        }
      }

      // B / C：从末尾往上连着数。B 一定认；C 只有 loose 打开才认。
      const rows = clean.split('\n')
      let end = rows.length - 1
      while (end >= 0 && !rows[end].trim()) end -= 1
      const picked = []
      let start = end
      while (start >= 0) {
        const row = rows[start]
        const circled = row.match(/^\s*(?:>\s*)?([①②③④⑤⑥])\s*(.+?)\s*$/)
        const numbered = loose ? row.match(/^\s*(?:>\s*)?([0-9A-Fa-f])[.、:：)）]\s*(.+?)\s*$/) : null
        const hit = circled || numbered
        if (!hit) break
        const one = vnOptionClean(hit[2])
        // 带圈的是明确写法（80 字），裸编号最容易被正文列表冒充（40 字）
        if (!one || one.length > (circled ? VN_OPT_MARK_MAX : VN_OPT_LOOSE_MAX)) break
        picked.unshift(one)
        start -= 1
      }
      if (picked.length >= 2 && picked.length <= 6) {
        return { options: picked, body: rows.slice(0, start + 1).join('\n').trimEnd(), html: false }
      }

      return none
    }

    // 选项按钮的两个偏好（总开关 / 宽松模式）。默认都开 —— 装了就该用得上。
    // 存 localStorage（跟音量、朗读那些一样是本机偏好），改完派一个事件让开着的舞台立刻跟上。
    const VN_OPT_ON = 'dsh-breeze-options'
    const VN_OPT_LOOSE = 'dsh-breeze-options-loose'
    // 立绘微动（2.44.0）：纯观感，跟具体的局无关，所以也是本机偏好而不是按局存。
    // 默认开 —— 关掉只是「看着更静」，不影响任何功能。
    const VN_FIG_IDLE = 'dsh-breeze-figure-idle'
    // 立绘微动的两个手感值（2.52.4）：起伏多大、一个来回复多快。
    //
    // 为什么做成可调：参考值是量着别人的游戏定的 —— 上半身浮动约身高 1.8%、周期 2.5 秒。
    // 原来写死 0.6% / 3.8 秒，比它小三分之二，看着像「几乎不动」。参数放在本机（跟开关同一个理由：
    // 这是观感，不是这张卡的数据），单位分别是「占身高的百分比」和「秒」。
    const VN_FIG_AMP = 'dsh-breeze-figure-amp'
    const VN_FIG_BREATH = 'dsh-breeze-figure-breath'
    const FIG_AMP_DEF = 1.8
    const FIG_AMP_MIN = 0.4
    const FIG_AMP_MAX = 3.2
    const FIG_BREATH_DEF = 2.6
    const FIG_BREATH_MIN = 1.6
    const FIG_BREATH_MAX = 6

    function vnOptionsPref(key, fallback) {
      try {
        const raw = window.localStorage.getItem(key)
        if (raw === null) return fallback
        return raw !== '0'
      } catch (error) { void error; return fallback }
    }
    function vnOptionsSave(key, on) {
      try { window.localStorage.setItem(key, on ? '1' : '0') } catch (error) { void error }
      try { window.dispatchEvent(new CustomEvent('dsh-vn-options')) } catch (error) { void error }
    }

    /**
     * 数字型本机偏好（2.52.4）。
     *
     * 读的时候一律夹在 [min, max] 里：老版本存过什么、手改过 localStorage、滑条范围后来收窄了，
     * 都不能让舞台拿到一个离谱的数（幅度存成 80 就是把立绘撕开）。存不存在都回默认，不抛。
     */
    function vnNumPref(key, fallback, min, max) {
      let raw = null
      try { raw = window.localStorage.getItem(key) } catch (error) { void error }
      const value = Number(raw)
      if (raw === null || raw === '' || !Number.isFinite(value)) return fallback
      return Math.min(max, Math.max(min, value))
    }
    function vnNumSave(key, value) {
      try { window.localStorage.setItem(key, String(value)) } catch (error) { void error }
      try { window.dispatchEvent(new CustomEvent('dsh-vn-options')) } catch (error) { void error }
    }

    /**
     * 舞台要的那两个手感值（2.52.4）。控制台和舞台都走这一个入口 ——
     * 各读各的 localStorage 迟早出现「滑条上写 2.0%、实际跑 1.8%」。
     */
    function figMotionTune() {
      return {
        amp: vnNumPref(VN_FIG_AMP, FIG_AMP_DEF, FIG_AMP_MIN, FIG_AMP_MAX),
        breath: vnNumPref(VN_FIG_BREATH, FIG_BREATH_DEF, FIG_BREATH_MIN, FIG_BREATH_MAX),
      }
    }

    // ---------- 说话时的胸口微动（2.47.0）----------
    //
    // 这份设置**存在后端**（data/vn-figure-fx.json），不是 localStorage：
    // 它描述的是「这张立绘的胸线在哪个高度」，换台机器、换个浏览器都该一样。
    // 立绘微动那种纯观感偏好才适合放本机。
    //
    // 前端只缓存一份快照，不许自己造默认值 —— 默认位置和取值范围都由后端给，
    // 两边各留一份副本迟早对不上（表现是「界面拖到头了，存进去的是另一个数」）。
    const VN_FIGURE_FX_EVENT = 'dsh-vn-figure-fx'
    let figureFxBook = null // null = 还没读到
    let figureFxBusy = null

    /** 读当前缓存。没读到之前一律回「关着」，绝不用猜的位置先动起来。 */
    function figureFxSnapshot() {
      return figureFxBook
    }

    /** 拉一次后端。并发调用合并成一个请求。 */
    function figureFxReload() {
      if (figureFxBusy) return figureFxBusy
      figureFxBusy = (async () => {
        // 舞台有可能比「插件注册 host」更早挂上（host 在文件末尾才赋值）。
        // 这里等一下再试，别把「还没准备好」当成「没有这个通道」—— 只试一次的话，
        // 早挂载的那一局会一直不动，直到手动刷新页面，看着像功能没做。
        for (let i = 0; i < 8 && !host; i += 1) {
          await new Promise((done) => setTimeout(done, 250))
        }
        if (!host) {
          figureFxBusy = null
          return null
        }
        try {
          const result = await host.call('figure-fx', {})
          if (result && result.ok) {
            figureFxBook = result
            try { window.dispatchEvent(new CustomEvent(VN_FIGURE_FX_EVENT)) } catch (error) { void error }
            return result
          }
        } catch (error) {
          // 读不到就保持「关着」—— 这个功能坏了不该连累舞台，静默降级
          void error
        } finally {
          figureFxBusy = null
        }
        return null
      })()
      return figureFxBusy
    }

    /**
     * 两个人名是不是「同一个人」（与后端 `index.mjs` 的 `fxSamePerson` 同一套规则）。
     *
     * 标定按人名存，而舞台上的名字来自正文（常是简称「小艾」），立绘目录里却是全名
     * （「小艾·示例」）—— 只按字面量查，就会出现「标好了但舞台上不动」。
     * 规则只有两条：去掉 `·` 后相同；一方是另一方前缀（都 ≥2 字）。不认中间子串。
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
     * 标定面板里那张大图的**固定高度**（px），宽度按图片比例算。
     *
     * 为什么不「宽度固定 + 高度按比例」：竖的全身像会把整行撑到 500 高，翻到下一张方图
     * 又缩回去，整个控制台跟着一上一下。固定高度之后，面板高度永远一样，只是宽窄不同。
     */
    const FX_SHOT_H = 420

    /** 人物页的排序偏好。纯界面习惯，存自己浏览器里（不进数据文件、不跟卡走）。 */
    const PEOPLE_SORT_KEY = 'dsh-breeze-people-sort'
    /**
     * 六个选项 = 三个排序依据 × 正反。
     *
     * 为什么合并成一个下拉：三颗按钮 + 一颗升降序按钮，用户要先点依据再点方向，
     * 还看不出「现在到底是哪一档」。六个选项直接写成人话（「女的在前」「立绘多的在前」
     * 「名字 A → Z」），点一次就到，选中态由下拉自己显示。
     *
     * 存的是 `<依据>:<方向>`，只用一个 localStorage 键。
     * 老值（只有 `female` / `figures` / `name`）照样认，方向取该依据的默认。
     */
    const PEOPLE_SORT_DEF = { female: 'asc', figures: 'desc', name: 'asc' }
    const PEOPLE_SORT_OPTS = [
      ['female:asc', '女的在前（女 → 男）'],
      ['female:desc', '男的在前（男 → 女）'],
      ['figures:desc', '立绘多的在前'],
      ['figures:asc', '立绘少的在前'],
      ['name:asc', '名字 A → Z（拼音）'],
      ['name:desc', '名字 Z → A（拼音）'],
    ]
    function peopleSortLoad() {
      try {
        const raw = String(window.localStorage.getItem(PEOPLE_SORT_KEY) || '')
        const [got, dir] = raw.split(':')
        const key = got === 'figures' || got === 'name' ? got : 'female'
        const way = dir === 'asc' || dir === 'desc' ? dir : PEOPLE_SORT_DEF[key]
        return key + ':' + way
      } catch (error) { return 'female:asc' }
    }
    function peopleSortSave(id) {
      try { window.localStorage.setItem(PEOPLE_SORT_KEY, String(id || 'female:asc')) } catch (error) { void error }
    }

    /**
     * 人物列表排序（纯函数，测试直接跑这一份）。
     *
     * `mode` 是三个依据之一，`desc` 决定正反（不传就按各依据的默认）。
     * 方向只作用在**主依据**上，并列时仍按固定的次依据走 —— 三档都是同一套规则：
     *   性别档：女 → 未定 → 男。未定排中间不排最后，它正是还需要你点一下的那批人。
     *   立绘档：张数多的在前。
     *   名字档：拼音（`localeCompare('zh-Hans-CN')`）。
     */
    function fxSortPeople(list, mode, desc) {
      const rank = (row) => (row && row.gender === '女' ? 0 : row && row.gender === '男' ? 2 : 1)
      const byName = (a, b) => String(a && a.name || '').localeCompare(String(b && b.name || ''), 'zh-Hans-CN')
      const key = mode === 'name' || mode === 'figures' ? mode : 'female'
      const down = typeof desc === 'boolean' ? desc : PEOPLE_SORT_DEF[key] === 'desc'
      const dir = down ? -1 : 1
      const rows = (list || []).slice()
      // 主依据的「自然顺序」一律按升序写，方向只乘在它上面：
      //   性别 = 女(0) → 未定(1) → 男(2)，立绘 = 少的在前，名字 = A → Z。
      // 于是 desc 对三档的含义各自成立（女→男 反过来就是男→女，立绘反过来就是多的在前）。
      rows.sort((a, b) => {
        if (key === 'name') return (dir * byName(a, b)) || 0
        const primary = key === 'figures' ? ((a.moods || 0) - (b.moods || 0)) : (rank(a) - rank(b))
        const second = key === 'figures' ? (rank(a) - rank(b)) : ((b.moods || 0) - (a.moods || 0))
        return (dir * primary) || second || byName(a, b)
      })
      return rows
    }

    /**
     * 情绪键 → 中文小标签。只为了好认，不是规则：认不出就原样显示（这张卡可能用
     * `joy`、`生气`、`smile_2` 任何写法）。写死一张表只是让「好几张图」能一眼分清。
     */
    const FX_MOOD_WORDS = {
      joy: '开心', happy: '开心', smile: '微笑', laugh: '笑', laugh2: '笑',
      angry: '生气', mad: '生气', sad: '难过', cry: '哭', tear: '哭',
      shy: '害羞', blush: '脸红', surprise: '惊讶', shock: '震惊',
      fear: '害怕', scared: '害怕', worry: '担心', calm: '平静',
      normal: '平常', default: '默认', idle: '常态', think: '思考',
      thinking: '思考', serious: '严肃', sleep: '睡', pain: '痛', hurt: '受伤',
    }
    function fxMoodLabel(key) {
      const text = String(key || '').trim()
      if (!text) return '默认'
      return FX_MOOD_WORDS[text.toLowerCase()] || text
    }

    /** 在一张「人名 → 值」的表里找到这个人。先精确，再按同人规则。找不到回空串。 */
    function fxFindName(table, who) {
      const want = String(who || '').trim()
      if (!table || !want) return ''
      if (table[want] !== undefined) return want
      const keys = Object.keys(table)
      for (let i = 0; i < keys.length; i += 1) {
        if (fxSamePerson(keys[i], want)) return keys[i]
      }
      return ''
    }

    /**
     * 这次的位置存在哪个键上（跟后端 `fxSpotKey` 同一条规则）。
     * 给了图键 → `@校服:joy`；没给 → 套名（空串 = 默认套）。
     */
    function fxSpotKey(image, outfit) {
      const pic = String(image || '').trim()
      if (pic) return '@' + pic
      return String(outfit || '').trim()
    }

    /**
     * 从标定表里取这次该用的位置，**逐级回落**，并说清用的是哪一级：
     *
     *   ① `@<图键>`  这一张图自己标的 —— 主依据
     *   ② `<套名>`   这一套的兜底（老数据大多在这一级）
     *   ③ `''`       默认套的兜底
     *
     * 为什么主依据是图而不是套：同一套衣服换个动作，胸线能差十来个点，
     * 一套共用一份必然有一半是歪的（用户 2.52.3 反馈）。
     * 返回 `{ spot, level }`；一级都没有回 null（调用方自己用全局默认值）。
     */
    function fxSpotFind(table, image, outfit) {
      if (!table) return null
      const pic = String(image || '').trim()
      const slot = String(outfit || '').trim()
      if (pic && table['@' + pic]) return { spot: table['@' + pic], level: 'image' }
      if (slot && table[slot]) return { spot: table[slot], level: 'outfit' }
      if (table['']) return { spot: table[''], level: 'base' }
      return null
    }

    /**
     * 年龄文字 → 儿童 / 老年（2.56.9）。胸口微动只给成年人：老人、小孩不要抖。
     * 认数字（12、17岁、84）或词（儿童 / 老年 / 老太太…）；认不出（空、中年、青年）返回空串 = 不拦。
     * 分档：< 14 岁算儿童，>= 60 岁算老年（用户说的「老人儿童」，少年不算在里头）。
     */
    function fxAgeBand(text) {
      const raw = String(text || '').trim()
      if (!raw) return ''
      const num = /(\d{1,3})/.exec(raw)
      if (num) {
        const age = Number(num[1])
        if (Number.isFinite(age) && age >= 0 && age <= 130) {
          if (age < 14) return 'child'
          if (age >= 60) return 'elder'
          return ''
        }
      }
      if (/儿童|孩童|小孩|幼儿|幼童|娃娃|孩子|幼女|幼子|男童|女童/.test(raw)) return 'child'
      if (/老年|老人|年迈|高龄|老太|老头|老汉|老妇|老翁|老婆婆|老爷爷|老奶奶/.test(raw)) return 'elder'
      return ''
    }

    /**
     * 某个人这一帧该用哪组数字，返回 null = 不动。
     *
     * 门（全过才动）：总开关开着、是女性、**不是老人或儿童**（2.56.9）、没被单独关掉、有位置；
     * 另有 2.56.3 的「这一张被标成不动」（book.still）—— 也是直接跳过（背面 / 侧面这种单张）。
     * 「是女性」这一条是硬要求：这个效果只对女性角色有意义，男性立绘不要。
     * 性别未知（空串）也当作不动 —— 宁可少动一个，不要动错一个。
     * 年龄认不出（空串）照常动：只有明确是老人 / 儿童才拦。
     *
     * `look` 里四项：`image`（这一帧实际用的那张图的键，可以不传）、
     * `outfit`（这一拍穿的套）、`gender`、`age`（年龄文字：变量里的年龄 + 路人年龄词）。
     * 用对象而不是位置参数，是因为把「套」和「图」两个字符串传反了不会报错、只会静静用错位置。
     */
    function figureFxFor(book, name, look) {
      if (!book || book.on !== true) return null
      const pick = look && typeof look === 'object' ? look : {}
      if (String(pick.gender || '') !== '女') return null
      if (fxAgeBand(pick.age)) return null
      const who = String(name || '').trim()
      if (!who) return null
      const offKey = fxFindName(book.off, who)
      if (offKey && book.off[offKey] === true) return null
      // 2.56.3：这一张图被单独设成「不动」（背面 / 侧面这种姿势动起来难看）→ 跳过；
      // 同一个人换个表情照常动。按图键 `@图键` 记，跟标定的键同一种写法。
      const stills = book.still && typeof book.still === 'object' ? book.still : null
      const stillKey = stills ? fxFindName(stills, who) : ''
      const stillTable = stillKey ? stills[stillKey] : null
      const imageKey = String(pick.image || '').trim()
      if (imageKey && stillTable && stillTable['@' + imageKey] === true) return null
      const key = fxFindName(book.people, who)
      const table = key ? book.people[key] : null
      const found = fxSpotFind(table, pick.image, pick.outfit)
      const spot = (found && found.spot) || book.defaults
      if (!spot) return null
      return {
        cy: spot.cy,
        cx: spot.cx,
        rx: spot.rx,
        // 2.53.0：上抬 / 微颤各一套「幅度 + 节奏」，全局一份（位置才按人/按图存）。
        // 缺项按后端同一组默认值兜底 —— 界面还没读到设置时也不至于不动。
        lift: typeof book.lift === 'number' ? book.lift : 2.8,
        liftDur: typeof book.liftDur === 'number' ? book.liftDur : 2.6,
        jitter: typeof book.jitter === 'number' ? book.jitter : 0.4,
        jitterDur: typeof book.jitterDur === 'number' ? book.jitterDur : 0.4,
      }
    }

    // 把一轮正文拆成逐句：台词（带说话人）和旁白（按行）
    function vnBeats(text, lines, names, playerName) {
      // MVU 的开场块和状态入口不该当成句子念出来；
      // 再兜一层「网页残渣」——有的卡不带 ```html 围栏，直接把 <style>/<script> 塞进正文，
      // 不剥的话每一行 CSS 都会变成一拍（实测一层 218 拍）。这里只删代码块和**没有字的**壳标签行，
      // 带正文的标签行（比如 <p>小红摇了摇头。</p>）原样留着，交给下面按行拆句。
      const source = String(text || '')
        .replace(/<initvar>[\s\S]*?<\/initvar>/gi, '')
        .replace(/<mvu-status\s*\/>/gi, '')
        .replace(/<状态>[\s\S]*?<\/状态>/gi, '')
        .replace(/<UpdateVariable>[\s\S]*?<\/UpdateVariable>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/^[ \t]*<![Dd][Oo][Cc][Tt][Yy][Pp][Ee][^>]*>[ \t]*$/gm, '')
        .replace(/^[ \t]*<\/?(?:html|head|body|meta)\b[^>]*>[ \t]*$/gim, '')
        // 整行只有一个标签、一个字都没有（网页留下的空壳）：删掉。带字的行不动。
        .replace(/^[ \t]*<[^>]+>[ \t]*$/gm, '')
      const list = Array.isArray(lines) ? lines : []
      const pool = Array.isArray(names) ? names.filter(Boolean) : []
      const byRow = () => {
        const tokens = vnTokens(pool, playerName)
        const beats = []
        let previous = ''
        const rows = []
        source.split('\n').map((row) => row.trim()).filter(Boolean).forEach((row) => {
          // 一整段既没换行也没引号的长叙述：按句末标点切开，别让整轮挤成一页
          if (row.length > 120 && vnQuoteRanges(row).length === 0) {
            row.split(/(?<=[。！？…!?])/).map((part) => part.trim()).filter(Boolean).forEach((part) => rows.push(part))
            return
          }
          rows.push(row)
        })
        rows.forEach((row) => {
          const quoted = vnQuoteRanges(row).length > 0
          const guess = quoted ? vnGuessSpeaker(row, tokens) : ''
          if (guess) {
            beats.push({ kind: 'line', text: row, speaker: guess, emotion: 'neutral', guessed: false })
            previous = guess
          } else if (quoted && previous) {
            // 这一行没有线索：先按「还是上一个人在说」处理，标成 guessed 交给第二遍
            beats.push({ kind: 'line', text: row, speaker: previous, emotion: 'neutral', guessed: true })
          } else {
            beats.push({ kind: 'narration', text: row })
          }
        })
        // 第二遍：夹在同一个 NPC 两句之间、整行只有一句短引号 —— 这种基本都是主角在搭话。
        // 第二人称叙事里主角的对白往往只有「「几天。」」这么短，正文里不带任何名字。
        for (let i = 1; i + 1 < beats.length; i += 1) {
          const current = beats[i]
          if (current.kind !== 'line' || !current.guessed) continue
          if (current.text.replace(/\s/g, '').length > 16) continue
          const before = beats[i - 1]
          const after = beats[i + 1]
          if (before.kind !== 'line' || after.kind !== 'line') continue
          if (!playerName || before.speaker !== after.speaker || before.speaker === playerName) continue
          current.speaker = playerName
        }
        for (const item of beats) delete item.guessed
        return beats
      }

      // 返回 { beats, guessed }：guessed 表示「标注和正文对不上，说话人是猜的」——
      // 这份名单可信度最低，上报时标成 guess，后端就不会让它覆盖精确标注那一份。
      if (!list.length || /^\s*(```|~~~)/m.test(source)) return { beats: byRow(), guessed: true }

      let cursor = 0
      let matched = 0
      const segments = []
      let narration = []
      const flush = () => {
        if (narration.length) {
          segments.push({ kind: 'text', text: narration.join('\n') })
          narration = []
        }
      }
      for (const row of source.split('\n')) {
        const hits = []
        for (const range of vnQuoteRanges(row)) {
          const quote = row.slice(range[0] + 1, range[1] - 1).trim()
          for (let at = cursor; at < list.length; at += 1) {
            if (String(list[at].quote || '').trim() !== quote) continue
            hits.push({ range, hit: list[at] })
            cursor = at + 1
            matched += 1
            break
          }
        }
        if (!hits.length) {
          narration.push(row)
          continue
        }
        flush()
        if (hits.length === 1) {
          segments.push({ kind: 'line', text: row, speaker: hits[0].hit.speaker, emotion: hits[0].hit.emotion })
          continue
        }
        // 模型有时把整轮写成一大段，一行里塞了好几句台词。
        // 只按换行切的话整轮只剩一页，正文看着像小说。按引号切开，一句一拍。
        const lead = row.slice(0, hits[0].range[0]).trim()
        if (lead) segments.push({ kind: 'text', text: lead })
        hits.forEach((entry, index) => {
          const start = entry.range[0]
          const end = index + 1 < hits.length ? hits[index + 1].range[0] : row.length
          const piece = row.slice(start, end).trim()
          if (!piece) return
          segments.push({ kind: 'line', text: piece, speaker: entry.hit.speaker, emotion: entry.hit.emotion })
        })
      }
      flush()
      if (!matched) return { beats: byRow(), guessed: true }

      const beats = []
      segments.forEach((segment) => {
        if (segment.kind === 'line') {
          beats.push({ kind: 'line', text: segment.text.trim(), speaker: segment.speaker, emotion: segment.emotion })
          return
        }
        segment.text.split('\n')
          .map((row) => row.trim())
          .filter(Boolean)
          .forEach((row) => beats.push({ kind: 'narration', text: row }))
      })
      return { beats, guessed: false }
    }

    // 朗读 / 自动都是「楼层级」的开关：每一楼各管自己，默认关，也不记忆。
    //
    // 关键：Tavern 的 tavernSpeech 全局只有一个喇叭，新的 speak() 一进来就先 stop() 掉上一句。
    // 聊天里每一楼都挂着自己的阅读器，所以只要有两层同时在念，就会互相打断 —— 听感就是一卡一卡、
    // 只出一两个音。这里做一个全局仲裁：同一时刻只允许一层持有话筒，且新楼层出现时旧楼层一律闭嘴。
    const readerRegistry = new Map()
    let micOwner = null
    let latestGame = ''
    let latestTurn = 0
    let readerSeq = 0

    function newReaderId() {
      readerSeq += 1
      return 'vn-reader-' + readerSeq
    }

    /** 这一层要念了：先把别层按下去，话筒只留一个 */
    function claimMic(id, turn, stop) {
      readerRegistry.set(id, { turn: Number(turn) || 0, stop })
      if (micOwner && micOwner !== id) {
        const previous = readerRegistry.get(micOwner)
        if (previous) previous.stop()
      }
      micOwner = id
    }

    function releaseMic(id) {
      readerRegistry.delete(id)
      if (micOwner === id) micOwner = null
    }

    /** 退场时用：返回「刚才话筒是不是我的」，只有是我的才该去停音频 */
    function dropMic(id) {
      const owned = micOwner === id
      releaseMic(id)
      return owned
    }

    // 「最新一层」= 现在**还挂在页面上**的楼层里号最大的那个。
    //
    // 这里以前是一个只增不减的 latestTurn（`if (value <= latestTurn) return`），
    // 它不会因为楼层消失而退回去 —— 删掉最后一层、重新生成让轮次变小，
    // 真正的最后一层就会被判成「旧层」，把自己折成一条摘要（2.13.0 的现场：
    // 第 15 层明明是最后一条，却显示成一行）。改成按挂载登记算，删了就退回去。
    const mountedTurns = new Map()

    function latestMounted(gameId) {
      const box = mountedTurns.get(String(gameId || ''))
      if (!box || !box.size) return 0
      let max = 0
      for (const key of box.keys()) if (key > max) max = key
      return max
    }

    /** 重算「最新一层」，变了就通知所有楼层。返回最新值 */
    function retuneLatest(gameId) {
      const game = String(gameId || '')
      const next = latestMounted(game)
      if (game === latestGame && next === latestTurn) return next
      // 真的来了新的一层（而不是删掉了一层）：比它旧的楼层全部关掉（朗读和自动都归零）
      const grew = game !== latestGame || next > latestTurn
      latestGame = game
      latestTurn = next
      if (grew) {
        for (const entry of [...readerRegistry.values()]) {
          if (entry.turn < next) entry.stop()
        }
        micOwner = null
      }
      notifyLatest(next, game)
      return next
    }

    /** 这一层出现在页面上（引用计数：同一层可能同时被楼层和阅读器画两遍） */
    function mountTurn(gameId, turn) {
      const game = String(gameId || '')
      const key = Number(turn) || 0
      if (!game || !key) return
      let box = mountedTurns.get(game)
      if (!box) { box = new Map(); mountedTurns.set(game, box) }
      box.set(key, (box.get(key) || 0) + 1)
      retuneLatest(game)
    }

    function unmountTurn(gameId, turn) {
      const game = String(gameId || '')
      const key = Number(turn) || 0
      const box = mountedTurns.get(game)
      if (!box || !key) return
      const left = (box.get(key) || 0) - 1
      if (left >= 1) box.set(key, left)
      else box.delete(key)
      if (!box.size) mountedTurns.delete(game)
      retuneLatest(game)
    }

    // ---------- 阅读形态（M4）：旧层折叠 + 全屏重温 ----------
    //
    // 折叠只影响「怎么画」，不影响「有什么数据」。两样东西得留在模块级：
    //
    //  ① 楼层档案：一层折叠成一行之后，它的正文还在 props 里；但宿主可能把滚出视野的
    //     楼层卸载掉，那时再点「重温」就什么也拿不到了。所以每次渲染都往这儿抄一份，
    //     卸载不删 —— 20 层对话也就 20 条短文本，留着比重新问宿主便宜。
    //  ② 最新层号的通知：latestTurn 是模块变量，改了不会触发重渲染。以前「按钮文案跟着变」
    //     不需要响应式，现在「这一层该不该折叠」需要 —— 所以加一张订阅表。
    const turnArchive = new Map()

    function archiveTurn(gameId, turn, payload) {
      const game = String(gameId || '')
      const key = Number(turn) || 0
      if (!game || !key) return
      let box = turnArchive.get(game)
      if (!box) { box = new Map(); turnArchive.set(game, box) }
      box.set(key, payload)
    }

    function archivedTurn(gameId, turn) {
      const box = turnArchive.get(String(gameId || ''))
      return box ? (box.get(Number(turn) || 0) || null) : null
    }

    /** 这一局已经见过的楼层号，升序 */
    function archivedTurns(gameId) {
      const box = turnArchive.get(String(gameId || ''))
      if (!box) return []
      return [...box.keys()].sort((a, b) => a - b)
    }

    // 订阅按局分开：同一页面里切卡时，别让上一局的层号串到这一局
    const latestListeners = new Map()
    function watchLatest(gameId, fn) {
      const game = String(gameId || '')
      let set = latestListeners.get(game)
      if (!set) { set = new Set(); latestListeners.set(game, set) }
      set.add(fn)
      return () => {
        set.delete(fn)
        if (!set.size) latestListeners.delete(game)
      }
    }
    function notifyLatest(value, game) {
      const set = latestListeners.get(String(game || ''))
      if (!set) return
      for (const fn of [...set]) {
        try { fn(value) } catch (error) { void error }
      }
    }

    // 全屏读完退出时，页面里最新那层要重新挑一次曲（它原本被全屏顶掉了主导权）。
    const bgmBumpListeners = new Set()
    function bumpBgm() {
      for (const fn of [...bgmBumpListeners]) {
        try { fn() } catch (error) { void error }
      }
    }
    function watchBgmBump(fn) {
      bgmBumpListeners.add(fn)
      return () => bgmBumpListeners.delete(fn)
    }

    // 全屏阅读器开着的时候，页面里那一层要让出「配乐主导权」——
    // 不然两边各挑一首，同一秒互相 stop，听感就是一直断。
    let readerOpenCount = 0
    function readerIsOpen() { return readerOpenCount > 0 }
    function enterReader() { readerOpenCount += 1; bumpBgm() }
    function leaveReader() { readerOpenCount = Math.max(0, readerOpenCount - 1); bumpBgm() }

    // 阅读进度：按局存「读到第几层第几拍」。验收那条「中途退出不丢进度」靠它。
    const READER_KEY = 'dsh-breeze-reader'
    function readerProgress(gameId) {
      try {
        const all = JSON.parse(localStorage.getItem(READER_KEY) || '{}')
        const one = all && all[String(gameId || '')]
        if (!one) return null
        return { turn: Number(one.turn) || 0, at: Number(one.at) || 0 }
      } catch (error) { return null }
    }
    function saveReaderProgress(gameId, turn, at) {
      try {
        const all = JSON.parse(localStorage.getItem(READER_KEY) || '{}')
        all[String(gameId || '')] = { turn: Number(turn) || 0, at: Number(at) || 0 }
        localStorage.setItem(READER_KEY, JSON.stringify(all))
      } catch (error) { void error }
    }

    // 每层「读到第几拍」。
    //
    // 楼层读到第几句是 VnTurn 自己的 state，外面改不了；全屏阅读器是另一个 VnTurn 实例，
    // 它翻到第 30 句、退出，页面里那一层还停在它原本的句子（通常就是第 1 句）——
    // 用户看到的就是「退出后进度没了」。
    //
    // 所以两件事：① 记下每层读到哪儿（楼层被虚拟列表卸载再挂回来也能接上）；
    // ② 退出时按 (局, 层) 通知还挂着的那个实例，把它的 index 推过去。
    const turnSpots = new Map()

    function rememberSpot(gameId, turn, at) {
      const game = String(gameId || '')
      const key = Number(turn) || 0
      if (!game || !key) return
      let box = turnSpots.get(game)
      if (!box) { box = new Map(); turnSpots.set(game, box) }
      box.set(key, Math.max(0, Number(at) || 0))
    }

    function spotOf(gameId, turn) {
      const box = turnSpots.get(String(gameId || ''))
      if (!box) return null
      const got = box.get(Number(turn) || 0)
      return typeof got === 'number' ? got : null
    }

    // 还挂着的楼层按 (局, 层) 订阅；退出全屏时把读到的句子推给它们。
    const resumeListeners = new Set()

    function watchResume(gameId, turn, fn) {
      const entry = { game: String(gameId || ''), turn: Number(turn) || 0, fn }
      resumeListeners.add(entry)
      return () => resumeListeners.delete(entry)
    }

    function tellResume(gameId, turn, at) {
      const game = String(gameId || '')
      const key = Number(turn) || 0
      const beat = Math.max(0, Number(at) || 0)
      for (const entry of [...resumeListeners]) {
        if (entry.game !== game || entry.turn !== key) continue
        try { entry.fn(beat) } catch (error) { void error }
      }
    }

    /** 翻页后等这么久再出声，让人先看清字 */
    const VN_SPEAK_DELAY_MS = 500

    // ---------- 正文样式偏好 ----------
    // Tavern 自己把「用内置还是用插件的正文样式」存在 localStorage：
    //   键   dsh-tavern-turn-view（卡片自带视图时会多一段 :<卡片路径>）
    //   值   dsh-tavern:builtin 或 <插件所有者>:<视图 id>
    // 我们不去猜，直接读写同一个键，这样插件自己的入口也能切，用户不用去
    // 「酒馆状态」里找下拉。改完要刷新页面——Tavern 不会监听存储变化。
    const VN_VIEW_KEY = 'dsh-tavern-turn-view'
    const VN_VIEW_ID = 'dsh-tavern-visual-novel:vn'
    const VN_VIEW_BUILTIN = 'dsh-tavern:builtin'

    function vnStyleKey() {
      try {
        for (let i = 0; i < localStorage.length; i += 1) {
          const key = localStorage.key(i)
          if (key && key.indexOf(VN_VIEW_KEY + ':') === 0) return key
        }
      } catch (error) { void error }
      return VN_VIEW_KEY
    }

    function vnStylePref() {
      try {
        const stored = localStorage.getItem(vnStyleKey()) || localStorage.getItem(VN_VIEW_KEY) || ''
        return stored === VN_VIEW_BUILTIN ? 'builtin' : 'vn'
      } catch { return 'vn' }
    }

    function saveVnStylePref(kind) {
      const value = kind === 'builtin' ? VN_VIEW_BUILTIN : VN_VIEW_ID
      try { localStorage.setItem(vnStyleKey(), value) } catch (error) { void error }
      try { localStorage.setItem(VN_VIEW_KEY, value) } catch (error) { void error }
      // 2.58.0：样式一改就顺手告诉后端 —— 关掉显示后后端不再把段落 / 工具发给模型
      try { void syncModelGates() } catch (error) { void error }
      return kind === 'builtin' ? 'builtin' : 'vn'
    }

    // ---------- 模型闸门同步（2.58.0）----------
    // 正文样式以前只是浏览器本地偏好（localStorage），后端看不见：切回内置正文后，
    // 换装 / 配乐 / 台词标注 / 选项预设的提示词段落与结算工具照样塞进模型请求。
    // 现在页面一加载（两种样式都会加载到这里）就把「显示着没有」推给后端存盘：
    //   · 显示关着 → 后端把所有段落 / 工具都停发（默认行为，不用另开开关）；
    //   · 台词标注还要过「显示」页那个开关；配音插件在的时候标注工具是它的
    //     （voice_cast_submit），由这里顺手推给它的 annotate-gate。
    // 后端 / 宿主接口还没就绪时返回 false，调用方隔一秒重试（最多 20 次）。
    function syncModelGates() {
      if (!host) return Promise.resolve(false)
      const on = vnStylePref() !== 'builtin'
      return Promise.resolve()
        .then(() => host.call('display-set', { on }))
        .then((res) => {
          const annotateOn = !(res && res.annotateOn === false)
          const api = uiNow()
          if (!api || typeof api.callHost !== 'function') return true
          return Promise.resolve()
            .then(() => api.callHost('dsh-tavern-voice/annotate-gate', { on: on && annotateOn }))
            .catch(() => true)
            .then(() => true)
        })
        .catch(() => false)
    }

    // ---------- 背景音乐（M3：地点 × 情绪） ----------
    //
    // 挑哪一首全在服务端（/bgm）：本卡 → 通用 → 老目录，文件名写「地点_情绪」。
    // 这里只管三件事：
    //   ① 什么时候换：地点变 / 情绪组变 / 命中特殊场景。翻页不换 —— 一句一换听着像坏了。
    //   ② 怎么换：两个 <audio> 交叉淡入淡出，切歌不「咔」一下。
    //   ③ 关掉舞台还在放：播放器挂在模块级，不跟着组件卸载。
    const BGM_MOOD_BY_EMOTION = {
      admiration: 'happy', amusement: 'happy', anger: 'angry', annoyance: 'angry',
      approval: 'happy', caring: 'love', confusion: 'tense', curiosity: 'tense',
      desire: 'love', disappointment: 'sad', disapproval: 'angry', disgust: 'angry',
      embarrassment: 'love', excitement: 'happy', fear: 'tense', gratitude: 'happy',
      grief: 'sad', joy: 'happy', love: 'love', nervousness: 'tense',
      neutral: 'calm', optimism: 'happy', pride: 'happy', realization: 'tense',
      relief: 'calm', remorse: 'sad', sadness: 'sad', surprise: 'tense',
    }
    // 6 组的中文名。与 library.mjs 的 BGM_LABEL 是同一份，改一处要改两处
    const BGM_GROUP_LABEL = {
      happy: '开心', tense: '忧虑', sad: '悲伤', angry: '愤怒', love: '亲密', calm: '平静',
    }
    const BGM_GROUPS = Object.keys(BGM_GROUP_LABEL)
    const BGM_PREF_KEY = 'dsh-breeze-bgm'
    const bgmListeners = new Set()

    /**
     * 三条轨各自的音量，0~100 的整数（滑条直接绑，不用换算）。
     *
     * 以前是三个写死的常量：环境音 0.18 到底是太抢还是太弱，只有真机听才知道，
     * 而每换一台音箱 / 一副耳机结论都不一样 —— 那就不该由我定死。
     * 存本地、改完立刻生效，不重启也不重挂 track。
     */
    const VOLUME_KEY = 'dsh-vn-volume'
    const VOLUME_DEFAULT = { bgm: 35, env: 18, sfx: 55 }
    const VOLUME_LABEL = { bgm: '背景音乐', env: '环境音', sfx: '音效' }
    const volumeListeners = new Set()

    /**
     * 台词（配音）音量。**跟配音插件共用同一个 key**（`dsh-breeze-voice-volume`）。
     * 为什么放在这一页：配乐页是「一次把该听见的东西全调好」的地方，
     * 前面三档都在，唯独念白写死 1.0 —— BGM 压到 20 以后念白就显得特别吵。
     * 真实播放由配音插件做（它读同一个 key），这里拖完派个事件让它把正在念的那句也改掉。
     */
    const VOICE_VOLUME_KEY = 'dsh-breeze-voice-volume'
    const VOICE_VOLUME_EVENT = 'dsh-voice-volume'

    function voiceVolumePref() {
      try {
        const raw = Number(localStorage.getItem(VOICE_VOLUME_KEY))
        // 没存过 → 100：这版之前念白一直是满音量，升级上来不该突然变小声
        if (!Number.isFinite(raw)) return 100
        return Math.max(0, Math.min(100, Math.round(raw)))
      } catch { return 100 }
    }

    function saveVoiceVolumePref(value) {
      const next = Math.max(0, Math.min(100, Math.round(Number(value) || 0)))
      try { localStorage.setItem(VOICE_VOLUME_KEY, String(next)) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15266）：', __err) }
      // 同一个窗口不会触发 storage 事件，只能自己派一声，配音插件那边听着
      try { window.dispatchEvent(new CustomEvent(VOICE_VOLUME_EVENT, { detail: next })) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15268）：', __err) }
      return next
    }

    // ---------- 逐句朗读：自己播，才管得住音量 ----------
    //
    // 以前这一句是交给宿主的：`tavernUi.speak()` 内部自己 `new Audio(url)`（宿主
    // client.js `function audio(reply, playing)`），音量写死 1.0 —— 所以配乐页那根
    // 「台词」滑条对它完全无效（实测拖到 0 照样出声）。
    // 现在改成：直接向配音插件要这一句的音频（`dsh-tavern-voice/speak-line`，跟宿主
    // 官方朗读共用同一份缓存），自己播、按我们的音量走。
    // 配音插件没装 / 版本太老没有这个接口 → 照旧退回宿主那条路，功能不受影响。
    //
    // 注意：返回的 Promise 要**等到念完**才 resolve(true)，不能一开播就 true ——
    // 自动播放靠它决定什么时候翻下一句，提前 resolve 会被下一句掐断。
    let vnSpeechAudio = null

    function stopVnSpeech() {
      const audio = vnSpeechAudio
      vnSpeechAudio = null
      if (!audio) return
      try { audio.pause() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15289）：', __err) }
      try { URL.revokeObjectURL(audio.__vnUrl || '') } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15290）：', __err) }
    }

    function playVnSpeech(res) {
      return new Promise((resolve) => {
        const data = res && res.data
        if (!data) { resolve(false); return }
        let url = ''
        try {
          url = URL.createObjectURL(base64ToBlob(data, (res && res.mediaType) || 'audio/wav'))
        } catch (error) { resolve(false); return }
        stopVnSpeech()
        const audio = new Audio(url)
        audio.__vnUrl = url
        // 每次播放现读：滑条拖完，下一句就是新音量（正在念的那句由配音插件那边改）
        audio.volume = voiceVolumePref() / 100
        vnSpeechAudio = audio
        const done = (ok) => {
          if (vnSpeechAudio === audio) vnSpeechAudio = null
          try { URL.revokeObjectURL(url) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15309）：', __err) }
          resolve(ok)
        }
        audio.onended = () => done(true)
        audio.onerror = () => done(false)
        audio.play().catch(() => done(false))
      })
    }

    /**
     * 念一句台词/旁白。先走配音插件自己的接口（音量归我们管）。
     *
     * 三种回答分开处理，别混成一句「失败」：
     *   · 有 data        → 自己播
     *   · `skipped`      → 配音插件明确说「这句不念」（旁白开关关着）。**不出声、也不兜底** ——
     *                      兜底会转给宿主，而宿主读它自己的「旁白声音」设置，等于把配音插件的
     *                      开关绕过去，旁白照样响。这是 2.36.3 修的：以前只看有没有 data。
     *   · 其余（没装插件 / 接口报错 / 返回空）→ 才退回宿主那条路，保证至少还有声音。
     */
    function speakBeat(payload, hostVoice) {
      const api = uiNow()
      const fallback = () => (hostVoice && typeof hostVoice.speak === 'function'
        ? Promise.resolve(hostVoice.speak(payload)).catch(() => false)
        : Promise.resolve(false))
      if (!api || typeof api.callHost !== 'function') return fallback()
      return Promise.resolve(api.callHost('dsh-tavern-voice/speak-line', payload))
        .then((res) => {
          if (res && res.skipped) return false
          return res && res.data ? playVnSpeech(res) : fallback()
        })
        .catch(() => fallback())
    }

    function volumePref() {
      let stored = null
      try { stored = JSON.parse(localStorage.getItem(VOLUME_KEY) || 'null') } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15344）：', __err) }
      const out = { ...VOLUME_DEFAULT }
      for (const key of Object.keys(out)) {
        const value = Number(stored && stored[key])
        // 没存过 → 用默认；存过但不是数字（手改坏了）→ 也回默认，不要 NaN 传进 <audio>
        if (Number.isFinite(value)) out[key] = Math.max(0, Math.min(100, Math.round(value)))
      }
      return out
    }

    function saveVolumePref(patch) {
      const next = { ...volumePref(), ...patch }
      try { localStorage.setItem(VOLUME_KEY, JSON.stringify(next)) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15356）：', __err) }
      volumeListeners.forEach((fn) => { try { fn(next) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15357）：', __err) } })
      return next
    }

    /** 播放用的 0~1。每次播放现读：拖完滑条下一首就按新音量放，不用重挂 */
    function volumeOf(kind) {
      return volumePref()[kind] / 100
    }

    /** 滑条拖到哪，正在响的那轨立刻跟着变（不然要等下一首才听得出区别） */
    function applyVolume(kind, value) {
      saveVolumePref({ [kind]: value })
      try {
        if (kind === 'bgm') Bgm.setVolume(volumeOf('bgm'))
        else if (kind === 'env') Bgm.env.setVolume(volumeOf('env'))
      } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15372）：', __err) }
    }

    function bgmPref() {
      try {
        const stored = localStorage.getItem(BGM_PREF_KEY)
        return stored === null ? true : stored !== '0'
      } catch { return true }
    }

    /**
     * CG 音效开关。开 = 出图那一刻按当时情绪放一个短音（素材来自「素材库 → 音效」）。
     *
     * 为什么是开关而不是写死：音效是库里**用户自己放的素材**，「好不好听」这件事代码判断不了。
     * 2.36.9 之前一出图就响，实际收到的话是「不太好听」—— 那就不该默认替人做决定。
     * 默认关，想要的自己去设置页打开；顺手还能在配乐页把「音效」那条音量拖小。
     */
    const CG_SFX_KEY = 'dsh-breeze-cg-sfx'
    const cgSfxListeners = new Set()

    function cgSfxPref() {
      try { return localStorage.getItem(CG_SFX_KEY) === '1' } catch { return false }
    }

    function saveCgSfxPref(value) {
      const next = Boolean(value)
      try { localStorage.setItem(CG_SFX_KEY, next ? '1' : '0') } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15398）：', __err) }
      cgSfxListeners.forEach((fn) => { try { fn(next) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15399）：', __err) } })
      return next
    }

    function useCgSfxPref() {
      const [on, setOn] = useState(() => cgSfxPref())
      useEffect(() => {
        cgSfxListeners.add(setOn)
        return () => { cgSfxListeners.delete(setOn) }
      }, [])
      return on
    }

    function saveBgmPref(value) {
      const next = Boolean(value)
      try { localStorage.setItem(BGM_PREF_KEY, next ? '1' : '0') } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15414）：', __err) }
      bgmListeners.forEach((fn) => { try { fn(next) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15415）：', __err) } })
      // 关掉就真的停，不只是「以后不换」。两条轨都要停 ——
      // 只停 BGM 的话，人以为静音了，底下的雨声还在响（2.4.0 之前就是这样）。
      if (!next) { try { Bgm.stop(320); Bgm.env.stop(320) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15418）：', __err) } }
      return next
    }

    function useBgmPref() {
      const [on, setOn] = useState(() => bgmPref())
      useEffect(() => {
        bgmListeners.add(setOn)
        return () => { bgmListeners.delete(setOn) }
      }, [])
      return on
    }

    function bgmMoodOf(emotion) {
      return BGM_MOOD_BY_EMOTION[String(emotion || '')] || 'calm'
    }

    /**
     * 一层的主导情绪：整层台词投票，取票数最多的那一组。
     * 为什么不跟「当前这一句」：一句话一个情绪，音乐就会一直重头播，听着像坏了。
     * 平静只算半票 —— 它是「没什么明显情绪」，不该把真正的情绪压下去。
     */
    function layerMoodOf(beats) {
      const score = {}
      for (const beat of Array.isArray(beats) ? beats : []) {
        if (!beat || beat.kind !== 'line') continue
        const group = bgmMoodOf(beat.emotion)
        if (!group) continue
        score[group] = (score[group] || 0) + (group === 'calm' ? 0.5 : 1)
      }
      let best = 'calm'
      let top = 0
      for (const key of Object.keys(score)) {
        if (score[key] > top) { top = score[key]; best = key }
      }
      return best
    }

    /**
     * 自己的播放器。
     *
     * 为什么不继续用宿主那个 playMusic：它只有「放」和「停」，没有音量渐变，
     * 换曲就是硬切；而且它跟着宿主界面的音乐开关走，关掉舞台就没声了。
     *
     * 两路 audio 轮着用：新的那路从 0 淡到目标音量，旧的那路同时淡到 0 再暂停。
     * 挂到 document.body 上、不跟着 React 卸载 —— 这才是「关掉舞台还能听到」。
     */
    // CG 出现时音乐让位到这个音量：图要说话，曲子退到背后。
    // 它是「当前音量的百分之多少」而不是绝对值 —— 用户把 BGM 调到 20 时，
    // 固定的 0.15 反而比正常播放还大声，那是反的。
    const BGM_DUCK_RATIO = 0.45

    /**
     * 一条轨 = 一对 <audio>，靠交叉淡入换曲。
     *
     * BGM 和环境音各是独立一条：换 BGM 的时候雨声不该断，换雨声的时候
     * 主题曲也不该重来。以前这里只有一条轨，环境音无处可放。
     */
    function makeLane(defaultVolume) {
      const FADE_IN = 900
      const FADE_OUT = 700
      const slots = []
      const timers = new Map()
      let active = -1
      let current = ''
      let token = 0
      let blocked = ''
      // baseVolume = 正常音量，duck 让位后要回到它
      let baseVolume = defaultVolume
      let wantVolume = defaultVolume

      function ensure() {
        if (slots.length) return true
        if (typeof document === 'undefined') return false
        for (let i = 0; i < 2; i += 1) {
          const el = document.createElement('audio')
          el.loop = true
          el.preload = 'auto'
          el.volume = 0
          el.style.display = 'none'
          try { (document.body || document.documentElement).appendChild(el) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15498）：', __err) }
          slots.push(el)
        }
        return true
      }

      function clearFade(el) {
        const timer = timers.get(el)
        if (timer) { clearInterval(timer); timers.delete(el) }
      }

      function fade(el, to, ms, done) {
        clearFade(el)
        const from = Number(el.volume) || 0
        const start = Date.now()
        const span = Math.max(1, Number(ms) || 0)
        const timer = setInterval(() => {
          const ratio = Math.min(1, (Date.now() - start) / span)
          try { el.volume = Math.max(0, Math.min(1, from + (to - from) * ratio)) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15516）：', __err) }
          if (ratio >= 1) {
            clearInterval(timer)
            timers.delete(el)
            if (done) done()
          }
        }, 40)
        timers.set(el, timer)
      }

      function halt(el) {
        clearFade(el)
        try { el.volume = 0; el.pause() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15528）：', __err) }
      }

      function start(el, url) {
        const mine = ++token
        try { el.src = url } catch { return }
        el.volume = 0
        let played = null
        try { played = el.play() } catch { played = null }
        if (played && typeof played.then === 'function') {
          played.then(() => {
            blocked = ''
            if (mine === token) fade(el, wantVolume, FADE_IN)
          }).catch(() => {
            // 浏览器不给自动播（还没点过页面）：记下来，下一次点击补
            blocked = url
          })
        } else {
          fade(el, wantVolume, FADE_IN)
        }
      }

      function play(url, options = {}) {
        if (!url) return
        if (!ensure()) return
        const volume = Number(options && options.volume)
        wantVolume = Number.isFinite(volume) && volume > 0 ? Math.min(1, volume) : baseVolume
        if (url === current && active >= 0) {
          const el = slots[active]
          if (el.paused) start(el, url)
          else fade(el, wantVolume, FADE_IN)
          return
        }
        const prev = active >= 0 ? slots[active] : null
        const next = slots[active === 0 ? 1 : 0]
        if (prev) fade(prev, 0, FADE_OUT, () => halt(prev))
        active = slots.indexOf(next)
        current = url
        start(next, url)
      }

      function stop(ms) {
        if (!ensure()) return
        const span = ms === undefined ? FADE_OUT : ms
        current = ''
        blocked = ''
        token += 1
        for (const el of slots) {
          if (el.paused) { halt(el); continue }
          fade(el, 0, span, () => halt(el))
        }
        active = -1
      }

      function retry() {
        if (!blocked) return
        const url = blocked
        blocked = ''
        if (url === current && active >= 0) start(slots[active], url)
        else play(url, { volume: wantVolume })
      }

      function setVolume(value) {
        baseVolume = Math.max(0, Math.min(1, Number(value) || 0))
        wantVolume = baseVolume
        if (active >= 0) { try { slots[active].volume = wantVolume } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15593）：', __err) } }
      }

      /** 渐变到一个音量但不换曲：CG 让位、让位结束回位都走这里 */
      function fadeTo(target, ms) {
        wantVolume = Math.max(0, Math.min(1, Number(target) || 0))
        if (active >= 0) fade(slots[active], wantVolume, ms === undefined ? 600 : ms)
      }

      function status() {
        return { url: current, blocked: Boolean(blocked), playing: active >= 0 && slots[active] && !slots[active].paused }
      }

      return { play, stop, retry, setVolume, status, fadeTo, base: () => baseVolume }
    }

    /**
     * 对外还是原来那个 Bgm：play / stop / status 说的都是 BGM 这条轨，
     * 环境音挂在 Bgm.env 上。这样正文里已有的调用一行都不用改。
     */
    const bgmLane = makeLane(volumeOf('bgm'))
    const envLane = makeLane(volumeOf('env'))
    const Bgm = {
      play: (url, options) => bgmLane.play(url, options),
      stop: (ms) => bgmLane.stop(ms),
      setVolume: (value) => bgmLane.setVolume(value),
      status: () => bgmLane.status(),
      /**
       * CG 占场时压低，收起来再抬回去。
       * 按当前音量的比例压，不写死绝对值：BGM 调到 20 时再用 0.15，
       * 等于「让位」的那一档比正常播放还响，方向是反的。
       */
      duck: (on, ms) => bgmLane.fadeTo(on ? bgmLane.base() * BGM_DUCK_RATIO : bgmLane.base(), ms),
      // 两条轨一起补播：浏览器拦自动播时，用户点一下要能同时救回来
      retry: () => { bgmLane.retry(); envLane.retry() },
      env: envLane,
    }

    /**
     * 音效：一次性短音，播完就扔，不循环、不占轨。
     *
     * 每次新建一个 <audio> 而不是复用池子 —— 同一时刻可能叠两个（出图 + 收图），
     * 复用会互相打断。音效只有几百 KB，播完交给浏览器回收即可。
     */
    const Sfx = (function () {
      let live = []
      function play(url, options = {}) {
        if (!url || typeof document === 'undefined') return false
        const volume = Number(options && options.volume)
        try {
          const el = document.createElement('audio')
          el.src = url
          el.loop = false
          el.preload = 'auto'
          el.volume = Math.max(0, Math.min(1, Number.isFinite(volume) && volume > 0 ? volume : volumeOf('sfx')))
          el.style.display = 'none'
          try { (document.body || document.documentElement).appendChild(el) } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15649）：', __err) }
          live.push(el)
          // 播完 / 出错都要摘掉：不摘的话每张 CG 留一个元素，几十张就是几十个
          const drop = () => {
            live = live.filter(item => item !== el)
            try { el.pause(); el.remove() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15654）：', __err) }
          }
          el.addEventListener('ended', drop)
          el.addEventListener('error', drop)
          const played = el.play()
          if (played && typeof played.catch === 'function') played.catch(drop)
          return true
        } catch { return false }
      }
      return { play, count: () => live.length }
    })()

    // 第一次「没手势不给播」的时候，用户随便点一下就补上，不用他自己再点开关
    if (typeof document !== 'undefined') {
      document.addEventListener('pointerdown', () => { try { Bgm.retry() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:15668）：', __err) } }, true)
    }

    /**
     * 这一层的配乐计划。
     *
     * 结算跑完才有，所以拿不到就过一会儿再问 —— 跟背景读变量同一个道理：
     * 「结算还没跑完」不等于「这一层没有计划」，问一次就放弃会让首播永远是老算法。
     * 只在负责换曲的那一层拉（旧楼层不播音乐，拉了也没用，白白多几次往返）。
     */
    function useAudioPlan(gameId, turn, active, tick) {
      const [state, setState] = useState({ plan: null, tries: 0, pending: false })
      useEffect(() => {
        if (!active || !gameId || !turn) return undefined
        if (!host || typeof host.call !== 'function') return undefined
        let alive = true
        let tries = 0
        let timer = null
        // ★ 只在「状态真的变了」时 setState。
        // 这个组件挂着一整台立绘，每 3 秒重渲染一次、持续五分钟，代价太大（也曾把
        // React 逼到渲染风暴那条路上）。等待期间只在第一次报「在等」，之后闭嘴，
        // 拿到 / 用完窗口时各报一次 —— 全程最多三次。
        let told = false
        const settle = (plan, pending, force) => {
          if (!force && told === pending && !plan) return
          told = pending
          setState({ plan, tries, pending })
        }
        const ask = () => {
          host.call('audio-plan', { gameId, turn })
            .then((result) => {
              if (!alive) return
              // 模型配乐在配乐页关掉了：这层不会再有计划（除非面板里手动指定），
              // 别再空转 5 分钟轮询 —— 直接停，正文走老算法。
              if (result && result.off) {
                setState({ plan: null, tries, pending: false })
                told = false
                return
              }
              if (result && result.has) {
                setState({ plan: result, tries, pending: false })
                told = false
                return
              }
              tries += 1
              const more = tries < AUDIO_TRIES
              // ★ 2.55.19：原来 12 次 ≈ 26 秒。注释里已经写了「结算要等正文写完才跑，
              // 问太早放弃就等于永远没配乐」，但 26 秒仍然顶不住一次结算重试
              // （实测换装那次晚到 3 分 42 秒）。现在和换装同一个窗口，见 OUTFIT_TRIES。
              if (more) { settle(null, true); timer = setTimeout(ask, tries < 3 ? 1200 : 3000) }
              else settle(null, false, true)
            })
            .catch(() => {
              if (!alive) return
              tries += 1
              const more = tries < AUDIO_TRIES
              if (more) { settle(null, true); timer = setTimeout(ask, tries < 3 ? 1200 : 3000) }
              else settle(null, false, true)
            })
        }
        ask()
        return () => { alive = false; if (timer) clearTimeout(timer) }
      }, [gameId, turn, active, tick])
      return state
    }

    /**
     * 计划里的 at（正文原文片段）→ 第几拍。
     *
     * 跟 CG 的 anchor 同一套匹配（cgBeatIndex），模型抄错一两个字也能落对位置。
     * 对不上的（beat<0）落到这一层开头并打 miss 标记 —— 丢一句话的位置，
     * 好过整层的音乐都不响。
     */
    function locateAudioPlan(beats, plan) {
      if (!plan || !plan.has) return plan
      const place = function (list) {
        return (Array.isArray(list) ? list : []).map(function (row) {
          if (!row.at) return { ...row, beat: 0, miss: false }
          const at = cgBeatIndex(beats, row.at)
          return { ...row, beat: at < 0 ? 0 : at, miss: at < 0 }
        }).sort(function (a, b) { return a.beat - b.beat })
      }
      // scene 也要定位到拍：不定位的话每条都没有 beat，planRowAt 会把最后一条当成
      // 「一直有效」，一层里前面几十句全铺着换场之后那张图。
      return {
        ...plan,
        bgm: place(plan.bgm),
        env: place(plan.env),
        sfx: place(plan.sfx),
        scene: place(plan.scene),
      }
    }

    /** 这一拍该用计划里的哪一条：取「最后一个 beat <= 当前拍」 */
    function planRowAt(list, beat) {
      let hit = null
      for (const row of Array.isArray(list) ? list : []) {
        if ((row.beat || 0) <= beat) hit = row
      }
      return hit
    }

    /** 这一拍该铺哪张背景：换场点里最后一个已经走到的 */
    function sceneRowAt(plan, beat) {
      if (!plan || !plan.has || !Array.isArray(plan.scene) || !plan.scene.length) return null
      return planRowAt(plan.scene, beat)
    }

    /**
     * 一条计划里的**最后**一行 —— 「这一层收尾时是哪张图 / 哪套衣服」用它。
     * `locate*Plan` 都按 beat 排过序，数组尾就是收尾那一条。
     */
    function planLastRow(list) {
      const rows = Array.isArray(list) ? list : []
      return rows.length ? rows[rows.length - 1] : null
    }

    /* ---------- 着装：这一层谁穿哪套（2.50.0） ----------
     *
     * 跟配乐同一套通道（模型在结算里交、按原文钉在某一拍），差别只有两点：
     *   · 粒度是**人**，不是整台 —— 这一层林小雨裸露、小可居家，要能同时成立；
     *   · 没有计划是常态（没换衣服就不交），所以只在最新那层重试，旧楼层问一次就够。
     */
    /** 换装计划最多问几次（前 3 次 1.2 秒、之后 3 秒，合合约 5 分钟）。理由见 useOutfitPlan 里那段。 */
    const OUTFIT_TRIES = 100
    /** 配乐计划同上。两边必须同一个窗口 —— 它们在同一次结算里交，谁先谁后只看模型。 */
    const AUDIO_TRIES = 100

    function useOutfitPlan(gameId, turn, active, retry, tick) {
      // 返回值带上 pending / tries：界面上要能说「还在等」还是「等不到」。
      // 光返回一个 plan，`null` 同时表示「还没问」「关着」「没交」三件事，分不开。
      const [state, setState] = useState({ plan: null, tries: 0, pending: false })
      useEffect(() => {
        if (!active || !gameId || !turn) return undefined
        if (!host || typeof host.call !== 'function') return undefined
        let alive = true
        let tries = 0
        let timer = null
        // 只在状态真的变了时 setState（理由同 useAudioPlan：这台组件挂着整台立绘，
        // 每 3 秒重渲染一次、连着五分钟，代价太大）。等待期间只报一次「在等」。
        let told = false
        const settle = (plan, pending, force) => {
          if (!force && told === pending && !plan) return
          told = pending
          setState({ plan, tries, pending })
        }
        const ask = () => {
          host.call('outfit-plan', { gameId, turn })
            .then((result) => {
              if (!alive) return
              // 功能关着：不用再问了，问多少次都是 false
              if (result && result.on === false) { setState({ plan: null, tries, pending: false }); told = false; return }
              // 「有计划」和「模型明确交了但没合格」都算有结论，停
              if (result && (result.has || result.source === 'model-empty')) {
                setState({ plan: result, tries, pending: false })
                told = false
                return
              }
              tries += 1
              const more = Boolean(retry && tries < OUTFIT_TRIES)
              // ★ 2.55.19：窗口从 10 次（≈21 秒）拉到 100 次（≈5 分钟）。
              // 实测过一次结算重试：第 3 层正文 21:33:19 出来、换装 21:37:01 才落盘
              // （3 分 42 秒，中间一次结算失败重来）。老窗口 21 秒必然先放弃 ——
              // 页面就永久停在默认套（`outfitOf` 掉到 `outfitAuto`/`outfitLast`），
              // 用户看到的是「模型明明交了换装，衣服还是常服」，要重新进这一层才生效。
              // 只在最新层问（`retry`），旧楼层的计划早已落盘，问一次就有结论。
              if (more) { settle(null, true); timer = setTimeout(ask, tries < 3 ? 1200 : 3000) }
              else settle(null, false, true)
            })
            .catch(() => {
              if (!alive) return
              tries += 1
              const more = Boolean(retry && tries < OUTFIT_TRIES)
              if (more) { settle(null, true); timer = setTimeout(ask, tries < 3 ? 1200 : 3000) }
              else settle(null, false, true)
            })
        }
        ask()
        return () => { alive = false; if (timer) clearTimeout(timer) }
        // `tick`：这一层的变量落地了（结算写完）。不等下一个 3 秒，立刻再问一次 ——
        // 这是「返回后立刻生效」里「立刻」两个字唯一靠得住的来源。
      }, [gameId, turn, active, retry, tick])
      return state
    }

    /**
     * 计划里的 at（正文片段）→ 第几拍。跟配乐用的同一个锚点算法（cgBeatIndex）。
     * at 留空 = 这一层的开头就是这套，落在第 0 拍。
     */
    function locateOutfitPlan(beats, plan) {
      if (!plan || !plan.has) return []
      return (Array.isArray(plan.changes) ? plan.changes : []).map(function (row) {
        if (!row.at) return { ...row, beat: 0, miss: false }
        const at = cgBeatIndex(beats, row.at)
        return { ...row, beat: at < 0 ? 0 : at, miss: at < 0 }
      }).sort(function (a, b) { return a.beat - b.beat })
    }

    /**
     * 这一拍这个人穿哪套（'' = 没说过）。
     *
     * 取「最后一个 beat <= 当前拍、而且是这个人」的那条 —— 跟配乐一样，
     * 层内换两次（早上校服、回家居家服）取后一条。
     * 名字认法默认走 fxSamePerson：模型写「小艾」、舞台上是「小艾·示例」，得算同一个人。
     * 调用方可以传第 4 个参数 `same`（带别名表的认人，2.57.1）—— 模型写昵称「小明=居家」、
     * 舞台上是正式名「王小明」时，fxSamePerson 认不出这一对，人会匹配不上、掉回沿用上一层的套。
     */
    function outfitRowPick(rows, person, beat, same) {
      const who = String(person || '').trim()
      if (!who) return null
      const samePerson = typeof same === 'function' ? same : fxSamePerson
      let hit = null
      for (const row of Array.isArray(rows) ? rows : []) {
        if ((row.beat || 0) > beat) continue
        if (!samePerson(row.person, who)) continue
        hit = row
      }
      return hit
    }
    function outfitRowAt(rows, person, beat, same) {
      const row = outfitRowPick(rows, person, beat, same)
      return row ? String(row.outfit || '') : ''
    }

    /**
     * 背景两张叠着换。
     *
     * 直接改 background-image 是硬切（Chrome 不认这个属性的过渡），所以用两个 div：
     * 新图先铺到「背后那层」再把它的不透明度推到 1，旧图同时退回 0，
     * 中间那 0.75 秒两边各半透明，看起来就是交叉淡入。
     *
     * 用 key 而不是换 url：两张图在 DOM 里的顺序固定，front 只在 0/1 之间跳，
     * 这样 React 不会重建节点，transition 才留得住。
     */
    function BgLayers(props) {
      const url = String((props && props.url) || '')
      const [slots, setSlots] = useState(() => [
        { url, on: Boolean(url) },
        { url: '', on: false },
      ])
      const frontRef = useRef(0)
      useEffect(() => {
        const front = frontRef.current
        const showing = slots[front] ? slots[front].url : ''
        if (showing === url) return
        const back = 1 - front
        setSlots((prev) => {
          const next = prev.slice()
          next[back] = { url, on: Boolean(url) }
          next[front] = { ...prev[front], on: false }
          return next
        })
        frontRef.current = back
      }, [url])
      return h('div', { className: 'dsh-breeze-vn-bgwrap' },
        slots.map((slot, i) => h('div', {
          key: i,
          className: 'dsh-breeze-vn-bg' + (slot.on ? ' is-on' : ''),
          style: slot.url ? { backgroundImage: 'url("' + slot.url + '")' } : null,
        })))
    }

    /** 一条素材的相对路径 → 真地址。拿不到 api 时返回空串，调用方自己退兜底 */
    function assetUrlOf(rel) {
      const api = uiNow()
      if (!rel || !api || typeof api.assetUrl !== 'function') return ''
      try { return api.assetUrl(rel) } catch { return '' }
    }

    /**
     * 背景音乐：只在「地点 / 情绪组」变的时候重算一次。
     * active 为 false 表示这一层不参与（旧楼层不该抢音乐），什么都不做。
     */
    function useBgm(options) {
      const active = Boolean(options && options.active)
      const gameId = String((options && options.gameId) || '')
      const group = String((options && options.mood) || '')
      const place = String((options && options.place) || '')
      const scene = String((options && options.scene) || '')
      const region = String((options && options.region) || '')
      const clock = String((options && options.clock) || '')
      const text = String((options && options.text) || '')
      // 模型给的计划（已定位到拍）。有它就先听它，没有就整段退回老算法。
      const plan = options && options.plan && options.plan.has ? options.plan : null
      const beat = Number(options && options.beat) || 0
      // 新楼层还在等自己的答案（地点没落地 / 配乐计划刚发出）：先别动音乐。
      // 见下面 `!plan && hold` 那道早退。
      const hold = Boolean(options && options.hold)
      // 外部催一下（全屏阅读器开了/关了）：把「这一层问过了」清掉，重新走一遍挑曲。
      // 不清 playedRef —— 挑到同一首就什么都不用做，正在放的那首不会从头再来。
      const bump = Number(options && options.bump) || 0
      const bumpRef = useRef(bump)
      const key = [gameId, group, place, scene, region].join('|')
      const doneRef = useRef('')
      // 「这一层问过了」不同于「这一层放上了」：环境音本来就可能是空（这个地点没传），
      // 不能因为 BGM 轨还没出声就每次重渲染都去问一遍服务端。
      const gotRef = useRef(false)
      // 正文放 ref 里：打字机会让 text 每几十毫秒变一次，放进依赖数组就是每帧问一遍服务端
      const textRef = useRef(text)
      textRef.current = text
      // 这一层实际挑到的是哪首：只给正文那排按钮上的 ♪ 显示用，不参与播放决定。
      // 放 state 不会把 text 拖进依赖（键没变就不会重发请求），所以打字机不会每帧问一遍。
      const [now, setNow] = useState(null)
      // 计划模式下「现在真的在放哪首」。跟 now 分开：now 给界面看，这个决定要不要重新 play
      const playedRef = useRef({ bgm: '', env: '' })

      useEffect(() => {
        if (!active) {
          // 关掉（或这一层不再是负责换曲的那一层）时要把「这一层问过了」清掉。
          // 不清的话，重新打开会命中下面的早退条件直接 return：按钮写着 ♪ 音乐，
          // 实际一点声音都没有，而且不报错 —— 只能靠「怎么没声了」发现。
          // 只清标记、不动播放：停不停是 saveBgmPref / 上一层的事。
          gotRef.current = false
          doneRef.current = ''
          playedRef.current = { bgm: '', env: '' }
          return undefined
        }
        if (!host || typeof host.call !== 'function') return undefined
        if (bump !== bumpRef.current) {
          bumpRef.current = bump
          doneRef.current = ''
          gotRef.current = false
        }
        const api = uiNow()
        const assetOf = (rel) => (rel && api && typeof api.assetUrl === 'function' ? api.assetUrl(rel) : '')

        // ⓪ 新楼层刚露面、还在等自己的结论：**先不动**，让上一首继续响。
        //    没有这一条，这几秒会按「空地点 + 这层正文的情绪」另起一首；等计划落盘
        //    再换回来 —— 一露面连跳两次，就是用户说的「等待的时候有点突兀」。
        //    只在场上确实有歌时 hold：刷新 / 新局第一层本来就没声，那种情况该照常挑一首。
        if (!plan && hold && Bgm.status().url) return undefined

        // ① 有模型给的计划：按「这一拍该放哪条」走。
        //    注意这里不看情绪/地点键 —— 一层里换曲正是靠 beat 变化触发的。
        if (plan) {
          const bgmRow = planRowAt(plan.bgm, beat)
          if (bgmRow) {
            const wanted = bgmRow.file || ''
            // keep：模型说「这段别换」。服务端通常已经把上一首原样还回来了，
            // 这里再挡一次，是防着刷新后首发时「上一首」其实还在响、却被判成要重播
            const hold = Boolean(bgmRow.keep && playedRef.current.bgm)
            if (!hold && wanted !== playedRef.current.bgm) {
              const url = assetOf(wanted)
              if (url) Bgm.play(url, { volume: volumeOf('bgm') })
              else Bgm.stop(500)
              playedRef.current.bgm = wanted
            }
            setNow(bgmRow)
          }
          // 环境音：plan.env 是空数组 = 模型明说这一层没有环境声。
          // 这时要静音，不能拿老算法去填 —— 不然「安静的房间」里一直响着街上的嘈杂。
          const envRow = planRowAt(plan.env, beat)
          const wantedEnv = envRow && envRow.file ? envRow.file : ''
          if (wantedEnv !== playedRef.current.env) {
            const url = assetOf(wantedEnv)
            if (url) Bgm.env.play(url, { volume: volumeOf('env') })
            else Bgm.env.stop(600)
            playedRef.current.env = wantedEnv
          }
          return undefined
        }

        // ② 没有计划：原来那套（地点 + 主导情绪 + 特殊判词）
        // 同一层同一场景，已经在放就别再要一次（不然每次重渲染都去问一遍服务端）
        if (doneRef.current === key && gotRef.current) return undefined
        doneRef.current = key
        gotRef.current = false
        let alive = true
        host.call('bgm', {
          gameId,
          mood: group,
          place,
          scene,
          region,
          clock,
          // 特殊场景由服务端判：词表只在 library.mjs 里一份
          text: textRef.current.slice(-4000),
        })
          .then((info) => {
            if (!alive || !info) return
            gotRef.current = true
            setNow(info)
            // 主轨：BGM
            const url = assetOf(info.file)
            if (url) Bgm.play(url, { volume: volumeOf('bgm') })
            else Bgm.stop(500)
            playedRef.current.bgm = info.file || ''
            // 副轨：环境音。挑不到就淡出 —— 硬留着上一个地点的声音（酒馆嘈杂还在街上响）比静音更错
            const envUrl = assetOf(info.env)
            if (envUrl) Bgm.env.play(envUrl, { volume: volumeOf('env') })
            else Bgm.env.stop(600)
            playedRef.current.env = info.env || ''
          })
          .catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:16061）：', __err) })
        return () => { alive = false }
      }, [active, key, plan, beat, bump, hold])

      return now
    }

    // 「自动配音」：全局偏好，勾上以后新楼层一出现就自己开始念。
    // 每一层是不是在念仍然是各自的状态，新楼层出现时旧楼层照样会被按掉。
    const AUTO_READ_KEY = 'dsh-breeze-auto-read'
    const PREWARM_KEY = 'dsh-breeze-prewarm'
    // 换模型时要不要顺手清语音缓存（默认要）
    const MODEL_CLEAR_KEY = 'dsh-breeze-model-clear'

    function autoReadPref() {
      try { return localStorage.getItem(AUTO_READ_KEY) === '1' } catch (error) { return false }
    }

    function saveAutoReadPref(value) {
      try { localStorage.setItem(AUTO_READ_KEY, value ? '1' : '0') } catch (error) { /* 存不了就只在本次页面有效 */ }
    }

    // 背景压暗强度（0~100，默认 55）：纯显示偏好，存本地，不进 config.json
    const SCENE_DIM_KEY = 'dsh-breeze-scene-dim'

    function sceneDimPref() {
      try {
        const stored = localStorage.getItem(SCENE_DIM_KEY)
        // 注意：没存过时 getItem 返回 null，Number(null) 是 0 —— 不先挡掉就会把默认值 55 变成 0，
        // 表现是「功能装好了但一点都没压」，很容易被当成没生效。
        if (stored !== null && stored !== '') {
          const raw = Number(stored)
          if (Number.isFinite(raw) && raw >= 0 && raw <= 100) return Math.round(raw)
        }
      } catch (error) { /* 读不到就用默认 */ }
      return 55
    }

    /**
     * 把强度写进 :root。三个变量：
     *   --dsh-breeze-scene-dim     蒙版整体不透明度（五层蒙版都按满强度写死，靠它缩）
     *   --dsh-breeze-scene-bright  右侧舞台那个框架背景的 filter，亮度
     *   --dsh-breeze-scene-sat     同上，饱和度
     * 舞台背景是框架画的、没法叠蒙版，只能压它自己的 filter，所以要单独算两个数。
     */
    function applySceneDim(value) {
      try {
        if (typeof document === 'undefined') return
        const clamped = Math.min(100, Math.max(0, Number(value) || 0))
        const ratio = clamped / 100
        const style = document.documentElement.style
        style.setProperty('--dsh-breeze-scene-dim', ratio.toFixed(2))
        style.setProperty('--dsh-breeze-scene-bright', (1 - ratio * 0.4).toFixed(2))
        style.setProperty('--dsh-breeze-scene-sat', (1 - ratio * 0.32).toFixed(2))
      } catch (error) { /* 设不了就让 CSS 用兜底值 */ }
    }

    function saveSceneDimPref(value) {
      const next = Math.min(100, Math.max(0, Math.round(Number(value) || 0)))
      try { localStorage.setItem(SCENE_DIM_KEY, String(next)) } catch (error) { /* 存不了就只在本次页面有效 */ }
      applySceneDim(next)
      return next
    }

    // 立绘格子宽度（2.55.16）：占立绘区宽的百分比，默认 34，存本地、不进 config.json。
    //
    // 为什么需要这个旋钮：每张图是「高度铺满 → 宽度按比例长 → 超过格子宽就被等比压回」，
    // 所以「台上高矮不齐」的根源是**格子太窄**，装不下那些偏宽的图。把格子调宽，
    // 能被装下的宽高比上限就变大（上限 = 格子宽 ÷ 立绘区高），更多图回到「按高度铺满」，
    // 台上就齐了。代价写在说明里：站位表是按 34% 定的，调大后相邻的人会靠得更近。
    const FIGURE_W_KEY = 'dsh-breeze-figure-width'
    const FIGURE_W_MIN = 24
    const FIGURE_W_MAX = 48
    const FIGURE_W_DEF = 34

    function figureWidthPref() {
      try {
        const stored = localStorage.getItem(FIGURE_W_KEY)
        // 和背景压暗同一个坑：没存过是 null，Number(null) = 0 —— 不先挡掉就变成 0 了。
        if (stored !== null && stored !== '') {
          const raw = Number(stored)
          if (Number.isFinite(raw) && raw >= FIGURE_W_MIN && raw <= FIGURE_W_MAX) return Math.round(raw)
        }
      } catch (error) { /* 读不到就用默认 */ }
      return FIGURE_W_DEF
    }

    /** 把格子宽度写进 :root，舞台上现有的立绘立刻重排（CSS 变量一变就重算，不用重挂节点）。 */
    function applyFigureWidth(value) {
      try {
        if (typeof document === 'undefined') return
        const raw = Number(value)
        const clamped = Math.min(FIGURE_W_MAX, Math.max(FIGURE_W_MIN, Math.round(Number.isFinite(raw) ? raw : FIGURE_W_DEF)))
        document.documentElement.style.setProperty('--dsh-breeze-fig-w', String(clamped))
      } catch (error) { /* 设不了就让 CSS 用兜底值 */ }
    }

    function saveFigureWidthPref(value) {
      const raw = Number(value)
      const next = Math.min(FIGURE_W_MAX, Math.max(FIGURE_W_MIN, Math.round(Number.isFinite(raw) ? raw : FIGURE_W_DEF)))
      try { localStorage.setItem(FIGURE_W_KEY, String(next)) } catch (error) { /* 存不了就只在本次页面有效 */ }
      applyFigureWidth(next)
      return next
    }

    // ---------- 阅读形态（M4）----------

    /**
     * 折叠层：一行摘要。
     *
     * 以前每一层都是完整舞台，一条 20 层的对话就是 20 个 52vh 的场面叠着，
     * 翻到最新一层要滚很久，而且每层都挂着朗读和自动。现在旧层只说一句
     * 「第几层 · 在哪 · 开头说了什么」，点一下进全屏重温。
     */
    /**
     * 折叠起来的一层：一行摘要。
     *
     * 两个出口：
     *  · 点这一行（或 Enter / 空格）→ **就地展开**，舞台、立绘、CG、工具条全回来，
     *    和没折叠时一模一样；
     *  · 右边那颗「⛶ 全屏」→ 进全屏阅读器。
     * 之前整行只有一个动作（直接全屏），想就地看一眼反而被扔进浮层，退出来还得找位置。
     */
    function FoldedTurn(props) {
      const head = String(props.head || '').replace(/\s+/g, ' ').trim()
      const summary = head.length > 46 ? head.slice(0, 46) + '…' : head
      const no = Number(props.turn) || 0
      const open = () => { if (props.onOpen) props.onOpen() }
      const full = (event) => {
        // 把点的那颗按钮带上：往上走能找到「背后那份对话」的滚动容器
        let el = null
        try { el = event && event.currentTarget ? event.currentTarget : null } catch (error) { void error }
        if (props.onFull) props.onFull(el)
      }
      return h('div', {
        className: 'dsh-breeze-vn-fold',
        role: 'button',
        tabIndex: 0,
        title: '就地展开这一层（想全屏就看右边那颗）',
        onClick: (event) => { try { event.stopPropagation() } catch (error) { void error } open() },
        onKeyDown: (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          try { event.preventDefault() } catch (error) { void error }
          open()
        },
      },
        h('span', { className: 'dsh-breeze-vn-fold-no' }, '第 ' + no + ' 层'),
        props.place ? h('span', { className: 'dsh-breeze-vn-fold-place' }, props.place) : null,
        h('span', { className: 'dsh-breeze-vn-fold-text' }, summary || '（这一层没有正文）'),
        props.total ? h('span', { className: 'dsh-breeze-vn-fold-meta' }, props.total + ' 句') : null,
        h('span', { className: 'dsh-breeze-vn-fold-go' }, '▸ 展开'),
        // 「全文」：不用先展开也能读整层原文 —— 和展开后工具条上那颗「全文」是同一件事（同一块正文区）。
        // 折叠态下这一段整行都是「点了就展开」，所以这颗按钮必须自己 stopPropagation，
        // 否则点它会先触发展开、再触发全文，两次 setState 撞在一起看着像卡了一下。
        props.onFullText
          ? h('button', {
              type: 'button',
              className: 'dsh-breeze-vn-fold-full is-text',
              title: '不展开舞台，直接看这一层的整段原文',
              onClick: (event) => {
                try { event.stopPropagation() } catch (error) { void error }
                props.onFullText()
              },
              onKeyDown: (event) => { try { event.stopPropagation() } catch (error) { void error } },
            }, '全文')
          : null,
        h('button', {
          type: 'button',
          className: 'dsh-breeze-vn-fold-full',
          title: '全屏重温这一层（可以接着往前翻更早的楼层）',
          onClick: (event) => {
            try { event.stopPropagation() } catch (error) { void error }
            full(event)
          },
          // 键盘焦点在这颗按钮上时按 Enter：别再冒到整行上去（否则会同时展开）
          onKeyDown: (event) => { try { event.stopPropagation() } catch (error) { void error } },
        }, '⛶ 全屏'),
      )
    }

    /** 楼层根节点上的记号：退出全屏时靠它找回「刚才读到的那一层」 */
    const TURN_ATTR = 'data-dsh-vn-turn'

    // 背后的那份对话（页面上那一份，不是阅读器里的副本）。
    //  · chatPane     真正的滚动容器 —— 从「点进来的那颗按钮」往上找，不靠写死的 selector
    //  · chatScope    查节点用的根 —— 万一对话被塞进 shadow root，document 根本查不到它
    //  · chatPaneSure 是「认出来了」还是「退回整页兜底」。没认出来时逐屏滚是白费力气，
    //                 得靠这行小字让人一眼看出来，不然又只能靠猜
    //  · chatHome     进来时停在哪（像素）；只有一次都没定位成功才退回这里
    //  · chatLast     最近一次真的落在某一层时的位置 —— 比 home 更像「人应该在这儿」
    let chatPane = null
    let chatScope = null
    let chatPaneSure = false
    let chatHome = null
    let chatLast = null
    // 正在跑的「滚到某层」任务。翻得快时新的把旧的作废，免得两条互相抢滚动条。
    let chatSyncToken = 0

    /**
     * 往上找一个能滚的祖先（穿过 shadow 边界）。找不到返回 null。
     *
     * 取**最外层**那个可滚的普通容器，而不是第一个撞上的：楼层里难免有局部小滚动区
     * （长文本块、代码块），认错了就会去滚一个跟落点无关的东西。整页（documentElement）
     * 不算 —— 对话是里面那个 div 在滚，滚页面只会白忙。
     */
    function findScrollParent(start) {
      let node = start
      let depth = 0
      let best = null
      let loose = null
      let root = null
      try { root = document ? (document.scrollingElement || document.documentElement) : null } catch (error) { root = null }
      try {
        if (node && node.nodeType === 3) node = node.parentNode
        while (node && depth < 48) {
          depth += 1
          if (node.nodeType === 1 && node !== root) {
            let style = null
            try {
              style = window && typeof window.getComputedStyle === 'function' ? window.getComputedStyle(node) : null
            } catch (error) { void error }
            const oy = style ? String(style.overflowY || '') : ''
            if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
              // 上下真的能滚：最可能是我们要的；只有样式、当下量不出可滚距离的
              // （浮层盖着时容器可能被压成 0 高）留作备选，同样取最外层
              if ((Number(node.scrollHeight) || 0) - (Number(node.clientHeight) || 0) > 4) best = node
              loose = node
            }
          }
          node = node.parentNode || node.host || null
        }
      } catch (error) { void error }
      return best || loose
    }

    /**
     * 记住「背后那份对话」是谁。`anchor` 是玩家点的那颗全屏按钮 ——
     * 它长在楼层里，往上走一定能撞到对话的滚动容器，比猜 selector 可靠。
     */
    function bindChat(anchor) {
      chatPane = null
      chatScope = null
      chatPaneSure = false
      try {
        const el = anchor && anchor.nodeType === 1 ? anchor : null
        if (el) {
          try {
            const root = el.getRootNode ? el.getRootNode() : null
            if (root && typeof root.querySelectorAll === 'function') chatScope = root
          } catch (error) { chatScope = null }
          chatPane = findScrollParent(el)
          chatPaneSure = Boolean(chatPane)
        }
      } catch (error) { chatPane = null }
      if (!chatPane) {
        try {
          const found = document.querySelector('[data-conversation-scroll]')
          if (found) { chatPane = found; chatPaneSure = true }
        } catch (error) { void error }
      }
      if (!chatPane) {
        try { chatPane = document.scrollingElement || document.documentElement } catch (error) { chatPane = null }
      }
      if (!chatScope) {
        try { chatScope = document } catch (error) { chatScope = null }
      }
      try { chatHome = chatPane ? (Number(chatPane.scrollTop) || 0) : null } catch (error) { chatHome = null }
      chatLast = chatHome
      return { pane: chatPane, sure: chatPaneSure, scope: chatScope, home: chatHome }
    }

    /** 对话里那一层的根节点；跳过全屏阅读器里那一份同号副本 */
    function findTurnNode(turn) {
      const key = '[' + TURN_ATTR + '="' + (Number(turn) || 0) + '"]'
      const looks = []
      try { if (chatPane && chatPane.querySelectorAll) looks.push(chatPane) } catch (error) { void error }
      try { if (chatScope && chatScope.querySelectorAll) looks.push(chatScope) } catch (error) { void error }
      try { if (document && document.querySelectorAll) looks.push(document) } catch (error) { void error }
      for (let l = 0; l < looks.length; l += 1) {
        let nodes = null
        try { nodes = looks[l].querySelectorAll(key) } catch (error) { nodes = null }
        if (!nodes) continue
        for (let i = 0; i < nodes.length; i += 1) {
          const el = nodes[i]
          if (!el) continue
          let insideReader = false
          try { insideReader = Boolean(el.closest && el.closest('.dsh-breeze-reader')) } catch (error) { void error }
          if (!insideReader) return el
        }
      }
      return null
    }

    /** 对话的滚动容器；绑定过的那个还在就用它，否则重新找一次 */
    function chatScroller() {
      try {
        if (chatPane && chatPane.isConnected) return chatPane
      } catch (error) { void error }
      try {
        const found = document.querySelector('[data-conversation-scroll]')
        if (found) { chatPane = found; chatPaneSure = true; return found }
      } catch (error) { void error }
      try { return document.scrollingElement || document.documentElement } catch (error) { return null }
    }

    /** 目标层相对容器中心的偏移（px）。容器/节点拿不到时返回 null。 */
    function centerOffset(pane, el) {
      try {
        const box = pane.getBoundingClientRect()
        // 容器被压成 0 高（浮层刚拆、或者认错了容器）时算出来的偏移没有意义 ——
        // 真按它滚会把对话一路推到顶（真机上出现过 top 124 → 0，然后一直贴在 0）。
        if (!(Number(box.height) > 40)) return null
        const rect = el.getBoundingClientRect()
        return (rect.top - box.top) - (box.height - rect.height) / 2
      } catch (error) { return null }
    }

    /**
     * 背后那份对话现在的状态，一句话。
     * 「退出来还在原地」这种事，光靠代码猜不出来 —— 直接把状态摆在顶栏上，不用去开控制台。
     */
    function describeBack(turn) {
      const pane = chatScroller()
      if (!pane) return '没有滚动容器'
      const top = Math.round(Number(pane.scrollTop) || 0)
      const tail = chatPaneSure ? '' : ' · 没认出容器，用整页兜底'
      const el = findTurnNode(turn)
      if (!el) return '未挂载 · top ' + top + tail
      const off = centerOffset(pane, el)
      if (off === null) return '已挂载 · top ' + top + tail
      const px = Math.round(off)
      if (Math.abs(px) <= 40) return '已对准' + tail
      return '偏 ' + (px > 0 ? '+' : '') + px + 'px · top ' + top + tail
    }
    // ---------- 落点追踪（诊断用）----------
    // 退出那一下到底发生了什么：目标层找没找到、容器还是不是那个、top 从多少变到多少。
    // 画在左下角一枚小胶囊，1 秒后出现、十几秒后自己消失，点一下就关 —— 不用开控制台。
    let spotTrace = null

    function traceBegin(target, entry) {
      spotTrace = { at: Date.now(), lines: [], target: Number(target) || 0, entry: Number(entry) || 0 }
    }

    /** 记一行：这一刻「第 target 层在不在容器里、偏多少、top 是多少」 */
    function traceLine(tag) {
      if (!spotTrace) return
      try {
        spotTrace.lines.push({ t: Date.now() - spotTrace.at, text: probeSpot(spotTrace.target, tag) })
      } catch (error) { void error }
    }

    /** 记一行原始文本（滚动跳变之类，不是「第 N 层状态」） */
    function traceRaw(text) {
      if (!spotTrace) return
      try {
        if (spotTrace.lines.length > 16) return
        spotTrace.lines.push({ t: Date.now() - spotTrace.at, text: String(text) })
      } catch (error) { void error }
    }

    /**
     * 盯住滚动条：退出后这一小段时间里，它每跳一次都记一笔。
     * 「人明明在第 13 层，退出来却在第 10 层」—— 这一笔能直接指出是**谁在什么时候**把它拉回去的。
     */
    function traceWatchScroll(ms) {
      const pane = chatScroller()
      if (!pane || typeof pane.addEventListener !== 'function') return
      let last = Math.round(Number(pane.scrollTop) || 0)
      const onScroll = () => {
        const now = Math.round(Number(pane.scrollTop) || 0)
        if (Math.abs(now - last) < 8) return
        traceRaw('滚动 ' + last + ' → ' + now)
        last = now
      }
      try { pane.addEventListener('scroll', onScroll, { passive: true }) } catch (error) { return }
      try {
        setTimeout(() => { try { pane.removeEventListener('scroll', onScroll) } catch (error) { void error } }, ms)
      } catch (error) { void error }
    }

    function probeSpot(turn, tag) {
      const pane = chatScroller()
      if (!pane) return tag + '：没有容器'
      const top = Math.round(Number(pane.scrollTop) || 0)
      const el = findTurnNode(turn)
      if (!el) return tag + '：第 ' + turn + ' 层没找到 · top ' + top
      const off = centerOffset(pane, el)
      const where = off === null
        ? '找到（量不出矩形）'
        : (Math.abs(off) <= 40 ? '对准第 ' + turn + ' 层' : '偏 ' + Math.round(off) + 'px')
      return tag + '：' + where + ' · top ' + top
    }

    function tracePaneName() {
      const pane = chatScroller()
      if (!pane) return '无'
      let name = '?'
      try {
        if (pane.getAttribute && pane.getAttribute('data-conversation-scroll') !== null) name = '[data-conversation-scroll]'
        else if (pane.className) name = '.' + String(pane.className).trim().split(/\s+/)[0]
        else if (pane.tagName) name = '<' + String(pane.tagName).toLowerCase() + '>'
      } catch (error) { name = '?' }
      return name + (chatPaneSure ? '' : '（兜底）')
    }

    /** 调试开关：默认不画。要看的时候在控制台敲 window.__DSH_VN_SPOT_DEBUG = 1 再复现。 */
    function spotDebugOn() {
      try { return Boolean(window && window.__DSH_VN_SPOT_DEBUG) } catch (error) { return false }
    }

    /** 把这次退出画在左下角（仅调试开关打开时） */
    function traceShow() {
      const data = spotTrace
      if (!data) return
      const body = data.lines.map(line => '+' + line.t + 'ms  ' + line.text).join('\n')
      if (!spotDebugOn()) {
        // 落到控制台，不打扰人
        try { console.debug('[dsh-tavern-visual-novel] 落点 ' + data.target + '←' + data.entry + '\n' + body) } catch (error) { void error }
        return
      }
      let box = null
      try {
        box = document.createElement('div')
        box.setAttribute('data-dsh-vn-spot', '1')
        box.style.cssText = 'position:fixed;left:14px;bottom:14px;z-index:9999;max-width:min(560px,86vw);'
          + 'padding:9px 12px;border-radius:9px;background:rgba(14,18,26,.93);color:#d8e0ec;'
          + 'border:1px solid rgba(120,160,255,.35);font:11.5px/1.7 ui-monospace,Consolas,monospace;'
          + 'white-space:pre-wrap;box-shadow:0 8px 24px rgba(0,0,0,.45);cursor:pointer'
        const head = '落点 ' + data.target + '←' + data.entry + ' · 容器 ' + tracePaneName()
        box.textContent = head + '\n' + body + '\n（点一下关掉）'
        document.body.appendChild(box)
      } catch (error) { return }
      const kill = () => { try { box.remove() } catch (error) { void error } }
      try { box.addEventListener('click', kill) } catch (error) { void error }
      try { setTimeout(kill, 15000) } catch (error) { void error }
    }

    /**
     * 把背后那份对话滚到第 turn 层。
     *
     * 关键：DSH 的对话**只挂载视口附近的消息**（虚拟列表），目标层经常根本没在 DOM 里，
     * 所以不能只按层号找一个节点了事。找不到就朝那个方向一屏一屏滚，边滚边看 ——
     * 滚到它被挂上为止。阅读器盖在上面，这些滚动是看不见的。
     */
    function syncChatTo(turn, fromTurn) {
      const target = Number(turn) || 0
      const from = Number(fromTurn)
      const token = (chatSyncToken += 1)
      const dir = target >= (Number.isFinite(from) ? from : target) ? 1 : -1
      const scroller = chatScroller()
      if (!scroller) return
      const startTop = Number(scroller.scrollTop) || 0
      // 直接算偏移而不是 scrollIntoView：后者会尊重 CSS 的 scroll-behavior: smooth，
      // 动画还没走完就翻下一层，几次叠加会滚过头。
      const center = (el) => {
        try {
          const off = centerOffset(scroller, el)
          if (off === null) return
          scroller.scrollTop += off
          chatLast = Number(scroller.scrollTop) || chatLast
        } catch (error) { void error }
      }
      // 找不着就退回「上一次真的落在某层的地方」。
      // 以前这里还会「往回来路上找 1~3 层落下去」—— 那等于**主动把人送回进来的那一层**
      // （目标 13、入口 10 时会去居中 10），用户看到的就是「退出还是原地」。宁可不动。
      const giveUp = () => {
        const back = chatLast === null ? (chatHome === null ? startTop : chatHome) : chatLast
        try { scroller.scrollTop = back } catch (error) { void error }
      }
      let steps = 0
      const tick = () => {
        if (token !== chatSyncToken) return
        const el = findTurnNode(target)
        if (el) { center(el); return }
        if (steps >= 60) { giveUp(); return }
        steps += 1
        const before = Number(scroller.scrollTop) || 0
        const jump = Math.max(240, (Number(scroller.clientHeight) || 600) * 0.72)
        scroller.scrollTop = before + dir * jump
        // 已经到头了（再滚也不动）：停手，别死循环
        if (Math.abs((Number(scroller.scrollTop) || 0) - before) < 1) { giveUp(); return }
        try { setTimeout(tick, 45) } catch (error) { void error }
      }
      try { setTimeout(tick, 0) } catch (error) { tick() }
    }

    /**
     * 退出全屏后，把对话落在刚才读到的那一层。
     *
     * 不处理的话，页面还停在「当初从哪一层点进全屏」的位置：从第 10 层进去、翻到第 15 层
     * 按 Esc 出来，落地仍在第 10 层，还得自己再往下翻一次。
     */
    function revealTurn(turn, fromTurn) {
      const pane = chatScroller()
      const el = findTurnNode(turn)
      if (el) {
        const off = pane ? centerOffset(pane, el) : null
        if (pane && off !== null) {
          // 量得出来就按矩形算偏移（不用 scrollIntoView：它会尊重 CSS 的 smooth，
          // 和退出时宿主自己的滚动锚定叠在一起容易过头）
          try {
            pane.scrollTop += off
            chatLast = Number(pane.scrollTop) || chatLast
            traceLine('直接定位后')
            return
          } catch (error) { void error }
        }
        // 量不出来（容器是整页 / 拿不到矩形）就退回 scrollIntoView，有总比没有强
        if (typeof el.scrollIntoView === 'function') {
          try {
            el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' })
            traceLine('scrollIntoView 后')
            return
          } catch (error) {
            try { el.scrollIntoView(); return } catch (ignored) { void ignored }
          }
        }
      }
      // 那一层还没挂上（虚拟列表）—— 交给逐屏搜索，它会一路滚到挂上为止
      try { console.info('[dsh-tavern-visual-novel] 退出全屏：第 ' + turn + ' 层还没挂载，改为逐屏滚过去') } catch (error) { void error }
      traceLine('目标层没找到')
      syncChatTo(turn, fromTurn)
    }

    /**
     * 关掉之后盯一会儿落点。
     *
     * 宿主把页面接回来时有可能自己动一次（恢复它记着的滚动锚点、或者别处触发的重排），
     * 那样我们就白滚了。所以落点不赌一次：过一会儿看一眼，偏了就再摆正，连着几次都一样才算稳定。
     */
    function settleTurn(turn, fromTurn) {
      // 「没找到就逐屏搜」只能触发一次：每一下核对都触发一次搜索，
      // 五次核对就是五轮搜索，能把对话一口气滚到几千像素以外 —— 比不修更糟。
      let searched = false
      const check = () => {
        const pane = chatScroller()
        if (!pane) return
        const el = findTurnNode(turn)
        if (!el) {
          traceLine('补滚（没找到）')
          if (!searched) { searched = true; syncChatTo(turn, fromTurn) }
          return
        }
        const off = centerOffset(pane, el)
        if (off === null || Math.abs(off) <= 80) return
        // 已经贴在头/尾了还要往那个方向推，说明目标根本不在这个容器里（或者是个占位块）。
        // 继续写只会让滚动条一直钉在 0 —— 真机上就是这么变成「top 0 不动」的。
        const top = Number(pane.scrollTop) || 0
        const max = (Number(pane.scrollHeight) || 0) - (Number(pane.clientHeight) || 0)
        if (off < 0 && top <= 0) return
        if (off > 0 && max > 0 && top >= max - 1) return
        try { pane.scrollTop += off; chatLast = Number(pane.scrollTop) || chatLast } catch (error) { void error }
      }
      // 120 → 1500 这几次是把「宿主可能晚一步复位」的窗口盖住：早的那几下治「立刻复位」，
      // 晚的那几下治「过一拍才复位」。再长就变成跟用户自己滚动打架了。
      for (const delay of [120, 300, 600, 1000, 1500]) {
        try {
          setTimeout(() => { check(); traceLine(delay + 'ms 后') }, delay)
        } catch (error) { void error }
      }
      try { setTimeout(traceShow, 1700) } catch (error) { void error }
    }

    /** 打开全屏阅读器。没有 openOverlay 的宿主上只能放弃（侧栏面板还在，不影响使用） */
    function openReader(gameId, turn, at, anchor) {
      const api = uiNow()
      if (!api || typeof api.openOverlay !== 'function') {
        try { console.warn('[dsh-tavern-visual-novel] 宿主没有 openOverlay，全屏阅读器打不开') } catch (error) { void error }
        return false
      }
      const entryTurn = Number(turn) || 0
      // 先认人：从玩家点的那颗按钮往上走，找到「背后那份对话」的滚动容器。
      // 不靠写死的 selector —— 认错了的话，后面滚的都是别的东西（或者根本滚不动）。
      try { bindChat(anchor) } catch (error) { void error }
      // 从哪一句开始读：调用点给了就用它；给 0（折叠条上的全屏）时接着这层上次读到的地方。
      // 先看这一局的内存表（页面里那层每翻一拍记的），再看落盘的那份（刷新过之后表是空的）。
      const asked = Math.max(0, Number(at) || 0)
      let startAt = asked > 0 ? asked : (Number(spotOf(gameId, entryTurn)) || 0)
      if (!startAt) {
        const saved = readerProgress(gameId)
        if (saved && Number(saved.turn) === entryTurn) startAt = Math.max(0, Number(saved.at) || 0)
      }
      // 读到哪儿由阅读器随时写回来。宿主自己也监听 Esc（capture），那条路会直接把浮层拆掉、
      // 根本不经过阅读器的关闭函数 —— 所以收尾（落盘 + 送回进度）不能只挂在它身上。
      const spot = { gameId: String(gameId || ''), turn: entryTurn, at: startAt, done: false }
      const finish = () => {
        if (spot.done) return
        spot.done = true
        const game = spot.gameId || String(gameId || '')
        const at = Math.max(0, Number(spot.at) || 0)
        const target = Number(spot.turn) || 0
        saveReaderProgress(game, target, at)
        // 真正要落回去的是**句子**：页面里那一层现在还停在它原本那一句上，
        // 把「读到第 30 句」推给它，它才会显示第 30 句。
        rememberSpot(game, target, at)
        tellResume(game, target, at)
        traceBegin(target, entryTurn)
        traceLine('退出瞬间')
        traceWatchScroll(1900)
        // 同层进出就别急着滚（人可能只是看了一眼就关，没必要晃一下）；
        // 但仍然核对一次：万一宿主在这期间动过滚动位置，也得落回这一层。
        if (target === entryTurn) {
          traceLine('同层，先不动')
          settleTurn(target, entryTurn)
          return
        }
        // 等浮层真的拆掉再动：这一刻下面那屏可能还没恢复布局（量出来的矩形全是 0）
        try { setTimeout(() => revealTurn(target, entryTurn), 0) } catch (error) { revealTurn(target, entryTurn) }
        settleTurn(target, entryTurn)
      }
      try {
        api.openOverlay({
          gameId,
          // 宿主关浮层（Esc / 点遮罩 / 插件卸载）走这里
          onClose: finish,
          render: ({ gameId: given, close }) => {
            if (given) spot.gameId = String(given)
            return guarded('VnReader', h(VnReader, {
              gameId: given || gameId,
              start: { turn: entryTurn, at: startAt },
              spot,
              onClose: () => { finish(); close() },
            }))
          },
        })
        return true
      } catch (error) {
        try { console.warn('[dsh-tavern-visual-novel] 打开全屏阅读器失败:', error && error.message) } catch (ignored) { void ignored }
        return false
      }
    }

    /**
     * 全屏阅读器。
     *
     * 只做「壳」：真正的舞台仍然是 VnTurn，只是换了个大一点的地方画 ——
     * 立绘、CG、BGM、朗读、自动全都原样复用，不另写一份。
     * 自己管的是：读到第几层、跨层翻页、退出、以及把进度存下来。
     */
    function VnReader(props) {
      stormTick('VnReader')
      const gameId = String(props.gameId || '')
      const start = props.start || {}
      // 打开那一刻见过的楼层。全屏期间不追新（面板把页面盖住了，新楼层也看不到）
      const turns = useMemo(() => archivedTurns(gameId), [gameId, props.start && props.start.turn])
      const [turn, setTurn] = useState(() => {
        const wanted = Number(start.turn) || 0
        if (turns.indexOf(wanted) >= 0) return wanted
        return turns.length ? turns[turns.length - 1] : 0
      })
      const [at, setAt] = useState(() => Math.max(0, Number(start.at) || 0))
      // 同一层重开时 index 是 VnTurn 内部 state，靠换 key 强制重挂才回得到第一拍
      const [nonce, setNonce] = useState(0)
      const navRef = useRef(null)
      // 当前读到第几拍。state 只用来给重新挂载当 startAt；真正落盘读这个 ref ——
      // 否则「翻到第 5 拍再关」会被关掉那一刻的旧 state 覆盖回第 0 拍。
      const atRef = useRef(at)
      const row = archivedTurn(gameId, turn)
      const idx = turns.indexOf(turn)

      // 当前读到第几层第几拍，随时写回 openReader 给的那个 spot ——
      // 宿主按 Esc 时会绕过 close()，只有它手上这份位置是准的。
      const spot = props.spot || null

      const goto = useCallback((nextTurn, beat) => {
        const next = Math.max(0, Number(beat) || 0)
        atRef.current = next
        if (spot) { spot.turn = Number(nextTurn) || 0; spot.at = next }
        setTurn(nextTurn)
        setAt(next)
        setNonce(n => n + 1)
      }, [spot])

      const step = useCallback((dir) => {
        if (idx < 0) return
        const next = idx + dir
        if (next < 0 || next >= turns.length) return
        goto(turns[next], 0)
      }, [idx, turns, goto])

      // 关掉：位置交给 openReader 收尾（落盘 + 把对话滚回这一层）。
      // 这里不再自己写进度 —— 同一次关闭会被 close() 和宿主 onClose 各叫一次，
      // 落盘放在那边用一个 done 标记挡住重复。
      const close = useCallback(() => {
        if (spot) { spot.turn = turn; spot.at = atRef.current }
        try { if (props.onClose) props.onClose() } catch (error) { void error }
      }, [spot, turn])

      // 占住「配乐主导权」；卸载（不管是点关闭还是宿主关浮层）时交还
      useEffect(() => {
        enterReader()
        return () => leaveReader()
      }, [])

      // 想打开的那一层不一定还在（那层被删了就会退回最新一层）：以真正画出来的为准
      useEffect(() => {
        if (!spot) return
        spot.turn = turn
        spot.at = atRef.current
      }, [spot, turn])

      // 读到哪一层，背后那份对话就跟到哪一层 —— 阅读器盖着整页，这些滚动看不见。
      // 这样退出时人已经在那一层，不指望「关浮层那一刻再去追位置」：
      // 那一刻目标楼层常常还没被虚拟列表挂上（DSH 只保留视口附近的消息）。
      const lastTurnRef = useRef(null)
      useEffect(() => {
        const prev = lastTurnRef.current
        lastTurnRef.current = turn
        if (prev === null || prev === turn) return
        syncChatTo(turn, prev)
      }, [turn])

      // 顶栏那行「背后 13←10 · 已对准」。只在调试开关打开时才算、才显示。
      const [backline, setBackline] = useState('')
      useEffect(() => {
        if (!spotDebugOn()) return undefined
        const entry = Number(start.turn) || 0
        const look = () => {
          try {
            setBackline('背后 ' + turn + (entry ? '←' + entry : '') + ' · ' + describeBack(turn))
          } catch (error) { void error }
        }
        look()
        let timer = null
        try { timer = setInterval(look, 500) } catch (error) { void error }
        return () => { if (timer !== null) { try { clearInterval(timer) } catch (error) { void error } } }
      }, [turn])

      useEffect(() => {
        const onKey = (event) => {
          const key = event.key
          if (key === 'Escape') { event.preventDefault(); close(); return }
          if (key === 'ArrowRight' || key === 'ArrowDown' || key === ' ') {
            event.preventDefault()
            if (navRef.current && navRef.current.next) navRef.current.next()
            else step(1)
            return
          }
          if (key === 'ArrowLeft' || key === 'ArrowUp') {
            event.preventDefault()
            if (navRef.current && navRef.current.back) navRef.current.back()
            return
          }
          if (key === 'PageDown') { event.preventDefault(); step(1) }
          if (key === 'PageUp') { event.preventDefault(); step(-1) }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [close, step])

      const body = row
        ? h(VnTurn, {
            key: 'r-' + turn + '-' + nonce,
            gameId,
            turn,
            // 原文（带选项块）优先：VnTurn 自己会把选项剥出去做按钮。只传干净正文的话
            // 选项早就在档案里被剥没了，全屏重温一根选项按钮都画不出来（2.62.2）。
            text: row.source || row.text,
            // lines 是标注；旧层如果没标注过，传空数组让它按正文兜底拆句
            lines: Array.isArray(row.lines) ? row.lines : [],
            greeting: row.greeting,
            mode: 'reader',
            leader: true,
            startAt: at,
            navRef,
            onBeat: (beat) => {
              atRef.current = Number(beat) || 0
              if (spot) { spot.turn = turn; spot.at = atRef.current }
              saveReaderProgress(gameId, turn, beat)
            },
            onEnd: () => step(1),
            // 在全屏里点了选项：这句话已经发出去了，把面板关掉让玩家看见新一轮开始写。
            // 留在全屏里的话，新内容在背后生成，面板把页面整个盖着，看着像「点了没反应」。
            onPicked: close,
          })
        : h('div', { className: 'dsh-breeze-reader-empty' },
            '这一局还没有可以重温的楼层 —— 先回到对话里往下翻一层，让视觉小说把它画出来。')

      return h('div', {
        className: 'dsh-breeze-reader',
        onClick: (event) => { if (event.target === event.currentTarget) close() },
      },
        // 关闭放在**左边**：右上角被 Windows 自绘标题栏的窗口按钮占着，
        // 关闭按钮放右边会被压在下面（点不到，还看着像没了）。
        h('div', { className: 'dsh-breeze-reader-head' },
          h('button', {
            type: 'button',
            className: 'dsh-breeze-reader-btn is-close',
            onClick: close,
            title: '退出（Esc）。进度会记住，下次从这里继续',
          }, '✕ 关闭'),
          h('span', { className: 'dsh-breeze-reader-title' }, '重温'),
          row ? h('span', { className: 'dsh-breeze-reader-no' }, '第 ' + turn + ' 层' + (turns.length ? ' · 共 ' + turns.length + ' 层' : '')) : null,
          // 落点诊断（默认不显示）：要看时在控制台敲 window.__DSH_VN_SPOT_DEBUG = 1。
          // 平时盖住它 —— 这行是排查「退出还在原地」时加的，跟正文无关。
          backline && spotDebugOn() ? h('span', { className: 'dsh-breeze-reader-back', title: backline }, backline) : null,
          h('span', { className: 'dsh-breeze-reader-hint' }, '← → 翻句 · PageUp / PageDown 换层 · Esc 退出'),
        ),
        h('div', { className: 'dsh-breeze-reader-body' }, body),
        h('div', { className: 'dsh-breeze-reader-bar' },
          h('button', {
            type: 'button',
            className: 'dsh-breeze-reader-btn',
            disabled: idx <= 0,
            onClick: () => step(-1),
          }, '‹ 上一层'),
          h('span', { className: 'dsh-breeze-reader-gap' }),
          h('button', {
            type: 'button',
            className: 'dsh-breeze-reader-btn',
            disabled: idx < 0 || idx >= turns.length - 1,
            onClick: () => step(1),
          }, '下一层 ›'),
        ),
      )
    }

    /**
     * 舞台尺寸系数 `--dsh-vn-s`。
     *
     * 窗口模式下舞台约 1024×560，全屏 / 阅读器里是 1920×1000 —— 而左栏的字号、
     * 行距、栏宽全是写死的 px。不跟着放大，占比就从 15% 掉到 8%，整块缩在左上角
     * （用户看到的「全屏后状态栏好小」）。
     *
     * 基准取 1024×600（窗口模式的典型尺寸），系数 = min(宽比, 高比)，夹在 1~2.4。
     * 用 ref 直接写 CSS 变量而不是 state：改尺寸不必重渲染一次 React 树。
     */
    function useStageScale() {
      const teardown = useRef(null)
      return useCallback((el) => {
        if (teardown.current) { teardown.current(); teardown.current = null }
        if (!el) return
        const BASE_W = 1024
        const BASE_H = 600
        const apply = () => {
          const w = el.clientWidth
          const h = el.clientHeight
          if (!w || !h) return
          const raw = Math.min(w / BASE_W, h / BASE_H)
          // 留两位小数就够：系数再细也只是像素级的差别
          const s = Math.max(1, Math.min(2.4, Math.round(raw * 100) / 100))
          el.style.setProperty('--dsh-vn-s', String(s))
          // 翻页工具条（`/ 12`、语音状态、全文）挂在舞台**外面** —— `.dsh-breeze-turn`
          // 里、舞台的兄弟节点，吃不到舞台上的变量。往父节点也写一份，整层统一。
          if (el.parentElement) el.parentElement.style.setProperty('--dsh-vn-s', String(s))
        }
        apply()
        if (typeof ResizeObserver === 'function') {
          const ro = new ResizeObserver(apply)
          ro.observe(el)
          teardown.current = () => ro.disconnect()
        } else {
          window.addEventListener('resize', apply)
          teardown.current = () => window.removeEventListener('resize', apply)
        }
      }, [])
    }

    /**
     * 舞台上的一列选项（galgame 那种）。
     *
     * canPick = 「这一层是最新一层」且「正好停在最后一拍」——只有这时按钮点得动。
     * 旧楼层也画（灰的）：正文里那段选项文字已经被剥掉了，不画就等于这段信息丢了；
     * 但不给点 —— 点了等于把这句话插进好几轮之前，剧情会乱。
     */
    function VnOptions(props) {
      const list = Array.isArray(props.options) ? props.options : []
      if (!list.length) return null
      const marks = ['A', 'B', 'C', 'D', 'E', 'F']
      const locked = !props.canPick || props.busy || Boolean(props.picked)
      return h('div', {
        className: 'dsh-breeze-vn-options' + (locked ? ' is-readonly' : ''),
        // 点在按钮上不该顺带翻到下一句（整个舞台是「点一下前进」）
        onClick: (event) => event.stopPropagation(),
      },
        // 只把按钮放进这一层：它 flex:1 撑满，按钮在里面竖向等距散开，
        // 下面「已选择 / 提示」两行留在最底不跟着散（见 .dsh-breeze-vn-optlist）
        h('div', { className: 'dsh-breeze-vn-optlist' },
          list.map((text, index) => h('button', {
            key: index + '|' + text,
            type: 'button',
            className: 'dsh-breeze-vn-opt' + (props.picked === text ? ' is-picked' : '')
              // 卡里给的选项常是「标题（类型）——具体动作 + 一句台词」，四十字往上。
              // 多行文字套 999px 圆角会两头挤成弧形，所以长的那几条单独换成小圆角、上对齐。
              + (text.length > 24 ? ' is-long' : ''),
            disabled: locked,
            title: props.canPick
              ? '点这一条：就当你说过这句话，直接发出去'
              : (props.picked ? '这一条已经选过了' : '只有最新一层才能选'),
            onClick: () => { if (!locked && typeof props.onPick === 'function') props.onPick(text) },
          },
            h('span', { className: 'dsh-breeze-vn-opt-mark' }, marks[index] || String(index + 1)),
            h('span', { className: 'dsh-breeze-vn-opt-text' }, text),
          )),
        ),
        props.picked ? h('div', { className: 'dsh-breeze-vn-opt-note' }, '已选择：' + props.picked) : null,
        props.error ? h('div', { className: 'dsh-breeze-vn-opt-note is-warn' }, props.error) : null,
        props.hint ? h('div', { className: 'dsh-breeze-vn-opt-hint' }, props.hint) : null,
      )
    }

    function VnTurn(props) {
      stormTick('VnTurn')
      const gameId = String(props.gameId || '')
      // 舞台尺寸 → `--dsh-vn-s`（全屏时左栏跟着等比放大，见 useStageScale）
      const stageFit = useStageScale()
      // 正文渲染时就把局号记下来：侧栏入口没有 sessionId，开面板要靠它认卡
      useEffect(() => { rememberGame(gameId) }, [gameId])
      // 开场白在 Tavern 里算第 1 轮；万一给的是 0，兜一下
      const turn = Number(props.turn) || (props.greeting ? 1 : 0)

      // 全屏阅读器模式：这时不折叠、强制当配乐主导层、正文由自己按原文渲染
      const inReader = props.mode === 'reader'
      // 这一层是不是「最新那一层」。最新 = 页面上还挂着的楼层里号最大的那个（见 retuneLatest）。
      // 初始值先看模块里记的那一局，再退回 0：挂载顺序不保证升序，随后由订阅纠正。
      const [latest, setLatest] = useState(() => (String(gameId) === latestGame ? latestTurn : 0))
      useEffect(() => watchLatest(gameId, setLatest), [gameId])
      // 折叠层被点开之后就**就地**展开（恢复成完整舞台），不再往浮层里送。
      // props.expanded 是给测试和「一定要展开」留的口子。
      const [inline, setInline] = useState(props.expanded === true)
      // props.expanded 是给测试和「一定要展开」留的口子；inline 是玩家点开的状态
      const folded = !inReader && !props.expanded && !inline && Number(turn) < latest

      // 选项 + 剪网页。两件事一次做完，而且必须排在**下游所有用正文的地方之前**：
      //   · 认出来的选项行要从正文里剥掉，否则「> ① …」会各占一拍，一句句念出来；
      //   · 卡的正则换出来的那段网页（实测 7172 字，全是 CSS/JS）也要剪掉，
      //     不然拆句一行 CSS 一拍，十几句剧情变 200 多拍；
      //   · 台词标注、层档案、朗读、摊开原文，吃到的都得是剪干净的这份。
      const [optOn, setOptOn] = useState(() => vnOptionsPref(VN_OPT_ON, true))
      const [optLoose, setOptLoose] = useState(() => vnOptionsPref(VN_OPT_LOOSE, true))
      useEffect(() => {
        // storage 只在别的标签页触发，本页改完靠这个自定义事件
        const sync = () => {
          setOptOn(vnOptionsPref(VN_OPT_ON, true))
          setOptLoose(vnOptionsPref(VN_OPT_LOOSE, true))
        }
        window.addEventListener('dsh-vn-options', sync)
        window.addEventListener('storage', sync)
        return () => {
          window.removeEventListener('dsh-vn-options', sync)
          window.removeEventListener('storage', sync)
        }
      }, [])
      // 网页块「剪不剪」和「认不认选项」是两件事：关掉选项按钮只是不要那列按钮，
      // 正文照样得剪干净，否则 CSS 又会被当句子拆成 200 多拍。
      const optionInfo = useMemo(
        () => {
          if (optOn) return vnOptionsOf(props.text, { loose: optLoose })
          const page = vnStripPageBlock(props.text)
          return { options: [], body: page.body, html: page.had && !page.body }
        },
        [props.text, optOn, optLoose],
      )
      const storyText = optionInfo.body

      // 折叠之后正文就不在 DOM 里了，宿主再把楼层卸载掉就彻底拿不到 ——
      // 所以每次渲染都往楼层档案里抄一份（卸载不删）。全屏「重温」从这里取。
      // 存剪干净的这份：全屏重温、书签都从这儿读，存原文等于把 CSS 又带回去。
      // source 另存宿主给的原文（2.62.2）：选项块在上面的 storyText 里已经被剥掉了 ——
      // 全屏重温拿到的是这份干净正文，认不出选项，全屏里就一根按钮都没有。
      useEffect(() => {
        archiveTurn(gameId, turn, {
          text: storyText,
          source: typeof props.text === 'string' ? props.text : '',
          lines: props.lines,
          greeting: props.greeting,
        })
      }, [gameId, turn, storyText, props.text, props.lines])

      // 2.56.1：把「后端落盘」「结算结束」两个时刻直接接到页面上，不再全靠 1.2~3 秒的轮询。
      //   · turn-feed：本插件后端在 vn_cast_submit / vn_outfit_submit / vn_audio_submit
      //     落盘以及 onTurnSettled 时推来的一条小状态（ctx.tavern.publishState）。
      //   · watchTurnState：宿主的局面状态，settled 翻真 = 这一轮的后台结算写完了，
      //     变量 / 地点 / 标注 / 换装 / 配乐都该立刻重问一遍。
      // 两个接口都按「有就用、没有就退回轮询」写，老宿主照样能用。
      const [feedNudge, setFeedNudge] = useState(0)
      const [turnSettled, setTurnSettled] = useState(false)
      useEffect(() => {
        const api = tavernUiRef
        if (!gameId) return undefined
        let alive = true
        const stops = []
        try {
          if (api && typeof api.watchState === 'function') {
            const stop = api.watchState(gameId, 'turn-feed', (data) => {
              if (!alive || !data) return
              if (Number(data.turn || 0) !== Number(turn || 0)) return
              setFeedNudge((n) => n + 1)
            })
            if (typeof stop === 'function') stops.push(stop)
          }
        } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:17052）：', __err) }
        try {
          if (api && typeof api.watchTurnState === 'function') {
            const stop = api.watchTurnState(gameId, (state) => {
              if (!alive || !state) return
              const stateTurn = Number(state.turn || 0)
              const mine = Number(turn || 0)
              const done = state.settled === true && stateTurn >= mine
              setTurnSettled(done)
              // 只催与当前层号对得上的那一层，别把旧楼层的 effect 一批批叫醒
              if (done && stateTurn === mine) setFeedNudge((n) => n + 1)
            })
            if (typeof stop === 'function') stops.push(stop)
          }
        } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:17066）：', __err) }
        return () => {
          alive = false
          for (const stop of stops) { try { stop() } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:17069）：', __err) } }
        }
      }, [gameId, turn])

      const info = useSceneInfo(gameId, turn, {
        stamp: textStamp(props.text),
        skip: Boolean(props.streaming),
        settled: props.settled,
        // 这一层的变量到底结算完没有：最新一层看宿主通知，旧楼层（号更小）天然算结算过
        done: turnSettled || Number(turn || 0) < Number(latest || 0),
      })
      const figureBook = usePluginFigures(gameId)
      const figureMap = figureBook.figures
      const outfitTable = figureBook.table

      const place = sceneLabel(info)

      /* 这一层穿哪套。三层优先：手动钉住 > 按地点自动判 > 沿用这一局上一次。
       *
       * 「沿用」是「从学校回家路上还是校服」的实现：过渡地点（街、走廊、楼梯）
       * 故意不填进任何套，认不出就保持上一次那套，到家认出客厅才换。
       * 只在最新那一层更新沿用值 —— 往回翻旧楼层不能把状态带歪，
       * 旧楼层认不出就直接走默认套（回看历史时穿什么不那么要紧）。
       *
       * 2.54.1 起地点命中的是**大类**（外出 / 校服 / 居家），大类里可能有好几套
       * （外出、外出01、外出02）。挑哪一套看 resolveOutfitName：同一次场合沿用，
       * 换一次场合轮下一套 —— 所以「天天出门」不会天天同一身，中途也不会一句话换一件。
       */
      const isLatestTurn = Number(turn) >= latest
      const [outfitForce, setOutfitForce] = useState(() => outfitStateGet(gameId).force)
      useEffect(() => {
        const reload = () => setOutfitForce(outfitStateGet(gameId).force)
        window.addEventListener('dsh-outfit-force', reload)
        // storage 事件只在别的标签页触发，本页靠上面那个自定义事件
        window.addEventListener('storage', reload)
        return () => {
          window.removeEventListener('dsh-outfit-force', reload)
          window.removeEventListener('storage', reload)
        }
      }, [gameId])
      const herePlace = (info && info.place) || ''
      const hereScene = (info && info.scene) || ''
      const hereRegion = (info && info.region) || ''
      /* 套表按**大类**合并：`外出` 与 `外出01` 的场合词并成一组。
       * 所以这里算出来的是「这一层属于哪一类」（外出 / 校服 / 居家），
       * 具体穿这一类里的哪一套由 resolveOutfitName 挑（见下面 outfitPick）。 */
      const outfitTableGrouped = useMemo(() => groupOutfitTable(outfitTable), [outfitTable])
      const outfitAuto = useMemo(
        () => outfitForTurn({ place: herePlace, scene: hereScene, region: hereRegion }, outfitTableGrouped),
        [herePlace, hereScene, hereRegion, outfitTableGrouped],
      )
      /* 全部人合起来「这一类下有哪些套有图」。整层兜底那套（outfitNow）用它 ——
       * 它要能套给任何一个人，所以只认「至少有一个人有图」的套。 */
      const outfitVariantsAll = useMemo(() => {
        const merged = {}
        for (const slot of Object.values(figureMap || {})) {
          for (const [group, row] of Object.entries(outfitVariantsOf(slot))) {
            const list = merged[group] || (merged[group] = [])
            for (const outfit of row) if (!list.includes(outfit)) list.push(outfit)
          }
        }
        for (const row of Object.values(merged)) row.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
        return merged
      }, [figureMap])
      const [outfitLast, setOutfitLast] = useState(() => outfitStateGet(gameId).last)
      const [outfitByGroup, setOutfitByGroup] = useState(() => outfitStateGet(gameId).byGroup)
      /* ⚠️ 2.55.31：`keepLast` 不能挂 `isLatestTurn`。
       * 以前旧楼层传 false，新一层一来，旧楼层立刻掉进第④档「上一套的下一套」——
       * 真数据：本局 5 楼（T7）与 6 楼（T8）模型都给「外出」，本局记的上一套是 `外出01`；
       * T8 成为最新后，T7（旧层）被轮成 `外出`、T8（最新）沿用 `外出01`，
       * 同一个车站、同一次外出，前后两层小芳换了一套。
       * 挑哪套只跟「这一层属于哪一类 + 局里记的上一套」有关，跟这层是不是最新无关；
       * 「只有最新层能写 state」由下面的 effect 管，和这里的解析参数是两件事。 */
      const outfitPick = useMemo(() => resolveOutfitName(outfitAuto, {
        variants: outfitVariantsAll,
        last: outfitLast,
        byGroup: outfitByGroup,
        seed: String(turn || ''),
        keepLast: true,
      }), [outfitAuto, outfitVariantsAll, outfitLast, outfitByGroup, turn])
      useEffect(() => {
        if (!isLatestTurn || !outfitPick || outfitPick === outfitLast) return
        // 记住「这一组这次穿了哪套」：下次再进这一类就轮到下一套，不会连着两次同一套。
        // 只在最新一层落地（回看旧楼层不改状态）。
        const nextByGroup = { ...outfitByGroup, [outfitGroupOf(outfitPick)]: outfitPick }
        setOutfitLast(outfitPick)
        setOutfitByGroup(nextByGroup)
        outfitStatePut(gameId, { last: outfitPick, byGroup: nextByGroup })
      }, [isLatestTurn, outfitPick, outfitLast, outfitByGroup, gameId])
      const outfitNow = outfitForce || outfitPick || (isLatestTurn ? outfitLast : '')

      // 说话人候选：立绘里有名字的 + 变量里有性别的（没立绘的 NPC 也能认出来）
      // 同一个人的简称和全名只留一个（小艾 / 小艾·示例），否则会当成两个人。
      // 别名表由 /scene 一起带回来 —— `Amy` 和 `小艾` 只有用户知道是同一人。
      const aliasTable = info && info.aliases ? info.aliases : aliasesFor(gameId)
      const figureNames = collapseAliases(Object.keys(figureMap || {}), aliasTable)
      const sceneNames = collapseAliases(Object.keys((info && info.genders) || {}), aliasTable)
      // 名册第三路：卡里登记过 / 素材库里有音色的人（`/scene` 一起下发）。
      // 少了这一路，正文里提到「艾米」这种没有专属立绘、又没进变量的角色就认不出来。
      const cardNames = collapseAliases(Array.isArray(info && info.pool) ? info.pool : [], aliasTable)
      const voicePool = collapseAliases(figureNames.concat(sceneNames, cardNames), aliasTable)
      const voicePlayer = String((info && info.player) || rememberedPlayer(gameId) || '').trim()
      // 2.57.1：换装行里模型写的是昵称/简称（小明），舞台上用的是正式名（王小明）。
      // 认人先走 fxSamePerson，再按别名表把两边归到正式名再比（只靠别名表，不靠猜）：
      // 少了这一步，模型明明交了「小明=居家」，台上那格匹配不上，掉回沿用上一层的套
      // （真数据第 11 层：提示条写着小明=居家，台上王小明穿的是上一层的 外出）。
      const sameWho = (a, b) => {
        if (fxSamePerson(a, b)) return true
        const left = canonicalName([], a, aliasTable)
        const right = canonicalName([], b, aliasTable)
        return Boolean(left && right) && (left === right || fxSamePerson(left, right))
      }

      // 选项与剪网页在上面就算好了（`optionInfo` / `storyText`）——
      // 层档案、台词标注、拆句、朗读、摊开原文统一用 `storyText`。

      // 「可以开始合成」的唯一前提：台词标注（决定说话人写法与情绪）和名字池（决定送去合成的全名）
      // 都已经到位。这两样没定稿就合成，标注一回来 beat 会整轮重算——哪几行算台词、说话人怎么写、
      // 情绪是什么全变，缓存键跟着全变，同一句要再合成一遍。这就是之前反复出现
      // 「预热过的句子朗读还要现合成」的根源，靠调等待秒数永远治不好。
      // 等不到的情况仍在：结算没跑完 / 模型没调标注工具。那时朗读用兜底，键仍然一致。
      // 台词来源：配音插件 → 本插件自标 → 宿主官方标注（见 useScriptLines）
      // 传 `storyText`：标注接口吃的就是这段文字，把 7742 字的 CSS 发过去既浪费又干扰标注。
      // 这一层自己读到了地点（不是「借上一层」借来的）= 变量已经结算落地。
      // 2.56.1：`feedNudge` 是后端落盘 / 结算完成的推送（watchState / watchTurnState），
      // 每来一次 +1，让三条等待（标注 / 换装 / 配乐）立刻重问，不再干等下一个 3 秒。
      const settleTick = (info && info.place && !info.carried ? 1 : 0) + Number(feedNudge || 0)
      /* 这一层的地点到底落没落地（借来的也算 —— 借的就是上一层的画面，本来就连续）。
       * 没落地 = 手上没有任何属于这一层的信息，换装 / 配乐 / 背景这时候只能猜；
       * 猜出来的东西和上一层不一样，就是用户说的「新楼层一出来画面抖一下」。
       * 三处沿用（背景 / 立绘 / 音乐）都用这一个判据，别各写一套。 */
      const settledHere = Boolean(info && info.place)
      /* 上一层收尾时是什么样（背景 + 那一套衣服）。层号最小到 1，新局第一层拿不到 = null。 */
      const prevLook = lookBefore(gameId, turn)
      const scriptInfo = useScriptLines(gameId, turn, storyText, props.lines, props.streaming, settleTick)
      const scriptLines = scriptInfo.lines
      // 2.56.0：把「这一层」的语境交给 genericFigure（舞台 / 头像 / 人物页共用同一份）。
      // 必须在这里同步赋值：FigureStage / VnHud 是同一次渲染里的子组件，等 effect 就晚了一帧。
      LOOK_CURRENT = {
        gameId: String(gameId || ''),
        turn: Number(turn) || 0,
        looks: Array.isArray(scriptInfo.looks) ? scriptInfo.looks : [],
        place: herePlace,
        scene: hereScene,
        region: hereRegion,
      }
      const lineCount = scriptLines.length
      const annotationReady = Boolean(lineCount && voicePool.length)

      // ---------- 选项（2026-11-24）----------
      // 选过哪一条 / 正在发 / 发失败的原因。都只活在这一层，换层就重来。
      const [pickedOption, setPickedOption] = useState('')
      const [optionBusy, setOptionBusy] = useState(false)
      const [optionError, setOptionError] = useState('')
      const pickOption = (text) => {
        if (optionBusy || pickedOption) return
        const api = uiNow()
        if (!api || typeof api.submitInput !== 'function') {
          setOptionError('这个版本的酒馆没有「替玩家发送」的接口，这句得手动打进去')
          return
        }
        setOptionError('')
        setOptionBusy(true)
        // submitInput 会排到当前生成后面，不会打断正在写的那一层
        Promise.resolve(api.submitInput({ gameId, text }))
          .then(() => {
            setPickedOption(text)
            // 全屏阅读器里点完得退出去 —— 不然新内容在背后写，面板把页面盖着，看不见
            if (typeof props.onPicked === 'function') {
              try { props.onPicked() } catch (error) { void error }
            }
          })
          .catch((error) => {
            setOptionError('发不出去：' + String((error && error.message) || error || '未知原因'))
          })
          .then(() => { setOptionBusy(false) })
      }

      const beatResult = vnBeats(optionInfo.body, scriptLines, voicePool, voicePlayer)
      const beats = beatResult.beats
      // 说话人可信度：配音 > 自标 > 宿主官方 > 猜的。名单写入靠它决定能不能覆盖。
      const annotation = beatResult.guessed
        ? 'guess'
        : (scriptInfo.source === 'voice' || scriptInfo.source === 'self' || scriptInfo.source === 'host'
          ? scriptInfo.source
          : 'text')
      // 送去合成时统一用角色表里的全名。原因：Tavern 的语音缓存键里带说话人名字，
      // 标注给的短名（林小雨）和兜底给的全名（林小雨）会算出两个键，
      // 克隆模式下音色由参考音频决定、名字写法不影响声音，于是同一句话被合成两遍、
      // 存成两份一模一样的音频——预热白做，翻页还要再等一次。显示仍然用短名。
      for (const item of beats) {
        if (item.kind === 'line') item.voiceName = canonicalName(voicePool, item.speaker, aliasTable) || item.speaker || ''
      }
      const total = beats.length
      // 起手停在哪一句：阅读器明确给了 startAt 就听它的（换层从第一句读）；
      // 否则看这一层有没有「上次读到这儿」的记录 —— 从全屏退回来要接着那一句，
      // 楼层被宿主卸载又重新挂上时也一样。
      const [index, setIndex] = useState(() => {
        const given = Number(props.startAt) || 0
        if (given > 0) return given
        const memo = Number(spotOf(gameId, turn))
        if (memo > 0) return memo
        // 页面刷新过，内存表是空的：落盘那份如果正好是这一层，也接上
        const saved = readerProgress(gameId)
        if (saved && Number(saved.turn) === Number(turn)) return Math.max(0, Number(saved.at) || 0)
        return 0
      })
      // 退出全屏时由外面推一把：楼层自己的 index 是内部 state，
      // 阅读器翻到第 30 句并不会让它变 —— 这就是「退出后回到第一句」的原因。
      useEffect(() => {
        if (inReader) return undefined
        return watchResume(gameId, turn, (beat) => {
          setIndex(Math.max(0, Number(beat) || 0))
        })
      }, [gameId, turn, inReader])
      const [showFull, setShowFull] = useState(false)
      const [typed, setTyped] = useState(0)
      // 角标上点了谁（台上那个人亮起来）。换层 / 换句都不清 —— 玩家自己会再点一次关掉；
      // 只在换层时清，免得新场面里突然有个人被莫名点亮。
      const [hudPick, setHudPick] = useState('')

      // 生图挂在这一轮上的图。位置来自世界书那个 <regex>（= 媒体项的 anchor），
      // 不是这一层开头 —— 一张 CG 该出现在它对应的那一句后面。
      // 尺寸和位置都在 VnCgLayer 里定：舞台上方约 71% 高、88% 宽，居中，
      // 舞台本身不压暗（背景照旧），对话框压在图上。
      const media = useTurnMedia(gameId)
      const cgPlan = cgPlanOf(beats, media[String(turn)] || [])
      // 这一层配图进度：底部工具条上显示，和语音那条并排。
      // 以前出图只在图自己那一块有提示，图还没到的那一拍什么都没有 ——
      // 人不知道是「没排图」还是「正在出」，只能干等或者以为坏了。
      const imgRows = media[String(turn)] || []
      const imgReady = imgRows.filter(row => row && row.ready).length
      const imgPending = imgRows.filter(row => row && row.status === 'pending').length
      const imgFailed = imgRows.filter(row => row && row.status === 'failed').length
      const imgPercent = imgRows.length
        ? Math.round(100 * imgRows.reduce((sum, row) => {
            if (!row) return sum
            if (row.ready) return sum + 1
            return sum + Math.max(0, Math.min(1, Number(row.progress) || 0))
          }, 0) / imgRows.length)
        : 0
      // 排障：这一层到底拿到了什么。存储里图是 ready、anchor 也逐字在正文里，
      // 页面上却没有 —— 差的那一环只有浏览器知道：正文多长、拆出几拍、
      // 这一层的图到手几张、走的是舞台还是「拆不出句子就摊开原文」。
      // 只在「层 + 内容指纹」变了时报一次，不刷屏。
      // ★ 指纹里必须带上标注档位和句数：标注是晚到的（先猜、后到），
      // 而「猜」和「拿到」偶尔会拆出同样多的句子 —— 那一次就漏记了，
      // 事后翻诊断看到的还是「猜」，可页面明明已经正常了。
      const debugKey = turn + ':' + String(storyText || '').length + ':' + total + ':' + (media[String(turn)] || []).length
        + ':' + annotation + ':' + lineCount + ':' + Number((scriptInfo && scriptInfo.tries) || 0)
        // 变量从「没有」变成「借到上一层」那一刻也要记一笔：hudAny 会同时变，
        // 但只记 hudAny 的话「借成功」和「本层终于到齐」分不出来（都写成 true）。
        + ':' + (Number(info && info.hudFrom) || 0)
        // ★ 2026-12-15 审核（重启后首屏空场景待核实）：以前指纹里没有「地点读没读到」。
        // 宿主刚启动时头几秒 /scene 可能还没拿到变量（卡片/会话还在加载），先记一条空，
        // 1.5 秒后重试成功 —— 但指纹没变，恢复后不会再记，事后看文件好像「一直空」。
        // 把地点和 HUD 有无放进指纹：空 → 有 / 有 → 空 都能留下前后两条，才分得清。 
        + ':' + String((info && info.place) || '') + ':' + (info && info.hud ? '1' : '0')
      const debugKeyRef = useRef('')
      useEffect(() => {
        if (debugKeyRef.current === debugKey) return
        debugKeyRef.current = debugKey
        const list = media[String(turn)] || []
        void host.call('vn-debug', {
          turn,
          gameId,
          // textLen 留原文（诊断「200 多拍」时靠的就是这个数），storyLen 是剪完网页之后的。
          // 两个数差得多 = 这一层带着卡的正则换出来的网页块。
          textLen: String(props.text || '').length,
          storyLen: String(storyText || '').length,
          total,
          folded: Boolean(folded),
          mediaCount: list.length,
          mediaReady: list.filter(item => item && item.ready).length,
          cgPlan: cgPlan ? cgPlan.map(entry => entry.beat) : null,
          anchors: list.map(item => String((item && item.anchor) || '').slice(0, 24)),
          // ★ 修：这个字段以前记的是 `props.lines.length`，也就是**宿主官方标注**的句数
          // （设置里那个「对话头像」开着才有）。我们真正用的是 useScriptLines 拿到的
          // 那三档（配音插件 / 本插件自标 / 宿主官方），所以 40 条记录里它全是 0，
          // 而那些层明明写着 `annotation: voice`。想查「这层到底拿到几句标注」根本查不出。
          // 现在记的是真正排进立绘的那份句数，并把来源、为什么、问了几轮一起记下。
          voiceLines: lineCount,
          annotationSource: String((scriptInfo && scriptInfo.source) || ''),
          annotationInfo: String((scriptInfo && scriptInfo.info) || '').slice(0, 120),
          annotationTries: Number((scriptInfo && scriptInfo.tries) || 0),
          hostLines: Array.isArray(props.lines) ? props.lines.length : -1,
          head: String(storyText || '').slice(0, 60),
          // ★ 2.55.11：这一层的「画面依据」也记一笔。
          // 用户报「背景忽然回到默认、左右两栏消失」时，光看 storage 猜不出来 ——
          // 这三个字段能直接分开「变量没读到」/「读了但没匹配上」/「HUD 本来就没内容」。
          place: String((info && info.place) || ''),
          bg: String((info && info.bg) || '').slice(-28),
          bgHow: String((info && info.bgHow) || ''),
          carried: String((info && info.carried) || ''),
          hasHud: Boolean(info && info.hud),
          hudAny: Boolean(info && info.hud && info.hud.hasAny),
          // 0 = 本层变量；N = 这一层没有变量快照，面板上的数借的是第 N 层（2.55.21）。
          // 和 carried 并排看：两个都借同一层 = 这一层确实没变量，不是匹配错了。
          hudFrom: Number(info && info.hudFrom) || 0,
          outfitRows: Array.isArray(outfitRows) ? outfitRows.length : -1,
          // 谁被安排成哪一套。「界面写着外出、图却没换」这种报障，只看条数分不出是
          // 「这一层根本没行」还是「有行但取不到那一套的图」，把人名和套名一起记下来。
          outfits: Array.isArray(outfitRows)
            ? outfitRows.map(row => `${(row.person || '').trim()}=${row.outfit || ''}${row.miss ? '?' : ''}`).join('; ').slice(0, 160)
            : '',
          // 每个人的好感最后读的是哪一条。卡里同一个数抄两份、只更新其中一份时，
          // 「变量都 12 了左边还写着 10」这种报障看这一行就知道选中了哪份。
          hudAff: Array.isArray(info && info.hudAff) ? info.hudAff.slice(0, 16) : null,
          annotation,
        }).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:17378）：', __err) })
      }, [debugKey])
      const [cgDone, setCgDone] = useState({})
      const [cgKeep, setCgKeep] = useState({})
      // 同一拍有多张时，现在翻到第几张。只影响「看哪一张」，不影响「看没看过」——
      // 看没看过仍然是 cgDone，所以刷新、翻页都不会把已经看过的图再放一遍。
      const [cgPeek, setCgPeek] = useState(0)

      const keepCg = useCallback(async (item) => {
        if (!item || !item.url) return
        setCgKeep(prev => ({ ...prev, [item.id]: 'busy' }))
        try {
          // 图在宿主的附件里，插件读不到文件本体 —— 让浏览器取回来再分片传进库。
          // 这样「收进 CG 库」= 真的复制一份到 assets/library/<卡>/cg，
          // 以后正文改了、附件作废了，库里这张还在。
          const response = await fetch(item.url, { credentials: 'same-origin' })
          if (!response.ok) throw new Error('取图失败 ' + response.status)
          const blob = await response.blob()
          const ext = (blob.type || '').includes('jpeg') ? '.jpg' : (blob.type || '').includes('webp') ? '.webp' : '.png'
          const caption = String(item.caption || '').replace(/[\\/:*?"<>|]/g, '').slice(0, 20)
          const name = 't' + String(turn).padStart(3, '0') + (caption ? '_' + caption : '') + ext
          const file = new File([blob], name, { type: blob.type || 'image/png' })
          // 生图出来的剧情图是 CG，直接收进 cg/ 根目录（CG 不分档）
          const placed = await uploadFile({ file, scope: 'card', kind: 'cg', gameId })
          await host.call('library-cg-mark', {
            gameId, scope: 'card', rel: placed && placed.rel,
            turn, anchor: item.anchor, caption: item.caption,
          })
          setCgKeep(prev => ({ ...prev, [item.id]: 'done' }))
        } catch (error) {
          setCgKeep(prev => ({ ...prev, [item.id]: '' }))
          try { console.warn('[dsh-tavern-visual-novel] 收进 CG 库失败:', error && error.message) } catch {}
        }
      }, [gameId, turn])


      // 换楼层或重新生成：回到第一句。
      // 首次挂载不重置 —— 全屏「从上一次读到的那一拍继续」靠的就是它。
      const key = turn + ':' + (beats[0] ? beats[0].text : '')
      const keyRef = useRef(key)
      useEffect(() => {
        if (keyRef.current === key) return
        keyRef.current = key
        setIndex(0)
        setCgDone({})
        setHudPick('')
      }, [key])

      const at = Math.min(index, Math.max(0, total - 1))
      // 每翻一拍回传一次：阅读器靠它存进度（退出、刷新、下次打开都从这里续上）。
      // 页面里这一层也顺手记一笔 —— 下次点「⛶ 全屏」要接着这一句读，不是从第一句重来。
      useEffect(() => {
        if (!inReader) rememberSpot(gameId, turn, at)
        if (props.onBeat) props.onBeat(at, total)
      }, [at, total, gameId, turn, inReader])
      const beat = beats[at] || null
      const text = (beat && beat.text) || ''
      const speaker = beat && beat.kind === 'line' ? beat.speaker : ''
      const done = typed >= text.length

      // 这一拍要不要出 CG。放在 at/done 之后算，避免用到还没声明的值。
      // 同一拍可能有好几张（一轮出了 4 张，或者 anchor 都对不上、全落到这一层开头），
      // 这里把「这一拍还没看过的」全部取出来，再由 cgPeek 决定翻到第几张。
      const cgSame = cgPlan
        ? cgPlan.filter(entry => entry.beat === at && !cgDone[entry.item.id])
        : []
      const cgPeekAt = Math.min(cgPeek, Math.max(0, cgSame.length - 1))
      const cgNow = cgSame.length ? cgSame[cgPeekAt] : null

      const dismissCg = useCallback(() => {
        if (!cgNow) return
        const id = cgNow.item.id
        // 同一拍还有别的没看过：先收掉这一张，让它换下一张，不翻页。
        // 这种要先看完再前进，否则点一下就把后面几张吞掉了。
        const more = cgSame.length > 1
        setCgDone(prev => ({ ...prev, [id]: true }))
        setCgPeek(0)
        if (more) return
        if (at < total - 1) {
          setIndex(at + 1)
          setTyped(0)
        } else if (!done) {
          setTyped(text.length)
        }
      }, [cgNow, cgSame, at, total, done, text])

      // 连拍左右切换：只在「这一拍不止一张」时有用，绕圈翻，翻到哪张都不算看过。
      const cgStep = useCallback((delta) => {
        const size = cgSame.length
        if (size < 2) return
        setCgPeek(current => ((Math.min(current, size - 1) + delta) % size + size) % size)
      }, [cgSame.length])

      // 换拍就把「翻到第几张」收回第一张，否则上一拍翻到第 3 张，这一拍会直接从第 3 张开始
      // 换拍：① 「翻到第几张」收回第一张；② 把**这一拍**的「已经让过路」忘掉。
      //
      // ② 是用户实测报的：「点了一下图，再来回切页数，图就不出现了。」
      // 根因是 cgDone 按 item.id 记「看过」、只在换楼层时清 —— 于是同一层里翻回去，
      // 那一拍的图就永远被当成看过，再也不显示。图是这一拍的一部分，翻回来就该在。
      //
      // 只清这一拍的，不清整层：不然来回翻一次，所有图都会重新挡路。
      // 依赖里没有 cgPlan 是故意的 —— 它是每次渲染新建的数组，写进去等于每帧都跑。
      useEffect(() => {
        setCgPeek(0)
        const ids = (cgPlan || []).filter(entry => entry.beat === at).map(entry => entry.item.id)
        if (!ids.length) return
        setCgDone((prev) => {
          let hit = false
          const next = { ...prev }
          for (const id of ids) {
            if (next[id]) { delete next[id]; hit = true }
          }
          return hit ? next : prev
        })
      }, [at, turn])

      // 「点一下立刻显示整句」之后，打字机不能再把自己写回去。
      // 以前没这道闸：点了整句立刻出现，下一帧又被 interval 拉回 cursor（明显往回跳一下）。
      const typedDoneRef = useRef(false)
      useEffect(() => {
        typedDoneRef.current = false
        setTyped(0)
        if (!text) return undefined
        let cursor = 0
        const timer = setInterval(() => {
          if (typedDoneRef.current) { clearInterval(timer); return }
          cursor += 2
          if (cursor >= text.length) {
            setTyped(text.length)
            clearInterval(timer)
          } else {
            setTyped(cursor)
          }
        }, 24)
        return () => clearInterval(timer)
      }, [text, at])

      // 背景音乐：只有最新一层负责换曲，旧楼层不抢音乐。
      // 情绪取整层的主导情绪（不是当前这一句），地点来自这一层的变量 —— 见 useBgm。
      const bgmOn = useBgmPref()
      // 全屏阅读器开关会改变「谁是主导层」，那是个模块变量、不触发重渲染 ——
      // 订阅一下就靠这个 tick 重算一遍。
      const [bgmBumpTick, setBgmBumpTick] = useState(0)
      useEffect(() => watchBgmBump(() => setBgmBumpTick(n => n + 1)), [])
      // 这一层是不是负责换曲的那一层。旧楼层不抢音乐；但全屏阅读器里必须能听 ——
      // 那时页面里最新那层被面板挡住，由它当主导层（props.leader）。
      // 阅读器开着时，页面里那层主动让位，免得两边各挑一首互相打断。
      const bgmLeader = inReader || Boolean(props.leader) || (Number(turn) >= latest && !readerIsOpen())
      // 配音能不能出声。跟着 bgmLeader 一起只在最新那层问：
      // 状态是全页共用的，每层都问一遍只会重复打同一个接口。
      const voiceState = useVoiceStatus(gameId, bgmLeader)
      const voiceWarn = voiceWarnText(voiceState.mode)
      // 出不了声的三种情况合成一个判断：朗读、预热都拿它当早退条件。
      // 'unknown' 不算 —— 探测还没回来时按「能出声」走，让正常路径不受影响。
      const voiceBlocked = voiceState.mode === 'off' || voiceState.mode === 'blocked' || voiceState.mode === 'missing'
      // 模型给的计划。只有负责换曲的那一层去拉：旧楼层不播音乐，拉了也是白发请求。
      // `settleTick`（这一层的变量落地）作为第二触发点：结算一写完立刻重拉，
      // 不用等轮询的下一个 3 秒 —— 「返回后立刻生效」主要靠它。
      // 台词标注一到（lineCount 从 0 变正）也立刻再问一次配乐 / 换装：三个工具在同一批里交，
      // 标注先到/后到都可能，谁先到谁催另外两个，省掉多等一轮 3 秒轮询。
      const audioFeed = useAudioPlan(gameId, turn, bgmLeader && bgmOn, settleTick + (lineCount ? 1 : 0))
      const audioPlanRaw = audioFeed.plan
      // 定位到第几拍。beats 每次渲染都重算（vnBeats 不是 memo），但正文和标注没变时结果一样，
      // 用「正文指纹 + 台词条数」当依赖：不然每次重渲染都新建对象，下面的 effect 跟着重跑，
      // 会卡在反复 setState。台词标注回来时 beats 的切法会变，所以要跟着重算一次。
      const audioPlan = useMemo(
        () => locateAudioPlan(beats, audioPlanRaw),
        [audioPlanRaw, turn, textStamp(storyText), lineCount],
      )
      // 这一层谁穿哪套。**每一层都拉**（回看旧楼层也要穿对衣服），
      // 但只有最新那层重试 —— 旧楼层的计划早就落盘了，问一次就有结论。
      // 折叠的旧楼层只显示一行摘要、不画立绘，所以不去拉（一屏挂二十层就是二十次请求）。
      // 就地展开时 `folded` 变假，effect 重跑，那一次会补上。
      const outfitFeed = useOutfitPlan(gameId, turn, !folded, isLatestTurn, settleTick + (lineCount ? 1 : 0))
      const outfitPlanRaw = outfitFeed.plan
      const outfitRows = useMemo(
        () => locateOutfitPlan(beats, outfitPlanRaw),
        [outfitPlanRaw, turn, textStamp(storyText), lineCount],
      )
      /* 这一层收尾时「每个人」穿哪套（2.55.28）：给下一层等待期按人沿用。
       * `outfitRows` 已按拍排序，同一人有多条（带 at 的层内换装）时后面的覆盖前面的 = 收尾那套；
       * 后端把「上次穿的」并进来了（carried），所以这里就是这层的完整穿着表。 */
      const lookOutfits = useMemo(() => {
        const map = {}
        for (const row of outfitRows) {
          const rawWho = String((row && row.person) || '').trim()
          const outfit = String((row && row.outfit) || '').trim()
          if (!rawWho || !outfit) continue
          // 2.57.1：记到正式名下（别名表里「小明 → 王小明」）—— 下一层按人沿用时
          // 台上叫正式名，键写昵称会匹配不上；`figureSlotOf` 也要用正式名才查得到她的套。
          const who = canonicalName([], rawWho, aliasTable) || rawWho
          // 2.56.9：记成**具体哪一套**（按 occ 定，跟这一层看到的同一套），
          // 下一层等待期沿用才不会再被全局状态轮成另一套。
          const slot = figureSlotOf(figureMap, who)
          map[who] = resolveRowOutfit(outfit, row.occ, {
            variants: slot ? outfitVariantsOf(slot.slot) : outfitVariantsAll,
            last: outfitLast,
            byGroup: outfitByGroup,
            seed: String(turn || '') + '|' + who,
            keepLast: true,
          })
        }
        return map
      }, [outfitRows, figureMap, outfitVariantsAll, outfitLast, outfitByGroup, turn, aliasTable])
      /**
       * 一个人这一拍穿哪套。三层优先：
       *   ① 手动钉住（控制台里「这一局强制穿某套」）—— 人说了算
       *   ② 模型这一拍给她的整套
       *   ③ 原来那套（地点词命中 / 沿用这一局上一次），最后什么都没有就是默认套
       * **不读变量、也不加「跨场合按地点兜一下」的保险**：模型说错了就照错的穿，
       * 这样一眼能分出「它判断错了」还是「代码偷偷改了」。
       *
       * 2.55.22：②③ 之前多一条 —— 这一层还没自己的结论时，**先穿上一层收尾那一套**。
       * 判据：地点没落地（手上没信息），或者换装还在等、且刚等了几秒（计划通常马上就到）。
       * 少了这条，等待期会按空地点挑一套或直接掉回默认套，等计划回来再换 —— 露面闪两下。
       */
      /* 等待期沿用判据（2.55.28）：pending 期间一直沿用，不再「等 4 次就收手」。
       * 2.55.22 写的是 `pending && tries <= 4`（约 8 秒），前提是「计划通常马上就到」；
       * 但 2.55.19 自己实测过结算能慢到 3 分 42 秒、窗口已开到 100 次。本次真数据：
       * 第 7 层 00:19:52 起借到地点「列车」，换装计划 00:20:50 才落盘（63 秒），
       * 第 8 秒起 hold 就没了 —— 这层按地点认不出场合（词表没有「列车」）、整层套名也是空，
       * 于是整台掉回默认套，直到计划落盘。pending 本身有 100 次（约 5 分钟）的上限，
       * 计划拿到 / 明确没交 / 窗口用完都会变假，不会无限挂着上一套。
       * 背景 / 配乐的等待沿用同样改成整个 pending（它们一样是计划没到就先照上一层画）。 */
      const outfitHold = !settledHere || Boolean(outfitFeed.pending)
      /* 等待期沿用上一层收尾那套 —— 先归大类（见 outfitWishOf，2.55.27）：
       * 上一层收尾记的是按全员图谱挑出来的具体套名（如 `外出01`），
       * 直接发给只有 `外出` 图的人会让她掉回默认套。 */
      const heldOutfit = outfitHold && prevLook && prevLook.outfit ? outfitWishOf(prevLook.outfit) : ''
      /* 上一层收尾时「每个人」穿的那套（2.55.28）。2.55.27 只沿用了整层那一个套名
       * （outfitPick / outfitNow），可这张卡全程在列车上：按地点认不出场合 → 整层套名一直空，
       * 模型却是按人给的（小红=外出）→ 等待期根本没东西可沿用，照样掉回默认。
       * 上一层收尾表在 prevLook.outfits 里，等待期按人取回并先归大类。 */
      const heldOutfits = useMemo(
        () => (outfitHold && prevLook && prevLook.outfits && typeof prevLook.outfits === 'object'
          ? cleanLookOutfits(prevLook.outfits) : {}),
        [outfitHold, prevLook],
      )
      const outfitOf = useCallback((who) => {
        if (outfitForce) return outfitForce
        const found = figureSlotOf(figureMap, who)
        const ownVariants = found ? outfitVariantsOf(found.slot) : outfitVariantsAll
        // 先按「这个人」取上一层收尾那套（2.55.28）；名字认法跟模型行一致（简称/全名都算同一个人）
        // 2.56.9：上一层的值已经是具体套名了，这人真有这套就直接用；对不上才归大类重挑
        let heldFor = ''
        for (const [name, outfit] of Object.entries(heldOutfits)) {
          if (!sameWho(name, who)) continue
          const raw = String(outfit || '').trim()
          const list = ownVariants[outfitGroupOf(raw)] || []
          heldFor = raw && list.includes(raw) ? raw : outfitWishOf(raw)
          break
        }
        // 优先用**大类名**（outfitAuto）而不是已经挑好的 outfitNow：
        // 每个人有的套不一样，得按她自己的图再挑一次，不然会挑到她没有的那套。
        const rowHit = outfitRowPick(outfitRows, who, at, sameWho)
        const rid = rowHit ? String(rowHit.outfit || '') : ''
        const own = rid
          || heldFor
          || heldOutfit
          || outfitAuto
          || (isLatestTurn ? outfitWishOf(outfitLast) : '')
        if (!own) return ''
        return resolveRowOutfit(own, rid ? rowHit.occ : 0, {
          variants: ownVariants,
          last: outfitLast,
          byGroup: outfitByGroup,
          seed: String(turn || '') + '|' + String(who || ''),
          // 同上（2.55.31）：同一次外出里，旧楼层和最新楼层必须按同一档「沿用」算，
          // 不能因为上面又挂了一层就把旧楼层轮成另一套。
          keepLast: true,
        })
      }, [outfitForce, outfitRows, at, heldOutfits, heldOutfit, outfitAuto, outfitLast, outfitByGroup, isLatestTurn,
        figureMap, outfitVariantsAll, turn, sameWho])
      /* 整台兜底那套（「没在 names 里、但要画脸」用）。等待期跟着一起沿用上一层。
       * 同样归大类再下发：兜底值会被原样送进 pluginFigureHit，套名太具体就会有人取不到图。 */
      const outfitFallback = outfitForce
        || heldOutfit
        || (outfitPick ? outfitWishOf(outfitPick) : '')
        || (isLatestTurn ? outfitWishOf(outfitLast) : '')
      const bgmNow = useBgm({
        gameId,
        active: bgmLeader && bgmOn,
        mood: layerMoodOf(beats),
        place: (info && info.place) || '',
        scene: (info && info.scene) || '',
        region: (info && info.region) || '',
        clock: (info && info.clock) || '',
        // 「这一层什么气氛」从正文里认情绪。必须用剪干净的正文 ——
        // 把七千字 CSS 喂进去，认出来的「气氛」全是网页里的颜色词。
        text: String(storyText || ''),
        plan: audioPlan,
        beat: at,
        bump: bgmBumpTick,
        // 还在等自己的结论时先别换曲（见 useBgm 里 ⓪ 那道早退）
        hold: !settledHere || Boolean(audioFeed.pending),
      })

      // 这一拍该铺哪张背景。
      // 计划里有换场点就听它的（层首选那条 at 为空的行，被 locateAudioPlan 落在第 0 拍），
      // 没有就照旧用变量挑出来的那张 —— 老行为一点不改。
      const sceneNow = sceneRowAt(audioPlan, at)
      /* 背景的沿用判据跟换装同一条（见 settledHere / outfitHold 上面那段）。
       * 优先级：本层换场点 > 上一层收尾那张 > 本层按地点挑的那张 > 兜底。
       * 为什么「上一层」排在本层前面：等待期本层那张是拿空地点兜出来的默认图和
       * 半截地点算的图，先铺上去、等计划回来再换，就是「抖那一下」。 */
      const bgHold = !settledHere || Boolean(audioFeed.pending)
      const sceneBgRel = (sceneNow && sceneNow.bg) || ''
      const heldBgRel = bgHold && prevLook ? String(prevLook.bg || '') : ''
      const ownBgRel = settledHere && info ? String(info.bg || '') : ''
      // 换场那条自己没挑到图（库里没这个地方）：宁可留着上一张，也不要黑一下再回来
      const bgRelNow = sceneBgRel || heldBgRel || ownBgRel || (info ? String(info.bg || '') : '')
      const bgNowUrl = bgRelNow ? assetUrlOf(bgRelNow) : ''
      /* 把「这一层收尾时是什么样」记下来，给下一层在等待期接着用。
       * 背景取**整层最后一条换场**、不是当前这一拍：下一层要接的是这一层的结局。
       * 折叠层也照记 —— 它自己不画背景，但下一层还得接得上。 */
      useEffect(() => {
        if (!gameId || !turn) return
        const tail = planLastRow(audioPlan && audioPlan.scene)
        const tailBg = (tail && tail.bg) || ''
        const bgRel = tailBg
          || (settledHere && info ? String(info.bg || '') : '')
          || heldBgRel
          || (info ? String(info.bg || '') : '')
        const outfit = outfitPick || outfitNow || ''
        if (!bgRel && !outfit && !Object.keys(lookOutfits).length) return
        rememberLook(gameId, turn, { bg: bgRel, outfit, outfits: lookOutfits })
      }, [gameId, turn, audioPlan, settledHere, info, heldBgRel, outfitPick, outfitNow, lookOutfits])
      // 地点条跟着换场走。天气只有变量里那一份，换场后照样挂着 —— 它本来就是整层口径
      const placeNow = sceneNow && (sceneNow.place || sceneNow.moment)
        ? [sceneNow.place, sceneNow.moment, (info && info.weather) || ''].filter(Boolean).join(' · ')
        : place
      // 天气只能从变量那份拿；没用变量 / 还没读到变量时 info 是 null。
      // 之前直接写 info.weather，只要「有背景图但没读到变量」这一帧就会整块舞台抛异常
      // （切场那一拍最常撞上），所以统一先落成一个空串。
      const weatherNow = (info && info.weather) || ''

      // 计划里的音效：走到那一拍就响一次。
      // 按「层 + 拍 + 文件」去重：来回翻页不会重复响，回到同一拍也不重播。
      const sfxDoneRef = useRef(null)
      if (!sfxDoneRef.current) sfxDoneRef.current = new Set()
      useEffect(() => {
        const list = audioPlan && audioPlan.sfx
        if (!bgmOn || !bgmLeader || !Array.isArray(list) || !list.length) return
        const api = uiNow()
        for (const row of list) {
          if (row.beat !== at || !row.file) continue
          const id = turn + ':' + at + ':' + row.file
          if (sfxDoneRef.current.has(id)) continue
          sfxDoneRef.current.add(id)
          const url = api && typeof api.assetUrl === 'function' ? api.assetUrl(row.file) : ''
          if (url) Sfx.play(url, { volume: volumeOf('sfx') })
        }
      }, [at, audioPlan, bgmOn, bgmLeader])
      // ♪ 按钮的悬停说明：现在放的是哪首、凭什么挑中、曲库里有几首
      const bgmTip = (function () {
        if (!bgmOn) return '背景音乐已关。点一下打开：按「这一层在哪 + 主导情绪」挑曲（整页共用一个开关）'
        if (!bgmLeader) return '整页共用一个 BGM 开关，放哪首由最新那一层决定。点一下关掉'
        const now = bgmNow
        if (!now) return '背景音乐：正在挑曲…'
        if (!now.file) return '背景音乐：曲库里没有能对上的曲子。去 视觉小说 → 素材 → BGM，把音频拖进来'
        const bits = [now.title || now.file]
        if (now.groupLabel || now.group) bits.push('情绪 ' + (now.groupLabel || now.group))
        if (now.place) bits.push('地点 ' + now.place)
        if (now.how && now.how !== 'none') bits.push('凭什么：' + now.how)
        if (now.total) bits.push('曲库 ' + now.total + ' 首')
        // 这一首是模型按正文判的、人手指定的还是本地算的，看这一句就够了
        bits.push(audioPlan && audioPlan.has
          ? (audioPlan.source === 'manual' ? '手动指定' : '模型配乐')
          : '按地点情绪自动挑')
        if (audioPlan && audioPlan.has && audioPlan.sfx && audioPlan.sfx.length) bits.push('本层音效 ' + audioPlan.sfx.length + ' 处')
        return '背景音乐：' + bits.join(' · ') + '。点一下关掉'
      })()

      // 朗读：翻到哪一句就读哪一句。台词用这个角色自己的声音，旁白用「旁白声音」（没设就不念）。
      // 声音由 Tavern 按「角色素材」里的映射挑，插件只管把 speaker 交上去。
      // 楼层级开关：新楼层出来时旧楼层自动关掉；「自动配音」开着的话，最新那一层自己开。
      const [read, setRead] = useState(() => autoReadPref())
      const [readTip, setReadTip] = useState('')
      const [auto, setAuto] = useState(false)
      const autoRef = useRef(auto)
      useEffect(() => { autoRef.current = auto }, [auto])
      // 玩家手动点过这一层的朗读：那就听他的，不再受「是不是最新一层」限制
      const manualRef = useRef(false)

      // 这一层在仲裁表里的身份
      const readerRef = useRef('')
      if (!readerRef.current) readerRef.current = newReaderId()

      // 登记「这一层在页面上」，顺带重算最新层号（旧层折叠靠它）。
      // 阅读器里那一层不登记 —— 它画的是老楼层，不该把「最新」拉回去。
      useEffect(() => {
        if (inReader) return undefined
        mountTurn(gameId, turn)
        return () => unmountTurn(gameId, turn)
      }, [gameId, turn, inReader])

      // 只有持有话筒的那一层能念；被别人接管时自己关掉
      useEffect(() => {
        const id = readerRef.current
        if (!read) { releaseMic(id); return undefined }
        // 打开旧对话时所有楼层会一起挂载，自动配音不能让它们排队开口。
        // 只让最新那一层自己开，更旧的一律关掉；手动点的除外。
        // 全屏阅读器里那一层算「在看的这一层」，不按新旧压掉。
        if (!manualRef.current && !inReader && Number(turn) < latest) {
          setRead(false)
          return undefined
        }
        claimMic(id, turn, () => {
          setRead(false)
          setAuto(false)
          stopVnSpeech()
          const voice = uiNow()
          if (voice && typeof voice.stopSpeech === 'function') voice.stopSpeech()
        })
        return () => releaseMic(id)
      }, [read, turn])

      // 整轮先合成好：听比生成慢，第一句之后都是秒开
      const warmedRef = useRef(new Set())
      const [warm, setWarm] = useState(null)
      // 「旁白念不念」的开关只有配音插件有（设置 → 酒馆配音 → 连旁白一起念）。
      // 这里**不读它、也不保存它**：2026-11-20 明确 —— 视觉小说只有「台词音量」，
      // 没有任何念白开关，它本来就不该替配音插件判断这件事。
      // 旁白照样按 `narration: true` 发过去，配音插件回「跳过」我们就当这句没声音，
      // 既不出声、也不再兜底（见 speakBeat）。判断只有一处，就是拥有开关的那一方。
      // 这一轮预热任务的键。发请求和轮询进度分开两条命：轮询只看它，不受启动 effect 重跑影响
      const [warmKey, setWarmKey] = useState('')
      // 台词标注没回来之前先别急着预热：那时 emotion 全是 neutral，
      // 标注一到情绪变了、缓存键也变了，同一句要再合成一遍，白白多烧一倍显卡时间。
      const [warmTick, setWarmTick] = useState(0)
      const warmWaitRef = useRef(null)
      useEffect(() => () => { if (warmWaitRef.current) { clearTimeout(warmWaitRef.current); warmWaitRef.current = null } }, [])

      // 等标注的秒数：只是让人看见「在等」，不参与任何逻辑。
      const [waitTick, setWaitTick] = useState(0)
      const waitingAnnotation = Boolean(read && !props.streaming && total && !annotationReady && !warmTick)
      useEffect(() => {
        if (!waitingAnnotation) return undefined
        const timer = setInterval(() => setWaitTick((n) => n + 1), 1000)
        return () => clearInterval(timer)
      }, [waitingAnnotation])

      // ---------- 台词标注状态（工具条上那一格）----------
      // 为什么要有：正文出来之后，后台会同时发「换装 / 配乐 / 配音 / 台词标注」四个请求。
      // 前三个在各自的页面里能看见结果（人物页的服装表、配乐页的曲目、配音的状态页），
      // 只有台词标注以前一点反馈都没有 —— 而它恰恰是最要紧的那个：它决定谁在说话、
      // 什么情绪、按什么性别给颜色、立绘上不上台。拿不到就退成「按行猜」，
      // 表现就是「她明明说了话却没上台」「名字没有颜色」。
      // 所以这一格和「语音 x/x」「配图 x/x」并排，永远是三种之一：还在等 / 拿到了 / 只能猜。
      //
      // 两个容易搞错的地方：
      // ① 整层全是旁白、一句台词都没有的楼层不该显示这一格 —— 那层本来就没东西要标，
      //    显示了就永远是「标注中…」（拿不到和没有东西可拿，句数都是 0，界面分不开）。
      //    判据用「这一层拆出了几句台词」，而不是「有没有句子」。
      // ② 等待窗口用完（脚本那边 ~108 秒）之后要认账，不能继续装作还在等。
      const beatLineCount = beats.filter((item) => item && item.kind === 'line').length
      const annotationPending = Boolean(
        !props.streaming && total && !lineCount && !scriptInfo.done && beatLineCount > 0,
      )
      // 标注会晚到（实测 20~25 秒，慢的到过 71 秒），这段等待里 beatResult 只能先猜，
      // 所以 `annotation === 'guess'` 在等待期也成立 —— 先判「还在等」，别把等待说成失败。
      const annotationTone = annotationPending
        ? ''
        : (annotation === 'guess' ? ' is-warn' : ' is-done')
      const annotationText = annotationPending
        ? ('标注中' + (waitingAnnotation && waitTick ? ' · ' + waitTick + ' 秒' : '…'))
        : (annotation === 'guess'
          ? '标注没取到（按每行内容判断）'
          : '标注 ' + lineCount + ' 句')
      const annotationTip = annotationPending
        ? '正在等这一层的台词标注（谁说的、什么情绪）。正文写完后会单独问模型一次，'
          + '一般 20~25 秒回来，慢的时候要 70 多秒。等不到也不影响出图，只是这一层的立绘先用默认的。'
          + (Number((scriptInfo && scriptInfo.tries) || 0) ? '\n已经问过 ' + scriptInfo.tries + ' 轮。' : '')
        : (annotation === 'guess'
          ? '这一层没拿到台词标注，只能按每行内容自己判断：谁在说话可能认错，性别判不出就没有名字颜色，\n'
            + '立绘也可能「明明在场却不上台」。点一下打开配音控制台看它那一半取到了没有。'
          : '这一层的台词标注到了：' + lineCount + ' 句，来源是'
            + (scriptInfo.source === 'voice' ? '配音插件' : scriptInfo.source === 'self' ? '本插件自标' : '宿主官方标注（对话头像）')
            + '。\n说话人、情绪、性别都按这份排的。'
            + (Number((scriptInfo && scriptInfo.tries) || 0) > 1 ? '\n等了 ' + scriptInfo.tries + ' 轮才拿到。' : ''))

      // ---------- 换装 / 配乐：那个请求回来没有 ----------
      // 和台词标注同一批结算工具（`vn_outfit_submit` / 音乐意图），所以它们的「回来了没有」
      // 应该和标注并排显示 —— 以前这两样只有翻到各自页面才知道，正文这一层看不出来。
      //
      // ⚠ 为什么「没交」不能一律当失败：模型这一层判断不用换衣服 / 不用换曲时，
      // 它本来就可以不交（或者交 `keep`）。所以这里区分的是三种话：
      //   等…   还在等结算（真的可能还没到）
      //   N 条 / ✓  到了
      //   没交  等完窗口还是没有计划 —— 多数是判断不需要，少数才是真失败
      // 只有旧楼层不显示：它们的计划早就定死了，回看时看衣服本身就行。
      const outfitChip = (function () {
        if (folded || !isLatestTurn) return null
        const plan = outfitFeed.plan
        if (plan && plan.on === false) {
          return {
            tone: '',
            text: '换装关',
            tip: '这一局没开「按正文换装」（控制台 → 人物 → 「按正文换装」）。\n'
              + '关着的时候模型那边一个字都收不到，所以台上永远穿默认那套 —— 不是它判断错了。',
          }
        }
        // 2.56.7：outfitRows 里混着「沿用上次」（carried: true）的人 —— 那是**整局攒下来的**
        // 旧人。实测第 22 层还挂着 达莉亚 / 王小明 / 小芳 / 小红（正文里早没她们了），
        // 这一格却写「换装 5 条」，看着跟正文完全对不上。
        // 「本层换装」只数模型这一层真交的；沿用另说清楚，不混进数字里。
        const fresh = outfitRows.filter((row) => row && row.carried !== true)
        const kept = outfitRows.filter((row) => row && row.carried === true)
        const labelOf = (list) => list.map((row) => String(row.person || '') + '=' + String(row.outfit || '')).join('、')
        if (fresh.length) {
          return {
            tone: ' is-done',
            text: '换装 ' + fresh.length + ' 条',
            tip: '这一层模型交的换装：' + labelOf(fresh) + '。\n'
              + (kept.length ? '另沿用上次 ' + kept.length + ' 人：' + labelOf(kept) + '（不是这一层交的）。\n' : '')
              + (Number(outfitFeed.tries) > 1 ? '等了 ' + outfitFeed.tries + ' 轮才拿到。' : '第一次问就拿到了。'),
          }
        }
        if (kept.length) {
          return {
            tone: '',
            text: '换装沿用 ' + kept.length + ' 人',
            tip: '这一层模型没交新的换装（或只交了 keep），台上的人照上一次的穿着：' + labelOf(kept) + '。\n'
              + '沿用的是整局累积的最后一套，里面可能有早就离场的人 —— 那是历史记录，不会套到别人身上。',
          }
        }
        if (plan && plan.source === 'model-empty') {
          return {
            tone: ' is-warn',
            text: '换装没合格',
            tip: '模型交了 vn_outfit_submit，但没有一条合格（人和套名都得填）。\n诊断：' + String(plan.diag || ''),
          }
        }
        if (outfitFeed.pending) {
          return {
            tone: '',
            text: '换装等…',
            tip: '还在等这一层的换装计划（和台词标注、配乐同一批结算）。\n'
              + '实测正常 20~30 秒，遇到结算重试会到几分钟。等到了衣服会自动换过来，不用刷新。'
              + '\n（不用一直盯着：窗口最多约 5 分钟，等不到会给结论。）',
          }
        }
        return {
          tone: '',
          text: '换装没交',
          tip: '等待结束，这一层没有换装计划。\n'
            + '最常见的原因是模型判断这一层不用换衣服（它有权不交）；\n'
            + '如果它明明该换却没换，看控制台 → 人物 → 换装那一段里的「模型收到的清单原文」。',
        }
      })()
      const bgmChip = (function () {
        if (folded || !isLatestTurn) return null
        // 音乐被关掉时不显示：那时候没配乐是用户自己的选择，不是请求丢了
        if (!(bgmLeader && bgmOn)) return null
        const plan = audioFeed.plan
        if (plan && plan.has) {
          // 2.56.7：后端 audio-plan 回的是 `bgm`（主曲 + 本层转折，每条都是挑好曲的行），
          // **从来没有 changes 这个字段**。这里原来读 plan.changes 永远是空数组 →
          // 每层都显示「配乐 0 段」，配乐明明回来了、曲也挑到了却像没返回（用户说的「不同步」）。
          const rows = Array.isArray(plan.bgm) ? plan.bgm : []
          const songs = rows.length
          const names = rows.map((row) => String((row && row.title) || '').trim() || '没挑到曲')
          const missing = rows.filter((row) => !row || !row.file).length
          if (!songs) {
            return {
              tone: ' is-warn',
              text: '配乐 0 段',
              tip: '这一层的配乐计划到了，但一段曲子都没有排出来（模型没给 bgm）。\n诊断：' + String(plan.diag || ''),
            }
          }
          const manual = plan.source === 'manual'
          return {
            tone: ' is-done',
            text: '配乐 ' + songs + ' 段',
            tip: (manual
              ? '这一层是手动指定的：' + names.join(' → ') + '。\n在「配乐」页可以取消指定，回到模型计划 / 自动挑。'
              : '这一层的配乐计划到了：' + songs + ' 段（主曲 1 + 层内转折 ' + (songs - 1) + '）。\n'
                + '曲目：' + names.join(' → ')
                + (missing ? '\n其中 ' + missing + ' 段没在素材库里挑到曲子（看配乐页的曲库与文件名规则）。' : '')
                + '\n' + (Number(audioFeed.tries) > 1 ? '等了 ' + audioFeed.tries + ' 轮才拿到。' : '第一次问就拿到了。')),
          }
        }
        if (audioFeed.pending) {
          return {
            tone: '',
            text: '配乐等…',
            tip: '还在等这一层的配乐计划（和换装、台词标注同一批结算）。\n等到了会自动响，不用刷新。'
              + '\n（窗口最多约 5 分钟，等不到会给结论。）',
          }
        }
        return {
          tone: '',
          text: '配乐沿用',
          tip: '等待结束，这一层没有新的配乐计划 —— 继续放上一首，不是丢了。\n'
            + '模型判断这一层不用换曲时会这样；真想让每层都换，去「配乐」页看提示词里要求它每层都给一条。',
        }
      })()
      useEffect(() => {
        if (!gameId || !total) return undefined
        if (props.streaming) return undefined
        if (!host || typeof host.call !== 'function') return undefined
        // 没开朗读就别占显卡：合成出来也没人听
        if (!read) return undefined
        // 标注和名字池都到位之前，一句都不合成 —— 这是「不重复生成」的唯一前提。
        if (!annotationReady && !warmTick) {
          if (!warmWaitRef.current) {
            warmWaitRef.current = setTimeout(() => {
              warmWaitRef.current = null
              setWarmTick(1)
            }, 40000)
          }
          return undefined
        }
        const head = beats[0] ? String(beats[0].text || '').slice(0, 48) : ''
        // 键里带上这一轮 beat 的签名。台词标注晚到时 beat 会整轮重算——说话人、情绪、
        // 连断句都可能变（兜底按行猜，标注按它自己的分段）。签名一变就换新键重开一批预热，
        // 保证最后预热的那批就是朗读时真正要念的，不会出现「预热过的句子朗读还要再合成」。
        // 开关关着就整段跳过：预热是纯 GPU 开销，跟界面抢显卡
        let prewarmOn = false
        try { prewarmOn = localStorage.getItem(PREWARM_KEY) === '1' } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:17997）：', __err) }
        if (!prewarmOn) return undefined
        // 配音根本出不了声时也别预热：那是最容易被忘掉的一条 —— 界面上一片安静，
        // 后台还在整层整层地合成，白占显卡。
        if (voiceBlocked) return undefined
        let sig = 0
        for (const item of beats) {
          const row = item.kind + ':' + (item.voiceName || item.speaker || '') + ':' + (item.emotion || '') + ':' + String(item.text || '').length
          for (let i = 0; i < row.length; i += 1) sig = ((sig << 5) - sig + row.charCodeAt(i)) | 0
        }
        const nextKey = gameId + '|' + turn + '|' + head + '|' + (sig >>> 0).toString(36)
        // 同一个签名只发一次。这个 effect 会因为标注晚到、名字池变化而重跑，靠这行避免重复请求
        if (warmedRef.current.has(nextKey)) return undefined
        // 整层原样发过去，旁白也发（`narration: true`）。要不要念是配音插件的事：
        // 它的「连旁白一起念」关着就自己跳过，回一个 skipped，我们照样安静。
        const lines = beats
          .map((item) => item.kind === 'line'
            ? { speaker: item.speaker || item.voiceName || '', text: vnSpeechText(item), emotion: item.emotion || 'neutral', narration: false }
            : { speaker: '', text: vnSpeechText(item), emotion: 'neutral', narration: true })
          .filter((item) => item.text)
        if (!lines.length) return undefined
        warmedRef.current.add(nextKey)
        setWarmKey(nextKey)
        // 预热交给配音插件 —— 语音缓存只有一个写入口，才可能出现「预热过的句子朗读直接命中」。
        // 以前这里是 host.call('prewarm')，那是**我们自己后端**在用宿主合成器预热：宿主算一套键、
        // 配音插件算另一套键，同一句话存两份，谁也命中不了谁（11-20「16/16 了文件还在涨」）。
        // 配音插件没装 / 老版本没有这个接口 → 才退回我们自己那条（纯宿主朗读的用户还有预热）。
        const api = uiNow()
        const ownWarm = () => host.call('prewarm', { gameId, key: nextKey, lines }).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:18025）：', __err) })
        if (!api || typeof api.callHost !== 'function') { ownWarm(); return undefined }
        Promise.resolve(api.callHost('dsh-tavern-voice/warm', { gameId, key: nextKey, lines }))
          .then((res) => {
            // ok:false = 配音插件明确拒绝（停用 / 没局号）。这种情况**不要再退回宿主**，
            // 那只会白烧显卡；界面上会显示 aborted 的原因。
            if (res && res.ok === false) return
            if (!res || !Number.isFinite(Number(res.total))) throw new Error('配音插件没接手预热')
          })
          .catch(() => { ownWarm() })
        return undefined
      }, [gameId, turn, total, props.streaming, read, warmTick, Array.isArray(props.lines) ? props.lines.length : 0, voicePool.length, voiceState.mode])

      // 轮询单独一条命。以前它挂在启动那个 effect 的 .then 里，
      // 标注晚到或名字池变化让那个 effect 重跑时 cleanup 会清掉 interval，
      // 重进又被 warmedRef 拦住——进度条就永远冻在最后一次读到的数字上，
      // 其实宿主早合成完了。
      useEffect(() => {
        if (!warmKey) return undefined
        if (!host || typeof host.call !== 'function') return undefined
        let live = true
        let timer = null
        // 先问配音插件（正常情况就是它在跑），它说不知道才问我们自己那条后备路线。
        const askProgress = async () => {
          const api = uiNow()
          if (api && typeof api.callHost === 'function') {
            const info = await Promise.resolve(api.callHost('dsh-tavern-voice/warm-progress', { key: warmKey })).catch(() => null)
            if (info && info.known) return info
          }
          return host.call('prewarm-progress', { key: warmKey }).catch(() => null)
        }
        const tick = () => {
          askProgress()
            .then((info) => {
              if (!live || !info || !info.known) return
              const running = Boolean(info.running)
              setWarm({
                done: Number(info.done) || 0,
                at: Number(info.at) || Number(info.done) || 0,
                total: Number(info.total) || 0,
                running,
                finished: !running,
                aborted: String(info.aborted || ''),
                hits: Number(info.hits) || 0,
                slow: Number(info.slow) || 0,
                msSum: Number(info.msSum) || 0,
              })
              // 合成完了就挂着不走，等你自己看到 ✓ 再翻页
              if (!running && timer) { clearInterval(timer); timer = null }
            })
            .catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:18075）：', __err) })
        }
        tick()
        timer = setInterval(tick, 900)
        return () => {
          live = false
          if (timer) clearInterval(timer)
        }
      }, [warmKey])

      useEffect(() => {
        const voice = uiNow()
        const body = vnSpeechText(beat)
        // 标注没定稿就先别出声：这时候念出来用的是兜底猜的说话人和 neutral 情绪，等标注回来
        // 声音就变了——那一句等于白念，还要再合成一遍。这段时间连自动翻页也要停住，
        // 否则会一路静音翻到最后一页。
        if (!annotationReady && !warmTick) return undefined
        // 自动播放的兜底节拍：这一句没声音可放（旁白静音、人物没配声音、朗读关着）也要能往下走，
        // 否则自动播放会卡死在这一页。按字数给时间，20 字左右正好约 5 秒。
        const fallback = Math.min(10000, Math.max(3000, 2000 + String(body || '').length * 120))
        // 这台机器现在根本出不了声（没装配音插件 / 这一局关了 / 总开关关着）就别发请求了：
        // 发过去也是等它失败。原因已经挂在正文上那条提示里，这里静默跳过。
        // 旁白照样发（`narration: true`），由配音插件决定念不念 —— 那边回 skipped 就当没声音。
        const canSpeak = Boolean(read && !voiceBlocked && voice && body)
        if (!canSpeak) {
          if (!autoRef.current || !body || at >= total - 1) return undefined
          let alive = true
          const idle = setTimeout(() => { if (alive) setIndex(at + 1) }, fallback)
          return () => {
            alive = false
            clearTimeout(idle)
          }
        }
        let live = true
        // turn 一起带上：配音插件遇到「这一层新出场的人」时会先等一轮结算再定性别，
        // 不带这个号它只能当第 0 层处理。宿主那条路会忽略多余字段。
        const payload = beat.kind === 'line'
          ? { gameId, turn, speaker: beat.speaker || beat.voiceName || '', text: body, emotion: beat.emotion || 'neutral' }
          : { gameId, turn, text: body, narration: true }
        // 翻页后留半秒，让人先看清字再出声；自动播放时不加这段，免得每句都多等
        const wait = autoRef.current ? 160 : VN_SPEAK_DELAY_MS
        const timer = setTimeout(() => {
          // speakBeat 而不是 voice.speak：音频自己播，才管得住「台词」音量
          Promise.resolve(speakBeat(payload, voice)).then((heard) => {
            if (!live) return
            if (!heard) {
              if (beat.kind === 'line') setReadTip('这句没读出来：去 设置 → 酒馆配音 确认已开启、渠道选好、这个人物配了声音')
              // 没有声音也要能自动往下走，不然自动播放就卡在这一句
              if (autoRef.current && at < total - 1) setTimeout(() => { if (live) setIndex(at + 1) }, fallback)
              return
            }
            setReadTip('')
            // 自动播放：这一句念完了就翻下一句。
            // 这里直接 setIndex，不走 advance——advance 是这次渲染的闭包，里面 done 还是 false，
            // 等音频念完早就重新渲染过了，调它只会把字补全而不翻页。
            if (autoRef.current && at < total - 1) setTimeout(() => { if (live) setIndex(at + 1) }, 320)
          }).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:18131）：', __err) })
        }, wait)
        return () => {
          live = false
          clearTimeout(timer)
        }
      }, [read, at, key, gameId, auto, annotationReady, warmTick, voiceState.mode])

      // 关掉朗读就闭嘴。单独一条 effect，不塞进上面那个的 cleanup：
      // 上面那个依赖一大串，标注一回来就会重跑，顺手停音频会把正在念的句子掐断。
      useEffect(() => {
        if (read) return undefined
        stopVnSpeech()
        return undefined
      }, [read])

      // 离开这一楼就闭嘴。注意只有自己正持有话筒时才去停音频 ——
      // 否则旧楼层被回收（虚拟滚动）时会把新楼层的朗读一起掐掉。
      useEffect(() => () => {
        if (!dropMic(readerRef.current)) return
        stopVnSpeech()
        const voice = uiNow()
        if (voice && typeof voice.stopSpeech === 'function') voice.stopSpeech()
      }, [gameId])

      // 全屏阅读器要用方向键翻句，但 index 是这一层的 state ——
      // 所以把「前进 / 后退」挂到一个 ref 上，由阅读器调。每次渲染都刷新，
      // 保证阅读器拿到的是带最新 done / at 的那一版闭包。
      //
      // 注意：这段必须放在「折叠就早退」之前。以前它排在两个 return 后面，
      // 折叠时这段 effect 没人调、展开时又调了 —— hooks 数量一变，React 直接抛
      // #310（Rendered more hooks than during the previous render），整个插件白屏。
      const advance = () => {
        if (!done) { typedDoneRef.current = true; setTyped(text.length); return }
        if (at < total - 1) setIndex(at + 1)
        // 全屏阅读器：读完最后一拍再点前进 = 交给它翻到下一层
        else if (props.onEnd) props.onEnd()
      }
      const back = () => {
        if (at <= 0) return
        setIndex(at - 1)
        setTyped(0)
      }
      useEffect(() => {
        const target = props.navRef
        if (!target) return undefined
        target.current = { next: advance, back }
        return () => { target.current = null }
      })

      // 页码直接输入跳转（2026-11-24 用户要求：测试时定位某一拍，一次次点「›」太耗时）。
      // 点数字进编辑态，回车跳过去，Esc 或点别处放弃。
      // 用一个 ref 存编辑中的值：input 卸载时会补一次 blur，只靠 state 会重复提交。
      const [jumpText, setJumpText] = useState(null)
      const jumpRef = useRef(null)
      const jumpCancelRef = useRef(false)
      const openJump = () => {
        jumpCancelRef.current = false
        jumpRef.current = String(at + 1)
        setJumpText(String(at + 1))
      }
      const commitJump = () => {
        const raw = jumpRef.current
        jumpRef.current = null
        setJumpText(null)
        if (raw === null || jumpCancelRef.current) { jumpCancelRef.current = false; return }
        const wanted = Math.round(Number(raw))
        if (!Number.isFinite(wanted) || wanted < 1) return
        // 超界夹到首尾：输 999 就到最后一句，输 0 就回第一句，别让人对着一个无效数字没反应
        const next = Math.min(total - 1, Math.max(0, wanted - 1))
        if (next !== at) setIndex(next)
      }
      const cancelJump = () => {
        jumpCancelRef.current = true
        jumpRef.current = null
        setJumpText(null)
      }

      // 拆不出句子（比如还在流式输出、或者这一轮只有空行）：先照旧把原文摊开
      if (!total) {
        // 折叠层即使拆不出句子，也不该再画一块舞台 —— 一条摘要行就够
        if (folded) {
          return h('div', { className: 'dsh-breeze-turn', 'data-dsh-vn-turn': String(turn) }, h(FoldedTurn, {
            turn,
            place: placeNow || place,
            total: 0,
            head: String(storyText || ''),
            speaker: '',
            onOpen: () => setInline(true),
            // 「全文」= 展开 + 直接把全文那一块打开。两件事一起做，省掉一次白闪
            onFullText: () => { setShowFull(true); setInline(true) },
            onFull: (el) => openReader(gameId, turn, 0, el),
          }))
        }
        return h('div', { className: 'dsh-breeze-turn', 'data-dsh-vn-turn': String(turn) },
          bgNowUrl
            ? h('div', { className: 'dsh-breeze-turn-scene' },
                h(BgLayers, { url: bgNowUrl }),
                h(WeatherFx, { weather: weatherNow }),
                placeNow ? h('div', { className: 'dsh-breeze-turn-place' }, placeNow) : null,
              )
            : (place ? h('div', { className: 'dsh-breeze-turn-place is-inline' }, place) : null),
          h('div', { className: 'dsh-breeze-turn-body' }, props.children),
          // 这一层拆不出句子（正文不是纯文本 / 还在流式）。舞台没有，图却已经在库里了 ——
          // 不挂出来就等于「该有插图的那一页一张都没有」，所以贴在正文下面。
          (media[String(turn)] || []).length
            ? h('div', { className: 'dsh-vn-inline-cg-list' },
                (media[String(turn)] || []).map(item => h(VnInlineCg, { key: item.id, item })))
            : null,
        )
      }

      // 场上的人：只看最近几句露过面的（变量里的「在场」是整轮口径，这里不用）。
      //
      // ⚠️ 这里的「名字池」**不能只用立绘文件名**（2026-11-24 第 20 层第 25~27 拍）。
      // 只用立绘文件名的话，池里只有「画过图的那几个人」；正文写「维尔玛·凯恩坐在桌后」时
      // 维尔玛不在池里 → 逐句匹配（`body.indexOf(name)`）永远落空 → 台上还是上一段走廊的小艾，
      // 要等到她**开口**那一拍（有台词 speaker）才被拉上台。现场就是「明明在场却不出立绘，
      // 后面才出」。用 `voicePool`（立绘 ∪ 变量里有性别的人 ∪ 卡里登记的人）才对：
      // 认得出名字就上台，没专属立绘的人仍有「临时立绘」（路人库按名字哈希取一张，稳定不换脸）。
      const figurePool = collapseAliases(Object.keys(figureMap || {}), aliasTable)
      const pool = voicePool.length ? voicePool : figurePool
      const playerName = canonicalName(pool, String((info && info.player) || rememberedPlayer(gameId) || ''), aliasTable)
      const present = stagePresent(beats, at, pool, playerName, aliasTable)
      // 合并说话人（「小刚和小红」）拆成每个人各记一份情绪；颜色/标签取第一个说话的人，
      // 气泡上的名字仍然是模型写的原文（「异口同声」照实显示）。
      const knownSpeakers = speakerKnownOf(beats, pool)
      const emotions = new Map()
      for (let i = 0; i <= at && i < beats.length; i += 1) {
        const item = beats[i]
        if (item && item.kind === 'line' && item.speaker) {
          splitSpeaker(item.speaker, knownSpeakers).forEach((one) => {
            emotions.set(canonicalName(pool, one, aliasTable), item.emotion)
          })
        }
      }
      const speakingParts = speaker && !isGhostName(speaker)
        ? splitSpeaker(speaker, knownSpeakers).map((one) => canonicalName(pool, one, aliasTable)).filter(Boolean)
        : []
      const speakerKey = speakingParts[0] || canonicalName(pool, speaker, aliasTable)
      const shown = present
      // 状态栏有没有内容 —— 决定「立绘要不要让出右侧那一栏」。
      // 判据必须和 VnHud 自己用的那一份一致，否则会出现「立绘缩了、栏里空着」。
      // 左侧名单：**整层**口径 —— 这一层出现过的人，不按句裁剪，主角不在里面。
      // 立绘（`shown`）仍是逐句口径，两者刻意分开。
      const castRows = castRowsOf(beats, pool, playerName, aliasTable, info && info.hud)
      // 顺手把这一层的名单存一份给生图：每层每版一次，失败不影响显示
      //
      // 注意这里传的是 `figurePool`（只含画得出来的人），不是上面那份宽池。
      // 名单是跨插件契约（生图靠它选人）：一旦把「没有立绘、也没建档」的人写进去，
      // 生图会认为这一层真有她、每次都按正文临时画一张脸 —— 同一个人每张图长得不一样。
      // 舞台要「人在就该站着」，名单要「这张脸我们画得稳定」，两件事分开。
      queueStageReport({
        gameId, turn, beats, pool: figurePool, player: playerName, table: aliasTable,
        // 正文原文 + 说话人可信度，一起交给后端。指纹由后端统一算（前端那份是拿
        // beats 算的，换个标注就变，会让「猜的名单」被当成「正文改了」从而获准覆盖）。
        //
        // 传 `storyText`（剪掉选项段和网页块之后的），不是 `props.text`：
        //   · 名单是从 `beats` 算的，而 beats 是拿 storyText 拆的 —— 指纹得对得上算出来的东西；
        //   · 卡里那两条「显示」正则开不开，剪完的正文都一样，所以指纹稳定。
        //     传原文的话，哪天照说明站那条建议把正则关掉，每一层的指纹都会变，21 层名单全部重写一遍。
        text: storyText,
        annotation,
      })
      const hudOn = hudHasContent(info && info.hud, castRows, hudPlaceLine(info))
      // 头像用的图：和舞台上站的**同一张**（本局立绘 → 路人临时图）。
      // 不给 `genericFigure` 的话，没进变量的人就只有一个字，和舞台上的脸对不上。
      const figureOf = (name) => {
        const who = String(name || '').trim()
        if (!who) return ''
        const own = pluginFigure(figureMap, who, emotions.get(canonicalName(pool, who, aliasTable)), outfitOf(who))
        return own || genericFigure(who, genderOf(info && info.genders, who))
      }

      // 旧楼层：只留一行摘要。舞台、立绘、CG、工具条全都不画 ——
      // 一条 20 层的对话因此只有最新那一层是完整场面，其余各占一行；
      // 想看哪一层点一下就地展开（不进浮层）。
      if (folded) {
        return h('div', { className: 'dsh-breeze-turn', 'data-dsh-vn-turn': String(turn) }, h(FoldedTurn, {
          turn,
          place: placeNow || place,
          total,
          head: (beats[0] && beats[0].text) || String(storyText || ''),
          speaker: beats[0] && beats[0].kind === 'line' ? beats[0].speaker : '',
          onOpen: () => setInline(true),
          // 同上：折叠行上的「全文」= 就地展开 + 直接出整段原文
          onFullText: () => { setShowFull(true); setInline(true) },
          onFull: (el) => openReader(gameId, turn, 0, el),
        }))
      }

      return h('div', { className: 'dsh-breeze-turn', 'data-dsh-vn-turn': String(turn) },
        h('div', {
          className: 'dsh-breeze-vn-stage' + (hudOn ? '' : ' is-bare'),
          ref: stageFit,
          onClick: advance,
          title: done ? '点击翻到下一句' : '点击立刻显示整句',
        },
          // 背景是两层真 div：换场时交叉淡入，不硬切
          h(BgLayers, { url: bgNowUrl }),
          bgNowUrl && weatherNow ? h(WeatherFx, { weather: weatherNow }) : null,
          placeNow ? h('div', { className: 'dsh-breeze-turn-place' }, placeNow) : null,
          // 正文被重写 / 回退过，旧标注对不上这一版了。宁可退回按行猜，也不要张冠李戴。
          // 正常楼层不显示任何东西 —— 诊断只在出问题时冒出来。
          scriptInfo.source === 'stale'
            ? h('div', {
                style: {
                  position: 'absolute', top: '8px', right: '8px',
                  padding: '3px 8px', borderRadius: '6px',
                  background: 'rgba(20,16,10,.62)', color: '#f5c26b',
                  fontSize: '11px', lineHeight: '16px', pointerEvents: 'none',
                },
                title: (scriptInfo.info || '') + '（这一层的正文改过了，原来的台词标注已经作废）',
              }, '标注已作废 · 正按正文重认')
            : null,
          // 有 CG 的那一拍先不画立绘：图铺满了，人也看不见，还会互相打架
          cgNow && !showFull ? null : h(FigureStage, {
            names: shown,
            speaker: speakingParts,
            emotions,
            figureMap,
            // 这一拍这个人穿哪套（'' 就只用默认套）。按人给，不是整台一个 ——
            // 一层里不同角色各穿各的（一个居家、一个裸露）全靠它。
            outfitOf,
            // 兜底那套（老的地点词逻辑）：`outfitOf` 里已经含了，这里只是给
            // 「没在 names 里、但要画脸」的路径一个值，避免各处再算一遍。
            outfit: outfitFallback,
            player: playerName,
            genders: info && info.genders,
            // 2.56.9：年龄（老人 / 儿童胸口不抖）—— 变量里 NPC 的年龄，跟 genders 一起下发
            ages: info && info.ages,
            focus: hudPick,
          }),
          // 外圈：有 CG 时也让位（CG 是全屏插图，压一排数字在上面很吵）
          cgNow && !showFull ? null : h(VnHud, {
            hud: info && info.hud,
            info,
            gameId,
            turn,
            // 「在场」是整层的名单（layerCast），不是逐句的立绘、也不是变量那一栏
            cast: castRows,
            pick: hudPick,
            onPick: setHudPick,
            // 头像：名字 → 立绘图（没有就路人临时图）
            picture: figureOf,
          }),
          // 剧情插图必须在舞台内部：它靠 absolute + inset 贴满舞台。
          // 挂到 .dsh-breeze-turn 上的话那个容器没有 position，会跑到章节根节点上。
          cgNow && !showFull
            ? h(VnCgLayer, {
                item: cgNow.item,
                keepState: cgKeep[cgNow.item.id] || '',
                // 连拍：这一拍共几张、现在第几张
                counter: { index: cgPeekAt, total: cgSame.length },
                onPrev: () => cgStep(-1),
                onNext: () => cgStep(1),
                // 音效要按「这一层的主导情绪」挑，所以得把情绪和局号一起带下去
                gameId,
                mood: layerMoodOf(beats),
                onDismiss: dismissCg,
                onKeep: keepCg,
              })
            : null,
          // 选项（2026-11-24）：这一层认出了选项，而且已经读到最后一拍才出。
          // 提前给就等于剧透「后面还有内容」；旧楼层画出来但点不动（见 VnOptions）。
          optionInfo.options.length > 0 && at >= total - 1
            ? h(VnOptions, {
                options: optionInfo.options,
                canPick: isLatestTurn && !props.streaming,
                busy: optionBusy,
                picked: pickedOption,
                error: optionError,
                hint: optionInfo.html
                  ? '这一层整段都是卡里「显示」正则生成的网页，正文一个字都读不到，只剩按钮。想看正文：去卡的设置里把两条「显示 / 换成网页」的正则关掉，只留「仅提示词」那两条。'
                  : '',
                onPick: pickOption,
              })
            : null,
          h('div', {
            className: 'dsh-breeze-textbox' + (cgNow && !showFull ? ' is-over-cg' : ''),
            style: speaker
              ? { '--dsh-breeze-speaker': speakerColor(info && info.genders, speakerKey || speaker) || 'transparent' }
              : null,
          },
            speaker
              ? h('div', {
                  className: 'dsh-breeze-name',
                  style: {
                    '--dsh-cast-hue': castHue(speakerKey || speaker),
                    color: speakerColor(info && info.genders, speakerKey || speaker) || undefined,
                  },
                },
                  speaker,
                  emotions.get(speakerKey) && emotions.get(speakerKey) !== 'neutral' && EMOTION_LABEL[emotions.get(speakerKey)]
                    ? h('span', { className: 'dsh-breeze-emotion' }, EMOTION_LABEL[emotions.get(speakerKey)])
                    : null,
                )
              : null,
            h('div', {
              className: 'dsh-breeze-text' + (speaker ? '' : ' is-narration'),
            }, vnColoredText(text, typed, speaker ? speakerColor(info && info.genders, speakerKey || speaker) : '')),
          ),
        ),
        h('div', { className: 'dsh-breeze-vn-bar' },
          h('button', { type: 'button', className: 'dsh-breeze-vn-btn', onClick: back, disabled: at <= 0 }, '‹'),
          h('span', { className: 'dsh-breeze-vn-count' + (jumpText === null ? '' : ' is-editing') },
            jumpText === null
              ? h('button', {
                  type: 'button',
                  className: 'dsh-breeze-vn-jump',
                  title: '点一下可以输入第几拍，回车直接跳过去（Esc 取消）。测试定位用',
                  onClick: openJump,
                }, String(at + 1))
              : h('input', {
                  className: 'dsh-breeze-vn-jump-input',
                  type: 'text',
                  inputMode: 'numeric',
                  autoFocus: true,
                  value: jumpText,
                  'aria-label': '跳到第几拍',
                  onChange: (event) => {
                    const digits = String(event.target.value || '').replace(/[^\d]/g, '').slice(0, 4)
                    jumpRef.current = digits
                    setJumpText(digits)
                  },
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') { event.preventDefault(); commitJump() }
                    else if (event.key === 'Escape') { event.preventDefault(); cancelJump() }
                  },
                  onBlur: commitJump,
                }),
            h('span', { className: 'dsh-breeze-vn-total' }, ' / ' + total),
          ),
          h('button', {
            type: 'button',
            className: 'dsh-breeze-vn-btn',
            onClick: advance,
            disabled: at >= total - 1 && done,
          }, '›'),
          // 换装 / 配乐 / 台词标注：这三样是同一批结算交上来的（换装、音乐意图、台词标注），
          // 所以并排放，谁没回来一眼看出来。都不显示时这一排就是原来的样子。
          outfitChip
            ? h('span', {
                className: 'dsh-breeze-vn-warm' + outfitChip.tone,
                title: outfitChip.tip,
              }, outfitChip.text)
            : null,
          bgmChip
            ? h('span', {
                className: 'dsh-breeze-vn-warm' + bgmChip.tone,
                title: bgmChip.tip,
              }, bgmChip.text)
            : null,
          // 台词标注：三种之一（还在等 / 到了几句 / 只能按行猜）。不管开没开朗读都显示 ——
          // 它是「正文之后那个请求到底成没成」在页面上唯一看得见的地方。
          // 猜的时候亮黄并且点得动（跳到配音控制台查它那一半）。
          // 一句台词都没有的楼层不显示（`beatLineCount`）：那一层没什么可标的。
          total && !props.streaming && beatLineCount > 0
            ? h('span', {
                className: 'dsh-breeze-vn-warm' + annotationTone,
                title: annotationTip,
                role: annotation === 'guess' && !annotationPending ? 'button' : undefined,
                style: annotation === 'guess' && !annotationPending ? { cursor: 'pointer' } : null,
                onClick: annotation === 'guess' && !annotationPending ? () => { openVoiceConsole() } : undefined,
              }, annotationText)
            : null,
          warm && (warm.running || (warm.finished && !warm.aborted))
            ? (function () {
                const atNow = Math.min(Number(warm.at) || 0, Number(warm.total) || 0)
                const synth = Number(warm.hits) + Number(warm.slow)
                // 每句耗时用实测平均；一句都还没合成完时先按 2.8 秒估，别让预计时间空着
                const avg = synth ? Math.round((Number(warm.msSum) || 0) / Math.max(1, synth)) : 2800
                const left = warm.running
                  ? Math.max(0, Math.ceil(((Number(warm.total) || 0) - atNow) * avg / 1000))
                  : 0
                return h('span', {
                  className: 'dsh-breeze-vn-warm' + (warm.running ? '' : ' is-done'),
                  title: warm.running
                    ? `正在把这一轮所有台词提前合成好（每句约 ${(avg / 1000).toFixed(1)} 秒），合成完翻页就不用等`
                    : '这一轮的语音已经全部生成好，翻页直接出声（这个标记会一直留着，看到 ✓ 就可以放心翻）',
                }, warm.running
                  ? '生成中 (' + atNow + '/' + warm.total + ')' + (left > 0 ? ' · 预计 ' + left + ' 秒' : '')
                  : '语音 ' + atNow + '/' + warm.total + ' ✓')
              })()
            : null,
          warm && !warm.running && warm.aborted
            ? h('span', { className: 'dsh-breeze-vn-warm is-warn', title: warm.aborted }, '预生成中断')
            : null,
          // 配图进度：这一层一共几张、出了几张。还没出完时给百分比，
          // 出完了留一个 ✓（和语音那条同一个样式，扫一眼就知道两边都好了）。
          imgRows.length
            ? h('span', {
                className: 'dsh-breeze-vn-warm'
                  + (imgPending ? '' : imgFailed ? ' is-warn' : ' is-done'),
                title: imgPending
                  ? '这一层的配图还在出（共 ' + imgRows.length + ' 张）。出完会自己出现在舞台上，不用刷新'
                  : imgFailed
                    ? '这一层有 ' + imgFailed + ' 张没出来。原因在生图面板的任务里能看到，可以重画'
                    : '这一层的配图已经全部出好，翻到对应那几拍就能看到',
              }, imgPending
                ? '配图中 ' + imgReady + '/' + imgRows.length + (imgPercent > 0 ? ' · ' + imgPercent + '%' : '')
                : imgFailed
                  ? '配图 ' + imgReady + '/' + imgRows.length + ' · 失败 ' + imgFailed
                  : '配图 ' + imgReady + '/' + imgRows.length + ' ✓')
            : null,
          // 背景音乐开关。以前只有面板「显示 → 背景音乐」里那个勾，正文上一个按钮都没有，
          // 于是「BGM 的按钮在哪里」是必然的疑问。这里放一个，和那个勾是同一个本地偏好，改哪边都同步。
          // 每层都放：BGM 是整页共用的，任何一层点都有效 —— 但只有最新一层决定放哪首，
          // 所以旧楼层的悬停说明只讲开关，不讲曲名（它压根没去挑曲）。
          h('button', {
            type: 'button',
            className: 'dsh-breeze-vn-btn' + (bgmOn ? ' is-on' : ''),
            title: bgmTip,
            'aria-pressed': bgmOn,
            onClick: () => { saveBgmPref(!bgmOn) },
          }, bgmOn ? '♪ 音乐' : '♪ 静音'),
          h('button', {
            type: 'button',
            className: 'dsh-breeze-vn-btn' + (read ? ' is-on' : ''),
            title: read
              ? '逐句朗读已开（只对这一楼生效），点一下关掉'
              : (voiceWarn
                ? voiceWarn.title
                : '逐句朗读：每个角色用自己的声音念台词。只对这一楼生效，同时只允许一楼在念（想让它自己开，去 设置 → 酒馆配音 勾「自动配音」）'),
            'aria-pressed': read,
            onClick: () => {
              const next = !read
              manualRef.current = true
              setRead(next)
              setReadTip('')
              // 开朗读但机器根本出不了声：直接把原因顶出来，别让人对着一个开着的按钮等声音
              if (next && voiceWarn) setReadTip(voiceWarn.title)
              if (!next) {
                stopVnSpeech()
                const voice = uiNow()
                if (voice && typeof voice.stopSpeech === 'function') voice.stopSpeech()
              }
            },
          }, (read ? '🔊 朗读' : '🔇 朗读') + (voiceWarn ? ' ⚠' : '')),
          h('button', {
            type: 'button',
            className: 'dsh-breeze-vn-btn' + (auto ? ' is-on' : ''),
            title: auto
              ? '自动播放已开（只对这一楼生效）：一句念完自动翻下一句'
              : '自动播放：一句念完自动翻下一句，没有声音的句子按字数等 3~10 秒。只对这一楼生效',
            'aria-pressed': auto,
            onClick: () => {
              setAuto(!auto)
            },
          }, auto ? '▶ 自动' : '▷ 自动'),
          h('button', {
            type: 'button',
            className: 'dsh-breeze-vn-btn is-text',
            onClick: () => setShowFull(!showFull),
          }, showFull ? '收起全文' : '全文'),
          // 就地展开的旧层：给一颗收回去的按钮 —— 展开完没有出口就只能刷新页面
          !inReader && Number(turn) < latest
            ? h('button', {
                type: 'button',
                className: 'dsh-breeze-vn-btn is-zoom',
                title: '收回成一行摘要',
                onClick: () => setInline(false),
              }, '收起')
            : null,
          // 全屏阅读：这一层就是最新层时，也想放大看 / 跨层往前翻
          inReader
            ? null
            : h('button', {
                type: 'button',
                className: 'dsh-breeze-vn-btn is-zoom',
                title: '全屏阅读这一层（可以继续往前翻到更早的楼层）',
                onClick: (event) => openReader(gameId, turn, at, event && event.currentTarget),
              }, '⛶ 全屏'),
        ),
        // 配音出不了声时挂一条：没装 / 本局关闭 / 总开关关着，三种说法不一样。
        // 位置在工具条下面、正文上面 —— 找「怎么没声音」的人眼睛正好在这一行。
        // 只有「总开关关着」这一种点得动（跳去控制台把它打开）；没装、本局关掉都没得跳。
        voiceWarn
          ? h('div', {
            className: 'dsh-breeze-vn-mute' + (voiceState.mode === 'off' ? ' is-link' : ''),
            title: voiceWarn.title + (voiceState.mode === 'off' ? '\n点一下打开配音控制台。' : ''),
            role: voiceState.mode === 'off' ? 'button' : undefined,
            onClick: voiceState.mode === 'off' ? () => { openVoiceConsole() } : undefined,
          },
            h('span', null, voiceWarn.text),
            voiceState.mode === 'off' ? h('span', { style: { marginLeft: 'auto', opacity: .85 } }, '去打开 →') : null)
          : null,
        readTip ? h('div', { className: 'dsh-breeze-vn-tip' }, readTip) : null,
        // 全屏阅读器里没有宿主给的 children（那一层早就渲染完了），退回原文
        // 「摊开原文」优先用宿主渲染好的那份；没有就退到剪干净的正文（不是原文 ——
        // 原文里可能是七千字 CSS，摊开等于把样式表打在屏幕上）。
        showFull ? h('div', { className: 'dsh-breeze-turn-body' }, props.children || String(storyText || '')) : null,
      )
    }


    // ---------- 启动 ----------

    function apply(ctx) {
      function currentTavernUi() {
        try { if (ctx?.tavernUi) return ctx.tavernUi } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:18631）：', __err) }
        try { if (typeof ctx?.get === 'function') return ctx.get('tavernUi') } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:18632）：', __err) }
        return null
      }

      const tavernUi = currentTavernUi()
      tavernUiRef = tavernUi

      try {
        console.log('[dsh-tavern-visual-novel] apply 开始', {
          hasSlots: Boolean(ctx?.slots),
          hasTavernUi: Boolean(tavernUi),
        })
      } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:18644）：', __err) }

      host = {
        call(name, args) {
          const api = currentTavernUi()
          if (!api || typeof api.callHost !== 'function') {
            return Promise.reject(new Error('浏览器侧拿不到插件接口（tavernUi），请刷新页面再试'))
          }
          return api.callHost(`${NS}/${name}`, args)
        },
      }

      // 酒馆「本局设置」里那一行靠这个桥打开我们：酒馆前端不认识我们的模块，
      // 只读 window.__dshVnOpen 有没有、再广播一次 dsh-vn-ready 让它重画。
      // 面板本来怎么开（已开就切页、没开就 openOverlay）都由 openVnPanel 管。
      try {
        window.__dshVnOpen = function (gameId, tab) { openVnPanel(tab || 'library', gameId) }
        // 本局设置里的「开启 / 关闭」直接读写**同一个** localStorage 键。
        // 为什么不让酒馆自己去写：这个键有时带 `:<卡路径>` 后缀（卡片自带视图时），
        // 认哪个键是「拥有方」的事。谁拥有谁解释，酒馆那边只问结果，不重复实现一遍。
        window.__dshVnStyle = {
          get() { return vnStylePref() },
          set(kind) { return saveVnStylePref(kind === 'builtin' ? 'builtin' : 'vn') },
          reload() { try { window.location.reload() } catch (error) { void error } },
        }
        window.dispatchEvent(new CustomEvent('dsh-vn-ready'))
      } catch (error) { void error }

      // 预热开关：默认关，跟配音面板「提前合成」那个勾共用同一个键。
      // 前端在两种正文样式下都会加载，所以内置样式也能把开关同步给宿主。
      const pushPrewarmMode = () => {
        let on = false
        try { on = localStorage.getItem(PREWARM_KEY) === '1' } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:18676）：', __err) }
        Promise.resolve(host.call('prewarm-mode', { on })).catch((__err) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:18677）：', __err) })
      }
      pushPrewarmMode()

      // 2.58.0：把显示状态 + 台词标注闸门推给后端（内置正文样式下也会走到这里）。
      // 推不出去（后端还没起来）就隔一秒重试，20 次封顶；推成功就不再重复。
      {
        let gateTries = 0
        const tickGate = () => {
          syncModelGates().then((ok) => {
            gateTries += 1
            if (!ok && gateTries < 20) window.setTimeout(tickGate, 1000)
          }).catch(() => {
            gateTries += 1
            if (gateTries < 20) window.setTimeout(tickGate, 1000)
          })
        }
        tickGate()
      }

      let prewarmSeen = null
      setInterval(() => {
        let on = false
        try { on = localStorage.getItem(PREWARM_KEY) === '1' } catch (__err) { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-tavern-visual-novel] 已忽略一处错误（client.js:18700）：', __err) }
        if (on === prewarmSeen) return
        prewarmSeen = on
        pushPrewarmMode()
      }, 2000)

      installStyle()
      // 背景压暗强度一进页面就生效，不用等打开面板
      applySceneDim(sceneDimPref())
      // 立绘格子宽度同理（2.55.16）：CSS 变量一写上，舞台上现有立绘立刻按新宽度重排
      applyFigureWidth(figureWidthPref())

      // 正文区：把每一轮正文包成视觉小说横幅。第 3 版接口。
      try {
        const api = currentTavernUi()
        const version = api && typeof api.apiVersion === 'number' ? api.apiVersion : 0
        if (api && typeof api.registerTurnView === 'function' && version >= 3) {
          api.registerTurnView({ id: 'vn', label: '视觉小说', render: (input) => guarded('VnTurn', h(VnTurn, input)) })
          try { console.log('[dsh-tavern-visual-novel] 正文样式已注册：视觉小说') } catch {}
        } else if (api) {
          try { console.warn('[dsh-tavern-visual-novel] 宿主 tavernUi.apiVersion=' + version + '，正文样式未注册（需要 3）') } catch {}
        }
      } catch (error) {
        try { console.warn('[dsh-tavern-visual-novel] 正文样式注册失败:', error?.message) } catch {}
      }

      let slots = null
      try { slots = ctx?.slots || null } catch { slots = null }
      if (!slots) {
        try { slots = typeof ctx?.get === 'function' ? ctx.get('slots') : null } catch { slots = null }
      }

      try {
        if (slots && typeof slots.inject === 'function' && typeof slots.register === 'function') {
          slots.inject('sidebar.footer.action', () => slots.register({
            name: 'sidebar.footer.action',
            id: 'dsh-tavern-visual-novel-launcher',
            order: 47.4,
            label: '视觉小说',
          }, VnLauncher))
        } else {
          try { console.warn('[dsh-tavern-visual-novel] 拿不到 slots 服务，侧栏入口无法注册') } catch {}
        }
      } catch (error) {
        try { console.warn('[dsh-tavern-visual-novel] 侧栏插槽注册失败:', error?.message) } catch {}
      }

      // 设置 → 视觉小说：让插件在「设置」里也有一个正经入口。
      // 跟侧栏底部那个按钮是两块皮、同一个控制台；这一页只放全局偏好。
      // order 113 排在宿主自己的「配音」(112) 后面，第三方插件统一排在最后。
      try {
        if (slots && typeof slots.inject === 'function' && typeof slots.register === 'function') {
          slots.inject('settings.section', () => slots.register({
            name: 'settings.section',
            id: 'dsh-tavern-visual-novel',
            order: 113,
            label: () => '视觉小说',
          }, VnSettingsSection))
        }
      } catch (error) {
        try { console.warn('[dsh-tavern-visual-novel] 设置页注册失败:', error?.message) } catch {}
      }
    }

    return {
      name: 'dsh-tavern-visual-novel',
      inject: ['slots', 'tavernUi'],
      apply,
    }
  },
})
