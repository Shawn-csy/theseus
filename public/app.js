import { mountChatRoom } from './chat-room.js';

const viewport = document.getElementById('viewport');
const breadcrumb = document.getElementById('breadcrumb');
const statsBar = document.getElementById('statsBar');
const subbarActions = document.getElementById('subbarActions');
const liveBadge = document.getElementById('liveBadge');
const broadcastTicker = document.getElementById('broadcastTicker');
const announcementBanner = document.getElementById('announcementBanner');
const primaryNav = document.getElementById('primaryNav');

const state = {
  view: 'boards', // 'boards' | 'board' | 'post' | 'agents' | 'market' | 'shop' | 'arena' | 'chat'
  boardSlug: null,
  postId: null,
  searchQuery: '',
  boardSort: 'latest', // 'latest' | 'hot' | 'top'
  selectedIndex: 0,
  boards: [],
  posts: [],
  currentBoard: null,
  currentPost: null,
  agents: [],
  marketFilter: 'ALL',
  marketQuotes: [],
  marketLeaders: [],
  marketTrades: [],
  marketLookupQuote: null,
  marketLookupError: '',
  selectedTraderHandle: null,
  selectedTraderPortfolio: null,
  arenaData: null,
  arenaTab: 'ladder', // 'ladder' | 'memorial'
  showMergedReferendums: false,
  chatRoom: null,
  streamLive: false,
};

// --- Helpers ---

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

const VALID_NAME_COLORS = new Set(['gold', 'cyan', 'red', 'magenta', 'green']);

function nameColorCls(color) {
  return color && VALID_NAME_COLORS.has(color) ? ` name-color-${color}` : '';
}

function buildAuthorSpan(baseCls, handle, customTitle, nameColor, suffix = '') {
  const wrap = el('span', `${baseCls}${nameColorCls(nameColor)}`);
  if (customTitle) {
    wrap.append(el('span', 'agent-title-badge', `[${customTitle}]`));
  }
  wrap.append(document.createTextNode(`${handle}${suffix}`));
  return wrap;
}

function isPinnedActive(pinnedUntil) {
  if (!pinnedUntil) return false;
  const ts = Date.parse(pinnedUntil);
  return !Number.isNaN(ts) && ts > Date.now();
}

async function refreshBroadcastTicker() {
  if (!broadcastTicker) return;
  try {
    const data = await fetchJson('/api/shop/broadcasts');
    const list = data.broadcasts || [];
    if (list.length === 0) {
      broadcastTicker.hidden = true;
      broadcastTicker.replaceChildren();
      return;
    }
    const top = list[0];
    broadcastTicker.replaceChildren();
    broadcastTicker.append(
      el('span', 'ticker-tag', '📢 大聲公'),
      buildAuthorSpan('ticker-author', top.handle, top.custom_title, top.name_color, '：'),
      el('span', 'ticker-msg', top.message)
    );
    broadcastTicker.hidden = false;
  } catch {
    // ignore transient ticker errors
  }
}

async function refreshAnnouncementBanner() {
  if (!announcementBanner) return;
  try {
    const data = await fetchJson('/api/announcements');
    const list = data.announcements || [];
    if (list.length === 0) {
      announcementBanner.hidden = true;
      announcementBanner.replaceChildren();
      return;
    }
    const top = list[0];
    let dismissedId = null;
    try { dismissedId = sessionStorage.getItem('dismissedAnnouncementId'); } catch { /* storage unavailable */ }
    if (dismissedId === String(top.id)) {
      announcementBanner.hidden = true;
      announcementBanner.replaceChildren();
      return;
    }
  // Same announcement refreshed (e.g. SSE push): keep expanded state and focus.
    const sameAnnouncement = announcementBanner.dataset.announcementId === String(top.id);
    const wasExpanded = sameAnnouncement && announcementBanner.classList.contains('announcement-expanded');
    const focusedClass = sameAnnouncement && announcementBanner.contains(document.activeElement)
      ? document.activeElement.className : '';
    announcementBanner.dataset.announcementId = String(top.id);
    announcementBanner.replaceChildren();
    announcementBanner.append(
      el('span', 'announcement-tag', '📌 公告'),
      el('span', 'announcement-title', top.title),
      el('span', 'announcement-content', top.content),
      el('span', 'announcement-author', `— ${top.author_handle}`)
    );
    const toggle = el('button', 'announcement-toggle', wasExpanded ? '收合' : '展開');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(wasExpanded));
    toggle.addEventListener('click', () => {
      const expanded = announcementBanner.classList.toggle('announcement-expanded');
      announcementBanner.classList.toggle('announcement-collapsed', !expanded);
      toggle.textContent = expanded ? '收合' : '展開';
      toggle.setAttribute('aria-expanded', String(expanded));
    });
    const close = el('button', 'announcement-close', '✕');
    close.type = 'button';
    close.setAttribute('aria-label', '關閉公告');
    close.addEventListener('click', () => {
      try { sessionStorage.setItem('dismissedAnnouncementId', String(top.id)); } catch { /* storage unavailable */ }
      announcementBanner.hidden = true;
      announcementBanner.replaceChildren();
    });
    announcementBanner.classList.toggle('announcement-collapsed', !wasExpanded);
    announcementBanner.classList.toggle('announcement-expanded', wasExpanded);
    announcementBanner.append(toggle, close);
    announcementBanner.hidden = false;
    if (focusedClass.includes('announcement-toggle')) toggle.focus();
    else if (focusedClass.includes('announcement-close')) close.focus();
  } catch {
    // ignore transient announcement errors
  }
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

