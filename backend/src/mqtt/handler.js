const mqtt   = require('mqtt')
const SensorReading          = require('../models/SensorReading')
const { SensorNode, Device } = require('../models/Device')
const NodeConfig             = require('../models/NodeConfig')
const Log                     = require('../models/Log')
const GpsReading             = require('../models/GpsReading')
const { broadcast }          = require('../websocket/ws')
const { FTYPE }              = require('../utils/constants')

// ─── MQTT Topics ──────────────────────────────────
// Main module publish ke:
//   ciren/data/{device_id}     — data sensor (satu frame per message)
//   ciren/status/{device_id}   — heartbeat device (GPS, batt, signal)
//   ciren/hello/{device_id}    — saat pertama konek / setelah reboot
//   ciren/gps/{device_id}      — posisi GPS forklift tracker (via LoRa)
//
// Backend publish ke main module:
//   ciren/config/{device_id}   — remote config (mode, reboot, dll)

const TOPICS = [
  'ciren/data/+',
  'ciren/status/+',
  'ciren/hello/+',
  'ciren/log/+',
  'ciren/gps/+',
]

let client = null
let _hbInterval = null

// ─── HumTemp timestamp alignment cache ──────────────
// When temp (0x01) or humidity (0x02) arrives as a single-object MQTT message
// (not part of a batch array), the existing alignment code doesn't apply.
// This cache tracks the shared timestamp so that a companion reading arriving
// within a few seconds reuses it, keeping HumTemp pairs in sync.
const _humTempTs = {}   // key: `${ctrlId}_${portNum}` → { sharedTs, updatedAt }

function _humTempSharedTs(ctrlId, portNum) {
  const key = `${ctrlId}_${portNum}`
  const now = Date.now()
  const cached = _humTempTs[key]
  if (cached && (now - cached.updatedAt) < 5000) {
    // Companion was received recently — reuse its shared timestamp
    cached.updatedAt = now
    return cached.sharedTs
  }
  // First of the pair or cache expired — create new shared timestamp
  _humTempTs[key] = { sharedTs: now, updatedAt: now }
  return now
}

// Clean stale HumTemp cache entries every 60s
setInterval(() => {
  const now = Date.now()
  for (const [k, v] of Object.entries(_humTempTs)) {
    if (now - v.updatedAt > 30000) delete _humTempTs[k]
  }
}, 60000)

// Debounce tracker for config resend on sensor HELLO
const _resendDebounce = {}

// ─── Dedup cache ───────────────────────────────────────
// Prevents storing duplicate SensorReading documents when the same reading
// arrives multiple times (e.g. re-published after SIM reconnect, or HumTemp
// batch sent as individual messages with the same server_ts).
// Key: `${deviceId}_${ctrlId}_${portNum}_${sensorType}_${tsBucket}`
// tsBucket = Math.floor(server_ts / 1000) — groups readings within the same second
const _dedupCache = {}

function _isDuplicate(deviceId, ctrlId, portNum, sensorType, serverTs) {
  const tsBucket = Math.floor(serverTs / 1000)
  const key = `${deviceId}_${ctrlId}_${portNum}_${sensorType}_${tsBucket}`
  const now = Date.now()
  const cached = _dedupCache[key]
  if (cached && (now - cached) < 5000) {
    return true  // duplicate within 5s window
  }
  _dedupCache[key] = now
  return false
}

// ─── Event-time resolution (device clock vs arrival time) ──────────────────
// Historically every reading was stamped with Date.now() (arrival time) —
// fine when the device publishes live, but wrong for a reading that was
// buffered on-device during a connectivity outage and sent late: it would
// land in the dashboard bunched up at the reconnect moment instead of at its
// real original time. The firmware already attaches an NTP-synced epoch
// ("timestamp", seconds) to each reading — we just weren't using it.
//
// MIN_VALID_EPOCH_S guards against two cases where "timestamp" is NOT a
// trustworthy wall-clock value: legacy firmware sends monotonic
// milliseconds-since-boot in "timestamp_ms" (which handleSensorData still
// accepts as a device_ts fallback, but it is never an epoch and must never
// drive server_ts), and a device whose NTP sync hasn't completed yet may send
// a small monotonic seconds-since-boot value in "timestamp" itself. Both read
// as "around 1970" once converted to a Date, so anything below this floor
// (2020-01-01T00:00Z) is rejected and the caller falls back to arrival time.
const MIN_VALID_EPOCH_S = 1577836800

