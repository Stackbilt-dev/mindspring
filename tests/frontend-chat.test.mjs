import { describe, expect, it } from 'vitest'
import { openChat, source } from './open-app.mjs'

const sources = [{ id: 'c1', title: 'Garden plans', score: 0.8 }]
const ok = (answer) => ({ status: 200, body: { answer, sources } })

describe('search page', () => {
  const found = (incomplete, results) => ({ status: 200, body: { results, incomplete } })
  const garden = { id: 'c1', title: 'Garden plans', text: 'Tomatoes', score: 0.8 }

  it('replaces earlier results with the error when a search fails', async () => {
    const page = openChat([found(false, [garden]), { status: 502, body: { error: 'Search <failed>.' } }])
    await page.search('garden')
    expect(page.results()).toContain('Garden plans')
    await page.search('boats')
    expect(page.results()).not.toContain('Garden plans')
    expect(page.results()).toContain('Search &lt;failed&gt;.')
    expect(page.results()).not.toContain('No conversations matched')
  })

  it('ignores a slow reply to an earlier search', async () => {
    let fail
    const slow = new Promise((resolve) => { fail = () => resolve({ status: 502, body: { error: 'Old failure' } }) })
    const page = openChat([slow, found(false, [garden])])
    await page.search('boats')
    await page.search('garden')
    fail()
    await new Promise((resolve) => setImmediate(resolve))
    expect(page.results()).toContain('Garden plans')
    expect(page.results()).not.toContain('Old failure')
  })

  it('says when results may be missing', async () => {
    const page = openChat([found(true, [garden]), found(true, []), found(false, [])])
    await page.search('garden')
    expect(page.results()).toContain('may be missing')
    await page.search('boats')
    expect(page.results()).toContain('may be missing')
    expect(page.results()).not.toContain('No conversations matched')
    await page.search('trains')
    expect(page.results()).toContain('No conversations matched')
  })
})

describe('importing stored files again', () => {
  const files = { pending: 3, imported: 4, partial: 1, no_conversations: 1, failed: 1 }
  const shown = (body, status = 200) => openChat([], '', { status, body }).reindex()

  it('says on the search page how far it is, and that search is not complete', async () => {
    const running = await shown({ phase: 'files', files, problem: 'No <b>allowance</b> left.' })
    expect(running).toContain('7 of 10 done')
    expect(running).toContain('Search does not cover everything yet')
    expect(running).toContain('Problem: No &lt;b&gt;allowance&lt;/b&gt; left.')
    expect(await shown({ phase: 'records', files, problem: null })).toContain('Search does not cover everything yet')
  })

  it('names failed files when finished, and says nothing when all is well', async () => {
    expect(await shown({ phase: 'finished', files, problem: null })).toContain('1 of your earlier files or conversations could not')
    expect(await shown({ phase: 'finished', files: { ...files, failed: 0 }, problem: null })).toBe('')
    expect(await shown({ phase: 'not_started', files: { ...files, failed: 0 }, problem: null })).toBe('')
  })

  it('says when earlier conversations still have to be imported', async () => {
    expect(await shown({ phase: 'not_started', files, problem: 'Start <it>.' })).toContain('Start &lt;it&gt;.')
  })

  it('says when it could not find out', async () => {
    expect(await shown({ error: 'Database <down>' }, 500)).toContain('Database &lt;down&gt;')
  })
})

describe('upload page', () => {
  const accepted = { status: 200, body: { status: 'processing', uploadId: 'u1' } }

  it('shows how many conversations were indexed and what was left out', async () => {
    const skipped = { conversations: { unchanged: 3 }, messages: { other_branch: 2, '<b>': 1 }, examples: [] }
    const page = openChat([
      accepted,
      { status: 200, body: { status: 'completed', totalConversations: 5, indexedConversations: 2, skipped } },
    ])
    await page.upload()
    expect(page.html()).toContain('Indexed 2 of 5 conversations')
    expect(page.html()).toContain('3 already stored and unchanged')
    expect(page.html()).toContain('2 on a branch you did not keep')
    expect(page.html()).not.toContain('<b>')
  })

  it('escapes the reason an import failed', async () => {
    const page = openChat([accepted, { status: 200, body: { status: 'failed', errorMessage: 'Bad <img src=x>' } }])
    await page.upload()
    expect(page.html()).toContain('Bad &lt;img src=x&gt;')
  })
})

