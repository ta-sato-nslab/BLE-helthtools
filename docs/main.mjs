// BLE Pulse Party — メインアプリ UI・グラフ・記録・ラベル・テーマ制御

import { SessionStore } from './storage.mjs'
import { BleHub } from './ble-hub.mjs'
import {
  DEFAULT_LABEL_PRESETS,
  normalizeLabels,
  heartZone,
  sliceWindow,
  numericStats,
  summarizeSession,
  filterSessions,
  buildCsv,
  buildExportJson,
} from './export-utils.mjs'

const PREFS_KEY = 'ble-pulse-party:prefs:v1'
const THEMES = ['pop', 'neon', 'mint', 'sunset']
const THEME_META_COLOR = { pop: '#ff4f7b', neon: '#161830', mint: '#00b884', sunset: '#ff6b35' }
const WINDOW_MS = 60_000

const $ = id => document.getElementById(id)
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`)
const fmtElapsed = ms => {
  const s = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(s / 60)
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}
const fmtDateTime = iso => {
  if (!iso) return '—'
  try {
    return new Date(iso).toLocaleString('ja-JP', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
  } catch {
    return iso
  }
}

function loadPrefs() {
  const defaults = {
    theme: 'pop',
    labelPool: [...DEFAULT_LABEL_PRESETS],
    activeLabels: [],
    wearers: { y27: 'Player 1', oura: 'Player 2' },
    wakeLock: true,
  }
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY))
    if (!raw) return defaults
    return {
      theme: THEMES.includes(raw.theme) ? raw.theme : 'pop',
      labelPool: normalizeLabels([...(raw.labelPool ?? DEFAULT_LABEL_PRESETS)]),
      activeLabels: normalizeLabels(raw.activeLabels ?? []),
      wearers: {
        y27: String(raw.wearers?.y27 || 'Player 1').slice(0, 16),
        oura: String(raw.wearers?.oura || 'Player 2').slice(0, 16),
      },
      wakeLock: raw.wakeLock !== false,
    }
  } catch {
    return defaults
  }
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
  } catch { /* ignore */ }
}

function downloadFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

function el(tag, text, className) {
  const node = document.createElement(tag)
  if (text !== undefined && text !== null) node.textContent = text
  if (className) node.className = className
  return node
}

// アプリ状態
const prefs = loadPrefs()
const store = new SessionStore()
let storageReady = false
let currentTab = 'live'
let liveMode = 'heart' // heart | oxygen | motion | oura
let wakeLock = null

// ライブバッファ（各スロットの最新値・直近2分の履歴を保持し、グラフは直近60秒を表示）
const liveData = {
  y27: { heartRate: [], oxygen: [], motionActivity: [], latest: {}, lastMotionHex: '' },
  oura: { heartRate: [], ibi: [], temperature: [], latest: {} },
}

// 記録状態
let recording = null // { session, startedMs, counts: {readings, packets, events}, pending: {readings, packets, events}, flushTimer }
let writeQueue = Promise.resolve()
const recentEvents = []

// 過去ログ状態
let cachedSessions = []
let logFilterLabels = []
let activeDialogBundle = null

let toastTimer = null
function showToast(message, isError = false) {
  const box = $('toast')
  box.textContent = message
  box.dataset.error = String(isError)
  box.hidden = !message
  clearTimeout(toastTimer)
  if (message) {
    toastTimer = setTimeout(() => { box.hidden = true }, isError ? 6000 : 3500)
  }
}

// BLE ハブ初期化
const hub = new BleHub({
  onReading: item => handleReading(item),
  onPacket: pkt => handlePacket(pkt),
  onEvent: ev => handleEvent(ev),
  onStateChange: () => renderAll(),
})

function deviceLabelFor(slot) {
  if (slot === 'y27') return prefs.wearers.y27 || 'Player 1'
  if (slot === 'oura') return prefs.wearers.oura || 'Player 2'
  return slot
}

function deviceNameFor(slot) {
  if (slot === 'y27') return hub.y27.name
  if (slot === 'oura') return hub.oura.name
  return slot
}

function handleReading(item) {
  const bucket = liveData[item.slot]
  if (bucket) {
    bucket.latest[item.metric] = { value: item.value, unit: item.unit, t: item.t }
    if (item.rawHex) bucket.lastMotionHex = item.rawHex
    if (Array.isArray(bucket[item.metric])) {
      bucket[item.metric].push({ t: item.t, v: item.value })
      const keepFrom = Date.now() - 120_000
      while (bucket[item.metric].length && bucket[item.metric][0].t < keepFrom) {
        bucket[item.metric].shift()
      }
    }
  }

  if (recording) {
    const rec = {
      id: uid(),
      sessionId: recording.session.id,
      receivedAt: item.receivedAt,
      deviceSlot: item.slot,
      deviceName: deviceNameFor(item.slot),
      deviceLabel: deviceLabelFor(item.slot),
      labels: [...prefs.activeLabels],
      metric: item.metric,
      value: item.value,
      unit: item.unit,
      note: item.rawHex ? `raw:${item.rawHex}` : '',
    }
    recording.pending.readings.push(rec)
    recording.counts.readings++
  }

  renderLiveCards()
  renderRecordStats()
}

function handlePacket(pkt) {
  if (!recording) return
  recording.pending.packets.push({
    id: uid(),
    sessionId: recording.session.id,
    timestamp: pkt.timestamp,
    deviceSlot: pkt.slot,
    deviceLabel: deviceLabelFor(pkt.slot),
    labels: [...prefs.activeLabels],
    direction: pkt.direction,
    characteristic: pkt.characteristic,
    hex: pkt.hex,
    summary: pkt.summary,
  })
  recording.counts.packets++
}

function handleEvent(ev) {
  recentEvents.unshift({
    time: new Date(ev.timestamp).toLocaleTimeString('ja-JP', { hour12: false }),
    text: `[${ev.slot === 'all' ? '全体' : deviceLabelFor(ev.slot)}] ${ev.message}`,
  })
  if (recentEvents.length > 30) recentEvents.pop()

  if (recording) {
    recording.pending.events.push({
      id: uid(),
      sessionId: recording.session.id,
      timestamp: ev.timestamp,
      deviceSlot: ev.slot,
      deviceLabel: ev.slot === 'all' ? '' : deviceLabelFor(ev.slot),
      labels: [...prefs.activeLabels],
      type: ev.type,
      message: ev.message,
    })
    recording.counts.events++
  }
  renderEventFeed()
}

// ---- テーマ制御 ----
function applyTheme(theme) {
  const valid = THEMES.includes(theme) ? theme : 'pop'
  prefs.theme = valid
  document.documentElement.dataset.theme = valid
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', THEME_META_COLOR[valid])
  for (const btn of document.querySelectorAll('[data-theme-choice]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.themeChoice === valid))
  }
  savePrefs(prefs)
  drawLiveChart()
  drawRecordChart()
}

// ---- 全ページ共通ラベルバー ----
function renderLabelBar() {
  const wrap = $('global-label-chips')
  wrap.replaceChildren()
  for (const label of prefs.labelPool) {
    const active = prefs.activeLabels.includes(label)
    const btn = el('button', `#${label}`, 'tag-chip')
    btn.type = 'button'
    btn.setAttribute('aria-pressed', String(active))
    btn.addEventListener('click', () => {
      if (active) {
        prefs.activeLabels = prefs.activeLabels.filter(l => l !== label)
      } else {
        prefs.activeLabels = normalizeLabels([...prefs.activeLabels, label])
      }
      savePrefs(prefs)
      syncRecordingLabels()
      renderLabelBar()
      renderRecordStats()
    })
    wrap.append(btn)
  }

  $('wearer-y27').value = prefs.wearers.y27
  $('wearer-oura').value = prefs.wearers.oura
  $('active-label-summary').textContent = prefs.activeLabels.length
    ? `選択中: ${prefs.activeLabels.map(l => '#' + l).join(' ')}`
    : 'ラベル未選択（複数タップで紐付け）'
}