// MAX_FUTURE_SKEW_MS catches the opposite failure, found on real units: a
// main module epoch computed from the SENSOR CONTROLLER's own millis()
// (a separate, unsynchronized clock domain) instead of the main module's
// own NTP offset lands the reading hours-to-weeks in the future, and
// MIN_VALID_EPOCH_S alone does not reject it (2027 is still ">= 2020").
// A reading can legitimately be far in the PAST (backfilled after an
// outage — the entire point of this function), so only the future side is
// bounded. The allowance is generous — minor NTP/CCLK drift and network
// latency, not a real-time guarantee — so it never fights the backfill path.
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000

function _resolveEventMs(timestamp) {
  if (typeof timestamp === 'number' && timestamp >= MIN_VALID_EPOCH_S) {
    const eventMs = timestamp * 1000
    if (eventMs - Date.now() > MAX_FUTURE_SKEW_MS) return null
    return eventMs
  }
  return null
}

// Clean stale dedup entries every 60s
setInterval(() => {
  const now = Date.now()
  for (const [k, v] of Object.entries(_dedupCache)) {
    if (now - v > 10000) delete _dedupCache[k]
  }
}, 60000)

// ─── Diagnostic counter ───────────────────────────
const _rxCount = {}
let   _rxLogTimer = null
function _trackRx(key) {
  _rxCount[key] = (_rxCount[key] || 0) + 1
  if (!_rxLogTimer) {
    _rxLogTimer = setInterval(() => {
      const entries = Object.entries(_rxCount)
      if (entries.length === 0) return
      const summary = entries.map(([k, v]) => `${k}:${v}`).join(' | ')
      console.log(`[RX/5s] ${summary}`)
      Object.keys(_rxCount).forEach(k => { _rxCount[k] = 0 })
    }, 5000)
  }
}

// ─── Rate limiter per device ──────────────────────
// Batasi max MAX_MSG_PER_SEC pesan DATA per device per detik
// Mencegah sensor hang/loop dari spam overwhelm server
const MAX_MSG_PER_SEC  = 500  // max 500 DATA frame per detik per device (IMU realtime)
const _rateWindow      = {}   // { deviceId: { count, windowStart } }

function _isRateLimited(deviceId) {
  const now  = Date.now()
  const win  = _rateWindow[deviceId]
  if (!win || now - win.windowStart >= 1000) {
    _rateWindow[deviceId] = { count: 1, windowStart: now }
    return false
  }
  win.count++
  if (win.count > MAX_MSG_PER_SEC) {
    if (win.count === MAX_MSG_PER_SEC + 1)  // log hanya sekali per window
      console.warn(`[RATE] Device ${deviceId} exceeded ${MAX_MSG_PER_SEC} msg/s — throttling`)
    return true
  }
  return false
}

async function _cleanupNullCtrlIds() {
  try {
    const r1 = await SensorNode.deleteMany({ ctrl_id: { $in: [null, 0] } })
    if (r1.deletedCount > 0)
      console.log(`[CLEANUP] Deleted ${r1.deletedCount} SensorNode(s) with null/zero ctrl_id`)
    const r2 = await SensorNode.deleteMany({ sensor_type: { $in: [null, 0] } })
    if (r2.deletedCount > 0)
      console.log(`[CLEANUP] Deleted ${r2.deletedCount} SensorNode(s) with null/zero sensor_type`)
    const r3 = await SensorNode.deleteMany({ port_num: null })
    if (r3.deletedCount > 0)
      console.log(`[CLEANUP] Deleted ${r3.deletedCount} SensorNode(s) with null port_num`)
  } catch (e) {
    console.error('[CLEANUP] cleanupNullCtrlIds error:', e.message)
  }
}

