// Y27 / QRing と Oura Ring Gen3 の2台同時接続・リアルタイム計測を統合管理するハブ
// 既存プロトコルモジュール（qring.mjs, oura-protocol.mjs, protocol.mjs）をそのまま利用する

import { parsePacket, uuid } from './protocol.mjs'
import {
  QRING_SERVICE,
  QRING_WRITE,
  QRING_NOTIFY,
  parseQringReply,
  parseQringMotionAxes,
  qringRequest,
} from './qring.mjs'
import {
  OURA_SERVICE,
  OURA_WRITE,
  OURA_NOTIFY,
  commands as ouraCommands,
  acmStartRequest,
  parseAcmFrame,
  decodeFrames,
  firmwareInfo,
  batteryInfo,
  heartSample,
  authenticateFrame,
  registerKeyFrame,
  temperatureRequest,
  temperatureReadings,
} from './oura-protocol.mjs'
import { MotionTracker } from './motion-tracker.mjs'

const STANDARD_SERVICES = [0x180d, 0x180f, 0x180a, 0x1822, 0x1809, 0x181a].map(v => uuid(v))
const QRING_BIG_DATA = 'de5bf728-d711-4e47-af26-65e3012a5dc7'
const OURA_KEY_PREFIX = 'ble-wearable-lab:oura-key:'

const hexByte = v => v.toString(16).padStart(2, '0').toUpperCase()
const bytesToHex = bytes => Array.from(bytes, hexByte).join(' ')
const validOuraKey = v => typeof v === 'string' && /^[a-f0-9]{32}$/i.test(v)
const authRequired = frame => frame.subtag === 0x2f && frame.payload[1] === 1

/**
 * Y27 / QRing（＋標準BLEフォールバック）コントローラ
 */
class Y27Controller {
  constructor(hub) {
    this.hub = hub
    this.slot = 'y27'
    this.device = null
    this.server = null
    this.writer = null
    this.notifier = null
    this.standardSubs = []
    this.state = 'idle' // idle | connecting | connected | disconnected | demo
    this.activeModes = new Set() // 'stream' | 'oxygen' | 'motion'
    this.battery = null
    this.batteryStatus = null
    this.info = {}
    this.motionTracker = new MotionTracker({ minSamples: 4, windowMs: 3500 })
    this.onNotify = event => this.handleNotify(event.target.value)
    this.onDisconnect = () => this.handleDisconnect()
  }

  get connected() {
    return this.state === 'connected' || this.state === 'demo'
  }

  get isReal() {
    return this.state === 'connected' && !!this.device?.gatt?.connected
  }

  get name() {
    if (this.state === 'demo') return 'Y27 (デモ)'
    return this.device?.name || (this.device ? 'Y27 / BLE機器' : '未接続')
  }

  async connect() {
    if (!navigator.bluetooth) throw new Error('このブラウザーは Web Bluetooth に対応していません。')
    this.state = 'connecting'
    this.hub.emitState()
    try {
      const optionalServices = [...new Set([QRING_SERVICE, QRING_BIG_DATA, ...STANDARD_SERVICES])]
      const device = await navigator.bluetooth.requestDevice({
        acceptAllDevices: true,
        optionalServices,
      })
      if (this.device) this.device.removeEventListener('gattserverdisconnected', this.onDisconnect)
      this.device = device
      this.device.addEventListener('gattserverdisconnected', this.onDisconnect)
      await this.openGatt()
    } catch (error) {
      this.state = this.device ? 'disconnected' : 'idle'
      this.hub.emitState()
      throw error
    }
  }

  async reconnect() {
    if (!this.device) throw new Error('再接続する Y27 デバイスがありません。')
    this.state = 'connecting'
    this.hub.emitState()
    try {
      await this.openGatt()
    } catch (error) {
      this.state = 'disconnected'
      this.hub.emitState()
      throw error
    }
  }

