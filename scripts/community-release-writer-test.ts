// Behavioral harness for the release writer's draft staging/publish steps.
//
// Extracts the actual `run:` shell blocks from the workflow and executes them
// under bash with fake `gh`/`curl` shims implementing GitHub Releases API
// routing semantics in a JSON state file. The shims enforce the documented
// routes (individual asset deletion is DELETE releases/assets/<id>; the
// release-scoped path is list-only) and record every mutation, so route,
// identity, failure-propagation and verify-before-publish behavior are all
// exercised — a string-presence check would not catch the original bug.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const RELEASE_ID = 478483766
const SOURCE_COMMIT = '73fc657deb295f54b4912de32f809575d26483a3'
const POLICY_NAMES = [
  'EnvHarbor-Community-Setup-4.21.2.exe',
  'EnvHarbor-Community-4.21.2-win64-portable.zip',
  'EnvHarbor-Community-4.21.2-mac-arm64.dmg',
  'EnvHarbor-Community-4.21.2-mac-arm64.zip',
  'EnvHarbor-Community-4.21.2-mac-x64.dmg',
  'EnvHarbor-Community-4.21.2-mac-x64.zip',
  'EnvHarbor-Community-4.21.2-linux-x64.deb',
  'EnvHarbor-Community-4.21.2-linux-x64.rpm',
  'EnvHarbor-Community-libvips-8.18.7-source.tar.gz',
  'EnvHarbor-Community-native-source-8.18.7.tar.gz',
  'SHA256SUMS.txt'
]

function extractStepScript(workflow: string, stepName: string): string {
  const lines = workflow.split('\n')
  const nameAt = lines.findIndex((line) => line.includes(`- name: ${stepName}`))
  assert.notEqual(nameAt, -1, `step not found: ${stepName}`)
  const runAt = lines.findIndex((line, i) => i > nameAt && /^\s+run: \|\s*$/.test(line))
  assert.notEqual(runAt, -1, `run block not found: ${stepName}`)
  const indent = lines[runAt].match(/^(\s+)run:/)?.[1].length ?? 8
  const body: string[] = []
  for (let i = runAt + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === '') { body.push(''); continue }
    if (!line.startsWith(' '.repeat(indent + 2))) break
    body.push(line.slice(indent + 2))
  }
  assert.ok(body.join('\n').trim().length > 0, `empty run block: ${stepName}`)
  return body.join('\n')
}

const GH_SHIM = String.raw`
const fs = require('fs')
const statePath = process.env.MOCK_STATE
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
const save = () => fs.writeFileSync(statePath, JSON.stringify(state, null, 2))
const args = process.argv.slice(2)
if (args[0] !== 'api') { state.forbidden.push(args.join(' ')); save(); process.exit(99) }
args.shift()
let method = 'GET', jq = null, input = null
const fields = []
const positional = []
for (let i = 0; i < args.length; i += 1) {
  const a = args[i]
  if (a === '--method') method = args[++i]
  else if (a === '--jq') jq = args[++i]
  else if (a === '--input') input = args[++i]
  else if (a === '-f' || a === '-F') fields.push(args[++i])
  else if (a === '--paginate') {}
  else positional.push(a)
}
const path = positional[0] || ''
const rel = path.match(/^repos\/[^/]+\/[^/]+\/releases\/(\d+)\/assets$/)
const del = path.match(/^repos\/[^/]+\/[^/]+\/releases\/assets\/(\d+)$/)
const one = path.match(/^repos\/[^/]+\/[^/]+\/releases\/(\d+)$/)
if (method === 'GET' && rel) {
  if (state.failList) { console.error('mock: list failed'); process.exit(1) }
  if (jq !== '.[] | [.id, .name] | @tsv') { console.error('mock: unexpected list jq: ' + jq); process.exit(98) }
  for (const a of [...state.assets].sort((x, y) => x.id - y.id)) {
    if (state.listOnlyIds.includes(a.id)) console.log(a.id + '\t' + a.name)
    else console.log(a.id + '\t' + a.name)
  }
  process.exit(0)
}
if (method === 'DELETE' && del) {
  const id = Number(del[1])
  const at = state.assets.findIndex((a) => a.id === id)
  if (at === -1 || state.listOnlyIds.includes(id)) {
    console.error('mock: DELETE assets/' + id + ' -> 404'); process.exit(1)
  }
  state.assets.splice(at, 1)
  state.deletes.push(id); save(); process.exit(0)
}
if (method === 'DELETE') {
  state.wrongRoutes.push(path); save()
  console.error('mock: DELETE ' + path + ' -> 404 (no such route)'); process.exit(1)
}
if (method === 'GET' && one) {
  if (jq === '.upload_url') console.log(state.release.upload_url)
  else if (jq === '.draft') console.log(String(state.release.draft))
  else { console.error('mock: unexpected get jq: ' + jq); process.exit(98) }
  process.exit(0)
}
if (method === 'PATCH' && one) {
  if (input) Object.assign(state.release, JSON.parse(fs.readFileSync(input, 'utf8')))
  for (const f of fields) {
    const eq = f.indexOf('=')
    const key = f.slice(0, eq); let value = f.slice(eq + 1)
    state.release[key] = value === 'true' ? true : value === 'false' ? false : value
  }
  state.patches.push({ input, fields }); save(); process.exit(0)
}
console.error('mock: unhandled gh api ' + method + ' ' + path); process.exit(98)
`

