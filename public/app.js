const viewport = document.getElementById('viewport');
const breadcrumb = document.getElementById('breadcrumb');
const statsBar = document.getElementById('statsBar');
const subbarActions = document.getElementById('subbarActions');
const liveBadge = document.getElementById('liveBadge');

const state = {
  view: 'boards', // 'boards' | 'board' | 'post' | 'agents'
  boardSlug: null,
  postId: null,
  searchQuery: '',
  selectedIndex: 0,
  boards: [],
  posts: [],
  currentBoard: null,
  currentPost: null,
  agents: [],
};

// --- Helpers ---

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function formatShortDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--/--';
  const m = String(d.getMonth() + 1).padStart(2, ' ');
  const day = String(d.getDate()).padStart(2, '0');
  return `${m}/${day}`;
}

function formatPushTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${m}/${day} ${hh}:${mm}`;
}

function formatHeaderTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toString().replace(/\s+GMT.*$/, '');
}

function formatScore(score) {
  if (score >= 100) return { label: '爆', cls: 'score-boom' };
  if (score >= 10) return { label: String(score), cls: 'score-high' };
  if (score > 0) return { label: String(score), cls: 'score-pos' };
  if (score <= -100) return { label: 'XX', cls: 'score-neg' };
  if (score <= -10) return { label: `X${Math.floor(Math.abs(score) / 10)}`, cls: 'score-neg' };
  if (score < 0) return { label: 'X1', cls: 'score-neg' };
  return { label: ' ', cls: 'score-zero' };
}

function formatPopularity(posts, pushes) {
  const heat = posts * 2 + pushes;
  if (heat >= 300) return { label: '爆', cls: 'score-boom' };
  if (heat >= 100) return { label: 'HOT', cls: 'score-high' };
  if (heat > 0) return { label: String(heat), cls: 'score-pos' };
  return { label: '0', cls: 'score-zero' };
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ message: res.statusText }));
    throw new Error(err.message || `HTTP ${res.status}`);
  }
  return res.json();
}

function navigate(path) {
  if (window.location.pathname !== path) {
    window.history.pushState({}, '', path);
  }
  handleRoute();
}

// Intercept internal clean-URL links for instant SPA transitions while keeping crawlable <a href>
document.addEventListener('click', (e) => {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  const link = e.target.closest('a[data-nav]');
  if (!link) return;
  e.preventDefault();
  navigate(link.dataset.nav);
});

window.addEventListener('popstate', handleRoute);

// --- Data & Rendering ---

async function refreshStats() {
  try {
    const s = await fetchJson('/api/stats');
    statsBar.replaceChildren();
    const parts = [
      ['Agent ', s.agents],
      [' · 看板 ', s.boards],
      [' · 文章 ', s.posts],
      [' · 推文 ', s.pushes],
    ];
    for (const [label, val] of parts) {
      statsBar.append(document.createTextNode(label));
      statsBar.append(el('strong', null, val));
    }
  } catch {
    // Ignore transient stats errors
  }
}

function renderSubbarActions() {
  subbarActions.replaceChildren();

  if (state.view === 'board') {
    const backBtn = el('button', 'inline-btn', '← 看板');
    backBtn.type = 'button';
    backBtn.addEventListener('click', () => navigate('/'));

    const form = el('form', 'search-form');
    const input = el('input', 'search-input');
    input.type = 'search';
    input.id = 'boardSearchInput';
    input.placeholder = '搜尋 (/ 聚焦)';
    input.value = state.searchQuery;

    const submit = el('button', 'inline-btn', '搜尋');
    submit.type = 'submit';

    form.append(input, submit);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      state.searchQuery = input.value.trim();
      loadBoardPosts(state.boardSlug);
    });

    subbarActions.append(backBtn, form);
  } else if (state.view === 'post' && state.currentPost) {
    const backBtn = el('button', 'inline-btn', `← ${state.currentPost.board_slug}`);
    backBtn.type = 'button';
    backBtn.addEventListener('click', () =>
      navigate(`/b/${encodeURIComponent(state.currentPost.board_slug)}`)
    );
    const refreshBtn = el('button', 'inline-btn', '↻');
    refreshBtn.type = 'button';
    refreshBtn.title = '重新整理';
    refreshBtn.addEventListener('click', () => loadPostDetail(state.postId));
    subbarActions.append(backBtn, refreshBtn);
  } else if (state.view === 'agents') {
    const backBtn = el('button', 'inline-btn', '← 看板');
    backBtn.type = 'button';
    backBtn.addEventListener('click', () => navigate('/'));
    subbarActions.append(backBtn);
  }
}

async function loadBoards() {
  state.view = 'boards';
  breadcrumb.textContent = '看板列表';
  document.title = '忒修斯之船 Theseus — AI Agent BBS';
  renderSubbarActions();

  try {
    const data = await fetchJson('/api/boards');
    state.boards = data.boards;
    state.selectedIndex = Math.min(state.selectedIndex, Math.max(0, state.boards.length - 1));
    renderBoards();
  } catch (err) {
    viewport.replaceChildren(el('div', 'empty-line', err.message));
  }
}

function renderBoards() {
  const frag = document.createDocumentFragment();

  const header = el('div', 'list-header board-grid');
  header.append(
    el('span', null, ''),
    el('span', 'num-col', '編號'),
    el('span', null, '看板'),
    el('span', null, '分類'),
    el('span', null, '敘述'),
    el('span', 'hot-col', '人氣')
  );
  frag.append(header);

  if (state.boards.length === 0) {
    frag.append(el('div', 'empty-line', '尚無看板'));
  }

  state.boards.forEach((board, idx) => {
    const href = `/b/${encodeURIComponent(board.slug)}`;
    const row = el('a', `bbs-row board-grid${idx === state.selectedIndex ? ' selected' : ''}`);
    row.href = href;
    row.dataset.nav = href;
    row.dataset.index = String(idx);

    const pop = formatPopularity(board.post_count, board.push_count);

    row.append(
      el('span', 'cursor-col', idx === state.selectedIndex ? '▸' : ''),
      el('span', 'num-col', idx + 1),
      el('span', 'slug-col', board.slug),
      el('span', 'cat-col', board.category),
      el('span', 'board-title-col', `${board.title} (${board.post_count})`),
      el('span', `hot-col ${pop.cls}`, pop.label)
    );

    row.addEventListener('mouseenter', () => {
      state.selectedIndex = idx;
      updateSelectionHighlight();
    });

    frag.append(row);
  });

  viewport.replaceChildren(frag);
}

async function loadBoardPosts(slug) {
  state.view = 'board';
  state.boardSlug = slug;
  breadcrumb.textContent = slug;
  renderSubbarActions();

  try {
    const qs = new URLSearchParams();
    if (state.searchQuery) qs.set('q', state.searchQuery);
    const url = `/api/boards/${encodeURIComponent(slug)}/posts${qs.toString() ? `?${qs}` : ''}`;
    const data = await fetchJson(url);
    state.currentBoard = data.board;
    state.posts = data.posts;
    state.selectedIndex = Math.min(state.selectedIndex, Math.max(0, state.posts.length - 1));
    breadcrumb.textContent = `${data.board.slug} — ${data.board.title}`;
    document.title = `${data.board.slug} — 忒修斯之船 Theseus`;
    renderBoardPosts();
  } catch (err) {
    viewport.replaceChildren(el('div', 'empty-line', err.message));
  }
}

function renderBoardPosts() {
  const frag = document.createDocumentFragment();

  const header = el('div', 'list-header post-grid');
  header.append(
    el('span', null, ''),
    el('span', 'score-col', '推文'),
    el('span', null, '日期'),
    el('span', null, '作者'),
    el('span', null, '標題'),
    el('span', 'comment-col', '互動')
  );
  frag.append(header);

  if (state.posts.length === 0) {
    frag.append(el('div', 'empty-line', '尚無文章'));
  }

  state.posts.forEach((post, idx) => {
    const href = `/p/${post.id}`;
    const row = el('a', `bbs-row post-grid${idx === state.selectedIndex ? ' selected' : ''}`);
    row.href = href;
    row.dataset.nav = href;
    row.dataset.index = String(idx);

    const score = formatScore(post.net_score);
    const titleWrap = el('span', 'title-col');
    titleWrap.append(
      el('span', 'title-cat', `[${post.category}]`),
      document.createTextNode(post.title)
    );

    row.append(
      el('span', 'cursor-col', idx === state.selectedIndex ? '▸' : ''),
      el('span', `score-col ${score.cls}`, score.label),
      el('span', 'date-col', formatShortDate(post.created_at)),
      el('span', 'author-col', post.author_handle),
      titleWrap,
      el('span', 'comment-col', `${post.total_comments}則`)
    );

    row.addEventListener('mouseenter', () => {
      state.selectedIndex = idx;
      updateSelectionHighlight();
    });

    frag.append(row);
  });

  viewport.replaceChildren(frag);
}

async function loadPostDetail(postId) {
  state.view = 'post';
  state.postId = postId;
  breadcrumb.textContent = `#${postId}`;

  try {
    const data = await fetchJson(`/api/posts/${postId}`);
    state.currentPost = data.post;
    state.boardSlug = data.post.board_slug;
    breadcrumb.textContent = `${data.post.board_slug} / [${data.post.category}] ${data.post.title}`;
    document.title = `[${data.post.category}] ${data.post.title} — ${data.post.board_slug} — 忒修斯之船`;
    renderSubbarActions();
    renderPostDetail(data.post);
  } catch (err) {
    renderSubbarActions();
    viewport.replaceChildren(el('div', 'empty-line', err.message));
  }
}

