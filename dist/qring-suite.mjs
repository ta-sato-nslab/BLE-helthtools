export const suiteTrials = [
  {label:'電池残量', mode:'battery', start:'battery', duration:5000, finishOn:'ok'},
  {label:'心拍・通常', mode:'heart', start:'heartStart', stop:'heartStop', duration:60_000},
  {label:'心拍・Continue 25秒', mode:'heart', start:'heartStart', stop:'heartStop', duration:60_000,
    extra:'heartContinue', extraAt:25_000},
  {label:'心拍・0x1E ポーリング（03）', mode:'poll', start:'pollStart', stop:'heartStop', duration:60_000,
    extra:'heartPoll', extraAt:1000, interval:1000},
  {label:'心拍・0x1E ポーリング（33）', mode:'poll', start:'pollStart', stop:'heartStop', duration:60_000,
    extra:'heartPollAscii', extraAt:1000, interval:1000},
  {label:'心拍・Realtime HR 種別06', mode:'stream', start:'streamStart', stop:'streamStop', duration:60_000},
  {label:'SpO₂・スポット', mode:'oxygen', start:'oxygenStart', stop:'oxygenStop', duration:45_000},
  {label:'当日の心拍履歴（応答確認）', mode:'history', start:'heartHistory', duration:5000}
]

export const sensorTrials = [
  {label:'標準BLE温度', mode:'standardTemperature', duration:15_000},
  {label:'QRing温度イベント候補（73 05）', mode:'temperatureEvent', duration:20_000},
  {label:'加速度生データ候補（A1 03）', mode:'motion', start:'motionStart', stop:'motionStop',
    duration:24_000, motionAt:12_000}
]

function delay(ms, signal) {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    const timer = setTimeout(done,ms)
    signal.addEventListener('abort',done,{once:true})
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort',done)
      resolve()
    }
  })
}

export async function runSuiteTrial(spec, row, {send, listen, signal, onUpdate, clock = () => performance.now(), wait = delay}) {
  const window = new AbortController()
  const finish = () => window.abort()
  signal.addEventListener('abort',finish,{once:true})
  const start = clock()
  let started = false
  let deviceError = false
  const detach = listen((reply,prefix) => {
    if (window.signal.aborted) return
    if (prefix) row.frames[prefix] = (row.frames[prefix] ?? 0) + 1
    if (reply.status === 'raw') return
    if (reply.status === 'invalid') { row.invalid++; row.detail = reply.summary; onUpdate(); return }
    const offset = clock() - start
    row.firstRx ??= offset
    row.lastRx = offset
    row.responses++
    if (spec.motionAt && reply.payload) {
      const phase = offset < spec.motionAt ? 'rest' : 'motion'
      const block = row.motion[phase]
      block.count++
      if (block.previous != null && block.previous !== reply.payload) block.changes++
      block.previous = reply.payload
    }
    if (reply.status === 'error') {
      deviceError = true
      row.detail = reply.summary
      finish()
    } else if (reply.status === 'ok') {
      const {value,unit} = reply.readings[0]
      row.firstValue ??= offset
      if (row.lastValue != null) row.maxGap = Math.max(row.maxGap,offset - row.lastValue)
      row.lastValue = offset
      row.samples++
      if (prefix) {
        const command = prefix.split(' ')[0]
        row.valueFrames[command] = (row.valueFrames[command] ?? 0) + 1
      }
      if (offset >= 30_000) row.after30++
      if (offset >= 45_000) row.after45++
      row.min = Math.min(row.min ?? value,value)
      row.max = Math.max(row.max ?? value,value)
      row.unit = unit
    }
    if (reply.status === spec.finishOn) finish()
    onUpdate()
  })
  try {
    if (signal.aborted) { row.status = '中断'; return }
    row.status = '測定中'
    onUpdate()
    if (spec.start) {
      started = true
      await send(spec.start)
    }
    await spec.prepare?.()
    let due = spec.extraAt ?? spec.motionAt ?? spec.duration
    while (!window.signal.aborted) {
      await wait(Math.max(0,Math.min(due,spec.duration) - (clock() - start)),window.signal)
      if (window.signal.aborted || clock() - start >= spec.duration) break
      if (spec.motionAt && due === spec.motionAt) {
        row.phase = 'motion'
        onUpdate()
      }
      if (spec.extra) {
        await send(spec.extra)
        row.extraSent++
        onUpdate()
      }
      due = spec.interval ? clock() - start + spec.interval : spec.duration
    }
    if (signal.aborted) row.status = '中断'
    else if (deviceError) row.status = '機器エラー'
    else if (row.samples) row.status = '有効値あり'
    else if (spec.motionAt && row.responses) row.status = '加速度候補あり・軸未確定'
    else if ((spec.mode === 'history' || spec.mode === 'temperatureEvent') && row.responses) row.status = '応答あり・内容未解析'
    else if (row.responses) row.status = '有効値なし'
    else if (row.invalid) row.status = '形式不一致'
    else if (Object.keys(row.frames).length) row.status = '別形式の通知あり'
    else row.status = '応答なし'
  } catch (error) {
    row.status = signal.aborted ? '中断' : '通信エラー'
    row.detail = error.message
  } finally {
    finish()
    signal.removeEventListener('abort',finish)
    detach()
    if (spec.stop && started) {
      try { await send(spec.stop) }
      catch (error) {
        row.detail = [row.detail,'停止送信失敗: ' + error.message].filter(Boolean).join(' / ')
        onUpdate()
        throw error
      }
    }
    onUpdate()
  }
}
