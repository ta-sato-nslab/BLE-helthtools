// COLMI R02 frame layout, used as a compatibility probe for Y27.
// https://tahnok.github.io/colmi_r02_client/colmi_r02_client/real_time.html
export const QRING_SERVICE = '6e40fff0-b5a3-f393-e0a9-e50e24dcca9e'
export const QRING_WRITE = '6e400002-b5a3-f393-e0a9-e50e24dcca9e'
export const QRING_NOTIFY = '6e400003-b5a3-f393-e0a9-e50e24dcca9e'

const commands = {
  battery: [0x03],
  heartStart: [0x69, 0x01, 0x01],
  heartContinue: [0x69, 0x01, 0x03],
  heartStop: [0x6a, 0x01],
  oxygenStart: [0x69, 0x03, 0x01],
  oxygenStop: [0x6a, 0x03],
  pollStart: [0x69, 0x01, 0x00],
  heartPoll: [0x1e, 0x03],
  heartPollAscii: [0x1e, 0x33],
  streamStart: [0x69, 0x06, 0x01],
  streamStop: [0x6a, 0x06],
  heartHistory: [0x15],
  motionStart: [0xa1,0x04,0x04],
  motionStop: [0xa1,0x02]
}

function checksum(bytes) {
  return bytes.subarray(0, 15).reduce((sum, byte) => (sum + byte) & 0xff, 0)
}

export function qringRequest(command,date = new Date()) {
  if (!Object.hasOwn(commands, command)) throw new TypeError('Unknown QRing command')
  const bytes = new Uint8Array(16)
  bytes.set(commands[command])
  if (command === 'heartHistory') {
    const localDay = Date.UTC(date.getFullYear(),date.getMonth(),date.getDate()) / 1000
    new DataView(bytes.buffer).setUint32(1,localDay,true)
  }
  bytes[15] = checksum(bytes)
  return bytes
}

export function parseQringReply(view, mode) {
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
  if (mode === 'temperatureEvent' && bytes[0] === 0x73 && bytes[1] === 0x05) {
    return {status:'reply',summary:'温度イベント候補（値の形式未確認）',readings:[]}
  }
  if (mode === 'motion' && bytes[0] === 0xa1 && bytes[1] === 0x03) {
    if (bytes.length !== 16 || bytes[15] !== checksum(bytes)) {
      return {status:'invalid',summary:'加速度候補の長さまたはチェックサムが不一致',readings:[]}
    }
    const payload = Array.from(bytes.subarray(2,8),value => value.toString(16).padStart(2,'0')).join(' ')
    return {status:'reply',summary:'加速度候補（6バイト生データ）',payload,readings:[]}
  }
  if (mode === 'poll' && bytes[0] === 0x69 && bytes[1] === 1) return parseQringReply(view,'heart')
  if (mode === 'stream' && bytes[0] === 0x1e) return parseQringReply(view,'poll')
  const kind = {heart:1, oxygen:3, stream:6}[mode]
  const expected = ({battery:0x03,poll:0x1e,history:0x15})[mode] ?? (kind ? 0x69 : null)
  const result = (status, summary, readings = []) => ({status, summary, readings})
  if (bytes[0] !== expected || (kind && bytes[1] !== kind)) {
    return result('raw', 'QRing 通知')
  }
  if (bytes.length !== 16 || bytes[15] !== checksum(bytes)) {
    return result('invalid', 'QRing フレームの長さまたはチェックサムが一致しません')
  }
  if (mode === 'battery') {
    if (bytes[1] > 100 || bytes[2] > 1) return result('invalid', 'QRing 残量または充電フラグが範囲外です')
    return result('ok', 'QRing 残量 ' + bytes[1] + '%', [
      {metric:'battery', value:bytes[1], unit:'%'},
      {metric:'batteryStatus', value:bytes[2] ? '充電中' : '充電中ではない', unit:''}
    ])
  }
  if (mode === 'history') return result('reply','心拍履歴の応答フレーム')
  if (mode === 'poll') {
    const value = bytes[1]
    return value > 0 ? result('ok','QRing ポーリング心拍 ' + value + ' bpm',[{metric:'heartRate',value,unit:'bpm'}])
      : result('pending','QRing ポーリング有効値待ち')
  }
  if (bytes[2] !== 0) return result('error', 'QRing 測定エラー ' + bytes[2])
  if (bytes[3] === 0) return result('pending', 'QRing 有効値待ち')
  if (mode === 'oxygen' && bytes[3] > 100) return result('invalid', 'QRing SpO₂ が範囲外です')
  const [metric, label, unit] = mode === 'oxygen' ? ['oxygen','SpO₂','%'] : ['heartRate','心拍','bpm']
  return result('ok', 'QRing ' + label + ' ' + bytes[3] + ' ' + unit, [{metric, value:bytes[3], unit}])
}

export function recordHeartNotification(result, status, elapsedMs) {
  if (status !== 'ok' && status !== 'pending') return
  result.firstNotificationMs ??= elapsedMs
  result.lastNotificationMs = elapsedMs
  if (status === 'ok') {
    result.firstSampleMs ??= elapsedMs
    result.lastSampleMs = elapsedMs
    result.samples++
    if (elapsedMs >= 30_000) result.samplesAfter30s++
  }
}

/**
 * QRing / COLMI R02 系の加速度フレーム（A1 03）から 12-bit 符号付き 3軸 (x, y, z) を抽出する。
 * 配置: [2..3]=Y, [4..5]=Z, [6..7]=X（各 12-bit 2の補数 -2048..2047）
 */
export function parseQringMotionAxes(view) {
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
  if (bytes.length !== 16 || bytes[0] !== 0xa1 || bytes[1] !== 0x03 || bytes[15] !== checksum(bytes)) {
    return null
  }
  const signed12 = (hi, lo) => {
    const raw = ((hi << 4) | (lo & 0x0f)) & 0x0fff
    return raw & 0x800 ? raw - 0x1000 : raw
  }
  return {
    y: signed12(bytes[2], bytes[3]),
    z: signed12(bytes[4], bytes[5]),
    x: signed12(bytes[6], bytes[7]),
  }
}