  async openGatt() {
    this.server = await this.device.gatt.connect()
    this.writer = null
    this.notifier = null
    this.standardSubs = []
    this.activeModes.clear()

    // QRing サービスの接続を試行
    try {
      const service = await this.server.getPrimaryService(QRING_SERVICE)
      this.writer = await service.getCharacteristic(QRING_WRITE)
      this.notifier = await service.getCharacteristic(QRING_NOTIFY)
      this.notifier.addEventListener('characteristicvaluechanged', this.onNotify)
      await this.notifier.startNotifications()
    } catch {
      // QRing 非対応なら標準 BLE 心拍/電池へフォールバック
      await this.attachStandardServices()
    }

    // 標準 Device Info / Battery があれば補完取得
    await this.readStandardInfo().catch(() => {})

    this.state = 'connected'
    this.hub.emitEvent(this.slot, 'connected', `${this.name} に接続`)
    this.hub.emitState()

    // QRing なら電池残量を最初に問い合わせ
    if (this.writer) {
      await this.readBattery().catch(() => {})
    }
  }

  async attachStandardServices() {
    let attached = false
    try {
      const hrSvc = await this.server.getPrimaryService(uuid('180d'))
      const hrChar = await hrSvc.getCharacteristic(uuid('2a37'))
      const handler = ev => {
        const parsed = parsePacket('180d', '2a37', ev.target.value)
        const raw = new Uint8Array(ev.target.value.buffer, ev.target.value.byteOffset, ev.target.value.byteLength)
        this.hub.emitPacket(this.slot, 'rx', '2a37', bytesToHex(raw), parsed.summary)
        for (const r of parsed.readings) {
          this.hub.emitReading(this.slot, r.metric, r.value, r.unit)
        }
      }
      hrChar.addEventListener('characteristicvaluechanged', handler)
      await hrChar.startNotifications()
      this.standardSubs.push({ char: hrChar, handler })
      this.activeModes.add('stream')
      attached = true
    } catch { /* no standard HR */ }

    if (!attached) {
      throw new Error('QRing サービスまたは標準心拍サービスが見つかりませんでした。公式アプリ側の接続を解除して再度お試しください。')
    }
  }

  async readStandardInfo() {
    try {
      const batSvc = await this.server.getPrimaryService(uuid('180f'))
      const batChar = await batSvc.getCharacteristic(uuid('2a19'))
      const val = await batChar.readValue()
      const parsed = parsePacket('180f', '2a19', val)
      for (const r of parsed.readings) {
        if (r.metric === 'battery') {
          this.battery = r.value
          this.hub.emitReading(this.slot, 'battery', r.value, '%')
        }
      }
    } catch { /* optional */ }
  }

  async writeCommand(commandName) {
    if (!this.isReal || !this.writer) {
      if (this.state === 'demo') return
      throw new Error('Y27 に接続されていません。')
    }
    const frame = qringRequest(commandName)
    this.hub.emitPacket(this.slot, 'tx', QRING_WRITE, bytesToHex(frame), `QRing ${commandName}`)
    if (this.writer.properties.writeWithoutResponse) {
      await this.writer.writeValueWithoutResponse(frame)
    } else {
      await this.writer.writeValueWithResponse(frame)
    }
  }

  async readBattery() {
    if (this.state === 'demo') {
      this.battery = 86
      this.batteryStatus = '充電中ではない'
      this.hub.emitReading(this.slot, 'battery', 86, '%')
      this.hub.emitState()
      return
    }
    await this.writeCommand('battery')
  }

  async startStream() {
    if (this.state === 'demo') {
      this.activeModes.add('stream')
      this.hub.emitState()
      return
    }
    this.activeModes.add('stream')
    await this.writeCommand('streamStart')
    this.hub.emitEvent(this.slot, 'measure', 'リアルタイム心拍を開始')
    this.hub.emitState()
  }

  async stopStream() {
    this.activeModes.delete('stream')
    if (this.isReal && this.writer) {
      await this.writeCommand('streamStop').catch(() => {})
    }
    this.hub.emitState()
  }

  async startOxygen() {
    if (this.state === 'demo') {
      this.activeModes.add('oxygen')
      this.hub.emitState()
      return
    }
    this.activeModes.add('oxygen')
    await this.writeCommand('oxygenStart')
    this.hub.emitEvent(this.slot, 'measure', 'SpO₂測定を開始')
    this.hub.emitState()
  }

  async stopOxygen() {
    this.activeModes.delete('oxygen')
    if (this.isReal && this.writer) {
      await this.writeCommand('oxygenStop').catch(() => {})
    }
    this.hub.emitState()
  }

  async startMotion() {
    if (this.state === 'demo') {
      this.activeModes.add('motion')
      this.hub.emitState()
      return
    }
    this.activeModes.add('motion')
    await this.writeCommand('motionStart')
    this.hub.emitEvent(this.slot, 'measure', '加速度生データ受信を開始')
    this.hub.emitState()
  }

