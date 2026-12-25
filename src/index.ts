import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { HTTPException } from 'hono/http-exception'
import type { Env, AppVariables, IngestionMessage } from './lib/types'
import { AiModelError } from './lib/ai-error'
import { SearchFailedError } from './lib/search-error'
import { requireAuth, requireMemoryAuth, requireNotebookAuth } from './lib/auth'
import { telemetryMiddleware } from './lib/telemetry'
import { limitMemoryCalls, rateLimit } from './lib/rate-limit'
import { validateBodySize, validateUpload, validateLimit, validateSearchParams } from './lib/validate'
import { upload } from './routes/upload'
import { search } from './routes/search'
import { conversations } from './routes/conversations'
import { admin } from './routes/admin'
import { stats } from './routes/stats'
import { auth } from './routes/auth'
import { telemetry } from './routes/telemetry'
import { chat } from './routes/chat'
import { memories } from './routes/memories'
import { notebooksV2 } from './routes/notebooks-v2'
import { notebooksV2Manage } from './routes/notebooks-v2-manage'
import { workspacesV2 } from './routes/workspaces-v2'
import { handleIngestion } from './queue'

const app = new Hono<{ Bindings: Env; Variables: AppVariables }>()

app.onError((err, c) => {
  console.error(err)
  // Log events drop an error's `cause`, so write it out.
  if (err instanceof SearchFailedError) console.error(`Search error: ${String(err.cause)}`)
  if (err instanceof SearchFailedError || err instanceof AiModelError) {
    return c.json({ error: err.message, code: err.code }, 502)
  }
  if (err instanceof HTTPException) return err.getResponse()
  return c.text('Internal Server Error', 500)
})

// --- Global middleware ---

app.use(
  '/api/*',
  cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'X-API-Key', 'X-File-Name'],
    exposeHeaders: ['X-Request-Id', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset', 'Retry-After'],
  })
)

app.use('/api/*', telemetryMiddleware())
// Body size limit: skip upload routes (they have their own 1GB limit via validateUpload)
app.use('/api/*', async (c, next) => {
  if (c.req.path.startsWith('/api/uploads')) return next()
  return validateBodySize()(c, next)
})

// --- Auth management: admin only ---
app.route('/api/auth', auth)

// --- Maintenance: admin only ---
app.use('/api/admin/*', requireAuth('admin'))
app.route('/api/admin', admin)

// --- Telemetry query: admin only ---
app.use('/api/telemetry', requireAuth('admin'))
app.use('/api/telemetry/*', requireAuth('admin'))
app.route('/api/telemetry', telemetry)

// --- Uploads: requires 'ingest' scope ---
app.use('/api/uploads', requireAuth('ingest'))
app.use('/api/uploads/*', requireAuth('ingest'))
app.use('/api/uploads', validateUpload())
app.use('/api/uploads/*', validateUpload())
// Status polling gets a generous limit; upload mutations are tighter
const statusLimit = rateLimit({ group: 'upload-status', maxRequests: 60 })
const uploadLimit = rateLimit({ group: 'upload', maxRequests: 20 })
app.use('/api/uploads/*', (c, next) => (c.req.path.endsWith('/status') ? statusLimit : uploadLimit)(c, next))
app.route('/api/uploads', upload)

// --- Search: requires 'read' scope ---
app.use('/api/search', requireAuth('read'))
app.use('/api/search/*', requireAuth('read'))
app.use('/api/search', validateSearchParams())
app.use('/api/search/*', validateSearchParams())
app.use('/api/search/*', rateLimit({ group: 'search', maxRequests: 60 }))
app.route('/api/search', search)

// --- Chat (RAG): requires 'read' scope ---
app.use('/api/chat', requireAuth('read'))
app.use('/api/chat/*', requireAuth('read'))
app.use('/api/chat/*', rateLimit({ group: 'chat', maxRequests: 20 }))
app.route('/api/chat', chat)

