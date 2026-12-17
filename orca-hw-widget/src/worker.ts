// Worker плагина HW Widget: собирает телеметрию сама — nvidia-smi, LibreHardwareMonitor
// и llama-server; внешних зависимостей нет.
// Источники:
//   GPU          — nvidia-smi (загрузка, VRAM, t°, частота, мощность, лимит, кулер %);
//   датчики      —常驻 PowerShell + LibreHardwareMonitorLib.dll: t° CPU (Tdie/Tctl/Tdie),
//                  мощность, частота, загрузка, вентиляторы, горячая точка GPU, VRAM t°, DRAM t°;
//                  дополнительно CPU-датчики берутся из веб-сервера приложения LibreHardwareMonitor
//                  (HTTP /data.json): у приложения манифест requireAdministrator, а без повышенных
//                  прав сборщик получает из PawnIO нули по датчикам AMD CPU.
//   DRAM         — node:os (totalmem/freemem); загрузка CPU — датчик LHM или дельта os.cpus();
//   LLM          — llama-server.exe (процесс, pid, время запуска) + HTTP-роутер /v1/models и /slots.
// Orca запускает worker при первом plugin.request и транспилирует файл при загрузке.
import type { OrcaWorkerApi } from 'orca/worker'
import type { HwRow, HwSnapshot, HwSources, LlmInfo, LlmModelInfo, LlmSlotInfo, LlmStats, SourceState } from './protocol'

// tsconfig плагина не включает типы Node — объявляем нужные модули сами (runtime у worker'а — Node).
declare const process: { env: Record<string, string | undefined> }
declare function setInterval(handler: () => void, ms: number): unknown
declare const Buffer: { from(s: string): { toString(encoding: string): string } }
declare function clearInterval(handle: unknown): void
declare function setTimeout(handler: () => void, ms: number): unknown
declare function clearTimeout(handle: unknown): void


import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { cpus, freemem, tmpdir, totalmem } from 'node:os'
import { request as httpRequest } from 'node:http'

// ---------------------------------------------------------------------------
// Настройки (env-переменные плагина; все опциональны)
// ---------------------------------------------------------------------------
// Настройки читаются из env при каждом вызове — так тесты могут менять env после импорта модуля.
const COLLECTOR_PS = tmpdir().replace(/[\\/]+$/, '') + '\\orca-hw-widget-sensors.ps1'

function envStr(name: string, def: string): string {
  const v = process.env[name]
  return v != null && v !== '' ? v : def
}
/** 'off' | путь к nvidia-smi | 'auto' */
function smiMode(): string {
  return envStr('HW_WIDGET_SMI', 'auto')
}
/** 'off' — выключить сбор датчиков */
function lhmDll(): string {
  return envStr('HW_WIDGET_LHM_DLL', 'C:\\Program Files\\LibreHardwareMonitor\\LibreHardwareMonitorLib.dll')
}
/** 'off' — выключить LLM-блок */
function llmBase(): string {
  return envStr('HW_WIDGET_LLM_BASE', 'http://192.168.1.117:9931')
}
function llmKey(): string {
  return envStr('HW_WIDGET_LLM_KEY', 'local-bypass')
}
function intervalMs(): number {
  return Math.max(250, Number(process.env.HW_WIDGET_INTERVAL_MS) || 2000)
}
function gpuIdx(): number | null {
  const v = process.env.HW_WIDGET_GPU
  return v != null && v !== '' ? Number(v) : null
}


function msgOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

// ---------------------------------------------------------------------------
// nvidia-smi: один опрос = один spawnSync
// ---------------------------------------------------------------------------
const GPU_FIELDS = ['name', 'utilization.gpu', 'temperature.gpu', 'temperature.memory', 'power.draw', 'clocks.sm', 'fan.speed', 'power.limit', 'memory.used', 'memory.total'] as const

interface GpuSample {
  name: string
  util: number | null
  temp: number | null
  memTempSmi: number | null
  power: number | null
  clock: number | null
  fan: number | null
  powerLimit: number | null
  memUsed: number | null
  memTotal: number | null
}

function findSmi(): string | null {
  const mode = smiMode()
  if (mode === 'off') return null
  if (mode !== 'auto') return mode
  const candidates = [
    'nvidia-smi',
    'C:\\Windows\\System32\\nvidia-smi.exe',
    (process.env.ProgramFiles || 'C:\\Program Files') + '\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
  ]
  for (const c of candidates) {
    if (c === 'nvidia-smi') return c // доверимся PATH
    if (existsSync(c)) return c
  }
  return 'nvidia-smi'
}

