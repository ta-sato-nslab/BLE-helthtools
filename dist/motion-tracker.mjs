// 静止状態を自動検知して重力ベクトルを自動キャリブレーションし、
// 3軸加速度から「傾き」や「重力基準の向き付き加速度」を算出するトラッカー

const RAD_TO_DEG = 180 / Math.PI
const round = (v, digits = 2) => {
  const f = 10 ** digits
  return Math.round(v * f) / f
}

/**
 * 3軸生データ (x, y, z) を受け取り、静止状態の自動検知と重力ベースの姿勢・向き付き加速度を計算する。
 * 静止時のベクトル長を自動的に 1.0G として正規化するため、センサごとの LSB スケール差を吸収できる。
 */
export class MotionTracker {
  constructor({
    minSamples = 4,
    windowMs = 2200,
    stillSpreadRatio = 0.08,
    minValidMag = 20,
    recalAlpha = 0.25,
  } = {}) {
    this.minSamples = minSamples
    this.windowMs = windowMs
    this.stillSpreadRatio = stillSpreadRatio
    this.minValidMag = minValidMag
    this.recalAlpha = recalAlpha

    this.window = [] // { t, x, y, z }
    this.gravityRef = null // { x, y, z, mag }
    this.calibrated = false
    this.calibrationCount = 0
    this.lastCalibratedAt = null
    this.isStill = false
    this.lastResult = null
  }

  /** 手動リセット（次の静止検知または即座に現在姿勢を基準にする） */
  resetCalibration() {
    this.gravityRef = null
    this.calibrated = false
    this.isStill = false
    this.window = []
  }

  /**
   * 新しい 3軸サンプル (x, y, z) を投入し、向き付き解析結果を返す。
   */
  push(x, y, z, nowMs = Date.now()) {
    if (![x, y, z].every(Number.isFinite)) return this.lastResult

    this.window.push({ t: nowMs, x, y, z })
    const cutoff = nowMs - this.windowMs
    while (this.window.length > 40 || (this.window.length > this.minSamples && this.window[0].t < cutoff)) {
      this.window.shift()
    }

    const mag = Math.hypot(x, y, z)

    // 静止状態の自動判定（直近ウィンドウの各軸の揺れ幅が基準大きさに対して十分小さいか）
    let stillNow = false
    if (this.window.length >= this.minSamples) {
      let minX = Infinity, maxX = -Infinity
      let minY = Infinity, maxY = -Infinity
      let minZ = Infinity, maxZ = -Infinity
      let sumX = 0, sumY = 0, sumZ = 0

      for (const s of this.window) {
        if (s.x < minX) minX = s.x
        if (s.x > maxX) maxX = s.x
        if (s.y < minY) minY = s.y
        if (s.y > maxY) maxY = s.y
        if (s.z < minZ) minZ = s.z
        if (s.z > maxZ) maxZ = s.z
        sumX += s.x
        sumY += s.y
        sumZ += s.z
      }

      const n = this.window.length
      const meanX = sumX / n
      const meanY = sumY / n
      const meanZ = sumZ / n
      const meanMag = Math.hypot(meanX, meanY, meanZ)

      if (meanMag >= this.minValidMag) {
        const maxSpread = Math.max(maxX - minX, maxY - minY, maxZ - minZ)
        const spreadRatio = maxSpread / meanMag
        if (spreadRatio <= this.stillSpreadRatio) {
          stillNow = true
          if (!this.gravityRef) {
            this.gravityRef = { x: meanX, y: meanY, z: meanZ, mag: meanMag }
            this.calibrated = true
            this.calibrationCount++
            this.lastCalibratedAt = nowMs
          } else {
            // 静止状態を検知したら滑らかに重力基準を再キャリブレーション
            const a = this.recalAlpha
            const nx = this.gravityRef.x * (1 - a) + meanX * a
            const ny = this.gravityRef.y * (1 - a) + meanY * a
            const nz = this.gravityRef.z * (1 - a) + meanZ * a
            const nMag = Math.hypot(nx, ny, nz) || meanMag
            const changed = !this.isStill
            this.gravityRef = { x: nx, y: ny, z: nz, mag: nMag }
            if (changed) {
              this.calibrationCount++
              this.lastCalibratedAt = nowMs
            }
          }
        }
      }
    }

    this.isStill = stillNow

    // 初回キャリブレーション前でも有効な値があれば仮基準として扱う
    const ref = this.gravityRef ?? (mag >= this.minValidMag ? { x, y, z, mag } : { x: 0, y: 0, z: 1, mag: 1 })
    const scale = ref.mag > 0 ? ref.mag : 1

    // 1G 正規化ベクトル
    const gx = x / scale
    const gy = y / scale
    const gz = z / scale

    // 基準重力単位ベクトル（下向き = 静止時に重力が向いている方向）
    const ux = ref.x / scale
    const uy = ref.y / scale
    const uz = ref.z / scale

    // 基準姿勢からの傾き角（0°〜180°）
    const currentNorm = Math.hypot(gx, gy, gz) || 1
    const cosTheta = Math.max(-1, Math.min(1, (gx * ux + gy * uy + gz * uz) / currentNorm))
    const tiltDeg = round(Math.acos(cosTheta) * RAD_TO_DEG, 1)

    // センサ座標上のピッチ・ロール（重力方向ベース）
    const pitchDeg = round(Math.atan2(gx, Math.hypot(gy, gz)) * RAD_TO_DEG, 1)
    const rollDeg = round(Math.atan2(gy, gz) * RAD_TO_DEG, 1)

    // 重力除去済みの線形加速度（向き付き G）
    const lx = gx - ux
    const ly = gy - uy
    const lz = gz - uz

    // 基準重力方向（上下）と水平面方向の成分に分解
    const verticalG = round(lx * ux + ly * uy + lz * uz, 2)
    const linearMagSq = lx * lx + ly * ly + lz * lz
    const horizSq = Math.max(0, linearMagSq - verticalG * verticalG)
    const horizontalG = round(Math.sqrt(horizSq), 2)
    const motionG = round(Math.sqrt(linearMagSq), 2)

    // 直感的な向き・状態ラベル
    let direction = '静止'
    if (!stillNow) {
      if (motionG >= 0.18) {
        if (Math.abs(verticalG) >= horizontalG * 0.9) {
          direction = verticalG > 0 ? '⬆️ 上方向' : '⬇️ 下方向'
        } else {
          direction = '↔️ 横方向'
        }
      } else if (tiltDeg >= 18) {
        direction = `📐 傾き ${Math.round(tiltDeg)}°`
      } else {
        direction = '〰️ 微動'
      }
    } else if (this.calibrated) {
      direction = '🟢 静止（較正済）'
    }

    const result = {
      raw: { x, y, z },
      g: { x: round(gx, 2), y: round(gy, 2), z: round(gz, 2) },
      linear: { x: round(lx, 2), y: round(ly, 2), z: round(lz, 2) },
      verticalG,
      horizontalG,
      motionG,
      tiltDeg,
      pitchDeg,
      rollDeg,
      isStill: stillNow,
      calibrated: this.calibrated,
      calibrationCount: this.calibrationCount,
      lastCalibratedAt: this.lastCalibratedAt,
      direction,
    }
    this.lastResult = result
    return result
  }
}