  async stopMotion() {
    this.activeModes.delete('motion')
    if (this.isReal && this.writer) {
      await this.writeCommand('motionStop').catch(() => {})
    }
    this.hub.emitState()
  }

  async stopAll() {
    const tasks = []
    if (this.activeModes.has('stream')) tasks.push(this.stopStream())
    if (this.activeModes.has('oxygen')) tasks.push(this.stopOxygen())
    if (this.activeModes.has('motion')) tasks.push(this.stopMotion())
    await Promise.allSettled(tasks)
  }

  handleNotify(view) {
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
    const hex = bytesToHex(bytes)

    // 先頭バイトからモードを自動判定して並列受信にも対応
    let mode = null
    if (bytes[0] === 0x03) mode = 'battery'
    else if (bytes[0] === 0x69 && bytes[1] === 0x06) mode = 'stream'
    else if (bytes[0] === 0x69 && bytes[1] === 0x01) mode = 'heart'
    else if (bytes[0] === 0x69 && bytes[1] === 0x03) mode = 'oxygen'
    else if (bytes[0] === 0xa1 && bytes[1] === 0x03) mode = 'motion'

    if (!mode) {
      this.hub.emitPacket(this.slot, 'rx', QRING_NOTIFY, hex, 'QRing 通知')
      return
    }

    const parsed = parseQringReply(view, mode)
    this.hub.emitPacket(this.slot, 'rx', QRING_NOTIFY, hex, parsed.summary)

    if (mode === 'motion' && parsed.status === 'reply') {
      const axes = parseQringMotionAxes(view)
      if (axes) {
        const motion = this.motionTracker.push(axes.x, axes.y, axes.z, Date.now())
        this.hub.emitMotion(this.slot, motion, parsed.payload)
      }
      return
    }

    for (const r of parsed.readings) {
      if (r.metric === 'battery') this.battery = r.value
      if (r.metric === 'batteryStatus') this.batteryStatus = r.value
      this.hub.emitReading(this.slot, r.metric, r.value, r.unit)
    }
    if (mode === 'battery') this.hub.emitState()
  }

  async disconnect() {
    if (this.state === 'demo') {
      this.state = 'idle'
      this.activeModes.clear()
      this.battery = null
      this.hub.emitState()
      return
    }
    await this.stopAll().catch(() => {})
    if (this.notifier) {
      this.notifier.removeEventListener('characteristicvaluechanged', this.onNotify)
      await this.notifier.stopNotifications().catch(() => {})
    }
    for (const sub of this.standardSubs) {
      sub.char.removeEventListener('characteristicvaluechanged', sub.handler)
      await sub.char.stopNotifications().catch(() => {})
    }
    this.standardSubs = []
    if (this.device?.gatt?.connected) {
      this.device.gatt.disconnect()
    } else {
      this.handleDisconnect()
    }
  }

  handleDisconnect() {
    this.writer = null
    this.notifier = null
    this.activeModes.clear()
    this.state = this.device ? 'disconnected' : 'idle'
    this.hub.emitEvent(this.slot, 'disconnected', 'Y27 が切断されました')
    this.hub.emitState()
  }
}

/**
 * Oura Ring Gen3 コントローラ（oura-lab.mjs の認証・心拍・体温プロトコルを完全継承）
 */
class OuraController {
  constructor(hub) {
    this.hub = hub
    this.slot = 'oura'
    this.device = null
    this.writer = null
    this.receiver = null
    this.state = 'idle' // idle | connecting | connected | disconnected | demo
    this.authenticated = false
    this.savedKey = null
    this.info = null
    this.battery = null
    this.heartActive = false
    this.heartStopping = false
    this.motionActive = false
    this.motionTracker = new MotionTracker({ minSamples: 10, windowMs: 1800 })
    this.lastMotionEmitMs = 0
    this.cursor = 0
    this.pending = null
    this.onPacket = event => this.receive(event.target.value)
    this.onDisconnect = () => this.handleDisconnect()
  }

  get connected() {
    return this.state === 'connected' || this.state === 'demo'
  }

  get isReal() {
    return this.state === 'connected' && !!this.device?.gatt?.connected && !!this.writer && !!this.receiver
  }