function sampleGpus(smiPath: string): GpuSample[] {
  // Orca может передавать воркеру урезанное окружение; для инициализации NVML
  // nvidia-smi нужен ProgramFiles (ищет nvml.dll в %ProgramFiles%\NVIDIA Corporation\NVSMI).
  const env: Record<string, string | undefined> = Object.assign({}, process.env)
  if (!env.ProgramFiles) env.ProgramFiles = 'C:\\Program Files'
  if (!env.PROGRAMW6432) env.PROGRAMW6432 = env.ProgramFiles
  const res = spawnSync(
    smiPath,
    ['--query-gpu=' + GPU_FIELDS.join(','), '--format=csv,noheader,nounits'],
    { encoding: 'utf8', timeout: 8000, windowsHide: true, env },
  )
  if (res.error) throw res.error
  if (res.status !== 0) {
    const detail = [res.stderr, res.stdout].map((s) => String(s || '').trim()).filter(Boolean).join(' ').slice(0, 150)
    throw new Error('nvidia-smi exited ' + res.status + ': ' + detail)
  }
  const out: GpuSample[] = []
  for (const line of String(res.stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parts = trimmed.split(', ').map((p) => p.trim())
    if (parts.length < GPU_FIELDS.length) continue
    const num = (v: string | undefined): number | null => {
      if (v == null) return null
      const t = v.trim()
      if (!t || t === '[N/A]' || t === 'N/A') return null
      const n = Number(t)
      return Number.isFinite(n) ? n : null
    }
    out.push({
      name: parts[0] || '',
      util: num(parts[1]),
      temp: num(parts[2]),
      memTempSmi: num(parts[3]),
      power: num(parts[4]),
      clock: num(parts[5]),
      fan: num(parts[6]),
      powerLimit: num(parts[7]),
      memUsed: num(parts[8]),
      memTotal: num(parts[9]),
    })
  }
  return out
}

function pickGpu(gpus: GpuSample[]): GpuSample | null {
  if (!gpus.length) return null
  const idx = gpuIdx()
  if (idx != null && Number.isFinite(idx) && idx >= 0 && idx < gpus.length) return gpus[idx]
  const auto = gpus.findIndex((g) => /3090\s*ti/i.test(g.name || ''))
  return gpus[auto !== -1 ? auto : 0]
}

// ---------------------------------------------------------------------------
// LibreHardwareMonitor:常驻 сборщик на PowerShell, JSON-строки в stdout
// ---------------------------------------------------------------------------
// Скрипт повторяет проверенную логику сенсоров (HOTSPOT_PS),
// с именем класса HwWidgetWin и без mb/vrm/voltage-строк.
const SENSORS_PS = `param([string]$DllPath, [int]$IntervalMs)
$ErrorActionPreference = 'Stop'
Add-Type -Path $DllPath
function Get-SensorValue([object[]]$sensors, [string]$type, [string[]]$names) {
    foreach ($n in $names) {
        $s = $sensors | Where-Object { $_.SensorType.ToString() -eq $type -and $_.Name -eq $n } | Select-Object -First 1
        if ($s) { return [math]::Round($s.Value, 1) }
    }
    return $null
}
$computer = New-Object LibreHardwareMonitor.Hardware.Computer
$computer.IsGpuEnabled = $true
$computer.IsCpuEnabled = $true
$computer.IsMotherboardEnabled = $true
$computer.IsMemoryEnabled = $true
$computer.Open()
# --- Частота CPU: PDH-счётчик «Сведения о процессоре(_Total)\\Фактическая частота» (typeperf, как «Скорость» в диспетчере задач); P-state (MSR 0xC0010293) — запасной ---
$script:amdMod = $null
$script:mReadMsr = $null
try {
    $asmLhm = [System.Reflection.Assembly]::LoadFrom($DllPath)
    $tAmd = $asmLhm.GetType('LibreHardwareMonitor.PawnIo.AmdFamily17')
    if ($tAmd) {
        $script:amdMod = [Activator]::CreateInstance($tAmd)
        $script:mReadMsr = $tAmd.GetMethods() | Where-Object { $_.Name -eq 'ReadMsr' -and $_.GetParameters().Count -eq 3 } | Select-Object -First 1
    }
} catch {}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class HwWidgetWin {
  [DllImport("kernel32.dll")] public static extern IntPtr GetCurrentThread();
  [DllImport("kernel32.dll")] public static extern bool SetThreadAffinityMask(IntPtr h, UIntPtr mask);
}
'@
function Read-MsrEax {
    param([long]$Idx)
    if (-not $script:amdMod -or -not $script:mReadMsr) { return $null }
    $u = [uint32]([long]$Idx -band 0xFFFFFFFFL)
    $objs = [object[]]@($u, [uint32]0, [uint32]0)
    try { $null = $script:mReadMsr.Invoke($script:amdMod, $objs) } catch { return $null }
    return $objs[1]
}
function Get-CpuPstate([object[]]$sensors) {
    if (-not $script:mReadMsr) { return $null }
    $busV = Get-SensorValue $sensors "Clock" @('Bus Speed')
    if (-not $busV) { return $null }
    $bus = [double]$busV
    $n = [Environment]::ProcessorCount
    $fullMask = ([uint64]1 -shl ([Math]::Min($n, 63) - 1)) - 1
    $ht = [HwWidgetWin]::GetCurrentThread()
    $max = 0.0
    try {
        for ($i = 0; $i -lt $n; $i++) {
            $mask = [Activator]::CreateInstance([UIntPtr], @([uint64]([uint64]1 -shl $i)))
            [void][HwWidgetWin]::SetThreadAffinityMask($ht, $mask)
            Start-Sleep -Milliseconds 5
            $eaxV = Read-MsrEax 0xC0010293
            if ($null -eq $eaxV) { continue }
            $fid = $eaxV -band 0xFF
            $dfsid = ($eaxV -shr 8) -band 0x3F
            if ($dfsid -eq 0) { continue }
            $f = ($fid / $dfsid) * $bus * 2
            if ($f -gt $max) { $max = $f }
        }
    } finally {
        [void][HwWidgetWin]::SetThreadAffinityMask($ht, [Activator]::CreateInstance([UIntPtr], @([uint64]$fullMask)))
    }
    if ($max -le 0) { return $null }
    return [math]::Round($max)
}
function Get-CpuFreqTypeperf {
    try {
        $lines = & typeperf '\\Сведения о процессоре(_Total)\\Фактическая частота' -sc 1 2>$null
        foreach ($l in $lines) {
            $m = [regex]::Match([string]$l, '^"?[^",]+"?,?"([0-9]+(?:\\.[0-9]+)?)"$')
            if ($m.Success) { return [math]::Round([double]$m.Groups[1].Value) }
        }
    } catch {}
    return $null
}
try {
    while ($true) {
        foreach ($hardware in $computer.Hardware) {
            $type = $hardware.HardwareType.ToString()
            if ($type -match "Gpu") {
                $hardware.Update()
                $sensors = $hardware.Sensors
                $core = $sensors | Where-Object { $_.SensorType -eq "Temperature" -and $_.Name -eq "GPU Core" } | Select-Object -First 1
                $hotspot = $sensors | Where-Object { $_.SensorType -eq "Temperature" -and $_.Name -eq "GPU Hot Spot" } | Select-Object -First 1
                $memory = $sensors | Where-Object { $_.SensorType -eq "Temperature" -and $_.Name -eq "GPU Memory Junction" } | Select-Object -First 1
                $fanSensors = @($sensors | Where-Object { $_.SensorType -eq "Fan" -and $null -ne $_.Value })
                $coreV = $null
                if ($core) { $coreV = [math]::Round($core.Value, 1) }
                $hotspotV = $null
                if ($hotspot) { $hotspotV = [math]::Round($hotspot.Value, 1) }
                $memV = $null
                if ($memory) { $memV = [math]::Round($memory.Value, 1) }
                $fanV = $null
                if ($fanSensors.Count -gt 0) { $fanV = [int][math]::Round(($fanSensors | Measure-Object -Property Value -Average).Average) }
                [Console]::WriteLine(([pscustomobject]@{ name = $hardware.Name; core = $coreV; hotspot = $hotspotV; memory = $memV; fan = $fanV } | ConvertTo-Json -Compress))
            } elseif ($type -match "Cpu") {
                $hardware.Update()
                $sensors = $hardware.Sensors
                $loadV = Get-SensorValue $sensors "Load" @('CPU Load', 'CPU Total')
                $tdieV = Get-SensorValue $sensors "Temperature" @('CCD1 (Tdie)', 'CCD2 (Tdie)', 'Core (Max)')
                $tctlV = Get-SensorValue $sensors "Temperature" @('Core (Tctl/Tdie)', 'CPU Package')
                $pwrV = Get-SensorValue $sensors "Power" @('Package', 'CPU Package')
                $clkV = Get-SensorValue $sensors "Clock" @('Cores (Average)', 'Core (Avg)', 'CPU Clock')
                $busV = Get-SensorValue $sensors "Clock" @('Bus Speed')
                $pstateV = Get-CpuPstate $sensors
                $curClkV = $null
                try {
                    $ci = @(Get-CimInstance Win32_Processor -ErrorAction Stop)
                    if ($ci.Count -gt 0) { $curClkV = [int]$ci[0].CurrentClockSpeed }
                } catch {}
                $pdhV = Get-CpuFreqTypeperf
                [Console]::WriteLine(([pscustomobject]@{ cpu = $hardware.Name; load = $loadV; tdie = $tdieV; tctl = $tctlV; power = $pwrV; clock = $clkV; bclk = $busV; pstate = $pstateV; curclk = $curClkV; pdhfreq = $pdhV } | ConvertTo-Json -Compress))
            } elseif ($type -match "Motherboard") {
                $hardware.Update()
                $all = @($hardware.Sensors)
                foreach ($sub in $hardware.SubHardware) { $sub.Update(); $all += @($sub.Sensors) }
                $fans = @($all | Where-Object { $_.SensorType -eq "Fan" })
                $ctrls = @($all | Where-Object { $_.SensorType -eq "Control" })
                foreach ($f in $fans) {
                    if ($f.Value) {
                        $ctrlV = $null
                        $c = $ctrls | Where-Object { $_.Name -eq $f.Name -and $null -ne $_.Value } | Select-Object -First 1
                        if ($c) { $ctrlV = [math]::Round($c.Value, 1) }
                        [Console]::WriteLine(([pscustomobject]@{ fan = $f.Name; rpm = [int]$f.Value; ctrl = $ctrlV } | ConvertTo-Json -Compress))
                    }
                }
            } elseif ($type -match "Memory") {
                $hardware.Update()
                $dimms = @($hardware.Sensors | Where-Object { $_.SensorType -eq "Temperature" -and $_.Name -match '^DIMM' -and $null -ne $_.Value })
                if ($dimms.Count -gt 0) {
                    $dramV = [math]::Round(($dimms | Measure-Object -Property Value -Maximum).Maximum, 1)
                    [Console]::WriteLine(([pscustomobject]@{ dram = $dramV } | ConvertTo-Json -Compress))
                }
            }
        }
        Start-Sleep -Milliseconds $IntervalMs
    }
} finally {
    $computer.Close()
}
`

interface CpuLine {
  cpu: string | null
  load: number | null
  tdie: number | null
  tctl: number | null
  power: number | null
  clock: number | null
  bclk: number | null
  pstate: number | null
  curclk: number | null
  pdhfreq: number | null
}
interface GpuLine {
  name: string
  core: number | null
  hotspot: number | null
  memory: number | null
  fan: number | null
}

const sensors = {
  proc: null as import('node:child_process').ChildProcessLike | null,
  stopping: false,
  restartTimer: null as unknown,
  gpu: new Map<string, GpuLine>(),
  cpu: null as CpuLine | null,
  fans: Object.create(null) as Record<string, number>,
  fanCtrl: Object.create(null) as Record<string, number>,
  dramTemp: null as number | null,
  error: null as string | null,
  gotData: false,
}

function lhmDllMissing(): boolean {
  const dll = lhmDll()
  return dll !== 'off' && !existsSync(dll)
}

function startSensors(): void {
  if (sensors.proc || sensors.stopping || lhmDll() === 'off' || lhmDllMissing()) return
  try {
    writeFileSync(COLLECTOR_PS, '\uFEFF' + SENSORS_PS, 'utf8')
  } catch (e) {
    sensors.error = 'не удалось записать скрипт сборщика: ' + msgOf(e)
    return
  }
  launchSensors(lhmDll())
}

function launchSensors(dll: string): void {
  let proc: import('node:child_process').ChildProcessLike
  try {
    proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', COLLECTOR_PS, dll, String(intervalMs())], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (e) {
    sensors.error = 'не удалось запустить сборщик датчиков: ' + msgOf(e)
    return
  }
  sensors.proc = proc
  let buf = ''
  if (proc.stdout) {
    proc.stdout.on('data', (d: unknown) => {
      buf += String(d)
      let idx: number
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        handleSensorLine(line)
      }
    })
  }
  if (proc.stderr) {
    proc.stderr.on('data', (d: unknown) => {
      const text = String(d)
      const first = text.split(/\r?\n/).find((l) => l.trim())
      if (first && !sensors.error) sensors.error = 'LHM: ' + first.trim().slice(0, 200)
    })
  }
  proc.on('error', (e: Error) => {
    sensors.proc = null
    sensors.error = 'сборщик датчиков: ' + msgOf(e)
  })
  proc.on('close', () => {
    sensors.proc = null
    if (sensors.stopping) return
    // Сборщик упал (например, драйвер занят другим процессом) — пробуем снова через 5 с.
    if (sensors.restartTimer != null) clearTimeout(sensors.restartTimer)
    sensors.restartTimer = setTimeout(() => {
      sensors.restartTimer = null
      startSensors()
    }, 5000)
  })
}