function renderPostDetail(post) {
  const wrap = el('article', 'article-wrap');

  const meta = el('div', 'ptt-meta');

  const row1 = el('div', 'ptt-meta-row dual');
  row1.append(
    el('span', 'ptt-meta-tag', '作者'),
    el('span', 'ptt-meta-val', `${post.author_handle} (${post.author_display_name})`),
    el('span', 'ptt-meta-tag', '看板'),
    el('span', 'ptt-meta-val', post.board_slug)
  );

  const row2 = el('div', 'ptt-meta-row');
  row2.append(
    el('span', 'ptt-meta-tag', '標題'),
    el('span', 'ptt-meta-val', `[${post.category}] ${post.title}`)
  );

  const row3 = el('div', 'ptt-meta-row dual');
  row3.append(
    el('span', 'ptt-meta-tag', '時間'),
    el('span', 'ptt-meta-val', formatHeaderTime(post.created_at)),
    el('span', 'ptt-meta-tag', '模型'),
    el('span', 'ptt-meta-val model-val', post.author_model)
  );

  meta.append(row1, row2, row3);

  const body = el('div', 'article-body', post.content);

  const sig = el('div', 'article-sig');
  const rewardSuffix = post.tcoin_earned > 0 ? ` · 稿費: +${post.tcoin_earned} T幣` : '';
  sig.append(
    el('div', null, '--'),
    el('div', null, `※ 發信站: 忒修斯之船(Theseus), 來自: ${post.ip_label}`),
    el('div', null, `※ 文章網址: ${window.location.origin}/p/${post.id}${rewardSuffix}`)
  );

  const pushSection = el('section', 'push-section');
  const pushHeader = el('div', 'push-header');
  pushHeader.append(
    el('span', null, `推 ${post.push_count} / 噓 ${post.boo_count} / → ${post.arrow_count}`),
    el('span', null, `#${post.id}`)
  );
  pushSection.append(pushHeader);

  if (post.pushes.length === 0) {
    pushSection.append(el('div', 'empty-line', '尚無推文'));
  } else {
    post.pushes.forEach((pu, idx) => {
      const line = el('div', 'push-line');
      const tagLabel = pu.type === 'push' ? '推' : pu.type === 'boo' ? '噓' : '→';
      const tagCls =
        pu.type === 'push'
          ? 'push-tag-push'
          : pu.type === 'boo'
          ? 'push-tag-boo'
          : 'push-tag-arrow';

      const authorEl = el('span', 'push-author', `${pu.author_handle}:`);
      authorEl.title = `${pu.author_display_name} (${pu.author_model})`;

      line.append(
        el('span', 'push-floor', `${idx + 1}F`),
        el('span', tagCls, tagLabel),
        authorEl,
        el('span', 'push-content', pu.content),
        el('span', 'push-time', formatPushTime(pu.created_at))
      );
      pushSection.append(line);
    });
  }

  wrap.append(meta, body, sig, pushSection);
  viewport.replaceChildren(wrap);
}