  get name() {
    if (this.state === 'demo') return 'Oura Gen3 (デモ)'
    return this.device?.name || (this.device ? 'Oura Ring Gen3' : '未接続')
  }

  loadKey() {
    if (!this.device?.id) return null
    try {
      const item = JSON.parse(localStorage.getItem(OURA_KEY_PREFIX + this.device.id))
      if (item && validOuraKey(item.key)) return { key: item.key, verified: item.verified === true }
    } catch { /* ignore */ }
    return null
  }

  saveKey(key, verified) {
    const entry = { key: key.toLowerCase(), verified }
    if (!this.device?.id) throw new Error('リングを選び直してください。')
    localStorage.setItem(OURA_KEY_PREFIX + this.device.id, JSON.stringify(entry))
    this.savedKey = entry
  }

  exportKeyData() {
    if (!this.savedKey) return null
    return { format: 'ble-wearable-lab-oura-key', version: 1, key: this.savedKey.key }
  }

  async importKeyText(text) {
    let data
    try { data = JSON.parse(text) }
    catch { throw new Error('キーバックアップの JSON を読み取れませんでした。') }
    if (data?.format !== 'ble-wearable-lab-oura-key' || data.version !== 1 || !validOuraKey(data.key)) {
      throw new Error('有効な Oura キーバックアップではありません。')
    }
    await this.authenticate(data.key, true)
  }

  async connect({ acceptAll = false } = {}) {
    if (!navigator.bluetooth) throw new Error('このブラウザーは Web Bluetooth に対応していません。')
    this.state = 'connecting'
    this.hub.emitState()
    try {
      const options = acceptAll
        ? { acceptAllDevices: true, optionalServices: [OURA_SERVICE] }
        : { filters: [{ services: [OURA_SERVICE] }] }
      const device = await navigator.bluetooth.requestDevice(options)
      if (this.device) this.device.removeEventListener('gattserverdisconnected', this.onDisconnect)
      this.device = device
      this.savedKey = this.loadKey()
      this.authenticated = false
      this.info = null
      this.battery = null
      this.cursor = 0
      this.device.addEventListener('gattserverdisconnected', this.onDisconnect)

      const server = await device.gatt.connect()
      const service = await server.getPrimaryService(OURA_SERVICE)
      this.writer = await service.getCharacteristic(OURA_WRITE)
      this.receiver = await service.getCharacteristic(OURA_NOTIFY)
      this.receiver.addEventListener('characteristicvaluechanged', this.onPacket)
      await this.receiver.startNotifications()

      this.state = 'connected'
      this.hub.emitEvent(this.slot, 'connected', `${this.name} に接続`)
      this.hub.emitState()

      // 保存済みキーがあれば自動で認証を試行
      if (this.savedKey?.key) {
        await this.authenticate(this.savedKey.key, true).catch(() => {})
      }
      // 電池残量取得を試行
      await this.readBattery().catch(() => {})
    } catch (error) {
      this.dropLink()
      if (this.device?.gatt?.connected) this.device.gatt.disconnect()
      this.state = this.device ? 'disconnected' : 'idle'
      this.hub.emitState()
      throw error
    }
  }

  async write(command) {
    if (!this.isReal) throw new Error('Oura に接続してください。')
    const bytes = Uint8Array.from(command)
    if (this.writer.properties.write) await this.writer.writeValueWithResponse(bytes)
    else await this.writer.writeValueWithoutResponse(bytes)
  }

  request(command, match, { timeout = 5000, onFrame } = {}) {
    if (this.pending) throw new Error('別の Oura 応答を待機中です。')
    return new Promise((resolve, reject) => {
      const finish = cb => value => {
        if (this.pending !== pending) return
        clearTimeout(timer)
        this.pending = null
        cb(value)
      }
      const pending = { match, onFrame, resolve: finish(resolve), reject: finish(reject) }
      const timer = setTimeout(() => pending.reject(new Error('Oura から応答がありませんでした。')), timeout)
      this.pending = pending
      this.write(command).catch(pending.reject)
    })
  }

