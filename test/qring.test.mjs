import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseQringReply, qringRequest, recordHeartNotification } from '../dist/qring.mjs'

function frame(...payload) {
  const bytes = new Uint8Array(16)
  bytes.set(payload)
  bytes[15] = payload.reduce((sum, byte) => (sum + byte) & 255, 0)
  return new DataView(bytes.buffer)
}

test('QRing only builds the supported battery and heart rate commands', () => {
  for (const [command, prefix, checksum] of [
    ['battery', [0x03,0,0], 0x03],
    ['heartStart', [0x69,1,1], 0x6b],
    ['heartContinue', [0x69,1,3], 0x6d],
    ['heartStop', [0x6a,1,0], 0x6b],
    ['oxygenStart', [0x69,3,1], 0x6d],
    ['oxygenStop', [0x6a,3,0], 0x6d]
  ]) {
    const bytes = qringRequest(command)
    assert.equal(bytes.length, 16)
    assert.deepEqual(Array.from(bytes.slice(0,3)), prefix)
    assert.ok(bytes.slice(3,15).every(byte => byte === 0))
    assert.equal(bytes[15], checksum)
  }
  assert.throws(() => qringRequest('constructor'), TypeError)
})

test('QRing matches and validates battery responses', () => {
  const valid = frame(0x03, 64, 0)
  assert.deepEqual(parseQringReply(valid, 'battery').readings[0], {metric:'battery', value:64, unit:'%'})
  assert.equal(parseQringReply(valid,'heart').status, 'raw')
  assert.equal(parseQringReply(frame(0x03, 101, 0),'battery').status, 'invalid')
  assert.equal(parseQringReply(frame(0x03, 50, 2),'battery').status, 'invalid')
  valid.setUint8(15, 0)
  assert.equal(parseQringReply(valid,'battery').status, 'invalid')
  assert.equal(parseQringReply(new DataView(Uint8Array.of(3).buffer),'battery').status, 'invalid')
})

test('QRing distinguishes heart samples, warmup, device errors, and unrelated packets', () => {
  assert.deepEqual(parseQringReply(frame(0x69,1,0,72),'heart').readings, [{metric:'heartRate',value:72,unit:'bpm'}])
  assert.equal(parseQringReply(frame(0x69,1,0,0),'heart').status,'pending')
  assert.equal(parseQringReply(frame(0x69,1,3,0),'heart').status,'error')
  assert.equal(parseQringReply(frame(0x69,3,0,98),'heart').status,'raw')
  assert.equal(parseQringReply(frame(0x6a,1,0,0),'heart').status,'raw')
})

test('comparison summarizes notifications independently of valid BPM samples', () => {
  const result = {samples:0,samplesAfter30s:0}
  recordHeartNotification(result,'pending',280)
  recordHeartNotification(result,'ok',25_800)
  recordHeartNotification(result,'ok',30_000)
  recordHeartNotification(result,'pending',30_400)
  recordHeartNotification(result,'raw',45_000)
  assert.deepEqual(result, {
    firstNotificationMs:280,lastNotificationMs:30_400,
    firstSampleMs:25_800,lastSampleMs:30_000,samples:2,samplesAfter30s:1
  })
})

test('SpO₂ responses match the active metric and preserve pending and error states', () => {
  assert.deepEqual(parseQringReply(frame(0x69,3,0,98),'oxygen').readings, [{metric:'oxygen',value:98,unit:'%'}])
  assert.equal(parseQringReply(frame(0x69,1,0,80),'oxygen').status,'raw')
  assert.equal(parseQringReply(frame(0x69,3,0,0),'oxygen').status,'pending')
  assert.equal(parseQringReply(frame(0x69,3,0,101),'oxygen').status,'invalid')
  assert.equal(parseQringReply(frame(0x69,3,2,0),'oxygen').status,'error')
})