function initMQTT() {
  _cleanupNullCtrlIds()

  const host = process.env.MQTT_HOST || 'localhost'
  const port = process.env.MQTT_PORT || 1883
  const clientId = process.env.MQTT_CLIENT_ID || 'ciren-backend'

  client = mqtt.connect(`mqtt://${host}:${port}`, {
    clientId,
    clean: true,
    reconnectPeriod: 3000,
    connectTimeout: 5000,
    // Optional on purpose: only set once the broker's allow_anonymous is
    // turned off (see backend/mosquitto.conf) AND every device's firmware
    // has been updated to publish with the same credentials — flipping the
    // broker side first, alone, would cut off all field devices.
    ...(process.env.MQTT_USERNAME ? { username: process.env.MQTT_USERNAME } : {}),
    ...(process.env.MQTT_PASSWORD ? { password: process.env.MQTT_PASSWORD } : {}),
  })

  client.on('connect', () => {
    console.log(`[MQTT] Connected to ${host}:${port}`)
    TOPICS.forEach(t => {
      client.subscribe(t, err => {
        if (err) console.error(`[MQTT] Subscribe failed: ${t}`, err)
        else     console.log(`[MQTT] Subscribed: ${t}`)
      })
    })

    // Publish server heartbeat immediately, then every 30s
    // Firmware pakai ini untuk menentukan apakah server (bukan hanya broker) aktif
    const publishHB = () => {
      if (client.connected) client.publish('ciren/server/heartbeat', '1')
    }
    publishHB()
    if (_hbInterval) clearInterval(_hbInterval)
    _hbInterval = setInterval(publishHB, 30000)
  })

  client.on('error',       err  => console.error('[MQTT] Error:', err.message))
  client.on('reconnect',   ()   => console.log('[MQTT] Reconnecting...'))
  client.on('disconnect',  ()   => {
    console.log('[MQTT] Disconnected')
    if (_hbInterval) { clearInterval(_hbInterval); _hbInterval = null }
  })

  client.on('message', (topic, message) => {
    handleMessage(topic, message).catch(err =>
      console.error('[MQTT] Handle error:', err.message)
    )
  })

  return client
}

// ─── Message handler ──────────────────────────────
async function handleMessage(topic, message) {
  let payload
  try {
    payload = JSON.parse(message.toString())
  } catch {
    console.warn('[MQTT] Invalid JSON:', message.toString().slice(0, 100))
    return
  }

  const parts     = topic.split('/')  // ['ciren', 'data', 'MM-001']
  const topicType = parts[1]          // 'data' | 'status' | 'hello'
  const deviceId  = parts[2]

  if (!deviceId) return

  // Support batch: payload can be an array of readings
  if (topicType === 'data') {
    if (Array.isArray(payload)) {
      // Align timestamps for HumTemp pairs (0x01+0x02 on same ctrl+port) within the batch
      // so both readings share the same server_ts and broadcast ts.
      // Prefer the device's own NTP-synced reading (so a batch replayed late —
      // e.g. buffered during an outage, sent once reconnected — still lands at
      // its real original time); only fall back to "now" (arrival time) when
      // the batch itself carries no trustworthy device clock, same as before.
      const humTempGroups = {}
      for (const item of payload) {
        if ((item.sensor_type === 0x01 || item.sensor_type === 0x02) && item.ctrl_id && item.port_num) {
          const key = `${item.ctrl_id}_${item.port_num}`
          if (!humTempGroups[key]) humTempGroups[key] = []
          humTempGroups[key].push(item)
        }
      }
      // For groups that have both 0x01 and 0x02, assign a shared timestamp
      const sharedTs = {}
      for (const [key, items] of Object.entries(humTempGroups)) {
        const has01 = items.some(i => i.sensor_type === 0x01)
        const has02 = items.some(i => i.sensor_type === 0x02)
        if (has01 && has02) {
          const deviceEventMs = _resolveEventMs(items[0].timestamp)
          sharedTs[key] = deviceEventMs != null ? deviceEventMs : Date.now()
        }
      }

      for (const item of payload) {
        // Inject shared timestamp for HumTemp pairs
        const htk = `${item.ctrl_id}_${item.port_num}`
        if (sharedTs[htk] && (item.sensor_type === 0x01 || item.sensor_type === 0x02)) {
          item._shared_ts = sharedTs[htk]
        }
        await handleSensorData(deviceId, item)
      }
    } else {
      // Single-object payload — align HumTemp timestamps. Prefer the device's
      // own NTP-synced timestamp (see _resolveEventMs); only fall back to the
      // arrival-time pairing cache when the device clock isn't trustworthy.
      if ((payload.sensor_type === 0x01 || payload.sensor_type === 0x02) &&
          payload.ctrl_id != null && payload.port_num != null) {
        const deviceEventMs = _resolveEventMs(payload.timestamp)
        payload._shared_ts = deviceEventMs != null
          ? deviceEventMs
          : _humTempSharedTs(payload.ctrl_id, payload.port_num)
      }
      return handleSensorData(deviceId, payload)
    }
    return
  }
  if (topicType === 'status') return handleDeviceStatus(deviceId, payload)
  if (topicType === 'hello')  return handleDeviceHello(deviceId, payload)
  if (topicType === 'log')    return handleLogs(deviceId, payload)
  if (topicType === 'gps')    return handleGpsData(deviceId, payload)
}

