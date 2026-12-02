import test from 'node:test'
import assert from 'node:assert/strict'
import { MotionTracker } from '../dist/motion-tracker.mjs'
import { parseQringMotionAxes } from '../dist/qring.mjs'
import { acmStartRequest, parseAcmFrame } from '../dist/oura-protocol.mjs'

function qringFrame(bytes) {
  const arr = new Uint8Array(16)
  arr.set(bytes)
  arr[15] = arr.subarray(0, 15).reduce((s, b) => (s + b) & 0xff, 0)
  return new DataView(arr.buffer)
}

test('parseQringMotionAxes decodes 12-bit signed X/Y/Z and rejects invalid checksum', () => {
  // Y = +512 (0x200 -> hi=0x20, lo=0x00), Z = -512 (0xE00 -> hi=0xE0, lo=0x00), X = -1 (0xFFF -> hi=0xFF, lo=0x0F)
  const view = qringFrame([0xa1, 0x03, 0x20, 0x00, 0xe0, 0x00, 0xff, 0x0f])
  assert.deepEqual(parseQringMotionAxes(view), { x: -1, y: 512, z: -512 })

  const bad = new Uint8Array(view.buffer.slice(0))
  bad[15] ^= 0xff
  assert.equal(parseQringMotionAxes(new DataView(bad.buffer)), null)
})

test('Oura ACM start command and 0x33 frame parser match open_oura wire format', () => {
  const cmd = acmStartRequest(1, 0)
  assert.deepEqual(Array.from(cmd), [0x06, 0x07, 0x20, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00])

  // 2サンプル: (1, -2, 1000) と (4, 5, -6)
  const raw = new Uint8Array([
    0x33, 0x0c, 0x32, 0x01,
    0x01, 0x00, 0xfe, 0xff, 0xe8, 0x03,
    0x04, 0x00, 0x05, 0x00, 0xfa, 0xff,
  ])
  const samples = parseAcmFrame(new DataView(raw.buffer))
  assert.deepEqual(samples, [
    { x: 1, y: -2, z: 1000 },
    { x: 4, y: 5, z: -6 },
  ])
})

test('MotionTracker auto-calibrates on stillness, detects tilt/direction, and recalibrates on new rest pose', () => {
  const tracker = new MotionTracker({ minSamples: 4, windowMs: 3000, recalAlpha: 0.5 })

  // 1. Z軸に重力 (512) がかかっている静止状態を4サンプル投入 → 自動較正発動
  let res
  for (let i = 0; i < 4; i++) {
    res = tracker.push(0, 0, 512, 1000 + i * 200)
  }
  assert.equal(res.calibrated, true)
  assert.equal(res.isStill, true)
  assert.equal(res.calibrationCount, 1)
  assert.equal(res.tiltDeg, 0)
  assert.equal(res.g.z, 1)

  // 2. 90度傾ける（X=512, Z=0）→ tiltDeg が約 90°
  res = tracker.push(512, 0, 0, 2000)
  assert.equal(res.isStill, false)
  assert.equal(res.tiltDeg, 90)

  // 3. 元の姿勢で上方向に強く加速（Z = +768 = +1.5G）→ verticalG > 0
  res = tracker.push(0, 0, 768, 2200)
  assert.ok(res.verticalG > 0.3)

  // 4. 新しい姿勢（X=512, Z=0）で静止し続けると自動で再キャリブレーションされる
  for (let i = 0; i < 6; i++) {
    res = tracker.push(512, 0, 0, 6000 + i * 300)
  }
  assert.equal(res.isStill, true)
  assert.ok(res.calibrationCount >= 2)
  assert.ok(res.tiltDeg < 15)
})
