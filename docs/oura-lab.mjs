import { OURA_SERVICE, OURA_WRITE, OURA_NOTIFY, commands, decodeFrames, firmwareInfo, batteryInfo,
  heartSample, authenticateFrame, registerKeyFrame, temperatureRequest, eventTime, temperatureReadings } from './oura-protocol.mjs'

const byId = id => document.getElementById('oura-' + id)
const hexByte = value => value.toString(16).padStart(2,'0').toUpperCase()
const keyPrefix = 'ble-wearable-lab:oura-key:'
const validKey = value => typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value)
function downloadJson(name,data) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url),1000)
}

const seconds = ms => (ms / 1000).toFixed(1) + ' 秒'
const heartNotifications = trial => '心拍通知 ' + trial.notifications + '件（有効値 ' + trial.samples.length + '件）'
function authRequired(frame) {
  return frame.subtag === 0x2f && frame.payload[1] === 1
}
function node(tag,text) {
  const item = document.createElement(tag)
  item.textContent = text
  return item
}

class OuraLab {
  constructor() {
    this.authenticated = false
    this.busy = false
    this.cursor = 0
    this.packets = {}
    this.temperature = []
    this.log = []
    this.onPacket = event => this.receive(event.target.value)
    this.onDisconnect = () => this.disconnected()
  }

  mount() {
    const actions = {
      connect:() => this.run(() => this.connect()),
      disconnect:() => this.disconnect(),
      firmware:() => this.run(() => this.identify()),
      battery:() => this.run(() => this.readBattery()),
      auth:() => this.run(() => this.authenticate()),
      'saved-auth':() => this.run(() => this.authenticate(this.savedKey?.key)),
      register:() => this.run(() => this.register()),
      'key-export':() => this.exportKey(),
      'key-import':() => byId('key-file').click(),
      start:() => this.run(() => this.startHeart()),
      stop:() => this.stopHeart('手動停止'),
      temperature:() => this.run(() => this.readTemperature()),
      copy:() => this.copy(),
      json:() => this.download()
    }
    for (const [id,action] of Object.entries(actions)) {
      byId(id).addEventListener('click',() => Promise.resolve(action()).catch(error => this.message(error.message,true)))
    }
    byId('reset-confirm').addEventListener('change',() => this.render())
    byId('key-file').addEventListener('change',async event => {
      const file = event.target.files[0]
      event.target.value = ''
      if (file) await this.run(() => this.importKey(file))
    })
    document.addEventListener('visibilitychange',() => {
      if (document.hidden && this.trial?.active) this.stopHeart('画面非表示').catch(error => this.message(error.message,true))
    })
    this.render()
  }