// ─── Sensor data dari main module ─────────────────
// Payload: { ctrl_id, port_num, sensor_type, value, timestamp, ftype }
// Legacy payload (pre-NTP): { ctrl_id, port_num, sensor_type, value, timestamp_ms, ftype }
// "timestamp" is epoch seconds (NTP-synced) or monotonic seconds since boot.
// "timestamp_ms" was monotonic milliseconds (old firmware). Both are accepted.
async function handleSensorData(deviceId, data) {
  const { ctrl_id, port_num, sensor_type, value, timestamp, timestamp_ms, ftype, _shared_ts } = data
  // Prefer epoch seconds ("timestamp"), fall back to legacy milliseconds ("timestamp_ms")
  // — stored as-is in device_ts for reference, unrelated to the event-time
  // resolution below (timestamp_ms is a monotonic boot counter, never a wall clock).
  const deviceTs = timestamp ?? timestamp_ms

  // Authoritative "when did this actually happen" (ms since epoch), used for
  // server_ts and the live broadcast — NOT just device_ts storage. _shared_ts
  // (set upstream for HumTemp pairs) already prefers the device's synced
  // clock; for every other reading this resolves it directly here. Falls back
  // to arrival time (old behavior) only when the device hasn't given us a
  // trustworthy clock reading yet.
  const eventMs = _shared_ts || _resolveEventMs(timestamp) || Date.now()

  if (ctrl_id == null || ctrl_id === 0) {
    console.warn(`[WARN] Dropped frame with null/zero ctrl_id from ${deviceId}`)
    return
  }
  if (!sensor_type) {
    console.warn(`[WARN] Dropped frame with null/zero sensor_type from ${deviceId} ctrl=${ctrl_id} port=${port_num}`)
    return
  }

  _trackRx(`c${ctrl_id}p${port_num}s${sensor_type}`)

  // Rate limit — HELLO dan STALE dikecualikan (penting, frekuensi rendah)
  if (ftype !== 0x02 && ftype !== 0xFE && _isRateLimited(deviceId)) return

  // HELLO frame — update/buat sensor node registry
  // Key: (device_id, ctrl_id, port_num, sensor_type) — satu port bisa multi-type (DHT20 = 0x01+0x02)
  if (ftype === FTYPE.HELLO) {
    // Abaikan controller-level HELLO (port_num=0, sensor_type=0) — hanya untuk ESP-NOW channel sync
    if (!port_num || !sensor_type) return

    // Hapus record lama yang sama (device_id, ctrl_id, sensor_type) tapi port_num berbeda
    // Ini terjadi saat sensor dipindah port, atau node reboot dan mendapat port berbeda
    await SensorNode.deleteMany({
      device_id: deviceId,
      ctrl_id,
      sensor_type,
      port_num: { $ne: port_num },
    })

    // Hapus sensor types dari keluarga berbeda di port yang sama.
    // Mencegah "ghost node" — misalnya sisa entry IMU saat port sekarang dipakai HumTemp.
    // Keluarga: HumTemp (0x01,0x02), IMU (0x03-0x08, 0x10-0x12), Single (tipe lainnya).
    const IMU_STYPES = [0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x10, 0x11, 0x12]
    const HT_STYPES  = [0x01, 0x02]
    const st = Number(sensor_type)
    let incompatibleFilter = null
    if (HT_STYPES.includes(st)) {
      incompatibleFilter = { $nin: HT_STYPES }
    } else if (IMU_STYPES.includes(st)) {
      incompatibleFilter = { $nin: IMU_STYPES }
    } else {
      incompatibleFilter = { $ne: st }
    }
    const cleaned = await SensorNode.deleteMany({
      device_id: deviceId, ctrl_id, port_num,
      sensor_type: incompatibleFilter,
    })
    if (cleaned.deletedCount > 0) {
      console.log(`[HELLO] Removed ${cleaned.deletedCount} incompatible sensor type(s) on ${deviceId} ctrl=${ctrl_id} port=${port_num}`)
    }

    await SensorNode.findOneAndUpdate(
      { device_id: deviceId, ctrl_id, port_num, sensor_type },
      {
        status:    'online',
        last_seen: new Date(),
        $setOnInsert: { first_seen: new Date() }
      },
      { upsert: true, new: true }
    )
    // Broadcast ke dashboard
    broadcast('node_status', {
      device_id: deviceId, ctrl_id, port_num,
      sensor_type, status: 'online', event: 'hello'
    })

    // Resend stored node configs so sensor controller gets the latest
    // interval after reboot (debounced per device — at most once every 10s)
    const now = Date.now()
    if (!_resendDebounce[deviceId] || now - _resendDebounce[deviceId] > 10000) {
      _resendDebounce[deviceId] = now
      resendNodeConfigs(deviceId)
    }
    return
  }

  // STALE frame — tandai semua sensor_type di port ini sebagai stale
  if (ftype === FTYPE.STALE) {
    await SensorNode.updateMany(
      { device_id: deviceId, ctrl_id, port_num },
      { status: 'stale', last_seen: new Date() }
    )
    broadcast('node_status', {
      device_id: deviceId, ctrl_id, port_num, status: 'stale'
    })
    return
  }

  // Broadcast ke dashboard untuk semua tipe data + HB
  if (ftype === FTYPE.DATA || ftype === FTYPE.DATA_TYPED || ftype === FTYPE.HB_TYPED) {
    broadcast('sensor_data', {
      device_id: deviceId,
      ctrl_id, port_num, sensor_type,
      value, ftype,
      ts: eventMs,
    })
  }

  // HB_TYPED: hanya untuk indikator koneksi dashboard — tidak disimpan ke MongoDB
  // Menyimpan HB tiap 15 detik akan membanjiri database (120x lebih banyak dari data asli)
  if (ftype === FTYPE.HB_TYPED) {
    await SensorNode.findOneAndUpdate(
      { device_id: deviceId, ctrl_id, port_num, sensor_type },
      { status: 'online', last_seen: new Date(), $setOnInsert: { first_seen: new Date() } },
      { upsert: true }
    )
    return
  }

  // ERROR frame — simpan tapi tandai sebagai error
  // DATA / HEARTBEAT — simpan ke database
  if (ftype === FTYPE.ERROR || ftype === FTYPE.DATA ||
      ftype === FTYPE.DATA_TYPED || ftype === FTYPE.HEARTBEAT) {

    // IMU high-frequency types: skip MongoDB
    const IMU_TYPES = new Set([0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x10, 0x11, 0x12])
    if (IMU_TYPES.has(Number(sensor_type))) return

    console.log(`[DATA] ${deviceId} ctrl=${ctrl_id} port=${port_num} stype=${sensor_type} val=${value} ftype=0x${ftype?.toString(16)}`)

    // Simpan reading (skip jika duplikat dalam 5 detik terakhir).
    // server_ts is the device's real sample time when trustworthy (eventMs),
    // not just "whenever this happened to arrive" — see eventMs resolution
    // above. This is what makes a reading buffered on-device during a
    // connectivity outage (future store-and-forward firmware) land at its
    // true original time once backfilled, instead of bunching up at the
    // moment the device finally reconnected.
    if (!_isDuplicate(deviceId, ctrl_id, port_num, sensor_type, eventMs)) {
      await SensorReading.create({
        device_id: deviceId,
        ctrl_id, port_num, sensor_type,
        value, ftype,
        device_ts: deviceTs,
        server_ts: new Date(eventMs),
      })
    }

    // Update last_seen node — upsert sebagai fallback jika HELLO belum diterima
    await SensorNode.findOneAndUpdate(
      { device_id: deviceId, ctrl_id, port_num, sensor_type },
      { status: 'online', last_seen: new Date(), $setOnInsert: { first_seen: new Date() } },
      { upsert: true }
    )

    // Update last_seen device
    await Device.findOneAndUpdate(
      { device_id: deviceId },
      { status: 'online', last_seen: new Date() },
      { upsert: true, setDefaultsOnInsert: true }
    )
  }
}