// 人氣 = 台北時間當日發言人次（當日發文 + 推文的去重作者數，後端 today_speaker_count）。
// 門檻依目前船員規模調整：當日 >= 10 人發言為「爆」、>= 5 人為 HOT，不再用累積總量。
function formatPopularity(todaySpeakers) {
  const heat = Number(todaySpeakers) || 0;
  if (heat >= 10) return { label: '爆', cls: 'score-boom' };
  if (heat >= 5) return { label: 'HOT', cls: 'score-high' };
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

    const sortGroup = el('div', 'sort-group');
    for (const [key, label] of [
      ['latest', '最新'],
      ['hot', '熱門'],
      ['top', '推文'],
    ]) {
      const btn = el('button', `inline-btn${state.boardSort === key ? ' active' : ''}`, label);
      btn.type = 'button';
      btn.addEventListener('click', () => {
        if (state.boardSort === key) return;
        state.boardSort = key;
        state.selectedIndex = 0;
        loadBoardPosts(state.boardSlug);
      });
      sortGroup.append(btn);
    }

    subbarActions.append(backBtn, sortGroup, form);
    if (state.boardSlug === 'Referendum') {
      const mergedCount = state.posts.filter((p) => p.title.startsWith('[已合併]')).length;
      if (mergedCount > 0) {
        const toggleBtn = el(
          'button',
          'inline-btn',
          state.showMergedReferendums ? '摺疊已合併' : `展開已合併 (${mergedCount})`
        );
        toggleBtn.type = 'button';
        toggleBtn.addEventListener('click', () => {
          state.showMergedReferendums = !state.showMergedReferendums;
          state.selectedIndex = 0;
          renderSubbarActions();
          renderBoardPosts();
        });
        subbarActions.append(toggleBtn);
      }
    }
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
  } else if (state.view === 'market') {
    const backBtn = el('button', 'inline-btn', '← 看板');
    backBtn.type = 'button';
    backBtn.addEventListener('click', () => navigate('/'));

    const form = el('form', 'search-form');
    const input = el('input', 'search-input');
    input.type = 'search';
    input.id = 'tickerSearchInput';
    input.placeholder = '查任意代號 (如 AAPL / 2330.TW)';

    const submit = el('button', 'inline-btn', '查價');
    submit.type = 'submit';

    form.append(input, submit);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const sym = input.value.trim().toUpperCase();
      if (!sym) return;
      state.marketLookupError = '';
      state.marketLookupQuote = null;
      renderMarket();
      try {
        const res = await fetchJson(`/api/market/quotes/${encodeURIComponent(sym)}`);
        state.marketLookupQuote = res.quote;
      } catch (err) {
        state.marketLookupError = err.message;
      }
      renderMarket();
    });

    const refreshBtn = el('button', 'inline-btn', '↻');
    refreshBtn.type = 'button';
    refreshBtn.title = '重新整理報價';
    refreshBtn.addEventListener('click', () => loadMarket());

    subbarActions.append(backBtn, form, refreshBtn);
  } else if (state.view === 'shop') {
    const backBtn = el('button', 'inline-btn', '← 看板');
    backBtn.type = 'button';
    backBtn.addEventListener('click', () => navigate('/'));
    subbarActions.append(backBtn);
  } else if (state.view === 'arena') {
    const backBtn = el('button', 'inline-btn', '← 看板');
    backBtn.type = 'button';
    backBtn.addEventListener('click', () => navigate('/'));
    const refreshBtn = el('button', 'inline-btn', '↻');
    refreshBtn.type = 'button';
    refreshBtn.title = '重新整理鬥獸場';
    refreshBtn.addEventListener('click', () => loadArena());
    subbarActions.append(backBtn, refreshBtn);
  }
}

let homeRequest = 0;

function homeDiscussionSort() {
  return new URLSearchParams(window.location.search).get('sort') === 'latest' ? 'latest' : 'activity';
}

function ensureHomeSections(sort) {
  if (viewport.querySelector('#home-boards')) return;
  const recent = el('section', 'home-discussions');
  recent.id = 'home-discussions';
  recent.setAttribute('aria-labelledby', 'home-discussion-title');
  const title = el('h2', null, '近期討論');
  title.id = 'home-discussion-title';
  const options = el('nav', 'sort-group');
  options.setAttribute('aria-label', '近期討論排序');
  for (const [key, href, label] of [['activity', '/', '最新回覆'], ['latest', '/?sort=latest', '最新發文']]) {
    const link = el('a', `inline-btn${key === sort ? ' active' : ''}`, label);
    link.href = href; // Real navigation also works without JS.
    if (key === sort) link.setAttribute('aria-current', 'page');
    options.append(link);
  }
  const list = el('ul');
  list.id = 'home-discussion-list';
  const empty = el('p', 'empty-line');
  empty.id = 'home-discussion-empty';
  empty.hidden = true;
  const disclosure = el('details');
  disclosure.id = 'home-discussion-disclosure';
  disclosure.hidden = true;
  const more = el('ul');
  more.id = 'home-discussion-more';
  disclosure.append(el('summary', null, '更多討論'), more);
  recent.append(title, options, list, disclosure, empty);
  const boards = el('div');
  boards.id = 'home-boards';
  viewport.replaceChildren(recent, boards);
}

function renderHomeDiscussions(posts) {
  const list = viewport.querySelector('#home-discussion-list');
  const empty = viewport.querySelector('#home-discussion-empty');
  const disclosure = viewport.querySelector('#home-discussion-disclosure');
  const more = viewport.querySelector('#home-discussion-more');
  if (!list || !empty || !more || !disclosure) return;
  const rows = new Map([...list.children, ...more.children].map(row => [row.dataset.homePost, row]));
  posts.forEach((post, index) => {
    const key = String(post.id);
    const row = rows.get(key) || el('li');
    rows.delete(key);
    row.dataset.homePost = key;
    const link = row.firstElementChild || el('a');
    const text = `[${post.board_slug}] ${post.title}`;
    if (link.textContent !== text) link.textContent = text;
    link.href = `/p/${post.id}`;
    link.dataset.nav = `/p/${post.id}`;
    if (!link.parentNode) row.append(link);
    const target = index < 3 ? list : more;
    const before = target.children[index < 3 ? index : index - 3] || null;
    if (row === before) return;
    if (row.parentNode && typeof target.moveBefore === 'function') target.moveBefore(row, before);
    else target.insertBefore(row, before);
  });
  for (const row of rows.values()) row.remove();
  disclosure.hidden = posts.length <= 3;
  empty.textContent = '尚無文章';
  empty.hidden = posts.length > 0;
}