function handleSensorLine(line: string): void {
  let j: Record<string, unknown>
  try {
    j = JSON.parse(line) as Record<string, unknown>
  } catch {
    return
  }
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  sensors.gotData = true
  sensors.error = null
  if (typeof j.name === 'string' && (j.core !== undefined || j.hotspot !== undefined || j.memory !== undefined || j.fan !== undefined)) {
    sensors.gpu.set(j.name, {
      name: j.name,
      core: num(j.core),
      hotspot: num(j.hotspot),
      memory: num(j.memory),
      fan: num(j.fan),
    })
    return
  }
  if (j.cpu !== undefined) {
    sensors.cpu = {
      cpu: typeof j.cpu === 'string' ? j.cpu : null,
      load: num(j.load),
      tdie: num(j.tdie),
      tctl: num(j.tctl),
      power: num(j.power),
      clock: num(j.clock),
      bclk: num(j.bclk),
      pstate: num(j.pstate),
      curclk: num(j.curclk),
      pdhfreq: num(j.pdhfreq),
    }
    return
  }
  if (typeof j.fan === 'string') {
    const rpm = num(j.rpm)
    if (rpm != null) sensors.fans[j.fan] = rpm
    const ctrl = num(j.ctrl)
    if (ctrl != null) sensors.fanCtrl[j.fan] = ctrl
    return
  }
  if (j.dram !== undefined) {
    const t = num(j.dram)
    if (t != null) sensors.dramTemp = t
  }
}

/** Вентилятор CPU: «Fan #2» (если есть), иначе «CPU Fan», иначе первый вентилятор платы. */
function cpuFanPick(): string | null {
  const names = Object.keys(sensors.fans)
  return names.find((n) => /fan\s*#2$/i.test(n)) || names.find((n) => /cpu fan/i.test(n)) || names[0] || null
}

/** Сенсоры выбранной GPU: горячая точка, VRAM t°, кулер GPU. */
function gpuLineFor(name: string | null): GpuLine | undefined {
  let hit = name ? sensors.gpu.get(name) : undefined
  if (!hit) {
    for (const [n, v] of sensors.gpu) {
      if (/3090\s*ti/i.test(n)) {
        hit = v
        break
      }
    }
  }
  if (!hit && sensors.gpu.size > 0) hit = sensors.gpu.values().next().value
  return hit
}

function lhmState(): SourceState {
  if (lhmDll() === 'off') return 'off'
  if (lhmDllMissing()) return 'error'
  if (sensors.gotData || lhmHttp.gotData) return 'ok'
  if (sensors.error) return 'error'
  return sensors.proc ? 'starting' : 'off'
}


// ---------------------------------------------------------------------------
// Веб-сервер LibreHardwareMonitor: CPU-датчики из админ-приложения
// ---------------------------------------------------------------------------
// LibreHardwareMonitor.exe имеет манифест requireAdministrator: приложение
// читает датчики AMD CPU (MSR/PawnIO), а небезопасенный сборщик получает от
// них нули. Пока приложение запущено, оно отдаёт дерево датчиков по HTTP
// /data.json. Адрес (listenerIp/listenerPort) читается из конфига приложения,
// записанного при выходе; переопределяется HW_WIDGET_LHM_HTTP, авторизация — HW_WIDGET_LHM_USER/PASS.
interface LhmHttpCpu {
  cpuName: string | null
  cpuTemp: number | null
  cpuDiode: number | null
  cpuPower: number | null
  cpuClock: number | null
  cpuLoad: number | null
  cpuFan: number | null
  cpuFanPct: number | null
}

interface LhmFanRec {
  ctx: string
  name: string
  rpm: number
  ctrl: number | null
  mb: boolean
  gpu: boolean
}

const lhmHttp = {
  row: null as LhmHttpCpu | null,
  error: null as string | null,
  gotData: false,
  base: '',
  nextProbe: 0,
}

// Конфиг LHM пишется рядом с exe при выходе приложения (listenerIp, listenerPort);
// кэш по mtime — не перечитывать 3 МБ каждый тик.
const lhmCfg = { mtimeMs: -1, base: '' }

function lhmHttpBase(): string {
  const env = envStr('HW_WIDGET_LHM_HTTP', '')
  if (env !== '') return env // 'off' или явный адрес
  const fallback = 'http://127.0.0.1:8085'
  try {
    const dll = lhmDll()
    const dir = dll === 'off' ? 'C:\\Program Files\\LibreHardwareMonitor' : dll.replace(/[\\/][^\\/]*$/, '')
    const cfgPath = dir + '\\LibreHardwareMonitor.config'
    if (!existsSync(cfgPath)) return fallback
    const st = statSync(cfgPath)
    if (st.mtimeMs === lhmCfg.mtimeMs) return lhmCfg.base || fallback
    const txt = readFileSync(cfgPath, 'utf8')
    const ipM = /key="listenerIp" value="([^"]*)"/.exec(txt)
    const portM = /key="listenerPort" value="([^"]*)"/.exec(txt)
    const ip = ipM ? ipM[1].trim() : ''
    const port = portM ? portM[1].trim() : ''
    lhmCfg.mtimeMs = st.mtimeMs
    lhmCfg.base =
      ip !== '' && /^\d+$/.test(port) ? 'http://' + (ip === '+' ? '127.0.0.1' : ip) + ':' + port : ''
    return lhmCfg.base || fallback
  } catch {
    return fallback
  }
}
/** Кандидаты адреса веб-сервера LHM: из конфига, затем loopback с тем же портом, затем loopback:8085. */
function lhmHttpCandidates(): string[] {
  const cfg = lhmHttpBase()
  if (cfg === 'off') return []
  const out: string[] = []
  if (cfg !== '') out.push(cfg)
  const port = cfg === '' ? null : /:(\d+)$/.exec(cfg)
  const loopPort = 'http://127.0.0.1:' + (port ? port[1] : '8085')
  if (!out.includes(loopPort)) out.push(loopPort)
  if (!out.includes('http://127.0.0.1:8085')) out.push('http://127.0.0.1:8085')
  return out
}

/** Значение LHM из JSON: «65,5 °C», «1455 RPM», «81,2 %» → число. */
function parseLhmNum(v: unknown): number | null {
  if (typeof v !== 'string') return null
  const m = /^(-?\d+(?:[.,]\d+)?)/.exec(v.trim())
  if (!m) return null
  const n = parseFloat(m[1].replace(',', '.'))
  return Number.isFinite(n) ? n : null
}

interface LhmNode {
  Text?: string
  Type?: string
  Value?: unknown
  Children?: LhmNode[]
}

function isLhmSensor(n: LhmNode): boolean {
  return typeof n.Type === 'string' && n.Value != null
}

