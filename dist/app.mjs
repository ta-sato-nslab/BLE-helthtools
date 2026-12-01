import { mountOuraLab } from './oura-lab.mjs'
import { parsePacket, uuid } from './protocol.mjs'
import { SessionStore } from './storage.mjs'
import { QRING_SERVICE, QRING_WRITE, QRING_NOTIFY, parseQringReply, qringRequest, recordHeartNotification } from './qring.mjs'

import { runSuiteTrial, suiteTrials, sensorTrials } from './qring-suite.mjs'

const $ = id => document.getElementById(id)
const standard = [0x180d, 0x180f, 0x180a, 0x1822, 0x1809, 0x1814, 0x1816, 0x181a].map(value => uuid(value))
const qring = [QRING_SERVICE, 'de5bf728-d711-4e47-af26-65e3012a5dc7']
const names = new Map([...standard.map((id, index) => [id, ['Heart Rate', 'Battery', 'Device Information', 'Pulse Oximeter', 'Health Thermometer', 'Running Speed and Cadence', 'Cycling Speed and Cadence', 'Environmental Sensing'][index]]), [qring[0], 'QRing候補 通信'], [qring[1], 'QRing候補 Big Data']])
const metricLabels = {heartRate:'心拍数', oxygen:'血中酸素 SpO₂', rrInterval:'RR間隔', battery:'バッテリー', manufacturer:'メーカー', model:'型番', firmware:'FW', batteryStatus:'充電状態', pulseRate:'脈拍', energyExpended:'消費エネルギー', temperature:'温度'}
const tabs = {
  live: ['ライブモニター','ウェアラブルの測定値と受信パケットをリアルタイムで確認。'],
  oura: ['Oura Ring検証','Gen3の直接接続、認証、リアルタイム心拍と温度履歴を確認。'],
  suite: ['一括検証','心拍・SpO₂の一括試験と、体表温・加速度の取得可否を確認。'],
  gatt: ['GATT Explorer','許可されたサービスを探索し、読み取りと通知を確認。'],
  docs: ['Y27 技術資料','実機で確認した機能、BLEプロトコル、記録形式。'],
  history: ['機器履歴','機器に保存されたデータの取得可否を確認。'],
  sessions: ['セッション','端末に保存したログの確認とエクスポート。']
}
const store = new SessionStore()
const parserVersion = 'standard-gatt/1'
const now = () => new Date().toISOString()
const identifier = () => crypto.randomUUID()
const time = date => date ? new Date(date).toLocaleTimeString('ja-JP', {hour12:false}) : '—'
const elapsed = start => {
  const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000))
  return [Math.floor(seconds / 60), seconds % 60].map(part => String(part).padStart(2, '0')).join(':')
}
const err = error => [error?.name, error?.message].filter(Boolean).join(' · ') || String(error)
const emptyBatch = () => ({packets:[], readings:[], events:[]})
let state = 'idle', device, server, started, lastReceived, requested = [], connectionMode
let demoTimer, demoTick = 0, demoMetric, wakeLock, storageReady = false, btAvailable = '確認中'
let liveMetric
let qringChannel, qringProbe, qringVerified = false, qringHeart, qringTimer
const qringModes = {
  heart:{label:'心拍',start:'heartStart',stop:'heartStop',chart:'heartRate'},
  stream:{label:'リアルタイム心拍',start:'streamStart',stop:'streamStop',chart:'heartRate',openEnded:true},
  oxygen:{label:'SpO₂',start:'oxygenStart',stop:'oxygenStop',chart:'oxygen'},
  motion:{label:'加速度生データ',start:'motionStart',stop:'motionStop',openEnded:true}
}
const qringTestLimitMs = 60_000, qringContinueAtMs = 25_000
const qringQuietMs = 4_000, qringPauseMs = 2_000, qringRepeatCount = 3
let qringRepeat = null
const qringResults = new Map()
let qringBatteryResult
let suiteRun, suiteReport
let qringStatus = '電池応答で通信形式を確認します。'
let services = [], subscriptions = new Map(), liveSubscription = [], operation = Promise.resolve()
let values = new Map(), series = {heartRate:[], oxygen:[]}, packets = [], summaries = {}, chartMetric = 'heartRate'
let capture, pending = emptyBatch(), writes = Promise.resolve(), storageFailure = false, saved
let refreshHandle, busy = false, lastGap = false, flushTimer, closingCapture = false

