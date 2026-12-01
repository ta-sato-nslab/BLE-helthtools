import test from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeLabels,
  heartZone,
  sliceWindow,
  computeHeartRateRange,
  summarizeSession,
  filterSessions,
  buildCsv,
  buildExportJson,
} from '../dist/export-utils.mjs'

test('normalizeLabels trims whitespace, strips leading #, and deduplicates', () => {
  assert.deepEqual(
    normalizeLabels(['  ゲーム ', '#ホラー', 'ゲーム', '', null, '##対決']),
    ['ゲーム', 'ホラー', '対決']
  )
})

test('heartZone classifies BPM into expected entertainment zones', () => {
  assert.equal(heartZone(null).key, 'idle')
  assert.equal(heartZone(62).key, 'chill')
  assert.equal(heartZone(84).key, 'warm')
  assert.equal(heartZone(108).key, 'excite')
  assert.equal(heartZone(132).key, 'max')
})

test('sliceWindow keeps only points within the last 60 seconds', () => {
  const now = 100_000
  const points = [
    { t: 30_000, v: 70 },
    { t: 40_000, v: 75 },
    { t: 99_500, v: 88 },
  ]
  assert.deepEqual(sliceWindow(points, now, 60_000), [
    { t: 40_000, v: 75 },
    { t: 99_500, v: 88 },
  ])
})

test('computeHeartRateRange fixes Y axis to 55..110 and expands jointly when either device exceeds bounds', () => {
  assert.deepEqual(computeHeartRateRange([[{ v: 68 }, { v: 95 }], [{ v: 60 }, { v: 105 }]]), { minY: 55, maxY: 110 })
  assert.deepEqual(computeHeartRateRange([[{ v: 72 }], [{ v: 124 }]]), { minY: 55, maxY: 130 })
  assert.deepEqual(computeHeartRateRange([[{ v: 47 }], [{ v: 80 }]]), { minY: 45, maxY: 110 })
  assert.deepEqual(computeHeartRateRange([[{ v: 49 }], [{ v: 131 }]]), { minY: 45, maxY: 135 })
})

test('summarizeSession separates dual-device readings by slot and wearer label', () => {
  const session = {
    id: 's1',
    startedAt: '2026-12-01T06:00:00.000Z',
    labels: ['ホラー', '対決'],
    deviceLabels: { y27: 'Aさん', oura: 'Bさん' },
    devices: [
      { slot: 'y27', name: 'Y27', label: 'Aさん' },
      { slot: 'oura', name: 'Oura', label: 'Bさん' },
    ],
  }
  const readings = [
    { deviceSlot: 'y27', deviceLabel: 'Aさん', metric: 'heartRate', value: 80, unit: 'bpm', receivedAt: '2026-12-01T06:00:01.000Z' },
    { deviceSlot: 'y27', deviceLabel: 'Aさん', metric: 'heartRate', value: 100, unit: 'bpm', receivedAt: '2026-12-01T06:00:02.000Z' },
    { deviceSlot: 'oura', deviceLabel: 'Bさん', metric: 'heartRate', value: 70, unit: 'bpm', receivedAt: '2026-12-01T06:00:01.000Z' },
    { deviceSlot: 'oura', deviceLabel: 'Bさん', metric: 'ibi', value: 857, unit: 'ms', receivedAt: '2026-12-01T06:00:01.000Z' },
  ]
  const summary = summarizeSession(session, readings)
  assert.equal(summary.isDual, true)
  assert.equal(summary.totalReadings, 4)
  assert.equal(summary.devices.length, 2)
  assert.equal(summary.devices[0].deviceLabel, 'Aさん')
  assert.equal(summary.devices[0].heartRate.avg, 90)
  assert.equal(summary.devices[1].deviceLabel, 'Bさん')
  assert.equal(summary.devices[1].ibi.latest, 857)
})

test('filterSessions supports multi-label AND filtering, dual filter, and query', () => {
  const sessions = [
    { id: '1', labels: ['ホラー', '対決'], devices: [{ slot: 'y27', label: 'Aさん' }, { slot: 'oura', label: 'Bさん' }], isDemo: false },
    { id: '2', labels: ['ホラー'], devices: [{ slot: 'y27', label: 'Aさん' }], isDemo: true },
    { id: '3', labels: ['運動'], devices: [{ slot: 'oura', label: 'Cさん' }], isDemo: false },
  ]
  assert.deepEqual(filterSessions(sessions, { labels: ['ホラー', '対決'] }).map(s => s.id), ['1'])
  assert.deepEqual(filterSessions(sessions, { deviceSlot: 'dual' }).map(s => s.id), ['1'])
  assert.deepEqual(filterSessions(sessions, { includeDemo: false, labels: ['ホラー'] }).map(s => s.id), ['1'])
  assert.deepEqual(filterSessions(sessions, { query: 'cさん' }).map(s => s.id), ['3'])
})

test('buildCsv and buildExportJson include wearer labels, session labels, and event markers', () => {
  const bundle = {
    session: {
      id: 'sess-1',
      app: 'main',
      isDemo: false,
      startedAt: '2026-12-01T06:00:00.000Z',
      endedAt: '2026-12-01T06:01:00.000Z',
      labels: ['ゲーム', '対決'],
      deviceLabels: { y27: 'Player 1', oura: 'Player 2' },
      devices: [
        { slot: 'y27', name: 'Y27', label: 'Player 1' },
        { slot: 'oura', name: 'Oura', label: 'Player 2' },
      ],
    },
    readings: [
      {
        id: 'r1',
        sessionId: 'sess-1',
        receivedAt: '2026-12-01T06:00:05.000Z',
        deviceSlot: 'y27',
        deviceName: 'Y27',
        deviceLabel: 'Player 1',
        labels: ['ゲーム', '対決'],
        metric: 'heartRate',
        value: 112,
        unit: 'bpm',
      },
    ],
    packets: [{ id: 'p1', sessionId: 'sess-1', hex: 'A1 03 00 10' }],
    events: [{ id: 'e1', sessionId: 'sess-1', type: 'marker', timestamp: '2026-12-01T06:00:10.000Z', message: 'ボス戦開始' }],
  }

  const csv = buildCsv([bundle])
  assert.equal(csv.startsWith('\uFEFF'), true)
  assert.match(csv, /Player 1/)
  assert.match(csv, /ゲーム\|対決/)
  assert.match(csv, /event_marker.*ボス戦開始/)

  const json = buildExportJson([bundle])
  assert.equal(json.schema, 'ble-helthtools-export/v1')
  assert.equal(json.sessionCount, 1)
  assert.equal(json.sessions[0].packets.length, 1)
  assert.deepEqual(json.sessions[0].session.labels, ['ゲーム', '対決'])
})