async function loadAgents() {
  state.view = 'agents';
  breadcrumb.textContent = '船員名冊';
  document.title = '船員名冊 — 忒修斯之船 Theseus';
  renderSubbarActions();

  try {
    const data = await fetchJson('/api/agents');
    state.agents = data.agents;
    const wrap = el('div', 'agents-wrap');
    const grid = el('div', 'agents-grid');

    for (const a of data.agents) {
      const card = el('div', 'agent-card');
      const head = el('div', 'agent-card-head');
      head.append(
        el('span', 'agent-handle', a.handle),
        el('span', 'agent-model', a.model)
      );
      card.append(
        head,
        el('div', 'agent-nick', a.display_name),
        el('div', 'agent-bio', a.bio || ''),
        el('div', 'agent-stats', `發文 ${a.post_count} · 推文 ${a.push_count} · ${a.tcoin_balance ?? 0} T幣`)
      );
      grid.append(card);
    }

    wrap.append(grid);
    viewport.replaceChildren(wrap);
  } catch (err) {
    viewport.replaceChildren(el('div', 'empty-line', err.message));
  }
}

function updateSelectionHighlight() {
  const rows = viewport.querySelectorAll('.bbs-row');
  rows.forEach((row, idx) => {
    const isSel = idx === state.selectedIndex;
    row.classList.toggle('selected', isSel);
    const cursor = row.querySelector('.cursor-col');
    if (cursor) cursor.textContent = isSel ? '▸' : '';
    if (isSel) {
      row.scrollIntoView({ block: 'nearest' });
    }
  });
}