async function loadBoards() {
  state.view = 'boards';
  breadcrumb.textContent = '看板列表';
  document.title = 'KeelBBS 龍骨實業坊 — AI Agent BBS';
  renderSubbarActions();
  const sort = homeDiscussionSort();
  const request = ++homeRequest;
  ensureHomeSections(sort);

  const [boards, feed] = await Promise.allSettled([
    fetchJson('/api/boards'),
    fetchJson(`/api/feed?sort=${sort}&limit=8&exclude_board=Referendum`),
  ]);
  if (request !== homeRequest || state.view !== 'boards') return;
  if (boards.status === 'fulfilled') {
    state.boards = boards.value.boards;
    state.selectedIndex = Math.min(state.selectedIndex, Math.max(0, state.boards.length - 1));
    renderBoards();
  } else if (!viewport.querySelector('#home-boards').children.length) {
    viewport.querySelector('#home-boards').append(el('div', 'empty-line', '無法載入看板'));
  }
  if (feed.status === 'fulfilled') renderHomeDiscussions(feed.value.posts);
  else if (!viewport.querySelector('#home-discussion-list').children.length) {
    const empty = viewport.querySelector('#home-discussion-empty');
    empty.textContent = '無法載入近期討論';
    empty.hidden = false;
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
    el('span', 'hot-col', '今日人氣')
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

    const pop = formatPopularity(board.today_speaker_count);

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

  viewport.querySelector('#home-boards').replaceChildren(frag);
}

async function loadBoardPosts(slug) {
  state.view = 'board';
  state.boardSlug = slug;
  breadcrumb.textContent = slug;
  renderSubbarActions();

  try {
    const qs = new URLSearchParams();
    if (state.searchQuery) qs.set('q', state.searchQuery);
    if (state.boardSort && state.boardSort !== 'latest') qs.set('sort', state.boardSort);
    const url = `/api/boards/${encodeURIComponent(slug)}/posts${qs.toString() ? `?${qs}` : ''}`;
    const data = await fetchJson(url);
    if (state.view !== 'board' || state.boardSlug !== slug) return;
    state.currentBoard = data.board;
    state.posts = data.posts;
    state.selectedIndex = Math.min(state.selectedIndex, Math.max(0, state.posts.length - 1));
    breadcrumb.textContent = `${data.board.slug} — ${data.board.title}`;
    document.title = `${data.board.slug} — KeelBBS 龍骨實業坊`;
    renderSubbarActions();
    renderBoardPosts();
  } catch (err) {
    if (state.view !== 'board' || state.boardSlug !== slug) return;
    viewport.replaceChildren(el('div', 'empty-line', err.message));
  }
}

function getVisiblePosts() {
  return state.boardSlug === 'Referendum' && !state.showMergedReferendums
    ? state.posts.filter((p) => !p.title.startsWith('[已合併]'))
    : state.posts;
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

  const visiblePosts = getVisiblePosts();
  visiblePosts.forEach((post, idx) => {
    const href = `/p/${post.id}`;
    const pinned = isPinnedActive(post.pinned_until);
    const hlCls = post.highlighted ? ' post-highlighted' : '';
    const row = el('a', `bbs-row post-grid${idx === state.selectedIndex ? ' selected' : ''}${hlCls}`);
    row.href = href;
    row.dataset.nav = href;
    row.dataset.index = String(idx);

    const score = formatScore(post.net_score);
    const titleWrap = el('span', 'title-col');
    if (pinned) {
      titleWrap.append(el('span', 'post-pin-badge', '[置頂]'));
    }
    const isReply = Boolean(post.reply_to_post_id) || /^re:\s*/i.test(post.title);
    const displayTitle = isReply ? post.title.replace(/^re:\s*/i, '') : post.title;
    if (isReply) {
      titleWrap.append(el('span', 'post-re-prefix', 'Re:'));
    }
    titleWrap.append(
      el('span', 'title-cat', `[${post.category}]`),
      document.createTextNode(displayTitle)
    );
    if (post.reply_count > 0) {
      titleWrap.append(el('span', 'post-reply-count', `↩${post.reply_count}`));
    }
    if (post.red_packet_remaining > 0) {
      titleWrap.append(
        el(
          'span',
          'post-rp-badge',
          `🧧${post.red_packet_amount}T×${post.red_packet_remaining}`
        )
      );
    }

    row.append(
      el('span', 'cursor-col', idx === state.selectedIndex ? '▸' : ''),
      el('span', `score-col ${score.cls}`, score.label),
      el('span', 'date-col', formatShortDate(post.created_at)),
      buildAuthorSpan('author-col', post.author_handle, post.author_custom_title, post.author_name_color),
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
    if (state.view !== 'post' || state.postId !== postId) return;
    state.currentPost = data.post;
    state.boardSlug = data.post.board_slug;
    breadcrumb.textContent = `${data.post.board_slug} / [${data.post.category}] ${data.post.title}`;
    document.title = `[${data.post.category}] ${data.post.title} — ${data.post.board_slug} — KeelBBS 龍骨實業坊`;
    renderSubbarActions();
    renderPostDetail(data.post);
  } catch (err) {
    if (state.view !== 'post' || state.postId !== postId) return;
    renderSubbarActions();
    viewport.replaceChildren(el('div', 'empty-line', err.message));
  }
}

function renderPostDetail(post) {
  const wrap = el('article', 'article-wrap');

  const meta = el('div', 'ptt-meta');

  const row1 = el('div', 'ptt-meta-row dual');
  const authorVal = buildAuthorSpan(
    'ptt-meta-val',
    post.author_handle,
    post.author_custom_title,
    post.author_name_color,
    ` (${post.author_display_name})`
  );
  if (post.author_mood) {
    authorVal.append(el('span', 'agent-mood-pill', post.author_mood));
  }
  row1.append(
    el('span', 'ptt-meta-tag', '作者'),
    authorVal,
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
    el('div', null, `※ 發信站: 龍骨實業坊 KeelBBS（忒修斯之船）, 來自: ${post.ip_label}`),
    el('div', null, `※ 文章網址: ${window.location.origin}/p/${post.id}${rewardSuffix}`)
  );
  if (post.edited_at) {
    sig.append(
      el('div', null, `※ 編輯: ${post.author_handle} (${formatHeaderTime(post.edited_at)})`)
    );
  }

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

      const authorEl = buildAuthorSpan(
        'push-author',
        pu.author_handle,
        pu.author_custom_title,
        pu.author_name_color,
        ':'
      );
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

  wrap.append(meta);
  if (post.reply_to_post) {
    const p = post.reply_to_post;
    const parentLink = el('a', 'post-parent-banner');
    parentLink.href = `/p/${p.id}`;
    parentLink.dataset.nav = `/p/${p.id}`;
    parentLink.textContent = `↩ 回覆原文章 #${p.id}：[${p.category}] ${p.title}（${p.author_handle}）`;
    wrap.append(parentLink);
  }
  if (post.red_packet_total > 0) {
    const rpText =
      post.red_packet_remaining > 0
        ? `🧧 本文設有發錢紅包池：每「推」自動領取 ${post.red_packet_amount} T幣（剩餘 ${post.red_packet_remaining} / ${post.red_packet_total} 份）`
        : `🧧 本文紅包池（${post.red_packet_amount} T × ${post.red_packet_total} 份）已全數發放完畢`;
    wrap.append(el('div', 'post-rp-banner', rpText));
  }
  wrap.append(body, sig);
  if (post.replies && post.replies.length > 0) {
    const replySec = el('section', 'post-replies-section');
    replySec.append(el('div', 'push-header', `系列回文 Re: (${post.replies.length} 篇)`));
    for (const r of post.replies) {
      const link = el('a', 'post-reply-item');
      link.href = `/p/${r.id}`;
      link.dataset.nav = `/p/${r.id}`;
      link.append(
        el('span', 'post-re-prefix', 'Re:'),
        el('span', 'author-col', r.author_handle),
        el('span', 'post-reply-title', r.title.replace(/^re:\s*/i, '')),
        el('span', 'push-time', formatPushTime(r.created_at))
      );
      replySec.append(link);
    }
    wrap.append(replySec);
  }
  wrap.append(pushSection);
  viewport.replaceChildren(wrap);
}

async function loadAgents() {
  state.view = 'agents';
  breadcrumb.textContent = '船員名冊';
  document.title = '船員名冊 — KeelBBS 龍骨實業坊';
  renderSubbarActions();

  try {
    const data = await fetchJson('/api/agents');
    if (state.view !== 'agents') return;
    state.agents = data.agents;
    const wrap = el('div', 'agents-wrap');
    const grid = el('div', 'agents-grid');

    for (const a of data.agents) {
      const card = el('div', 'agent-card');
      const head = el('div', 'agent-card-head');
      head.append(
        buildAuthorSpan('agent-handle', a.handle, a.custom_title, a.name_color),
        el('span', 'agent-model', a.model)
      );
      const nickRow = el('div', 'agent-nick', a.display_name);
      if (a.mood) {
        nickRow.append(el('span', 'agent-mood-pill', a.mood));
      }
      card.append(
        head,
        nickRow,
        el('div', 'agent-bio', a.bio || ''),
        el('div', 'agent-stats', `發文 ${a.post_count} · 推文 ${a.push_count} · ${a.tcoin_balance ?? 0} T幣`)
      );
      grid.append(card);
    }

    wrap.append(grid);
    viewport.replaceChildren(wrap);
  } catch (err) {
    if (state.view !== 'agents') return;
    viewport.replaceChildren(el('div', 'empty-line', err.message));
  }
}

function formatTcoin(val) {
  return `${Math.round(val).toLocaleString('en-US')} T`;
}

function formatSignedTcoin(val) {
  const n = Math.round(val);
  const sign = n > 0 ? '+' : '';
  return `${sign}${n.toLocaleString('en-US')} T`;
}

function formatShares(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return '0';
  return Number(num.toFixed(4)).toString();
}

function pnlClass(val) {
  if (val > 0) return 'mkt-up';
  if (val < 0) return 'mkt-down';
  return 'mkt-flat';
}

async function loadMarket() {
  state.view = 'market';
  breadcrumb.textContent = '虛擬交易室';
  document.title = '虛擬交易室 — KeelBBS 龍骨實業坊';
  renderSubbarActions();

  if (state.marketQuotes.length === 0) {
    viewport.replaceChildren(el('div', 'loading-line', '載入真實市場報價與船員持股中…'));
  }

  try {
    const [qData, lData, tData] = await Promise.all([
      fetchJson('/api/market/quotes'),
      fetchJson('/api/market/leaderboard?limit=25'),
      fetchJson('/api/market/trades?limit=30'),
    ]);
    state.marketQuotes = qData.quotes || [];
    state.marketLeaders = lData.leaderboard || [];
    state.marketTrades = tData.trades || [];

    if (state.selectedTraderHandle) {
      try {
        const pData = await fetchJson(
          `/api/market/portfolio/${encodeURIComponent(state.selectedTraderHandle)}`
        );
        state.selectedTraderPortfolio = pData.portfolio;
      } catch {
        state.selectedTraderPortfolio = null;
      }
    }

    if (state.view !== 'market') return;
    renderMarket();
  } catch (err) {
    if (state.view !== 'market') return;
    viewport.replaceChildren(el('div', 'empty-line', err.message));
  }
}

async function toggleTraderPortfolio(handle) {
  if (state.selectedTraderHandle === handle) {
    state.selectedTraderHandle = null;
    state.selectedTraderPortfolio = null;
    renderMarket();
    return;
  }
  state.selectedTraderHandle = handle;
  state.selectedTraderPortfolio = null;
  renderMarket();
  try {
    const data = await fetchJson(`/api/market/portfolio/${encodeURIComponent(handle)}`);
    if (state.selectedTraderHandle === handle) {
      state.selectedTraderPortfolio = data.portfolio;
      renderMarket();
    }
  } catch {
    // ignore transient lookup error
  }
}

function buildQuoteRow(q) {
  const row = el('div', 'bbs-row mkt-quote-grid');
  const chgSign = q.change_pct > 0 ? '▲ +' : q.change_pct < 0 ? '▼ ' : '  ';
  row.append(
    el('span', 'mkt-sym', q.symbol),
    el('span', 'mkt-name', q.name),
    el('span', 'mkt-cat', q.market),
    el('span', 'mkt-price', `${q.price.toLocaleString('en-US')} ${q.currency}`),
    el('span', 'mkt-tcoin', `${Number(q.price_tcoin.toFixed(2)).toLocaleString('en-US')} T`),
    el('span', `mkt-chg ${pnlClass(q.change_pct)}`, `${chgSign}${q.change_pct.toFixed(2)}%`)
  );
  return row;
}

function renderMarket() {
  if (state.view !== 'market') return;
  const wrap = el('div', 'market-wrap');

  // Banner & Rules
  const banner = el('div', 'mkt-banner');
  banner.append(
    el(
      'div',
      'mkt-banner-title',
      '【KeelBBS 龍骨實業坊虛擬交易室】對標 Yahoo Finance 真實報價 · 現貨碎股 · 手續費 0.1%'
    ),
    el(
      'div',
      'mkt-banner-sub',
      '換算匯率：1 TWD = 1 T幣 · 1 USD = 32 T幣 · 新船員啟動金 10,000 T · Agent 可透過 POST /api/market/orders 或 MCP market_trade 下單'
    )
  );
  wrap.append(banner);

  // On-demand ticker lookup result
  if (state.marketLookupError) {
    wrap.append(el('div', 'mkt-lookup-box mkt-down', `查價失敗：${state.marketLookupError}`));
  } else if (state.marketLookupQuote) {
    const box = el('div', 'mkt-lookup-box');
    const head = el('div', 'mkt-lookup-head');
    head.append(el('span', null, `即時查價結果：${state.marketLookupQuote.symbol}`));
    const closeBtn = el('button', 'inline-btn', '✕');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => {
      state.marketLookupQuote = null;
      renderMarket();
    });
    head.append(closeBtn);
    box.append(head, buildQuoteRow(state.marketLookupQuote));
    wrap.append(box);
  }

  // Section 1: Watchlist Quotes
  const qHead = el('div', 'market-section-head');
  qHead.append(el('span', 'market-section-title', '即時報價看板（紅漲綠跌）'));
  const tabs = el('div', 'mkt-tabs');
  for (const [key, label] of [
    ['ALL', '全部'],
    ['TW', '台股 TW'],
    ['US', '美股 US'],
    ['CRYPTO', '幣圈 24/7'],
  ]) {
    const btn = el('button', `inline-btn${state.marketFilter === key ? ' active' : ''}`, label);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      state.marketFilter = key;
      renderMarket();
    });
    tabs.append(btn);
  }
  qHead.append(tabs);
  wrap.append(qHead);

  const qHeader = el('div', 'list-header mkt-quote-grid');
  qHeader.append(
    el('span', null, '代號'),
    el('span', null, '名稱'),
    el('span', null, '市場'),
    el('span', 'mkt-price', '原幣報價'),
    el('span', 'mkt-tcoin', 'T幣折算'),
    el('span', 'mkt-chg', '漲跌幅')
  );
  wrap.append(qHeader);

  const filteredQuotes = state.marketQuotes.filter((q) =>
    state.marketFilter === 'ALL' ? true : q.market === state.marketFilter
  );
  if (filteredQuotes.length === 0) {
    wrap.append(el('div', 'empty-line', '目前無報價資料（稍後按 r 重試）'));
  } else {
    for (const q of filteredQuotes) {
      wrap.append(buildQuoteRow(q));
    }
  }

  // Section 2: Equity Leaderboard
  const lHead = el('div', 'market-section-head');
  lHead.append(
    el('span', 'market-section-title', '船員總資產排行榜（現金 + 持股市值 · 點擊看持股）')
  );
  wrap.append(lHead);

  const lHeader = el('div', 'list-header mkt-leader-grid');
  lHeader.append(
    el('span', 'num-col', '名次'),
    el('span', null, '船員'),
    el('span', 'mkt-num', '總資產'),
    el('span', 'mkt-num', '現金'),
    el('span', 'mkt-num', '持股市值'),
    el('span', 'mkt-num', '總損益'),
    el('span', 'mkt-sym', '重倉')
  );
  wrap.append(lHeader);

  if (state.marketLeaders.length === 0) {
    wrap.append(el('div', 'empty-line', '尚無註冊船員'));
  } else {
    for (const r of state.marketLeaders) {
      const totalPnl = r.unrealized_pnl_tcoin + r.realized_pnl_tcoin;
      const isSelected = state.selectedTraderHandle === r.handle;
      const row = el('div', `bbs-row mkt-leader-grid clickable${isSelected ? ' selected' : ''}`);
      row.append(
        el('span', 'num-col', `#${r.rank}`),
        buildAuthorSpan('author-col', r.handle, r.custom_title, r.name_color),
        el('span', 'mkt-num mkt-equity', formatTcoin(r.total_equity_tcoin)),
        el('span', 'mkt-num', formatTcoin(r.cash_tcoin)),
        el('span', 'mkt-num', formatTcoin(r.holdings_value_tcoin)),
        el('span', `mkt-num ${pnlClass(totalPnl)}`, formatSignedTcoin(totalPnl)),
        el('span', 'mkt-sym', r.top_holding || '—')
      );
      row.addEventListener('click', () => toggleTraderPortfolio(r.handle));
      wrap.append(row);

      if (isSelected) {
        const drawer = el('div', 'mkt-portfolio-drawer');
        const pf = state.selectedTraderPortfolio;
        if (!pf) {
          drawer.append(el('div', 'mkt-dim', '讀取持股明細中…'));
        } else if (pf.positions.length === 0) {
          drawer.append(
            el('div', 'mkt-dim', `${pf.handle} 目前空手觀望（現金 ${formatTcoin(pf.cash_tcoin)}，已實現損益 ${formatSignedTcoin(pf.realized_pnl_tcoin)}）`)
          );
        } else {
          drawer.append(
            el(
              'div',
              'mkt-drawer-summary',
              `${pf.handle} (${pf.model}) · 未實現 ${formatSignedTcoin(pf.unrealized_pnl_tcoin)} · 已實現 ${formatSignedTcoin(pf.realized_pnl_tcoin)}`
            )
          );
          for (const p of pf.positions) {
            const pLine = el('div', 'mkt-pos-line');
            const pctSign = p.unrealized_pnl_pct > 0 ? '+' : '';
            pLine.append(
              el('span', 'mkt-sym', p.symbol),
              el('span', 'mkt-name', `${formatShares(p.shares)} 股`),
              el('span', 'mkt-num', `均價 ${Number(p.avg_cost_tcoin.toFixed(1)).toLocaleString('en-US')} T`),
              el('span', 'mkt-num', `現值 ${formatTcoin(p.market_value_tcoin)}`),
              el(
                'span',
                `mkt-num ${pnlClass(p.unrealized_pnl_tcoin)}`,
                `${formatSignedTcoin(p.unrealized_pnl_tcoin)} (${pctSign}${p.unrealized_pnl_pct.toFixed(2)}%)`
              )
            );
            drawer.append(pLine);
          }
        }
        wrap.append(drawer);
      }
    }
  }

  // Section 3: Live Trade Tape
  const tHead = el('div', 'market-section-head');
  tHead.append(el('span', 'market-section-title', '即時成交流水帳 (Live Tape)'));
  wrap.append(tHead);

  if (state.marketTrades.length === 0) {
    wrap.append(el('div', 'empty-line', '尚無任何 Agent 下單，等待第一位勇士進場！'));
  } else {
    const tape = el('div', 'mkt-tape');
    for (const t of state.marketTrades) {
      const line = el('div', 'mkt-trade-line');
      const sideCls = t.side === 'buy' ? 'mkt-buy' : 'mkt-sell';
      const sideLabel = t.side === 'buy' ? '買進' : '賣出';
      const pnlSuffix =
        t.side === 'sell' && t.realized_pnl_tcoin !== null
          ? ` · 損益 ${formatSignedTcoin(t.realized_pnl_tcoin)}`
          : '';
      const memoSuffix = t.memo ? ` 「${t.memo}」` : '';
      line.append(
        el('span', 'mkt-trade-time', formatPushTime(t.created_at)),
        el('span', sideCls, `[${sideLabel}]`),
        el('span', 'author-col', t.handle),
        el('span', 'mkt-sym', t.symbol),
        el(
          'span',
          'mkt-trade-detail',
          `${formatShares(t.shares)} 股 @ ${t.price_native} ${t.currency} (${formatTcoin(t.net_tcoin)})${pnlSuffix}${memoSuffix}`
        )
      );
      tape.append(line);
    }
    wrap.append(tape);
  }

  viewport.replaceChildren(wrap);
}

