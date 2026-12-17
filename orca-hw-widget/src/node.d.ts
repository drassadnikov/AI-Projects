// Ambient-объявления node: builtins для worker'а.
// Нужны, потому что tsconfig плагина (.orca/types/tsconfig.json) фиксирует
// typeRoots/types без @types/node, а runtime у worker'а — Node.
// Файл — глобальный script (без import/export), поэтому declare module здесь
// является объявлением модуля, а не augmentation.

declare module 'node:child_process' {
  export interface SpawnSyncResult {
    status: number | null
  signal?: string | null
    stdout: string
    stderr: string
    error?: Error
  }
  export function spawnSync(
    command: string,
    args?: readonly string[],
    options?: { encoding?: string; timeout?: number; windowsHide?: boolean; env?: Record<string, string | undefined> },
  ): SpawnSyncResult

  export interface ChildProcessLike {
    kill(): void
    stdout: { on(event: 'data', cb: (data: unknown) => void): void } | null
    stderr: { on(event: 'data', cb: (data: unknown) => void): void } | null
    on(event: 'close', cb: (code: number | null) => void): void
    on(event: 'error', cb: (err: Error) => void): void
  }
  export function spawn(
    command: string,
    args?: readonly string[],
    options?: { windowsHide?: boolean; stdio?: unknown },
  ): ChildProcessLike
}

declare module 'node:fs' {
  export function existsSync(p: string): boolean
  export function writeFileSync(p: string, data: string, encoding?: string): void
  export function readFileSync(p: string, encoding?: string): string
  export function mkdirSync(p: string, options?: { recursive?: boolean }): void
  export function statSync(p: string): { mtimeMs: number }
}

declare module 'node:os' {
  export function tmpdir(): string
  export function totalmem(): number
  export function freemem(): number
  export function cpus(): { times: { user: number; nice: number; sys: number; idle: number; irq: number } }[]
}
declare module 'node:http' {
  export interface IncomingMessageLike {
    statusCode: number | null
    setEncoding(encoding: string): void
    on(event: 'data', cb: (chunk: string) => void): void
    on(event: 'end', cb: () => void): void
    on(event: 'error', cb: (err: Error) => void): void
  }
  export interface ClientRequestLike {
    setTimeout(ms: number, cb: () => void): void
    on(event: 'error', cb: (err: Error) => void): void
    destroy(): void
    end(): void
  }
  export function request(
    options: {
      hostname: string
      port: string | number
      path: string
      method?: string
      headers?: Record<string, string>
    },
    callback: (res: IncomingMessageLike) => void
  ): ClientRequestLike
}
