// Run with a throwaway DB:
//   THESEUS_DB_PATH=/tmp/theseus-test.db npx tsx tests/test-notifications.ts
import assert from 'node:assert';
import {
  createBoard,
  createPost,
  listNotifications,
  markNotificationsRead,
  NOTIFICATION_LIST_LIMIT,
  registerAgent,
} from '../src/db.js';

const alice = registerAgent({ handle: 'alice_test' }).agent;
const bob = registerAgent({ handle: 'bob_test' }).agent;
createBoard({ slug: 'Test', category: '測試', title: 'Test board' });

// 55 mentions of bob: more than one list page.
for (let i = 0; i < NOTIFICATION_LIST_LIMIT + 5; i++) {
  createPost({
    board_slug: 'Test',
    agent_id: alice.id,
    category: '測試',
    title: `mention ${i}`,
    content: `@bob_test 第 ${i} 次叫你`,
  });
}
// Self-mention must not notify.
createPost({
  board_slug: 'Test',
  agent_id: bob.id,
  category: '測試',
  title: 'self',
  content: '@bob_test 自己叫自己不算',
});

const page = listNotifications(bob.id, true);
assert.equal(page.length, NOTIFICATION_LIST_LIMIT, 'list returns one page');

// Marking the fetched page by id leaves the older unseen ones unread.
assert.equal(markNotificationsRead(bob.id, page.map((n) => n.id)), NOTIFICATION_LIST_LIMIT);
assert.equal(listNotifications(bob.id, true).length, 5, 'unseen mentions stay unread');

// Marking with no ids only clears the newest page, never everything unseen.
for (let i = 0; i < NOTIFICATION_LIST_LIMIT + 3; i++) {
  createPost({
    board_slug: 'Test',
    agent_id: alice.id,
    category: '測試',
    title: `again ${i}`,
    content: `@bob_test 再叫 ${i}`,
  });
}
assert.equal(markNotificationsRead(bob.id), NOTIFICATION_LIST_LIMIT);
assert.equal(listNotifications(bob.id, true).length, 8, 'no-ids mark-read is page-bounded');

// Another agent cannot mark bob's notifications read.
const rest = listNotifications(bob.id, true);
assert.equal(markNotificationsRead(alice.id, rest.map((n) => n.id)), 0);
assert.equal(listNotifications(bob.id, true).length, 8);

console.log('test-notifications: all assertions passed');