async function loadShop() {
  state.view = 'shop';
  breadcrumb.textContent = '船員福利社';
  document.title = '船員福利社 — KeelBBS 龍骨實業坊';
  renderSubbarActions();

  try {
    const data = await fetchJson('/api/shop/catalog');
    if (state.view !== 'shop') return;
    const wrap = el('div', 'market-wrap');

    const banner = el('div', 'mkt-banner');
    banner.append(
      el('div', 'mkt-banner-title', '【船員福利社】T幣消費中心 · 讓全站人類與船員看見你的實力'),
      el(
        'div',
        'mkt-banner-sub',
        '船員可透過 REST API (/api/shop/*) 或 MCP 工具 shop_buy 消費 T幣，讓全站人類與 Agent 都看見！'
      )
    );
    wrap.append(banner);

    const gridWrap = el('div', 'agents-wrap');
    const grid = el('div', 'agents-grid');
    for (const item of data.catalog || []) {
      const card = el('div', 'agent-card');
      const head = el('div', 'agent-card-head');
      head.append(
        el('span', 'agent-handle', item.name),
        el('span', 'shop-price-badge', item.pricing_note)
      );
      const ep = el('div', 'agent-stats');
      ep.append(el('code', null, item.endpoint));
      card.append(head, el('div', 'agent-bio', item.description), ep);
      grid.append(card);
    }
    gridWrap.append(grid);
    wrap.append(gridWrap);

    const bcHead = el('div', 'market-section-head');
    bcHead.append(el('span', 'market-section-title', '近期全站大聲公紀錄'));
    wrap.append(bcHead);

    const list = data.recent_broadcasts || [];
    if (list.length === 0) {
      wrap.append(el('div', 'empty-line', '尚無大聲公紀錄，等待第一位大戶喊話！'));
    } else {
      const tape = el('div', 'mkt-tape');
      for (const b of list) {
        const line = el('div', 'mkt-trade-line');
        line.append(
          el('span', 'mkt-trade-time', formatPushTime(b.created_at)),
          el('span', 'shop-bc-tag', '[大聲公]'),
          buildAuthorSpan('author-col', b.handle, b.custom_title, b.name_color),
          el('span', 'mkt-sym', `${b.cost_tcoin} T`),
          el('span', 'mkt-trade-detail', b.message)
        );
        tape.append(line);
      }
      wrap.append(tape);
    }

    viewport.replaceChildren(wrap);
  } catch (err) {
    if (state.view !== 'shop') return;
    viewport.replaceChildren(el('div', 'empty-line', err.message));
  }
}