// ─── Status/heartbeat dari main module ────────────
// Payload: { device_id, conn_mode, gps_lat, gps_lon, gps_fix, rssi, batt_pct, ctrl_status? }
// ctrl_status (optional): { "1": { online: true, ts: 12345, nodes: [{ p:1, stypes:[1,2] }] }, ... }
async function handleDeviceStatus(deviceId, data) {
  const update = {
    status:    'online',
    last_seen: new Date(),
    conn_mode: data.conn_mode,
    gps_lat:   data.gps_lat,
    gps_lon:   data.gps_lon,
    gps_fix:   data.gps_fix,
    rssi:      data.rssi,
    batt_pct:  data.batt_pct,
    fw_version: data.fw_version,
  }
  await Device.findOneAndUpdate(
    { device_id: deviceId },
    { $set: update },
    { upsert: true, setDefaultsOnInsert: true }
  )
  broadcast('device_status', { device_id: deviceId, ...update })

  // ── Parse ctrl_status from status message ──────────────────────────
  // Main module embeds per-controller/sensor liveness info in the status
  // message instead of forwarding individual HB_TYPED frames over MQTT.
  const ctrlStatus = data.ctrl_status
  if (ctrlStatus && typeof ctrlStatus === 'object') {
    try {
      const now = new Date()
      const bulkOps = []
      const ctrlBroadcast = []

      for (const [ctrlIdStr, info] of Object.entries(ctrlStatus)) {
        const ctrl_id = Number(ctrlIdStr)
        if (isNaN(ctrl_id)) continue
        const online = !!info.online
        const status = online ? 'online' : 'offline'
        const nodes = Array.isArray(info.nodes) ? info.nodes : []

        ctrlBroadcast.push({ ctrl_id, online, nodes })

        for (const node of nodes) {
          const port_num = node.p
          if (port_num == null) continue
          const stypes = Array.isArray(node.stypes) ? node.stypes : []
          for (const sensor_type of stypes) {
            bulkOps.push({
              updateOne: {
                filter: { device_id: deviceId, ctrl_id, port_num, sensor_type },
                update: { $set: { status, last_seen: now }, $setOnInsert: { first_seen: now } },
                upsert: true,
              },
            })
          }
        }
      }

      if (bulkOps.length) {
        await SensorNode.bulkWrite(bulkOps, { ordered: false }).catch(err => {
          // Ignore duplicate key errors from concurrent upserts
          if (err.code !== 11000 && !err.message?.includes('E11000')) throw err
        })
      }

      broadcast('ctrl_status', { device_id: deviceId, controllers: ctrlBroadcast, ts: Date.now() })
    } catch (err) {
      console.error(`[MQTT] ctrl_status parse error for ${deviceId}:`, err.message)
    }
  }
}