function el(tag, content, className) {
  const element = document.createElement(tag)
  if (content !== undefined) element.textContent = content
  if (className) element.className = className
  return element
}
function button(label, callback) {
  const element = el('button', label)
  element.addEventListener('click', callback)
  return element
}
function notify(message, error = false) {
  $('message').textContent = message
  $('message').dataset.error = error
  $('message').hidden = !message
}
function diagnose() {
  const policy = document.permissionsPolicy ?? document.featurePolicy
  let policyState = '判定不可'
  try { if (policy?.features?.().includes('bluetooth')) policyState = policy.allowsFeature('bluetooth') ? '許可' : '拒否' } catch {}
  const rows = {
    '保護された接続': isSecureContext ? '有効' : '無効',
    'トップレベル': self === top ? 'はい' : 'いいえ',
    'Web Bluetooth': navigator.bluetooth ? '対応' : '利用不可',
    'Bluetooth': navigator.bluetooth ? btAvailable : '利用不可',
    'Permissions Policy': policyState,
    'IndexedDB': storageReady ? '利用可能' : '利用不可 / 確認中',
    'Wake Lock': navigator.wakeLock ? (wakeLock ? '有効' : '対応') : '利用不可'
  }
  $('diagnostics').replaceChildren(...Object.entries(rows).map(([name, value]) => el('span', name + ' · ' + value)))
  return policyState
}
function configureStatus() {
  const labels = {idle:'未接続',selecting:'選択中',connecting:'接続中',connected:'接続済み',demo:'デモ',disconnected:'切断済み'}
  const status = $('link-status')
  status.dataset.state = state
  status.replaceChildren(el('span', '', 'dot'), document.createTextNode(labels[state]))
  const active = state === 'connected' || state === 'demo'
  $('connect').hidden = active
  $('connect').disabled = busy || closingCapture || !!capture || !navigator.bluetooth || !isSecureContext || self !== top
  $('disconnect').hidden = !active
  $('disconnect').textContent = state === 'demo' ? 'デモを終了' : '切断'
  $('demo').hidden = active
  $('demo').disabled = busy || closingCapture || !!capture
  $('reconnect').hidden = state !== 'disconnected' || !device
  $('reconnect').disabled = busy || closingCapture
  $('record').disabled = !storageReady || (!active && !capture) || busy || closingCapture
  $('record').textContent = capture ? 'ログ停止' : 'ログ開始'
  $('mode').disabled = busy || active || !!capture
  $('extra').disabled = busy || active || !!capture
  $('capture-status').textContent = capture ? (storageFailure ? '保存エラーあり · 記録中' : '記録中 · ' + elapsed(Date.parse(capture.startedAt))) : 'ログは停止中'
  $('measure-heart').disabled = busy || !!suiteRun || !(state === 'demo' || getMeasurement('heartRate').length)
  $('measure-oxygen').disabled = busy || !!suiteRun || !(state === 'demo' || getMeasurement('oxygen').length)
  $('measure-stop').disabled = busy || (!demoMetric && !liveSubscription.length)
  $('read-all').disabled = busy || !!suiteRun || state !== 'connected' || !allCharacteristics().some(item => item.properties.read)
  $('subscribe-all').disabled = busy || !!suiteRun || state !== 'connected' || !allCharacteristics().some(canSubscribe)
  $('unsubscribe-all').disabled = busy || !!suiteRun || state !== 'connected' || !subscriptions.size
  $('wake').disabled = !navigator.wakeLock
  const qringConnected = state === 'connected' && !!qringChannel
  $('qring-controls').hidden = !qringConnected && !(state === 'disconnected' && (qringBatteryResult || qringResults.size))
  $('qring-battery').disabled = !qringConnected || !!suiteRun || busy || !!qringProbe || !!qringHeart || !!qringRepeat
  $('qring-start').disabled = $('qring-battery').disabled || !qringVerified
  $('qring-continue').disabled = $('qring-start').disabled
  for (const id of ['qring-live','qring-motion','qring-oxygen','qring-repeat']) $(id).disabled = $('qring-battery').disabled
  $('qring-stop').disabled = busy || (!qringHeart && !qringRepeat)
  $('suite-start').disabled = !qringConnected || busy || !!suiteRun || !!qringHeart || !!qringRepeat || !!qringProbe
  $('suite-sensors').disabled = state !== 'connected' || busy || !!suiteRun || !!qringHeart || !!qringRepeat || !!qringProbe
  $('suite-stop').disabled = !suiteRun || suiteRun.controller.signal.aborted
  $('suite-copy').disabled = !suiteReport
  if (!suiteReport) $('suite-status').textContent = qringConnected ? '検証を開始できます。'
    : state === 'connected' ? 'QRing通信サービスが見つかりません。接続モードを確認してください。' : 'ライブ画面からY27に接続してください。'
  const available = suiteServices()
  if ($('suite-services').textContent !== available) $('suite-services').textContent = available
  if ($('qring-status').textContent !== qringStatus) $('qring-status').textContent = qringStatus
  const identity = device?.name || (device ? '名称未公開の機器' : 'Android版 Chrome で近くのデバイスを選択')
  const protocol = [values.get('manufacturer')?.value, values.get('model')?.value, values.get('firmware')?.value].filter(Boolean)
  $('device-info').textContent = [state === 'demo' ? 'シミュレーションデバイス' : identity,
    device && state !== 'demo' ? 'ID ' + device.id : '', ...protocol,
    started && active ? '接続 ' + elapsed(started) : '',
    lastReceived ? '最終受信 ' + time(lastReceived) : ''].filter(Boolean).join(' · ')
}
function selectTab() {
  const target = location.hash.slice(1)
  const key = Object.hasOwn(tabs,target) ? target : 'live'
  for (const page of document.querySelectorAll('.page')) page.hidden = page.id !== key
  for (const link of document.querySelectorAll('[data-tab]')) {
    if (link.dataset.tab === key) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  }
  $('page-title').textContent = tabs[key][0]
  $('page-desc').textContent = tabs[key][1]
  if (key === 'sessions') updateSessionList().catch(reportError)
  refresh()
}
function reportError(error) { notify(err(error), true) }
function messageFor(error) {
  if (error?.name === 'NotFoundError') return 'デバイスを選択できませんでした。電源、専用アプリの接続、接続モードを確認してください。'
  if (error?.name === 'SecurityError' || error?.name === 'NotAllowedError') return 'Bluetoothへのアクセスが拒否されました。端末とChromeの権限を確認してください。' + ' ' + err(error)
  return err(error)
}
function serviceOptions() {
  const entries = $('extra').value.split(/[\s、,]+/).filter(Boolean)
  const extras = entries.map(entry => {
    if (/^(?:0x)?[0-9a-f]{4}(?:[0-9a-f]{4})?$/i.test(entry)) return entry.replace(/^0x/i,'').toLowerCase().padStart(8,'0') + '-0000-1000-8000-00805f9b34fb'
    if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(entry)) return entry.toLowerCase()
    throw new Error('サービスUUIDの形式を確認してください。' + ' ' + entry)
  })
  connectionMode = $('mode').value
  requested = [...new Set([...standard, ...(connectionMode === 'standard' ? [] : qring), ...extras])]
  return connectionMode === 'standard'
    ? {filters: [standard[0], standard[3]].map(id => ({services:[id]})), optionalServices:requested}
    : {acceptAllDevices:true, optionalServices:requested}
}
async function chooseDevice() {
  if (busy || capture || closingCapture) return
  let options
  try { options = serviceOptions() } catch (error) { reportError(error); return }
  const previous = state
  const previousRequested = previous === 'disconnected' ? deviceRequested : requested
  const previousMode = deviceMode
  busy = true
  state = 'selecting'
  notify('')
  configureStatus()
  try {
    const choice = await navigator.bluetooth.requestDevice(options)
    device?.removeEventListener('gattserverdisconnected', disconnected)
    if (device?.id !== choice.id) {
      qringResults.clear()
      suiteReport = null
      clearSuiteCopy()
      renderSuite()
      qringBatteryResult = null
      clearQringCopyStatus()
      renderQringResults()
    }
    device = choice
    deviceRequested = [...requested]
    deviceMode = connectionMode
    device.addEventListener('gattserverdisconnected', disconnected)
    resetLive()
    await connectDevice()
  } catch (error) {
    if (state === 'selecting') { state = previous; requested = previousRequested; connectionMode = previousMode }
    notify(messageFor(error), true)
  } finally { busy = false; configureStatus() }
}
let deviceRequested = [], deviceMode
async function connectDevice() {
  state = 'connecting'
  configureStatus()
  try {
    server = await device.gatt.connect()
    state = 'connected'
    started = Date.now()
    await discover()
    if (!server?.connected) throw new Error('探索中に接続が切断されました。')
    writeEvent('connected', device.name || device.id)
    if (capture) saveMetadata()
    if (storageReady) store.saveProfile({id:device.id, name:device.name ?? null, lastSeenAt:now(), gatt:snapshot()}).catch(reportError)
  } catch (error) {
    if (device.gatt?.connected) device.gatt.disconnect()
    if (state !== 'disconnected') disconnected()
    throw error
  } finally { configureStatus(); refresh() }
}
async function discover() {
  let accessible = []
  try { accessible = await server.getPrimaryServices() }
  catch (error) { logError('サービス列挙', null, error) }
  if (!accessible.length && server?.connected) {
    for (const id of requested) {
      if (!server?.connected) break
      try { accessible.push(await server.getPrimaryService(id)) }
      catch (error) {
        if (error.name !== 'NotFoundError') logError('サービス取得', {uuid:'', service:{uuid:id}}, error)
      }
    }
  }
  services = []
  for (const service of accessible) {
    let characteristics = []
    try { characteristics = await service.getCharacteristics() }
    catch (error) { logError('特性列挙', {uuid:'', service}, error) }
    if (!server?.connected) break
    services.push({uuid:service.uuid, characteristics})
  }
  const characteristics = services.find(service => service.uuid === QRING_SERVICE)?.characteristics ?? []
  const write = characteristics.find(item => item.uuid === QRING_WRITE && (item.properties.write || item.properties.writeWithoutResponse))
  const receive = characteristics.find(item => item.uuid === QRING_NOTIFY && canSubscribe(item))
  qringChannel = write && receive ? {write, receive} : null
  renderServices()
  for (const item of allCharacteristics()) {
    if (item.properties.read && [standard[1],standard[2]].includes(item.service.uuid)) await readCharacteristic(item)
    if (!server?.connected) break
  }
}
function disconnected() {
  if (state === 'disconnected') return
  abortSuite('BLE切断')
  if (qringHeart) {
    finishQringTest(qringHeart,'BLE切断')
    writeEvent('qring-stop-unknown', '切断により機器側の停止を確認できませんでした。')
    notify('QRing測定中に切断されました。機器側の停止状態は不明です。',true)
  }
  cancelQringRepeat()
  qringProbe?.finish(null)
  clearTimeout(qringTimer)
  qringHeart = null
  qringChannel = null
  qringVerified = false
  qringStatus = '電池応答で通信形式を確認します。'
  writeEvent('disconnected', 'GATT接続終了')
  clearSubscriptions()
  services = []
  server = null
  state = 'disconnected'
  renderServices()
  configureStatus()
}
async function reconnect() {
  if (busy || closingCapture || state !== 'disconnected' || !device) return
  busy = true
  notify('')
  try { await connectDevice() }
  catch (error) { notify(messageFor(error), true) }
  finally { busy = false; configureStatus() }
}
async function disconnect() {
  if (state === 'demo') {
    clearInterval(demoTimer)
    demoMetric = null
    state = 'idle'
    writeEvent('demo-ended','デモ終了')
    if (capture) stopCapture().catch(reportError)
    resetLive()
  } else if (device?.gatt.connected) {
    cancelQringRepeat()
    if (qringHeart) await stopQringHeart('手動切断')
    if (device.gatt.connected) device.gatt.disconnect()
    disconnected()
    if (capture) notify('切断を記録しました。再接続するか、ログを停止できます。')
  }
  configureStatus()
}
function clearSubscriptions() {
  for (const [item, entry] of subscriptions) item.removeEventListener('characteristicvaluechanged', entry.listener)
  subscriptions.clear()
  liveSubscription = []
  liveMetric = null
}
function allCharacteristics() { return services.flatMap(service => service.characteristics) }
function canSubscribe(item) { return item.properties.notify || item.properties.indicate }
function getMeasurement(metric) {
  const wanted = metric === 'heartRate' ? [uuid(0x2a37)] : [uuid(0x2a5f),uuid(0x2a5e)]
  return allCharacteristics().filter(item => wanted.includes(item.uuid) && canSubscribe(item))
}
function propNames(item) {
  return ['read','notify','indicate','write','writeWithoutResponse','broadcast','authenticatedSignedWrites','reliableWrite','writableAuxiliaries'].filter(prop => item.properties[prop])
}
function snapshot() {
  return services.map(service => ({uuid:service.uuid, characteristics:service.characteristics.map(item => ({uuid:item.uuid, properties:propNames(item)}))}))
}
function queueIO(task) {
  const pendingOperation = operation.then(task)
  operation = pendingOperation.catch(() => {})
  pendingOperation.catch(reportError)
  return pendingOperation
}
async function readCharacteristic(item) {
  if (state !== 'connected') return
  try { acceptPacket(item, await item.readValue(), 'read') }
  catch (error) { logError('read', item, error) }
}
async function subscribe(item, owner) {
  if (state !== 'connected') return false
  const existing = subscriptions.get(item)
  if (existing) { existing.owners.add(owner); return true }
  const listener = event => {
    if (event.target.value && state === 'connected') acceptPacket(item, event.target.value, 'notify')
  }
  item.addEventListener('characteristicvaluechanged', listener)
  try {
    await item.startNotifications()
    if (state !== 'connected' || !allCharacteristics().includes(item)) {
      item.removeEventListener('characteristicvaluechanged', listener)
      return false
    }
    subscriptions.set(item, {listener, owners:new Set([owner])})
    writeEvent('subscribe', item.uuid)
    return true
  } catch (error) {
    item.removeEventListener('characteristicvaluechanged', listener)
    logError('subscribe', item, error)
    return false
  }
}
async function unsubscribe(item, owner) {
  const entry = subscriptions.get(item)
  if (!entry || (owner && !entry.owners.has(owner))) return true
  if (!owner && entry.owners.has('qring')) {
    entry.owners.delete('explorer')
    return true
  }
  if (owner && entry.owners.size > 1) { entry.owners.delete(owner); return true }
  try {
    if (state === 'connected') await item.stopNotifications()
    item.removeEventListener('characteristicvaluechanged', entry.listener)
    subscriptions.delete(item)
    writeEvent('unsubscribe', item.uuid)
    return true
  } catch (error) { logError('unsubscribe',item,error); return false }
}
async function stopMeasurement() {
  if (state === 'demo') {
    demoMetric = null
    writeEvent('measurement-stopped','デモ')
  } else {
    const remaining = []
    for (const item of liveSubscription) if (!await unsubscribe(item,'live')) remaining.push(item)
    liveSubscription = remaining
    if (!remaining.length) liveMetric = null
  }
  renderServices()
  configureStatus()
  return !liveSubscription.length
}
async function measure(metric) {
  cancelQringRepeat()
  if (qringHeart && !await stopQringHeart('標準BLE測定へ切替')) return
  setChart(metric)
  if (!await stopMeasurement()) { notify('前の購読を解除できませんでした。',true); return }
  if (state === 'demo') {
    demoMetric = metric
    writeEvent('measurement-started',metric)
    demoSample()
  } else {
    for (const item of getMeasurement(metric)) if (await subscribe(item,'live')) liveSubscription.push(item)
    if (liveSubscription.length) liveMetric = metric
    else notify('選択した測定値を購読できませんでした。GATTの通信ログを確認してください。',true)
  }
  renderServices()
  configureStatus()
}
async function sendQring(channel, command) {
  if (state !== 'connected' || channel !== qringChannel) throw new Error('QRingの接続が切れました。')
  const bytes = qringRequest(command)
  const item = channel.write
  const receivedAt = now()
  const data = {receivedAt,direction:'TX',operation:command,serviceUuid:item.service.uuid,characteristicUuid:item.uuid,
    bytes:Array.from(bytes),hex:packetHex(bytes),byteLength:bytes.length,summary:'QRing互換テスト'}
  try {
    if (item.properties.writeWithoutResponse) await item.writeValueWithoutResponse(bytes)
    else await item.writeValueWithResponse(bytes)
    addPacket({...data,parseStatus:'sent',error:null})
  } catch (error) {
    addPacket({...data,parseStatus:'error',error:err(error)})
    throw error
  }
}
async function probeQringBattery() {
  const channel = qringChannel
  if (!channel || qringHeart || qringRepeat || qringProbe || !await subscribe(channel.receive,'qring')) return
  if (channel !== qringChannel) return
  qringVerified = false
  clearQringCopyStatus()
  qringStatus = '電池応答を待っています…'
  configureStatus()
  let finish
  const response = new Promise(resolve => { finish = resolve })
  qringProbe = {finish}
  const timer = setTimeout(() => finish(null),5000)
  try {
    await sendQring(channel,'battery')
    const result = await response
    qringBatteryResult = channel !== qringChannel ? 'BLE切断' : result?.summary ?? '応答なし（5秒）'
    if (channel !== qringChannel) return
    qringVerified = result?.status === 'ok'
    qringStatus = qringVerified ? result.summary + ' · 心拍測定を試せます。'
      : result?.summary ?? '電池応答がありませんでした。GATTの通信ログを確認してください。'
    if (!result) writeEvent('qring-timeout','電池応答なし')
  } catch (error) {
    qringBatteryResult = '送信失敗'
    if (channel === qringChannel) qringStatus = '電池問い合わせを送信できませんでした。'
    throw error
  } finally {
    clearTimeout(timer)
    qringProbe = null
    renderQringResults()
    await unsubscribe(channel.receive,'qring')
    renderServices()
    configureStatus()
  }
}
function cancelQringRepeat() {
  clearTimeout(qringRepeat?.timer)
  qringRepeat = null
}
async function startQringRepeat() {
  if (suiteRun || !qringVerified || qringRepeat || qringHeart || qringProbe || document.hidden) return
  for (let cycle = 1; cycle <= qringRepeatCount; cycle++) qringResults.delete('repeat-' + cycle)
  qringRepeat = {cycle:1,timer:null,lastSampleAt:null}
  await startNextQringCycle(qringRepeat)
}
async function startNextQringCycle(run) {
  if (qringRepeat !== run) return
  try {
    if (document.hidden || !await startQringHeart('repeat-' + run.cycle,run)) {
      if (qringRepeat === run) cancelQringRepeat()
    }
  } catch (error) {
    if (qringRepeat === run) cancelQringRepeat()
    throw error
  } finally {
    configureStatus()
  }
}
async function startQringHeart(mode,run = null) {
  const channel = qringChannel
  if (suiteRun || !channel || !qringVerified || qringHeart || qringProbe || qringRepeat !== run || document.hidden) return false
  if (!await stopMeasurement() || !await subscribe(channel.receive,'qring')) return false
  if (suiteRun || channel !== qringChannel || document.hidden || qringRepeat !== run) {
    await unsubscribe(channel.receive,'qring')
    return false
  }
  const metric = Object.hasOwn(qringModes,mode) ? mode : 'heart'
  const config = qringModes[metric]
  const {label} = config
  const result = {mode, metric, firstNotificationMs:null, lastNotificationMs:null, firstSampleMs:null, lastSampleMs:null,
    samples:0, samplesAfter30s:0, continueSentAtMs:null, continueError:false, outcome:'測定中'}
  const test = {channel,result,run,config,startedAt:performance.now(),continueTimer:null,quietTimer:null}
  qringHeart = test
  qringResults.set(mode,result)
  clearQringCopyStatus()
  renderQringResults()
  qringStatus = label + 'を測定中。' + (run ? ' 自動測定 ' + run.cycle + '/' + qringRepeatCount : '')
  if (config.chart) setChart(config.chart)
  configureStatus()
  try {
    await sendQring(channel,config.start)
    if (channel !== qringChannel) return false
    writeEvent('qring-test-start',mode)
    if (mode === 'continue') {
      test.continueTimer = setTimeout(() => queueIO(() => sendQringContinue(test)),
        Math.max(0,qringContinueAtMs - (performance.now() - test.startedAt)))
    }
    if (!config.openEnded) qringTimer = setTimeout(() => queueIO(() => {
      if (qringHeart !== test) return
      const outcome = result.samples ? '60秒で終了' : result.firstNotificationMs == null ? '通知なし' : '有効値なし'
      return stopQringHeart(outcome,true)
    }),Math.max(0,qringTestLimitMs - (performance.now() - test.startedAt)))
    return true
  } catch (error) {
    if (qringHeart === test) {
      finishQringTest(test,'開始送信失敗')
      qringHeart = null
      qringStatus = label + 'の開始コマンドを送信できませんでした。'
      await unsubscribe(channel.receive,'qring')
    }
    throw error
  } finally {
    renderServices()
    configureStatus()
  }
}
async function sendQringContinue(test) {
  if (qringHeart !== test || test.stopping) return
  const offset = performance.now() - test.startedAt
  // A delayed callback must not send a continuation after the trial window.
  if (offset >= qringTestLimitMs) return
  try {
    await sendQring(test.channel,'heartContinue')
    if (qringHeart === test) {
      test.result.continueSentAtMs = offset
      writeEvent('qring-heart-continue','開始後 ' + formatTrialTime(offset))
    }
  } catch (error) {
    test.result.continueError = true
    reportError(error)
  }
  renderQringResults()
}
function formatTrialTime(ms) {
  return ms == null ? '—' : (ms / 1000).toFixed(1) + ' 秒'
}
function qringTrials() {
  const trials = [['stream','リアルタイム心拍'],['motion','加速度（生）'],['normal','心拍・通常'],['continue','心拍・Continue'],['oxygen','SpO₂']]
  for (let cycle = 1; cycle <= qringRepeatCount; cycle++) {
    if (qringResults.has('repeat-' + cycle)) trials.push(['repeat-' + cycle,'心拍・自動 ' + cycle])
  }
  return trials.map(([mode,label]) => ({label,result:qringResults.get(mode)}))
}
function formatTrialRange(first,last) {
  return first == null ? '—' : formatTrialTime(first) + ' 〜 ' + formatTrialTime(last)
}
function renderQringResults() {
  const rows = qringTrials().map(({label,result}) => {
    if (!result) return [label,'未測定','—','—','—','—','—','—']
    return [label,result.outcome,formatTrialRange(result.firstNotificationMs,result.lastNotificationMs),
      formatTrialRange(result.firstSampleMs,result.lastSampleMs),result.rawFrames != null ? result.rawFrames + ' 件（生）' : result.samples,result.samplesAfter30s,
      result.continueError ? '送信失敗' : formatTrialTime(result.continueSentAtMs),formatTrialTime(result.gapMs)]
  })
  $('qring-results').replaceChildren(table(['測定方法','状態','初回〜最終通知','初回〜最終有効値',
    '有効値／生フレーム','30秒以降の件数','Continue送信','前回の有効値からの間隔'],rows,''))
  $('qring-copy').disabled = !qringBatteryResult && !qringResults.size
}
function clearQringCopyStatus() {
  $('qring-copy-status').textContent = ''
  $('qring-copy-text').value = ''
  $('qring-copy-fallback').hidden = true
}
function formatQringReport() {
  const firmware = values.get('firmware')?.value
  const batteryStatus = values.get('batteryStatus')?.value
  const lines = ['BLE Wearable Lab — QRing検証結果（時刻は各測定の開始から）']
  if (firmware) lines.push('ファームウェア ' + firmware)
  if (qringBatteryResult) lines.push('電池確認: ' + qringBatteryResult + (qringBatteryResult.startsWith('QRing 残量') && batteryStatus ? '（' + batteryStatus + '）' : ''))
  for (const {label,result} of qringTrials()) {
    if (!result) continue
    const notificationRange = formatTrialRange(result.firstNotificationMs,result.lastNotificationMs)
    const sampleRange = formatTrialRange(result.firstSampleMs,result.lastSampleMs)
    const parts = ['通知 ' + notificationRange,'有効値 ' + sampleRange]
    if (result.minValue != null) {
      const range = result.minValue === result.maxValue ? result.minValue : result.minValue + '〜' + result.maxValue
      parts.push('値 ' + range + ' ' + result.unit)
    }
    if (result.metric === 'motion') parts.push('生フレーム ' + (result.rawFrames ?? 0) + '件')
    else parts.push(result.samples + '件（30秒以降 ' + result.samplesAfter30s + '件）')
    if (result.mode === 'continue') {
      parts.push('Continue ' + (result.continueError ? '送信失敗' : formatTrialTime(result.continueSentAtMs)))
    }
    if (result.gapMs != null) parts.push('試行間の欠測 ' + formatTrialTime(result.gapMs))
    lines.push('- ' + label + '（' + result.outcome + '） ' + parts.join(' / '))
  }
  return lines.join('\n')
}
async function copyQringReport() {
  if (!qringBatteryResult && !qringResults.size) return
  const report = formatQringReport()
  clearQringCopyStatus()
  try {
    await navigator.clipboard.writeText(report)
    $('qring-copy-status').textContent = 'コピーしました。チャットに貼り付けられます。'
  } catch {
    const field = $('qring-copy-text')
    field.value = report
    $('qring-copy-fallback').hidden = false
    field.focus()
    field.select()
    $('qring-copy-status').textContent = '自動コピーが使えませんでした。選択したテキストをコピーしてください。'
  }
}
function finishQringTest(test,outcome) {
  clearTimeout(test.continueTimer)
  clearTimeout(test.quietTimer)
  test.result.outcome = outcome
  writeEvent('qring-test-summary',JSON.stringify(test.result))
  renderQringResults()
}
async function stopQringHeart(message, advance = false) {
  if (!advance) cancelQringRepeat()
  const test = qringHeart
  if (!test) {
    qringStatus = message
    configureStatus()
    return true
  }
  clearTimeout(qringTimer)
  clearTimeout(test.continueTimer)
  clearTimeout(test.quietTimer)
  test.stopping = true
  try {
    await sendQring(test.channel,test.config.stop)
  } catch (error) {
    cancelQringRepeat()
    if (qringHeart === test) {
      test.result.outcome = '停止送信失敗'
      renderQringResults()
      qringStatus = '停止コマンドの送信に失敗しました。もう一度停止を試せます。'
    }
    reportError(error)
    configureStatus()
    return false
  }
  if (qringHeart === test) {
    finishQringTest(test,message)
    qringHeart = null
    qringStatus = message + ' · 停止コマンド送信済み'
    writeEvent('qring-test-stop','停止コマンド送信')
    const released = await unsubscribe(test.channel.receive,'qring')
    const run = test.run
    if (run && run === qringRepeat) {
      if (released && run.cycle < qringRepeatCount && test.channel === qringChannel && !document.hidden) {
        run.cycle++
        qringStatus = '次の自動測定を待機中。'
        run.timer = setTimeout(() => queueIO(() => startNextQringCycle(run)),qringPauseMs)
      } else cancelQringRepeat()
    }
    renderServices()
    configureStatus()
  }
  return true
}
function packetHex(bytes) {
  return Array.from(bytes,byte => byte.toString(16).padStart(2,'0').toUpperCase()).join(' ')
}
function renderServices() {
  const container = $('services')
  const open = new Set([...container.querySelectorAll('details[open]')].map(item => item.dataset.uuid))
  container.replaceChildren()
  $('gatt-info').textContent = state === 'connected' ? '許可済みサービス ' + services.length + ' 件 · 特性 ' + allCharacteristics().length + ' 件' : '接続すると許可済みのGATTサービスが表示されます。'
  for (const service of services) {
    const details = el('details', undefined, 'service')
    details.dataset.uuid = service.uuid
    details.open = open.has(service.uuid) || services.length === 1
    details.append(el('summary', (names.get(service.uuid) ?? 'カスタムサービス') + ' · ' + service.characteristics.length + ' 件'), el('code',service.uuid,'uuid'))
    for (const item of service.characteristics) {
      const row = el('div', undefined, 'characteristic')
      const info = el('div')
      info.append(el('code', item.uuid, 'uuid'), ...propNames(item).map(prop => el('span',prop,'tag')))
      const controls = el('div', undefined, 'actions')
      if (item.properties.read) controls.append(button('読取', () => { if (!suiteRun) queueIO(() => readCharacteristic(item)) }))
      if (canSubscribe(item)) controls.append(button(subscriptions.has(item) ? '解除' : '購読', () => queueIO(async () => {
        if (subscriptions.has(item)) {
          if (await unsubscribe(item)) liveSubscription = liveSubscription.filter(active => active !== item)
        } else await subscribe(item, 'explorer')
        renderServices(); configureStatus()
      })))
      for (const control of controls.children) control.disabled = !!suiteRun
      row.append(info, controls)
      details.append(row)
    }
    container.append(details)
  }
}