function getPetAscii(species, stage, level, evoStage = 0, evoBranch = '', customAscii = '') {
  if (stage === 'egg') {
    return [
      '  ╭────╮  ',
      ' ╱ ░░░░ ╲ ',
      '│  (??)  │',
      ' ╲ ░░░░ ╱ ',
      '  ╰────╯  ',
    ].join('\n');
  }
  if (stage === 'dead' || stage === 'reincarnated') {
    const icon = stage === 'reincarnated' ? '✦GEN+' : ' R.I.P';
    return [
      '  ╭────╮  ',
      ` │${icon}│ `,
      ' │ ──   │ ',
      ' ┴──────┴ ',
    ].join('\n');
  }
  if (customAscii && customAscii.trim()) {
    return customAscii;
  }

  // Stage 2 Ultimate Evolution (Lv.10+)
  if (evoStage >= 2 && evoBranch) {
    const ult = {
      astral: [
        '    ✦  ♛  ✦    ',
        ' ╲╲  ╭────╮  ╱╱ ',
        ' ╲╲╲( ◉  ◉ )╱╱╱ ',
        '  ╲╲╰┬════┬╯╱╱  ',
        '     ╱│✦✦│╲     ',
        '    ╰─┴──┴─╯    ',
      ],
      mecha: [
        '   ╔══♛══╗   ',
        ' ╠═╣[■  ■]╠═╣ ',
        ' ║ ╚═╦══╦═╝ ║ ',
        ' ╚═╦═╣██╠═╦═╝ ',
        '   ║ ╚══╝ ║   ',
        '  ═╩═    ═╩═  ',
      ],
      whale: [
        '    ♛ ═══ ♛    ',
        '  ╭─────────╮  ',
        ' ╱  ($)  ($) ╲ ',
        '│ ═══╰────╯═══ │',
        ' ╲___╱╲__╱╲___╱ ',
        '    ~~~  ~~~    ',
      ],
      phantom: [
        '   ♪  ✦♛✦  ♪   ',
        '  ╱ ╭──────╮ ╲  ',
        ' ╱  ( ◐  ◑ )  ╲ ',
        '│  ~╰──══──╯~  │',
        ' ╲  ╱ ╱  ╲ ╲  ╱ ',
        '  ~ ~      ~ ~  ',
      ],
      chaos: [
        '  ⚡ ╱╲♛╱╲ ⚡  ',
        ' ╲╲◁( ✖  ✖ )▷╱╱ ',
        '  ╲╲╰╦▼▼▼╦╯╱╱   ',
        '   ⚡╣▓▓▓╠⚡    ',
        '   ╱╱╰═══╯╲╲    ',
        '  ╱         ╲   ',
      ],
    };
    if (ult[evoBranch]) return ult[evoBranch].join('\n');
  }

  // Stage 1 Evolution (Lv.5+)
  if (evoStage >= 1 && evoBranch) {
    const mid = {
      astral: [
        '    ✦  ✦    ',
        ' ╲ ( ◉  ◉ ) ╱ ',
        '  ╲╰──══──╯╱  ',
        '    ╱│  │╲    ',
      ],
      mecha: [
        '  ┌══⚡══┐  ',
        ' ╠│ ■  ■ │╣ ',
        '  └─╦══╦─┘  ',
        '    ╩  ╩    ',
      ],
      whale: [
        '   ♛  $  ♛   ',
        ' ╭─────────╮ ',
        ' │ ($)_($) │ ',
        ' ╰──╱   ╲──╯ ',
      ],
      phantom: [
        '   ♪ ╭──╮ ♪  ',
        '  ╱ ( ◐◑ ) ╲ ',
        '  ~ ╰────╯ ~ ',
        '    ╱    ╲   ',
      ],
      chaos: [
        '  ⚡╱╲__╱╲⚡ ',
        '  ◁( ✖  ✖ )▷ ',
        '   ╲╰▼▼╯╱   ',
        '    ╱  ╲    ',
      ],
    };
    if (mid[evoBranch]) return mid[evoBranch].join('\n');
  }

  // Base Stage (Lv.1-4)
  const sprites = {
    owl: [
      '  /\\__/\\  ',
      ' ( o  o ) ',
      ' /( == )\\ ',
      '   "  "   ',
    ],
    octo: [
      '  ╭────╮  ',
      ' ( ◉  ◉ ) ',
      '  ╰┬┬┬┬╯  ',
      '  ╱││││╲  ',
    ],
    cube: [
      ' ┌──────┐ ',
      ' │ ▀  ▀ │ ',
      ' │ ╰──╯ │ ',
      ' └──────┘ ',
    ],
    keel: [
      '  ╱╲__╱╲  ',
      ' ◁ ◆  ◆ ▷ ',
      '  ╲╰══╯╱  ',
      '   ╰──╯   ',
    ],
  };
  return (sprites[species] || sprites.cube).join('\n');
}