  receive(view) {
    // Oura リアルタイム加速度（ACM, tag 0x33）は独自長フォーマットのため専用パーサーで先に処理する
    const firstByte = view.byteLength ? view.getUint8(0) : -1
    if (firstByte === 0x33) {
      const samples = parseAcmFrame(view)
      if (samples.length) {
        const nowMs = Date.now()
        let latest = null
        for (const s of samples) {
          latest = this.motionTracker.push(s.x, s.y, s.z, nowMs)
        }
        // 高頻度（〜50Hz）のためトラッカーには全サンプルを入れ、UI・ログ発行は約10Hzにスロットル
        if (latest && nowMs - this.lastMotionEmitMs >= 100) {
          this.lastMotionEmitMs = nowMs
          const raw = new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
          this.hub.emitPacket(this.slot, 'rx', OURA_NOTIFY, bytesToHex(raw), 'Oura ACM 0x33')
          this.hub.emitMotion(this.slot, latest, bytesToHex(raw.subarray(4, Math.min(10, raw.length))))
        }
      }
      return
    }

    for (const frame of decodeFrames(view)) {
      // 認証系フレームはログに出さず応答処理のみ行う
      if (frame.tag === 0x25 || (frame.tag === 0x2f && [0x2b, 0x2c, 0x2d, 0x2e].includes(frame.subtag))) {
        if (this.pending?.match(frame)) this.pending.resolve(frame)
        continue
      }
      if (this.pending) {
        this.pending.onFrame?.(frame)
        if (this.pending?.match(frame)) this.pending.resolve(frame)
      }
      if (this.heartActive && !this.heartStopping && frame.subtag === 0x28 && frame.payload[1] === 2) {
        const sample = heartSample(frame)
        if (sample) {
          this.hub.emitReading(this.slot, 'heartRate', sample.bpm, 'bpm')
          this.hub.emitReading(this.slot, 'ibi', sample.ibiMs, 'ms')
        }
      }
    }
  }

  async authenticate(suppliedKey, remember = true) {
    if (this.state === 'demo') {
      this.authenticated = true
      this.hub.emitState()
      return
    }
    const input = String(suppliedKey ?? '').trim()
    if (!validOuraKey(input)) throw new Error('認証キーは16バイトのHEX（32桁）で入力してください。')
    const key = Uint8Array.from(input.match(/../g), b => Number.parseInt(b, 16))
    this.authenticated = false
    try {
      const challenge = await this.request(ouraCommands.nonce, f => f.subtag === 0x2c)
      const encrypted = await authenticateFrame(key, challenge.payload.subarray(1))
      try {
        const result = await this.request(encrypted, f => f.subtag === 0x2e)
        if (result.payload[1] !== 0) {
          throw new Error('リングが認証を受理しませんでした。コード ' + hexByte(result.payload[1] ?? 255))
        }
      } finally {
        encrypted.fill(0)
      }
      this.authenticated = true
      if (remember || (!this.savedKey?.verified && this.savedKey?.key === input.toLowerCase())) {
        this.saveKey(input, true)
      }
      this.hub.emitEvent(this.slot, 'auth', 'Oura アプリ認証に成功')
      this.hub.emitState()
    } finally {
      key.fill(0)
    }
  }

  async register() {
    if (!this.isReal || this.authenticated) return
    const key = this.savedKey
      ? Uint8Array.from(this.savedKey.key.match(/../g), b => Number.parseInt(b, 16))
      : crypto.getRandomValues(new Uint8Array(16))
    const input = Array.from(key, hexByte).join('')
    try {
      this.saveKey(input, false)
      const frame = registerKeyFrame(key)
      let reply
      try {
        reply = await this.request(frame, p => p.tag === 0x25 || authRequired(p))
      } finally {
        frame.fill(0)
      }
      if (authRequired(reply) || reply.payload[0] !== 0) {
        throw new Error('リングが初回登録を受理しませんでした。ファクトリーリセット直後か確認してください。')
      }
      await this.authenticate(input, true)
    } finally {
      key.fill(0)
    }
  }

  async identify() {
    if (this.state === 'demo') {
      this.info = { firmware: '2.9.0-demo', api: '2.0.0' }
      this.hub.emitState()
      return this.info
    }
    const reply = await this.request(ouraCommands.firmware, f => f.tag === 9 || authRequired(f))
    if (authRequired(reply)) throw new Error('機器情報の読み出しに認証が必要です。')
    this.info = firmwareInfo(reply)
    this.hub.emitState()
    return this.info
  }

