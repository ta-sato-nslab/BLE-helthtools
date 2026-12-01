import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import { authenticateFrame, batteryInfo, decodeFrames, eventTime, firmwareInfo, heartSample,
  temperatureReadings, temperatureRequest } from '../dist/oura-protocol.mjs'

function view(hex) {
  const bytes = Buffer.from(hex,'hex')
  return new DataView(bytes.buffer,bytes.byteOffset,bytes.length)
}

test('Oura TLV frames use declared lengths and accept multiple complete notifications', () => {
  const result = decodeFrames(view('091202000003040301000105000cffeeddccbbaa0d0659000001f00f2f12'))
  assert.equal(result.length,2)
  assert.deepEqual(firmwareInfo(result[0]),{api:'2.0.0',firmware:'3.4.3',bootloader:'1.0.1',bluetooth:'5.0.12'})
  assert.equal(batteryInfo(result[1]).percent,89)
  assert.equal(decodeFrames(view('2f01')).length,0)
})

test('Oura app authentication matches one-block AES-ECB for a 15-byte nonce', async () => {
  const key = Buffer.from('000102030405060708090a0b0c0d0e0f','hex')
  const nonce = Buffer.from('102030405060708090a0b0c0d0e0f0','hex')
  const cipher = createCipheriv('aes-128-ecb',key,null)
  const expected = Buffer.concat([cipher.update(nonce),cipher.final()])
  const packet = await authenticateFrame(key,nonce)
  assert.deepEqual(Buffer.from(packet),Buffer.concat([Buffer.from([0x2f,0x11,0x2d]),expected]))
  await assert.rejects(authenticateFrame(key,nonce.subarray(0,10)))
})

test('Oura heart records must have a valid daytime IBI before decoding BPM', () => {
  assert.deepEqual(heartSample(decodeFrames(view('2f082802000200005913'))[0]),{ibiMs:857,bpm:70})
  assert.equal(heartSample(decodeFrames(view('2f082802000200005903'))[0]),null)
  assert.equal(heartSample(decodeFrames(view('2f082803000200005913'))[0]),null)
})

test('Oura temperature uses bounded, cursor-addressed reads and keeps raw time', () => {
  assert.equal(Buffer.from(temperatureRequest(0x76543210)).toString('hex'),'10091032547620ffffffff')
  const [frame] = decodeFrames(view('4606785634126c0d'))
  assert.equal(eventTime(frame),0x12345678)
  assert.deepEqual(temperatureReadings(frame),[{tag:0x46,ringTimeDs:0x12345678,index:0,celsius:34.36}])
  assert.deepEqual(temperatureReadings(decodeFrames(view('460678563412ff7f'))[0]),[])
})

test('Oura lab verifies the existing key, samples heart rate, restores mode, and reads temperature', async t => {
  const {mountOuraLab} = await import('../dist/oura-lab.mjs')
  const {OURA_SERVICE,OURA_WRITE,OURA_NOTIFY} = await import('../dist/oura-protocol.mjs')
  const fields = new Map()
  const get = id => {
    if (!fields.has(id)) fields.set(id,{dataset:{},value:'',addEventListener(){},replaceChildren(){}})
    return fields.get(id)
  }
  const receiver = new EventTarget()
  receiver.startNotifications = async () => {}
  const transmit = hex => {
    receiver.value = view(hex)
    receiver.dispatchEvent(new Event('characteristicvaluechanged'))
  }
  const written = []
  const writer = {properties:{write:true},async writeValueWithResponse(bytes) {
    const command = Buffer.from(bytes).toString('hex')
    written.push(command)
    if (command === '0803000000') transmit('091202000003040301000105000cffeeddccbbaa')
    else if (command === '0c00') transmit('0d0659000001f00f')
    else if (command === '2f012b') transmit('2f102c102030405060708090a0b0c0d0e0f0')
    else if (command.startsWith('2f112d')) transmit('2f022e00')
    else if (command === '2f03220203' || command === '2f03220201') transmit('2f03230200')
    else if (command.startsWith('1009')) transmit('4606785634126c0d1100')
    else throw new Error('Unexpected command')
  }}
  const device = new EventTarget()
  device.gatt = {
    connected:false,async connect() { this.connected = true; return this },
    async getPrimaryService(uuid) {
      assert.equal(uuid,OURA_SERVICE)
      return {async getCharacteristic(uuid) { return {[OURA_WRITE]:writer,[OURA_NOTIFY]:receiver}[uuid] }}
    }
  }
  const doc = {hidden:false,getElementById:get,addEventListener(){},createElement:()=>({})}
  for (const [key,value] of Object.entries({document:doc,self:doc,top:doc,isSecureContext:true,navigator:{bluetooth:{
    async requestDevice(options) { assert.equal(options.filters[0].services[0],OURA_SERVICE); return device }
  }}})) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis,key)
    Object.defineProperty(globalThis,key,{configurable:true,writable:true,value})
    t.after(() => descriptor ? Object.defineProperty(globalThis,key,descriptor) : delete globalThis[key])
  }
  const lab = mountOuraLab()
  await lab.connect()
  await lab.identify()
  await lab.readBattery()
  assert.equal(lab.battery.percent,89)
  get('oura-key').value = '000102030405060708090a0b0c0d0e0f'
  await lab.authenticate()
  assert.equal(get('oura-key').value,'')
  assert.equal(lab.authenticated,true)
  get('oura-duration').value = '30'
  await lab.startHeart()
  try { transmit('2f082802000200005913') }
  finally { await lab.stopHeart('手動停止') }
  await lab.readTemperature()
  const report = lab.report()
  assert.equal(report.measurement.samples[0].bpm,70)
  assert.equal(report.temperature[0].celsius,34.36)
  assert.deepEqual(written.slice(-3),['2f03220203','2f03220201','10090000000020ffffffff'])
  assert.ok(!JSON.stringify(report).includes('00010203'))
  assert.deepEqual(Object.keys(report.packets).filter(tag=>['2F 2C','2F 2E'].includes(tag)),[])
})
