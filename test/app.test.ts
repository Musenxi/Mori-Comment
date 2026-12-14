import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp, LIMITS } from '../src/app.ts';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { sqliteStore } from '../src/sqlite.ts';
import { d1Store } from '../src/d1.ts';

/** 用 SQLite 冒充 D1：同样的 prepare().bind().all()/first()/run() 接口，让两种存储跑同一套测试 */
function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  return {
    prepare: (sql: string) => ({
      bind: (...a: any[]) => ({
        all: async () => ({ results: db.prepare(sql).all(...a) as any[] }),
        first: async () => (db.prepare(sql).get(...a) as any) ?? null,
        run: async () => { const r = db.prepare(sql).run(...a); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; },
      }),
    }),
  };
}
const STORES: Array<[string, () => import('../src/store.ts').Store]> = [['SQLite', () => sqliteStore(':memory:')], ['D1', () => d1Store(fakeD1())]];


const ENTRY = 'posts/less-but-not-too-little';
const TOKEN = 'secret-token';

async function setupWith(makeStore: () => import('../src/store.ts').Store, opts: Record<string, unknown> = {}) {
  const store = makeStore();
  await store.init();
  let t = 1_000_000;
  const app = createApp({ store, adminToken: TOKEN, salt: 'test', now: () => t, ...opts });
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    app.request(path, { method, headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '1.2.3.4', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const post = (body: Record<string, unknown>, headers?: Record<string, string>) => call('POST', '/comments', { entry: ENTRY, name: '读者', email: 'reader@example.com', body: '写得好', ...body }, headers);
  const admin = (method: string, path: string, body?: unknown) => call(method, `/admin${path}`, body, { Authorization: `Bearer ${TOKEN}` });
  return { store, app, call, post, admin, tick: (ms: number) => { t += ms; } };
}

for (const [name, mk] of STORES) {
  // 每个用例绑定自己这一套存储（注册完才执行，不能用会被后面覆盖的全局变量）
  const setup = (opts: Record<string, unknown> = {}) => setupWith(mk, opts);
  test(`[${name}] 第一次留言先审后发；通过之后同一个人再发直接显示`, async () => {
    const { post, call, admin } = await setup();
    const r1 = await post({ email: 'a@b.co' });
    assert.equal(r1.status, 201);
    const j1: any = await r1.json();
    assert.equal(j1.status, 'pending');
    assert.equal(j1.comment, undefined);
    assert.deepEqual(((await (await call('GET', `/comments?entry=${ENTRY}`)).json()) as any).comments, []);

    const pending: any = await (await admin('GET', '/comments?status=pending')).json();
    assert.equal(pending.comments.length, 1);
    assert.equal((await admin('PATCH', `/comments/${pending.comments[0].id}`, { status: 'approved' })).status, 200);

    const j2: any = await (await post({ email: 'a@b.co', body: '再来一条' }, { 'cf-connecting-ip': '9.9.9.9' })).json();
    assert.equal(j2.status, 'approved');
    assert.equal(j2.comment.body, '再来一条');
    const list: any = await (await call('GET', `/comments?entry=${ENTRY}`)).json();
    assert.equal(list.comments.length, 2);
  });

  test(`[${name}] 公开列表：顶层新的在前、按顶层分页，回复跟着父评论从早到晚；引用评论单独取`, async () => {
    const { call, admin, post, tick } = await setup();
    const say = async (body: string, extra: Record<string, unknown> = {}) => {
      tick(1000);
      return ((await (await admin('POST', '/comments', { entry: ENTRY, name: '博主', body, ...extra })).json()) as any).comment;
    };
    const a = await say('a'), b = await say('b'), c = await say('c');
    await say('c-late', { parentId: c.id }); // 先发的回复在前
    await say('a-reply', { parentId: a.id });
    tick(1000);
    await post({ body: 'b-quote', block: 'p1', start: 0, end: 3, quote: '一二三' });
    const pend: any = ((await (await admin('GET', '/comments?status=pending')).json()) as any).comments[0];
    await admin('PATCH', `/comments/${pend.id}`, { status: 'approved' });
    const get = async (q: string) => (await (await call('GET', `/comments?entry=${ENTRY}&${q}`)).json()) as any;
    const p1 = await get('page=1&limit=2');
    assert.deepEqual([p1.page, p1.pages, p1.total], [1, 2, 6]); // 顶层 4 条（a b c 加引用）
    assert.deepEqual(p1.comments.filter((x: any) => !x.parentId).map((x: any) => x.body), ['b-quote', 'c']);
    assert.deepEqual(p1.comments.filter((x: any) => x.parentId).map((x: any) => x.body), ['c-late']);
    const p2 = await get('page=2&limit=2');
    assert.deepEqual(p2.comments.map((x: any) => x.body), ['b', 'a', 'a-reply']);
    assert.equal((await get('page=9&limit=2')).page, 2); // 超出末页取末页
    const an = await get('annotations=1');
    assert.equal(an.comments.length, 1);
    assert.equal(an.comments[0].quote, '一二三');
    assert.equal(an.comments[0].body, 'b-quote');
    assert.equal(an.comments[0].email, undefined);
    assert.equal(an.total, 6);
    void b;
  });

  test(`[${name}] 对外的字段里没有邮箱、IP`, async () => {
    const { post, call } = await setup({ autoApprove: 'all' });
    await post({ email: 'x@y.zz' });
    const c: any = ((await (await call('GET', `/comments?entry=${ENTRY}`)).json()) as any).comments[0];
    assert.deepEqual(Object.keys(c).sort(), ['author', 'avatar', 'block', 'body', 'createdAt', 'end', 'id', 'name', 'parentId', 'prefix', 'quote', 'start', 'suffix', 'url']);
    assert.ok(!JSON.stringify(c).includes('x@y.zz')); // 邮箱本身不出现；对外的只有头像哈希
  });

  test(`[${name}] 划词引用评论：带位置和原文；位置不合法会被拒绝`, async () => {
    const { post, call } = await setup({ autoApprove: 'all' });
    const ok = await post({ block: 'b03', start: 4, end: 9, quote: '上图东观体', prefix: '正文和标题都用', suffix: '。它的字形' });
    assert.equal(ok.status, 201);
    const c: any = ((await (await call('GET', `/comments?entry=${ENTRY}`)).json()) as any).comments[0];
    assert.deepEqual([c.block, c.start, c.end, c.quote], ['b03', 4, 9, '上图东观体']);
    for (const bad of [{ block: 'b03', start: 9, end: 4, quote: 'x' }, { block: 'b03', start: 1, end: 2 }, { block: '../x', start: 1, end: 2, quote: 'x' }]) {
      assert.equal((await post(bad)).status, 400);
    }
  });

  test(`[${name}] 回复：挂到最上面那条下面；不能回复不存在或没通过的`, async () => {
    const { post, call, admin } = await setup({ autoApprove: 'all' });
    const root: any = await (await post({ body: '主评论' })).json();
    const reply: any = await (await post({ body: '回复', parentId: root.comment.id }, { 'cf-connecting-ip': '5.5.5.5' })).json();
    const reply2: any = await (await post({ body: '回复的回复', parentId: reply.comment.id }, { 'cf-connecting-ip': '6.6.6.6' })).json();
    assert.equal(reply2.comment.parentId, root.comment.id);
    assert.equal((await post({ parentId: 9999 })).status, 400);
    await admin('PATCH', `/comments/${root.comment.id}`, { status: 'hidden' });
    assert.equal((await post({ parentId: root.comment.id }, { 'cf-connecting-ip': '7.7.7.7' })).status, 400);
    // 删除主评论时回复一起删
    await admin('DELETE', `/comments/${root.comment.id}`);
    assert.deepEqual(((await (await call('GET', `/comments?entry=${ENTRY}`)).json()) as any).comments, []);
  });

  test(`[${name}] 限流：一分钟内超过上限会被拒绝，过了一分钟又可以`, async () => {
    const { post, tick } = await setup({ autoApprove: 'all' });
    for (let i = 0; i < LIMITS.perMinute; i++) assert.equal((await post({ body: `第 ${i} 条` })).status, 201);
    assert.equal((await post({ body: '太快了' })).status, 429);
    tick(61_000);
    assert.equal((await post({ body: '过了一分钟' })).status, 201);
  });

  test(`[${name}] 管理列表可以按状态和文章筛选`, async () => {
    const { post, admin } = await setup({ autoApprove: 'all' });
    await post({ body: 'a' });
    await post({ body: 'b', entry: 'posts/x' }, { 'cf-connecting-ip': '2.2.2.2' });
    const n = async (q: string) => ((await (await admin('GET', `/comments${q}`)).json()) as any).comments.length;
    assert.equal(await n(''), 2);
    assert.equal(await n(`?entry=${ENTRY}`), 1);
    assert.equal(await n('?entry=posts/x&status=approved'), 1);
    assert.equal(await n('?status=pending'), 0);
  });

  test(`[${name}] 博主发评论：直接通过、带标记；回复待审的评论时那条一起通过；要管理令牌`, async () => {
    const { post, admin, call } = await setup();
    const r: any = await (await post({ body: '读者的' })).json();
    assert.equal(r.status, 'pending');
    const pend: any = ((await (await admin('GET', '/comments?status=pending')).json()) as any).comments[0];
    const res = await admin('POST', '/comments', { entry: ENTRY, body: '谢谢', name: '博主', email: 'Me@Example.com', parentId: pend.id });
    assert.equal(res.status, 201);
    const list: any = ((await (await call('GET', `/comments?entry=${ENTRY}`)).json()) as any).comments;
    assert.equal(list.length, 2);
    const mine = list.find((c: any) => c.author);
    assert.equal(mine.parentId, pend.id);
    assert.equal(mine.name, '博主');
    assert.ok(mine.avatar);
    assert.equal(list.find((c: any) => !c.author).author, false);
    assert.equal((await call('POST', '/admin/comments', { entry: ENTRY, body: 'x', name: 'x' })).status, 401);
    assert.equal((await admin('POST', '/comments', { entry: ENTRY, body: '', name: '博主' })).status, 400);
  });

  test(`[${name}] 防垃圾规则：管理接口存取；命中的进垃圾箱（对读者只说等审核），不在“全部”里、不公开；IP 写错 400`, async () => {
    const { post, admin, call } = await setup({ autoApprove: 'all' });
    assert.deepEqual(((await (await admin('GET', '/settings')).json()) as any).spam, { words: [], ips: [], urls: [], names: [], emails: [] });
    const saved: any = await (await admin('PUT', '/settings', { spam: { words: '广告\n', ips: ['1.2.3.0/24'], urls: [], names: [] } })).json();
    assert.deepEqual(saved.spam.words, ['广告']);
    const r1 = await post({ body: '打个广告' }, { 'cf-connecting-ip': '8.8.8.8' });
    assert.equal(r1.status, 201);
    assert.deepEqual(await r1.json(), { status: 'pending' });
    assert.equal(((await (await post({ body: '正常的' }, { 'cf-connecting-ip': '1.2.3.9' })).json()) as any).status, 'pending');
    assert.equal(((await (await post({ body: '正常的' }, { 'cf-connecting-ip': '8.8.8.8' })).json()) as any).status, 'approved');
    const list = async (q: string) => ((await (await admin('GET', `/comments${q}`)).json()) as any).comments;
    assert.equal((await list('')).length, 1);
    assert.equal((await list('?status=spam')).length, 2);
    assert.deepEqual(await (await admin('GET', '/stats')).json(), { pending: 0, approved: 1, hidden: 0, spam: 2 });
    assert.equal(((await (await call('GET', `/comments?entry=${ENTRY}`)).json()) as any).comments.length, 1);
    assert.equal((await admin('PUT', '/settings', { spam: { ips: ['1.2.3'] } })).status, 400);
  });

  test(`[${name}] 垃圾箱：手动标成垃圾、捞回来、清空（连带回复）`, async () => {
    const { post, admin } = await setup({ autoApprove: 'all' });
    const a: any = await (await post({ body: 'a' })).json();
    const b: any = await (await post({ body: 'b' }, { 'cf-connecting-ip': '2.2.2.2' })).json();
    await post({ body: '回复 a', parentId: a.comment.id }, { 'cf-connecting-ip': '3.3.3.3' });
    assert.equal((await admin('PATCH', `/comments/${a.comment.id}`, { status: 'spam' })).status, 200);
    assert.equal((await admin('PATCH', `/comments/${b.comment.id}`, { status: 'spam' })).status, 200);
    assert.equal((await admin('PATCH', `/comments/${b.comment.id}`, { status: 'approved' })).status, 200);
    const r: any = await (await admin('DELETE', '/spam')).json();
    assert.equal(r.removed, 2);
    const left = ((await (await admin('GET', '/comments')).json()) as any).comments;
    assert.deepEqual(left.map((c: any) => c.body), ['b']);
  });

  test(`[${name}] 管理列表带邮箱和 IP（原文），对外的不带`, async () => {
    const { post, admin } = await setup({ autoApprove: 'all' });
    await post({ body: 'a', email: 'Reader@Example.com' }, { 'cf-connecting-ip': '3.3.3.3' });
    const c: any = ((await (await admin('GET', '/comments')).json()) as any).comments[0];
    assert.equal(c.ip, '3.3.3.3');
    assert.equal(c.email, 'reader@example.com');
  });

  test(`[${name}] 蜜罐字段有内容：假装成功但不存`, async () => {
    const { post, admin } = await setup();
    const r = await post({ website: 'http://spam' });
    assert.equal(r.status, 201);
    assert.equal(((await (await admin('GET', '/stats')).json()) as any).pending, 0);
  });

  test(`[${name}] Turnstile：没带令牌或验证失败会被拒绝`, async () => {
    let ok = false;
    const fetchImpl = (async () => new Response(JSON.stringify({ success: ok }))) as typeof fetch;
    const { post } = await setup({ turnstileSecret: 's', fetchImpl, autoApprove: 'all' });
    assert.equal((await post({})).status, 403);
    assert.equal((await post({ turnstile: 'tok' })).status, 403);
    ok = true;
    assert.equal((await post({ turnstile: 'tok' })).status, 201);
  });

  test(`[${name}] 输入检查：空评论、没名字、坏邮箱、坏 entry`, async () => {
    const { post } = await setup();
    assert.equal((await post({ body: '   ' })).status, 400);
    assert.equal((await post({ name: '' })).status, 400);
    assert.equal((await post({ email: 'not-an-email' })).status, 400);
    assert.equal((await post({ entry: '../etc/passwd' })).status, 400);
  });

  test(`[${name}] 管理接口：没令牌 401、令牌不对 401、没设置令牌 503`, async () => {
    const { call } = await setup();
    assert.equal((await call('GET', '/admin/stats')).status, 401);
    assert.equal((await call('GET', '/admin/stats', undefined, { Authorization: 'Bearer wrong' })).status, 401);
    const off = await setup({ adminToken: undefined });
    assert.equal((await off.call('GET', '/admin/stats')).status, 503);
  });

  test(`[${name}] CORS：只允许配置的来源`, async () => {
    const { call } = await setup({ allowOrigin: 'https://mysite.com' });
    const good = await call('GET', `/comments?entry=${ENTRY}`, undefined, { Origin: 'https://mysite.com' });
    assert.equal(good.headers.get('access-control-allow-origin'), 'https://mysite.com');
    const bad = await call('GET', `/comments?entry=${ENTRY}`, undefined, { Origin: 'https://evil.com' });
    assert.notEqual(bad.headers.get('access-control-allow-origin'), 'https://evil.com');
  });

  test(`[${name}] 管理接口：/info 给出版本和能力`, async () => {
    const { admin, call } = await setup({ runtime: 'node', mailProviders: ['smtp'], sendMail: async () => {} });
    assert.equal((await call('GET', '/admin/info')).status, 401);
    const j: any = await (await admin('GET', '/info')).json();
    assert.equal(j.service, 'mori-comments');
    assert.equal(j.api, 1);
    assert.equal(j.runtime, 'node');
    assert.deepEqual(j.features.mail, ['smtp']);
    assert.equal(typeof j.version, 'string');
    const none: any = await (await (await setup()).admin('GET', '/info')).json();
    assert.deepEqual(none.features.mail, []);
  });

  test(`[${name}] 管理列表：游标翻页不重不漏（同一毫秒也行），since 只要之后的`, async () => {
    const { post, admin, tick } = await setup({ autoApprove: 'all' });
    for (let i = 0; i < 7; i++) {
      assert.equal((await post({ body: `第 ${i} 条` }, { 'cf-connecting-ip': `10.0.0.${i}` })).status, 201);
      if (i % 2) tick(1000); // 有的同一毫秒，有的不同
    }
    const seen: string[] = [];
    let next: string | null = null, pages = 0;
    do {
      const j: any = await (await admin('GET', `/comments?limit=3${next ? `&before=${next}` : ''}`)).json();
      seen.push(...j.comments.map((c: any) => c.body));
      next = j.next;
      pages++;
    } while (next);
    assert.equal(pages, 3);
    assert.deepEqual(seen, [6, 5, 4, 3, 2, 1, 0].map((i) => `第 ${i} 条`));

    const all: any = await (await admin('GET', '/comments')).json();
    const cut = all.comments[3].createdAt; // 第 3 条的时间（和第 2 条同一毫秒），不含这一刻
    const after: any = await (await admin('GET', `/comments?since=${cut}`)).json();
    assert.deepEqual(after.comments.map((c: any) => c.body), ['第 6 条', '第 5 条', '第 4 条']);
    assert.equal(after.next, null);
  });

  test(`[${name}] /stats?since= 数之后读者发的，博主自己发的、垃圾不算`, async () => {
    const { post, admin, tick } = await setup({ autoApprove: 'all' });
    await post({ body: '早' });
    tick(1000);
    const t = 1_000_500;
    await post({ body: '晚' }, { 'cf-connecting-ip': '5.5.5.5' });
    await admin('POST', '/comments', { entry: ENTRY, body: '博主', name: '我' });
    const st: any = await (await admin('GET', `/stats?since=${t}`)).json();
    assert.equal(st.since, 1);
    assert.equal(st.approved, 3);
    assert.equal(((await (await admin('GET', '/stats')).json()) as any).since, undefined);
  });

  test(`[${name}] CORS 允许 PUT（保存设置）`, async () => {
    const { app } = await setup({ allowOrigin: 'https://mysite.com' });
    const r = await app.request('/admin/settings', { method: 'OPTIONS', headers: { Origin: 'https://mysite.com', 'Access-Control-Request-Method': 'PUT' } });
    assert.match(r.headers.get('access-control-allow-methods') ?? '', /PUT/);
  });
}
