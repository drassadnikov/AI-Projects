// Контракт «панель <-> worker». src/panel.html (обычный JS во фрейме) использует те же имена.
export {}

/** Строка телеметрии: числовые поля или строка (имена GPU/CPU). */
export interface HwRow {
  [key: string]: number | string | null
}

/** Состояние одного источника данных. */
export type SourceState = 'ok' | 'error' | 'off' | 'starting'

/** Какие источники активны; *-error — текст последней ошибки источника. */
export interface HwSources {
  /** nvidia-smi (GPU: загрузка, VRAM, температура, частота, мощность, лимит). */
  smi: SourceState
  /** LibreHardwareMonitor (датчики CPU/GPU: температуры, вентиляторы, мощность, частота). */
  lhm: SourceState
  /** llama-server: процесс + HTTP-роутер (/v1/models, /slots). */
  llm: 'ok' | 'error' | 'off'
  smiError?: string
  lhmError?: string
  llmError?: string
  /** Ошибка веб-сервера LibreHardwareMonitor (HTTP /data.json) — CPU-датчики из админ-приложения. */
  lhmHttpError?: string
}

/** Слот llama-server: состояние задачи и контекста. */
export interface LlmSlotInfo {
  /** Идёт ли обработка запроса (is_processing). */
  processing: boolean
  /** Токенов промпта в слоте (n_prompt_tokens). */
  promptTokens: number | null
  /** Лимит контекста слота (n_ctx). */
  ctx: number | null
  /** Токенов промпта, обработанных в текущем запросе (n_prompt_tokens_processed). */
  promptProcessed: number | null
  /** Токенов сгенерировано в текущем запросе (next_token.n_decoded). */
  decoded: number | null
  /** Тайминги сервера из /slots (prompt_n/prompt_ms/predicted_n/predicted_ms), если сборка их отдаёт. */
  timings: LlmSlotTimings | null
  /** id_task текущего/последнего запроса. */
  taskId: number | null
}

/** Статистика запроса llama-server: скорости и время, вычисляются по дельтам /slots. */
/** Тайминги запроса из /slots (альтернатива дельтам: собственное измерение сервера). */
export interface LlmSlotTimings {
  prompt_n?: number
  prompt_ms?: number
  predicted_n?: number
  predicted_ms?: number
}

export interface LlmStats {
  /** Скорость обработки промпта, tok/s (средняя за запрос). */
  promptSpeed: number | null
  /** Скорость генерации ответа, tok/s (средняя за запрос). */
  genSpeed: number | null
  /** Время выполнения последнего завершённого запроса, мс. */
  requestMs: number | null
  /** Идёт ли обработка текущего запроса. */
  live: boolean
  /** Источник скоростей: дельты /slots роутера llama-server. */
  source: 'slots'
  /** Завершённых запросов, учтённых в макс/средних. */
  requests: number
  maxPromptSpeed: number | null
  avgPromptSpeed: number | null
  maxGenSpeed: number | null
  avgGenSpeed: number | null
  maxRequestMs: number | null
  avgRequestMs: number | null
  /** Токенов в последнем запросе (промпт + генерация). */
  lastReqTokens: number | null
  /** Максимум токенов за один запрос в области scope. */
  maxReqTokens: number | null
  /** Среднее токенов за один запрос в области scope. */
  avgReqTokens: number | null
  /** Область макс/средних: текущая сессия, последняя завершённая сессия или всё время. */
  scope: 'session' | 'last' | 'all'
  /** Всего токенов (промпт + генерация) в области scope. */
  sessionTokens: number | null
  sessionPromptTok: number | null
  sessionGenTok: number | null
  sessionRequests: number
}

/** Модель из /v1/models роутера. */
export interface LlmModelInfo {
  id: string
  /** loaded | loading | unloaded | … (как отдаёт роутер). */
  status: string
}
/** Снимок llama-server: процесс + роутер + скорости (дельты /slots). */
export interface LlmInfo {
  /** llama-server.exe найден в процессах. */
  running: boolean
  /** pid самого старого процесса (роутер). */
  pid: number | null
  /** Момент запуска процесса (ms epoch), если удалось узнать (CIM). */
  startedAt: number | null
  /** up — роутер ответил; error — недоступен; off — отключён переменной окружения. */
  server: 'up' | 'error' | 'off'
  serverError?: string
  models: LlmModelInfo[]
  /** Слот загруженной модели (если роутер на связи и есть loaded-модель). */
  slot: LlmSlotInfo | null
  /** Статистика последнего/текущего запроса (скорости и время). */
  stats: LlmStats | null
}

/** Снимок, который worker отдаёт панели: последние значения, LLM и история для спарклайнов. */
export interface HwSnapshot {
  /** true, если хотя бы один источник железа (nvidia-smi или LHM) отдал данные. */
  ok: boolean
  error?: string
  ts: number
  sources: HwSources
  latest?: HwRow
  llm?: LlmInfo | null
  /** Последние ~2 минуты (120 отсчётов, каждый второй) для спарклайнов. */
  history?: Record<string, number | null>[]
}

declare module 'orca' {
  interface PluginRequests {
    /** Текущий снимок телеметрии; worker собирает сам (nvidia-smi + LHM + llama-server). */
    'hw.snapshot': { output: HwSnapshot }
  }
}
