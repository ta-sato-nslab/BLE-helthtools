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

test('Oura lab registers a reset ring, saves and restores keys, and keeps credentials out of diagnostics', async t => {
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
  const storage = new Map()
  let ringKey
  const storageKey = 'ble-wearable-lab:oura-key:test-ring'
  let allowSave = true
  let allowHeartSubscription = true
  const writer = {properties:{write:true},async writeValueWithResponse(bytes) {
    const command = Buffer.from(bytes).toString('hex')
    written.push(command)
    if (command === '0803000000') transmit('091202000003040301000105000cffeeddccbbaa')
    else if (command === '0c00') transmit('0d0659000001f00f')
    else if (command.startsWith('2410')) {
      ringKey = command.slice(4)
      assert.deepEqual(JSON.parse(storage.get(storageKey)),{key:ringKey,verified:false})
      transmit('250100')
    }
    else if (command === '2f012b') transmit('2f102c102030405060708090a0b0c0d0e0f0')
    else if (command.startsWith('2f112d')) transmit('2f022e00')
    else if (command === '2f022002') transmit('2f06210201110200')
    else if (command === '2f03260202') {
      transmit(allowHeartSubscription ? '2f03270200' : '2f03270201')
      if (allowHeartSubscription) transmit('2f082802000200005903')
    }
    else if (command === '2f03260200') transmit('2f03270200')
    else if (command === '2f03220203' || command === '2f03220201') transmit('2f03230200')
    else if (command.startsWith('1009')) transmit('4606785634126c0d1100')
    else throw new Error('Unexpected command')
  }}
  const device = new EventTarget()
  device.id = 'test-ring'
  device.gatt = {
    connected:false,async connect() { this.connected = true; return this },
    async getPrimaryService(uuid) {
      assert.equal(uuid,OURA_SERVICE)
      return {async getCharacteristic(uuid) { return {[OURA_WRITE]:writer,[OURA_NOTIFY]:receiver}[uuid] }}
    }
  }
  const doc = {hidden:false,getElementById:get,addEventListener(){},body:{append(){}},createElement:()=>({click(){},remove(){}})}
  for (const [key,value] of Object.entries({document:doc,self:doc,top:doc,isSecureContext:true,localStorage:{
    getItem:key => storage.get(key) ?? null,
    setItem(key,value) { if (!allowSave) throw new Error('storage unavailable'); storage.set(key,value) }
  },navigator:{bluetooth:{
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
  await lab.register()
  assert.ok(!ringKey)
  get('oura-reset-confirm').checked = true
  allowSave = false
  await assert.rejects(lab.register(),/ローカルストレージ/)
  assert.ok(!ringKey)
  allowSave = true
  get('oura-reset-confirm').checked = true
  await lab.register()
  assert.match(ringKey,/^[a-f0-9]{32}$/)
  assert.deepEqual(JSON.parse(storage.get(storageKey)),{key:ringKey,verified:true})
  const originalCreateUrl = URL.createObjectURL
  let exported
  URL.createObjectURL = blob => { exported = blob; return originalCreateUrl(blob) }
  try { lab.exportKey() } finally { URL.createObjectURL = originalCreateUrl }
  assert.equal(JSON.parse(await exported.text()).key,ringKey)
  lab.disconnected()
  const reopened = mountOuraLab()
  await reopened.connect()
  assert.deepEqual(reopened.savedKey,{key:ringKey,verified:true})
  get('oura-remember').checked = true
  await reopened.authenticate(reopened.savedKey.key)
  storage.delete(storageKey)
  await reopened.importKey(exported)
  assert.deepEqual(JSON.parse(storage.get(storageKey)),{key:ringKey,verified:true})
  await assert.rejects(reopened.importKey(new Blob(['{"key":false}'])),/有効なOura/)
  reopened.disconnected()
  await lab.connect()
  await lab.authenticate(lab.savedKey.key)
  assert.equal(get('oura-key').value,'')
  assert.equal(lab.authenticated,true)
  get('oura-duration').value = '30'
  allowHeartSubscription = false
  await assert.rejects(lab.startHeart(),/購読を受理しません/)
  assert.equal(lab.trial.active,false)
  assert.deepEqual(written.slice(-2),['2f03260200','2f03220201'])
  allowHeartSubscription = true
  await lab.startHeart()
  try { transmit('2f082802000200005913') }
  finally { await lab.stopHeart('手動停止') }
  await lab.readTemperature()
  const report = lab.report()
  assert.equal(report.measurement.samples[0].bpm,70)
  assert.equal(report.measurement.notificationCount,2)
  assert.equal(report.measurement.samples.length,1)
  assert.equal(report.measurement.featureStatus,'01 11 02 00')
  assert.equal(report.measurement.subscribed,true)
  assert.equal(report.temperature[0].celsius,34.36)
  assert.deepEqual(written.slice(-6),[
    '2f022002','2f03220203','2f03260202','2f03260200','2f03220201','10090000000020ffffffff'
  ])
  assert.ok(!JSON.stringify(report).includes(ringKey))
  assert.deepEqual(Object.keys(report.packets).filter(tag=>['25','2F 2C','2F 2E'].includes(tag)),[])
})