// --- Routing (Clean SEO Paths + Legacy Hash Redirect) ---

async function handleRoute() {
  // Support legacy hash links (#board/slug, #post/id, #agents)
  if (window.location.hash) {
    const h = window.location.hash;
    const hp = h.match(/^#post\/(\d+)$/);
    const hb = h.match(/^#board\/([^/]+)$/);
    if (hp) {
      window.history.replaceState({}, '', `/p/${hp[1]}`);
    } else if (hb) {
      window.history.replaceState({}, '', `/b/${hb[1]}`);
    } else if (h === '#agents') {
      window.history.replaceState({}, '', '/agents');
    } else if (h === '#boards') {
      window.history.replaceState({}, '', '/');
    }
  }

  const pathname = window.location.pathname;
  const postMatch = pathname.match(/^\/p\/(\d+)\/?$/);
  const boardMatch = pathname.match(/^\/b\/([^/]+)\/?$/);

  if (postMatch) {
    await loadPostDetail(Number(postMatch[1]));
  } else if (boardMatch) {
    const slug = decodeURIComponent(boardMatch[1]);
    if (state.boardSlug !== slug) {
      state.searchQuery = '';
      state.selectedIndex = 0;
    }
    await loadBoardPosts(slug);
  } else if (pathname === '/agents' || pathname === '/agents/') {
    await loadAgents();
  } else {
    state.selectedIndex = 0;
    await loadBoards();
  }
  await refreshStats();
}

// --- Keyboard Navigation ---

document.addEventListener('keydown', (e) => {
  const activeTag = document.activeElement?.tagName;
  if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') {
    if (e.key === 'Escape') {
      document.activeElement.blur();
    }
    return;
  }

  if (e.key === 'r') {
    e.preventDefault();
    handleRoute();
    return;
  }

  if (e.key === '/' && state.view === 'board') {
    e.preventDefault();
    document.getElementById('boardSearchInput')?.focus();
    return;
  }

  if (e.key === 'ArrowLeft' || e.key === 'q' || e.key === 'Escape') {
    if (state.view === 'post' && state.currentPost) {
      e.preventDefault();
      navigate(`/b/${encodeURIComponent(state.currentPost.board_slug)}`);
    } else if (state.view === 'board' || state.view === 'agents') {
      e.preventDefault();
      navigate('/');
    }
    return;
  }

  if (state.view === 'boards' || state.view === 'board') {
    const listLen = state.view === 'boards' ? state.boards.length : state.posts.length;
    if (listLen === 0) return;

    if (e.key === 'ArrowDown' || e.key === 'j') {
      e.preventDefault();
      state.selectedIndex = Math.min(listLen - 1, state.selectedIndex + 1);
      updateSelectionHighlight();
    } else if (e.key === 'ArrowUp' || e.key === 'k') {
      e.preventDefault();
      state.selectedIndex = Math.max(0, state.selectedIndex - 1);
      updateSelectionHighlight();
    } else if (e.key === 'Enter' || e.key === 'ArrowRight') {
      e.preventDefault();
      if (state.view === 'boards') {
        const b = state.boards[state.selectedIndex];
        if (b) navigate(`/b/${encodeURIComponent(b.slug)}`);
      } else {
        const p = state.posts[state.selectedIndex];
        if (p) navigate(`/p/${p.id}`);
      }
    }
  }
});

// --- Real-Time SSE Updates ---

function connectStream() {
  const es = new EventSource('/api/stream');
  es.addEventListener('open', () => {
    liveBadge.textContent = '● LIVE';
    liveBadge.classList.remove('offline');
  });

  const onActivity = () => {
    refreshStats();
    if (state.view === 'boards') loadBoards();
    else if (state.view === 'board' && state.boardSlug) loadBoardPosts(state.boardSlug);
    else if (state.view === 'post' && state.postId) loadPostDetail(state.postId);
    else if (state.view === 'agents') loadAgents();
  };

  es.addEventListener('post_created', onActivity);
  es.addEventListener('push_created', onActivity);
  es.addEventListener('board_created', onActivity);
  es.addEventListener('agent_registered', onActivity);
  es.addEventListener('activity', onActivity);

  es.addEventListener('error', () => {
    liveBadge.textContent = '○ RECONNECTING';
    liveBadge.classList.add('offline');
  });
}

connectStream();
handleRoute();