// --- Conversations: requires 'read' scope ---
app.use('/api/conversations', requireAuth('read'))
app.use('/api/conversations/*', requireAuth('read'))
app.use('/api/conversations', validateLimit())
app.use('/api/conversations/*', validateLimit())
app.use('/api/conversations/*', rateLimit({ group: 'conversations', maxRequests: 60 }))
app.route('/api/conversations', conversations)

// --- Memories: what agents save ---
app.use('/api/memories/*', requireMemoryAuth())
app.use('/api/memories/*', limitMemoryCalls())
app.route('/api/memories', memories)

// --- Notebook v2: workspace-scoped source intelligence ---
app.use('/api/v2/workspaces/*', requireNotebookAuth())
app.use('/api/v2/workspaces/*', rateLimit({ group: 'notebooks', maxRequests: 30 }))
app.route('/api/v2/workspaces/:workspaceId', workspacesV2)
app.route('/api/v2/workspaces/:workspaceId/notebooks', notebooksV2)
app.route('/api/v2/workspaces/:workspaceId/notebooks', notebooksV2Manage)

// --- Stats: requires 'read' scope ---
app.use('/api/stats', requireAuth('read'))
app.use('/api/health', requireAuth('read'))
app.use('/api/reindex', requireAuth('read'))
app.route('/api', stats)

// --- Public root ---
app.get('/', (c) => {
  return c.json({
    name: 'MindSpring',
    version: '0.4.0',
    description: 'Search engine for AI conversation exports',
    auth: 'API key required — pass via Authorization: Bearer <key> or X-API-Key header',
    docs: 'https://github.com/Stackbilt-dev/mindspring',
    endpoints: {
      'POST /api/uploads/simple': 'Upload a conversation file (<5MB)',
      'POST /api/uploads': 'Initiate multipart upload for large files',
      'GET /api/uploads/:id/status': 'Check ingestion progress',
      'GET /api/search?q=': 'Search by meaning and by keyword',
      'POST /api/chat': 'RAG chat — ask questions about your conversation history',
      'GET /api/conversations': 'Browse all conversations',
      'GET /api/conversations/:id': 'Fetch a single conversation',
      'GET /api/conversations/:id/similar': 'Find similar conversations',
      'DELETE /api/conversations/:id': 'Delete a conversation for good (admin)',
      'DELETE /api/uploads/:id': 'Delete an upload and its conversations (admin)',
      'POST /api/memories': 'Save a memory (memory)',
      'GET /api/memories': 'List memories, newest first',
      'GET /api/memories/:ref': 'Fetch a memory',
      'DELETE /api/memories/:ref': 'Delete a memory for good (admin)',
      'POST /api/memories/:ref/restore': 'Bring back a replaced or deleted memory (admin)',
      'POST /api/memories/undo': 'Undo what some API keys did to memories (admin)',
      'GET /api/stats': 'Collection statistics',
      'GET /api/health': 'Service health check',
      'GET /api/reindex': 'Progress of importing stored uploads again',
      'POST /api/auth/keys': 'Create API key (admin)',
      'GET /api/auth/keys': 'List API keys (admin)',
      'DELETE /api/auth/keys/:name': 'Revoke API key (admin)',
      'GET /api/telemetry': 'Query flow logs (admin)',
      'POST /api/admin/notebook-vectors/rewrite': 'Make older notebook chunks searchable (admin)',
      'POST /api/admin/reindex': 'Import every stored upload again (admin)',
      'GET /api/admin/reindex': 'Progress, and which files are incomplete (admin)',
      'POST /api/admin/delete-everything': 'Delete every conversation and upload (admin)',
      'GET /api/admin/deletions': 'What is left to delete (admin)',
      'POST /api/admin/deletions/forget': 'Let deleted conversations be imported again (admin)',
      'POST /api/admin/reindex/cleanup': 'Delete conversation vectors from before v0.5 (admin)',
    },
  })
})

export default {
  fetch: app.fetch,

  async queue(
    batch: MessageBatch<IngestionMessage>,
    env: Env
  ): Promise<void> {
    await handleIngestion(batch, env)
  },
}