  get connected() { return !!this.device?.gatt?.connected && !!this.writer && !!this.receiver }
  async run(task) {
    if (this.busy || this.trial?.active) return
    this.busy = true
    this.render()
    try { await task() }
    catch (error) { this.message(error.message,true); this.event(error.message) }
    finally { this.busy = false; this.render() }
  }
  message(text,error = false) {
    byId('status').textContent = text
    byId('status').dataset.error = error
  }
  event(message) {
    this.log.push({time:new Date().toISOString(),message})
    if (this.log.length > 60) this.log.shift()
    byId('events').replaceChildren(...this.log.slice(-10).reverse()
      .map(entry => node('li',new Date(entry.time).toLocaleTimeString('ja-JP') + ' ' + entry.message)))
  }
  render() {
    const blocked = this.busy || this.trial?.active
    byId('connect').disabled = !navigator.bluetooth || !isSecureContext || self !== top || this.connected || blocked
    byId('disconnect').disabled = !this.connected
    for (const id of ['firmware','battery','auth','start','temperature']) byId(id).disabled = !this.connected || !!blocked
    for (const id of ['start','temperature']) byId(id).disabled ||= !this.authenticated
    byId('key').disabled = !this.connected || !!blocked
    byId('saved-auth').disabled = !this.connected || !!blocked || !this.savedKey
    byId('reset-confirm').disabled = !this.connected || !!blocked || this.authenticated
    byId('register').disabled = byId('reset-confirm').disabled || !byId('reset-confirm').checked
    byId('key-export').disabled = !this.savedKey
    byId('key-import').disabled = !this.connected || !!blocked
    byId('key-status').textContent = this.savedKey
      ? this.savedKey.verified ? 'このリングのキーを保存済みです。' : 'キーを保存済みです。リングでの認証結果は未確認です。'
      : this.device?.id ? 'このリングの保存済みキーはありません。' : 'リングを選ぶと保存済みキーを確認できます。'
    byId('duration').disabled = !!blocked
    byId('stop').disabled = !this.trial?.active || !!this.trial.stopping
    byId('auth-state').textContent = this.authenticated ? '認証済み' : '未認証'
    byId('device').textContent = [this.connected ? 'GATT・通知接続済み' : '未接続',this.info?.firmware && 'FW ' + this.info.firmware,
      this.info?.api && 'API ' + this.info.api,this.info?.bluetooth && 'BT ' + this.info.bluetooth].filter(Boolean).join(' · ')
    byId('battery-value').textContent = this.battery ? this.battery.percent + ' %' : '—'
    byId('bpm').textContent = this.trial?.samples.at(-1)?.bpm ?? '—'
    byId('ibi').textContent = this.trial?.samples.at(-1)?.ibiMs ?? '—'
    const trial = this.trial
    if (trial) {
      const sampleTiming = (trial.samples.length ? ' · 初回 ' + seconds(trial.samples[0].offsetMs) +
        ' · 最終 ' + seconds(trial.samples.at(-1).offsetMs) : '') + (trial.samples.length > 1 ? ' · 最長間隔 ' + seconds(trial.maxGap) : '')
      const duration = trial.endedAt == null ? performance.now() - trial.start : trial.endedAt
      byId('heart-summary').textContent = trial.status + ' · 測定時間 ' + seconds(duration) + ' · ' + heartNotifications(trial) + sampleTiming
    } else byId('heart-summary').textContent = 'リングを装着してから試験を開始します。'
    if (this.lastHistory) byId('temperature-summary').textContent = this.lastHistory.text
    else byId('temperature-summary').textContent = '保存済みイベントを最大32件ずつ読み、温度イベントを探します。'
    byId('temperature-values').replaceChildren(...this.temperature.slice(-8).reverse()
      .map(reading => node('li',reading.celsius.toFixed(2) + ' °C · タグ ' + hexByte(reading.tag) +
        ' · リング内時刻 ' + reading.ringTimeDs + ' ds')))
    byId('copy').disabled = !this.log.length
    byId('json').disabled = !this.log.length
  }

  async connect() {
    const options = byId('all').checked ? {acceptAllDevices:true,optionalServices:[OURA_SERVICE]} : {filters:[{services:[OURA_SERVICE]}]}
    const device = await navigator.bluetooth.requestDevice(options)
    this.device = device
    this.savedKey = this.loadKey()
    byId('reset-confirm').checked = false
    this.info = null
    this.battery = null
    this.trial = null
    this.cursor = 0
    this.temperature = []
    this.lastHistory = null
    this.packets = {}
    this.log = []
    byId('events').replaceChildren()
    byId('fallback').hidden = true
    byId('copy-status').textContent = ''
    byId('copy-text').value = ''
    this.authenticated = false
    device.addEventListener('gattserverdisconnected',this.onDisconnect)
    try {
      const server = await device.gatt.connect()
      const service = await server.getPrimaryService(OURA_SERVICE)
      this.writer = await service.getCharacteristic(OURA_WRITE)
      this.receiver = await service.getCharacteristic(OURA_NOTIFY)
      this.receiver.addEventListener('characteristicvaluechanged',this.onPacket)
      await this.receiver.startNotifications()
      this.message('OuraのGATTサービスと通知購読を確認しました。')
      this.event('BLE接続・通知購読に成功')
    } catch (error) {
      this.dropLink()
      if (device.gatt.connected) device.gatt.disconnect()
      throw error
    }
  }