/** Дерево датчиков LHM → строка CPU: Tctl/Tdie, Package-мощность, Cores (Average), CPU Total, кулер CPU. */
export function parseLhmTree(j: unknown): LhmHttpCpu | null {
  if (!j || typeof j !== 'object') return null
  const root = j as LhmNode
  const pc = Array.isArray(root.Children) ? root.Children[0] : undefined
  if (!pc || !Array.isArray(pc.Children)) return null
  const out: LhmHttpCpu = { cpuName: null, cpuTemp: null, cpuDiode: null, cpuPower: null, cpuClock: null, cpuLoad: null, cpuFan: null, cpuFanPct: null }
  const fans: LhmFanRec[] = []
  const ctrlByKey = Object.create(null) as Record<string, number>

  const handleSensor = (s: LhmNode, ctx: string): void => {
    const text = typeof s.Text === 'string' ? s.Text : ''
    const val = parseLhmNum(s.Value)
    if (val == null) return
    const gpu = /RTX|NVIDIA|GeForce|Radeon/i.test(ctx)
    if (s.Type === 'Temperature') {
      // CCD1 (Tdie) → Температура CPU; Core (Tctl/Tdie) → Температура диода CPU
      if (/^CCD\d+ \(Tdie\)$/i.test(text)) {
        if (out.cpuTemp == null) { out.cpuTemp = val; out.cpuName = ctx || null }
      } else if (/^Core \(Tctl\/Tdie\)$/i.test(text)) {
        if (out.cpuDiode == null) { out.cpuDiode = val; if (out.cpuName == null) out.cpuName = ctx || null }
      } else if (out.cpuTemp == null && /Tdie|Core \(Max\)|CPU \(Tdie\)/i.test(text)) {
        out.cpuTemp = val
        out.cpuName = ctx || null
      }
    } else if (s.Type === 'Power' && out.cpuPower == null && /^(Package|CPU Package( Power)?)$/i.test(text)) {
      out.cpuPower = val
    } else if (s.Type === 'Clock' && out.cpuClock == null && /^Cores \(Average( Effective)?\)$/i.test(text)) {
      out.cpuClock = val
    } else if (s.Type === 'Load' && out.cpuLoad == null && /^CPU Total$/i.test(text)) {
      out.cpuLoad = val
    } else if (s.Type === 'Fan') {
      const mb = !gpu && /Nuvoton|NCT\d|Embedded Controller|ITE\d|IT87|Super IO|LPC/i.test(ctx)
      fans.push({ ctx, name: text, rpm: val, ctrl: null, mb, gpu })
    } else if (s.Type === 'Control' && /^Fan\b/i.test(text)) {
      ctrlByKey[ctx + '|' + text] = val
    }
  }

  const walkGroup = (g: LhmNode, ctx: string): void => {
    for (const s of Array.isArray(g.Children) ? g.Children : []) {
      if (isLhmSensor(s)) handleSensor(s, ctx)
    }
  }

  for (const hw of pc.Children) {
    const hwName = typeof hw.Text === 'string' ? hw.Text : ''
    for (const a of Array.isArray(hw.Children) ? hw.Children : []) {
      if (isLhmSensor(a)) {
        handleSensor(a, hwName)
        continue
      }
      const kids = Array.isArray(a.Children) ? a.Children : []
      if (kids.some(isLhmSensor)) {
        walkGroup(a, hwName) // группа сенсоров (Fans, Controls, …)
      } else if (kids.length > 0) {
        // под-аппаратура (Nuvoton NCT6799D, Embedded Controller, …)
        const subName = typeof a.Text === 'string' ? a.Text : hwName
        for (const g of kids) {
          if (isLhmSensor(g)) handleSensor(g, subName)
          else if (Array.isArray(g.Children) && g.Children.some(isLhmSensor)) walkGroup(g, subName)
        }
      }
    }
  }

  for (const f of fans) {
    const c = ctrlByKey[f.ctx + '|' + f.name]
    f.ctrl = typeof c === 'number' ? c : null
  }
  const pick = (list: LhmFanRec[]): LhmFanRec | null =>
    list.find((f) => /fan\s*#2$/i.test(f.name)) || list.find((f) => /cpu fan/i.test(f.name)) || list[0] || null
  const chosen = pick(fans.filter((f) => f.mb)) || pick(fans.filter((f) => !f.gpu))
  if (chosen) {
    out.cpuFan = chosen.rpm
    out.cpuFanPct = chosen.ctrl
  }
  if (out.cpuTemp == null && out.cpuPower == null && out.cpuLoad == null && out.cpuFan == null) return null
  return out
}

async function collectLhmHttp(): Promise<void> {
  const cands = lhmHttpCandidates()
  if (cands.length === 0) return
  if (lhmHttp.nextProbe > Date.now()) return // пауза после неудачной попытки, чтобы не долбить список каждый тик
  const headers: Record<string, string> = {}
  const user = envStr('HW_WIDGET_LHM_USER', '')
  if (user !== '' && typeof Buffer !== 'undefined') {
    headers.Authorization = 'Basic ' + Buffer.from(user + ':' + envStr('HW_WIDGET_LHM_PASS', '')).toString('base64')
  }
  // Запоминаем сработавший адрес и пробуем его первым; список перебираем, только если он пропал.
  const ordered = lhmHttp.base !== '' && cands.includes(lhmHttp.base)
    ? [lhmHttp.base, ...cands.filter((c) => c !== lhmHttp.base)]
    : cands
  let lastErr: string | null = null
  for (const base of ordered) {
    try {
      const row = parseLhmTree(await httpGetJson(base, '/data.json', headers, 2500))
      if (row) {
        lhmHttp.row = row
        lhmHttp.gotData = true
        lhmHttp.error = null
        lhmHttp.base = base
        lhmHttp.nextProbe = 0
        return
      }
      lastErr = 'веб-сервер отдал пустое дерево датчиков'
    } catch (e) {
      lastErr = msgOf(e)
    }
  }
  lhmHttp.row = null
  lhmHttp.gotData = false
  lhmHttp.error = lastErr
  lhmHttp.base = ''
  lhmHttp.nextProbe = Date.now() + 10000
}

/** Убить зависшие сборщики от прошлых запусков worker'а (сироты после kill). */
function killOrphanCollectors(): void {
  const script =
    "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -like '*orca-hw-widget-sensors.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
  try {
    spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout: 15000, windowsHide: true })
  } catch {
    /* не критично */
  }
}

function stopSensors(): void {
  sensors.stopping = true
  if (sensors.restartTimer != null) {
    clearTimeout(sensors.restartTimer)
    sensors.restartTimer = null
  }
  if (sensors.proc) {
    try {
      sensors.proc.kill()
    } catch {
      /* уже мёртв */
    }
    sensors.proc = null
  }
}


// ---------------------------------------------------------------------------
// DRAM и запасная загрузка CPU — node:os
// ---------------------------------------------------------------------------
let prevTicks: { idle: number; total: number } | null = null

function cpuLoadFallback(): number | null {
  let idle = 0
  let total = 0
  for (const c of cpus()) {
    const t = c.times
    idle += t.idle + t.irq
    total += t.user + t.nice + t.sys + t.idle + t.irq
  }
  const cur = { idle, total }
  const prev = prevTicks
  prevTicks = cur
  if (!prev) return null
  const dt = cur.total - prev.total
  if (dt <= 0) return null
  return Math.round((1 - (cur.idle - prev.idle) / dt) * 1000) / 10
}

// ---------------------------------------------------------------------------
// LLM: llama-server процесс + HTTP-роутер
// ---------------------------------------------------------------------------
const procStartCache = new Map<number, number>()

function listLlamaPids(): number[] {
  try {
    const res = spawnSync('tasklist', ['/FI', 'IMAGENAME eq llama-server.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
    })
    if (res.error || res.status !== 0) return []
    const pids: number[] = []
    for (const line of String(res.stdout || '').split(/\r?\n/)) {
      const m = /^"([^"]+)","(\d+)"/.exec(line.trim())
      if (m && /llama-server/i.test(m[1])) pids.push(Number(m[2]))
    }
    return pids
  } catch {
    return []
  }
}

/** Моменты запуска llama-server.exe из CIM (локальное время, формат 'o'). */
function fetchProcStarts(): Map<number, number> {
  const script =
    "Get-CimInstance Win32_Process -Filter \"Name='llama-server.exe'\" | ForEach-Object { '{0}|{1}' -f $_.ProcessId, $_.CreationDate.ToString('o') }"
  const out = new Map<number, number>()
  try {
    const res = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    })
    if (res.error || res.status !== 0) return out
    for (const line of String(res.stdout || '').split(/\r?\n/)) {
      const m = /^(\d+)\|(.+)$/.exec(line.trim())
      if (!m) continue
      const t = new Date(m[2]).getTime()
      if (Number.isFinite(t)) out.set(Number(m[1]), t)
    }
  } catch {
    /* не критично */
  }
  return out
}

/**
 * GET-запрос через node:http. Глобальный fetch внутри Orca-воркеров обёрнут
 * платформой (обёртка вмешивается в заголовок Authorization) — роутер отвечает
 * 401 даже с верным ключом. node:http шлёт байты напрямую, без обёрток.
 */
