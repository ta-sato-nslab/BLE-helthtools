// Wire formats referenced from open_oura (MIT), rev e57c43ce5fe0cf9a646afa790bda3731be767507.
export const OURA_SERVICE = '98ed0001-a541-11e4-b6a0-0002a5d5c51b'
export const OURA_WRITE = '98ed0002-a541-11e4-b6a0-0002a5d5c51b'
export const OURA_NOTIFY = '98ed0003-a541-11e4-b6a0-0002a5d5c51b'

export const commands = {
  firmware: [0x08,0x03,0,0,0],
  battery: [0x0c,0x00],
  nonce: [0x2f,0x01,0x2b],
  heartStatus: [0x2f,0x02,0x20,0x02],
  heartSubscribe: [0x2f,0x03,0x26,0x02,0x02],
  heartUnsubscribe: [0x2f,0x03,0x26,0x02,0x00],
  heartStart: [0x2f,0x03,0x22,0x02,0x03],
  heartStop: [0x2f,0x03,0x22,0x02,0x01],
  acmStop: [0x06,0x04,0x00,0x00,0x00,0x00]
}

/** Oura リアルタイム加速度ストリーム（ACM, bitmask=0x20）開始コマンドを生成する */
export function acmStartRequest(maxDurationMin = 10, delay = 0) {
  const mins = Math.max(1, Math.min(60, Math.floor(maxDurationMin)))
  const cmd = new Uint8Array([0x06, 0x07, 0x20, 0x00, 0x00, 0x00, 0x00, 0x00, delay & 0xff])
  new DataView(cmd.buffer).setUint16(6, mins, true)
  return cmd
}

/** Oura ACM 通知フレーム（tag 0x33）から 1〜2 件の 3軸サンプル (x, y, z: i16 LE) をデコードする */
export function parseAcmFrame(view) {
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
  if (bytes.length < 10 || bytes[0] !== 0x33) return []
  const dv = new DataView(view.buffer, view.byteOffset, view.byteLength)
  const samples = [{
    x: dv.getInt16(4, true),
    y: dv.getInt16(6, true),
    z: dv.getInt16(8, true),
  }]
  if (bytes.length >= 16) {
    samples.push({
      x: dv.getInt16(10, true),
      y: dv.getInt16(12, true),
      z: dv.getInt16(14, true),
    })
  }
  return samples
}

export function decodeFrames(view) {
  const bytes = new Uint8Array(view.buffer,view.byteOffset,view.byteLength)
  const frames = []
  for (let offset = 0; offset + 2 <= bytes.length;) {
    const end = offset + 2 + bytes[offset + 1]
    if (end > bytes.length) break
    const tag = bytes[offset]
    const payload = bytes.subarray(offset + 2,end)
    frames.push({tag,payload,subtag:tag === 0x2f ? payload[0] : undefined})
    offset = end
  }
  return frames
}

export function firmwareInfo({payload}) {
  if (payload.length < 18) throw new Error('機器情報の形式が一致しません。')
  return {api:payload.slice(0,3).join('.'),firmware:payload.slice(3,6).join('.'),
    bootloader:payload.slice(6,9).join('.'),bluetooth:payload.slice(9,12).join('.')}
}

export function batteryInfo({payload}) {
  if (payload.length < 3 || payload[0] > 100) throw new Error('電池応答の形式が一致しません。')
  return {percent:payload[0],chargingProgress:payload[1],recommended:payload[2] === 1}
}

export function heartSample({subtag,payload}) {
  if (subtag !== 0x28 || payload.length < 8 || payload[1] !== 2) return null
  const word = payload[6] | (payload[7] << 8)
  const ibiMs = word & 0xfff
  if (word >>> 12 !== 1 || ibiMs < 300 || ibiMs > 2000) return null
  return {ibiMs,bpm:Math.floor(60_000 / ibiMs)}
}

export function registerKeyFrame(key) {
  if (key.length !== 16) throw new Error('認証キーは16バイトです。')
  return Uint8Array.of(0x24,0x10,...key)
}

export async function authenticateFrame(key,nonce) {
  if (key.length !== 16 || nonce.length !== 15) throw new Error('認証キーまたはチャレンジの長さが不正です。')
  // With a zero IV, the first CBC block is AES applied to the single PKCS#7-padded nonce block.
  const aes = await crypto.subtle.importKey('raw',key,'AES-CBC',false,['encrypt'])
  const encrypted = await crypto.subtle.encrypt({name:'AES-CBC',iv:new Uint8Array(16)},aes,nonce)
  return Uint8Array.of(0x2f,0x11,0x2d,...new Uint8Array(encrypted).subarray(0,16))
}

export function temperatureRequest(cursor) {
  const command = Uint8Array.of(0x10,9,0,0,0,0,32,255,255,255,255)
  new DataView(command.buffer).setUint32(2,cursor,true)
  return command
}

export function eventTime({payload}) {
  if (payload.length < 4) return null
  return new DataView(payload.buffer,payload.byteOffset,4).getUint32(0,true)
}

export function temperatureReadings(frame) {
  const {tag,payload} = frame
  if (![0x46,0x69,0x75].includes(tag) || payload.length < 6 || payload.length % 2) return []
  const body = new DataView(payload.buffer,payload.byteOffset + 4,payload.length - 4)
  const values = []
  for (let offset = 0; offset < body.byteLength; offset += 2) {
    const value = body.getInt16(offset,true) / 100
    if (value < -40 || value > 85) return []
    values.push({tag,ringTimeDs:eventTime(frame),index:offset / 2,celsius:value})
  }
  return values
}