function resetLive() {
  lastReceived = null
  lastGap = false
  values = new Map()
  series = {heartRate:[], oxygen:[]}
  summaries = {}
  packets = []
  refresh()
}
function writeEvent(type, detail) {
  if (!capture) return
  pending.events.push({id:identifier(), sessionId:capture.id, receivedAt:now(), type, detail})
  scheduleFlush()
}
function logError(operationName, item, error) {
  addPacket({operation:operationName, serviceUuid:item?.service.uuid, characteristicUuid:item?.uuid, direction:'—',
    receivedAt:now(), hex:'', byteLength:0, bytes:[], parseStatus:'error', summary:'', error:err(error)})
  if (capture) writeEvent('gatt-error',operationName + ' · ' + err(error))
}
function addPacket(data) {
  const packet = {id:identifier(), sessionId:capture?.id ?? null, elapsedMs:started ? Date.now() - started : null,
    source:state === 'demo' ? 'demo' : 'device', ...data}
  packets.push(packet)
  if (packets.length > 300) packets.shift()
  if (capture) { pending.packets.push(packet); scheduleFlush() }
  refresh()
  return packet
}
function acceptPacket(item, view, kind) {
  const receivedAt = now()
  const receivedMs = performance.now()
  lastReceived = receivedAt
  const bytes = Array.from(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
  const hex = packetHex(bytes)
  const vendor = item === qringChannel?.receive
  const result = vendor ? parseQringReply(view,suiteRun?.mode ?? (qringProbe ? 'battery' : qringHeart && !qringHeart.stopping ? qringHeart.result.metric : null))
    : parsePacket(item.service.uuid, item.uuid, view)
  const packet = addPacket({receivedAt, direction:'RX', operation:kind, serviceUuid:item.service.uuid, characteristicUuid:item.uuid,
    hex, bytes, byteLength:bytes.length, parseStatus:result.status, summary:result.summary, error:null})
  for (const reading of result.readings) {
    acceptReading(reading,packet,vendor ? 'qring-r02-experimental' : 'standard-gatt')
  }
  if (suiteRun?.receive && vendor && suiteRun.mode !== 'standardTemperature') {
    suiteRun.receive(result,hex.split(' ').slice(0,2).join(' '))
  }
  if (suiteRun?.receive && suiteRun.mode === 'standardTemperature' && suiteRun.temperature?.includes(item)) {
    const reading = result.readings[0]
    const normalized = reading?.unit === '°F' ? {...result,readings:[{...reading,value:(reading.value - 32) / 1.8,unit:'°C'}]} : result
    suiteRun.receive(normalized,item.uuid.slice(4,8).toUpperCase())
  }
  if (vendor && qringProbe && result.status !== 'raw') qringProbe.finish(result)
  if (vendor && qringHeart && !qringHeart.stopping) {
    const test = qringHeart
    if (result.status === 'ok' && test.run) {
      if (!test.result.samples && test.run.lastSampleAt != null) test.result.gapMs = receivedMs - test.run.lastSampleAt
      test.run.lastSampleAt = receivedMs
    }
    if (result.status === 'ok') {
      const {value,unit} = result.readings[0]
      test.result.minValue = Math.min(test.result.minValue ?? value,value)
      test.result.maxValue = Math.max(test.result.maxValue ?? value,value)
      test.result.unit = unit
    }
    const rawMotion = test.result.metric === 'motion' && result.status === 'reply'
    if (rawMotion) {
      const offset = receivedMs - test.startedAt
      test.result.firstNotificationMs ??= offset
      test.result.lastNotificationMs = offset
      test.result.rawFrames = (test.result.rawFrames ?? 0) + 1
      qringStatus = '加速度生データ ' + test.result.rawFrames + ' 件 · 最終受信 ' + time(receivedAt)
    }
    recordHeartNotification(test.result,result.status,receivedMs - test.startedAt)
    if (test.run && test.result.samples && ['ok','pending'].includes(result.status)) {
      clearTimeout(test.quietTimer)
      test.quietTimer = setTimeout(() => queueIO(() => {
        if (qringHeart === test && !test.stopping &&
          performance.now() - test.startedAt - test.result.lastNotificationMs >= qringQuietMs) {
          return stopQringHeart('通知が4秒停止',true)
        }
      }),qringQuietMs)
    }
    if (result.status === 'ok') qringStatus = result.summary + (test.run ? ' · 自動測定 ' + test.run.cycle + '/' + qringRepeatCount : test.config.openEnded ? ' · リアルタイム測定中' : ' · 試験中（最大60秒）')
    if (rawMotion || result.status === 'ok' || result.status === 'pending') renderQringResults()
  }
  if (vendor && qringHeart && result.status === 'error') {
    qringStatus = result.summary
    const test = qringHeart
    queueIO(() => { if (qringHeart === test && !test.stopping) return stopQringHeart(result.summary) })
  }
}
function acceptReading(data, packet, protocol) {
  const reading = {id:identifier(), sessionId:capture?.id ?? null, receivedAt:packet.receivedAt, deviceTimestamp:null,
    source:packet.source, protocol, parserVersion:protocol === 'standard-gatt' ? parserVersion : 'qring-r02/1',
    quality:packet.source === 'demo' ? 'simulated' : protocol === 'standard-gatt' ? 'decoded' : 'experimental',
    packetId:packet.id, ...data}
  const previous = values.get(reading.metric)
  values.set(reading.metric, reading)
  if (Object.hasOwn(series,reading.metric) && Number.isFinite(reading.value)) {
    const samples = series[reading.metric]
    const t = Date.parse(reading.receivedAt)
    samples.push({x:t,y:reading.value})
    while (samples.length > 3000 || samples[0]?.x < t - 65_000) samples.shift()
    const stats = summaries[reading.metric] ??= {n:0, total:0, min:Infinity, max:-Infinity, intervals:[], maxGap:0}
    stats.n++
    stats.total += reading.value
    stats.min = Math.min(stats.min, reading.value)
    stats.max = Math.max(stats.max, reading.value)
    if (previous) {
      const interval = t - Date.parse(previous.receivedAt)
      stats.intervals.push(interval)
      if (stats.intervals.length > 300) stats.intervals.shift()
      stats.maxGap = Math.max(stats.maxGap, interval)
    }
  }
  if (capture) { pending.readings.push(reading); scheduleFlush() }
}
function scheduleFlush() {
  if (!flushTimer && !storageFailure && !closingCapture) flushTimer = setTimeout(() => { flushTimer = null; flush().catch(persistError) }, 850)
}
function persistError(error) {
  storageFailure = true
  notify('端末への保存に失敗しました。ログ停止で再試行できます。' + ' ' + err(error),true)
  configureStatus()
}
function enqueueWrite(task) {
  const result = writes.then(task)
  writes = result.catch(() => {})
  return result
}
function flush() {
  return enqueueWrite(async () => {
    if (!Object.values(pending).some(rows => rows.length)) return
    const batch = pending
    pending = emptyBatch()
    try { await store.append(batch) }
    catch (error) {
      for (const key of Object.keys(batch)) pending[key] = batch[key].concat(pending[key])
      throw error
    }
  })
}
function saveMetadata() {
  if (!capture) return
  const metadata = {...capture, gatt:snapshot()}
  capture.gatt = metadata.gatt
  enqueueWrite(() => store.saveSession(metadata)).catch(persistError)
}
async function startCapture() {
  if (capture || closingCapture || !storageReady || !['connected','demo'].includes(state)) return
  const gatt = snapshot()
  const session = {id:identifier(), startedAt:now(), endedAt:null, source:state === 'demo' ? 'demo' : 'device',
    deviceName:state === 'demo' ? 'シミュレーションデバイス' : device?.name ?? null,
    deviceId:state === 'demo' ? null : device?.id ?? null, connectionMode:state === 'demo' ? 'demo' : connectionMode,
    requestedServices:state === 'demo' ? [] : [...requested], parserVersion, gatt,
    environment:{userAgent:navigator.userAgent, secureContext:isSecureContext, topLevel:self === top, bluetoothAvailability:btAvailable,
      permissionsPolicy:diagnose(), wakeLock:!!wakeLock, timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone}}
  closingCapture = true
  configureStatus()
  try {
    await store.saveSession(session)
    if (!['connected','demo'].includes(state)) {
      await store.saveSession({...session,endedAt:now()})
      notify('ログ開始中に接続が切断されました。',true)
      return
    }
    capture = session
    storageFailure = false
    $('capture-status').textContent = '記録中'
    writeEvent('capture-started','ログ開始')
    if (state === 'demo') demoSample()
    notify('')
  } finally { closingCapture = false; scheduleFlush(); configureStatus() }
}
async function stopCapture() {
  if (!capture || closingCapture) return
  clearTimeout(flushTimer)
  flushTimer = null
  closingCapture = true
  configureStatus()
  try {
    writeEvent('capture-stopped','ログ停止')
    await flush()
    const session = {...capture, endedAt:now()}
    while (Object.values(pending).some(rows => rows.length)) await flush()
    // Stop accepting samples into this session before the final database write.
    capture = null
    try { await enqueueWrite(() => store.saveSession(session)) }
    catch (error) { capture = session; throw error }
    storageFailure = false
    notify('セッションを保存しました。')
    if (!$('sessions').hidden) await updateSessionList()
  } catch (error) { persistError(error) }
  finally { closingCapture = false; configureStatus() }
}
function startDemo() {
  if (busy || capture || state === 'connected') return
  resetLive()
  state = 'demo'
  $('standard-controls').open = true
  started = Date.now()
  demoTick = 0
  demoMetric = 'heartRate'
  const battery = {service:{uuid:standard[1]}, uuid:uuid(0x2a19)}
  acceptPacket(battery, new DataView(Uint8Array.of(84).buffer),'demo')
  demoSample()
  demoTimer = setInterval(demoSample,1000)
  notify('デモモードです。値と通信ログはシミュレーションです。')
  configureStatus()
}
function demoSample() {
  if (state !== 'demo' || !demoMetric) return
  demoTick++
  const bpm = Math.round(73 + Math.sin(demoTick / 3) * 6 + Math.sin(demoTick / 1.8) * 2)
  const rr = Math.round(61440 / bpm)
  if (demoMetric === 'heartRate') {
    acceptPacket({service:{uuid:standard[0]},uuid:uuid(0x2a37)}, new DataView(Uint8Array.of(0x10,bpm,rr & 255,rr >> 8).buffer),'demo')
  } else {
    const oxygen = Math.round(97 + Math.sin(demoTick / 3))
    acceptPacket({service:{uuid:standard[3]},uuid:uuid(0x2a5f)}, new DataView(Uint8Array.of(0,oxygen,0,bpm,0).buffer),'demo')
  }
}
function formatValue(value, metric) {
  if (value == null) return '未確認'
  if (metric === 'rrInterval') return Math.round(value * 1000).toString()
  return typeof value === 'number' ? Number(value.toFixed(2)).toString() : String(value)
}
function renderMetrics() {
  const items = ['heartRate','oxygen','rrInterval','battery']
  const units = ['BPM','%','ms','%']
  $('metrics').replaceChildren(...items.map((metric,index) => {
    const card = el('div',undefined,'metric')
    const value = values.get(metric)?.value
    card.append(el('h2',metricLabels[metric]),el('strong',formatValue(value,metric),value == null ? 'empty' : ''))
    if (value != null) card.append(el('small',units[index]))
    return card
  }))
}
function setChart(metric) {
  chartMetric = metric
  $('chart-heart').setAttribute('aria-pressed',metric === 'heartRate')
  $('chart-oxygen').setAttribute('aria-pressed',metric === 'oxygen')
  refresh()
}
function drawChart() {
  const canvas = $('chart')
  const width = canvas.clientWidth, height = canvas.clientHeight
  if (!width || !height) return
  const scale = Math.min(devicePixelRatio || 1,2)
  canvas.width = Math.round(width * scale)
  canvas.height = Math.round(height * scale)
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.scale(scale,scale)
  const end = Date.now(), from = end - 60_000
  const points = series[chartMetric].filter(point => point.x >= from)
  const oxygen = chartMetric === 'oxygen'
  const lo = Math.min(oxygen ? 90 : 50,...points.map(point => Math.floor(point.y / 10) * 10))
  const hi = Math.max(oxygen ? 100 : 100,...points.map(point => Math.ceil(point.y / 10) * 10))
  const left = 35, right = width - 12, top = 10, bottom = height - 25
  const x = value => left + ((value - from) / 60_000) * (right - left)
  const y = value => bottom - (value - lo) / (hi - lo) * (bottom - top)
  ctx.font = '11px system-ui'
  ctx.fillStyle = '#9db2a7'
  ctx.strokeStyle = '#34473d'
  ctx.textAlign = 'right'
  for (let index = 0; index <= 4; index++) {
    const value = lo + (hi - lo) * index / 4
    const row = y(value)
    ctx.beginPath(); ctx.moveTo(left,row); ctx.lineTo(right,row); ctx.stroke()
    ctx.fillText(String(Math.round(value)),left - 7,row + 4)
  }
  ctx.textAlign = 'center'
  for (let index = 0; index < 5; index++) {
    const label = index === 4 ? '現在' : '−' + (60 - index * 15) + '秒'
    const column = left + (right - left) * index / 4
    ctx.fillText(label,Math.min(width - 13,column),height - 5)
  }
  ctx.strokeStyle = oxygen ? '#97ddec' : '#a9f0b3'
  ctx.fillStyle = ctx.strokeStyle
  ctx.lineWidth = 2
  ctx.beginPath()
  for (const [index, point] of points.entries()) {
    if (!index || point.x - points[index-1].x > 5000) ctx.moveTo(x(point.x),y(point.y))
    else ctx.lineTo(x(point.x),y(point.y))
  }
  ctx.stroke()
  if (points.length) {
    const last = points.at(-1)
    ctx.beginPath(); ctx.arc(x(last.x),y(last.y),3,0,Math.PI*2); ctx.fill()
  }
  $('plot-empty').hidden = !!points.length
  const stats = summaries[chartMetric]
  const sorted = stats?.intervals.toSorted((a,b) => a-b) ?? []
  const mid = Math.floor(sorted.length/2)
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid-1]+sorted[mid])/2
  const data = [['最小',stats?.min],['最大',stats?.max],['平均',stats ? stats.total/stats.n : null],
    ['受信間隔（中央値）',sorted.length ? (median/1000).toFixed(2)+' s' : null],
    ['最大受信間隔',sorted.length ? (stats.maxGap/1000).toFixed(2)+' s' : null],['件数',stats?.n ?? 0]]
  $('stats').replaceChildren(...data.map(([label,value]) => {
    const item = el('div',undefined,'stat')
    item.append(el('span',label),el('b',typeof value === 'number' ? value.toLocaleString('ja-JP',{maximumFractionDigits:1}) : value ?? '—'))
    return item
  }))
}
function table(headers, rows, emptyText) {
  if (!rows.length) return el('p',emptyText)
  const result = el('table'), head = result.createTHead().insertRow(), body = result.createTBody()
  for (const header of headers) { const cell = el('th',header); cell.scope = 'col'; head.append(cell) }
  for (const data of rows) {
    const row = body.insertRow()
    for (const entry of data) {
      const cell = row.insertCell()
      if (entry instanceof Node) cell.append(entry)
      else cell.textContent = entry ?? '—'
    }
  }
  return result
}
function filteredPackets() {
  const query = $('packet-filter').value.trim().toLowerCase()
  return packets.filter(item => !query || [item.serviceUuid,item.characteristicUuid,item.hex,item.operation,item.summary,item.error].join(' ').toLowerCase().includes(query)).toReversed()
}
function renderPackets() {
  $('packets').replaceChildren(table(['受信時刻','方向・操作','UUID','HEX / 長さ','解析・エラー'], filteredPackets().map(item => [
    time(item.receivedAt),item.direction + ' · ' + item.operation,
    el('code',[item.serviceUuid,item.characteristicUuid].filter(Boolean).join(' / ') || '—'),
    el('code',item.hex ? item.hex + '  (' + item.byteLength + ' B)' : '—'),
    [item.parseStatus,item.summary,item.error].filter(Boolean).join(' · ')
  ]),'通信ログはありません。'))
}
function refresh() {
  if (refreshHandle) return
  refreshHandle = requestAnimationFrame(() => {
    refreshHandle = null
    configureStatus()
    if (!$('live').hidden) { renderMetrics(); drawChart() }
    if (!$('gatt').hidden) renderPackets()
  })
}
function refreshHistory() {
  const from = $('date-from').value, to = $('date-to').value
  if (!from || !to) return
  if (from > to) { $('history-info').textContent = '終了日には開始日以降を指定してください。'; $('history-results').replaceChildren(); return }
  const candidate = services.some(service => qring.includes(service.uuid))
  $('history-info').textContent = from + ' 〜 ' + to + ' · ' + (candidate ? 'QRing候補サービスを検出。Y27の当日分は一括検証で応答を確認済みです。' :
    state === 'connected' ? '確認できた標準サービスには、この画面で取得できる機器履歴がありません。' : 'デバイス接続と互換性の確認待ちです。')
  const status = state === 'connected' && !candidate && services.length ? '非対応（確認済みサービス）' : '未検証'
  $('history-results').replaceChildren(table(['測定項目','取得状況'],['心拍','活動（歩数・距離・消費カロリー）','SpO₂','HRV','睡眠'].map(name => [name,status]),''))
}