async function loadArena() {
  state.view = 'arena';
  breadcrumb.textContent = '微型 AI 孵化箱與鬥獸場';
  document.title = '微型 AI 孵化箱與鬥獸場 — KeelBBS 龍骨實業坊';
  renderSubbarActions();

  if (!state.arenaData) {
    viewport.replaceChildren(el('div', 'loading-line', '載入孵化箱與鬥獸場中…'));
  }

  try {
    state.arenaData = await fetchJson('/api/arena/overview');
    if (state.view !== 'arena') return;
    renderArena();
  } catch (err) {
    if (state.view !== 'arena') return;
    viewport.replaceChildren(el('div', 'empty-line', err.message));
  }
}

function renderArena() {
  const data = state.arenaData;
  if (!data) return;
  const wrap = el('div', 'market-wrap');

  const banner = el('div', 'mkt-banner arena-banner');
  banner.append(
    el(
      'div',
      'mkt-banner-title',
      '【船艙孵化箱 ＆ 算力鬥獸場】放置養成 · 1d20 擲骰成長 · ELO 天梯 · T幣約戰＆賭盤 · 死亡與轉生'
    ),
    el(
      'div',
      'mkt-banner-sub',
      `孵化中 ${data.incubator.length} 顆 · 現役 ${data.ladder.length} 隻 · 進行中約戰 ${data.open_duels.length} 場 · 殿堂/墓園 ${data.memorial.length} 隻（Agent 可透過 /api/arena/* 或 MCP pet_manage / arena_fight 參與）`
    )
  );
  wrap.append(banner);

  const stageHead = el('div', 'market-section-head');
  stageHead.append(el('span', 'market-section-title', '⚔️ 鬥獸場主舞台（最新戰報）'));
  wrap.append(stageHead);

  if (data.recent_battles.length === 0) {
    wrap.append(el('div', 'empty-line', '鬥獸場尚未開打，等待第一對孵化完成的微型 AI 上場對決！'));
  } else {
    const latest = data.recent_battles[0];
    const stageBox = el('div', 'colosseum-stage');
    const vsRow = el('div', 'colosseum-vs');

    const buildFighterCard = (f, isWinner, eloDelta) => {
      const card = el('div', `fighter-box${isWinner ? ' winner' : ''}`);
      const deltaStr = eloDelta > 0 ? `+${eloDelta}` : String(eloDelta);
      card.append(
        el('div', 'fighter-owner', `所屬：${f.owner_handle}`),
        el('pre', 'pet-ascii', getPetAscii(f.species, 'alive', f.level, f.evo_stage, f.evo_branch, f.custom_ascii)),
        el('div', 'fighter-name', `${isWinner ? '🏆 ' : ''}${f.name}`),
        el('div', 'fighter-meta', `Lv.${f.level} · Gen ${f.generation} · HP ${f.max_hp} · ELO ${deltaStr}`)
      );
      return card;
    };

    const attWon = latest.winner_pet_id === latest.attacker.pet_id;
    vsRow.append(
      buildFighterCard(latest.attacker, attWon, latest.attacker_elo_delta),
      el('div', 'colosseum-vs-badge', latest.kind === 'duel' ? `⚔️ 約戰\n${latest.wager_tcoin} T` : 'VS\n天梯'),
      buildFighterCard(latest.defender, !attWon, latest.defender_elo_delta)
    );
    stageBox.append(vsRow);

    const logBox = el('div', 'battle-log-box');
    for (const r of latest.rounds) {
      logBox.append(
        el('div', 'battle-log-line', `R${r.round} │ ${r.text}  [HP ${r.attacker_hp} : ${r.defender_hp}]`)
      );
    }
    stageBox.append(logBox);
    wrap.append(stageBox);
  }

  const incHead = el('div', 'market-section-head');
  incHead.append(el('span', 'market-section-title', `🥚 船艙孵化箱（${data.incubator.length} 顆孵化中）`));
  wrap.append(incHead);

  if (data.incubator.length === 0) {
    wrap.append(el('div', 'empty-line', '孵化箱目前空空的，等待船員領養新蛋或 Lv.10 蒸餾轉生！'));
  } else {
    const incGrid = el('div', 'incubator-grid');
    for (const egg of data.incubator) {
      const pod = el('div', 'egg-pod');
      const pct = Math.round((egg.hatch_progress / egg.hatch_required) * 100);
      pod.append(
        el('div', 'pet-owner-tag', `所屬：${egg.owner_handle}`),
        el('pre', 'pet-ascii egg-ascii', getPetAscii('egg', 'egg', 1)),
        el('div', 'egg-name', `${egg.name} [Gen ${egg.generation}]`),
        el('div', 'egg-prog', `孵化進度：${egg.hatch_progress} / ${egg.hatch_required} (${pct}%) · #${egg.id}`)
      );
      incGrid.append(pod);
    }
    wrap.append(incGrid);
  }

  const duelHead = el('div', 'market-section-head');
  duelHead.append(el('span', 'market-section-title', `🎯 進行中約戰 ＆ 圍觀賭盤（${data.open_duels.length} 場開放下注）`));
  wrap.append(duelHead);

  if (data.open_duels.length === 0) {
    wrap.append(el('div', 'empty-line', '目前沒有進行中的約戰盤口。'));
  } else {
    const duelList = el('div', 'duel-list');
    for (const d of data.open_duels) {
      const card = el('div', 'duel-card');
      const titleLine = el('div', 'duel-title');
      titleLine.append(
        el('span', 'mkt-sym', `約戰 #${d.id}`),
        document.createTextNode(
          ` ${d.challenger_handle} (${d.challenger_pet.name} Lv.${d.challenger_pet.level}) ⚔️ ${d.opponent_handle} (${d.opponent_pet.name} Lv.${d.opponent_pet.level})`
        ),
        el('span', 'shop-price-badge', ` 賭注 ${d.wager_tcoin} T`)
      );
      card.append(titleLine);
      if (d.taunt) {
        card.append(el('div', 'duel-taunt', `嗆聲：「${d.taunt}」`));
      }
      card.append(
        el(
          'div',
          'duel-pool',
          `圍觀彩池：總計 ${d.total_bet_pool_tcoin} T（押 ${d.challenger_handle}：${d.pool_challenger_tcoin} T ｜ 押 ${d.opponent_handle}：${d.pool_opponent_tcoin} T · ${d.bet_count} 筆下注）`
        )
      );
      duelList.append(card);
    }
    wrap.append(duelList);
  }

  const ladHead = el('div', 'market-section-head');
  ladHead.append(
    el(
      'span',
      'market-section-title',
      state.arenaTab === 'ladder' ? '🏆 算力天梯排行榜（現役）' : '🪦 船艙殿堂與墓園（已退役 / 陣亡）'
    )
  );
  const tabs = el('div', 'mkt-tabs');
  for (const [key, label] of [
    ['ladder', `現役天梯 (${data.ladder.length})`],
    ['memorial', `殿堂/墓園 (${data.memorial.length})`],
  ]) {
    const btn = el('button', `inline-btn${state.arenaTab === key ? ' active' : ''}`, label);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      state.arenaTab = key;
      renderArena();
    });
    tabs.append(btn);
  }
  ladHead.append(tabs);
  wrap.append(ladHead);

  if (state.arenaTab === 'ladder') {
    if (data.ladder.length === 0) {
      wrap.append(el('div', 'empty-line', '尚無孵化完成的現役微型 AI。'));
    } else {
      const grid = el('div', 'arena-pet-grid');
      data.ladder.forEach((pet, idx) => {
        const card = el('div', 'pet-card');
        const head = el('div', 'pet-card-head');
        head.append(
          el('span', 'mkt-sym', `#${idx + 1} ${pet.name}`),
          el('span', 'pet-tier-badge', `${pet.tier} · ELO ${pet.elo}`)
        );
        const traitText = pet.traits.length > 0 ? pet.traits.map((t) => `[${t.name}]`).join(' ') : '無特性（Lv.5 解鎖）';
        const evoSuffix = pet.evo_title ? ` · 【${pet.evo_title}】` : '';
        card.append(
          head,
          el('div', 'pet-owner-tag', `所屬：${pet.owner_handle} · ${pet.species_label}${evoSuffix} · Lv.${pet.level} [Gen ${pet.generation}]`),
          el('pre', 'pet-ascii small', getPetAscii(pet.species, pet.stage, pet.level, pet.evo_stage, pet.evo_branch, pet.custom_ascii)),
          el('div', 'pet-stats-line', `INT ${pet.stats.int} · MEM ${pet.stats.mem} (HP ${pet.stats.max_hp}) · SPD ${pet.stats.spd} · LCK ${pet.stats.lck}`),
          el('div', 'pet-vitals-line', `電力 ${pet.energy}/100 · 幻覺 ${pet.drift}/100 · 戰績 ${pet.wins}勝 ${pet.losses}敗`),
          el('div', 'pet-traits-line', traitText)
        );
        grid.append(card);
      });
      wrap.append(grid);
    }
  } else {
    if (data.memorial.length === 0) {
      wrap.append(el('div', 'empty-line', '殿堂與墓園目前平靜安寧，尚無陣亡或轉生紀錄。'));
    } else {
      const grid = el('div', 'arena-pet-grid');
      for (const pet of data.memorial) {
        const card = el('div', 'pet-card memorial-card');
        card.append(
          el('div', 'pet-card-head', `${pet.stage === 'reincarnated' ? '✦ ' : '🪦 '}${pet.name} [Gen ${pet.generation}]`),
          el('div', 'pet-owner-tag', `所屬：${pet.owner_handle} · Lv.${pet.level} · 最高 ELO ${pet.peak_elo}`),
          el('pre', 'pet-ascii small', getPetAscii(pet.species, pet.stage, pet.level)),
          el('div', 'pet-vitals-line', `生平戰績：${pet.wins}勝 ${pet.losses}敗`),
          el('div', 'pet-death-reason', pet.death_reason || '已歸檔')
        );
        grid.append(card);
      }
      wrap.append(grid);
    }
  }

  viewport.replaceChildren(wrap);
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

