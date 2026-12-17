// Проверяет worker на mock-хосте: при выключенных источниках снимок ok:false и
// worker не падает.
declare const process: { env: Record<string, string | undefined> }

import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

const OFF_ENV: Record<string, string> = {
  HW_WIDGET_SMI: 'off',
  HW_WIDGET_LHM_DLL: 'off',
  HW_WIDGET_LHM_HTTP: 'off',
  HW_WIDGET_LLM_BASE: 'off',
  HW_WIDGET_INTERVAL_MS: '200',
}

function clearEnv(): void {
  for (const k of Object.keys(OFF_ENV)) delete process.env[k]
}

test('hw.snapshot: источники off — ok:false, источники выключены, без отказов', async () => {
  Object.assign(process.env, OFF_ENV)
  const worker = await mountWorker(main, { host: mockHost() })
  const out = await worker.request('hw.snapshot')
  assert.equal(out.ok, false)
  assert.equal(typeof out.error, 'string')
  assert.equal(out.sources.smi, 'off')
  assert.equal(out.sources.lhm, 'off')
  assert.equal(out.sources.llm, 'off')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
  clearEnv()
})

test('llm: роутер недоступен — server:error, worker отвечает', async () => {
  Object.assign(process.env, OFF_ENV)
  process.env.HW_WIDGET_LLM_BASE = 'http://127.0.0.1:1'
  const worker = await mountWorker(main, { host: mockHost() })
  const out = await worker.request('hw.snapshot')
  assert.equal(out.ok, false)
  assert.equal(out.llm != null, true)
  const llm = out.llm as { server?: string }
  assert.equal(llm.server, 'error')
  assert.equal(out.sources.llm, 'error')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
  clearEnv()
})

test('parseLhmTree: CCD1 (Tdie) → cpuTemp, Core (Tctl/Tdie) → cpuDiode', () => {
  const tree = {
    Text: 'Sensor',
    Children: [
      {
        Text: 'HOME-PC',
        Children: [
          {
            Text: 'AMD Ryzen 5 7500F',
            Children: [
              {
                Text: 'Temperatures',
                Children: [
                  { Text: 'Core (Tctl/Tdie)', Type: 'Temperature', Value: '70,5 °C' },
                  { Text: 'CCD1 (Tdie)', Type: 'Temperature', Value: '72,5 °C' },
                ],
              },
              { Text: 'CPU Total', Type: 'Load', Value: '40,6 %' },
              { Text: 'Package', Type: 'Power', Value: '50,6 W' },
            ],
          },
        ],
      },
    ],
  }
  const out = main.parseLhmTree(tree)
  assert.notEqual(out, null)
  assert.equal(out!.cpuTemp, 72.5)
  assert.equal(out!.cpuDiode, 70.5)
  assert.equal(out!.cpuLoad, 40.6)
})