async function updateSessionList() {
  const container = $('session-list')
  if (!storageReady) {
    container.replaceChildren(el('p','IndexedDBの準備ができていません。'))
    $('clear').disabled = true
    return
  }
  const items = await store.listSessions()
  $('clear').disabled = !items.length || !!capture || closingCapture
  container.replaceChildren()
  if (!items.length) container.append(el('p','保存済みのセッションはありません。','hint'))
  for (const session of items) {
    const row = el('div',undefined,'session-row'), info = el('div'), actions = el('div',undefined,'actions')
    const label = (session.source === 'demo' ? 'デモ' : '実機') + ' · ' + (session.deviceName || '名称未公開の機器')
    const date = el('time',new Date(session.startedAt).toLocaleString('ja-JP') + (session.endedAt ? '' : ' · 終了時刻なし'))
    date.dateTime = session.startedAt
    info.append(el('strong',label),date)
    const remove = button('削除', async () => {
      if (session.id === capture?.id || closingCapture || !confirm('このセッションを削除しますか？')) return
      try {
        await store.deleteSession(session.id)
        if (saved?.session.id === session.id) { saved = null; $('saved-detail').hidden = true }
        await updateSessionList()
      } catch (error) { reportError(error) }
    })
    remove.className = 'danger'
    remove.disabled = session.id === capture?.id
    actions.append(button('表示', () => openSession(session.id).catch(reportError)),remove)
    row.append(info,actions)
    container.append(row)
  }
}
async function openSession(id) {
  if (id === capture?.id) await flush()
  const result = await store.loadSession(id)
  if (!result.session) return
  for (const key of ['readings','packets','events']) result[key].sort((a,b) => a.receivedAt.localeCompare(b.receivedAt))
  saved = result
  const {session, readings, packets:raw, events} = result
  $('saved-name').textContent = (session.source === 'demo' ? 'デモ' : '実機') + ' · ' + (session.deviceName || '名称未公開の機器')
  $('saved-summary').textContent = '測定 ' + readings.length + ' 件 · パケット ' + raw.length + ' 件 · イベント ' + events.length + ' 件'
  $('saved-readings').replaceChildren(table(['受信時刻','項目','値','単位'],readings.slice(-100).toReversed().map(row => [
    time(row.receivedAt),metricLabels[row.metric] ?? row.metric,row.value,row.unit
  ]),'保存された測定値はありません。'))
  if (readings.length > 100) $('saved-readings').append(el('p','最新100件を表示。ファイルには全件を出力します。','hint'))
  $('saved-detail').hidden = false
}
async function clearSessions() {
  if (capture || closingCapture || !confirm('保存した全セッションとデバイス情報を消去しますか？')) return
  await store.clear()
  saved = null
  $('saved-detail').hidden = true
  await updateSessionList()
}
function csvCell(value) {
  let text = String(value ?? '')
  if (typeof value === 'string' && /^\s*[=+@-]/.test(text)) text = "'" + text
  return '"' + text.replaceAll('"','""') + '"'
}
function download(name, data, type) {
  const url = URL.createObjectURL(new Blob([data],{type}))
  const link = el('a')
  link.href = url
  link.download = name
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url),15_000)
}
function exportSession(format) {
  if (!saved) return
  const {session,readings} = saved
  const name = 'ble-' + session.source + '-' + session.startedAt.replaceAll(':','-')
  if (format === 'json') {
    download(name+'.json',JSON.stringify({schemaVersion:1,...saved},null,2),'application/json')
    return
  }
  const keys = ['sessionId','receivedAt','deviceTimestamp','metric','value','unit','source','protocol','parserVersion','quality','packetId']
  const csv = [keys.join(','),...readings.map(row => keys.map(key => csvCell(row[key])).join(','))].join('\r\n')
  download(name+'.csv','\uFEFF'+csv,'text/csv;charset=utf-8')
}
async function updateWake() {
  if (!$('wake').checked) {
    if (wakeLock) await wakeLock.release()
  } else if (document.visibilityState === 'visible' && !wakeLock) {
    try {
      const lock = await navigator.wakeLock.request('screen')
      wakeLock = lock
      lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; diagnose() })
      if (!$('wake').checked) await lock.release()
    } catch (error) { $('wake').checked = false; reportError(error) }
  }
  diagnose()
}
function temperatureCharacteristics() {
  const pairs = [[uuid(0x1809),uuid(0x2a1c)],[uuid(0x1809),uuid(0x2a1e)],[uuid(0x181a),uuid(0x2a6e)]]
  return allCharacteristics().filter(item => (item.properties.read || canSubscribe(item)) &&
    pairs.some(([service,characteristic]) => item.service.uuid === service && item.uuid === characteristic))
}
function suiteServices() {
  if (state !== 'connected') return suiteReport?.services ?? ''
  const marks = [
    ['標準心拍',getMeasurement('heartRate').length > 0],
    ['標準SpO₂',getMeasurement('oxygen').length > 0],
    ['標準温度',temperatureCharacteristics().length > 0],
    ['QRing通信',!!qringChannel],
    ['Big Data',services.some(service => service.uuid === qring[1])]
  ]
  return marks.map(([label,found]) => label + ' ' + (found ? '検出' : '未検出')).join(' / ')
}
function abortSuite(reason) {
  if (!suiteRun || suiteRun.controller.signal.aborted) return
  suiteRun.reason = reason
  suiteRun.controller.abort()
  configureStatus()
}
function suiteValue(row) {
  if (row.min == null) return '—'
  return (row.min === row.max ? row.min : row.min + '〜' + row.max) + ' ' + row.unit
}
function renderSuite() {
  const rows = suiteReport?.rows ?? [...suiteTrials,...sensorTrials].map(({label}) => ({label,status:'未実施'}))
  $('suite-results').replaceChildren(table(['試験','状態','値','最初〜最後の有効値','件数','30秒以降','45秒以降','応答数'],rows.map(row => [
    row.label,row.status,suiteValue(row),formatTrialRange(row.firstValue,row.lastValue),
    row.samples ?? '—',row.after30 ?? '—',row.after45 ?? '—',row.responses ?? '—'
  ]),''))
}
function startSuite(sensors = false) {
  const channel = qringChannel
  if ($(sensors ? 'suite-sensors' : 'suite-start').disabled || document.hidden) return
  const trials = sensors ? [suiteTrials[0], ...sensorTrials] : suiteTrials
  const run = {controller:new AbortController()}
  const report = {
    services:suiteServices(),firmware:values.get('firmware')?.value,status:'検証中',
    sensors,rows:trials.map(({label}) => ({label,status:'未実施',responses:0,samples:0,after30:0,after45:0,
      frames:{},valueFrames:{},invalid:0,maxGap:0,extraSent:0,
      motion:{rest:{count:0,changes:0},motion:{count:0,changes:0}}}))
  }
  suiteRun = run
  suiteReport = report
  clearSuiteCopy()
  configureStatus()
  renderServices()
  renderSuite()
  queueIO(() => executeSuite(run,channel,report,trials))
}
async function executeSuite(run,channel,report,trials) {
  const signal = run.controller.signal
  let vendorReady = false
  try {
    if (signal.aborted) return
    if (!await stopMeasurement()) throw new Error('前の測定を停止できませんでした。')
    if (channel) vendorReady = await subscribe(channel.receive,'suite')
    if (!report.sensors && !vendorReady) throw new Error('QRing通知を準備できませんでした。')
    for (const [index,spec] of trials.entries()) {
      if (signal.aborted) break
      const row = report.rows[index]
      if (!report.sensors && index > 0 && report.rows[0].samples === 0) {
        report.status = '電池応答を確認できず中止'
        break
      }
      if (spec.mode !== 'standardTemperature' && !vendorReady) { row.status = 'QRing通知を利用できない'; continue }
      if (spec.mode === 'motion' && !report.rows[0].samples) { row.status = '電池応答がなく未試験'; continue }
      run.mode = spec.mode
      const title = (index+1) + '/' + trials.length + ' ' + spec.label
      const update = () => {
        if (spec.motionAt) {
          const message = title + (row.phase === 'motion' ? ' · パッチをゆっくり傾けてください' : ' · パッチを静止させてください')
          if ($('suite-status').textContent !== message) $('suite-status').textContent = message
        }
        renderSuite()
      }
      $('suite-status').textContent = title
      let trial = spec
      if (spec.mode === 'standardTemperature') {
        run.temperature = temperatureCharacteristics()
        if (!run.temperature.length) { row.status = '温度特性未検出'; continue }
        trial = {...spec,prepare:async () => {
          for (const item of run.temperature) {
            if (signal.aborted) break
            if (canSubscribe(item)) await subscribe(item,'suite')
            if (item.properties.read) await readCharacteristic(item)
          }
        }}
      }
      await runSuiteTrial(trial,row,{
        signal,send:command => sendQring(channel,command),
        listen:fn => { run.receive = fn; return () => { run.receive = null; run.mode = null } },
        onUpdate:update
      })
      for (const item of run.temperature ?? []) await unsubscribe(item,'suite')
      run.temperature = null
      writeEvent('qring-suite-result',JSON.stringify(row))
      if (spec.stop && !signal.aborted) await new Promise(resolve => setTimeout(resolve,2000))
    }
  } catch (error) {
    if (!signal.aborted) report.status = '中止 · ' + err(error)
  } finally {
    if (channel) await unsubscribe(channel.receive,'suite')
    for (const item of run.temperature ?? []) await unsubscribe(item,'suite')
    if (signal.aborted) report.status = '中断 · ' + run.reason
    else if (report.status === '検証中') report.status = '検証終了'
    $('suite-status').textContent = report.status
    suiteRun = null
    configureStatus()
    renderServices()
    renderSuite()
  }
}
function clearSuiteCopy() {
  $('suite-copy-status').textContent = ''
  $('suite-fallback').hidden = true
  $('suite-text').value = ''
}
async function copySuite() {
  if (!suiteReport) return
  const {firmware,services,rows,status,sensors} = suiteReport
  const lines = ['BLE Wearable Lab — ' + (sensors ? '温度・加速度検証' : 'QRing一括検証') + '（時刻は各試験開始から）',status,firmware && 'ファームウェア ' + firmware,services]
  for (const row of rows) {
    if (row.status === '未実施') {
      lines.push('- ' + row.label + ' 未実施')
      continue
    }
    const parts = ['通知 ' + formatTrialRange(row.firstRx,row.lastRx),'有効値 ' + formatTrialRange(row.firstValue,row.lastValue),
      suiteValue(row),row.samples + '件（30秒以降 ' + row.after30 + ' / 45秒以降 ' + row.after45 + '）',
      '応答 ' + row.responses + '件', '最長有効値間隔 ' + formatTrialTime(row.samples > 1 ? row.maxGap : null)]
    if (Object.keys(row.valueFrames).length) parts.push('有効値の応答種別 ' + Object.entries(row.valueFrames).map(([key,count]) => key + '=' + count).join(', '))
    if (row.extraSent) parts.push('追加送信 ' + row.extraSent + '回')
    if (row.invalid) parts.push('形式不一致 ' + row.invalid + '件')
    if (row.detail) parts.push(row.detail)
    if (row.motion.rest.count || row.motion.motion.count) {
      parts.push('静止 ' + row.motion.rest.count + '件・変化 ' + row.motion.rest.changes + '回',
        '動作 ' + row.motion.motion.count + '件・変化 ' + row.motion.motion.changes + '回')
    }
    if (Object.keys(row.frames).length) {
      parts.push('通知先頭 ' + Object.entries(row.frames).map(([key,count]) => key + '=' + count).join(', '))
    }
    lines.push('- ' + row.label + '（' + row.status + '） ' + parts.join(' / '))
  }
  const text = lines.filter(Boolean).join('\n')
  clearSuiteCopy()
  try {
    await navigator.clipboard.writeText(text)
    $('suite-copy-status').textContent = 'コピーしました。このチャットに貼り付けられます。'
  } catch {
    const field = $('suite-text')
    field.value = text
    $('suite-fallback').hidden = false
    field.focus()
    field.select()
    $('suite-copy-status').textContent = '選択済みのテキストをコピーしてください。'
  }
}
async function copyPackets() {
  try {
    await navigator.clipboard.writeText(filteredPackets().map(item => [
      item.receivedAt,item.direction,item.operation,item.serviceUuid,item.characteristicUuid,item.byteLength,item.hex,item.parseStatus,item.error
    ].join('\t')).join('\n'))
    notify('表示中の通信ログをコピーしました。')
  } catch (error) { reportError(error) }
}
async function withQringBattery(measurement) {
  if (suiteRun || qringHeart || qringRepeat || !qringChannel) return
  if (!qringVerified) await probeQringBattery()
  if (qringVerified) await measurement()
}
function deviceCall(fn) { return () => queueIO(fn) }
function action(id, handler) { $(id).addEventListener('click',handler) }
action('connect',chooseDevice)
action('reconnect',reconnect)
action('disconnect',() => { abortSuite('手動切断'); queueIO(disconnect) })
action('qring-battery',deviceCall(probeQringBattery))
action('qring-start',deviceCall(() => startQringHeart('normal')))
action('qring-continue',deviceCall(() => startQringHeart('continue')))
action('qring-repeat',deviceCall(() => withQringBattery(startQringRepeat)))
action('qring-oxygen',deviceCall(() => withQringBattery(() => startQringHeart('oxygen'))))
action('qring-live',deviceCall(() => withQringBattery(() => startQringHeart('stream'))))
action('qring-motion',deviceCall(() => withQringBattery(() => startQringHeart('motion'))))
action('qring-stop',deviceCall(() => stopQringHeart('手動停止')))
action('qring-copy',copyQringReport)
action('suite-start',() => startSuite())
action('suite-sensors',() => startSuite(true))
action('suite-stop',() => abortSuite('手動中止'))
action('suite-copy',copySuite)
action('demo',startDemo)
action('measure-heart',deviceCall(() => measure('heartRate')))
action('measure-oxygen',deviceCall(() => measure('oxygen')))
action('measure-stop',deviceCall(stopMeasurement))
action('chart-heart',() => setChart('heartRate'))
action('chart-oxygen',() => setChart('oxygen'))
action('record',() => (capture ? stopCapture() : startCapture()).catch(reportError))
action('read-all',deviceCall(async () => {
  for (const item of allCharacteristics().filter(item => item.properties.read)) await readCharacteristic(item)
}))
action('subscribe-all',deviceCall(async () => {
  for (const item of allCharacteristics().filter(canSubscribe)) await subscribe(item,'explorer')
  renderServices(); configureStatus()
}))
action('unsubscribe-all',deviceCall(async () => {
  for (const item of [...subscriptions.keys()]) if (await unsubscribe(item)) liveSubscription = liveSubscription.filter(active => active !== item)
  renderServices(); configureStatus()
}))
action('clear',() => clearSessions().catch(reportError))
action('copy',copyPackets)
action('csv',() => exportSession('csv'))
action('json',() => exportSession('json'))
$('packet-filter').addEventListener('input',refresh)
$('wake').addEventListener('change',() => updateWake().catch(reportError))
$('history-form').addEventListener('submit',event => { event.preventDefault(); refreshHistory() })
const localToday = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0,10)
$('date-from').value = localToday
$('date-to').value = localToday
addEventListener('hashchange',selectTab)
addEventListener('resize',refresh)
document.addEventListener('visibilitychange',() => {
  writeEvent(document.hidden ? 'page-hidden' : 'page-visible','visibilitychange')
  if (document.hidden) abortSuite('画面非表示')
  if (document.hidden && (qringHeart || qringRepeat)) {
    cancelQringRepeat()
    queueIO(() => stopQringHeart('画面非表示で中断'))
  }
  if (document.hidden && capture) flush().catch(persistError)
  else if ($('wake').checked) updateWake().catch(reportError)
})
setInterval(() => {
  const monitored = demoMetric ?? (qringHeart ? qringHeart.config.chart : liveSubscription.length ? liveMetric : null)
  const last = monitored && values.get(monitored)?.receivedAt
  const gap = !!last && Date.now() - Date.parse(last) > 5000
  if (gap !== lastGap) {
    writeEvent(gap ? 'data-gap' : 'data-gap-ended',gap ? '測定値の受信から5秒超' : '受信間隔の監視状態が復帰')
    lastGap = gap
  }
  if (state !== 'idle' || capture) refresh()
},1000)
store.open().then(() => {
  storageReady = true
  if (!$('sessions').hidden) updateSessionList().catch(reportError)
  diagnose(); refresh()
}).catch(error => { notify('IndexedDB を開けません。'+' '+err(error),true); diagnose() })
if (navigator.bluetooth?.getAvailability) {
  const availability = value => { btAvailable = value ? '利用可能' : '利用不可'; diagnose() }
  navigator.bluetooth.getAvailability().then(availability).catch(() => { btAvailable = '判定不可'; diagnose() })
  navigator.bluetooth.addEventListener('availabilitychanged',event => availability(event.value))
}
selectTab()
diagnose()
configureStatus()
renderQringResults()
renderSuite()

mountOuraLab()