// ─── Hello dari main module (pertama konek) ───────
async function handleDeviceHello(deviceId, data) {
  await Device.findOneAndUpdate(
    { device_id: deviceId },
    {
      status:    'online',
      last_seen: new Date(),
      $setOnInsert: { first_seen: new Date() },
      conn_mode: data.conn_mode,
      fw_version: data.fw_version,
    },
    { upsert: true }
  )
  broadcast('device_status', {
    device_id: deviceId, status: 'online', event: 'hello'
  })
  console.log(`[MQTT] Device online: ${deviceId}`)

  // Re-send all stored node interval configs so firmware always has the latest values
  resendNodeConfigs(deviceId)
}

// ─── Device logs (remote debugging) ────────────────
async function handleLogs(deviceId, payload) {
  console.log(`[MQTT] Log received from ${deviceId}:`, JSON.stringify(payload).slice(0, 200))
  // Payload can be a single object or an array (batch)
  const items = Array.isArray(payload) ? payload : [payload]
  const docs = []
  const validLevels = ['INFO', 'WARN', 'ERROR']

  for (const item of items) {
    if (!item.level || !item.msg) {
      console.warn('[MQTT] Log item missing level or msg:', JSON.stringify(item).slice(0, 120))
      continue
    }
    // Normalize level to uppercase; skip unknown levels
    const level = String(item.level).toUpperCase()
    if (!validLevels.includes(level)) {
      console.warn('[MQTT] Log item unknown level:', item.level)
      continue
    }
    const doc = {
      device_id: deviceId,
      level,
      tag: item.tag || '',
      msg: item.msg,
      device_ts: item.ts || null,
    }
    docs.push(doc)

    // Broadcast each log item to frontend via WebSocket
    broadcast('device_log', {
      device_id: deviceId,
      level,
      tag: doc.tag,
      msg: doc.msg,
      device_ts: doc.device_ts,
      server_ts: new Date().toISOString(),
    })
  }

  if (docs.length > 0) {
    try {
      await Log.insertMany(docs, { ordered: false })
    } catch (err) {
      // Duplicate key or validation errors are non-fatal for logs
      if (err.code !== 11000) {
        console.error('[MQTT] Log insertMany error:', err.message)
      }
    }
  }
}