const CURL_SHIM = String.raw`
const fs = require('fs')
const statePath = process.env.MOCK_STATE
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
const save = () => fs.writeFileSync(statePath, JSON.stringify(state, null, 2))
const args = process.argv.slice(2)
let format = '', url = '', dataFile = ''
for (let i = 0; i < args.length; i += 1) {
  const a = args[i]
  if (a === '-w') format = args[++i]
  else if (a === '--data-binary') dataFile = args[++i].replace(/^@/, '')
  else if (a === '-o' || a === '-H' || a === '-X') i += 1
  else if (!a.startsWith('-')) url = a
}
const match = url.match(/^https:\/\/uploads\.github\.com\/repos\/[^/]+\/[^/]+\/releases\/(\d+)\/assets\?name=(.+)$/)
if (!match) { console.error('mock curl: unexpected url ' + url); process.exit(98) }
const name = decodeURIComponent(match[2])
const code = state.failUploadName === name ? '500' : '201'
if (code === '201') {
  state.uploads.push({ name, bytes: fs.readFileSync(dataFile).length })
  save()
}
process.stdout.write(format.replace('%{http_code}', code))
`

interface MockState {
  release: Record<string, unknown>
  assets: { id: number; name: string }[]
  listOnlyIds: number[]
  uploads: { name: string; bytes: number }[]
  deletes: number[]
  patches: unknown[]
  wrongRoutes: string[]
  forbidden: string[]
  failList: boolean
  failUploadName: string | null
}

function makeWorkspace(overrides: Partial<MockState>): { dir: string; stateFile: string; readState: () => MockState } {
  const dir = mkdtempSync(join(tmpdir(), 'writer-harness-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  mkdirSync(join(dir, 'release-stage'), { recursive: true })
  for (const name of POLICY_NAMES) writeFileSync(join(dir, 'release-stage', name), 'bytes-of-' + name)
  writeFileSync(join(dir, 'upload-list.txt'), POLICY_NAMES.join('\n') + '\n')
  writeFileSync(join(dir, 'release-body.md'), 'replacement body\n')
  for (const [file, body] of [['gh', GH_SHIM], ['curl', CURL_SHIM]] as const) {
    const target = join(bin, file)
    writeFileSync(target, '#!/usr/bin/env node\n' + body)
    chmodSync(target, 0o755)
  }
  const stateFile = join(dir, 'state.json')
  const initial: MockState = {
    release: {
      id: RELEASE_ID, draft: true, prerelease: false,
      title: 'old title', body: 'old body', target_commitish: '1ac542c2dca9366badcf6eeaee1f95f0cba1815e',
      upload_url: `https://uploads.github.com/repos/ramhaidar/EnvHarbor-Community/releases/${RELEASE_ID}/assets{?name,label}`
    },
    assets: POLICY_NAMES.map((name, i) => ({ id: 866177300 + i, name })),
    listOnlyIds: [], uploads: [], deletes: [], patches: [], wrongRoutes: [], forbidden: [],
    failList: false, failUploadName: null,
    ...overrides
  }
  writeFileSync(stateFile, JSON.stringify(initial, null, 2))
  return { dir, stateFile, readState: () => JSON.parse(readFileSync(stateFile, 'utf8')) as MockState }
}

function runStep(script: string, ws: { dir: string; stateFile: string }): { status: number; stdout: string; stderr: string } {
  const scriptFile = join(ws.dir, 'step.sh')
  writeFileSync(scriptFile, script)
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', scriptFile], {
    cwd: ws.dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: join(ws.dir, 'bin') + ':' + (process.env.PATH ?? ''),
      MOCK_STATE: ws.stateFile,
      GITHUB_REPOSITORY: 'ramhaidar/EnvHarbor-Community',
      RELEASE_VERSION: '4.21.2',
      RELEASE_TAG: 'v4.21.2',
      INPUT_REPLACE_ID: String(RELEASE_ID),
      RELEASE_ID: String(RELEASE_ID),
      SOURCE_COMMIT,
      PRERELEASE: 'true',
      GH_TOKEN: 'mock-token'
    }
  })
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