  dropLink() {
    this.device?.removeEventListener('gattserverdisconnected',this.onDisconnect)
    this.receiver?.removeEventListener('characteristicvaluechanged',this.onPacket)
    this.writer = null
    this.receiver = null
    this.authenticated = false
    byId('key').value = ''
    byId('reset-confirm').checked = false
    this.pending?.reject(new Error('BLE接続が切れました。'))
  }

  disconnected() {
    if (this.trial?.active) {
      this.endHeart('BLE切断・自動モードへの復帰未確認')
    }
    this.dropLink()
    this.message('BLE接続が切断されました。')
    this.event('BLE切断')
    this.render()
  }

  async disconnect() {
    if (this.trial?.active) await this.stopHeart('手動切断')
    if (this.device?.gatt?.connected) {
      const device = this.device
      this.disconnected()
      device.gatt.disconnect()
    }
  }

  async write(command) {
    if (!this.connected) throw new Error('Ouraに接続してください。')
    const bytes = Uint8Array.from(command)
    if (this.writer.properties.write) await this.writer.writeValueWithResponse(bytes)
    else await this.writer.writeValueWithoutResponse(bytes)
  }

  request(command,match,{timeout = 5000,onFrame} = {}) {
    if (this.pending) throw new Error('別の応答を待機中です。')
    return new Promise((resolve,reject) => {
      const finish = callback => value => {
        if (this.pending !== pending) return
        clearTimeout(timer)
        this.pending = null
        callback(value)
      }
      const pending = {match,onFrame,resolve:finish(resolve),reject:finish(reject)}
      const timer = setTimeout(() => pending.reject(new Error('応答がありませんでした。')),timeout)
      this.pending = pending
      this.write(command).catch(pending.reject)
    })
  }

  receive(view) {
    for (const frame of decodeFrames(view)) {
      if (frame.tag === 0x25 || (frame.tag === 0x2f && [0x2b,0x2c,0x2d,0x2e].includes(frame.subtag))) {
        if (this.pending?.match(frame)) this.pending.resolve(frame)
        continue
      }
      const tag = hexByte(frame.tag) + (frame.subtag == null ? '' : ' ' + hexByte(frame.subtag))
      this.packets[tag] = (this.packets[tag] ?? 0) + 1
      if (this.pending) {
        this.pending.onFrame?.(frame)
        if (this.pending?.match(frame)) this.pending.resolve(frame)
      }
      const trial = this.trial
      if (!trial?.active || trial.stopping || !trial.subscriptionRequested) continue
      if (frame.subtag !== 0x28 || frame.payload[1] !== 2) continue
      trial.notifications++
      const sample = heartSample(frame)
      if (!sample) continue
      const offsetMs = performance.now() - trial.start
      if (trial.samples.length) trial.maxGap = Math.max(trial.maxGap,offsetMs - trial.samples.at(-1).offsetMs)
      trial.samples.push({...sample,offsetMs,receivedAt:new Date().toISOString()})
      this.render()
    }
  }

  async identify() {
    const reply = await this.request(commands.firmware,frame => frame.tag === 9 || authRequired(frame))
    if (authRequired(reply)) throw new Error('機器情報の読み出しに認証が必要です。')
    this.info = firmwareInfo(reply)
    this.message('機器情報を取得しました。')
    this.event('機器情報を取得')
  }
  async readBattery() {
    const reply = await this.request(commands.battery,frame => frame.tag === 0x0d || authRequired(frame))
    if (authRequired(reply)) throw new Error('電池の読み出しに認証が必要です。')
    this.battery = batteryInfo(reply)
    this.message('電池残量を取得しました。')
    this.event('電池残量 ' + this.battery.percent + '%')
  }
  loadKey() {
    if (!this.device?.id) return null
    try {
      const item = JSON.parse(localStorage.getItem(keyPrefix + this.device.id))
      if (item && validKey(item.key)) return {key:item.key,verified:item.verified === true}
    } catch { /* Unavailable storage does not prevent manual authentication. */ }
    return null
  }

