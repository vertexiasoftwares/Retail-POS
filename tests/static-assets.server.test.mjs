import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, unlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createServer } from '../server-dist/server/server.mjs'

test('running POS serves new hashed assets after a frontend rebuild and never serves HTML as JavaScript', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'vertexia-static-assets-'))
  const staticPath = join(temp, 'dist')
  await mkdir(join(staticPath, 'assets'), { recursive: true })
  await writeFile(join(staticPath, 'index.html'), '<!doctype html><script src="/assets/app-old.js"></script>')
  await writeFile(join(staticPath, 'assets/app-old.js'), 'console.log("old")')
  const server = await createServer({ databasePath: join(temp, 'test.db'), staticPath, port: 0, host: '127.0.0.1', logger: false })
  await server.start()
  t.after(async () => {
    await server.stop()
    if (dirname(resolve(temp)) === resolve(tmpdir()) && basename(temp).startsWith('vertexia-static-assets-')) await rm(temp, { recursive: true, force: true })
  })
  assert.equal((await server.app.inject('/assets/app-old.js')).statusCode, 200)
  await unlink(join(staticPath, 'assets/app-old.js'))
  await writeFile(join(staticPath, 'assets/app-new.js'), 'console.log("new")')
  await writeFile(join(staticPath, 'assets/app-new.css'), '.dashboard { color: purple }')
  await writeFile(join(staticPath, 'index.html'), '<!doctype html><script src="/assets/app-new.js"></script>')
  const index = await server.app.inject('/')
  assert.equal(index.statusCode, 200)
  assert.match(index.body, /app-new\.js/)
  assert.equal(index.headers['cache-control'], 'no-store')
  const script = await server.app.inject('/assets/app-new.js')
  assert.equal(script.statusCode, 200)
  assert.match(script.headers['content-type'], /javascript/)
  assert.equal(script.body, 'console.log("new")')
  const styles = await server.app.inject('/assets/app-new.css')
  assert.equal(styles.statusCode, 200)
  assert.match(styles.headers['content-type'], /text\/css/)
  for (const asset of ['/assets/app-old.js', '/assets/missing.js?v=1', '/missing.css']) {
    const response = await server.app.inject(asset)
    assert.equal(response.statusCode, 404)
    assert.doesNotMatch(response.headers['content-type'], /text\/html/)
  }
  const spa = await server.app.inject('/dashboard')
  assert.equal(spa.statusCode, 200)
  assert.match(spa.body, /app-new\.js/)
  assert.equal(spa.headers['cache-control'], 'no-store')
  assert.equal((await server.app.inject('/api/nonexistent')).statusCode, 404)
})