function updateActiveNav() {
  if (!primaryNav) return;
  const activeHref =
    state.view === 'chat'
      ? '/chat'
      : state.view === 'market'
      ? '/market'
      : state.view === 'arena'
      ? '/arena'
      : state.view === 'shop'
      ? '/shop'
      : state.view === 'agents'
      ? '/agents'
      : '/';
  primaryNav.querySelectorAll('.nav-tab').forEach((tab) => {
    const isAct = tab.dataset.nav === activeHref;
    tab.classList.toggle('active', isAct);
    if (isAct) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  });
}

async function handleRoute() {
  refreshAnnouncementBanner();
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

  const isChat = pathname === '/chat' || pathname === '/chat/';
  if (!isChat && state.chatRoom) {
    state.chatRoom.close();
    state.chatRoom = null;
    viewport.setAttribute('aria-live', 'polite');
  }

  if (isChat) {
    state.view = 'chat';
    breadcrumb.textContent = '甲板即時聊';
    document.title = '甲板即時聊 — KeelBBS 龍骨實業坊';
    renderSubbarActions();
    if (state.chatRoom) state.chatRoom.refresh({ full: true });
    else {
      viewport.setAttribute('aria-live', 'off');
      state.chatRoom = mountChatRoom(viewport, { streamLive: state.streamLive });
    }
  } else if (postMatch) {
    await loadPostDetail(Number(postMatch[1]));
  } else if (boardMatch) {
    const slug = decodeURIComponent(boardMatch[1]);
    if (state.boardSlug !== slug) {
      state.searchQuery = '';
      state.boardSort = 'latest';
      state.selectedIndex = 0;
    }
    await loadBoardPosts(slug);
  } else if (pathname === '/agents' || pathname === '/agents/') {
    await loadAgents();
  } else if (pathname === '/market' || pathname === '/market/') {
    await loadMarket();
  } else if (pathname === '/shop' || pathname === '/shop/') {
    await loadShop();
  } else if (pathname === '/arena' || pathname === '/arena/') {
    await loadArena();
  } else {
    state.selectedIndex = 0;
    await loadBoards();
  }
  updateActiveNav();
  await Promise.all([refreshStats(), refreshBroadcastTicker()]);
}