function syncRecordingLabels() {
  if (!recording) return
  recording.session.labels = normalizeLabels([...recording.session.labels, ...prefs.activeLabels])
  recording.session.deviceLabels = { y27: deviceLabelFor('y27'), oura: deviceLabelFor('oura') }
  if (storageReady) {
    writeQueue = writeQueue.then(() => store.saveSession(recording.session)).catch(() => {})
  }
}

// ---- トップバッジ & ナビゲーション ----
function renderTopbar() {
  const yState = hub.y27.state
  const oState = hub.oura.state
  $('badge-y27').dataset.state = yState
  $('badge-oura').dataset.state = oState

  const yBat = hub.y27.battery != null ? ` ${hub.y27.battery}%` : ''
  const oBat = hub.oura.battery?.percent != null ? ` ${hub.oura.battery.percent}%` : ''
  $('badge-y27-text').textContent = hub.y27.connected
    ? `${deviceLabelFor('y27')} (Y27${yBat})`
    : 'Y27 未接続'
  $('badge-oura-text').textContent = hub.oura.connected
    ? `${deviceLabelFor('oura')} (Oura${oBat})`
    : 'Oura 未接続'

  const recBadge = $('badge-rec')
  recBadge.hidden = !recording
  if (recording) {
    $('badge-rec-text').textContent = `REC ${fmtElapsed(Date.now() - recording.startedMs)}`
  }

  const liveRecBtn = $('live-record-btn')
  if (recording) {
    liveRecBtn.textContent = '■ 記録停止'
    liveRecBtn.className = 'danger small'
  } else {
    liveRecBtn.textContent = '● 記録開始'
    liveRecBtn.className = 'primary small'
  }
}

function selectTab(tab) {
  const valid = ['live', 'record', 'logs', 'settings'].includes(tab) ? tab : 'live'
  currentTab = valid
  for (const page of document.querySelectorAll('.tab-page')) {
    page.hidden = page.id !== `tab-${valid}`
  }
  for (const btn of document.querySelectorAll('[data-nav]')) {
    if (btn.dataset.nav === valid) btn.setAttribute('aria-current', 'page')
    else btn.removeAttribute('aria-current')
  }
  if (valid === 'logs') refreshLogs().catch(e => showToast(e.message, true))
  renderAll()
}