  saveKey(key,verified) {
    const entry = {key:key.toLowerCase(),verified}
    if (!this.device?.id) throw new Error('リングを選び直してください。')
    try { localStorage.setItem(keyPrefix + this.device.id,JSON.stringify(entry)) }
    catch { throw new Error('認証キーをローカルストレージに保存できませんでした。') }
    this.savedKey = entry
  }

  exportKey() {
    if (this.savedKey) downloadJson('oura-key-backup.json',{format:'ble-wearable-lab-oura-key',version:1,key:this.savedKey.key})
  }

  async importKey(file) {
    if (file.size > 2048) throw new Error('OuraキーバックアップJSONを指定してください。')
    const device = this.device
    let data
    try { data = JSON.parse(await file.text()) }
    catch { throw new Error('キーバックアップのJSONを読み取れませんでした。') }
    if (data?.format !== 'ble-wearable-lab-oura-key' || data.version !== 1 || !validKey(data.key)) {
      throw new Error('有効なOuraキーバックアップではありません。')
    }
    if (!this.connected || this.device !== device) throw new Error('リングに接続し直してください。')
    await this.authenticate(data.key)
  }

  async register() {
    if (!this.connected || !byId('reset-confirm').checked || this.authenticated) return
    byId('reset-confirm').checked = false
    // Keep the same key if a previous registration reply was lost.
    const key = this.savedKey ? Uint8Array.from(this.savedKey.key.match(/../g),byte => Number.parseInt(byte,16))
      : crypto.getRandomValues(new Uint8Array(16))
    const input = Array.from(key,hexByte).join('')
    try {
      this.saveKey(input,false)
      const frame = registerKeyFrame(key)
      let reply
      try { reply = await this.request(frame,packet => packet.tag === 0x25 || authRequired(packet)) }
      catch { throw new Error('登録応答を確認できませんでした。再接続し「保存済みキーで認証」をお試しください。') }
      finally { frame.fill(0) }
      if (authRequired(reply) || reply.payload[0] !== 0) {
        throw new Error('リングが初回登録を受理しませんでした。リセット後に再セットアップ済みか確認してください。')
      }
      this.event('リングから初回キー登録の応答あり')
      try { await this.authenticate(input,true) }
      catch {
        throw new Error('キー登録応答はありましたが、認証完了は未確認です。再接続し「保存済みキーで認証」をお試しください。')
      }
    } finally { key.fill(0) }
  }

  async authenticate(suppliedKey,remember = byId('remember').checked) {
    const field = byId('key')
    const input = suppliedKey ?? field.value.trim()
    field.value = ''
    if (!validKey(input)) throw new Error('認証キーを16バイトのHEX（32桁）で入力してください。')
    const key = Uint8Array.from(input.match(/../g),byte => Number.parseInt(byte,16))
    this.authenticated = false
    try {
      const challenge = await this.request(commands.nonce,frame => frame.subtag === 0x2c)
      const encrypted = await authenticateFrame(key,challenge.payload.subarray(1))
      try {
        const result = await this.request(encrypted,frame => frame.subtag === 0x2e)
        if (result.payload[1] !== 0) throw new Error('リングが認証を受理しませんでした。コード ' + hexByte(result.payload[1] ?? 255))
      } finally { encrypted.fill(0) }
      this.authenticated = true
      this.message('アプリ認証に成功しました。')
      this.event('アプリ認証に成功')
      if (remember || (!this.savedKey?.verified && this.savedKey?.key === input.toLowerCase())) this.saveKey(input,true)
    } catch (error) {
      if (!this.authenticated) this.event('アプリ認証に失敗')
      throw error
    } finally { key.fill(0) }
  }