function httpGetJson(
  base: string,
  pathQuery: string,
  headers: Record<string, string>,
  timeoutMs: number
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const m = /^http:\/\/([^:/]+)(?::(\d+))?\/?$/.exec(base)
    if (!m) {
      reject(new Error('неверный адрес роутера: ' + base))
      return
    }
    const req = httpRequest(
      { hostname: m[1], port: m[2] || '80', path: pathQuery, method: 'GET', headers },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (c: string) => {
          body += c
        })
        res.on('error', reject)
        res.on('end', () => {
          const status = res.statusCode || 0
          if (status >= 400) {
            reject(new Error('HTTP ' + status))
            return
          }
          try {
            resolve(JSON.parse(body))
          } catch (e) {
            reject(e instanceof Error ? e : new Error(String(e)))
          }
        })
      }
    )
    req.setTimeout(timeoutMs, () => {
      req.destroy()
      reject(new Error('timeout'))
    })
    req.on('error', reject)
    req.end()
  })
}

// Трекинг запросов: скорости и время выводятся из дельт /slots между опросами,
// т.к. сервер запущен без --metrics и /metrics недоступен. Если сборка отдаёт
// объект timings (prompt_n/prompt_ms/predicted_n/predicted_ms) — финальные
// скорости берутся из него (собственное измерение сервера), дельты — запасной путь.
interface LlmSlotTimings {
  prompt_n?: number
  prompt_ms?: number
  predicted_n?: number
  predicted_ms?: number
}
/** Слот /slots «как есть» (поля роутера llama-server). */
interface RawSlot {
  id_task?: number
  is_processing?: boolean
  n_prompt_tokens?: number
  n_ctx?: number
  n_prompt_tokens_processed?: number
  next_token?: { n_decoded?: number }[]
  timings?: LlmSlotTimings
}

/**
 * Трекинг запроса: сервер обновляет n_prompt_tokens_processed дискретными
 * чанками (4096 токенов), поэтому поопросные дельты дают ложные скорости
 * (8000 tok/s с одного чанка). Скорости считаем по целому окну фазы:
 * скорость промпта = ppPeak / (preEndTs - startTs), генерации =
 * (decPeak - firstDec) / (endTs - preEndTs). Если наблюдение началось в
 * середине запроса, невиденный префикс добавляется по известным скоростям.
 */
interface LlmTrack {
  taskId: number | null
  startTs: number
  firstPp: number
  firstDec: number
  promptTotal: number
  ppPeak: number
  decPeak: number
  preEndTs: number | null
  timings: LlmSlotTimings | null
/** Момент последнего опроса с данными — защита от «зависшего» трека при падении сервера. */
  lastSeenTs: number
  /** Последнее известное состояние slot.processing: по нему решаем, можно ли фиксировать трек на закрытии сессии. */
  proc: boolean
}

// Пороги здравым смыслом: быстрее этого префилл и генерация на данном железе
// физически не идут — выше только мусор расчёта (пропущенная фаза, кэш, скачок).
const PROMPT_MAX_TPS = 20000
const GEN_MAX_TPS = 3000
// Интервал опроса /slots, пока идёт обработка: генерация часто короче главного
// тика в 2 с — без частого опроса скорость генерации не измерить.
const LLM_FAST_MS = 500
// Сколько живём без данных /slots, прежде чем счесть живой трек зависшим и зафиксировать его.
const TRACK_STALE_MS = 15000
// Версия формата файла статистики. В накопителях v1-v2 лежали мусорные макс/
// средние (поопросные дельты по чанковым счётчикам) — при несовпадении
// версии сбрасываем на ноль.
const LLM_PERSIST_V = 3

// Накопители максимумов и средних по завершённым запросам: живут на диске
// (llm-stats.json), поэтому не сбрасываются при перезагрузке плагина и
// при каждом новом запросе.
interface LlmAccum {
  requests: number
  promptSum: number
  promptMax: number
  promptN: number
  genSum: number
  genMax: number
  genN: number
  msSum: number
  msMax: number
  msN: number
  /** Токенов промпта (запросы в области накопителя). */
  promptTok: number
  /** Токенов генерации (запросы в области накопителя). */
  genTok: number
  /** Сумма токенов за запросы (числитель среднего за запрос). */
  reqTokSum: number
  /** Максимум токенов за один запрос. */
  reqTokMax: number
  /** Число запросов с токенами (знаменатель среднего). */
  reqTokN: number
}

let llmTrack: LlmTrack | null = null
let llmStats: LlmStats | null = null
let llmAccum: LlmAccum = emptyLlmAccum()
/** Накопитель текущей сессии агента: сбрасывается в начале «Работает», замирает в «Готово». */
let llmSession: LlmAccum | null = null
/** Накопитель последней завершённой сессии — то, что панель показывает после сессии. */
let lastSession: LlmAccum | null = null
let llmPersistedLast: LlmStats | null = null

// Статус агента Orca (agents.list): состояние «working» покрывает «Работает» и «Авто-сжатие».
// Пока агент работает, счётчик запроса не сбрасывается между запросами: он показывает
// время текущей рабочей сессии (от момента начала работы агента, stateStartedAt).
let agentWorkingSince: number | null = null
let lastWorkSessionMs: number | null = null
let orcaApi: OrcaWorkerApi | null = null
let agentListErrLogged = false

let llmLoadedModel: string | null = null
let llmFastTimer: unknown = null
function emptyLlmAccum(): LlmAccum {
  return { requests: 0, promptSum: 0, promptMax: 0, promptN: 0, genSum: 0, genMax: 0, genN: 0, msSum: 0, msMax: 0, msN: 0, promptTok: 0, genTok: 0, reqTokSum: 0, reqTokMax: 0, reqTokN: 0 }
}

function numOr(v: unknown, def: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : def
}