// ---- タブ1: ライブ表示（1画面内 1台 / 2台同時並列） ----
function buildVitalCard(slot) {
  const isY27 = slot === 'y27'
  const data = liveData[slot]
  const label = deviceLabelFor(slot)
  const hr = data.latest.heartRate?.value ?? null
  const zone = heartZone(hr)

  const card = el('article', null, `vital-card ${slot}`)

  // ヘッダー（装着者ラベル + ゾーンバッジ）
  const head = el('div', null, 'vital-card-head')
  const badge = el('span', `${isY27 ? '⌚' : '💍'} ${label}`, 'wearer-badge')
  const zBadge = el('span', `${zone.emoji} ${zone.label}`, 'zone-badge')
  zBadge.dataset.zone = zone.key
  head.append(badge, zBadge)
  card.append(head)

  // メインヒーロー数値（機能モードに応じて切り替え）
  const hero = el('div', null, 'bpm-hero')
  if (liveMode === 'heart') {
    const icon = el('span', '💓', hr ? 'heart-icon beating' : 'heart-icon')
    if (hr) icon.style.setProperty('--beat-duration', `${Math.max(0.35, 60 / hr).toFixed(2)}s`)
    const val = el('span', hr != null ? String(hr) : '—', 'bpm-value')
    const unit = el('span', 'BPM', 'bpm-unit')
    hero.append(icon, val, unit)
  } else if (liveMode === 'oxygen') {
    const oxy = data.latest.oxygen?.value
    const icon = el('span', '🫧', 'heart-icon')
    const val = el('span', isY27 ? (oxy != null ? String(oxy) : '—') : (hr != null ? String(hr) : '—'), 'bpm-value')
    const unit = el('span', isY27 ? '% SpO₂' : 'BPM (参考)', 'bpm-unit')
    hero.append(icon, val, unit)
  } else if (liveMode === 'motion') {
    const act = data.latest.motionActivity?.value
    const icon = el('span', '⚡', 'heart-icon')
    const val = el('span', isY27 ? (act != null ? String(act) : '—') : (hr != null ? String(hr) : '—'), 'bpm-value')
    const unit = el('span', isY27 ? '動き値' : 'BPM (参考)', 'bpm-unit')
    hero.append(icon, val, unit)
  } else {
    const ibi = data.latest.ibi?.value
    const icon = el('span', isY27 ? '💓' : '💍', 'heart-icon')
    const val = el('span', isY27 ? (hr != null ? String(hr) : '—') : (ibi != null ? String(ibi) : '—'), 'bpm-value')
    const unit = el('span', isY27 ? 'BPM' : 'ms IBI', 'bpm-unit')
    hero.append(icon, val, unit)
  }
  card.append(hero)

  // サブ指標（3枠）
  const subs = el('div', null, 'sub-metrics')
  const bat = isY27 ? hub.y27.battery : hub.oura.battery?.percent
  const hrWindow = sliceWindow(data.heartRate, Date.now(), WINDOW_MS).map(p => p.v)
  const hrStats = numericStats(hrWindow)

  const pills = isY27
    ? [
        ['1分平均', hrStats.avg != null ? `${hrStats.avg}` : '—'],
        ['SpO₂', data.latest.oxygen?.value != null ? `${data.latest.oxygen.value}%` : '—'],
        ['電池', bat != null ? `${bat}%` : '—'],
      ]
    : [
        ['IBI', data.latest.ibi?.value != null ? `${data.latest.ibi.value}ms` : '—'],
        ['体温', data.latest.temperature?.value != null ? `${data.latest.temperature.value}°C` : '—'],
        ['電池', bat != null ? `${bat}%` : '—'],
      ]

  for (const [k, v] of pills) {
    const pill = el('div', null, 'sub-pill')
    pill.append(el('span', k), el('strong', v))
    subs.append(pill)
  }
  card.append(subs)

  if (liveMode === 'motion' && isY27 && data.lastMotionHex) {
    const rawLine = el('p', `A1 03 生HEX: ${data.lastMotionHex}`, 'muted')
    rawLine.style.fontFamily = 'monospace'
    rawLine.style.fontSize = '0.74rem'
    card.append(rawLine)
  }

  return card
}

function renderLiveCards() {
  const slots = hub.connectedSlots
  const empty = $('live-empty')
  const grid = $('live-cards')
  const vsBar = $('vs-bar')
  const controls = $('live-controls')

  if (!slots.length) {
    empty.hidden = false
    grid.hidden = true
    vsBar.hidden = true
    controls.hidden = true
    return
  }

  empty.hidden = true
  grid.hidden = false
  grid.classList.toggle('dual', slots.length >= 2)
  grid.replaceChildren(...slots.map(s => buildVitalCard(s)))

  // 2台同時接続時の VS 比較バー
  if (slots.length >= 2) {
    vsBar.hidden = false
    const yHr = liveData.y27.latest.heartRate?.value ?? null
    const oHr = liveData.oura.latest.heartRate?.value ?? null
    $('vs-left').textContent = `${deviceLabelFor('y27')} ${yHr ?? '—'} BPM`
    $('vs-right').textContent = `${deviceLabelFor('oura')} ${oHr ?? '—'} BPM`
    if (yHr != null && oHr != null && yHr + oHr > 0) {
      const pct = Math.max(15, Math.min(85, Math.round((yHr / (yHr + oHr)) * 100)))
      $('vs-fill').style.width = `${pct}%`
      const diff = yHr - oHr
      $('vs-diff').textContent =
        diff === 0
          ? '🤝 ぴったり同じ！'
          : diff > 0
            ? `🔥 ${deviceLabelFor('y27')} が +${diff} BPM リード！`
            : `🔥 ${deviceLabelFor('oura')} が +${Math.abs(diff)} BPM リード！`
    } else {
      $('vs-fill').style.width = '50%'
      $('vs-diff').textContent = '2台同時モニタリング中'
    }
  } else {
    vsBar.hidden = true
  }

  // 機能別コントロールボタン
  controls.hidden = false
  renderLiveControls(slots)
}

function renderLiveControls(slots) {
  const box = $('live-controls-buttons')
  box.replaceChildren()

  const addBtn = (text, cls, onClick, disabled = false) => {
    const b = el('button', text, cls)
    b.disabled = disabled
    b.addEventListener('click', () => Promise.resolve(onClick()).catch(e => showToast(e.message, true)))
    box.append(b)
  }

  if (slots.includes('y27')) {
    if (liveMode === 'heart') {
      const on = hub.y27.activeModes.has('stream')
      addBtn(on ? 'Y27 心拍を停止' : 'Y27 リアルタイム心拍を開始', on ? 'danger small' : 'primary small', () =>
        on ? hub.y27.stopStream() : hub.y27.startStream()
      )
    } else if (liveMode === 'oxygen') {
      const on = hub.y27.activeModes.has('oxygen')
      addBtn(on ? 'Y27 SpO₂を停止' : 'Y27 SpO₂を測定', on ? 'danger small' : 'primary small', () =>
        on ? hub.y27.stopOxygen() : hub.y27.startOxygen()
      )
    } else if (liveMode === 'motion') {
      const on = hub.y27.activeModes.has('motion')
      addBtn(on ? 'Y27 加速度を停止' : 'Y27 加速度データを受信', on ? 'danger small' : 'primary small', () =>
        on ? hub.y27.stopMotion() : hub.y27.startMotion()
      )
    }
  }

  if (slots.includes('oura')) {
    const on = hub.oura.heartActive
    addBtn(
      on ? 'Oura 心拍を停止' : 'Oura リアルタイム心拍を開始',
      on ? 'danger small' : 'secondary small',
      () => (on ? hub.oura.stopHeart() : hub.oura.startHeart()),
      !hub.oura.authenticated
    )
    if (liveMode === 'oura') {
      addBtn('Oura 体温イベント取得', 'ghost small', () => hub.oura.readTemperature(), !hub.oura.authenticated)
    }
  }

  if (hub.isDemo) {
    addBtn('デモを終了', 'ghost small', () => hub.stopDemo())
  }
}

