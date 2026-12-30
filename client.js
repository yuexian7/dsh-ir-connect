/** Prebuilt native DSH client module. No secret or live prompt is sent to the browser. */
window.__ModuleLoader__.load({
  id: 'dsh-ir-connect',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef } = React
    const API = '/_dsh/ir-connect'
    const codes = { disabled:'插件已暂停', 'ir-both-guards-off':'IR 两个保护均关闭', 'no-match':'未命中 IR 匹配项', 'human-stop':'人为停止，不续', 'tool-turn':'工具回合，不续', 'permission-blocked':'权限/认证问题，不续', 'ir-confirmed':'IR 已确认置后并继续', 'defer-not-proven':'未取得准确模型置后确认', 'handshake-failed':'握手失败，不续', 'loop-limit':'已达到连续次数上限', 'normal-completion':'正常完成，不续', 'changed':'会话或操作已更换，不续' }
    // 断连原因只翻译已知代码，绝不回显 IR 原文（可能夹带上游正文）。
    const failures = {
      'not-tested':'还没测过连通',
      'roundtrip-unconfirmed':'IR 尚未确认 challenge 回显',
      'bridge-unreachable-or-invalid':'连不上本机 IR 桥接，或握手/协议不匹配',
      'protocol-mismatch':'IR 桥接协议版本不是 1',
      'bridge-identity-mismatch':'对端不是本机 IR 桥接',
      'bridge-http-401':'IR 拒绝了令牌，IR 可能已重启',
      'bridge-http-403':'IR 拒绝了来源',
      'bridge-token-invalid':'bridge info 里的令牌格式无效',
      'bridge-info-invalid':'bridge info 内容无效',
      'ENOENT':'找不到 bridge info 文件',
    }
    // 三态：绿=眼下有证据，黄=还没测过，红=测了没通。两侧各自计时。
    const lamp = { green:['已连通','#2f7a5b'], amber:['待确认','#b88b35'], red:['未连通','#b5483f'] }
    function reasonOf(v) {
      if (!v) return ''
      if (v.error && v.error !== 'not-tested') return failures[v.error] || '本机 IR 桥接暂不可用'
      if (v.lastTest?.ok === false && !(v.linkTest?.at > v.lastTest.at)) return failures[v.lastTest.code] || '本次双向测试未获确认'
      return ''
    }
    function timeText(at) {
      if (!at) return '从未'
      const d = new Date(at); const pad = (n) => String(n).padStart(2, '0')
      return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
    }
    function sharedResult(v) {
      const s = v?.linkTest
      if (s) return '最近双向测试 · ' + (s.from === 'magpie-ir' ? 'IR' : 'DSH') + ' 发起 · ' + timeText(s.at) + ' · ' + ({testing:'正在验证',verified:'通过',expired:'未通过（已过期）'})[s.phase]
      if (v?.lastTest) return '本机最近测试 · DSH 发起 · ' + timeText(v.lastTest.at) + ' · ' + (v.lastTest.ok ? '通过' : '未通过')
      return '暂无双方共享的测试记录'
    }
    async function request(path, body, signal) {
      let response
      try {
        response = await fetch(API + path, { method: body ? 'POST' : 'GET', credentials:'same-origin', signal,
          ...(body ? { headers: { 'content-type':'application/json', 'x-dsh-uac-action':'1' }, body:JSON.stringify(body) } : {}) })
      } catch { throw new Error('无法访问本机插件接口。') }
      if (!response.ok) throw new Error(response.status === 401 ? 'DSH 会话未认证；请从本机 DSH 重新打开设置。' : response.status === 403 ? '本机 DSH 未授权此设置请求。' : response.status === 409 ? '另一个设置操作在进行，或本次测试已中止；请重试。' : '本机插件接口不可用（HTTP ' + response.status + '）')
      let value
      try { value = await response.json() } catch { throw new Error('本机插件未返回可识别的状态。') }
      if (value?.ok !== true) throw new Error('操作未被接受')
      return value
    }
    function Panel() {
      const [value, setValue] = useState(null)
      const [infoFile, setInfoFile] = useState('')
      const [error, setError] = useState('')
      const [note, setNote] = useState(null)
      const [busy, setBusy] = useState(false)
      // Polls may complete after a click (or after a later poll). Only the newest
      // generation may publish, including errors and drafts; ignore unmounted views.
      const acting = useRef(false)
      const generation = useRef(0)
      const life = useRef(null)
      const dirty = useRef(false)
      useEffect(() => {
        const abort = new AbortController(); life.current = abort
        const load = async () => {
          if (acting.current) return
          const seq = ++generation.current
          try {
            const v = await request('/status', null, abort.signal)
            if (seq !== generation.current || abort.signal.aborted) return
            setValue(v); setError(reasonOf(v))
            if (!dirty.current) { setInfoFile(v.infoFile ?? '') }
          } catch (e) { if (seq === generation.current && !abort.signal.aborted) setError(e.message) }
        }
        load(); const timer = setInterval(load, 2000)
        return () => { ++generation.current; abort.abort(); clearInterval(timer) }
      }, [])
      function testNote(v) {
        return v?.lastTest?.ok === true ? '本次 DSH 双向连通测试通过' :
          '本次 DSH 双向连通测试未通过：' + (failures[v?.lastTest?.code] || '未取得本次测试的回显确认')
      }
      async function act(body) {
        if (acting.current) return
        const seq = ++generation.current
        acting.current = true; setBusy(true); setError(''); setNote(null)
        try {
          const v = await request('/action', body, life.current?.signal)
          if (seq !== generation.current) return
          setValue(v)
          if (body.action === 'settings' || !dirty.current) { dirty.current = false; setInfoFile(v.infoFile ?? '') }
          const why = reasonOf(v); setError(why)
          setNote(body.action === 'test' ? { text:testNote(v), testAt:v.lastTestAt } : { text:why ? '已保存；请检查桥接状态。' : '已保存' })
        } catch (e) { if (seq === generation.current) setError(e.message) }
        finally { acting.current = false; setBusy(false) }
      }
      const lampRow = (text, state) => {
        const pair = lamp[state] || lamp.amber
        return h('span', { style:{ display:'inline-flex',gap:8,alignItems:'center',marginRight:24 } },
          h('span', { 'aria-label':pair[0],'data-state':state,style:{ width:9,height:9,borderRadius:'50%',background:pair[1] } }),
          text + ' · ' + pair[0])
      }
      const buttonStyle = { padding:'6px 12px',marginRight:8,border:'1px solid var(--border-color, #7775)',borderRadius:6,background:'transparent',color:'inherit',cursor:'pointer' }
      const inputStyle = { display:'block',width:'100%',boxSizing:'border-box',padding:8,margin:'8px 0',background:'transparent',color:'inherit',border:'1px solid #7775',borderRadius:6 }
      const sectionStyle = { padding:'18px 0',borderBottom:'1px solid var(--border-color, #7773)' }
      const codeStyle = { wordBreak:'break-all' }
      const edit = (setter) => (e) => { dirty.current = true; setter(e.target.value) }
      const card = (title, guard) => h('section', { style:sectionStyle }, h('h3', { style:{ margin:'0 0 8px',fontSize:14 } }, title),
        h('div', null, guard?.enabled ? 'IR 已开启' : 'IR 已关闭'),
        h('p', { style:{ opacity:.75,marginBottom:0 } }, (guard?.keywords ?? []).join('、') || '未配置关键词'),
        guard?.statuses?.length ? h('p', { style:{ opacity:.75 } }, '状态码：' + guard.statuses.join(', ')) : null)
      return h('div', { style:{ maxWidth:800,padding:24,fontSize:13,lineHeight:1.65 } },
        h('h2', { style:{ marginTop:0,fontSize:18 } }, 'IR连接'),
        h('p', { style:{ opacity:.75 } }, '两件事：① 上游异常自动继续 —— 只有本次请求的实际模型获得 IR 置后确认，才向原空闲会话发送「继续」，手停、权限、工具及普通消息不续。② 指纹测试 —— 由 IR 发起，本插件在默认工作区开 3 个聊天模式会话，按 IR 给的模型和思考档位发送测试内容，把每个会话的回答交回 IR 比对，结束后直接归档这三个会话。'),
        h('div', { style:sectionStyle },
          lampRow('DSH → IR', value?.lamps?.dshToIr),
          lampRow('IR → DSH', value?.lamps?.irToDsh),
          h('div', { style:{marginTop:12} }, h('button', { disabled:busy,style:buttonStyle,onClick:()=>act({action:'test'}) }, busy ? '测试中…' : '测试双向连通（不发会话消息）')),
          h('p', { role:'status',style:{ marginBottom:0 } }, sharedResult(value)),
          error ? h('p', {role:'alert',style:{color:'#e27b7b'}}, error) : null,
          note ? h('p', {role:'status'},note.text) : null,
          h('p', { style:{ opacity:.75,marginBottom:0 } }, '本插件 ' + (value?.version || '未知') + ' · IR 桥 ' + (value?.irVersion || '未知') + ' · 本机按钮上次测试 ' + timeText(value?.lastTestAt) + (value?.lastTest && value.lastTest.ok === false ? '（失败）' : ''))),
        h('section', { style:sectionStyle },
          h('label', null, h('input', { type:'checkbox',checked:value?.enabled === true,disabled:busy || !value,onChange:e=>act({action:'settings',enabled:e.target.checked,infoFile}) }), ' 启用IR连接（会转发本机 Magpie）'),
          h('p', {style:{opacity:.75}}, '默认关闭；不会安装其他插件，也不会自动改动 DSH 模型配置。'),
          h('p', {style:{opacity:.75}}, '自动读取本机 Magpie 发布的 IR 桥接信息，无需配置开发工作区或安装目录。'),
          h('label', null, '手动指定桥接信息文件（可选，留空自动发现）', h('input', { value:infoFile,disabled:busy || !value,onChange:edit(setInfoFile),placeholder:'.ir-bridge-info.json 或 ir-bridge.json 的绝对路径',style:inputStyle })),
          h('button', {style:buttonStyle,disabled:busy || !value,onClick:()=>act({action:'settings',enabled:value?.enabled === true,infoFile})},'保存发现配置'),
          h('p', null, '在 DSH 模型配置中手动把本机 Magpie 的 baseURL 改为：'),
          h('code', {style:codeStyle}, value?.proxyURL || 'http://127.0.0.1:34679/v1'),
          h('button', {style:{...buttonStyle,marginLeft:12},onClick:()=>{try{const copy=navigator.clipboard.writeText(value?.proxyURL || 'http://127.0.0.1:34679/v1');if(copy&&copy.catch)copy.catch(()=>setError('请手动复制地址'))}catch{setError('请手动复制地址')}}},'复制地址'),
          h('p', {style:{opacity:.75}}, 'provider/model/API 类型保持原本机 Magpie 配置不变。其他 URL 不会附加任何私有请求头。'),
          value?.routing === 'direct' ? h('p', {style:{opacity:.75}}, '检测到 Magpie 请求仍直连本机 Magpie：DSH 0.4 不允许插件在请求发出后改地址，请把该 provider 的 baseURL 改成上面的地址，否则拿不到请求回执、自动继续不会触发。') : null),
        card('上游错误消息检测 · 独立开关', value?.config?.upstreamMessage),
        card('上游终止正文检测 · 独立开关', value?.config?.upstreamContent),
        h('p', {style:{opacity:.75}}, '以上开关与匹配项从 IR 只读同步。请到 IR 两张设置卡修改；连通灯不代表本次实际模型已经置后。每次自动续最多连续 3 次，至少间隔 5 秒。'),
        note && !(value?.linkTest?.at > note.testAt) ? h('p', {role:'status'}, note.text) : null,
        error ? h('p', {role:'alert'}, error) : null,
        h('section', { style:sectionStyle }, h('h3', { style:{ margin:'0 0 8px',fontSize:14 } }, '指纹测试（由 IR 发起）'),
          h('p', { style:{ opacity:.75 } }, 'DIC 不生成题目、不保存参考答案：测试内容与回答分字段往返，比对与历史记录都在 IR 侧。'),
          ...((value?.fingerprint?.jobs ?? []).length ? value.fingerprint.jobs.map(job => h('div', { key:job.jobId, style:{ padding:'4px 0' } }, h('code', null, job.jobId.slice(0, 8)), ' · ' + job.phase + ' · 第 ' + job.round + ' 轮 · ' + job.slots.filter(s => s.state === 'done').length + '/' + job.slots.length + ' 条回答已返回')) : [h('p', { style:{ opacity:.75, marginBottom:0 } }, '当前没有指纹测试会话。')]),
          // 积压条数：结果还没被 IR 收下的条数。桥接恢复后会自动补发。
          value?.fingerprint?.outbox?.pending ? h('p', { style:{ opacity:.75, marginBottom:0 } }, '有 ' + value.fingerprint.outbox.pending + ' 条结果还没送达 IR，桥接恢复后会自动补发。') : null,
          value?.fingerprint?.lastError ? h('p', { role:'status' }, '最近错误：' + value.fingerprint.lastError) : null),
        h('section', { style:sectionStyle }, h('h3',null,'会话状态（不显示正文）'), ...(value?.sessions ?? []).map(s=>h('div',{key:s.sessionId,style:{padding:'7px 0'}},h('code',null,s.sessionId), ' · ' + s.status + ' · 连续 ' + s.consecutive + ' · ' + (codes[s.lastDecision?.code] || s.lastDecision?.code || '等待')))))
    }
    // 会话底部、上下文占用旁的“当前回复模型”：只显示 IR 回执确认过的实际叶模型，
    // 不是请求时的模型别名，也不是 Magpie 的路由组名（含子路由组）。
    function ReplyModel({ sessionId }) {
      const [model, setModel] = useState(null)
      useEffect(() => {
        if (!sessionId) return
        const abort = new AbortController(); let alive = true
        const load = async () => {
          try {
            const response = await fetch(API + '/model?sessionId=' + encodeURIComponent(sessionId), { credentials:'same-origin', signal:abort.signal })
            if (!response.ok) return
            const value = await response.json()
            if (alive && value?.ok === true) setModel(value.model || null)
          } catch {}
        }
        load(); const timer = setInterval(load, 2000)
        return () => { alive = false; abort.abort(); clearInterval(timer) }
      }, [sessionId])
      const provider = model?.providerName || model?.provider || ''
      const name = model?.model || ''
      if (!provider || !name) return null
      const label = provider + '/' + name
      return h('span', { 'data-role':'current-reply-model', title:'当前回复模型：' + label,
        style:{ color:'var(--dsw-alias-label-tertiary, inherit)',fontSize:'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',lineHeight:'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis',maxWidth:'45%' } },
        '当前回复模型：' + label)
    }
    // 设置页导航需要一个和 settings.section 同 id 的图标；宿主没这个座位时注入不会回调。
    function Icon(props) {
      const size = props?.size ?? 16
      return h('svg', { viewBox:'0 0 24 24',width:size,height:size,fill:'none',stroke:'currentColor',strokeWidth:1.7,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':'true' },
        h('path', { d:'M20.2 12a8.2 8.2 0 1 1-2.7-6.1' }),
        h('path', { d:'M20.4 4.4v4.2h-4.2' }))
    }
    function apply(ctx) {
      // 原生「插件」详情页：配置仍在原处。
      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({ name:'plugins.bundle.config',key:'dsh-ir-connect' }, props => props.view === 'summary' ? null : h(Panel)))
      // 同一面板再挂一份到 DSH 设置面板：插件页里点不开（或本机装的是旧版客户端）时，
      // 设置 → 侧栏「IR连接」仍能改配置、点测试。
      ctx.slots.inject('settings.section', () => ctx.slots.register({ name:'settings.section',id:'dsh-ir-connect',order:46,label:() => 'IR连接' }, () => h(Panel)))
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({ name:'settings.section.icon',id:'dsh-ir-connect' }, Icon))
      // 会话开始后，输入卡片下方的状态条（上下文占用旁边）显示实际回复模型。
      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({ name:'conversation.composer.dock',id:'dsh-ir-connect-reply-model',order:40 }, ReplyModel))
    }
    return { name:'dsh-ir-connect',inject:['slots'],apply }
  }
})