  heartRequest(command,subtag,timeout) {
    return this.request(command,frame =>
      (frame.subtag === subtag && frame.payload[1] === 2) || authRequired(frame),{timeout})
  }

  async prepareHeart(trial) {
    const status = await this.heartRequest(commands.heartStatus,0x21,5000)
    if (authRequired(status) || status.payload.length < 3) throw new Error('心拍機能の状態を取得できませんでした。')
    trial.featureStatus = Array.from(status.payload.subarray(2,6),hexByte).join(' ')
    this.event('心拍機能の状態応答 · ' + trial.featureStatus)
    if (!trial.active || trial.stopping) return

    trial.modeRequested = true
    const mode = await this.heartRequest(commands.heartStart,0x23,5000)
    if (authRequired(mode) || mode.payload[2] !== 0) throw new Error('リングが心拍測定の開始を受理しませんでした。')
    if (!trial.active || trial.stopping) return

    trial.start = performance.now()
    trial.subscriptionRequested = true
    const subscription = await this.heartRequest(commands.heartSubscribe,0x27,5000)
    if (authRequired(subscription) || subscription.payload[2] !== 0) throw new Error('リングが心拍通知の購読を受理しませんでした。')
    trial.subscribed = true
    this.event('心拍通知の購読応答あり')
  }

  async startHeart() {
    if (!this.authenticated || document.hidden) return
    const duration = Number(byId('duration').value)
    if (![30,60,120].includes(duration)) throw new Error('試験時間が不正です。')
    const trial = {duration,start:performance.now(),samples:[],notifications:0,maxGap:0,
      active:true,stopping:false,status:'心拍通知を設定中'}
    this.trial = trial
    this.render()
    trial.preparing = this.prepareHeart(trial)
    try {
      await trial.preparing
      if (!trial.active || trial.stopping) return
      trial.status = '測定中'
      this.event('心拍試験開始 · ' + duration + ' 秒')
      trial.timer = setTimeout(() => this.stopHeart('規定時間で終了').catch(error => this.message(error.message,true)),
        Math.max(0,duration * 1000 - (performance.now() - trial.start)))
      trial.redraw = setInterval(() => this.render(),1000)
    } catch (error) {
      if (trial.active && !trial.stopping) await this.stopHeart('開始確認失敗')
      throw error
    }
  }

  async stopHeart(reason) {
    const trial = this.trial
    if (!trial?.active) return
    if (trial.stopping) return trial.stopPromise
    trial.stopping = true
    clearTimeout(trial.timer)
    clearInterval(trial.redraw)
    trial.endedAt = performance.now() - trial.start
    this.render()
    trial.stopPromise = (async () => {
      await trial.preparing?.catch(() => {})
      if (!trial.active) return
      const outcomes = [reason]
      if (trial.subscriptionRequested) {
        try {
          const reply = await this.heartRequest(commands.heartUnsubscribe,0x27,3000)
          if (authRequired(reply) || reply.payload[2] !== 0) throw new Error('購読解除拒否')
          outcomes.push('購読解除応答あり')
        } catch { outcomes.push('購読解除未確認') }
      }
      if (trial.active && trial.modeRequested) {
        try {
          const reply = await this.heartRequest(commands.heartStop,0x23,3000)
          if (authRequired(reply) || reply.payload[2] !== 0) throw new Error('復帰拒否')
          outcomes.push('自動モードへの復帰応答あり')
        } catch { outcomes.push('自動モードへの復帰未確認') }
      }
      if (trial.active) this.endHeart(outcomes.join(' · '))
    })()
    await trial.stopPromise
  }
  endHeart(status) {
    const trial = this.trial
    clearTimeout(trial.timer)
    clearInterval(trial.redraw)
    trial.active = false
    trial.endedAt ??= performance.now() - trial.start
    trial.status = status
    this.message(status)
    this.event(status + ' · ' + heartNotifications(trial))
    this.render()
  }