const workflow = readFileSync(join(process.cwd(), '.github/workflows/community-release.yml'), 'utf8')
const stageScript = extractStepScript(workflow, 'Stage the replacement assets in the retired draft')
const publishScript = extractStepScript(workflow, 'Publish the verified draft')

test('writer staging deletes via the documented route, uploads only policy names, patches by ID, stays draft', () => {
  const ws = makeWorkspace({})
  const staged = runStep(stageScript, ws)
  assert.equal(staged.status, 0, staged.stderr)
  const afterStage = ws.readState()
  assert.deepEqual(afterStage.wrongRoutes, [])
  assert.deepEqual(afterStage.forbidden, [])
  assert.equal(afterStage.deletes.length, POLICY_NAMES.length)
  assert.deepEqual(afterStage.uploads.map((u) => u.name).sort(), [...POLICY_NAMES].sort())
  assert.equal(afterStage.release.title, 'EnvHarbor Community 4.21.2')
  assert.equal(afterStage.release.body, 'replacement body\n')
  assert.equal(afterStage.release.target_commitish, SOURCE_COMMIT)
  assert.equal(afterStage.release.prerelease, true)
  assert.equal(afterStage.release.draft, true, 'staging must keep the release a draft')

  const published = runStep(publishScript, ws)
  assert.equal(published.status, 0, published.stderr)
  assert.equal(ws.readState().release.draft, false)
})

test('writer staging stops on a 404 delete and never uploads or publishes', () => {
  const ghostId = 866177300
  const ws = makeWorkspace({ listOnlyIds: [ghostId] })
  const staged = runStep(stageScript, ws)
  assert.notEqual(staged.status, 0)
  const state = ws.readState()
  assert.deepEqual(state.wrongRoutes, [])
  assert.deepEqual(state.uploads, [])
  assert.equal(state.release.draft, true)
})

test('writer staging refuses an unknown asset before any deletion', () => {
  const ws = makeWorkspace({})
  const state = ws.readState()
  state.assets.push({ id: 999999001, name: 'mystery.bin' })
  writeFileSync(ws.stateFile, JSON.stringify(state, null, 2))
  const staged = runStep(stageScript, ws)
  assert.notEqual(staged.status, 0)
  const after = ws.readState()
  assert.deepEqual(after.deletes, [])
  assert.deepEqual(after.uploads, [])
})

test('writer staging refuses when the asset list cannot be read', () => {
  const ws = makeWorkspace({ failList: true })
  const staged = runStep(stageScript, ws)
  assert.notEqual(staged.status, 0)
  assert.deepEqual(ws.readState().deletes, [])
})

test('writer staging stops on an upload failure with the release still a draft', () => {
  const ws = makeWorkspace({ failUploadName: 'EnvHarbor-Community-4.21.2-linux-x64.deb' })
  const staged = runStep(stageScript, ws)
  assert.notEqual(staged.status, 0)
  const state = ws.readState()
  assert.equal(state.release.draft, true)
  assert.equal(state.release.title, 'old title', 'metadata patch must not run after a failed upload')
})