function round1(v: number): number {
  return Math.round(v * 10) / 10
}
function fmtDurMs(ms: number): string {
  const s = Math.floor(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return (h ? h + ':' : '') + m + ':' + String(s % 60).padStart(2, '0')
}

function llmStatsPath(): string {
  const override = envStr('HW_WIDGET_STATE', '')
  if (override !== '') return override
  const base = process.env.APPDATA || process.env.LOCALAPPDATA || tmpdir()
  return base.replace(/[\\/]+$/, '') + '/orca-hw-widget/llm-stats.json'
}

function loadLlmPersisted(): void {
  try {
    const raw = JSON.parse(readFileSync(llmStatsPath(), 'utf8')) as { v?: number; accum?: Partial<LlmAccum>; last?: LlmStats | null; session?: Partial<LlmAccum> | null }
    // Формат v1 содержал мусорные макс/средние (дельты по пропущенным фазам) — при несовпадении версии начинаем с нуля.
    if (!raw || raw.v !== LLM_PERSIST_V) return
    const a = emptyLlmAccum()
    const src = raw && typeof raw === 'object' ? raw.accum || {} : {}
    for (const k of Object.keys(a) as (keyof LlmAccum)[]) {
      const v = src[k]
      if (typeof v === 'number' && Number.isFinite(v)) a[k] = v
    }
    llmAccum = a
    if (raw && typeof raw === 'object' && raw.last && typeof raw.last === 'object') llmPersistedLast = raw.last
    if (raw && typeof raw === 'object' && raw.session && typeof raw.session === 'object') {
      const s = emptyLlmAccum()
      const ssrc = raw.session
      for (const k of Object.keys(s) as (keyof LlmAccum)[]) {
        const v = ssrc[k]
        if (typeof v === 'number' && Number.isFinite(v)) s[k] = v
      }
      lastSession = s
    }
  } catch {
    /* нет сохранённой статистики — начинаем с нуля */
  }
}

function saveLlmPersisted(): void {
  try {
    const p = llmStatsPath()
    mkdirSync(p.replace(/[\\/][^\\/]+$/, ''), { recursive: true })
    writeFileSync(p, JSON.stringify({ v: LLM_PERSIST_V, accum: llmAccum, last: llmStats, session: lastSession }, null, 2))
  } catch {
    /* сохранение статистики не критично */
  }
}

loadLlmPersisted()

/** Снимок для панели: последний запрос + макс/средние по текущей области (сессия → последняя сессия → всё время). */
function currentScope(): { a: LlmAccum; scope: 'session' | 'last' | 'all' } {
  if (llmSession != null) return { a: llmSession, scope: 'session' }
  if (lastSession != null) return { a: lastSession, scope: 'last' }
  return { a: llmAccum, scope: 'all' }
}

function statsView(base: { promptSpeed: number | null; genSpeed: number | null; requestMs: number | null; reqTok: number | null; live: boolean }): LlmStats {
  const { a, scope } = currentScope()
  const tokens = a.promptTok + a.genTok
  const { reqTok, ...rest } = base
  return {
    ...rest,
    source: 'slots',
    requests: a.requests,
    maxPromptSpeed: a.promptN > 0 ? round1(a.promptMax) : null,
    avgPromptSpeed: a.promptN > 0 ? round1(a.promptSum / a.promptN) : null,
    maxGenSpeed: a.genN > 0 ? round1(a.genMax) : null,
    avgGenSpeed: a.genN > 0 ? round1(a.genSum / a.genN) : null,
    maxRequestMs: a.msN > 0 ? a.msMax : null,
    avgRequestMs: a.msN > 0 ? Math.round(a.msSum / a.msN) : null,
    lastReqTokens: reqTok != null && reqTok > 0 ? reqTok : null,
    maxReqTokens: a.reqTokN > 0 ? a.reqTokMax : null,
    avgReqTokens: a.reqTokN > 0 ? Math.round(a.reqTokSum / a.reqTokN) : null,
    scope,
    sessionTokens: tokens > 0 ? tokens : null,
    sessionPromptTok: a.promptTok > 0 ? a.promptTok : null,
    sessionGenTok: a.genTok > 0 ? a.genTok : null,
    sessionRequests: a.requests,
  }
}



function applyTrackToAccum(a: LlmAccum, promptSpeed: number | null, genSpeed: number | null, requestMs: number | null, promptTok: number, genTok: number): void {
  a.requests += 1
  if (promptSpeed != null) {
    a.promptN += 1
    a.promptSum += promptSpeed
    if (promptSpeed > a.promptMax) a.promptMax = promptSpeed
  }
  if (genSpeed != null) {
    a.genN += 1
    a.genSum += genSpeed
    if (genSpeed > a.genMax) a.genMax = genSpeed
  }
  if (requestMs != null && requestMs > 0 && requestMs < 86400000) {
    a.msN += 1
    a.msSum += requestMs
    if (requestMs > a.msMax) a.msMax = requestMs
  }
  if (promptTok > 0) a.promptTok += promptTok
  if (genTok > 0) a.genTok += genTok
  const reqTok = promptTok + genTok
  if (reqTok > 0) {
    a.reqTokN += 1
    a.reqTokSum += reqTok
    if (reqTok > a.reqTokMax) a.reqTokMax = reqTok
  }
}
/** Фиксирует завершённый запрос: скорости по окнам фаз (или timings сервера), время замораживает и складывает в накопители. */
function finalizeTrack(t: LlmTrack, endTs: number): void {
  const tm = t.timings
  let promptSpeed: number | null = null
  let genSpeed: number | null = null
  let requestMs: number | null = null
  if (tm && numOr(tm.prompt_ms, 0) > 0 && numOr(tm.prompt_n, 0) > 0) {
    promptSpeed = round1(numOr(tm.prompt_n, 0) / (numOr(tm.prompt_ms, 0) / 1000))
    if (numOr(tm.predicted_ms, 0) > 0 && numOr(tm.predicted_n, 0) > 0) {
      genSpeed = round1(numOr(tm.predicted_n, 0) / (numOr(tm.predicted_ms, 0) / 1000))
    }
    requestMs = Math.round(numOr(tm.prompt_ms, 0) + numOr(tm.predicted_ms, 0))
  } else {
    // Скорость считается за окно времени запроса независимо от кэша: новые токены промпта / окно префилла.
    const preTok = t.ppPeak - t.firstPp
    if (t.preEndTs != null && t.preEndTs - t.startTs >= PROMPT_MIN_MS && preTok > 0) {
      const r = preTok / ((t.preEndTs - t.startTs) / 1000)
      if (r <= PROMPT_MAX_TPS) promptSpeed = round1(r)
    }
    const genMs = t.preEndTs != null ? endTs - t.preEndTs : 0
    const genTok = t.decPeak - t.firstDec
    if (genMs >= GEN_MIN_MS && genTok > 0) {
      const r = genTok / (genMs / 1000)
      if (r <= GEN_MAX_TPS) genSpeed = round1(r)
    }
    // Наблюдение началось в середине запроса — добавляем невиденный префикс.
    let lateMs = 0
    if (t.firstPp > 0 && t.firstPp < t.promptTotal && promptSpeed != null && promptSpeed > 0) lateMs += (t.firstPp / promptSpeed) * 1000
    if (t.firstDec > 0 && genSpeed != null && genSpeed > 0) lateMs += (t.firstDec / genSpeed) * 1000
    requestMs = Math.max(0, Math.round(endTs - t.startTs + lateMs))
  }
  // Токены запроса: timings (точные) или счётчики /slots.
  let promptTok = 0
  let genTok = 0
  if (tm && numOr(tm.prompt_ms, 0) > 0 && numOr(tm.prompt_n, 0) > 0) {
    promptTok = numOr(tm.prompt_n, 0)
    genTok = numOr(tm.predicted_n, 0)
  } else {
    promptTok = t.promptTotal > 0 ? t.promptTotal : t.ppPeak
    genTok = Math.max(0, t.decPeak - t.firstDec)
  }
  applyTrackToAccum(llmAccum, promptSpeed, genSpeed, requestMs, promptTok, genTok)
  if (llmSession != null) applyTrackToAccum(llmSession, promptSpeed, genSpeed, requestMs, promptTok, genTok)
  // Замороженные значения: после завершения панель держит их до следующего запроса.
  llmStats = statsView({ promptSpeed, genSpeed, requestMs, reqTok: promptTok + genTok, live: false })
  saveLlmPersisted()
}

// Пороги устойчивости: короче делить нельзя (шум и деление на ~0).
const PROMPT_MIN_MS = 300
const GEN_MIN_MS = 500

// Скорости запроса из /slots (сервер без --metrics — единственный источник):
// счётчики обновляются чанками, поэтому скорости считаем по окнам фаз
// (ppPeak / время до конца префилла; decoded / время генерации), а время
// запроса = стенное время от начала задачи + невиденный префикс, если
// наблюдение началось поздно.
function updateLlmStats(slot: LlmSlotInfo | null): void {
  const now = Date.now()
  if (slot && slot.processing) {
    const decoded = slot.decoded ?? 0
    const processed = slot.promptProcessed ?? 0
    const promptTokens = slot.promptTokens ?? 0
    // Перезапуск трека — только когда задача точно сменилась (оба id известны и различны):
    // пропуск id_task (null) не должен обнулять live-таймер посреди запроса.
    const taskChanged = llmTrack != null && slot.taskId != null && llmTrack.taskId != null && llmTrack.taskId !== slot.taskId
    if (!llmTrack || taskChanged) {
      // Пришла новая задача, а старая не зафиксирована — фиксируем, чтобы цифры не потерялись.
      if (llmTrack) finalizeTrack(llmTrack, now)
      llmTrack = {
        taskId: slot.taskId,
        startTs: now,
        firstPp: processed,
        firstDec: decoded,
        promptTotal: promptTokens,
        ppPeak: processed,
        decPeak: decoded,
        preEndTs: decoded > 0 ? now : null,
        timings: slot.timings ?? null,
        lastSeenTs: now,
        proc: true,
      }
    } else {
      const t = llmTrack
      if (processed > t.ppPeak) t.ppPeak = processed
      if (decoded > t.decPeak) t.decPeak = decoded
      if (promptTokens > t.promptTotal) t.promptTotal = promptTokens
      // Конец префилла = первый опрос с decoded > 0.
      if (decoded > 0 && t.preEndTs == null) t.preEndTs = now
      if (slot.timings) t.timings = slot.timings
      if (t.taskId == null && slot.taskId != null) t.taskId = slot.taskId
      t.lastSeenTs = now
      t.proc = slot.processing
    }
    const t = llmTrack
    // Скорость промпта: во время префилла — окно «пока что», после — фиксируется.
    const preWinMs = (t.preEndTs ?? now) - t.startTs
    const preTok = t.ppPeak - t.firstPp
    let promptSpeed: number | null = null
    if (preTok > 0 && preWinMs >= PROMPT_MIN_MS) {
      const r = preTok / (preWinMs / 1000)
      if (r <= PROMPT_MAX_TPS) promptSpeed = round1(r)
    }
    // Скорость генерации: окно от конца префилла до текущего опроса.
    const genWinMs = t.preEndTs != null ? now - t.preEndTs : 0
    const genTok = t.decPeak - t.firstDec
    let genSpeed: number | null = null
    if (genWinMs >= GEN_MIN_MS && genTok > 0) {
      const r = genTok / (genWinMs / 1000)
      if (r <= GEN_MAX_TPS) genSpeed = round1(r)
    }
    // Время запроса = стенное; при позднем старте наблюдения добавляем префикс.
    let lateMs = 0
    if (t.firstPp > 0 && t.firstPp < t.promptTotal && promptSpeed != null && promptSpeed > 0) lateMs += (t.firstPp / promptSpeed) * 1000
    if (t.firstDec > 0 && genSpeed != null && genSpeed > 0) lateMs += (t.firstDec / genSpeed) * 1000
    const requestMs = Math.max(0, Math.round(now - t.startTs + lateMs))
    // Токены считаем за окно времени запроса: от старта трека («время стартовало») до текущего опроса; на остановке фиксируется итог периода.
    const liveReqTok = Math.max(0, t.ppPeak - t.firstPp) + Math.max(0, t.decPeak - t.firstDec)
    llmStats = statsView({ promptSpeed, genSpeed, requestMs, reqTok: liveReqTok, live: true })
  } else if (slot && llmTrack) {
    // Сервер явно сообщил: обработка закончилась — замораживаем скорости и время, панель держит их до следующего запроса.
    const t = llmTrack
    llmTrack = null
    finalizeTrack(t, now)
  } else if (llmTrack && now - llmTrack.lastSeenTs > TRACK_STALE_MS) {
    // Данных /slots нет уже долго (сервер недоступен): фиксируем по последнему видимому моменту.
    const t = llmTrack
    llmTrack = null
    finalizeTrack(t, t.lastSeenTs)
  }
  // slot === null (сбой опроса /slots, модель на миг не «loaded») — свежий трек не трогаем:
  // иначе live-таймер «сбрасывается» на следующем успешном опросе.
}

/** Читает статус агентов Orca: «working» = «Работает» или «Авто-сжатие». */
async function updateAgentWorkState(): Promise<void> {
  if (orcaApi == null) return
  try {
    const res = await orcaApi.host.call('agents.list')
    const working = (res.agents || []).filter((a) => a.state === 'working')
    const now = Date.now()
    if (working.length > 0) {
      // Самая ранняя начавшаяся работа — это и есть текущая сессия.
      let start = working[0].stateStartedAt
      for (const a of working) if (a.stateStartedAt < start) start = a.stateStartedAt
      if (!(start > 0 && start <= now && now - start < 86400000)) start = now
      if (agentWorkingSince == null) {
        // Новая сессия: накопители обнуляются — макс/средние и токены только этой сессии.
        llmSession = emptyLlmAccum()
        logLine('HW Widget: сессия начата (агент работает)')
      }
      agentWorkingSince = start
    } else if (agentWorkingSince != null) {
      lastWorkSessionMs = now - agentWorkingSince
      agentWorkingSince = null
      // Сессия закрыта («Работает» пропало, время остановилось): если запрос ещё
      // не зафиксирован (сервер не успел показать processing=false или пропал из
      // /slots), фиксируем его — макс/средние и токены обновляются сразу после сессии.
      // Трек с живой обработкой не трогаем: его зафиксирует обычный путь /slots.
      if (llmTrack != null && (!llmTrack.proc || now - llmTrack.lastSeenTs >= TRACK_STALE_MS)) {
        const t = llmTrack
        llmTrack = null
        finalizeTrack(t, t.lastSeenTs)
      }
      if (llmSession != null) {
        lastSession = llmSession
        llmSession = null
        saveLlmPersisted()
        logLine('HW Widget: сессия завершена: ' + fmtDurMs(lastWorkSessionMs) + ', токенов: ' + (lastSession.promptTok + lastSession.genTok) + ', запросов: ' + lastSession.requests)
      }
    }
  } catch (e) {
    // agents.list недоступен — статус неизвестен, счётчик работает по прежнему правилу.
    if (!agentListErrLogged) {
      agentListErrLogged = true
      logLine('HW Widget: agents.list недоступен: ' + msgOf(e))
    }
  }
}

/** Отображаемые значения: пока агент работает, счётчик показывает время рабочей сессии и не сбрасывается между запросами. */
function workSessionOverlay(stats: LlmStats | null, now: number): LlmStats | null {
  if (agentWorkingSince != null) {
    const ms = Math.max(0, now - agentWorkingSince)
    if (stats) return { ...stats, requestMs: ms, live: true }
    return statsView({ promptSpeed: null, genSpeed: null, requestMs: ms, reqTok: null, live: true })
  }
  if (lastWorkSessionMs != null && stats != null && !stats.live) {
    return { ...stats, requestMs: lastWorkSessionMs, live: false }
  }
  return stats
}
async function collectLlm(): Promise<LlmInfo> {
  const info: LlmInfo = { running: false, pid: null, startedAt: null, server: 'off', models: [], slot: null, stats: llmStats }
  const base = llmBase()
  if (base === 'off') return info

  // Процесс llama-server (pid + время запуска).
  const pids = listLlamaPids()
  if (pids.length > 0) {
    let needFresh = false
    for (const p of pids) {
      if (!procStartCache.has(p)) {
        needFresh = true
        break
      }
    }
    if (needFresh) {
      for (const [pid, t] of fetchProcStarts()) {
        if (!procStartCache.has(pid)) procStartCache.set(pid, t)
      }
    }
    for (const p of [...procStartCache.keys()]) {
      if (pids.indexOf(p) === -1) procStartCache.delete(p)
    }
    let oldest: number | null = null
    for (const p of pids) {
      const t = procStartCache.get(p)
      if (typeof t === 'number' && (oldest === null || t < oldest)) oldest = t
    }
    info.running = true
    info.pid = pids[0]
    info.startedAt = oldest
  }

  // Роутер: /v1/models + /slots загруженной модели.
  try {
    // Префикс авторизации собираем из charCode: литерал подменяется при копировании из маскированного вывода.
    const headers = { Authorization: String.fromCharCode(66, 101, 97, 114, 101, 114, 32) + llmKey() }
    const j = (await httpGetJson(base, '/v1/models', headers, 2500)) as {
      data?: { id?: string; status?: { value?: string } }[]
    }
    const models: LlmModelInfo[] = (j.data || []).map((m) => ({
      id: String(m.id || ''),
      status: String((m.status && m.status.value) || 'unknown'),
    }))
    info.models = models
    info.server = 'up'
    const loaded = models.find((m) => m.status === 'loaded')
    if (loaded) {
      llmLoadedModel = loaded.id
      try {
        const arr = (await httpGetJson(
          base,
          '/slots?model=' + encodeURIComponent(loaded.id),
          headers,
          2500
        )) as RawSlot[]
        const list = Array.isArray(arr) ? arr : []
        const s0 = list.find((s) => s.is_processing) || list[0]
        if (s0) {
          info.slot = mapSlot(s0)
        }
      } catch {
        /* /slots — необязателен, ошибка не критична */
      }
    }
    updateLlmStats(info.slot)
    info.stats = llmStats
  } catch (e) {
    info.server = 'error'
    info.serverError = msgOf(e)
  }
  return info
}


/** Слот /slots → формат панели. */
function mapSlot(s0: RawSlot): LlmSlotInfo {
  return {
    processing: !!s0.is_processing,
    promptTokens: typeof s0.n_prompt_tokens === 'number' ? s0.n_prompt_tokens : null,
    ctx: typeof s0.n_ctx === 'number' ? s0.n_ctx : null,
    taskId: typeof s0.id_task === 'number' ? s0.id_task : null,
    promptProcessed: typeof s0.n_prompt_tokens_processed === 'number' ? s0.n_prompt_tokens_processed : null,
    decoded: s0.next_token && typeof s0.next_token[0].n_decoded === 'number' ? s0.next_token[0].n_decoded : null,
    timings: s0.timings && typeof s0.timings === 'object' ? s0.timings : null,
  }
}

/**
 * Частый опрос /slots, пока идёт обработка (LLM_FAST_MS): генерация часто
 * короче главного тика — без частого опроса genSpeed не измерить. Обновляет
 * существующий снимок на месте (панель прочитает его на следующем refresh).
 */
async function fastLlmPoll(): Promise<void> {
  const base = llmBase()
  if (base === 'off' || llmLoadedModel == null) return
  try {
    // Префикс авторизации собираем из charCode: литерал подменяется при копировании из маскированного вывода.
    const headers = { Authorization: String.fromCharCode(66, 101, 97, 114, 101, 114, 32) + llmKey() }
    const arr = (await httpGetJson(base, '/slots?model=' + encodeURIComponent(llmLoadedModel), headers, 2000)) as RawSlot[]
    const list = Array.isArray(arr) ? arr : []
    const s0 = list.find((s) => s.is_processing) || list[0]
    if (s0) {
      const slot = mapSlot(s0)
      updateLlmStats(slot)
      if (snap && snap.llm) {
        snap.llm.slot = slot
        snap.llm.stats = workSessionOverlay(llmStats, Date.now())
      }
    }
  } catch {
    /* переходящая ошибка — повторим на следующем опросе */
  }
  syncLlmFast()
}

/** Частый опрос идёт только пока обрабатывается запрос. */
function syncLlmFast(): void {
  const processing = !!(snap && snap.llm && snap.llm.server === 'up' && snap.llm.slot && snap.llm.slot.processing)
  if (processing && llmFastTimer == null) {
    llmFastTimer = setInterval(() => {
      void fastLlmPoll()
    }, LLM_FAST_MS)
  } else if (!processing && llmFastTimer != null) {
    clearInterval(llmFastTimer)
    llmFastTimer = null
  }
}

function stopLlmFast(): void {
  if (llmFastTimer != null) {
    clearInterval(llmFastTimer)
    llmFastTimer = null
  }
}

// ---------------------------------------------------------------------------
// Сборка снимка + история для спарклайнов
// ---------------------------------------------------------------------------
const SPARK_FIELDS = [
  'cpuLoad',
  'dramUsed',
  'dramTotal',
  'cpuTemp',
  'cpuHotspot',
  'cpuFan',
  'cpuFanPct',
  'cpuPdhFreq',
  'cpuPower',
  'powerLimit',
  'util',
  'memUsed',
  'memTotal',
  'temp',
  'hotspot',
  'gpuFan',
  'fan',
  'clock',
  'memTemp',
  'power',
] as const

const HISTORY_MAX = 180

function roundRow(row: HwRow): Record<string, number | null> {
  const out: Record<string, number | null> = {}
  for (const f of SPARK_FIELDS) {
    const v = row[f]
    out[f] = typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10) / 10 : null
  }
  return out
}