  async readBattery() {
    if (this.state === 'demo') {
      this.battery = { percent: 74, chargingProgress: 0, recommended: false }
      this.hub.emitReading(this.slot, 'battery', 74, '%')
      this.hub.emitState()
      return this.battery
    }
    const reply = await this.request(ouraCommands.battery, f => f.tag === 0x0d || authRequired(f))
    if (authRequired(reply)) throw new Error('電池の読み出しに認証が必要です。')
    this.battery = batteryInfo(reply)
    this.hub.emitReading(this.slot, 'battery', this.battery.percent, '%')
    this.hub.emitState()
    return this.battery
  }

  heartRequest(command, subtag, timeout = 5000) {
    return this.request(
      command,
      f => (f.subtag === subtag && f.payload[1] === 2) || authRequired(f),
      { timeout }
    )
  }

  async startHeart() {
    if (this.state === 'demo') {
      this.heartActive = true
      this.hub.emitState()
      return
    }
    if (!this.authenticated) throw new Error('先に Oura のアプリ認証を行ってください。')
    if (this.heartActive) return

    const status = await this.heartRequest(ouraCommands.heartStatus, 0x21, 5000)
    if (authRequired(status) || status.payload.length < 3) throw new Error('Oura 心拍機能の状態を取得できませんでした。')

    const mode = await this.heartRequest(ouraCommands.heartStart, 0x23, 5000)
    if (authRequired(mode) || mode.payload[2] !== 0) throw new Error('Oura が心拍測定の開始を受理しませんでした。')

    const sub = await this.heartRequest(ouraCommands.heartSubscribe, 0x27, 5000)
    if (authRequired(sub) || sub.payload[2] !== 0) {
      await this.heartRequest(ouraCommands.heartStop, 0x23, 3000).catch(() => {})
      throw new Error('Oura が心拍通知の購読を受理しませんでした。')
    }

    this.heartActive = true
    this.heartStopping = false
    this.hub.emitEvent(this.slot, 'measure', 'Oura リアルタイム心拍を開始')
    this.hub.emitState()
  }

  async stopHeart() {
    if (!this.heartActive) return
    if (this.state === 'demo') {
      this.heartActive = false
      this.hub.emitState()
      return
    }
    if (this.heartStopping) return
    this.heartStopping = true
    try {
      await this.heartRequest(ouraCommands.heartUnsubscribe, 0x27, 3000).catch(() => {})
      await this.heartRequest(ouraCommands.heartStop, 0x23, 3000).catch(() => {})
    } finally {
      this.heartActive = false
      this.heartStopping = false
      this.hub.emitEvent(this.slot, 'measure', 'Oura リアルタイム心拍を停止')
      this.hub.emitState()
    }
  }

  async startMotion(maxDurationMin = 10) {
    if (this.state === 'demo') {
      this.motionActive = true
      this.hub.emitState()
      return
    }
    if (!this.authenticated) throw new Error('先に Oura のアプリ認証を行ってください。')
    if (this.motionActive) return
    this.motionTracker.resetCalibration()
    await this.write(acmStartRequest(maxDurationMin, 0))
    this.motionActive = true
    this.hub.emitEvent(this.slot, 'measure', `Oura リアルタイム加速度（ACM）を開始（最大${maxDurationMin}分）`)
    this.hub.emitState()
  }

  async stopMotion() {
    if (!this.motionActive) return
    if (this.state === 'demo') {
      this.motionActive = false
      this.hub.emitState()
      return
    }
    try {
      await this.write(ouraCommands.acmStop).catch(() => {})
    } finally {
      this.motionActive = false
      this.hub.emitEvent(this.slot, 'measure', 'Oura リアルタイム加速度（ACM）を停止')
      this.hub.emitState()
    }
  }

  async readTemperature() {
    if (this.state === 'demo') {
      const val = Math.round((36.3 + Math.random() * 0.6) * 100) / 100
      this.hub.emitReading(this.slot, 'temperature', val, '°C')
      return [{ celsius: val }]
    }
    if (!this.authenticated) throw new Error('体温取得には先に Oura のアプリ認証が必要です。')
    const found = []
    let count = 0
    await this.request(
      temperatureRequest(this.cursor),
      f => f.tag === 0x11 || authRequired(f),
      {
        timeout: 8000,
        onFrame: frame => {
          if (frame.tag === 0x11) return
          count++
          const readings = temperatureReadings(frame)
          for (const item of readings) {
            found.push(item)
            this.hub.emitReading(this.slot, 'temperature', item.celsius, '°C', {
              ringTimeDs: item.ringTimeDs,
            })
          }
        },
      }
    )
    this.cursor += count
    return found
  }