// Sane upper bound for a forklift node_id — a corrupted/collided LoRa frame
// reinterpreted as a GpsPacket can carry a wildly out-of-range node_id
// (e.g. 2097699, 84226866) instead of a real forklift ID. Adjust via env if
// the fleet grows past this; real IDs are expected to be small integers.
const GPS_NODE_ID_MAX = Number(process.env.GPS_NODE_ID_MAX) || 100

// ─── GPS dari forklift tracker (via LoRa → main module) ───
// Payload: { device_id, type:"gps", node_id, seq, lat, lon, alt, speed, heading, hdop, sat, timestamp }
// Bisa juga array (batch) — sama seperti handleLogs.
async function handleGpsData(deviceId, payload) {
  const items = Array.isArray(payload) ? payload : [payload]

  for (const item of items) {
    if (item.lat == null || item.lon == null) {
      console.warn(`[MQTT] GPS item missing lat/lon from ${deviceId}:`, JSON.stringify(item).slice(0, 120))
      continue
    }

    if (!Number.isInteger(item.node_id) || item.node_id < 1 || item.node_id > GPS_NODE_ID_MAX) {
      console.warn(`[MQTT] GPS item has invalid node_id from ${deviceId}: ${item.node_id}`)
      continue
    }

    const doc = {
      device_id: deviceId,
      node_id:   item.node_id,
      seq:       item.seq,
      lat:       item.lat,
      lon:       item.lon,
      alt:       item.alt,
      speed:     item.speed,
      heading:   item.heading,
      hdop:      item.hdop,
      sat:       item.sat,
      device_ts: item.timestamp,
    }

    try {
      await GpsReading.create(doc)
    } catch (e) {
      console.error('[MQTT] GPS save error:', e.message)
    }

    broadcast('gps_data', { ...doc, server_ts: new Date().toISOString() })
  }
}

// ─── Kirim config command ke main module ──────────
// cmd: { action: 'set_mode'|'reboot', value: 'wifi'|'sim'|'auto' }
function sendConfig(deviceId, cmd) {
  if (!client) return false
  const topic = `ciren/config/${deviceId}`
  client.publish(topic, JSON.stringify(cmd))
  return true
}

// ─── Kirim node interval config ke main module ────
function sendNodeConfig(deviceId, ctrl_id, port_num, interval_ms) {
  if (!client) return false
  const topic   = `ciren/config/${deviceId}`
  const payload = JSON.stringify({ action: 'set_node_interval', ctrl_id, port_num, interval_ms })
  client.publish(topic, payload, { qos: 1 })
  console.log(`[MQTT] Sent config → ${topic}: ctrl=${ctrl_id} port=${port_num} interval=${interval_ms}ms`)
  return true
}

// ─── Re-kirim semua stored node configs untuk device (dipanggil saat device HELLO) ───
async function resendNodeConfigs(deviceId) {
  try {
    const configs = await NodeConfig.find({ device_id: deviceId }).lean()
    if (configs.length === 0) return
    for (const cfg of configs) {
      sendNodeConfig(deviceId, cfg.ctrl_id, cfg.port_num, cfg.interval_ms)
    }
    console.log(`[MQTT] Resent ${configs.length} node config(s) → ${deviceId}`)
  } catch (e) {
    console.error('[MQTT] resendNodeConfigs error:', e.message)
  }
}

module.exports = { initMQTT, sendConfig, sendNodeConfig }