const history: Record<string, number | null>[] = []
let snap: HwSnapshot | null = null
let inflight: Promise<void> | null = null
let timer: unknown = null
let logLine: (m: string) => void = () => {}

function buildRow(): HwRow {
  const row: HwRow = {}
  // GPU — nvidia-smi
  const smi = findSmi()
  let smiError: string | null = null
  if (smi) {
    try {
      const g = pickGpu(sampleGpus(smi))
      if (g) {
        row.name = g.name
        row.util = g.util
        row.temp = g.temp
        row.power = g.power
        row.clock = g.clock
        row.fan = g.fan
        row.powerLimit = g.powerLimit
        row.memUsed = g.memUsed
        row.memTotal = g.memTotal
      } else {
        smiError = 'nvidia-smi не вернул ни одного GPU'
      }
    } catch (e) {
      smiError = msgOf(e)
    }
  }
  smiState = smi ? (smiError ? 'error' : 'ok') : 'off'
  smiStateError = smiError

  // Датчики — LibreHardwareMonitor
  const c = sensors.cpu
  if (c) {
    if (c.cpu) row.cpuName = c.cpu
    if (c.load != null) row.cpuLoad = c.load
    if (c.tdie != null) row.cpuTemp = c.tdie
    row.cpuHotspot = c.tctl != null ? c.tctl : c.tdie
    if (c.power != null) row.cpuPower = c.power
    const freq = c.pdhfreq != null ? c.pdhfreq : c.curclk != null ? c.curclk : c.pstate != null ? c.pstate : c.clock
    if (freq != null) row.cpuPdhFreq = freq
    if (c.clock != null) row.cpuClock = c.clock
    if (c.pstate != null) row.cpuPstate = c.pstate
    if (c.curclk != null) row.cpuCurClock = c.curclk
  }
  const gline = gpuLineFor(typeof row.name === 'string' ? row.name : null)
  if (gline) {
    if (gline.hotspot != null) row.hotspot = gline.hotspot
    if (gline.memory != null) row.memTemp = gline.memory
    if (gline.fan != null) row.gpuFan = gline.fan
  }
  const fanName = cpuFanPick()
  if (fanName) {
    row.cpuFan = sensors.fans[fanName] ?? null
    row.cpuFanPct = sensors.fanCtrl[fanName] ?? null
  }
  if (sensors.dramTemp != null) row.dramTemp = sensors.dramTemp


  // CPU-датчики из веб-сервера LHM (админ-приложение): перекрывают нули сборщика.
  const h = lhmHttp.row
  if (h) {
    if (h.cpuName != null && row.cpuName == null) row.cpuName = h.cpuName
    if (h.cpuTemp != null) {
      row.cpuTemp = h.cpuTemp
      row.cpuHotspot = h.cpuDiode != null ? h.cpuDiode : h.cpuTemp
    } else if (h.cpuDiode != null) {
      row.cpuHotspot = h.cpuDiode
    }
    if (h.cpuPower != null) row.cpuPower = h.cpuPower
    if (h.cpuClock != null) row.cpuClock = h.cpuClock
    if (h.cpuLoad != null) row.cpuLoad = h.cpuLoad
    if (h.cpuFan != null) row.cpuFan = h.cpuFan
    if (h.cpuFanPct != null) row.cpuFanPct = h.cpuFanPct
  }
  // DRAM и запасная загрузка CPU — os
  const total = totalmem()
  row.dramTotal = total
  row.dramUsed = total - freemem()
  if (row.cpuLoad == null) {
    const l = cpuLoadFallback()
    if (l != null) row.cpuLoad = l
  }
  return row
}

