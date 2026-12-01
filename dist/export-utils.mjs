// メインアプリ用のラベル管理・セッション集計・CSV/JSONエクスポート整形モジュール

export const DEFAULT_LABEL_PRESETS = [
  'ゲーム',
  'ホラー',
  '運動',
  '作業',
  'リラックス',
  '対決',
  '観戦',
]

/** ラベル文字列を正規化（前後空白除去・空文字除外・重複排除） */
export function normalizeLabels(labels) {
  if (!Array.isArray(labels)) return []
  const seen = new Set()
  const out = []
  for (const raw of labels) {
    const text = String(raw ?? '').trim().replace(/^#+/, '')
    if (!text || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

/** 心拍数からエンタメ表示用のゾーン情報を返す */
export function heartZone(bpm) {
  if (bpm == null || !Number.isFinite(bpm) || bpm <= 0) {
    return { key: 'idle', label: '待機中', emoji: '💤', level: 0 }
  }
  if (bpm < 70) return { key: 'chill', label: 'リラックス', emoji: '🌿', level: 1 }
  if (bpm < 95) return { key: 'warm', label: 'ウォーム', emoji: '✨', level: 2 }
  if (bpm < 120) return { key: 'excite', label: 'ドキドキ！', emoji: '🔥', level: 3 }
  return { key: 'max', label: 'MAXテンション!!', emoji: '⚡', level: 4 }
}

/** 直近 windowMs ミリ秒のデータに絞り込む */
export function sliceWindow(points, nowMs = Date.now(), windowMs = 60_000) {
  const cutoff = nowMs - windowMs
  return points.filter(p => p.t >= cutoff && p.t <= nowMs + 1000)
}

/**
 * 心拍グラフの縦軸レンジを計算する（基本 55〜110 固定）。
 * 渡された複数系列（1台または2台分）のいずれかの値が範囲外になった場合、
 * 両方のグラフで共通して使えるよう連動して縦軸を拡張する。
 */
export function computeHeartRateRange(seriesList, { baseMin = 55, baseMax = 110, step = 5 } = {}) {
  let minY = baseMin
  let maxY = baseMax
  for (const series of seriesList ?? []) {
    for (const pt of series ?? []) {
      const v = typeof pt === 'number' ? pt : pt?.v
      if (typeof v !== 'number' || !Number.isFinite(v)) continue
      if (v < minY) minY = Math.max(0, Math.floor((v - 2) / step) * step)
      if (v > maxY) maxY = Math.ceil((v + 2) / step) * step
    }
  }
  return { minY, maxY }
}

/** 数値配列の統計サマリーを返す */
export function numericStats(values) {
  const valid = values.filter(v => typeof v === 'number' && Number.isFinite(v))
  if (!valid.length) return { count: 0, min: null, max: null, avg: null, latest: null }
  let min = valid[0]
  let max = valid[0]
  let sum = 0
  for (const v of valid) {
    if (v < min) min = v
    if (v > max) max = v
    sum += v
  }
  return {
    count: valid.length,
    min,
    max,
    avg: Math.round((sum / valid.length) * 10) / 10,
    latest: valid[valid.length - 1],
  }
}

/**
 * セッション内の測定値をデバイススロット（y27 / oura / standard）ごとに集計する
 */
export function summarizeSession(session, readings = []) {
  const bySlot = new Map()
  const deviceLabels = session?.deviceLabels ?? {}

  const ensureSlot = (slot, fallbackLabel) => {
    if (!bySlot.has(slot)) {
      bySlot.set(slot, {
        slot,
        deviceLabel: deviceLabels[slot] || fallbackLabel || (slot === 'y27' ? 'Y27' : slot === 'oura' ? 'Oura' : 'BLE'),
        heartRate: [],
        oxygen: [],
        ibi: [],
        temperature: [],
        motion: [],
        battery: [],
        totalReadings: 0,
      })
    }
    return bySlot.get(slot)
  }

  for (const r of readings) {
    const slot = r.deviceSlot || (r.source === 'oura' ? 'oura' : 'y27')
    const bucket = ensureSlot(slot, r.deviceLabel)
    bucket.totalReadings++
    if (r.metric === 'heartRate' || r.metric === 'pulseRate') bucket.heartRate.push(r.value)
    else if (r.metric === 'oxygen') bucket.oxygen.push(r.value)
    else if (r.metric === 'ibi' || r.metric === 'rrInterval') bucket.ibi.push(r.value)
    else if (r.metric === 'temperature') bucket.temperature.push(r.value)
    else if (r.metric === 'motionActivity') bucket.motion.push(r.value)
    else if (r.metric === 'battery') bucket.battery.push(r.value)
  }

  const devices = Array.from(bySlot.values()).map(b => ({
    slot: b.slot,
    deviceLabel: b.deviceLabel,
    totalReadings: b.totalReadings,
    heartRate: numericStats(b.heartRate),
    oxygen: numericStats(b.oxygen),
    ibi: numericStats(b.ibi),
    temperature: numericStats(b.temperature),
    motion: numericStats(b.motion),
    battery: numericStats(b.battery),
  }))

  const allHr = readings
    .filter(r => r.metric === 'heartRate' || r.metric === 'pulseRate')
    .map(r => r.value)

  return {
    totalReadings: readings.length,
    overallHeartRate: numericStats(allHr),
    devices,
    isDual: devices.length >= 2,
  }
}

/** セッション一覧をラベル・デバイス・検索語でフィルタリングする */
export function filterSessions(sessions, { labels = [], deviceSlot = 'all', query = '', includeDemo = true } = {}) {
  const requiredLabels = normalizeLabels(labels)
  const q = String(query ?? '').trim().toLowerCase()

  return sessions.filter(session => {
    if (!includeDemo && session.isDemo) return false

    const sessionLabels = normalizeLabels(session.labels ?? [])
    if (requiredLabels.length > 0) {
      const hasAll = requiredLabels.every(tag => sessionLabels.includes(tag))
      if (!hasAll) return false
    }

    if (deviceSlot && deviceSlot !== 'all') {
      const slots = (session.devices ?? []).map(d => d.slot)
      if (deviceSlot === 'dual') {
        if (slots.length < 2) return false
      } else if (!slots.includes(deviceSlot)) {
        return false
      }
    }

    if (q) {
      const deviceTexts = (session.devices ?? []).map(d => `${d.name ?? ''} ${d.label ?? ''}`).join(' ')
      const haystack = [
        session.title ?? '',
        session.deviceName ?? '',
        sessionLabels.join(' '),
        deviceTexts,
      ].join(' ').toLowerCase()
      if (!haystack.includes(q)) return false
    }

    return true
  })
}

function csvEscape(value) {
  const str = value == null ? '' : String(value)
  if (/[",\r\n]/.test(str)) return '"' + str.replace(/"/g, '""') + '"'
  return str
}

/**
 * 1件以上のセッションデータ（{ session, readings, packets, events } の配列）を
 * 分析用 CSV 文字列に変換する（UTF-8 BOM 付き）
 */
export function buildCsv(bundles) {
  const list = Array.isArray(bundles) ? bundles : [bundles]
  const header = [
    'timestamp',
    'elapsed_ms',
    'session_id',
    'is_demo',
    'device_slot',
    'device_name',
    'device_label',
    'session_labels',
    'metric',
    'value',
    'unit',
    'note',
  ]
  const lines = [header.join(',')]

  for (const bundle of list) {
    const session = bundle?.session
    if (!session) continue
    const startMs = Date.parse(session.startedAt ?? session.createdAt ?? 0) || 0
    const sessionLabels = normalizeLabels(session.labels ?? []).join('|')
    const readings = [...(bundle.readings ?? [])].sort(
      (a, b) => (Date.parse(a.receivedAt ?? a.timestamp ?? 0) || 0) - (Date.parse(b.receivedAt ?? b.timestamp ?? 0) || 0)
    )
    for (const r of readings) {
      const ts = r.receivedAt ?? r.timestamp ?? ''
      const tsMs = Date.parse(ts) || 0
      const elapsed = startMs && tsMs ? Math.max(0, tsMs - startMs) : ''
      const row = [
        ts,
        elapsed,
        session.id,
        session.isDemo ? 'true' : 'false',
        r.deviceSlot ?? '',
        r.deviceName ?? session.deviceName ?? '',
        r.deviceLabel ?? session.deviceLabels?.[r.deviceSlot] ?? '',
        normalizeLabels(r.labels ?? session.labels ?? []).join('|') || sessionLabels,
        r.metric ?? '',
        r.value ?? '',
        r.unit ?? '',
        r.note ?? '',
      ]
      lines.push(row.map(csvEscape).join(','))
    }

    // イベントマーカーも分析用に同一タイムラインへ含める
    for (const ev of bundle.events ?? []) {
      if (ev.type !== 'marker') continue
      const ts = ev.timestamp ?? ''
      const tsMs = Date.parse(ts) || 0
      const elapsed = startMs && tsMs ? Math.max(0, tsMs - startMs) : ''
      const row = [
        ts,
        elapsed,
        session.id,
        session.isDemo ? 'true' : 'false',
        ev.deviceSlot ?? 'all',
        '',
        ev.deviceLabel ?? '',
        normalizeLabels(ev.labels ?? session.labels ?? []).join('|') || sessionLabels,
        'event_marker',
        '',
        '',
        ev.message ?? '',
      ]
      lines.push(row.map(csvEscape).join(','))
    }
  }

  return '\uFEFF' + lines.join('\r\n') + '\r\n'
}

/**
 * 1件以上のセッションを分析用 JSON オブジェクトに整形する（認証キー等は含めない）
 */
export function buildExportJson(bundles) {
  const list = Array.isArray(bundles) ? bundles : [bundles]
  return {
    schema: 'ble-helthtools-export/v1',
    exportedAt: new Date().toISOString(),
    sessionCount: list.length,
    sessions: list
      .filter(b => b?.session)
      .map(b => ({
        session: {
          id: b.session.id,
          app: b.session.app ?? 'main',
          isDemo: !!b.session.isDemo,
          startedAt: b.session.startedAt,
          endedAt: b.session.endedAt ?? null,
          labels: normalizeLabels(b.session.labels ?? []),
          deviceLabels: b.session.deviceLabels ?? {},
          devices: b.session.devices ?? [],
        },
        summary: summarizeSession(b.session, b.readings ?? []),
        readings: b.readings ?? [],
        packets: b.packets ?? [],
        events: b.events ?? [],
      })),
  }
}