describe('conversation page', () => {
  it('shows tool output as its own message', () => {
    const page = openChat([])
    const message = (role, position, text) => ({ role, position, text })
    page.open({ title: 'T', messages: [message('assistant', 0, 'print(1)'), message('tool', 1, '1\nTool: hammer')] })
    expect(page.html().match(/message-role">\w+/g)).toEqual(['message-role">assistant', 'message-role">tool'])
  })
})

describe('links to messages', () => {
  const messages = [0, 1, 2].map((position) => ({ position, role: 'user', text: `<b>${position}` }))
  const reply = (id) => ({ status: 200, body: { id, title: id, messages } })
  const none = { status: 200, body: { results: [] } }

  it('opens a shared link at its message', async () => {
    const page = openChat([reply('a/b'), none], '#/conversation/a%2Fb/2')
    await new Promise((resolve) => setImmediate(resolve))
    expect(page.urls[0]).toMatch(/\/api\/conversations\/a%2Fb$/)
    expect(page.scrolled).toEqual(['message-2'])
    expect(page.html()).toMatch(/id="message-2" class="message-block user linked"/)
    expect(page.html()).toContain('&lt;b&gt;2')
  })

  it('links results and chat sources to the message, and shows keyword matches without a percentage', async () => {
    const hit = { id: 'a"b', title: 'T', text: 'x', score: null, position: 4 }
    const page = openChat([{ status: 200, body: { results: [hit] } }, { status: 200, body: { answer: 'A', sources: [hit] } }])
    await page.search('x')
    expect(page.results()).toContain('data-link="#/conversation/a%22b/4"')
    expect(page.results()).toContain('keyword')
    expect(page.results()).not.toMatch(/NaN|null|0%/)
    page.go('chat')
    await page.ask('x')
    expect(page.html()).toContain('href="#/conversation/a%22b/4"')
  })

  it('goes back to search, and can open the same link again', async () => {
    const page = openChat([reply('c1'), none, reply('c1'), none])
    await page.follow('#/conversation/c1/1')
    expect(page.html()).toContain('message-1')
    page.go('search')
    expect(page.location.hash).toBe('')
    await page.follow('#/conversation/c1/1')
    expect(page.html()).toContain('message-1')
    await page.follow('')
    expect(page.html()).toContain('search-input')
  })

  it('opens a result card, and tries again on a second click after a failure', async () => {
    const found = { status: 200, body: { results: [{ id: 'c1', title: 'T', text: 'x', score: 0.5, position: 2 }] } }
    const page = openChat([found, { status: 502, body: { error: 'Down' } }, reply('c1'), none])
    await page.search('x')
    await page.clickCard()
    expect(page.html()).not.toContain('message-2')
    await page.clickCard()
    expect(page.html()).toContain('message-2')
    expect(page.scrolled).toEqual(['message-2'])
  })

  it('returns to the chat after opening one of its sources', async () => {
    const page = openChat([reply('c1'), none])
    await page.clickSource('#/conversation/c1/1')
    expect(page.html()).toContain('message-1')
    await page.follow('')
    expect(page.html()).toContain('chat-input')
  })

  it('leaves Ctrl-click on a source to the browser', async () => {
    const page = openChat([])
    await page.clickSource('#/conversation/c1/1', { ctrlKey: true })
    expect(page.urls).toEqual([])
  })

  it('forgets a failed link when the user goes elsewhere', async () => {
    const page = openChat([{ status: 404, body: { error: 'Gone' } }], '#/conversation/c1/1')
    await new Promise((resolve) => setImmediate(resolve))
    page.go('upload')
    expect(page.location.hash).toBe('')
  })

  it('keeps a shared link that failed, until an API key is saved', async () => {
    let status = 401
    const page = openChat((url) => (url.endsWith('/c1') ? { ...reply('c1'), status } : none), '#/conversation/c1/1')
    await new Promise((resolve) => setImmediate(resolve))
    page.go('settings')
    expect(page.html()).not.toContain('message-1')
    status = 200
    await page.saveKey('new')
    expect(page.html()).toContain('message-1')
  })

  it('opens search with "/", but not while the user types', () => {
    const page = openChat([])
    page.press('/', 'TEXTAREA')
    page.press('/', 'INPUT')
    expect(page.html()).toContain('chat-input')
    page.press('/', 'BODY')
    expect(page.html()).toContain('search-input')
  })

  it('leaves another page alone when a reply arrives after the user moved on', async () => {
    for (const [start, status] of [['search', 200], ['search', 500], ['ask', 200], ['ask', 500]]) {
      let arrive
      const page = openChat([new Promise((resolve) => { arrive = () => resolve({ status, body: status === 200 ? { results: [], answer: 'The answer', sources: [] } : { error: 'Failed' } }) })])
      await page[start]('garden')
      for (const other of ['settings', start === 'ask' ? 'search' : 'chat']) page.go(other)
      const main = page.element('app-main')
      main.innerHTML += '<!-- what the user typed -->'
      arrive()
      await new Promise((resolve) => setImmediate(resolve))
      expect(main.innerHTML, `${start} ${status}`).toContain('what the user typed')
      if (start === 'ask') {
        page.go('chat')
        expect(page.html()).toContain(status === 200 ? 'The answer' : 'Failed')
      }
    }
  })

  it('does not open a slow conversation after the user moved on', async () => {
    let arrive
    const page = openChat([new Promise((resolve) => { arrive = () => resolve(reply('c1')) })])
    await page.follow('#/conversation/c1/1')
    page.go('upload')
    arrive()
    await new Promise((resolve) => setImmediate(resolve))
    expect(page.html()).not.toContain('message-1')
  })

  it('says when a link is not valid', async () => {
    const page = openChat([])
    await page.follow('#/conversation/%E0%A4%A/1')
    expect(page.urls).toEqual([])
    expect(page.messages()).toContain('This link is not valid')
  })

  it('does not open a slow conversation after the browser went back', async () => {
    let arrive
    const page = openChat([new Promise((resolve) => { arrive = () => resolve(reply('c1')) })])
    await page.follow('#/conversation/c1/1')
    await page.follow('')
    arrive()
    await new Promise((resolve) => setImmediate(resolve))
    expect(page.html()).not.toContain('message-1')
  })

  it('goes back to the first page after opening a similar conversation', async () => {
    const page = openChat([reply('c1'), none, reply('c2'), none])
    page.go('search')
    await page.follow('#/conversation/c1/1')
    await page.follow('#/conversation/c2/1')
    await page.back()
    expect(page.html()).toContain('search-input')
  })
})

describe('chat page', () => {
  it('renders an answer that has no reasoning block', async () => {
    const page = openChat([ok('Plant **tomatoes**.')])
    await page.ask('What did I plan?')
    expect(page.html()).toContain('Plant <strong>tomatoes</strong>.')
    expect(page.html()).not.toContain('chat-think"')
    expect(page.html()).toContain('Garden plans')
  })

  it('still collapses a reasoning block when the model sends one', async () => {
    const page = openChat([ok('<think>hmm</think>Tomatoes.')])
    await page.ask('What did I plan?')
    expect(page.html()).toContain('<details class="chat-think">')
    expect(page.html()).toContain('Tomatoes.')
  })

  it('shows the error and the search results when the model fails', async () => {
    const page = openChat([{ status: 502, body: { error: 'Model gone.', code: 'model_retired', sources } }])
    await page.ask('What did I plan?')
    expect(page.html()).toContain('Model gone.')
    expect(page.html()).toContain('Garden plans')
  })

  it('sends earlier answers as history, but not failed exchanges', async () => {
    const page = openChat([ok('Tomatoes.'), { status: 502, body: { error: 'Busy.', sources } }, ok('Yes.')])
    await page.ask('What did I plan?')
    await page.ask('Anything else?')
    await page.ask('Are you sure?')
    expect(page.requests[2].history).toEqual([
      { role: 'user', content: 'What did I plan?' },
      { role: 'assistant', content: 'Tomatoes.' },
    ])
  })

  it('says when conversations may be missing from the sources', async () => {
    const page = openChat([{ status: 200, body: { answer: 'A.', sources, incomplete: true } }, ok('B.')])
    await page.ask('One?')
    await page.ask('Two?')
    expect(page.html().match(/may be missing/g)).toHaveLength(1)
  })

  it('does not name a fixed model', () => {
    expect(openChat([]).html()).not.toMatch(/deepseek/i)
  })
})

describe('similar conversations', () => {
  it('says when the search failed or may be incomplete', async () => {
    const failed = await openChat([{ status: 502, body: { error: 'Search <failed>.' } }]).similar()
    expect(failed).toContain('Search &lt;failed&gt;.')
    const incomplete = await openChat([{ status: 200, body: { results: [], incomplete: true } }]).similar()
    expect(incomplete).toContain('may be missing')
    const some = await openChat([{ status: 200, body: { results: [{ id: 'c2', title: 'B', text: '', score: 0.5 }], incomplete: true } }]).similar()
    expect(some).toContain('may be missing')
  })
})
