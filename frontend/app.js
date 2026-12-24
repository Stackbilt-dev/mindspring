/* MindSpring — Frontend Application */

(() => {
  'use strict';

  // ── Config ──────────────────────────────────

  const API_BASE = localStorage.getItem('ms_api_url') || '';
  const STORE_KEY = 'ms_api_key';

  function getApiKey() { return localStorage.getItem(STORE_KEY) || ''; }
  function setApiKey(key) { localStorage.setItem(STORE_KEY, key); }

  async function api(path, opts = {}) {
    const key = getApiKey();
    if (!key && !path.startsWith('/')) throw new Error('API key not configured');

    const url = API_BASE + path;
    const headers = { ...opts.headers };
    if (key) headers['Authorization'] = `Bearer ${key}`;

    const res = await fetch(url, { ...opts, headers });
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
    return data;
  }

  // ── Icons (inline SVGs) ─────────────────────

  const icons = {
    search: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>`,
    upload: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`,
    settings: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="3"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/></svg>`,
    back: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m15 18-6-6 6-6"/></svg>`,
    file: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><polyline points="14 2 14 8 20 8"/></svg>`,
    cloud: `<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>`,
    logo: `<svg width="28" height="28" viewBox="0 0 32 32" fill="none"><circle cx="16" cy="16" r="14" stroke="#CE9D73" stroke-width="1.5"/><circle cx="16" cy="16" r="6" fill="#A86CFB" opacity="0.8"/><circle cx="16" cy="16" r="2" fill="#E8E0D6"/><line x1="16" y1="2" x2="16" y2="10" stroke="#26C6DA" stroke-width="1" opacity="0.5"/><line x1="16" y1="22" x2="16" y2="30" stroke="#26C6DA" stroke-width="1" opacity="0.5"/><line x1="2" y1="16" x2="10" y2="16" stroke="#26C6DA" stroke-width="1" opacity="0.5"/><line x1="22" y1="16" x2="30" y2="16" stroke="#26C6DA" stroke-width="1" opacity="0.5"/></svg>`,
    empty: `<svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/><path d="M11 8v6M8 11h6" opacity="0.4"/></svg>`,
  };

  // ── State ───────────────────────────────────

  let currentPage = 'search';
  let searchResults = [];
  let currentConversation = null;
  const INCOMPLETE_HINT = '<p class="hint">Some matching conversations may be missing. Try a more specific search.</p>';
  /** The files of the last upload, each with its progress. */
  let uploads = [];
  let uploading = false;
  let importing = []; // Uploads whose progress is asked for, the next one first
  let chatHistory = [];
  let chatLoading = false;

  // ── Router ──────────────────────────────────

  const LINK = /^#\/conversation\/([^/]+)(?:\/(\d+))?$/;

  let latestOpen = 0;
  let backTo = 'search'; // The page a conversation was opened from

  function navigate(page, data) {
    // A link that failed for lack of an API key is kept while the user adds the key.
    const keepLink = page === 'detail' || (page === 'settings' && currentPage !== 'detail');
    if (page === 'detail' && currentPage !== 'detail') backTo = currentPage;
    currentPage = page;
    latestOpen++; // A conversation still loading must not replace this page
    if (!keepLink && LINK.test(location.hash)) history.replaceState(null, '', location.pathname + location.search);
    if (data) {
      if (page === 'detail') currentConversation = data;
    }
    render();
  }

  /** Open the conversation a link points to: #/conversation/<id>/<message position> */
  function openLink() {
    const link = LINK.exec(location.hash);
    if (!link) {
      latestOpen++; // Back also cancels a conversation that is still loading
      if (currentPage === 'detail') navigate(backTo); // The browser's Back button
      return;
    }
    let id;
    try { id = decodeURIComponent(link[1]); } catch { toast('This link is not valid', 'error'); return; }
    openConversation(id, link[2] === undefined ? null : Number(link[2]));
  }

  /** Opens a link also when it is already the current one, for example after an error. */
  function follow(link) {
    if (location.hash === link) openLink();
    else location.hash = link;
  }

  function linkTo(id, position) {
    return `#/conversation/${encodeURIComponent(id)}${Number.isInteger(position) ? `/${position}` : ''}`;
  }

  function renderBadge(source) {
    const name = escapeHTML(source || 'gpt');
    return `<span class="meta-badge ${name}">${name}</span>`;
  }

  function renderScore(score) {
    return Number.isFinite(score) ? `${Math.round(score * 100)}%` : 'keyword';
  }

  // ── Rendering ───────────────────────────────

  let lastRenderedPage = null;

  /** Shows what changed on a page, unless another one is open: rendering that would lose what the user typed there. */
  function refresh(page) {
    if (currentPage === page) render();
  }

  function render() {
    const main = document.getElementById('app-main');
    const navBtns = document.querySelectorAll('.nav-btn');
    navBtns.forEach(btn => {
      btn.classList.toggle('active', btn.dataset.page === currentPage);
    });

    // For search: update results without destroying the input
    if (currentPage === 'search' && lastRenderedPage === 'search') {
      const container = document.getElementById('search-results');
      if (container) {
        container.innerHTML = renderSearchResults();
        bindResultCardClicks();
        lastRenderedPage = currentPage;
        return;
      }
    }

    lastRenderedPage = currentPage;
    switch (currentPage) {
      case 'search': main.innerHTML = renderSearchPage(); bindSearchEvents(); break;
      case 'chat': main.innerHTML = renderChatPage(); bindChatEvents(); break;
      case 'upload': main.innerHTML = renderUploadPage(); bindUploadEvents(); break;
      case 'settings': main.innerHTML = renderSettingsPage(); bindSettingsEvents(); break;
      case 'detail': main.innerHTML = renderDetailPage(); bindDetailEvents(); break;
    }
  }

  // ── Search Page ─────────────────────────────

  function renderSearchResults() {
    if (searchResults._error) {
      return `<div class="empty-state"><p>Search did not run.</p><p class="hint">${escapeHTML(searchResults._error)}</p></div>`;
    }
    const incomplete = searchResults._incomplete ? INCOMPLETE_HINT : '';
    if (searchResults.length > 0) {
      return `<div class="search-meta">
           <span class="search-count"><strong>${searchResults.length}</strong> conversations found</span>
         </div>${incomplete}
         <div class="results-list">${searchResults.map(renderResultCard).join('')}</div>`;
    }
    if (incomplete) return `<div class="empty-state">${incomplete}</div>`;
    if (searchResults._searched) {
      return `<div class="empty-state"><p>No conversations matched your query.</p><p class="hint">Try different keywords or lower the similarity threshold.</p></div>`;
    }
    return `<div class="empty-state">${icons.empty}<p>Search your conversation history</p><p class="hint">Upload a ChatGPT or Claude export to get started</p></div>`;
  }

  function renderSearchPage() {
    return `
      <div class="search-hero">
        <h1>Navigate your <span class="accent">mind</span></h1>
        <p>Search your AI conversation history by meaning or by exact words</p>
        <div class="search-container">
          <input type="text" class="search-input" id="search-input"
                 placeholder="What were we talking about..."
                 value="${escapeAttr(searchResults._query || '')}" />
          <span class="search-icon">${icons.search}</span>
        </div>
      </div>
      <div id="reindex-status"></div>
      <div id="search-results">${renderSearchResults()}</div>`;
  }

  function renderReindex({ phase, files, problem }) {
    const total = Object.values(files).reduce((sum, count) => sum + count, 0);
    let text;
    if (phase === 'listing' || phase === 'files') {
      text = `Importing your earlier files again: ${total - files.pending} of ${total} done.`;
    } else if (phase === 'records') {
      text = 'Copying earlier conversations whose file is gone.';
    } else if (phase === 'not_started' && problem) {
      return `<p class="hint">${escapeHTML(problem)} Until then, search does not find them.</p>`;
    } else {
      return files.failed > 0 ? `<p class="hint">${Number(files.failed)} of your earlier files or conversations could not be imported again. An admin key can see why at /api/admin/reindex.</p>` : '';
    }
    return `<p class="hint">${escapeHTML(text)} Search does not cover everything yet.${problem ? ` Problem: ${escapeHTML(problem)}` : ''}</p>`;
  }

  async function loadReindex() {
    const container = document.getElementById('reindex-status');
    if (!container || !getApiKey()) return;
    try {
      container.innerHTML = renderReindex(await api('/api/reindex'));
    } catch (err) {
      container.innerHTML = `<p class="hint">Could not check whether an import is running. ${escapeHTML(err.message)}</p>`;
    }
  }

  function renderResultCard(r, i) {
    const preview = (r.text || '').slice(0, 280);
    const date = formatDate(r.create_time);

    return `
      <div class="result-card" data-link="${escapeAttr(linkTo(r.id, r.position))}" style="animation-delay: ${i * 60}ms">
        <div class="result-header">
          <div class="result-title">${escapeHTML(r.title)}</div>
          <div class="result-score">
            ${Number.isFinite(r.score) ? `<div class="score-bar"><div class="score-bar-fill" style="width: ${Math.round(r.score * 100)}%"></div></div>` : ''}
            <span class="score-value">${renderScore(r.score)}</span>
          </div>
        </div>
        <div class="result-preview">${escapeHTML(preview)}</div>
        <div class="result-meta">
          ${renderBadge(r.source)}
          <span class="meta-date">${date}</span>
        </div>
      </div>`;
  }

  function bindResultCardClicks() {
    document.querySelectorAll('.result-card').forEach(card => {
      card.addEventListener('click', () => follow(card.dataset.link));
    });
  }

  function bindSearchEvents() {
    const input = document.getElementById('search-input');
    if (!input) return;

    let debounce;
    input.addEventListener('input', () => {
      clearTimeout(debounce);
      debounce = setTimeout(() => doSearch(input.value), 400);
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { clearTimeout(debounce); doSearch(input.value); }
    });

    // Focus on load
    setTimeout(() => input.focus(), 100);

    bindResultCardClicks();
    loadReindex();
  }

  let latestSearch = 0;

  async function doSearch(query) {
    const thisSearch = ++latestSearch; // A slow reply must not replace a newer one
    if (!query.trim()) {
      searchResults = [];
      searchResults._query = '';
      refresh('search');
      return;
    }

    if (!getApiKey()) { toast('Configure your API key in Settings', 'error'); return; }

    try {
      const data = await api(`/api/search?q=${encodeURIComponent(query)}&limit=20&threshold=0.2`);
      if (thisSearch !== latestSearch) return;
      searchResults = data.results;
      searchResults._searched = true;
      searchResults._incomplete = data.incomplete;
    } catch (err) {
      if (thisSearch !== latestSearch) return;
      searchResults = []; // Results of an earlier query must not look like matches
      searchResults._error = err.message;
    }
    searchResults._query = query;
    refresh('search');
  }

  async function openConversation(id, position) {
    const thisOpen = ++latestOpen;
    try {
      const data = await api(`/api/conversations/${encodeURIComponent(id)}`);
      if (thisOpen !== latestOpen) return;
      navigate('detail', { ...data, position });
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  // ── Chat Page (RAG) ────────────────────────

  function renderChatMessage(msg) {
    const incomplete = msg.incomplete && msg.sources?.length ? INCOMPLETE_HINT : '';
    const isUser = msg.role === 'user';
    const sourcesHTML = msg.sources?.length
      ? `<div class="chat-sources">
           <span class="chat-sources-label">Sources:</span>
           ${msg.sources.map(s =>
             `<a href="${escapeAttr(linkTo(s.id, s.position))}" class="chat-source-link">${escapeHTML(s.title)} <span class="score-value">${renderScore(s.score)}</span></a>`
           ).join('')}
         </div>`
      : '';

    const formattedContent = isUser
      ? escapeHTML(msg.content)
      : formatAssistantContent(msg.content);

    return `
      <div class="chat-message ${isUser ? 'chat-user' : 'chat-assistant'}">
        <div class="chat-message-role">${isUser ? 'You' : 'MindSpring'}</div>
        <div class="chat-message-content">${formattedContent}</div>
        ${sourcesHTML}${incomplete}
      </div>`;
  }

  function renderChatPage() {
    const messagesHTML = chatHistory.length > 0
      ? chatHistory.map(renderChatMessage).join('')
      : `<div class="chat-empty">
           <div class="chat-empty-icon">${icons.logo}</div>
           <h3>Ask your conversation history</h3>
           <p>MindSpring finds the conversations that best match your question and answers from them.</p>
           <div class="chat-suggestions">
             <button class="chat-suggestion" data-q="What recurring themes appear across my conversations?">Recurring themes</button>
             <button class="chat-suggestion" data-q="How has my thinking evolved over time?">Thinking evolution</button>
             <button class="chat-suggestion" data-q="What are the most important decisions I've discussed?">Key decisions</button>
             <button class="chat-suggestion" data-q="What topics do I keep coming back to?">Recurring topics</button>
           </div>
         </div>`;

    const loadingHTML = chatLoading
      ? `<div class="chat-message chat-assistant chat-loading">
           <div class="chat-message-role">MindSpring</div>
           <div class="chat-message-content"><span class="chat-thinking">Searching your conversations and writing an answer...</span></div>
         </div>`
      : '';

    return `
      <div class="chat-page">
        <div class="chat-messages" id="chat-messages">
          ${messagesHTML}
          ${loadingHTML}
        </div>
        <div class="chat-input-area">
          <div class="chat-input-container">
            <textarea class="chat-input" id="chat-input"
                      placeholder="Ask about your conversation history..."
                      rows="1"
                      ${chatLoading ? 'disabled' : ''}></textarea>
            <button class="chat-send-btn" id="chat-send" ${chatLoading ? 'disabled' : ''}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
            </button>
          </div>
          <div class="chat-input-hint">Answers are generated from the conversations that best match your question</div>
        </div>
      </div>`;
  }

  function bindChatEvents() {
    const input = document.getElementById('chat-input');
    const sendBtn = document.getElementById('chat-send');
    if (!input || !sendBtn) return;

    // Auto-resize textarea
    input.addEventListener('input', () => {
      input.style.height = 'auto';
      input.style.height = Math.min(input.scrollHeight, 160) + 'px';
    });

    // Send on Enter (Shift+Enter for newline)
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendChatMessage(input.value);
      }
    });

    sendBtn.addEventListener('click', () => sendChatMessage(input.value));

    // Suggestion buttons
    document.querySelectorAll('.chat-suggestion').forEach(btn => {
      btn.addEventListener('click', () => sendChatMessage(btn.dataset.q));
    });

    // Scroll to bottom
    const messages = document.getElementById('chat-messages');
    if (messages) messages.scrollTop = messages.scrollHeight;

    // Focus input
    setTimeout(() => input.focus(), 100);
  }

  async function sendChatMessage(text) {
    if (!text?.trim() || chatLoading) return;
    if (!getApiKey()) { toast('Configure your API key in Settings first', 'error'); return; }

    const question = text.trim();

    // Add user message to history
    const asked = { role: 'user', content: question };
    chatHistory.push(asked);
    chatLoading = true;
    refresh('chat');

    let sources = [];
    let incomplete = false;
    try {
      const apiHistory = chatHistory
        .filter(m => !m.error)
        .map(m => ({ role: m.role, content: m.content }));

      const res = await fetch(API_BASE + '/api/chat', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${getApiKey()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ question, history: apiHistory.slice(0, -1) }),
      });

      const data = await res.json();
      sources = data.sources || []; // Sent even when the chat model fails
      incomplete = data.incomplete === true;
      if (!res.ok) throw new Error(data.error || `Chat failed (HTTP ${res.status})`);

      chatHistory.push({ role: 'assistant', content: data.answer, sources, incomplete });
    } catch (err) {
      asked.error = true; // Some models reject two user messages in a row
      chatHistory.push({
        role: 'assistant',
        content: `Error: ${err.message}`,
        sources,
        incomplete,
        error: true,
      });
      toast(err.message, 'error');
    }

    chatLoading = false;
    refresh('chat');
  }

  // ── Detail Page ─────────────────────────────

  function renderDetailPage() {
    if (!currentConversation) return '<p>No conversation selected.</p>';
    const c = currentConversation;
    const date = formatDate(c.create_time);

    return `
      <div class="detail-page">
        <button class="detail-back" id="detail-back">${icons.back} Back</button>
        <h1 class="detail-title">${escapeHTML(c.title)}</h1>
        <div class="detail-meta-bar">
          ${renderBadge(c.source)}
          <span class="meta-date">${date}</span>
        </div>
        <div class="detail-content">
          ${c.messages.map(m => `
            <div id="message-${Number(m.position)}" class="message-block ${m.role === 'assistant' ? 'assistant' : 'user'}${m.position === c.position ? ' linked' : ''}">
              <span class="message-role">${escapeHTML(m.role)}</span>
              ${escapeHTML(m.text)}
            </div>
          `).join('')}
        </div>
        <div class="similar-section">
          <h3>Similar Conversations</h3>
          <div id="similar-list"><div class="loading-spinner"></div></div>
        </div>
      </div>`;
  }

  function bindDetailEvents() {
    document.getElementById('detail-back')?.addEventListener('click', () => navigate(backTo));
    if (Number.isInteger(currentConversation?.position)) {
      document.getElementById(`message-${currentConversation.position}`)?.scrollIntoView({ block: 'start' });
    }
    loadSimilar();
  }

  async function loadSimilar() {
    if (!currentConversation) return;
    try {
      const data = await api(`/api/conversations/${encodeURIComponent(currentConversation.id)}/similar?limit=4`);
      const container = document.getElementById('similar-list');
      if (!container) return;

      const incomplete = data.incomplete
        ? '<p class="hint">Some similar conversations may be missing. This happens with very long or newly imported conversations.</p>'
        : '';
      if (data.results.length === 0) {
        container.innerHTML = `<div class="empty-state"><p>No similar conversations found.</p>${incomplete}</div>`;
        return;
      }

      container.innerHTML = `${incomplete}<div class="results-list">${data.results.map(renderResultCard).join('')}</div>`;
      container.querySelectorAll('.result-card').forEach(card => {
        card.addEventListener('click', () => follow(card.dataset.link));
      });
    } catch (err) {
      const container = document.getElementById('similar-list');
      if (container) container.innerHTML = `<div class="empty-state"><p>Could not load similar conversations.</p><p class="hint">${escapeHTML(err.message)}</p></div>`;
    }
  }

  // ── Upload Page ─────────────────────────────

  function renderUploadPage() {
    const progressHTML = uploads.map(renderUploadProgress).join('');
    const hasKey = !!getApiKey();
    const keyWarning = hasKey ? '' : `
      <div style="background: var(--danger-dim); border: 1px solid var(--danger); border-radius: var(--radius-md); padding: var(--space-md) var(--space-lg); margin-bottom: var(--space-lg); color: var(--danger); font-size: 0.9rem;">
        <strong>API key required.</strong> Go to <a href="#" onclick="event.preventDefault(); window._msNavigate('settings');" style="color: var(--tan); text-decoration: underline;">Settings</a> and enter your API key before uploading.
      </div>`;

    return `
      <div class="upload-page">
        <h2>Upload Conversations</h2>
        <p>Import your ChatGPT or Claude export: the .zip as you downloaded it, or its conversations files. From a .zip, only the conversations files are uploaded, not images or other files. Claude puts the text of documents you attached into the conversations, so that text is uploaded and searchable too.</p>
        ${keyWarning}
        <div class="upload-zone ${hasKey ? '' : 'disabled'}" id="upload-zone">
          <input type="file" accept=".zip,.json" multiple class="upload-file-input" id="upload-input" />
          <div class="upload-zone-icon">${icons.cloud}</div>
          <div class="upload-zone-text">
            <strong>Drop your export here</strong> or click to browse
          </div>
          <div class="upload-zone-hint">.zip, conversations.json, conversations-000.json, …</div>
        </div>
        ${uploading ? '<p class="hint">Keep this page open until all files are uploaded. The import goes on without it.</p>' : ''}
        ${progressHTML}
      </div>`;
  }

  const SKIPPED_CONVERSATIONS = {
    unchanged: 'already stored and unchanged',
    older_version: 'older than the stored version, so not used',
    duplicate: 'more than once in the file',
    no_messages: 'without any text',
    unrecognized_format: 'not in a format MindSpring knows',
    unreadable_json: 'unreadable or cut off',
    deleted: 'deleted by you before',
  };
  const SKIPPED_MESSAGES = {
    other_branch: 'on a branch you did not keep',
    hidden: 'hidden by ChatGPT',
    reasoning: 'model reasoning',
    tool_content: 'tool calls or results',
    unsupported_content: 'of an unsupported type',
    empty: 'empty',
  };

  function indexedText(s) {
    const total = s.totalConversations ?? s.processedConversations;
    const indexed = s.indexedConversations ?? total;
    const text = indexed === total ? `Indexed ${total} conversations` : `Indexed ${indexed} of ${total} conversations`;
    return indexed > 0 ? `${text}. Search by meaning finds them after a short delay` : text;
  }

  function renderSkipped(skipped) {
    const line = (label, counts, names) => {
      const list = Object.entries(counts || {}).map(([reason, n]) => `${n} ${names[reason] || reason}`);
      return list.length ? `<p class="hint">${label}: ${escapeHTML(list.join('; '))}.</p>` : '';
    };
    return line('Conversations left out', skipped?.conversations, SKIPPED_CONVERSATIONS)
      + line('Message content left out', skipped?.messages, SKIPPED_MESSAGES);
  }

  function renderUploadProgress(s) {
    const uploadPct = s.uploadProgress || 0;
    const pct = s.status === 'uploading' ? uploadPct
      : s.totalConversations
        ? Math.round((s.processedConversations / s.totalConversations) * 100)
        : s.status === 'completed' ? 100 : 0;
    const indeterminate = s.status === 'processing' && !s.totalConversations;

    const statusColor = s.status === 'completed' ? 'completed'
      : s.status === 'failed' || s.status === 'unknown' ? 'failed'
      : s.status === 'uploading' ? 'processing' : 'processing';

    const statusText = s.status === 'waiting'
      ? 'Waiting for the files before it'
      : s.paused
      ? `Paused for ${s.paused} seconds, because of the limit on requests per minute`
      : s.status === 'unknown'
      ? `Progress unknown: ${s.errorMessage}`
      : s.status === 'uploading'
      ? `Uploading ${s.fileName}... ${uploadPct}%`
      : s.status === 'completed'
        ? indexedText(s)
        : s.status === 'failed'
          ? `Failed: ${s.errorMessage || 'Unknown error'}`
          : `Processing... ${s.processedConversations} conversations`;

    return `
      <div class="upload-progress">
        <div class="progress-file">
          <span class="progress-file-icon">${icons.file}</span>
          <div class="progress-file-info">
            <div class="progress-file-name">${escapeHTML(s.fileName)}</div>
            <div class="progress-file-size">${formatBytes(s.fileSize)}</div>
          </div>
        </div>
        <div class="progress-bar-container">
          <div class="progress-bar-fill ${indeterminate ? 'indeterminate' : ''}" style="width: ${indeterminate ? '100%' : pct + '%'}"></div>
        </div>
        <div class="progress-status">
          <span class="status-dot ${statusColor}"></span>
          <span>${escapeHTML(statusText)}</span>
        </div>
        ${renderSkipped(s.skipped)}
      </div>`;
  }

  function bindUploadEvents() {
    const zone = document.getElementById('upload-zone');
    const input = document.getElementById('upload-input');
    if (!zone || !input) return;

    zone.addEventListener('click', () => input.click());
    zone.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); zone.classList.add('dragover'); });
    zone.addEventListener('dragleave', () => zone.classList.remove('dragover'));
    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      zone.classList.remove('dragover');
      handleUpload([...e.dataTransfer.files]);
    });

    input.addEventListener('change', () => {
      handleUpload([...input.files]);
    });
  }

  const SIMPLE_MAX = 5 * 1024 * 1024;       // 5MB — simple upload limit
  const CHUNK_SIZE  = 50 * 1024 * 1024;      // 50MB per part (well under CF 100MB body limit)

  async function handleUpload(files) {
    if (files.length === 0) return;
    if (!getApiKey()) { toast('Configure your API key in Settings first', 'error'); return; }
    if (uploading) { toast('Wait until the current upload has finished', 'error'); return; }
    uploading = true;
    try {
      await uploadAll(files);
    } finally {
      uploading = false;
      refresh('upload');
    }
  }

  async function uploadAll(files) {
    uploads = (await Promise.all(files.map(findUploads))).flat();
    refresh('upload');

    // One at a time. A file that fails does not keep the others from being uploaded.
    for (const upload of uploads) {
      if (upload.status !== 'waiting') continue;
      try {
        upload.status = 'uploading';
        refresh('upload');
        await (upload.fileSize <= SIMPLE_MAX ? uploadSimple(upload) : uploadInParts(upload));
        upload.status = 'processing';
        upload.uploadProgress = 100;
        toast(`${upload.fileName}: uploaded, import started`, 'success');
        pollIngestion(upload);
      } catch (err) {
        failUpload(upload, err);
      }
      refresh('upload');
    }
  }

  function failUpload(upload, err) {
    upload.status = 'failed';
    upload.errorMessage = err.message;
    toast(`${upload.fileName}: ${err.message}`, 'error');
  }

  /** What to upload for a file the user chose. A .zip can hold several files with conversations. */
  async function findUploads(file) {
    const waiting = (source, fileName) => ({
      source,
      fileName,
      fileSize: source.size,
      status: 'waiting',
      processedConversations: 0,
      totalConversations: null,
      uploadProgress: 0,
    });
    const upload = waiting(file, file.name);
    try {
      if (/^manifest.*\.json$/i.test(file.name)) throw new Error('This file only has links to your export. Open it, download each file it links to, and choose those');
      if (/\.json$/i.test(file.name)) return [upload];
      if (!/\.zip$/i.test(file.name)) throw new Error('Not a .zip or .json file');
      const found = await window.MindSpringExport.openExport(file);
      if (found.length === 0) throw new Error('There is no conversations.json in this .zip, so nothing was uploaded from it');
      return found.map((source) => waiting(source, `${file.name}: ${source.name}`));
    } catch (err) {
      failUpload(upload, err);
      return [upload];
    }
  }

  /** Calls the upload API, and throws the reason if it refuses. Waits when it takes no more requests for now. */
  async function uploadApi(upload, path, init) {
    const res = await fetch(API_BASE + path, {
      ...init,
      method: 'POST',
      headers: { 'Authorization': `Bearer ${getApiKey()}`, ...init.headers },
    });
    const data = await res.json();
    if (res.status === 429) {
      upload.paused = Math.max(1, Number(data.retryAfter) || 60);
      refresh('upload');
      await new Promise((resolve) => setTimeout(resolve, upload.paused * 1000));
      upload.paused = 0;
      refresh('upload');
      return uploadApi(upload, path, init);
    }
    if (!res.ok) throw new Error(data.error || `Upload failed (HTTP ${res.status})`);
    return data;
  }

  async function uploadSimple(upload) {
    const { source } = upload;
    const parts = [];
    for await (const part of window.MindSpringExport.readParts(source, SIMPLE_MAX)) parts.push(part);
    const { uploadId } = await uploadApi(upload, '/api/uploads/simple', {
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': source.name.replace(/[^ -~]/g, '_') }, // A header takes no other characters
      body: new Blob(parts),
    });
    upload.uploadId = uploadId;
  }

  async function uploadInParts(upload) {
    const { source } = upload;
    const json = { 'Content-Type': 'application/json' };
    const { uploadId, multipartUploadId } = await uploadApi(upload, '/api/uploads', {
      headers: json,
      body: JSON.stringify({ fileName: source.name, fileSize: source.size }),
    });
    upload.uploadId = uploadId;

    const uploadedParts = [];
    for await (const part of window.MindSpringExport.readParts(source, CHUNK_SIZE)) {
      const partNumber = uploadedParts.length + 1;
      const { etag } = await uploadApi(
        upload,
        `/api/uploads/${uploadId}/part?partNumber=${partNumber}&multipartUploadId=${encodeURIComponent(multipartUploadId)}`,
        { body: part }
      );
      uploadedParts.push({ partNumber, etag });
      upload.uploadProgress = Math.min(Math.round((partNumber * CHUNK_SIZE / source.size) * 100), 100);
      refresh('upload');
    }

    await uploadApi(upload, `/api/uploads/${uploadId}/complete`, { headers: json, body: JSON.stringify({ multipartUploadId, parts: uploadedParts }) });
  }

  /** Asks for the progress of one file at a time, so that many files do not use up the limit on requests. */
  function pollIngestion(upload) {
    importing.push(upload);
    if (importing.length === 1) setTimeout(pollNext, 3000);
  }

  async function pollNext() {
    const upload = importing[0];
    let wait = 10000;
    let finished = false;
    try {
      const data = await api(`/api/uploads/${upload.uploadId}/status`);
      // The name on the page also says which .zip it is from
      Object.assign(upload, data, { fileName: upload.fileName });
      refresh('upload');
      finished = data.status !== 'processing' && data.status !== 'uploading';
      if (data.status === 'completed') toast(`${upload.fileName}: ${indexedText(data)}`, 'success');
      if (data.status === 'failed') toast(`${upload.fileName}: import failed: ${data.errorMessage || 'Unknown error'}`, 'error');
      wait = importing.length > 1 ? 2000 : 5000;
    } catch (err) {
      // The key or the upload is gone, so asking again does not help
      finished = [401, 403, 404].includes(err.status);
      if (finished) {
        Object.assign(upload, { status: 'unknown', errorMessage: err.message });
        refresh('upload');
      } else console.warn('Could not get the progress of an import, trying again', err);
    }
    importing.shift();
    if (!finished) importing.push(upload);
    if (importing.length > 0) setTimeout(pollNext, wait);
  }

  // ── Settings Page ───────────────────────────

  function renderSettingsPage() {
    const key = getApiKey();
    const masked = key ? key.slice(0, 10) + '...' + key.slice(-4) : '';

    return `
      <div class="settings-page">
        <div class="settings-section">
          <h2>API Connection</h2>
          <p>Enter your MindSpring API key to connect. Keys are stored locally in your browser.</p>
          <div class="api-key-input-row">
            <input type="password" class="input-field" id="api-key-input"
                   placeholder="ms_..." value="${escapeAttr(key)}" />
            <button class="btn btn-primary" id="save-key-btn">Save</button>
          </div>
          ${key ? `<p style="color: var(--text-muted); font-family: var(--font-mono); font-size: 0.8rem;">Active: ${escapeHTML(masked)}</p>` : ''}
        </div>

        <div class="settings-section">
          <h2>API Endpoint</h2>
          <p>Base URL for the MindSpring Worker. Leave empty for same-origin deployment.</p>
          <div class="api-key-input-row">
            <input type="text" class="input-field" id="api-url-input"
                   placeholder="https://mindspring.example.workers.dev"
                   value="${escapeAttr(localStorage.getItem('ms_api_url') || '')}" />
            <button class="btn btn-ghost" id="save-url-btn">Save</button>
          </div>
        </div>

        <div class="settings-section">
          <h2>System</h2>
          <div id="health-status"><div class="loading-spinner"></div></div>
        </div>
      </div>`;
  }

  function bindSettingsEvents() {
    document.getElementById('save-key-btn')?.addEventListener('click', () => {
      const val = document.getElementById('api-key-input').value.trim();
      if (val) {
        setApiKey(val);
        toast('API key saved', 'success');
        render();
        openLink(); // One that failed for lack of a key
      }
    });

    document.getElementById('save-url-btn')?.addEventListener('click', () => {
      const val = document.getElementById('api-url-input').value.trim();
      localStorage.setItem('ms_api_url', val);
      toast('API endpoint saved', 'success');
      // Reload so API_BASE updates
      window.location.reload();
    });

    loadHealth();
  }

  async function loadHealth() {
    const container = document.getElementById('health-status');
    if (!container) return;

    if (!getApiKey()) {
      container.innerHTML = '<p style="color: var(--text-muted); font-size: 0.9rem;">Configure API key to check system health.</p>';
      return;
    }

    try {
      const data = await api('/api/health');
      const stats = await api('/api/stats');

      container.innerHTML = `
        <div style="display: flex; flex-direction: column; gap: var(--space-sm);">
          ${Object.entries(data.checks).map(([name, status]) => `
            <div class="key-card">
              <span class="status-dot ${status === 'ok' ? 'completed' : 'failed'}"></span>
              <div class="key-info">
                <div class="key-name" style="text-transform: capitalize;">${escapeHTML(name)}</div>
                <div class="key-detail">${status === 'ok' ? 'Connected' : 'Unavailable'}</div>
              </div>
            </div>
          `).join('')}
          <div class="key-card">
            <div class="key-info">
              <div class="key-name">Vectors Indexed</div>
              <div class="key-detail" style="color: var(--cyan);">${escapeHTML(stats.description?.vectorCount ?? 0)}</div>
            </div>
          </div>
        </div>`;
    } catch (err) {
      container.innerHTML = `<p style="color: var(--danger); font-size: 0.9rem;">${escapeHTML(err.message)}</p>`;
    }
  }

  // ── Chat Formatting ────────────────────────

  function formatAssistantContent(text) {
    if (!text) return '';

    // Extract <think> blocks and format separately
    let output = '';
    let remaining = text;
    const thinkRegex = /<think>([\s\S]*?)<\/think>/gi;
    let match;
    let lastIndex = 0;

    while ((match = thinkRegex.exec(text)) !== null) {
      // Format text before this think block
      const before = text.slice(lastIndex, match.index);
      if (before.trim()) output += formatMarkdownLight(escapeHTML(before));

      // Format the think block as a collapsible section
      const thinkContent = escapeHTML(match[1].trim());
      output += `<details class="chat-think"><summary class="chat-think-toggle">Reasoning</summary><div class="chat-think-content">${formatMarkdownLight(thinkContent)}</div></details>`;

      lastIndex = match.index + match[0].length;
    }

    // Any remaining text after the last think block
    const after = text.slice(lastIndex);
    if (after.trim()) output += formatMarkdownLight(escapeHTML(after));

    return output || formatMarkdownLight(escapeHTML(text));
  }

  function formatMarkdownLight(html) {
    return html
      // Bold: **text**
      .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
      // Italic: *text*
      .replace(/(?<!\*)\*(?!\*)(.*?)(?<!\*)\*(?!\*)/g, '<em>$1</em>')
      // Inline code: `text`
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      // Headers: ### text
      .replace(/^### (.+)$/gm, '<h4>$1</h4>')
      .replace(/^## (.+)$/gm, '<h3>$1</h3>')
      // Bullet lists: - text
      .replace(/^[-*] (.+)$/gm, '<li>$1</li>')
      .replace(/(<li>.*<\/li>\n?)+/g, '<ul>$&</ul>')
      // Numbered lists: 1. text
      .replace(/^\d+\. (.+)$/gm, '<li>$1</li>')
      // Paragraphs: double newlines
      .replace(/\n\n/g, '</p><p>')
      .replace(/^/, '<p>')
      .replace(/$/, '</p>')
      // Clean up empty paragraphs
      .replace(/<p>\s*<\/p>/g, '')
      // Single newlines to <br> within paragraphs
      .replace(/(?<!<\/li>|<\/ul>|<\/h[34]>|<\/details>)\n(?!<)/g, '<br>');
  }

  // ── Utilities ───────────────────────────────

  /** Everything that did not come from this file goes through here before it becomes HTML. */
  function escapeHTML(value) {
    return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function escapeAttr(str) {
    return escapeHTML(str);
  }

  function formatDate(ts) {
    if (!ts) return '';
    try {
      const d = new Date(ts * 1000);
      return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
    } catch { return ''; }
  }

  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++; }
    return `${bytes.toFixed(i > 0 ? 1 : 0)} ${units[i]}`;
  }

  // ── Toast ───────────────────────────────────

  function toast(message, type = 'info') {
    let container = document.querySelector('.toast-container');
    if (!container) {
      container = document.createElement('div');
      container.className = 'toast-container';
      document.body.appendChild(container);
    }

    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.innerHTML = `<span>${escapeHTML(message)}</span>`;
    container.appendChild(el);

    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(12px)';
      el.style.transition = 'all 0.3s ease';
      setTimeout(() => el.remove(), 300);
    }, 4000);
  }

  // ── Boot ────────────────────────────────────

  // Expose navigate for inline onclick handlers
  window._msNavigate = navigate;

  document.addEventListener('DOMContentLoaded', () => {
    // Prevent browser from opening dropped files outside the upload zone
    document.addEventListener('dragover', (e) => e.preventDefault());
    document.addEventListener('drop', (e) => e.preventDefault());

    // Nav clicks
    document.querySelectorAll('.nav-btn').forEach(btn => {
      btn.addEventListener('click', () => navigate(btn.dataset.page));
    });

    // Keyboard shortcut: / focuses search
    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && !['INPUT', 'TEXTAREA'].includes(e.target.tagName)) {
        e.preventDefault();
        navigate('search');
        setTimeout(() => document.getElementById('search-input')?.focus(), 50);
      }
    });

    window.addEventListener('hashchange', openLink);
    document.addEventListener('click', (e) => {
      const source = e.target.closest?.('.chat-source-link');
      if (!source || e.ctrlKey || e.metaKey || e.shiftKey) return; // Those open a new tab or window
      e.preventDefault();
      follow(source.getAttribute('href'));
    });
    render();
    openLink();
  });
})();
