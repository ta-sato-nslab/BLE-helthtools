import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runSuiteTrial, suiteTrials } from '../dist/qring-suite.mjs'
import { parseQringReply, qringRequest } from '../dist/qring.mjs'

function frame(...payload) {
  const bytes = new Uint8Array(16)
  bytes.set(payload)
  bytes[15] = payload.reduce((sum, byte) => (sum + byte) & 255, 0)
  return new DataView(bytes.buffer)
}

test('all probes have explicit commands and only measurement probes send stop', () => {
  for (const trial of suiteTrials) {
    for (const cmd of [trial.start,trial.stop,trial.extra].filter(Boolean)) {
      const packet = qringRequest(cmd)
      assert.equal(packet.byteLength,16)
      assert.equal(packet[15],packet.slice(0,15).reduce((a,b) => (a + b) & 255,0))
    }
  }
  assert.deepEqual(Array.from(qringRequest('heartPoll').slice(0,2)),[0x1e,0x03])
  assert.deepEqual(Array.from(qringRequest('heartPollAscii').slice(0,2)),[0x1e,0x33])
  const request = new DataView(qringRequest('heartHistory',new Date(2026,11,1,14)).buffer)
  assert.equal(request.getUint32(1,true),Date.UTC(2026,11,1) / 1000)
})

test('suite handles verified poll and stream layouts and retains history without inferring values', () => {
  assert.equal(parseQringReply(frame(0x1e,81),'poll').readings[0].value,81)
  assert.equal(parseQringReply(frame(0x69,1,0,82),'poll').readings[0].value,82)
  assert.equal(parseQringReply(frame(0x69,6,0,83),'stream').readings[0].value,83)
  assert.equal(parseQringReply(frame(0x1e,0),'poll').status,'pending')
  assert.equal(parseQringReply(frame(0x15,0,10),'history').status,'reply')
})

function resultRow() {
  return {status:'未実施',frames:{},valueFrames:{},responses:0,invalid:0,samples:0,after30:0,after45:0,maxGap:0,extraSent:0}
}
test('poll test counts late values and sends stop after the time limit', async () => {
  let elapsed = 0, receiver
  const sent = []
  const row = resultRow()
  const spec = suiteTrials.find(item => item.extra === 'heartPoll')
  await runSuiteTrial(spec,row,{signal:new AbortController().signal,clock:() => elapsed,wait:async ms => { elapsed += ms },
    send:async cmd => {
      sent.push(cmd)
      if (cmd === 'heartPoll') receiver(parseQringReply(frame(0x1e,elapsed >= 25_000 ? 80 : 0),'poll'),'1E 50')
    },
    listen:fn => { receiver = fn; return () => {receiver = null} },onUpdate() {}
  })
  assert.equal(sent.at(-1),'heartStop')
  assert.equal(receiver,null)
  assert.equal(row.extraSent,59)
  assert.equal(row.firstValue,25_000)
  assert.equal(row.lastValue,59_000)
  assert.equal(row.after30,30)
  assert.equal(row.after45,15)
  assert.equal(row.maxGap,1000)
  assert.equal(row.valueFrames['1E'],35)
})

test('interruption prevents extra commands and still attempts to stop measurement', async () => {
  const controller = new AbortController()
  const sent = []
  const row = resultRow()
  await runSuiteTrial(suiteTrials[2],row,{signal:controller.signal,clock:() => 0,
    wait:async () => controller.abort(),send:async cmd => {sent.push(cmd)},listen:() => () => {},onUpdate() {} })
  assert.deepEqual(sent,['heartStart','heartStop'])
  assert.equal(row.status,'中断')
})

test('sensor probes retain temperature candidate and reject invalid acceleration frames', () => {
  assert.equal(parseQringReply(frame(0x73,5,77),'temperatureEvent').status,'reply')
  assert.equal(parseQringReply(frame(0x73,1),'temperatureEvent').status,'raw')
  assert.deepEqual(Array.from(qringRequest('motionStart').slice(0,3)),[0xa1,0x04,0x04])
  const motion = frame(0xa1,0x03,1,2,3,4,5,6)
  assert.equal(parseQringReply(motion,'motion').payload,'01 02 03 04 05 06')
  assert.equal(parseQringReply(frame(0xa1,0x01),'motion').status,'raw')
  motion.setUint8(15,0)
  assert.equal(parseQringReply(motion,'motion').status,'invalid')
})

test('motion trial keeps rest and movement counts separate and sends stop', async () => {
  let elapsed = 0, receiver, moving = false
  const row = {...resultRow(),motion:{rest:{count:0,changes:0},motion:{count:0,changes:0}}}
  const sent = []
  await runSuiteTrial({mode:'motion',start:'motionStart',stop:'motionStop',duration:24_000,motionAt:12_000},row,{
    signal:new AbortController().signal,clock:() => elapsed,send:async cmd => {sent.push(cmd)},
    listen:fn => {receiver = fn; return () => {receiver = null}},
    wait:async ms => {
      for (let n = 1; n <= 2; n++) {
        elapsed += 1000
        receiver({status:'reply',payload:moving ? String(n) : '0'},'A1 03')
      }
      elapsed += ms - 2000
    },
    onUpdate() { moving = row.phase === 'motion' }
  })
  assert.deepEqual(sent,['motionStart','motionStop'])
  assert.equal(row.motion.rest.changes,0)
  assert.equal(row.motion.motion.changes,1)
  assert.equal(row.responses,4)
  assert.equal(row.status,'加速度候補あり・軸未確定')
})
