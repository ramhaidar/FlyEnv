/**
 * Structural guard for the conventional publication path.
 *
 * GitHub Actions cannot be executed locally, so this test asserts the properties that make
 * the workflow safe rather than claiming a live run: manual-only trigger, a version read from
 * package.json instead of typed by a dispatcher, protected-environment approval before any
 * binary is built in publish mode, native per-platform build jobs, same-run artifact transport
 * only, one writer job that verifies the assembled stage before creating the tag, creates a
 * draft, verifies the remote asset set and digests, and only then publishes. The publishable
 * set comes from the format policy rather than from a name list in YAML.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'

const WORKFLOW = resolve('.github/workflows/community-release.yml')
const text = readFileSync(WORKFLOW, 'utf8')
type Workflow = Record<string, any>
// YAML 1.1 parses the bare `on` key as the boolean true.
const doc = parse(text) as Workflow
const triggers: any = doc?.on ?? (doc as any)?.true
const inputs: Record<string, any> = triggers?.workflow_dispatch?.inputs ?? {}
const jobs: Record<string, any> = doc?.jobs ?? {}
const jobNames = Object.keys(jobs)
const BUILD_JOBS = ['build-windows', 'build-macos-arm64', 'build-macos-x64', 'build-linux-x64']

const jobText = (name: string): string =>
  (jobs[name]?.steps ?? [])
    .flatMap((step: any) => [step?.run ?? '', step?.uses ?? '', JSON.stringify(step?.with ?? {})])
    .join('\n')

const publishSteps = (): any[] => jobs.publish?.steps ?? []

const stepNamed = (name: string): any => {
  const step = Object.values<any>(jobs)
    .flatMap((job) => job?.steps ?? [])
    .find((candidate) => candidate?.name === name)
  assert.ok(step, `the workflow must hold a step named "${name}"`)
  return step
}

test('the release workflow stays manual only', () => {
  assert.ok(triggers && typeof triggers === 'object', 'the workflow must declare explicit triggers')
  assert.deepEqual(Object.keys(triggers), ['workflow_dispatch'])
})

test('the only modes are validate, publish and the scoped replace', () => {
  assert.deepEqual(inputs.mode?.options, ['validate', 'publish', 'replace'])
  assert.equal(inputs.mode?.default, 'validate')
})

test('the version is an input nowhere: package.json is the only source', () => {
  assert.equal(inputs.version, undefined, 'a dispatcher must not choose the version')
  assert.equal(inputs.candidate_run_id, undefined, 'cross-run promotion inputs are gone')
  assert.equal(inputs.candidate_run_attempt, undefined)
  assert.equal(inputs.candidate_source_commit, undefined)
  assert.equal(inputs.candidate_manifest_sha256, undefined)

  const read = jobText('guard')
  assert.match(read, /node -p "require\('\.\/package\.json'\)\.version"/)
  assert.match(read, /node scripts\/release-version-preflight\.mjs --version "\$\{declared\}"/)
  assert.equal(
    (text.match(/node scripts\/release-version-preflight\.mjs --version/g) ?? []).length,
    5,
    'the guard reads the version and every platform build re-proves it before installing anything'
  )
})

test('the tag name derives from the validated version', () => {
  // The preflight script emits `tag=v<version>`; nothing may build a tag from an input.
  assert.match(jobText('guard'), /refs\/tags\/\$\{RELEASE_TAG\}/, 'the guard names the tag exactly')
  assert.match(text, /tag=\$\(steps\.version\.outputs\.tag\)|steps\.version\.outputs\.tag/, 'the tag is the preflight output')
  assert.equal(inputs.tag, undefined)
  assert.match(text, /RELEASE_TAG: \$\{\{ needs\.guard\.outputs\.tag \}\}/)
})

test('publish requires an explicit legal clearance and refuses a fabricated one', () => {
  const guard = jobText('guard')
  assert.match(guard, /legal_clearance must be true before a public release/)
  assert.match(guard, /validate must not claim legal_clearance/)
  assert.equal(inputs.legal_clearance?.type, 'boolean')
  assert.equal(inputs.legal_clearance?.default, false, 'clearance must be declared per run, never defaulted on')
})

test('a release is published from master only', () => {
  assert.match(jobText('guard'), /EXPECTED_REF.*refs\/heads\/master/)
  assert.match(jobText('guard'), /a release is published from master only/)
})

test('a tag that already carries another commit is refused, and a resume at this commit is allowed', () => {
  const guard = jobText('guard')
  // Peeled to a commit so an annotated tag compares correctly.
  assert.match(guard, /git rev-parse -q --verify "refs\/tags\/\$\{RELEASE_TAG\}\^\{commit\}"/)
  assert.match(guard, /\[ "\$\{tag_commit\}" != "\$\{EXPECTED_SHA\}" \]/)
  assert.match(guard, /refusing to release onto a different commit/)
  // A tag left behind by a run that failed after tagging must be publishable, not a rewrite.
  assert.match(guard, /publication may resume/)
  assert.match(guard, /never moves or reuses a release tag/)
  const refuse = stepNamed('Refuse a tag that points at another commit')
  assert.match(String(refuse.if), /steps\.validate\.outputs\.mode == 'publish'/, 'validate never looks for a tag')
})

test('the approval gate runs before any binary is built or uploaded', () => {
  const approve = jobs.approve
  assert.ok(approve, 'the approval job must exist')
  assert.equal(approve.environment, 'release', 'the protected environment gates the builds in publish mode')
  assert.match(String(approve.if), /needs\.guard\.outputs\.mode == 'publish'/)
  for (const name of BUILD_JOBS) {
    assert.deepEqual([...jobs[name].needs].sort(), ['approve', 'guard'], `${name} must wait for approval in publish mode`)
    assert.match(String(jobs[name].if), /needs\.approve\.result == 'success'/, `${name} must not build before approval`)
    assert.match(String(jobs[name].if), /mode == 'validate'/, `${name} must still run in validate mode without approval`)
  }
  const publish = jobs.publish
  assert.deepEqual(
    [...publish.needs].sort(),
    ['approve', 'build-linux-x64', 'build-macos-arm64', 'build-macos-x64', 'build-windows', 'guard']
  )
  const steps = publishSteps()
  const verifyIndex = steps.findIndex((s) => String(s.run ?? '').includes('required_reviewers'))
  const assembleIndex = steps.findIndex((s) => String(s.run ?? '').includes('release-candidate-stage.mjs'))
  assert.ok(verifyIndex >= 0, 'an unprotected environment must fail the writer job')
  assert.ok(assembleIndex >= 0, 'the writer must assemble the stage')
  assert.ok(verifyIndex < assembleIndex, 'the environment proof precedes any byte handling in the writer')
})

test('one job writes and it is the only one', () => {
  const writers = jobNames.filter((name) => jobs[name]?.permissions?.contents === 'write')
  assert.deepEqual(writers, ['publish'])
  assert.equal(jobs.guard?.permissions?.contents, 'read')
  for (const name of BUILD_JOBS.concat('approve')) {
    assert.equal(jobs[name]?.permissions?.contents, 'read', `${name} must stay read-only`)
  }
  assert.equal(doc.permissions?.contents, 'read', 'the workflow default stays read-only')
  assert.equal((text.match(/gh release create/g) ?? []).length, 1, 'exactly one publication point may exist')
  assert.equal(text.includes('--clobber'), false)
})

test('run artifacts are same-run transport only, never cross-run promotion', () => {
  // Binary artifacts exist only in publish mode (after the approval gate), live one day, and
  // are downloaded only by the writer job of the same run. No step looks up another run.
  for (const name of BUILD_JOBS) {
    const builds = jobText(name)
    assert.match(builds, /actions\/upload-artifact@/, `${name} must upload its same-run artifact`)
    const uploads = (jobs[name].steps ?? []).filter((s: any) => String(s.uses ?? '').includes('actions/upload-artifact'))
    assert.equal(uploads.length, 1, `${name} must upload exactly one artifact`)
    assert.match(String(uploads[0].if), /needs\.guard\.outputs\.mode == 'publish'/, `${name} uploads nothing in validate mode`)
    assert.equal(uploads[0].with?.['retention-days'], 1, `${name} artifacts are short-lived`)
    assert.match(String(uploads[0].with?.name ?? ''), /envharbor-/, `${name} artifact names are unique per version and platform`)
  }
  const downloads = Object.entries<any>(jobs)
    .flatMap(([job, value]) => (value?.steps ?? []).filter((s: any) => String(s.uses ?? '').includes('actions/download-artifact')).map((s: any) => ({ job, step: s })))
  assert.deepEqual(downloads.map((d) => d.job), ['publish'], 'only the writer downloads, and only this run\'s artifacts')
  assert.equal(/gh api[^\n]*actions\/runs/.test(text), false, 'no cross-run lookup may exist')
})

test('the published bytes are the bytes this run built', () => {
  const identity = stepNamed('Resolve and verify the exact source commit')
  assert.match(String(identity.run), /git rev-parse HEAD/)
  assert.match(String(identity.run), /if \[ "\$\{source_commit\}" != "\$\{GITHUB_SHA\}" \]/)

  const tag = stepNamed('Create the tag at the built commit')
  assert.match(String(tag.run), /git\/refs/)
  assert.match(String(tag.run), /-f sha="\$\{SOURCE_COMMIT\}"/)
  const readback = /created="\$\(gh api "repos\/\$\{GITHUB_REPOSITORY\}\/git\/ref\/tags\/\$\{RELEASE_TAG\}" --jq '\.object\.sha'\)"/
  assert.match(String(tag.run), readback)
  assert.match(String(tag.run), /if \[ "\$\{created\}" != "\$\{SOURCE_COMMIT\}" \]/)
  // A resumed run must not recreate the ref: the POST is skipped when the tag already exists.
  const skipIndex = String(tag.run).indexOf('already exists; leaving it untouched')
  const postIndex = String(tag.run).indexOf('--method POST')
  assert.ok(skipIndex > 0 && postIndex > skipIndex, 'the ref is only created when it is absent')

  const release = stepNamed('Publish the built bytes as a draft')
  assert.match(String(release.run), /--draft/)
  assert.match(String(release.run), /--target "\$\{SOURCE_COMMIT\}"/)
  assert.match(String(release.run), /--verify-tag/)
})

test('the stage is verified against the format policy before the tag exists', () => {
  const steps = publishSteps()
  const checks = steps
    .map((step, index) => ({ index, run: String(step.run ?? '') }))
    .filter((entry) => entry.run.includes('release-format-policy.mjs --check-stage'))
  assert.equal(checks.length, 2, 'once after assembly and once immediately before the release')
  const tagIndex = steps.findIndex((s) => s.name === 'Create the tag at the built commit')
  const releaseIndex = steps.findIndex((s) => s.name === 'Publish the built bytes as a draft')
  assert.ok(checks[0].index < tagIndex, 'the built set is proven before a tag points at it')
  assert.ok(checks[1].index > tagIndex && checks[1].index < releaseIndex, 'and re-proven after tagging')
  for (const check of checks) {
    assert.match(check.run, /--version "\$\{RELEASE_VERSION\}"/)
  }

  const crossCheck = stepNamed('Cross-check every platform digest manifest against the stage')
  assert.match(String(crossCheck.run), /sha256sum -c/)
  assert.match(String(crossCheck.run), /-assets\.sha256/)
  const crossIndex = steps.indexOf(crossCheck)
  assert.ok(crossIndex > 0 && crossIndex < tagIndex, 'transported digests are proven before the tag exists')
})

test('the asset set comes from the policy list, never from a wildcard', () => {
  const recheck = stepNamed('Recheck every published byte immediately before the release')
  assert.match(String(recheck.run), /--list-assets --version "\$\{RELEASE_VERSION\}" > upload-list\.txt/)
  assert.match(String(recheck.run), /release-stage\/\$\{name\}/, 'every planned asset must exist on disk')
  assert.match(String(recheck.run), /unsafe asset name/)

  const release = stepNamed('Publish the built bytes as a draft')
  assert.doesNotMatch(String(release.run), /\.\/\*|\*\.exe/, 'no wildcard arguments')
  assert.match(String(release.run), /release-stage\/\$\{name\}/, 'the policy list decides the attached set')
  assert.doesNotMatch(String(release.run), /Portable/, 'the held portable stays out')
  assert.doesNotMatch(String(release.run), /\.AppImage/, 'the held AppImage stays out')
  assert.match(String(release.run), /--notes-file release-body\.md/)
  assert.doesNotMatch(text, /--notes-file release-stage\/RELEASE-NOTES\.md/, 'release notes are the body, not an attachment')
})

test('replace mode is scoped to the published v4.21.2 release only', () => {
  assert.equal(inputs.replace_release_id?.type, 'string')
  assert.equal(inputs.replace_release_id?.default, '')
  assert.equal(inputs.replace_expected_tag_sha?.default, '')
  assert.equal(inputs.replace_expected_tag_commit?.default, '')
  assert.equal(inputs.replace_expected_sums_sha256?.default, '')
  assert.equal(inputs.replace_approval?.type, 'boolean')
  assert.equal(inputs.replace_approval?.default, false)
  const guard = jobs.guard
  const precondition = (guard.steps ?? []).find((s: any) => s.name === 'Verify the v4.21.2 replacement preconditions')
  assert.ok(precondition, 'the guard must verify replacement preconditions')
  assert.match(String(precondition.if), /mode == 'replace'/)
  const preconditionRun = String(precondition.run)
  assert.match(preconditionRun, /1485756000/, 'replace is scoped to this repository id')
  assert.match(preconditionRun, /"v4\.21\.2"/, 'replace is scoped to the v4.21.2 tag')
  assert.match(preconditionRun, /replace_approval=true/, 'explicit replacement approval is required')
  assert.match(preconditionRun, /immutable/, 'an immutable release refuses the same-tag plan')
  assert.match(preconditionRun, /INPUT_EXPECTED_TAG_SHA/)
  assert.match(preconditionRun, /INPUT_EXPECTED_TAG_COMMIT/)
  assert.match(preconditionRun, /INPUT_EXPECTED_SUMS/)
  assert.match(jobText('guard'), /publish\|replace\)/, 'replace needs the same legal clearance gate as publish')
  assert.match(String(jobs.approve.if), /mode == 'replace'/, 'approval gates replace builds')
  assert.match(String(jobs.publish.if), /mode == 'replace'/, 'the writer runs for replace')
  const refuse = stepNamed('Refuse an existing release')
  assert.match(String(refuse.if), /inputs\.mode == 'publish'/, 'normal publish still refuses an existing release')
  assert.doesNotMatch(String(refuse.if), /replace/)
  const steps = publishSteps()
  const indexOf = (name: string) => steps.findIndex((s: any) => s.name === name)
  assert.ok(indexOf('Retire the published release to a draft') > indexOf('Refuse an existing release'))
  assert.ok(indexOf('Move the exact tag to the built commit') > indexOf('Retire the published release to a draft'))
  assert.ok(indexOf('Stage the replacement assets in the retired draft') > indexOf('Move the exact tag to the built commit'))
  assert.ok(indexOf('Verify the remote asset set and digests') > indexOf('Stage the replacement assets in the retired draft'))
  const retireRun = String(steps[indexOf('Retire the published release to a draft')].run)
  assert.match(retireRun, /--method PATCH/)
  assert.match(retireRun, /draft=true/)
  const moveRun = String(steps[indexOf('Move the exact tag to the built commit')].run)
  assert.match(moveRun, /INPUT_EXPECTED_TAG_COMMIT/, 'the tag moves only from the approved old commit')
  assert.match(moveRun, /force=true/)
  const stageRun = String(steps[indexOf('Stage the replacement assets in the retired draft')].run)
  assert.ok(stageRun.indexOf('--method DELETE') < stageRun.indexOf('--data-binary'), 'old assets leave before new ones upload')
  assert.ok(stageRun.includes('/releases/assets/${asset_id}'), 'individual asset deletion uses the documented releases/assets/<id> route')
  assert.ok(!stageRun.includes('releases/${INPUT_REPLACE_ID}/assets/${asset_id}'), 'the invalid release-scoped delete route is gone')
})

test('a release is never overwritten', () => {
  const refuse = stepNamed('Refuse an existing release')
  assert.match(String(refuse.run), /already exists; this pipeline never overwrites or merges assets/)
  assert.match(String(refuse.run), /export GH_REPO="\$\{GITHUB_REPOSITORY\}"/, 'gh needs an explicit repository')
})

test('the draft is published only after the remote asset set and digests verify', () => {
  const steps = publishSteps()
  const verifyIndex = steps.findIndex((s) => s.name === 'Verify the remote asset set and digests')
  const publishIndex = steps.findIndex((s) => s.name === 'Publish the verified draft')
  assert.ok(verifyIndex >= 0 && publishIndex > verifyIndex, 'remote verification must precede publishing')
  const verifyRun = String(steps[verifyIndex].run)
  assert.match(verifyRun, /release-remote-verify\.mjs/)
  assert.match(verifyRun, /--remote-assets remote-assets\.json/)
  assert.doesNotMatch(verifyRun, /awk/, 'the checksum file must never be looked up inside itself')
  assert.match(String(steps[publishIndex].run), /-F draft=false/)
  assert.match(String(steps[publishIndex].run), /releases\/\$\{RELEASE_ID\}/)
})

test('the first release can be marked a pre-release', () => {
  assert.equal(inputs.prerelease?.type, 'boolean')
  assert.equal(inputs.prerelease?.default, true, 'the first published release defaults to a pre-release')
  const release = stepNamed('Publish the built bytes as a draft')
  assert.match(String(release.run), /if \[ "\$\{PRERELEASE\}" = "true" \]; then/)
  assert.match(String(release.run), /args\+=\(--prerelease\)/)
  assert.equal(release.env?.PRERELEASE, '${{ inputs.prerelease }}', 'the flag is a step env, not a job-wide default')
  assert.equal(jobs.publish?.env?.PRERELEASE, undefined)
})

test('validate mode builds and then stops, writing nothing', () => {
  assert.match(String(jobs.publish.if), /needs\.guard\.outputs\.mode == 'publish'/, 'the writer job itself is publish-only')
  assert.match(String(jobs.approve.if), /needs\.guard\.outputs\.mode == 'publish'/, 'approval is publish-only')
  // Every remote-writing command lives in the publish job, which validate mode never runs.
  const writers: string[] = []
  for (const [jobName, job] of Object.entries<any>(jobs)) {
    for (const step of job?.steps ?? []) {
      const run = String(step?.run ?? '')
      if (run.includes('gh release create') || run.includes('gh release edit') || run.includes('--method POST')) {
        writers.push(`${jobName}:${step.name}`)
      }
    }
  }
  assert.ok(writers.length > 0 && writers.every((w) => w.startsWith('publish:')), `only the publish job may write: ${writers.join(', ')}`)
  const evidence = stepNamed('Write release evidence')
  assert.match(String(evidence.run), /signed: no/)
})

test('the required evidence still runs in both modes', () => {
  const build = jobText('build-windows')
  for (const required of [
    'node scripts/check-repository-layout.mjs',
    'node scripts/check-upstream-sync.mjs --verify-git',
    'yarn test:community',
    'yarn test:community-release-artifacts',
    'yarn test:release-tooling',
    'yarn sbom',
    'yarn build:win:community:release',
    'scripts/assemble-community-zip.ts',
    'cp LICENSE THIRD_PARTY_NOTICES.md release-community/'
  ]) {
    assert.ok(build.includes(required), `${required} must still run`)
  }
  assert.ok(jobText('publish').includes('node scripts/release-candidate-stage.mjs'), 'the writer assembles the stage from this run\'s artifacts')
  assert.ok(jobText('publish').includes('node scripts/render-release-notes.mjs'), 'the writer renders the release body')
  const evidence = stepNamed('Write release evidence')
  assert.match(String(evidence.run), /yarn\.lock sha256:/)
  assert.match(String(evidence.run), /signed: no/)
})

test('native runners are asserted by architecture before building', () => {
  assert.equal(jobs['build-macos-arm64']['runs-on'], 'macos-15')
  assert.equal(jobs['build-macos-x64']['runs-on'], 'macos-15-intel')
  assert.equal(jobs['build-linux-x64']['runs-on'], 'ubuntu-latest')
  assert.match(jobText('build-macos-arm64'), /uname -m.*arm64/)
  assert.match(jobText('build-macos-x64'), /uname -m.*x86_64/)
  assert.match(jobText('build-linux-x64'), /uname -m.*x86_64/)
  for (const [job, platform] of [
    ['build-windows', 'windows'],
    ['build-linux-x64', 'linux']
  ] as const) {
    assert.match(jobText(job), new RegExp(`--platform-assets ${platform}`), `${job} must stage exactly its policy assets`)
  }
})

test('no signing identity, upstream identity or secret is introduced', () => {
  assert.doesNotMatch(text, /secrets\./)
  assert.doesNotMatch(text, /CSC_LINK|SIGNPATH|api-token/)
  assert.doesNotMatch(text, /xpf0000|phpstudy|FlyEnv-Setup|one-env\.com/)
  assert.match(text, /GH_TOKEN: \$\{\{ github\.token \}\}/, 'the job token is the only credential')
})

test('the two pinned toolchain claims are unchanged', () => {
  assert.equal(doc.env?.EXPECTED_ELECTRON, '45.7.0')
  assert.equal(doc.env?.NODE_VERSION, '24')
  assert.equal(doc.env?.GO_VERSION, '1.27.4')
  assert.match(jobText('build-windows'), /git diff --exit-code -- yarn\.lock/)
})

// The publication run failed here: the documented --list-assets form was parsed pairwise, so the
// flag ate --version and the policy exited 1 after the tag had already been created.
test('the policy CLI accepts the documented --list-assets form', () => {
  const result = spawnSync(
    process.execPath,
    ['scripts/release-format-policy.mjs', '--list-assets', '--version', '4.21.2'],
    { encoding: 'utf8' }
  )
  assert.equal(result.status, 0, result.stderr)
  const names = result.stdout.split('\n').filter(Boolean)
  assert.ok(names.includes('EnvHarbor-Community-Setup-4.21.2.exe'), 'the installer is published')
  assert.ok(names.includes('SHA256SUMS.txt'), 'the checksum list is published')
  assert.ok(names.includes('EnvHarbor-Community-4.21.2-win64-portable.zip'), 'the qualified extractable ZIP is published')
  assert.ok(names.includes('EnvHarbor-Community-4.21.2-mac-arm64.dmg'), 'the macOS arm64 installer is published')
  assert.ok(names.includes('EnvHarbor-Community-4.21.2-linux-x64.deb'), 'the Linux package is published')
  assert.ok(!names.some((name) => name.includes('Portable') && name.endsWith('.exe')), 'the held portable stays out')
  assert.ok(!names.some((name) => name.endsWith('.AppImage')), 'the held AppImage stays out')
  assert.ok(!names.includes('LICENSE'), 'evidence records are not attachments')
})

test('the policy CLI still takes a value for --check-stage', () => {
  const result = spawnSync(
    process.execPath,
    ['scripts/release-format-policy.mjs', '--check-stage', 'does-not-exist', '--version', '4.21.2'],
    { encoding: 'utf8' }
  )
  assert.equal(result.status, 1)
  assert.doesNotMatch(result.stderr, /--version must be X\.Y\.Z/, 'the version was parsed alongside a valued flag')
})

test('the policy CLI lists exactly one platform\'s publishable assets', () => {
  const list = (platform: string) =>
    spawnSync(process.execPath, ['scripts/release-format-policy.mjs', '--platform-assets', platform, '--version', '4.21.2'], {
      encoding: 'utf8'
    }).stdout.split('\n').filter(Boolean)
  assert.deepEqual(list('linux'), [
    'EnvHarbor-Community-4.21.2-linux-x64.deb',
    'EnvHarbor-Community-4.21.2-linux-x64.rpm'
  ])
  const windows = list('windows')
  assert.ok(windows.includes('EnvHarbor-Community-4.21.2-win64-portable.zip'))
  assert.ok(windows.includes('EnvHarbor-Community-libvips-8.18.7-source.tar.gz'))
  assert.ok(!windows.some((name) => name.includes('Portable') && name.endsWith('.exe')))
  assert.ok(!list('macos-arm64').some((name) => name.includes('x64')))
})