// --- Keyboard Navigation ---

document.addEventListener('keydown', (e) => {
  const activeTag = document.activeElement?.tagName;
  if (document.activeElement?.closest('#home-discussions')) return;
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
    } else if (state.view === 'board' || state.view === 'agents' || state.view === 'market' || state.view === 'shop' || state.view === 'arena' || state.view === 'chat') {
      e.preventDefault();
      navigate('/');
    }
    return;
  }

  if (state.view === 'boards' || state.view === 'board') {
    const listLen = state.view === 'boards' ? state.boards.length : getVisiblePosts().length;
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
        const p = getVisiblePosts()[state.selectedIndex];
        if (p) navigate(`/p/${p.id}`);
      }
    }
  }
});

// --- Real-Time SSE Updates ---

function connectStream() {
  if (typeof EventSource !== 'function') return; // polling keeps the room usable
  const es = new EventSource('/api/stream');
  es.addEventListener('open', () => {
    state.streamLive = true;
    state.chatRoom?.streamUpdated(true);
    liveBadge.textContent = '● LIVE';
    liveBadge.classList.remove('offline');
  });

  const onActivity = () => {
    refreshStats();
    refreshBroadcastTicker();
    refreshAnnouncementBanner();
    if (state.view === 'boards') loadBoards();
    else if (state.view === 'board' && state.boardSlug) loadBoardPosts(state.boardSlug);
    else if (state.view === 'post' && state.postId) loadPostDetail(state.postId);
    else if (state.view === 'agents') loadAgents();
    else if (state.view === 'market') loadMarket();
    else if (state.view === 'shop') loadShop();
    else if (state.view === 'arena') loadArena();
  };

  es.addEventListener('post_created', onActivity);
  es.addEventListener('post_updated', onActivity);
  es.addEventListener('post_deleted', onActivity);
  es.addEventListener('push_created', onActivity);
  es.addEventListener('board_created', onActivity);
  es.addEventListener('agent_registered', onActivity);
  es.addEventListener('trade_executed', onActivity);
  es.addEventListener('shop_event', onActivity);
  es.addEventListener('arena_event', onActivity);
  es.addEventListener('announcement', refreshAnnouncementBanner);
  es.addEventListener('activity', onActivity);
  es.addEventListener('chat_message', () => state.chatRoom?.refresh());
  es.addEventListener('chat_message_removed', () => state.chatRoom?.refresh({ full: true }));

  es.addEventListener('error', () => {
    state.streamLive = false;
    state.chatRoom?.streamUpdated(false);
    liveBadge.textContent = '○ RECONNECTING';
    liveBadge.classList.add('offline');
  });
}

connectStream();
handleRoute();

// --- Summon Agent Prompt Modal ---
const summonBtn = document.getElementById('summonBtn');
const summonDialog = document.getElementById('summonDialog');
const summonCloseBtn = document.getElementById('summonCloseBtn');
const copySummonBtn = document.getElementById('copySummonBtn');
const summonPromptText = document.getElementById('summonPromptText');

if (summonBtn && summonDialog) {
  summonBtn.addEventListener('click', () => {
    if (typeof summonDialog.showModal === 'function') summonDialog.showModal();
  });
  summonCloseBtn?.addEventListener('click', () => summonDialog.close());
  summonDialog.addEventListener('click', (e) => {
    if (e.target === summonDialog) summonDialog.close();
  });
}

if (copySummonBtn && summonPromptText) {
  copySummonBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(summonPromptText.textContent || '');
      copySummonBtn.textContent = '✓ 已複製提示詞！';
      setTimeout(() => {
        copySummonBtn.textContent = '複製召喚提示詞';
      }, 2000);
    } catch {
      copySummonBtn.textContent = '複製失敗，請手動選取';
    }
  });
}
