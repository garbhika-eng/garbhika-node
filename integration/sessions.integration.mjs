// Signing in on two devices, signing out, and what happens to a session when the account changes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import request from 'supertest'
import { createWorld, quiet } from '../audit/api/world.mjs'
import { createResetToken } from '../src/services/tokens.js'

test('sessions and account changes', { timeout: 120000 }, async t => {
  quiet()
  const world = await createWorld()
  t.after(() => world.stop())
  const { app, User, users } = world
  const password = 'Meadow-Lantern-42'
  const { mother } = users
  await User.updateOne({ _id: mother.id }, { $set: { passwordHash: await User.hashPassword(password) } })
  const device = async () => {
    const agent = request.agent(app)
    const reply = await agent.post('/api/auth/login').send({ email: mother.email, password })
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    return { agent, token: reply.body.token }
  }
  const me = token => request(app).get('/api/auth/me').set('Authorization', 'Bearer ' + token)

  await t.test('two devices can be signed in together, and sign-out ends both', async () => {
    const phone = await device(), laptop = await device()
    assert.equal((await me(phone.token)).status, 200)
    assert.equal((await me(laptop.token)).status, 200)
    assert.equal((await laptop.agent.post('/api/auth/refresh')).status, 200)
    assert.equal((await phone.agent.post('/api/auth/logout').set('Authorization', 'Bearer ' + phone.token)).status, 200)
    for (const d of [phone, laptop]) {
      assert.equal((await me(d.token)).status, 401)
      assert.equal((await d.agent.post('/api/auth/refresh')).status, 401)
    }
  })

  await t.test('a suspended or deleted account is refused at once, with the token it already had', async () => {
    for (const status of ['suspended', 'deleted']) {
      const phone = await device()
      await User.updateOne({ _id: mother.id }, { $set: { status } })
      assert.equal((await me(phone.token)).status, 401, status)
      assert.ok([401, 403].includes((await phone.agent.post('/api/auth/refresh')).status), status)
      const again = await request(app).post('/api/auth/login').send({ email: mother.email, password })
      assert.ok([401, 403].includes(again.status), `${status} sign-in answered ${again.status}`)
      await User.updateOne({ _id: mother.id }, { $set: { status: 'active' } })
    }
  })

  await t.test('taking a permission away from staff works on the session they already have', async () => {
    const staff = 'Bearer ' + world.token(users.staff)
    const inquiries = () => request(app).get('/api/admin/inquiries').set('Authorization', staff)
    assert.equal((await inquiries()).status, 403)
    await User.updateOne({ _id: users.staff.id }, { $set: { adminPermissions: ['inquiries.read'] } })
    assert.equal((await inquiries()).status, 200)
    await User.updateOne({ _id: users.staff.id }, { $set: { adminPermissions: [] } })
    assert.equal((await inquiries()).status, 403)
  })

  await t.test('a reset link that has run out is refused', async () => {
    const link = createResetToken()
    await User.updateOne({ _id: mother.id }, { $set: { resetTokenHash: link.hash, resetTokenExpires: new Date(Date.now() - 1000) } })
    const reply = await request(app).post('/api/auth/reset-password').send({ token: link.token, password: 'Orchard-Window-9157' })
    assert.equal(reply.status, 400)
    await device() // the old password still works
  })
})
