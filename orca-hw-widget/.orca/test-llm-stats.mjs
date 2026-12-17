// Живой тест логики LLM-статистики HW Widget.
// Копирует updateLlmStats из src/worker.ts и прогоняет его на реальных данных /slots
// во время реального запроса к llama-server.
const BASE = 'http://192.168.1.117:9931'
const KEY = 'Bearer local-bypass'
const HEADERS = { Authorization: KEY }

// --- точная копия логики из src/worker.ts ---
let llmTrack = null
let llmStats = null
function updateLlmStats(slot) {
  const now = Date.now()
  if (slot && slot.processing) {
    const processed = slot.promptProcessed ?? 0
    const decoded = slot.decoded ?? 0
    if (!llmTrack || llmTrack.taskId !== slot.taskId) {
      llmTrack = {
        taskId: slot.taskId, startTs: now, startProcessed: processed, startDecoded: decoded,
        lastProcessed: processed, lastDecoded: decoded, lastTs: now,
      }
    } else {
      if (processed > llmTrack.lastProcessed) llmTrack.lastProcessed = processed
      if (decoded > llmTrack.lastDecoded) llmTrack.lastDecoded = decoded
      llmTrack.lastTs = now
    }
    const t = llmTrack
    const elapsed = Math.max(0.5, (t.lastTs - t.startTs) / 1000)
    llmStats = {
      promptSpeed: t.lastProcessed > t.startProcessed ? Math.round(((t.lastProcessed - t.startProcessed) / elapsed) * 10) / 10 : null,
      genSpeed: t.lastDecoded > t.startDecoded ? Math.round(((t.lastDecoded - t.startDecoded) / elapsed) * 10) / 10 : null,
      requestMs: Math.round(elapsed * 1000),
      live: true,
    }
  } else if (llmTrack) {
    const t = llmTrack
    const durMs = Math.max(1, t.lastTs - t.startTs)
    const elapsed = Math.max(0.5, durMs / 1000)
    llmStats = {
      promptSpeed: t.lastProcessed > t.startProcessed ? Math.round(((t.lastProcessed - t.startProcessed) / elapsed) * 10) / 10 : null,
      genSpeed: t.lastDecoded > t.startDecoded ? Math.round(((t.lastDecoded - t.startDecoded) / elapsed) * 10) / 10 : null,
      requestMs: durMs,
      live: false,
    }
    llmTrack = null
  }
}

async function getSlots() {
  const r = await fetch(BASE + '/v1/models', { headers: HEADERS })
  const j = await r.json()
  const loaded = j.data.find((m) => m.status && m.status.value === 'loaded')
  if (!loaded) throw new Error('нет загруженной модели')
  const r2 = await fetch(BASE + '/slots?model=' + encodeURIComponent(loaded.id), { headers: HEADERS })
  const arr = await r2.json()
  const s0 = Array.isArray(arr) ? arr[0] : undefined
  if (!s0) return null
  return {
    processing: !!s0.is_processing,
    promptTokens: typeof s0.n_prompt_tokens === 'number' ? s0.n_prompt_tokens : null,
    ctx: typeof s0.n_ctx === 'number' ? s0.n_ctx : null,
    taskId: typeof s0.id_task === 'number' ? s0.id_task : null,
    promptProcessed: typeof s0.n_prompt_tokens_processed === 'number' ? s0.n_prompt_tokens_processed : null,
    decoded: s0.next_token && typeof s0.next_token[0].n_decoded === 'number' ? s0.next_token[0].n_decoded : null,
  }
}

// --- тест ---
console.log('1) запрос к llama-server (короткий, max_tokens=48) + опрос /slots каждые 400 мс...')
const poll = setInterval(() => { void getSlots().then((s) => { if (s) updateLlmStats(s) }).catch(() => {}) }, 400)
const t0 = Date.now()
const resp = await fetch(BASE + '/v1/chat/completions', {
  method: 'POST',
  headers: { ...HEADERS, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model: 'qwen4-35b',
    messages: [{ role: 'user', content: 'Скажи ровно: привет' }],
    max_tokens: 48,
    stream: false,
  }),
})
const body = await resp.json()
const wallMs = Date.now() - t0
clearInterval(poll)
console.log('   HTTP', resp.status, '| completions:', body.usage ? body.usage.completion_tokens : '?', '| wall:', wallMs, 'ms')

// слот после завершения — финализация
const slotEnd = await getSlots()
updateLlmStats(slotEnd)
console.log('2) финальная статистика:', JSON.stringify(llmStats))

if (!llmStats) { console.log('FAIL: статистика не появилась'); process.exit(1) }
if (llmStats.live !== false) console.log('WARN: live должен быть false после завершения')
if (!(llmStats.requestMs > 0)) console.log('WARN: requestMs не установлен')
console.log(llmStats.promptSpeed != null && llmStats.promptSpeed > 0 ? 'OK promptSpeed' : 'WARN promptSpeed=null')
console.log(llmStats.genSpeed != null && llmStats.genSpeed > 0 ? 'OK genSpeed' : 'WARN genSpeed=null')

// форматирование как в панели
const dur = (ms) => { const s = Math.round(ms / 1000); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') }
const tokv = (v) => (v == null ? '—' : v.toFixed(1) + ' tok/s')
const kfmt = (n) => (n == null ? '—' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'K' : String(Math.round(n)))
console.log('3) строки панели:')
console.log('   Скорость обработки промпта:', tokv(llmStats.promptSpeed), '| средняя · prompt processing')
console.log('   Скорость генерации ответа:', tokv(llmStats.genSpeed), '| средняя · генерация')
console.log('   Время выполнения запроса:', dur(llmStats.requestMs), '| мин:сек')
console.log('   Контекст:', kfmt(slotEnd.promptTokens) + ' / ' + kfmt(slotEnd.ctx), '| токенов: занято / лимит')