  dropLink() {
    this.device?.removeEventListener('gattserverdisconnected', this.onDisconnect)
    this.receiver?.removeEventListener('characteristicvaluechanged', this.onPacket)
    this.writer = null
    this.receiver = null
    this.authenticated = false
    this.heartActive = false
    this.heartStopping = false
    this.motionActive = false
    this.pending?.reject(new Error('Oura の BLE 接続が切れました。'))
    this.pending = null
  }

  async disconnect() {
    if (this.state === 'demo') {
      this.state = 'idle'
      this.authenticated = false
      this.heartActive = false
      this.motionActive = false
      this.battery = null
      this.hub.emitState()
      return
    }
    if (this.motionActive) await this.stopMotion().catch(() => {})
    if (this.heartActive) await this.stopHeart().catch(() => {})
    if (this.device?.gatt?.connected) {
      this.device.gatt.disconnect()
    } else {
      this.handleDisconnect()
    }
  }

  handleDisconnect() {
    this.dropLink()
    this.state = this.device ? 'disconnected' : 'idle'
    this.hub.emitEvent(this.slot, 'disconnected', 'Oura が切断されました')
    this.hub.emitState()
  }
}

/**
 * 2台同時接続ハブ（Y27 + Oura + デモシミュレーター）
 */
export class BleHub {
  constructor({ onReading, onPacket, onEvent, onStateChange } = {}) {
    this.onReading = onReading
    this.onPacket = onPacket
    this.onEvent = onEvent
    this.onStateChange = onStateChange
    this.y27 = new Y27Controller(this)
    this.oura = new OuraController(this)
    this.demoTimer = null
    this.demoTick = 0
  }

  get isDemo() {
    return this.y27.state === 'demo' || this.oura.state === 'demo'
  }

  get connectedSlots() {
    const list = []
    if (this.y27.connected) list.push('y27')
    if (this.oura.connected) list.push('oura')
    return list
  }

  emitReading(slot, metric, value, unit = '', extra = {}) {
    this.onReading?.({
      slot,
      metric,
      value,
      unit,
      receivedAt: new Date().toISOString(),
      t: Date.now(),
      ...extra,
    })
  }

  /** 重力ベース向き付き加速度データを一括発行する */
  emitMotion(slot, motion, rawHex = '') {
    if (!motion) return
    const extra = { motion, rawHex }
    this.emitReading(slot, 'motionG', motion.motionG, 'G', extra)
    this.emitReading(slot, 'tiltDeg', motion.tiltDeg, 'deg', { motion })
    this.emitReading(slot, 'verticalG', motion.verticalG, 'G', { motion })
    this.emitReading(slot, 'accelX', motion.g.x, 'G', { motion })
    this.emitReading(slot, 'accelY', motion.g.y, 'G', { motion })
    this.emitReading(slot, 'accelZ', motion.g.z, 'G', { motion })
  }

  resetMotionCalibration(slot = 'all') {
    if (slot === 'all' || slot === 'y27') this.y27.motionTracker.resetCalibration()
    if (slot === 'all' || slot === 'oura') this.oura.motionTracker.resetCalibration()
    this.emitEvent(slot, 'calibrate', '加速度の基準姿勢をリセットしました（静止で自動較正）')
  }

  emitPacket(slot, direction, characteristic, hex, summary = '') {
    this.onPacket?.({
      slot,
      direction,
      characteristic,
      hex,
      summary,
      timestamp: new Date().toISOString(),
    })
  }

  emitEvent(slot, type, message) {
    this.onEvent?.({
      slot,
      type,
      message,
      timestamp: new Date().toISOString(),
    })
  }

  emitState() {
    this.onStateChange?.()
  }