let smiState: SourceState = 'off'
let smiStateError: string | null = null

async function tick(): Promise<void> {
  void collectLhmHttp() // параллельно с buildRow: используется данные прошлого опроса, обновятся на следующем тике
  const row = buildRow()
  await updateAgentWorkState()
  const llm = await collectLlm()
  llm.stats = workSessionOverlay(llm.stats, Date.now())

  const sources: HwSources = {
    smi: smiState,
    lhm: lhmState(),
    llm: llm.server === 'up' ? 'ok' : llm.server === 'off' ? 'off' : 'error',
  }
  if (smiStateError) sources.smiError = smiStateError
  if (sensors.error) sources.lhmError = sensors.error
  if (lhmDllMissing()) sources.lhmError = 'LibreHardwareMonitor не найден: ' + lhmDll()
  if (llm.serverError) sources.llmError = llm.serverError
  if (lhmHttp.error) sources.lhmHttpError = lhmHttp.error

  history.push(roundRow(row))
  if (history.length > HISTORY_MAX) history.splice(0, history.length - HISTORY_MAX)

  const hasHw = sources.smi === 'ok' || sources.lhm === 'ok'
  snap = {
    ok: hasHw,
    ts: Date.now(),
    sources,
    latest: row,
    llm,
    history: history.slice(-120).filter((_, i) => i % 2 === 0),
  }
  if (!hasHw) {
    const why = [sources.smiError, sources.lhmError].filter(Boolean).join('; ')
    snap.error = why || 'нет активных источников телеметрии: nvidia-smi и LibreHardwareMonitor недоступны'
  }
  syncLlmFast()
}

function ensureTick(): Promise<void> {
  if (!inflight) {
    inflight = tick()
      .catch((e: unknown) => {
        logLine('HW Widget: сбой сбора телеметрии: ' + msgOf(e))
      })
      .finally(() => {
        inflight = null
      })
  }
  return inflight
}

function resetState(): void {
  snap = null
  history.length = 0
  procStartCache.clear()
  sensors.gotData = false
  sensors.error = null
  sensors.cpu = null
  sensors.gpu.clear()
  sensors.fans = Object.create(null)
  sensors.fanCtrl = Object.create(null)
  sensors.dramTemp = null
  prevTicks = null
  // Живой трек переживает ре-активацию плагина: запрос не начинался заново,
  // поэтому live-таймер не должен сбрасываться в 0:00 посреди запроса.
  const trackAlive = llmTrack != null && Date.now() - llmTrack.lastSeenTs <= TRACK_STALE_MS
  if (!trackAlive) llmTrack = null
  llmLoadedModel = null
  stopLlmFast()
  if (!trackAlive) llmStats = llmPersistedLast
}

export default function activate(orca: OrcaWorkerApi): void {
  logLine = (m: string) => {
    try {
      orca.log(m)
    } catch {
      /* лог не критичен */
    }
  }
  orcaApi = orca
  resetState()
  killOrphanCollectors()
  startSensors()
  void ensureTick() // первый снимок сразу, чтобы панель не ждала первый интервал
  const iv = intervalMs()
  timer = setInterval(() => {
    void ensureTick()
  }, iv)
  orca.panels.handle('hw.snapshot', async (): Promise<HwSnapshot> => {
    if (!snap) await ensureTick()
    return (
      snap ?? {
        ok: false,
        error: 'снимок ещё не готов',
        ts: Date.now(),
        sources: { smi: 'off', lhm: 'off', llm: 'off' },
      }
    )
  })
  orca.log('HW Widget: сбор телеметрии запущен (интервал ' + iv + ' мс)')
}

export function deactivate(): void {
  if (timer != null) {
    clearInterval(timer)
    timer = null
  }
  stopSensors()
  stopLlmFast()
}