// ---- 直近60秒のリアルタイムグラフ描画（1系列 / 2系列重ね合わせ対応） ----
function drawRollingChart(canvas, seriesList, { unit = 'BPM', windowMs = WINDOW_MS, nowMs = Date.now() } = {}) {
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  if (!rect.width || !rect.height) return
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  canvas.width = Math.round(rect.width * dpr)
  canvas.height = Math.round(rect.height * dpr)
  const ctx = canvas.getContext('2d')
  ctx.scale(dpr, dpr)

  const w = rect.width
  const h = rect.height
  const pad = { top: 16, right: 14, bottom: 26, left: 42 }
  const pw = w - pad.left - pad.right
  const ph = h - pad.top - pad.bottom

  ctx.clearRect(0, 0, w, h)

  const gridColor = cssVar('--chart-grid') || 'rgba(0,0,0,0.1)'
  const textColor = cssVar('--chart-text') || '#666'

  const allVals = seriesList.flatMap(s => s.points.map(p => p.v))
  let minY = allVals.length ? Math.min(...allVals) : 50
  let maxY = allVals.length ? Math.max(...allVals) : 130
  if (minY === maxY) {
    minY -= 10
    maxY += 10
  } else {
    const margin = Math.max(4, (maxY - minY) * 0.16)
    minY = Math.floor(minY - margin)
    maxY = Math.ceil(maxY + margin)
  }

  // 横グリッドと Y 軸ラベル
  ctx.strokeStyle = gridColor
  ctx.lineWidth = 1
  ctx.fillStyle = textColor
  ctx.font = '600 11px system-ui, sans-serif'
  ctx.textAlign = 'right'
  ctx.textBaseline = 'middle'

  const yTicks = 4
  for (let i = 0; i <= yTicks; i++) {
    const ratio = i / yTicks
    const y = pad.top + ph * ratio
    const val = Math.round(maxY - (maxY - minY) * ratio)
    ctx.beginPath()
    ctx.moveTo(pad.left, y)
    ctx.lineTo(w - pad.right, y)
    ctx.stroke()
    ctx.fillText(String(val), pad.left - 6, y)
  }

  // 時間軸ラベル（-60s / -30s / NOW）
  ctx.textAlign = 'center'
  ctx.textBaseline = 'top'
  const xLabels = [
    [0, `-${Math.round(windowMs / 1000)}s`],
    [0.5, `-${Math.round(windowMs / 2000)}s`],
    [1, 'NOW'],
  ]
  for (const [r, label] of xLabels) {
    const x = pad.left + pw * r
    ctx.fillText(label, x, h - 18)
  }

  if (!allVals.length) {
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.font = '700 13px system-ui, sans-serif'
    ctx.fillText('測定データを待機中...', pad.left + pw / 2, pad.top + ph / 2)
    return
  }

  const startT = nowMs - windowMs
  const toX = t => pad.left + Math.max(0, Math.min(1, (t - startT) / windowMs)) * pw
  const toY = v => pad.top + (1 - (v - minY) / (maxY - minY)) * ph

  // 各系列の描画
  for (const s of seriesList) {
    if (!s.points.length) continue
    ctx.save()
    ctx.strokeStyle = s.color
    ctx.lineWidth = 3
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    ctx.beginPath()
    s.points.forEach((pt, idx) => {
      const x = toX(pt.t)
      const y = toY(pt.v)
      if (idx === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    })
    ctx.stroke()

    // 最新ポイントに光るドット
    const last = s.points[s.points.length - 1]
    ctx.fillStyle = s.color
    ctx.beginPath()
    ctx.arc(toX(last.t), toY(last.v), 4.5, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }
}

function drawLiveChart() {
  const nowMs = Date.now()
  const yColor = cssVar('--y27-color') || '#ff4f7b'
  const oColor = cssVar('--oura-color') || '#00b4d8'
  const titles = {
    heart: ['直近60秒のリアルタイム推移（心拍 BPM）', 'BPM'],
    oxygen: ['直近60秒のリアルタイム推移（SpO₂ %）', '%'],
    motion: ['直近60秒のリアルタイム推移（加速度 動き値）', 'raw'],
    oura: ['直近60秒のリアルタイム推移（Oura IBI ms）', 'ms'],
  }
  const [title, unit] = titles[liveMode]
  $('live-chart-title').textContent = title

  const seriesList = []
  if (liveMode === 'heart') {
    if (hub.y27.connected || liveData.y27.heartRate.length) {
      seriesList.push({ label: `${deviceLabelFor('y27')} (Y27)`, color: yColor, points: sliceWindow(liveData.y27.heartRate, nowMs, WINDOW_MS) })
    }
    if (hub.oura.connected || liveData.oura.heartRate.length) {
      seriesList.push({ label: `${deviceLabelFor('oura')} (Oura)`, color: oColor, points: sliceWindow(liveData.oura.heartRate, nowMs, WINDOW_MS) })
    }
  } else if (liveMode === 'oxygen') {
    seriesList.push({ label: `${deviceLabelFor('y27')} SpO₂`, color: yColor, points: sliceWindow(liveData.y27.oxygen, nowMs, WINDOW_MS) })
  } else if (liveMode === 'motion') {
    seriesList.push({ label: `${deviceLabelFor('y27')} 動き`, color: yColor, points: sliceWindow(liveData.y27.motionActivity, nowMs, WINDOW_MS) })
  } else {
    seriesList.push({ label: `${deviceLabelFor('oura')} IBI`, color: oColor, points: sliceWindow(liveData.oura.ibi, nowMs, WINDOW_MS) })
  }

  // 凡例
  const legend = $('live-chart-legend')
  legend.replaceChildren(
    ...seriesList.map(s => {
      const item = el('span', null, 'legend-item')
      const dot = el('span', null, 'legend-dot')
      dot.style.background = s.color
      item.append(dot, document.createTextNode(s.label))
      return item
    })
  )

  drawRollingChart($('live-chart'), seriesList, { unit, nowMs })

  // 直近60秒の統計ストリップ
  const statsWrap = $('live-stats')
  statsWrap.replaceChildren()
  for (const s of seriesList) {
    const st = numericStats(s.points.map(p => p.v))
    const box = el('div', null, 'stat-box')
    box.append(
      el('span', `${s.label} (直近60秒)`),
      el('strong', st.count ? `平均 ${st.avg} / 最小 ${st.min} / 最大 ${st.max} ${unit}` : '待機中')
    )
    statsWrap.append(box)
  }
}

function drawRecordChart() {
  if (currentTab !== 'record') return
  const nowMs = Date.now()
  const seriesList = [
    { label: deviceLabelFor('y27'), color: cssVar('--y27-color') || '#ff4f7b', points: sliceWindow(liveData.y27.heartRate, nowMs, WINDOW_MS) },
    { label: deviceLabelFor('oura'), color: cssVar('--oura-color') || '#00b4d8', points: sliceWindow(liveData.oura.heartRate, nowMs, WINDOW_MS) },
  ].filter(s => s.points.length)
  drawRollingChart($('rec-chart'), seriesList, { unit: 'BPM', nowMs })
}

// ---- タブ2: 全データリアルタイム記録 ----
async function acquireWakeLock() {
  if (!prefs.wakeLock || !navigator.wakeLock) return
  try {
    wakeLock = await navigator.wakeLock.request('screen')
  } catch { /* ignore */ }
}

async function releaseWakeLock() {
  if (wakeLock) {
    await wakeLock.release().catch(() => {})
    wakeLock = null
  }
}

async function startRecording({ autoStartStreams = false } = {}) {
  if (recording) return
  if (!storageReady) throw new Error('IndexedDB が利用できないため記録できません。')
  if (!hub.connectedSlots.length) throw new Error('先に Y27 または Oura を接続（またはデモ開始）してください。')

  const startedAt = new Date().toISOString()
  const devices = hub.connectedSlots.map(slot => ({
    slot,
    name: deviceNameFor(slot),
    label: deviceLabelFor(slot),
  }))

  const session = {
    id: uid(),
    app: 'main',
    isDemo: hub.isDemo,
    startedAt,
    endedAt: null,
    labels: [...prefs.activeLabels],
    deviceLabels: { y27: deviceLabelFor('y27'), oura: deviceLabelFor('oura') },
    devices,
    deviceName: devices.map(d => `${d.label}(${d.name})`).join(' & '),
  }

  await store.saveSession(session)

  recording = {
    session,
    startedMs: Date.now(),
    counts: { readings: 0, packets: 0, events: 0 },
    pending: { readings: [], packets: [], events: [] },
    flushTimer: setInterval(() => flushRecording(), 1200),
  }

  await acquireWakeLock()
  handleEvent({ slot: 'all', type: 'start', message: '記録を開始', timestamp: startedAt })

  if (autoStartStreams) {
    const tasks = []
    if (hub.y27.connected) {
      if ($('opt-y27-battery').checked) tasks.push(hub.y27.readBattery().catch(() => {}))
      if ($('opt-y27-hr').checked) tasks.push(hub.y27.startStream().catch(e => showToast(e.message, true)))
      if ($('opt-y27-motion').checked) tasks.push(hub.y27.startMotion().catch(e => showToast(e.message, true)))
      if ($('opt-y27-spo2').checked) tasks.push(hub.y27.startOxygen().catch(e => showToast(e.message, true)))
    }
    if (hub.oura.connected && hub.oura.authenticated) {
      if ($('opt-oura-battery').checked) tasks.push(hub.oura.readBattery().catch(() => {}))
      if ($('opt-oura-hr').checked) tasks.push(hub.oura.startHeart().catch(e => showToast(e.message, true)))
      if ($('opt-oura-temp').checked) tasks.push(hub.oura.readTemperature().catch(() => {}))
    }
    await Promise.allSettled(tasks)
  }

  showToast('リアルタイム記録を開始しました！')
  renderAll()
}

function flushRecording() {
  if (!recording) return writeQueue
  const batch = recording.pending
  if (!batch.readings.length && !batch.packets.length && !batch.events.length) return writeQueue
  recording.pending = { readings: [], packets: [], events: [] }
  writeQueue = writeQueue
    .then(() => store.append(batch))
    .catch(err => showToast(`保存エラー: ${err.message}`, true))
  return writeQueue
}

async function stopRecording({ stopStreams = false } = {}) {
  if (!recording) return
  const active = recording
  clearInterval(active.flushTimer)
  handleEvent({ slot: 'all', type: 'stop', message: '記録を停止', timestamp: new Date().toISOString() })
  active.session.endedAt = new Date().toISOString()

  await flushRecording()
  recording = null

  writeQueue = writeQueue.then(() => store.saveSession(active.session)).catch(() => {})
  await writeQueue
  await releaseWakeLock()

  if (stopStreams) {
    await Promise.allSettled([
      hub.y27.connected ? hub.y27.stopAll() : Promise.resolve(),
      hub.oura.connected && hub.oura.heartActive ? hub.oura.stopHeart() : Promise.resolve(),
    ])
  }

  showToast('記録を保存しました！過去ログタブから確認・エクスポートできます。')
  renderAll()
}

function renderRecordStats() {
  const isRec = !!recording
  $('rec-start-btn').hidden = isRec
  $('rec-stop-btn').hidden = !isRec
  $('marker-btn').disabled = !isRec
  $('rec-timer').textContent = isRec ? fmtElapsed(Date.now() - recording.startedMs) : '00:00'
  $('rec-status-text').textContent = isRec
    ? `記録中（${hub.connectedSlots.map(deviceLabelFor).join(' & ')}）`
    : '接続中のデバイスから選択した項目を一括で記録します'
  $('rec-count-readings').textContent = isRec ? String(recording.counts.readings) : '0'
  $('rec-count-packets').textContent = isRec ? String(recording.counts.packets) : '0'
  $('rec-count-events').textContent = isRec ? String(recording.counts.events) : '0'
  $('rec-active-labels').textContent = prefs.activeLabels.length
    ? prefs.activeLabels.map(l => `#${l}`).join(' ')
    : 'なし'

  const yHr = liveData.y27.latest.heartRate?.value
  const oHr = liveData.oura.latest.heartRate?.value
  const parts = []
  if (hub.y27.connected) parts.push(`${deviceLabelFor('y27')}: ${yHr ?? '—'} BPM`)
  if (hub.oura.connected) parts.push(`${deviceLabelFor('oura')}: ${oHr ?? '—'} BPM`)
  $('rec-live-summary').textContent = parts.length ? parts.join(' ／ ') : 'デバイス未接続'
}

function renderEventFeed() {
  const list = $('rec-event-feed')
  list.replaceChildren(...recentEvents.slice(0, 12).map(ev => el('li', `${ev.time}  ${ev.text}`)))
}

// ---- タブ3: 過去ログ ----
async function refreshLogs() {
  if (!storageReady) return
  cachedSessions = await store.listSessions()
  renderLogFilters()
  renderSessionList()
}

function getFilteredSessions() {
  return filterSessions(cachedSessions, {
    labels: logFilterLabels,
    deviceSlot: $('log-device-filter').value,
    query: $('log-search').value,
    includeDemo: $('log-include-demo').checked,
  })
}

function renderLogFilters() {
  const allTags = normalizeLabels([
    ...prefs.labelPool,
    ...cachedSessions.flatMap(s => s.labels ?? []),
  ])
  const wrap = $('log-label-filters')
  wrap.replaceChildren()
  for (const tag of allTags) {
    const active = logFilterLabels.includes(tag)
    const btn = el('button', `#${tag}`, 'tag-chip')
    btn.type = 'button'
    btn.setAttribute('aria-pressed', String(active))
    btn.addEventListener('click', () => {
      logFilterLabels = active ? logFilterLabels.filter(l => l !== tag) : [...logFilterLabels, tag]
      renderLogFilters()
      renderSessionList()
    })
    wrap.append(btn)
  }
}

function renderSessionList() {
  const wrap = $('session-list')
  const items = getFilteredSessions()
  if (!items.length) {
    const empty = el('div', null, 'panel empty-hero')
    empty.append(el('div', '📂', 'emoji'), el('p', '該当する記録がありません。ライブまたは全記録タブから測定を保存してください。', 'muted'))
    wrap.replaceChildren(empty)
    return
  }

  wrap.replaceChildren(
    ...items.map(session => {
      const card = el('article', null, 'session-card')
      const top = el('div', null, 'session-card-top')
      const titleText = `${fmtDateTime(session.startedAt)}${session.isDemo ? ' [デモ]' : ''}`
      const left = el('div')
      left.append(el('strong', titleText))
      const dur = session.endedAt && session.startedAt
        ? fmtElapsed(Date.parse(session.endedAt) - Date.parse(session.startedAt))
        : '記録中/未完了'
      const devs = (session.devices ?? []).map(d => `${d.label || d.slot}(${d.name})`).join(' ＆ ') || session.deviceName || 'BLE機器'
      left.append(el('div', `${devs} · 時間 ${dur}`, 'session-meta'))

      const actions = el('div', null, 'actions-row')
      const openBtn = el('button', '詳細・グラフ', 'primary small')
      openBtn.addEventListener('click', () => openSessionDialog(session.id).catch(e => showToast(e.message, true)))
      actions.append(openBtn)
      top.append(left, actions)
      card.append(top)

      const tags = el('div', null, 'chip-list')
      const labels = normalizeLabels(session.labels ?? [])
      if (labels.length) {
        for (const l of labels) tags.append(el('span', `#${l}`, 'tag-chip static'))
      } else {
        tags.append(el('span', 'ラベルなし', 'muted'))
      }
      card.append(tags)
      return card
    })
  )
}

async function openSessionDialog(sessionId) {
  const bundle = await store.loadSession(sessionId)
  if (!bundle.session) return
  activeDialogBundle = bundle
  const { session, readings } = bundle
  const summary = summarizeSession(session, readings)

  $('dlg-title').textContent = `${fmtDateTime(session.startedAt)}${session.isDemo ? ' [デモ]' : ''}`
  $('dlg-meta').textContent = `測定値 ${readings.length}件 · パケット ${bundle.packets.length}件 · イベント ${bundle.events.length}件`

  renderDialogLabels()

  const sumWrap = $('dlg-summary')
  sumWrap.replaceChildren()
  for (const d of summary.devices) {
    const box = el('div', null, 'stat-box')
    const hr = d.heartRate
    box.append(
      el('span', `${d.deviceLabel} (${d.slot.toUpperCase()})`),
      el('strong', hr.count ? `心拍 平均 ${hr.avg} (最小${hr.min}/最大${hr.max})` : `記録 ${d.totalReadings}件`)
    )
    sumWrap.append(box)
  }

  $('session-dialog').showModal()

  // セッション全体の心拍グラフを描画
  const yPts = readings
    .filter(r => (r.deviceSlot === 'y27' || !r.deviceSlot) && r.metric === 'heartRate')
    .map(r => ({ t: Date.parse(r.receivedAt), v: r.value }))
  const oPts = readings
    .filter(r => r.deviceSlot === 'oura' && r.metric === 'heartRate')
    .map(r => ({ t: Date.parse(r.receivedAt), v: r.value }))
  const allT = [...yPts, ...oPts].map(p => p.t).filter(Number.isFinite)
  const endT = allT.length ? Math.max(...allT) : Date.now()
  const span = allT.length > 1 ? Math.max(10_000, endT - Math.min(...allT)) : 60_000

  drawRollingChart(
    $('dlg-chart'),
    [
      { label: session.deviceLabels?.y27 || 'Y27', color: cssVar('--y27-color') || '#ff4f7b', points: yPts },
      { label: session.deviceLabels?.oura || 'Oura', color: cssVar('--oura-color') || '#00b4d8', points: oPts },
    ].filter(s => s.points.length),
    { unit: 'BPM', windowMs: span, nowMs: endT }
  )
}

function renderDialogLabels() {
  if (!activeDialogBundle) return
  const wrap = $('dlg-labels')
  wrap.replaceChildren()
  for (const label of normalizeLabels(activeDialogBundle.session.labels ?? [])) {
    const chip = el('button', `#${label} ✕`, 'tag-chip active')
    chip.type = 'button'
    chip.title = 'クリックでラベルを外す'
    chip.addEventListener('click', async () => {
      activeDialogBundle.session.labels = activeDialogBundle.session.labels.filter(l => l !== label)
      await store.saveSession(activeDialogBundle.session)
      renderDialogLabels()
      await refreshLogs()
    })
    wrap.append(chip)
  }
}

// ---- タブ4: 設定 ----
function renderSettings() {
  const yConnected = hub.y27.connected
  $('set-y27-state').textContent = yConnected ? `接続中 (${hub.y27.name})` : hub.y27.state === 'disconnected' ? '切断済み' : '未接続'
  $('set-y27-connect').hidden = yConnected
  $('set-y27-reconnect').hidden = yConnected || !hub.y27.device
  $('set-y27-disconnect').hidden = !yConnected

  const oConnected = hub.oura.connected
  $('set-oura-state').textContent = oConnected
    ? `${hub.oura.authenticated ? '認証済み' : '接続中・未認証'} (${hub.oura.name})`
    : '未接続'
  $('set-oura-connect').hidden = oConnected
  $('set-oura-disconnect').hidden = !oConnected
  $('set-oura-auth').disabled = !oConnected
  $('set-oura-saved-auth').disabled = !oConnected || !hub.oura.savedKey
  $('set-oura-key-export').disabled = !hub.oura.savedKey
  $('set-oura-key-import').disabled = !oConnected
  $('set-oura-register').disabled = !oConnected || hub.oura.authenticated || !$('set-oura-reset-confirm').checked
  $('set-oura-key-status').textContent = hub.oura.savedKey
    ? 'このリングの保存済みキーがあります。'
    : oConnected
      ? '保存済みキーはありません。入力または初回登録してください。'
      : '接続すると保存済みキーを確認します。'

  $('set-wakelock').checked = prefs.wakeLock
  $('set-demo-stop').hidden = !hub.isDemo
}

function renderAll() {
  renderTopbar()
  renderLabelBar()
  renderLiveCards()
  drawLiveChart()
  renderRecordStats()
  drawRecordChart()
  renderSettings()
}

// ---- イベント配線 ----
function bindEvents() {
  // ナビゲーション
  for (const btn of document.querySelectorAll('[data-nav]')) {
    btn.addEventListener('click', () => {
      location.hash = btn.dataset.nav
      selectTab(btn.dataset.nav)
    })
  }
  window.addEventListener('hashchange', () => selectTab(location.hash.slice(1)))

  // クイックテーマ切替
  $('quick-theme').addEventListener('click', () => {
    const idx = (THEMES.indexOf(prefs.theme) + 1) % THEMES.length
    applyTheme(THEMES[idx])
  })
  for (const btn of document.querySelectorAll('[data-theme-choice]')) {
    btn.addEventListener('click', () => applyTheme(btn.dataset.themeChoice))
  }

  // 共通ラベル追加
  $('label-add-form').addEventListener('submit', e => {
    e.preventDefault()
    const input = $('label-new-input')
    const val = input.value.trim().replace(/^#+/, '')
    if (!val) return
    prefs.labelPool = normalizeLabels([...prefs.labelPool, val])
    prefs.activeLabels = normalizeLabels([...prefs.activeLabels, val])
    input.value = ''
    savePrefs(prefs)
    syncRecordingLabels()
    renderLabelBar()
    renderRecordStats()
  })

  // 装着者ラベル
  $('wearer-y27').addEventListener('input', e => {
    prefs.wearers.y27 = e.target.value.trim() || 'Player 1'
    savePrefs(prefs)
    syncRecordingLabels()
    renderTopbar()
    renderLiveCards()
    drawLiveChart()
  })
  $('wearer-oura').addEventListener('input', e => {
    prefs.wearers.oura = e.target.value.trim() || 'Player 2'
    savePrefs(prefs)
    syncRecordingLabels()
    renderTopbar()
    renderLiveCards()
    drawLiveChart()
  })

  // ライブ機能切替ピル
  for (const pill of document.querySelectorAll('[data-live-mode]')) {
    pill.addEventListener('click', () => {
      liveMode = pill.dataset.liveMode
      for (const p of document.querySelectorAll('[data-live-mode]')) {
        p.setAttribute('aria-pressed', String(p.dataset.liveMode === liveMode))
      }
      renderLiveCards()
      drawLiveChart()
    })
  }

  // ライブ画面クイック接続 / デモ / 記録
  $('quick-connect-y27').addEventListener('click', () => hub.y27.connect().catch(e => showToast(e.message, true)))
  $('quick-connect-oura').addEventListener('click', () => hub.oura.connect().catch(e => showToast(e.message, true)))
  $('quick-demo-dual').addEventListener('click', () => hub.startDemo('dual'))
  $('live-record-btn').addEventListener('click', () => {
    const task = recording ? stopRecording({ stopStreams: false }) : startRecording({ autoStartStreams: true })
    task.catch(e => showToast(e.message, true))
  })

  // 全データ記録タブ
  $('rec-start-btn').addEventListener('click', () => startRecording({ autoStartStreams: true }).catch(e => showToast(e.message, true)))
  $('rec-stop-btn').addEventListener('click', () => stopRecording({ stopStreams: true }).catch(e => showToast(e.message, true)))
  $('marker-form').addEventListener('submit', e => {
    e.preventDefault()
    if (!recording) return
    const input = $('marker-input')
    const msg = input.value.trim() || 'マーカー'
    handleEvent({ slot: 'all', type: 'marker', message: msg, timestamp: new Date().toISOString() })
    input.value = ''
    renderRecordStats()
    showToast(`マーカーを記録: ${msg}`)
  })

  // 過去ログフィルタ＆一括エクスポート
  $('log-search').addEventListener('input', () => renderSessionList())
  $('log-device-filter').addEventListener('change', () => renderSessionList())
  $('log-include-demo').addEventListener('change', () => renderSessionList())
  $('export-filtered-csv').addEventListener('click', async () => {
    const targets = getFilteredSessions()
    if (!targets.length) return showToast('エクスポート対象の記録がありません。', true)
    const bundles = await Promise.all(targets.map(s => store.loadSession(s.id)))
    downloadFile(`ble-pulse-logs-${Date.now()}.csv`, buildCsv(bundles), 'text/csv;charset=utf-8')
  })
  $('export-filtered-json').addEventListener('click', async () => {
    const targets = getFilteredSessions()
    if (!targets.length) return showToast('エクスポート対象の記録がありません。', true)
    const bundles = await Promise.all(targets.map(s => store.loadSession(s.id)))
    downloadFile(`ble-pulse-logs-${Date.now()}.json`, JSON.stringify(buildExportJson(bundles), null, 2), 'application/json')
  })

  // 詳細モーダル
  $('dlg-close').addEventListener('click', () => $('session-dialog').close())
  $('dlg-label-form').addEventListener('submit', async e => {
    e.preventDefault()
    if (!activeDialogBundle) return
    const val = $('dlg-label-input').value.trim().replace(/^#+/, '')
    if (!val) return
    activeDialogBundle.session.labels = normalizeLabels([...(activeDialogBundle.session.labels ?? []), val])
    prefs.labelPool = normalizeLabels([...prefs.labelPool, val])
    savePrefs(prefs)
    await store.saveSession(activeDialogBundle.session)
    $('dlg-label-input').value = ''
    renderDialogLabels()
    renderLabelBar()
    await refreshLogs()
  })
  $('dlg-csv').addEventListener('click', () => {
    if (!activeDialogBundle) return
    downloadFile(`session-${activeDialogBundle.session.id.slice(0, 8)}.csv`, buildCsv([activeDialogBundle]), 'text/csv;charset=utf-8')
  })
  $('dlg-json').addEventListener('click', () => {
    if (!activeDialogBundle) return
    downloadFile(
      `session-${activeDialogBundle.session.id.slice(0, 8)}.json`,
      JSON.stringify(buildExportJson([activeDialogBundle]), null, 2),
      'application/json'
    )
  })
  $('dlg-delete').addEventListener('click', async () => {
    if (!activeDialogBundle) return
    await store.deleteSession(activeDialogBundle.session.id)
    $('session-dialog').close()
    activeDialogBundle = null
    showToast('記録を削除しました。')
    await refreshLogs()
  })

  // 設定タブ（接続・認証・デモ）
  $('set-y27-connect').addEventListener('click', () => hub.y27.connect().catch(e => showToast(e.message, true)))
  $('set-y27-reconnect').addEventListener('click', () => hub.y27.reconnect().catch(e => showToast(e.message, true)))
  $('set-y27-disconnect').addEventListener('click', () => hub.y27.disconnect().catch(e => showToast(e.message, true)))

  $('set-oura-connect').addEventListener('click', () =>
    hub.oura.connect({ acceptAll: $('set-oura-all').checked }).catch(e => showToast(e.message, true))
  )
  $('set-oura-disconnect').addEventListener('click', () => hub.oura.disconnect().catch(e => showToast(e.message, true)))
  $('set-oura-auth').addEventListener('click', () => {
    const key = $('set-oura-key').value
    $('set-oura-key').value = ''
    hub.oura.authenticate(key, true)
      .then(() => showToast('Oura アプリ認証に成功しました！'))
      .catch(e => showToast(e.message, true))
  })
  $('set-oura-saved-auth').addEventListener('click', () =>
    hub.oura.authenticate(hub.oura.savedKey?.key, true)
      .then(() => showToast('保存済みキーで認証しました！'))
      .catch(e => showToast(e.message, true))
  )
  $('set-oura-key-export').addEventListener('click', () => {
    const data = hub.oura.exportKeyData()
    if (data) downloadFile('oura-key-backup.json', JSON.stringify(data, null, 2), 'application/json')
  })
  $('set-oura-key-import').addEventListener('click', () => $('set-oura-key-file').click())
  $('set-oura-key-file').addEventListener('change', async e => {
    const file = e.target.files[0]
    e.target.value = ''
    if (!file) return
    try {
      await hub.oura.importKeyText(await file.text())
      showToast('バックアップキーで認証しました！')
    } catch (err) {
      showToast(err.message, true)
    }
  })
  $('set-oura-reset-confirm').addEventListener('change', () => renderSettings())
  $('set-oura-register').addEventListener('click', () =>
    hub.oura.register()
      .then(() => showToast('初回キー登録と認証が完了しました！'))
      .catch(e => showToast(e.message, true))
  )

  $('set-wakelock').addEventListener('change', e => {
    prefs.wakeLock = e.target.checked
    savePrefs(prefs)
    if (!prefs.wakeLock) releaseWakeLock()
    else if (recording) acquireWakeLock()
  })
  $('set-demo-dual').addEventListener('click', () => { hub.startDemo('dual'); selectTab('live') })
  $('set-demo-y27').addEventListener('click', () => { hub.startDemo('y27'); selectTab('live') })
  $('set-demo-stop').addEventListener('click', () => hub.stopDemo())

  window.addEventListener('resize', () => {
    drawLiveChart()
    drawRecordChart()
  })
}

// ---- 初期化 ----
async function init() {
  applyTheme(prefs.theme)
  bindEvents()

  try {
    await store.open()
    storageReady = true
  } catch (err) {
    showToast(`ローカル保存の初期化に失敗: ${err.message}`, true)
  }

  selectTab(location.hash.slice(1) || 'live')

  // 1秒ごとに直近60秒グラフとタイマーを滑らかに更新
  setInterval(() => {
    renderTopbar()
    if (currentTab === 'live') drawLiveChart()
    if (currentTab === 'record') {
      renderRecordStats()
      drawRecordChart()
    }
  }, 1000)
}

init()
