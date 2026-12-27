// Every email goes through a stand-in for Brevo, so what would be sent can be checked without sending it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import request from 'supertest'
import { createWorld, quiet } from '../audit/api/world.mjs'
import { completeFields } from '../test/complete-profile.js'

test('emails: who gets what, once, and retried when the mail service fails', { timeout: 120000 }, async t => {
  quiet()
  const world = await createWorld()
  t.after(() => world.stop())
  const { app, M, User, users, token } = world
  const { tickJobs } = await import('../src/care/jobs.js')
  const settings = { BREVO_API_KEY: 'test-only', BREVO_SENDER_EMAIL: 'no-reply@example.test', NOTIFICATION_EMAIL: 'team@example.test' }
  Object.assign(process.env, settings)
  t.after(() => Object.keys(settings).forEach(key => delete process.env[key]))
  const sent = []
  let provider = 'ok'
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    assert.equal(new URL(input).hostname, 'api.brevo.com', 'the test must not reach any other service')
    assert.ok(options.signal, 'every call to the mail service has a time limit')
    if (provider === 'timeout') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    if (provider !== 'ok') return new Response('{}', { status: provider })
    const body = JSON.parse(options.body)
    sent.push({ to: body.to[0].email, subject: body.subject, text: body.textContent })
    return new Response('{}', { status: 201 })
  })
  const drain = async () => { await M.Job.deleteMany({ type: { $nin: ['email'] } }); await tickJobs() }
  const settle = () => new Promise(resolve => setTimeout(resolve, 200))
  await M.Job.deleteMany({})

  await t.test('the contact form tells the team', async () => {
    const reply = await request(app).post('/api/inquiries').send({ name: 'Asha', email: 'asha@example.test', topic: 'General questions', message: 'Is there a class on Sunday?' })
    assert.equal(reply.status, 201, JSON.stringify(reply.body))
    await settle()
    assert.deepEqual(sent.map(m => m.to), ['team@example.test'])
  })

  const applicant = users.pendingExpert
  const profile = () => M.Expert.findOne({ user: applicant.id })
  await M.Expert.deleteOne({ user: applicant.id })
  await M.Expert.create({ ...completeFields(applicant.id, { serviceTypes: ['nutrition'] }), verification: { status: 'pending', documents: [] } })
  const verdict = async (status, reason) => request(app).patch(`/api/admin/experts/${(await profile()).id}/verification`)
    .set('Authorization', 'Bearer ' + token(users.admin)).send({ status, reason, reviewAttested: true })

  await t.test('an expert hears the verdict, rejection and approval alike, exactly once', async () => {
    for (const [status, reason, words] of [['rejected', 'The registration number does not match.', /registration number/], ['approved', '', /verified/]]) {
      sent.length = 0
      const reply = await verdict(status, reason)
      assert.equal(reply.status, 200, JSON.stringify(reply.body))
      await drain()
      await drain()
      const mine = sent.filter(m => m.to === applicant.email)
      assert.equal(mine.length, 1, `${status}: ${mine.length} emails`)
      assert.match(mine[0].text, words)
    }
  })

  await t.test('when the mail service times out, limits or fails, the email is kept and retried later', async () => {
    for (const failure of ['timeout', 429, 500, 400]) {
      await M.Job.deleteMany({})
      await M.Job.create({ key: 'email:test-' + failure, type: 'email', payload: { notification: (await M.Notification.create({ user: users.mother.id, type: 'booking.test', title: 'Test', body: 'Hello' })).id }, dueAt: new Date() })
      provider = failure
      sent.length = 0
      const before = Date.now()
      await tickJobs()
      const job = await M.Job.findOne({ key: 'email:test-' + failure })
      assert.ok(!job.doneAt, `${failure}: not marked as sent`)
      assert.equal(job.attempts, 1)
      assert.ok(+job.dueAt >= before + 30000, `${failure}: waits before the next try`)
      assert.ok(job.lastError, `${failure}: the reason is recorded`)
      provider = 'ok'
      await M.Job.updateOne({ _id: job.id }, { $set: { dueAt: new Date() } })
      await tickJobs()
      assert.ok((await M.Job.findById(job.id)).doneAt, `${failure}: sent on the next try`)
      assert.equal(sent.length, 1)
    }
  })

  await t.test('after ten failures an email is left alone, with its error on record', async () => {
    await M.Job.deleteMany({})
    await M.Job.create({ key: 'email:stuck', type: 'email', payload: { notification: (await M.Notification.findOne({ user: users.mother.id })).id }, dueAt: new Date(), attempts: 10, lastError: 'Brevo email delivery failed (500)' })
    sent.length = 0
    await tickJobs()
    assert.equal(sent.length, 0)
    assert.equal((await M.Job.findOne({ key: 'email:stuck' })).attempts, 10)
  })

  await t.test('a session reminder reaches the mother and the expert', async () => {
    await M.Job.deleteMany({})
    await M.Job.create({ key: 'reminder:test', type: 'reminder', payload: { bookingId: world.ids.booking }, dueAt: new Date() })
    sent.length = 0
    await tickJobs() // creates the reminder notices
    await M.Job.deleteMany({ type: { $nin: ['email'] } })
    await tickJobs() // sends their emails
    const to = sent.filter(m => /starts soon/.test(m.subject)).map(m => m.to).sort()
    assert.deepEqual(to, [users.mother.email, users.expert.email].sort())
  })

  await t.test('a deleted account gets no email', async () => {
    await M.Job.deleteMany({})
    await User.updateOne({ _id: users.otherMother.id }, { $set: { status: 'deleted' } })
    const note = await M.Notification.create({ user: users.otherMother.id, type: 'booking.test', title: 'Test', body: 'Hello' })
    await M.Job.create({ key: 'email:gone', type: 'email', payload: { notification: note.id }, dueAt: new Date() })
    sent.length = 0
    await tickJobs()
    assert.equal(sent.filter(m => m.to === users.otherMother.email).length, 0)
  })
})