  /** 実機なしで UI・2台同時比較・記録・エクスポートを試すデモモード */
  startDemo(mode = 'dual') {
    this.stopDemo()
    this.demoTick = 0
    if (mode === 'dual' || mode === 'y27') {
      this.y27.state = 'demo'
      this.y27.battery = 86
      this.y27.activeModes.add('stream')
      this.y27.activeModes.add('motion')
      this.y27.motionTracker.resetCalibration()
      this.emitReading('y27', 'battery', 86, '%')
    }
    if (mode === 'dual' || mode === 'oura') {
      this.oura.state = 'demo'
      this.oura.authenticated = true
      this.oura.battery = { percent: 74, chargingProgress: 0, recommended: false }
      this.oura.heartActive = true
      this.oura.motionActive = true
      this.oura.motionTracker.resetCalibration()
      this.emitReading('oura', 'battery', 74, '%')
      this.emitReading('oura', 'temperature', 36.52, '°C')
    }
    this.emitEvent('all', 'demo', mode === 'dual' ? '2台同時デモモードを開始' : `${mode.toUpperCase()} デモモードを開始`)
    this.emitState()

    this.demoTimer = setInterval(() => {
      this.demoTick++
      const phase = this.demoTick * 0.22
      const nowMs = Date.now()
      // 最初の5秒間は静止状態（自動キャリブレーション発動を確認できる）→ その後ゆっくり傾き＆動き
      const cycle = this.demoTick % 20
      const isRest = cycle < 6

      if (this.y27.state === 'demo') {
        if (this.y27.activeModes.has('stream')) {
          const yBpm = Math.round(78 + Math.sin(phase) * 16 + Math.sin(phase * 2.7) * 7 + (Math.random() - 0.5) * 3)
          this.emitReading('y27', 'heartRate', Math.max(52, Math.min(148, yBpm)), 'bpm')
        }
        if (this.y27.activeModes.has('oxygen') && this.demoTick % 3 === 0) {
          const spo2 = 97 + Math.round(Math.random() * 2)
          this.emitReading('y27', 'oxygen', spo2, '%')
        }
        if (this.y27.activeModes.has('motion')) {
          const tiltRad = isRest ? 0 : Math.sin(phase * 1.1) * 0.65
          const shake = isRest ? (Math.random() - 0.5) * 8 : Math.sin(phase * 2.4) * 140
          const x = Math.round(512 * Math.sin(tiltRad) + (Math.random() - 0.5) * 6)
          const y = Math.round((isRest ? 0 : Math.cos(phase * 1.3) * 120) + (Math.random() - 0.5) * 6)
          const z = Math.round(512 * Math.cos(tiltRad) + shake)
          const motion = this.y27.motionTracker.push(x, y, z, nowMs)
          const rawHex = `demo x=${x} y=${y} z=${z}`
          this.emitMotion('y27', motion, rawHex)
        }
      }

      if (this.oura.state === 'demo') {
        if (this.oura.heartActive) {
          const oBpm = Math.round(72 + Math.cos(phase * 0.85) * 19 + Math.sin(phase * 1.9) * 8 + (Math.random() - 0.5) * 3)
          const clamped = Math.max(50, Math.min(145, oBpm))
          const ibi = Math.round(60_000 / clamped)
          this.emitReading('oura', 'heartRate', clamped, 'bpm')
          this.emitReading('oura', 'ibi', ibi, 'ms')
          if (this.demoTick % 15 === 0) {
            const temp = Math.round((36.4 + Math.sin(phase * 0.2) * 0.25) * 100) / 100
            this.emitReading('oura', 'temperature', temp, '°C')
          }
        }
        if (this.oura.motionActive) {
          const tiltRad = isRest ? 0 : Math.cos(phase * 0.9) * 0.55
          const shake = isRest ? (Math.random() - 0.5) * 15 : Math.cos(phase * 2.1) * 260
          const x = Math.round(1000 * Math.sin(tiltRad) + (Math.random() - 0.5) * 12)
          const y = Math.round((isRest ? 0 : Math.sin(phase * 1.5) * 240) + (Math.random() - 0.5) * 12)
          const z = Math.round(1000 * Math.cos(tiltRad) + shake)
          const motion = this.oura.motionTracker.push(x, y, z, nowMs)
          this.emitMotion('oura', motion, `demo x=${x} y=${y} z=${z}`)
        }
      }
    }, 1000)
  }

  stopDemo() {
    if (this.demoTimer) {
      clearInterval(this.demoTimer)
      this.demoTimer = null
    }
    if (this.y27.state === 'demo') {
      this.y27.state = 'idle'
      this.y27.activeModes.clear()
      this.y27.battery = null
    }
    if (this.oura.state === 'demo') {
      this.oura.state = 'idle'
      this.oura.authenticated = false
      this.oura.heartActive = false
      this.oura.motionActive = false
      this.oura.battery = null
    }
    this.emitState()
  }
}