  async readTemperature() {
    const batch = []
    let count = 0
    let latest = this.cursor
    const reply = await this.request(temperatureRequest(this.cursor),frame => frame.tag === 0x11 || authRequired(frame),{
      timeout:12000,onFrame:frame => {
        if (frame.tag < 0x41) return
        const timestamp = eventTime(frame)
        if (timestamp == null || timestamp < this.cursor || count >= 32) return
        count++
        latest = Math.max(latest,timestamp)
        batch.push(...temperatureReadings(frame))
      }
    })
    if (authRequired(reply)) throw new Error('履歴読み出しに認証が必要です。接続と認証状態を確認してください。')
    this.temperature.push(...batch)
    this.temperature = this.temperature.slice(-2048)
    if (count) this.cursor = Math.min(0xffffffff,latest + 1)
    this.lastHistory = {count,found:batch.length,text:'今回 ' + count + ' イベント · 温度 ' + batch.length +
      ' 件' + (count ? '。「履歴を読む」で次の分を調べます。' : '。この位置で新しいイベントは確認できませんでした。')}
    this.message(this.lastHistory.text)
    this.event('温度履歴確認 · ' + count + ' イベント・温度 ' + batch.length + ' 件')
  }

  report() {
    const trial = this.trial
    const measurement = trial ? {targetSeconds:trial.duration,status:trial.status,durationMs:trial.endedAt,
      maxGapMs:trial.samples.length > 1 ? trial.maxGap : null,samples:trial.samples,
      notificationCount:trial.notifications,featureStatus:trial.featureStatus ?? null,subscribed:!!trial.subscribed} : null
    return {device:'Oura Ring',reportedAt:new Date().toISOString(),firmware:this.info,battery:this.battery,
      authenticated:this.authenticated,measurement,temperature:this.temperature,history:this.lastHistory,packets:this.packets,events:this.log}
  }

  async copy() {
    const {firmware,battery,measurement,history,packets,events} = this.report()
    const samples = measurement?.samples ?? []
    const lines = ['BLE Wearable Lab Ver.2 — Oura Ring Gen3検証',
      firmware && 'FW ' + firmware.firmware + ' / API ' + firmware.api,
      battery && '電池 ' + battery.percent + '%',
      measurement && '心拍 ' + measurement.status + ' / ' + samples.length + '件' +
        (samples.length ? ' / ' + seconds(samples[0].offsetMs) + '〜' + seconds(samples.at(-1).offsetMs) : '') +
        (measurement.maxGapMs != null ? ' / 最長間隔 ' + seconds(measurement.maxGapMs) : ''),
      measurement && '心拍診断 · 購読 ' + (measurement.subscribed ? '応答あり' : '未確認') +
        ' / 通知 ' + measurement.notificationCount + '件' +
        ' / 有効値なしの通知 ' + (measurement.notificationCount - samples.length) + '件' +
        (measurement.featureStatus ? ' / 機能状態 ' + measurement.featureStatus : ''),
      history?.text,
      Object.keys(packets).length && '受信タグ ' + Object.entries(packets).map(([tag,count]) => tag + '=' + count).join(', '),
      ...events.slice(-8).map(event => '- ' + event.message)]
    const text = lines.filter(Boolean).join('\n')
    byId('fallback').hidden = true
    try {
      await navigator.clipboard.writeText(text)
      byId('copy-status').textContent = '結果をコピーしました。'
    } catch {
      const field = byId('copy-text')
      byId('fallback').hidden = false
      field.value = text
      field.focus()
      field.select()
      byId('copy-status').textContent = '選択したテキストをコピーしてください。'
    }
  }
  download() {
    downloadJson('oura-ble-verification.json',this.report())
  }
}

export function mountOuraLab() {
  const lab = new OuraLab()
  lab.mount()
  return lab
}
