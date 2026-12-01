// COLMI R02 frame layout, used as a compatibility probe for Y27.
// https://tahnok.github.io/colmi_r02_client/colmi_r02_client/real_time.html
export const QRING_SERVICE = '6e40fff0-b5a3-f393-e0a9-e50e24dcca9e'
export const QRING_WRITE = '6e400002-b5a3-f393-e0a9-e50e24dcca9e'
export const QRING_NOTIFY = '6e400003-b5a3-f393-e0a9-e50e24dcca9e'

const commands = {
  battery: [0x03],
  heartStart: [0x69, 0x01, 0x01],
  heartContinue: [0x69, 0x01, 0x03],
  heartStop: [0x6a, 0x01]
}

function checksum(bytes) {
  return bytes.subarray(0, 15).reduce((sum, byte) => (sum + byte) & 0xff, 0)
}

export function qringRequest(command) {
  if (!Object.hasOwn(commands, command)) throw new TypeError('Unknown QRing command')
  const bytes = new Uint8Array(16)
  bytes.set(commands[command])
  bytes[15] = checksum(bytes)
  return bytes
}

export function parseQringReply(view, mode) {
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
  const expected = mode === 'battery' ? 0x03 : mode === 'heart' ? 0x69 : null
  const result = (status, summary, readings = []) => ({status, summary, readings})
  if (bytes[0] !== expected || (mode === 'heart' && bytes[1] !== 1)) {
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
  if (bytes[2] !== 0) return result('error', 'QRing 測定エラー ' + bytes[2])
  if (bytes[3] === 0) return result('pending', 'QRing 心拍測定中')
  return result('ok', 'QRing 心拍 ' + bytes[3] + ' bpm', [{metric:'heartRate', value:bytes[3], unit:'bpm'}])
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
